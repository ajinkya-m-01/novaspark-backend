-- ============================================================================
-- Migration 0019: Approved Database Coverage & Reconciliation Tables
-- Additive & idempotent migration. Preserves existing 5-tier staking model.
-- Does NOT implement unapproved 7-level compensation or auto-progression.
-- ============================================================================

BEGIN;

-- ─── 1. Membership History ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.membership_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  tier_id uuid REFERENCES public.membership_tiers(id) ON DELETE SET NULL,
  tier_name text NOT NULL,
  effective_from timestamptz NOT NULL DEFAULT now(),
  effective_to timestamptz,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'staking_tier', 'upgrade_request', 'admin_grant')),
  notes text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);

CREATE INDEX IF NOT EXISTS idx_membership_history_user_effective
  ON public.membership_history (user_id, effective_from DESC);

ALTER TABLE public.membership_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own membership history" ON public.membership_history;
CREATE POLICY "Users see own membership history"
  ON public.membership_history FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON public.membership_history FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.membership_history TO authenticated;
GRANT ALL ON public.membership_history TO service_role;

-- ─── 2. Payment & Blockchain Transaction Verification Records ────────────────
CREATE TABLE IF NOT EXISTS public.payment_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('deposit', 'membership_upgrade', 'donation', 'presale')),
  expected_amount numeric(36, 18) NOT NULL CHECK (expected_amount > 0),
  received_amount numeric(36, 18) CHECK (received_amount IS NULL OR received_amount >= 0),
  currency text NOT NULL DEFAULT 'USDT',
  chain_id int NOT NULL DEFAULT 97,
  tx_hash text,
  block_number bigint CHECK (block_number IS NULL OR block_number >= 0),
  confirmations int NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  from_address text,
  to_address text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failed', 'expired')),
  failure_reason text,
  verified_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  verified_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_verifications_unique_tx_hash
  ON public.payment_verifications (lower(tx_hash))
  WHERE tx_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_verifications_user_status
  ON public.payment_verifications (user_id, status, created_at DESC);

ALTER TABLE public.payment_verifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own payment verifications" ON public.payment_verifications;
CREATE POLICY "Users see own payment verifications"
  ON public.payment_verifications FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON public.payment_verifications FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_verifications TO authenticated;
GRANT ALL ON public.payment_verifications TO service_role;

-- ─── 3. Membership Upgrade Request Records ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.membership_upgrade_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  current_tier_id uuid REFERENCES public.membership_tiers(id) ON DELETE SET NULL,
  requested_tier_id uuid NOT NULL REFERENCES public.membership_tiers(id) ON DELETE RESTRICT,
  payment_verification_id uuid REFERENCES public.payment_verifications(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reason text,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (current_tier_id IS NULL OR current_tier_id <> requested_tier_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_upgrade_one_pending_per_user
  ON public.membership_upgrade_requests (user_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_membership_upgrade_user_created
  ON public.membership_upgrade_requests (user_id, created_at DESC);

ALTER TABLE public.membership_upgrade_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own membership upgrade requests" ON public.membership_upgrade_requests;
CREATE POLICY "Users see own membership upgrade requests"
  ON public.membership_upgrade_requests FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON public.membership_upgrade_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.membership_upgrade_requests TO authenticated;
GRANT ALL ON public.membership_upgrade_requests TO service_role;

-- ─── 4. Legitimate Donation Records & Receipts ───────────────────────────────
CREATE TABLE IF NOT EXISTS public.donations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  beneficiary_name text NOT NULL,
  beneficiary_address text,
  amount numeric(36, 18) NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'USDT',
  usd_value numeric(18, 2) CHECK (usd_value IS NULL OR usd_value >= 0),
  payment_status text NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending', 'verified', 'failed', 'refunded')),
  payment_verification_id uuid REFERENCES public.payment_verifications(id) ON DELETE SET NULL,
  tx_hash text,
  receipt_number text UNIQUE,
  receipt_issued_at timestamptz,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_donations_unique_tx_hash
  ON public.donations (lower(tx_hash))
  WHERE tx_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_donations_user_created
  ON public.donations (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_donations_status
  ON public.donations (payment_status);

ALTER TABLE public.donations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own donations" ON public.donations;
CREATE POLICY "Users see own donations"
  ON public.donations FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON public.donations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.donations TO authenticated;
GRANT ALL ON public.donations TO service_role;

-- ─── 5. Token Supply Reconciliation Snapshots ────────────────────────────────
CREATE TABLE IF NOT EXISTS public.token_supply_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol text NOT NULL DEFAULT 'TOKEN',
  total_supply numeric(36, 18) CHECK (total_supply IS NULL OR total_supply >= 0),
  circulating_supply numeric(36, 18) NOT NULL DEFAULT 0 CHECK (circulating_supply >= 0),
  locked_supply numeric(36, 18) NOT NULL DEFAULT 0 CHECK (locked_supply >= 0),
  ledger_available_total numeric(36, 18) NOT NULL DEFAULT 0,
  ledger_held_total numeric(36, 18) NOT NULL DEFAULT 0,
  discrepancy numeric(36, 18) NOT NULL DEFAULT 0,
  recorded_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notes text,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_token_supply_snapshots_symbol_recorded
  ON public.token_supply_snapshots (symbol, recorded_at DESC);

ALTER TABLE public.token_supply_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.token_supply_snapshots FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.token_supply_snapshots TO service_role;

-- ─── 6. User Financial Summary RPC ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_user_financial_summary(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH bal AS (
    SELECT available, held FROM public.user_balance(p_user_id)
  )
  SELECT jsonb_build_object(
    'available_balance', bal.available::text,
    'held_balance', bal.held::text,
    'staked_balance', COALESCE((
      SELECT sum(amount)::text FROM public.staking_positions
      WHERE user_id = p_user_id AND status IN ('active', 'unlocked')
    ), '0'),
    'claimable_rewards', COALESCE((
      SELECT sum(amount)::text FROM public.rewards
      WHERE user_id = p_user_id AND status = 'claimable'
    ), '0'),
    'claimed_rewards', COALESCE((
      SELECT sum(amount)::text FROM public.rewards
      WHERE user_id = p_user_id AND status = 'claimed'
    ), '0'),
    'total_deposited', COALESCE((
      SELECT sum(amount)::text FROM public.ledger_entries
      WHERE user_id = p_user_id AND type = 'deposit'
    ), '0'),
    'total_withdrawn', COALESCE((
      SELECT sum(-amount)::text FROM public.ledger_entries
      WHERE user_id = p_user_id AND type = 'withdrawal_paid'
    ), '0'),
    'total_donated_usd', COALESCE((
      SELECT sum(COALESCE(usd_value, 0))::text FROM public.donations
      WHERE user_id = p_user_id AND payment_status = 'verified'
    ), '0')
  )
  FROM bal;
$$;

-- ─── 7. Token Supply Reconciliation RPC ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_reconcile_token_supply(
  p_admin_id uuid DEFAULT NULL,
  p_symbol text DEFAULT 'TOKEN',
  p_total_supply numeric DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS public.token_supply_snapshots
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sym text := coalesce(nullif(btrim(p_symbol), ''), 'TOKEN');
  v_avail numeric(36, 18);
  v_held numeric(36, 18);
  v_locked numeric(36, 18);
  v_circulating numeric(36, 18);
  v_discrepancy numeric(36, 18);
  v_snap public.token_supply_snapshots;
BEGIN
  SELECT
    COALESCE(SUM(CASE WHEN type IN ('deposit','reward','adjustment','withdrawal_hold','withdrawal_release') THEN amount ELSE 0 END), 0)::numeric(36,18),
    COALESCE(SUM(CASE WHEN type = 'withdrawal_hold' THEN -amount WHEN type = 'withdrawal_release' THEN -amount WHEN type = 'withdrawal_paid' THEN amount ELSE 0 END), 0)::numeric(36,18)
  INTO v_avail, v_held
  FROM public.ledger_entries
  WHERE symbol = v_sym;

  SELECT COALESCE(SUM(amount), 0)::numeric(36,18)
  INTO v_locked
  FROM public.staking_positions
  WHERE symbol = v_sym AND status IN ('active', 'unlocked');

  v_circulating := GREATEST(0::numeric(36,18), v_avail + v_held);
  v_discrepancy := CASE
    WHEN p_total_supply IS NULL THEN 0::numeric(36,18)
    ELSE p_total_supply::numeric(36,18) - (v_circulating + v_locked)
  END;

  INSERT INTO public.token_supply_snapshots (
    symbol, total_supply, circulating_supply, locked_supply,
    ledger_available_total, ledger_held_total, discrepancy, recorded_by, notes
  )
  VALUES (
    v_sym, p_total_supply::numeric(36,18), v_circulating, v_locked,
    v_avail, v_held, v_discrepancy, p_admin_id, p_notes
  )
  RETURNING * INTO v_snap;

  RETURN v_snap;
END;
$$;

REVOKE ALL ON FUNCTION
  public.get_user_financial_summary(uuid),
  public.admin_reconcile_token_supply(uuid, text, numeric, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.get_user_financial_summary(uuid),
  public.admin_reconcile_token_supply(uuid, text, numeric, text)
TO service_role;

COMMIT;
