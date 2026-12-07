-- ============================================================================
-- Migration 0013: Balance Ledger & Atomic Withdrawal Lifecycle
-- Idempotent migration: safe to run multiple times.
-- ============================================================================

BEGIN;

-- ─── 1. Ledger Entries Table ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (
    type IN (
      'deposit',
      'withdrawal_hold',
      'withdrawal_release',
      'withdrawal_paid',
      'reward',
      'adjustment'
    )
  ),
  amount numeric(36, 18) NOT NULL,
  symbol text NOT NULL DEFAULT 'TOKEN',
  ref_type text NOT NULL,
  ref_id text NOT NULL,
  note text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotency: prevent inserting the same (ref_type, ref_id, type) twice
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_entries_idempotency
  ON public.ledger_entries (ref_type, ref_id, type);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_user_created
  ON public.ledger_entries (user_id, created_at DESC);

-- Prevent duplicate withdrawal tx hashes
CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawal_requests_unique_tx_hash
  ON public.withdrawal_requests (lower(tx_hash))
  WHERE tx_hash IS NOT NULL;

-- RLS: users can only read their own ledger entries; only service_role can write
ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users see own ledger entries" ON public.ledger_entries;
CREATE POLICY "Users see own ledger entries"
  ON public.ledger_entries
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON public.ledger_entries FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.ledger_entries TO authenticated;
GRANT ALL ON public.ledger_entries TO service_role;

-- ─── 2. Exact Balance Function ───────────────────────────────────────────────
-- available: sum of deposit, reward, adjustment, withdrawal_hold (-), withdrawal_release (+)
-- held:      sum of active holds (-withdrawal_hold - withdrawal_release + withdrawal_paid)
CREATE OR REPLACE FUNCTION public.user_balance(uid uuid)
RETURNS TABLE (available numeric(36, 18), held numeric(36, 18))
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    COALESCE(
      SUM(
        CASE
          WHEN type IN ('deposit', 'reward', 'adjustment', 'withdrawal_hold', 'withdrawal_release')
            THEN amount
          ELSE 0::numeric(36, 18)
        END
      ),
      0::numeric(36, 18)
    )::numeric(36, 18) AS available,
    COALESCE(
      SUM(
        CASE
          WHEN type = 'withdrawal_hold' THEN -amount
          WHEN type = 'withdrawal_release' THEN -amount
          WHEN type = 'withdrawal_paid' THEN amount
          ELSE 0::numeric(36, 18)
        END
      ),
      0::numeric(36, 18)
    )::numeric(36, 18) AS held
  FROM public.ledger_entries
  WHERE user_id = uid;
$$;

-- service_role only: the function is SECURITY DEFINER and takes an arbitrary uid,
-- so exposing it to `authenticated` would let any user read any other user's balance.
REVOKE ALL ON FUNCTION public.user_balance(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.user_balance(uuid) TO service_role;

-- ─── 3. Atomic Withdrawal Create (with balance check + hold) ─────────────────
CREATE OR REPLACE FUNCTION public.user_panel_withdrawal_create(uid uuid, payload jsonb)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  kyc text;
  wid uuid;
  amt numeric(36, 18);
  min_amt numeric(36, 18);
  max_amt numeric(36, 18);
  avail numeric(36, 18);
  sym text;
  addr text;
BEGIN
  SELECT kyc_status INTO kyc FROM public.profiles WHERE id = uid FOR UPDATE;
  IF kyc IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'KYC_REQUIRED';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.withdrawal_requests
    WHERE user_id = uid AND status = 'pending'
  ) THEN
    RAISE EXCEPTION 'WITHDRAWAL_PENDING';
  END IF;

  addr := coalesce(payload->>'walletAddress', '');
  IF addr !~ '^0x[0-9a-fA-F]{40}$' THEN
    RAISE EXCEPTION 'INVALID_WALLET';
  END IF;

  amt := (payload->>'amount')::numeric(36, 18);
  min_amt := coalesce(nullif(payload->>'minAmount', '')::numeric(36, 18), 0.01::numeric(36, 18));
  max_amt := coalesce(nullif(payload->>'maxAmount', '')::numeric(36, 18), 1000000::numeric(36, 18));

  IF amt IS NULL OR amt <= 0 OR amt < min_amt OR amt > max_amt THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  SELECT b.available INTO avail FROM public.user_balance(uid) AS b;
  IF avail < amt THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE';
  END IF;

  sym := coalesce(nullif(trim(payload->>'symbol'), ''), 'TOKEN');

  INSERT INTO public.withdrawal_requests (user_id, amount, symbol, wallet_address, note, status)
  VALUES (uid, amt, sym, addr, payload->>'note', 'pending')
  RETURNING id INTO wid;

  INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
  VALUES (uid, 'withdrawal_hold', -amt, sym, 'withdrawal', wid::text, 'Withdrawal hold', uid);

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (
    uid,
    'Withdrawal requested',
    'Withdrawal request submitted. Processing within 1-3 business days.',
    'info',
    '/withdrawals',
    'withdrawal'
  );

  RETURN wid;
END $$;

-- ─── 4. Atomic Withdrawal Cancel (releases hold) ──────────────────────────────
CREATE OR REPLACE FUNCTION public.user_panel_withdrawal_cancel(uid uuid, wid uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  w public.withdrawal_requests;
BEGIN
  PERFORM 1 FROM public.profiles WHERE id = uid FOR UPDATE;

  SELECT * INTO w
  FROM public.withdrawal_requests
  WHERE id = wid AND user_id = uid
  FOR UPDATE;

  IF w.id IS NULL OR w.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'WITHDRAWAL_STATE';
  END IF;

  UPDATE public.withdrawal_requests
  SET status = 'cancelled'
  WHERE id = wid;

  INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
  VALUES (w.user_id, 'withdrawal_release', w.amount, w.symbol, 'withdrawal', wid::text, 'Withdrawal cancelled by user', uid)
  ON CONFLICT (ref_type, ref_id, type) DO NOTHING;

  RETURN wid;
END $$;

-- ─── 5. Atomic Admin Review (approve or reject + release hold) ───────────────
CREATE OR REPLACE FUNCTION public.admin_withdrawal_review(
  admin_id uuid,
  wid uuid,
  new_status text,
  p_reason text DEFAULT NULL
)
RETURNS public.withdrawal_requests
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  w public.withdrawal_requests;
  updated_row public.withdrawal_requests;
BEGIN
  IF new_status NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION';
  END IF;

  SELECT * INTO w
  FROM public.withdrawal_requests
  WHERE id = wid
  FOR UPDATE;

  IF w.id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;

  IF w.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION';
  END IF;

  IF new_status = 'rejected' THEN
    UPDATE public.withdrawal_requests
    SET status = 'rejected',
        reason = p_reason,
        reviewed_by = admin_id,
        reviewed_at = now()
    WHERE id = wid
    RETURNING * INTO updated_row;

    INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
    VALUES (
      w.user_id,
      'withdrawal_release',
      w.amount,
      w.symbol,
      'withdrawal',
      wid::text,
      coalesce(p_reason, 'Withdrawal rejected'),
      admin_id
    )
    ON CONFLICT (ref_type, ref_id, type) DO NOTHING;

    INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
    VALUES (
      w.user_id,
      'Withdrawal rejected',
      coalesce(p_reason, 'Your withdrawal request was rejected and funds were returned to your available balance.'),
      'warning',
      '/withdrawals',
      'withdrawal'
    );
  ELSE
    UPDATE public.withdrawal_requests
    SET status = 'approved',
        reason = NULL,
        reviewed_by = admin_id,
        reviewed_at = now()
    WHERE id = wid
    RETURNING * INTO updated_row;

    INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
    VALUES (
      w.user_id,
      'Withdrawal approved',
      'Your withdrawal of ' || w.amount::text || ' ' || w.symbol || ' has been approved and is queued for payout.',
      'info',
      '/withdrawals',
      'withdrawal'
    );
  END IF;

  RETURN updated_row;
END $$;

-- ─── 6. Atomic Admin Mark Paid (tx_hash + ledger paid + transactions + processed)
CREATE OR REPLACE FUNCTION public.admin_withdrawal_mark_paid(
  admin_id uuid,
  wid uuid,
  p_tx_hash text
)
RETURNS public.withdrawal_requests
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  w public.withdrawal_requests;
  updated_row public.withdrawal_requests;
BEGIN
  IF coalesce(p_tx_hash, '') !~ '^0x[0-9a-fA-F]{64}$' THEN
    RAISE EXCEPTION 'INVALID_TX_HASH';
  END IF;

  SELECT * INTO w
  FROM public.withdrawal_requests
  WHERE id = wid
  FOR UPDATE;

  IF w.id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;

  IF w.status IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.withdrawal_requests
    WHERE lower(tx_hash) = lower(p_tx_hash) AND id <> wid
  ) OR EXISTS (
    SELECT 1 FROM public.transactions
    WHERE lower(tx_hash) = lower(p_tx_hash)
  ) THEN
    RAISE EXCEPTION 'DUPLICATE_TX_HASH';
  END IF;

  UPDATE public.withdrawal_requests
  SET status = 'processed',
      tx_hash = p_tx_hash,
      processed_at = now()
  WHERE id = wid
  RETURNING * INTO updated_row;

  INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
  VALUES (
    w.user_id,
    'withdrawal_paid',
    -w.amount,
    w.symbol,
    'withdrawal',
    wid::text,
    'Withdrawal paid: ' || p_tx_hash,
    admin_id
  );

  INSERT INTO public.transactions (user_id, type, amount, symbol, status, tx_hash, confirmed_at)
  VALUES (
    w.user_id,
    'transfer_out',
    w.amount,
    w.symbol,
    'confirmed',
    p_tx_hash,
    now()
  );

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (
    w.user_id,
    'Withdrawal paid',
    'Your withdrawal of ' || w.amount::text || ' ' || w.symbol || ' has been paid.',
    'success',
    '/transactions',
    'transaction'
  );

  RETURN updated_row;
END $$;

-- Restrict RPC execution to service_role only
REVOKE ALL ON FUNCTION
  public.user_panel_withdrawal_create(uuid, jsonb),
  public.user_panel_withdrawal_cancel(uuid, uuid),
  public.admin_withdrawal_review(uuid, uuid, text, text),
  public.admin_withdrawal_mark_paid(uuid, uuid, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.user_panel_withdrawal_create(uuid, jsonb),
  public.user_panel_withdrawal_cancel(uuid, uuid),
  public.admin_withdrawal_review(uuid, uuid, text, text),
  public.admin_withdrawal_mark_paid(uuid, uuid, text)
TO service_role;

COMMIT;
