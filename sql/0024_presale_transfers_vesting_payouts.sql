-- ============================================================================
-- 0024: Presale, token purchases, transfers, allocations & vesting,
--       withdrawal payout pipeline, background jobs, reconciliation.
--
-- ADDITIVE and IDEMPOTENT. Do NOT apply to hosted Supabase without review:
-- take a snapshot first, then run verify_schema.sql afterwards.
--
-- Hard rules encoded in the database:
--   * Fixed maximum supply of 10,000,000 tokens (no minting, allocations are capped).
--   * No allocation %, vesting period or valuation is seeded: everything starts as
--     `draft`/unapproved. The presale is disabled until four explicit approvals exist.
--   * One transaction hash can only ever be consumed by ONE financial module.
--   * All writes are service_role-only; users get RLS SELECT on their own rows.
-- ============================================================================
BEGIN;

-- ─── 1. Cross-module replay protection & idempotency ────────────────────────
CREATE TABLE IF NOT EXISTS public.used_tx_hashes (
  tx_hash text PRIMARY KEY CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  module text NOT NULL,
  ref_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.idempotency_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL,
  idem_key text NOT NULL CHECK (length(idem_key) BETWEEN 8 AND 128),
  user_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
  request_hash text,
  response jsonb,
  status_code int,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scope, idem_key)
);

CREATE OR REPLACE FUNCTION public.claim_tx_hash(p_hash text, p_module text, p_ref text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  h text := lower(coalesce(p_hash, ''));
  existing public.used_tx_hashes;
BEGIN
  IF h !~ '^0x[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_TX_HASH';
  END IF;

  SELECT * INTO existing FROM public.used_tx_hashes WHERE tx_hash = h;
  IF FOUND THEN
    IF existing.module = p_module AND existing.ref_id = p_ref THEN
      RETURN; -- idempotent re-claim by the same owner
    END IF;
    RAISE EXCEPTION 'DUPLICATE_TX_HASH';
  END IF;

  -- Legacy modules that pre-date the registry
  IF EXISTS (SELECT 1 FROM public.payment_verifications WHERE lower(tx_hash) = h)
     OR EXISTS (SELECT 1 FROM public.donations WHERE lower(tx_hash) = h)
     OR EXISTS (SELECT 1 FROM public.staking_positions WHERE lower(stake_tx_hash) = h OR lower(unstake_tx_hash) = h)
     OR EXISTS (SELECT 1 FROM public.withdrawal_requests WHERE lower(tx_hash) = h AND NOT (p_module = 'withdrawal' AND id::text = p_ref))
  THEN
    RAISE EXCEPTION 'DUPLICATE_TX_HASH';
  END IF;

  INSERT INTO public.used_tx_hashes (tx_hash, module, ref_id) VALUES (h, p_module, p_ref);
END;
$$;

-- ─── 2. Append-only financial event history (audit trail) ───────────────────
CREATE TABLE IF NOT EXISTS public.financial_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  module text NOT NULL,
  ref_id text NOT NULL,
  event text NOT NULL,
  actor_id uuid,
  user_id uuid,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_financial_events_ref ON public.financial_events (module, ref_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_financial_events_user ON public.financial_events (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.financial_events_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'FINANCIAL_EVENTS_IMMUTABLE';
END;
$$;
DROP TRIGGER IF EXISTS trg_financial_events_immutable ON public.financial_events;
CREATE TRIGGER trg_financial_events_immutable
  BEFORE UPDATE OR DELETE ON public.financial_events
  FOR EACH ROW EXECUTE FUNCTION public.financial_events_immutable();

CREATE OR REPLACE FUNCTION public.log_financial_event(p_module text, p_ref text, p_event text, p_actor uuid, p_user uuid, p_data jsonb DEFAULT '{}'::jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.financial_events (module, ref_id, event, actor_id, user_id, data)
  VALUES (p_module, p_ref, p_event, p_actor, p_user, coalesce(p_data, '{}'::jsonb));
$$;

-- ─── 3. Presale settings (gated) & round extensions ─────────────────────────
CREATE TABLE IF NOT EXISTS public.presale_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  purchases_enabled boolean NOT NULL DEFAULT false,
  suspended boolean NOT NULL DEFAULT false,
  pricing_approved boolean NOT NULL DEFAULT false,
  allocation_approved boolean NOT NULL DEFAULT false,
  compliance_approved boolean NOT NULL DEFAULT false,
  payment_approved boolean NOT NULL DEFAULT false,
  payment_symbol text NOT NULL DEFAULT 'USDT',
  payment_chain_id int NOT NULL DEFAULT 97,
  payment_receiver text CHECK (payment_receiver IS NULL OR payment_receiver ~ '^0x[0-9a-fA-F]{40}$'),
  purchase_expiry_minutes int NOT NULL DEFAULT 30 CHECK (purchase_expiry_minutes BETWEEN 5 AND 1440),
  test_mode boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.presale_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.presale_rounds ADD COLUMN IF NOT EXISTS reserved numeric(36, 18) NOT NULL DEFAULT 0;
ALTER TABLE public.presale_rounds DROP CONSTRAINT IF EXISTS check_presale_reserved_non_negative;
ALTER TABLE public.presale_rounds ADD CONSTRAINT check_presale_reserved_non_negative CHECK (reserved >= 0);
ALTER TABLE public.presale_rounds DROP CONSTRAINT IF EXISTS check_presale_supply_not_exceeded;
ALTER TABLE public.presale_rounds ADD CONSTRAINT check_presale_supply_not_exceeded CHECK (sold + reserved <= hard_cap) NOT VALID;

-- ─── 4. Token purchases ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.token_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  round_id uuid NOT NULL REFERENCES public.presale_rounds(id) ON DELETE RESTRICT,
  wallet_address text NOT NULL CHECK (wallet_address ~ '^0x[0-9a-fA-F]{40}$'),
  token_amount numeric(36, 18) NOT NULL CHECK (token_amount > 0),
  price_usd numeric(18, 8) NOT NULL CHECK (price_usd > 0),
  payment_amount numeric(36, 18) NOT NULL CHECK (payment_amount > 0),
  payment_symbol text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'payment_verified', 'delivered', 'delivery_failed', 'failed', 'cancelled', 'expired')),
  payment_tx_hash text CHECK (payment_tx_hash IS NULL OR payment_tx_hash ~ '^0x[0-9a-f]{64}$'),
  payment_simulated boolean NOT NULL DEFAULT false,
  delivery_tx_hash text CHECK (delivery_tx_hash IS NULL OR delivery_tx_hash ~ '^0x[0-9a-f]{64}$'),
  failure_reason text,
  idempotency_key text NOT NULL,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_token_purchases_payment_tx ON public.token_purchases (payment_tx_hash) WHERE payment_tx_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_token_purchases_delivery_tx ON public.token_purchases (delivery_tx_hash) WHERE delivery_tx_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_token_purchases_user ON public.token_purchases (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_token_purchases_status ON public.token_purchases (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_token_purchases_round ON public.token_purchases (round_id, status);

CREATE OR REPLACE FUNCTION public.create_token_purchase(
  p_user_id uuid, p_round_id uuid, p_token_amount numeric, p_wallet text, p_idem text
) RETURNS public.token_purchases
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  s public.presale_settings;
  r public.presale_rounds;
  prof public.profiles;
  existing public.token_purchases;
  bought numeric(36, 18);
  purchase public.token_purchases;
BEGIN
  IF p_idem IS NULL OR length(p_idem) < 8 THEN RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED'; END IF;

  SELECT * INTO existing FROM public.token_purchases WHERE user_id = p_user_id AND idempotency_key = p_idem;
  IF FOUND THEN RETURN existing; END IF;

  SELECT * INTO s FROM public.presale_settings WHERE id = 1;
  IF s.suspended THEN RAISE EXCEPTION 'PRESALE_SUSPENDED'; END IF;
  IF NOT (s.purchases_enabled AND s.pricing_approved AND s.allocation_approved AND s.compliance_approved AND s.payment_approved) THEN
    RAISE EXCEPTION 'PRESALE_NOT_CONFIGURED';
  END IF;

  SELECT * INTO prof FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND OR prof.status IS DISTINCT FROM 'active' THEN RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE'; END IF;
  IF prof.kyc_status IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'KYC_REQUIRED'; END IF;
  IF coalesce(prof.is_restricted_country, false) THEN RAISE EXCEPTION 'RESTRICTED_COUNTRY'; END IF;

  IF NOT EXISTS (SELECT 1 FROM public.wallets WHERE user_id = p_user_id AND lower(address) = lower(p_wallet)) THEN
    RAISE EXCEPTION 'WALLET_NOT_LINKED';
  END IF;

  SELECT * INTO r FROM public.presale_rounds WHERE id = p_round_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ROUND_NOT_FOUND'; END IF;
  IF r.status <> 'active' OR now() < r.start_time OR now() > r.end_time THEN RAISE EXCEPTION 'ROUND_NOT_ACTIVE'; END IF;

  IF p_token_amount IS NULL OR p_token_amount <= 0 OR p_token_amount < r.min_per_wallet THEN RAISE EXCEPTION 'BELOW_MINIMUM'; END IF;

  SELECT coalesce(sum(token_amount), 0) INTO bought
  FROM public.token_purchases
  WHERE user_id = p_user_id AND round_id = p_round_id AND status IN ('pending', 'payment_verified', 'delivered', 'delivery_failed');
  IF bought + p_token_amount > r.max_per_wallet THEN RAISE EXCEPTION 'ABOVE_MAXIMUM'; END IF;

  IF r.sold + r.reserved + p_token_amount > r.hard_cap THEN RAISE EXCEPTION 'INSUFFICIENT_SUPPLY'; END IF;

  UPDATE public.presale_rounds SET reserved = reserved + p_token_amount, updated_at = now() WHERE id = r.id;

  INSERT INTO public.token_purchases (user_id, round_id, wallet_address, token_amount, price_usd, payment_amount, payment_symbol, idempotency_key, expires_at)
  VALUES (p_user_id, r.id, p_wallet, p_token_amount, r.price_usd, p_token_amount * r.price_usd, s.payment_symbol, p_idem,
          now() + make_interval(mins => s.purchase_expiry_minutes))
  RETURNING * INTO purchase;

  PERFORM public.log_financial_event('presale', purchase.id::text, 'purchase_created', p_user_id, p_user_id,
    jsonb_build_object('token_amount', p_token_amount, 'payment_amount', purchase.payment_amount, 'round_id', r.id));
  RETURN purchase;
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_token_purchase_payment(
  p_purchase_id uuid, p_tx_hash text, p_paid_amount numeric, p_actor uuid, p_simulated boolean DEFAULT false
) RETURNS public.token_purchases
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  p public.token_purchases;
  s public.presale_settings;
BEGIN
  SELECT * INTO p FROM public.token_purchases WHERE id = p_purchase_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF p.status = 'payment_verified' AND lower(p.payment_tx_hash) = lower(p_tx_hash) THEN RETURN p; END IF; -- idempotent
  IF p.status <> 'pending' THEN RAISE EXCEPTION 'INVALID_PURCHASE_STATE'; END IF;
  IF p.expires_at < now() THEN RAISE EXCEPTION 'PURCHASE_EXPIRED'; END IF;

  SELECT * INTO s FROM public.presale_settings WHERE id = 1;
  IF s.suspended THEN RAISE EXCEPTION 'PRESALE_SUSPENDED'; END IF;
  IF p_simulated AND NOT s.test_mode THEN RAISE EXCEPTION 'SIMULATION_DISABLED'; END IF;
  IF p_paid_amount IS NULL OR p_paid_amount < p.payment_amount THEN RAISE EXCEPTION 'PAYMENT_AMOUNT_MISMATCH'; END IF;

  PERFORM public.claim_tx_hash(p_tx_hash, 'presale_payment', p.id::text);

  UPDATE public.presale_rounds SET reserved = reserved - p.token_amount, sold = sold + p.token_amount, updated_at = now()
  WHERE id = p.round_id;

  UPDATE public.token_purchases
  SET status = 'payment_verified', payment_tx_hash = lower(p_tx_hash), payment_simulated = p_simulated,
      verified_at = now(), updated_at = now()
  WHERE id = p.id RETURNING * INTO p;

  PERFORM public.log_financial_event('presale', p.id::text, 'payment_verified', p_actor, p.user_id,
    jsonb_build_object('tx_hash', lower(p_tx_hash), 'simulated', p_simulated, 'paid', p_paid_amount));
  RETURN p;
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_purchase_delivered(p_purchase_id uuid, p_tx_hash text, p_actor uuid)
RETURNS public.token_purchases
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE p public.token_purchases;
BEGIN
  SELECT * INTO p FROM public.token_purchases WHERE id = p_purchase_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF p.status = 'delivered' AND lower(p.delivery_tx_hash) = lower(p_tx_hash) THEN RETURN p; END IF;
  IF p.status NOT IN ('payment_verified', 'delivery_failed') THEN RAISE EXCEPTION 'INVALID_PURCHASE_STATE'; END IF;

  PERFORM public.claim_tx_hash(p_tx_hash, 'presale_delivery', p.id::text);

  UPDATE public.token_purchases
  SET status = 'delivered', delivery_tx_hash = lower(p_tx_hash), delivered_at = now(), failure_reason = NULL, updated_at = now()
  WHERE id = p.id RETURNING * INTO p;

  INSERT INTO public.transactions (user_id, type, amount, symbol, status, tx_hash, confirmed_at, metadata)
  VALUES (p.user_id, 'buy', p.token_amount, 'TOKEN', 'confirmed', lower(p_tx_hash), now(),
          jsonb_build_object('purchase_id', p.id, 'round_id', p.round_id));

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (p.user_id, 'Tokens delivered', 'Your presale purchase of ' || p.token_amount::text || ' tokens was delivered.', 'success', '/transactions', 'transaction');

  PERFORM public.log_financial_event('presale', p.id::text, 'delivered', p_actor, p.user_id, jsonb_build_object('tx_hash', lower(p_tx_hash)));
  RETURN p;
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_token_purchase(p_purchase_id uuid, p_reason text, p_actor uuid, p_new_status text DEFAULT 'failed')
RETURNS public.token_purchases
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE p public.token_purchases;
BEGIN
  IF p_new_status NOT IN ('failed', 'cancelled', 'expired', 'delivery_failed') THEN RAISE EXCEPTION 'INVALID_PURCHASE_STATE'; END IF;
  SELECT * INTO p FROM public.token_purchases WHERE id = p_purchase_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;

  IF p.status = 'pending' AND p_new_status IN ('failed', 'cancelled', 'expired') THEN
    UPDATE public.presale_rounds SET reserved = GREATEST(0, reserved - p.token_amount), updated_at = now() WHERE id = p.round_id;
  ELSIF p.status = 'payment_verified' AND p_new_status = 'delivery_failed' THEN
    NULL; -- keep the paid allocation; delivery can be retried
  ELSE
    RAISE EXCEPTION 'INVALID_PURCHASE_STATE';
  END IF;

  UPDATE public.token_purchases SET status = p_new_status, failure_reason = left(p_reason, 500), updated_at = now()
  WHERE id = p.id RETURNING * INTO p;
  PERFORM public.log_financial_event('presale', p.id::text, p_new_status, p_actor, p.user_id, jsonb_build_object('reason', left(p_reason, 500)));
  RETURN p;
END;
$$;

CREATE OR REPLACE FUNCTION public.expire_stale_purchases()
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE rec record; n int := 0;
BEGIN
  FOR rec IN SELECT id FROM public.token_purchases WHERE status = 'pending' AND expires_at < now() FOR UPDATE SKIP LOCKED LOOP
    PERFORM public.fail_token_purchase(rec.id, 'Payment window expired', NULL, 'expired');
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;

-- ─── 5. Token allocations & vesting ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.platform_max_supply() RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$ SELECT 10000000::numeric(36, 18) $$;

CREATE TABLE IF NOT EXISTS public.token_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category text NOT NULL UNIQUE CHECK (category IN ('presale', 'reward_reserve', 'liquidity', 'team', 'marketing', 'treasury', 'advisors')),
  label text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  token_amount numeric(36, 18) CHECK (token_amount IS NULL OR token_amount >= 0),
  wallet_address text CHECK (wallet_address IS NULL OR wallet_address ~ '^0x[0-9a-fA-F]{40}$'),
  approval_ref text,
  approved_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  approved_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'draft' OR (token_amount IS NOT NULL AND approval_ref IS NOT NULL AND approved_by IS NOT NULL))
);

INSERT INTO public.token_allocations (category, label) VALUES
  ('presale', 'Presale'), ('reward_reserve', 'Reward reserves'), ('liquidity', 'Liquidity'),
  ('team', 'Team'), ('marketing', 'Marketing'), ('treasury', 'Treasury'), ('advisors', 'Advisors')
ON CONFLICT (category) DO NOTHING;

CREATE OR REPLACE FUNCTION public.enforce_allocation_supply_cap()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE others numeric(36, 18);
BEGIN
  IF NEW.status = 'approved' THEN
    SELECT coalesce(sum(token_amount), 0) INTO others FROM public.token_allocations WHERE status = 'approved' AND id <> NEW.id;
    IF others + coalesce(NEW.token_amount, 0) > public.platform_max_supply() THEN
      RAISE EXCEPTION 'ALLOCATION_EXCEEDS_MAX_SUPPLY';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_allocation_supply_cap ON public.token_allocations;
CREATE TRIGGER trg_allocation_supply_cap BEFORE INSERT OR UPDATE ON public.token_allocations
  FOR EACH ROW EXECUTE FUNCTION public.enforce_allocation_supply_cap();

CREATE TABLE IF NOT EXISTS public.vesting_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  allocation_id uuid NOT NULL REFERENCES public.token_allocations(id) ON DELETE RESTRICT,
  beneficiary_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  beneficiary_wallet text NOT NULL CHECK (beneficiary_wallet ~ '^0x[0-9a-fA-F]{40}$'),
  label text,
  total_amount numeric(36, 18) NOT NULL CHECK (total_amount > 0),
  released_amount numeric(36, 18) NOT NULL DEFAULT 0 CHECK (released_amount >= 0),
  start_time timestamptz NOT NULL,
  cliff_seconds bigint NOT NULL DEFAULT 0 CHECK (cliff_seconds >= 0),
  duration_seconds bigint NOT NULL CHECK (duration_seconds > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'completed')),
  approval_ref text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cliff_seconds <= duration_seconds),
  CHECK (released_amount <= total_amount),
  CHECK (status = 'draft' OR approval_ref IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_vesting_schedules_user ON public.vesting_schedules (beneficiary_user_id);
CREATE INDEX IF NOT EXISTS idx_vesting_schedules_alloc ON public.vesting_schedules (allocation_id, status);

CREATE TABLE IF NOT EXISTS public.vesting_release_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id uuid NOT NULL REFERENCES public.vesting_schedules(id) ON DELETE RESTRICT,
  amount numeric(36, 18) NOT NULL CHECK (amount > 0),
  tx_hash text CHECK (tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-f]{64}$'),
  idempotency_key text NOT NULL UNIQUE,
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_vesting_release_events_schedule ON public.vesting_release_events (schedule_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.enforce_vesting_within_allocation()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a public.token_allocations; committed numeric(36, 18);
BEGIN
  IF NEW.status <> 'draft' THEN
    SELECT * INTO a FROM public.token_allocations WHERE id = NEW.allocation_id FOR UPDATE;
    IF a.status <> 'approved' THEN RAISE EXCEPTION 'ALLOCATION_NOT_APPROVED'; END IF;
    SELECT coalesce(sum(total_amount), 0) INTO committed FROM public.vesting_schedules
      WHERE allocation_id = NEW.allocation_id AND status <> 'draft' AND id <> NEW.id;
    IF committed + NEW.total_amount > a.token_amount THEN RAISE EXCEPTION 'VESTING_EXCEEDS_ALLOCATION'; END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_vesting_within_allocation ON public.vesting_schedules;
CREATE TRIGGER trg_vesting_within_allocation BEFORE INSERT OR UPDATE ON public.vesting_schedules
  FOR EACH ROW EXECUTE FUNCTION public.enforce_vesting_within_allocation();

-- Linear vesting with cliff. Truncates (floors) to 18 decimals so rounding never over-releases.
CREATE OR REPLACE FUNCTION public.vesting_vested_amount(
  p_total numeric, p_start timestamptz, p_cliff_s bigint, p_duration_s bigint, p_at timestamptz DEFAULT now()
) RETURNS numeric LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE elapsed numeric;
BEGIN
  IF p_at < p_start + make_interval(secs => p_cliff_s) THEN RETURN 0; END IF;
  elapsed := extract(epoch FROM (p_at - p_start));
  IF elapsed >= p_duration_s THEN RETURN p_total; END IF;
  RETURN trunc(p_total * trunc(elapsed) / p_duration_s, 18);
END;
$$;

CREATE OR REPLACE FUNCTION public.vesting_claimable(p_schedule_id uuid, p_at timestamptz DEFAULT now())
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT GREATEST(0, CASE WHEN status = 'active' THEN
      public.vesting_vested_amount(total_amount, start_time, cliff_seconds, duration_seconds, p_at) - released_amount
    ELSE 0 END)
  FROM public.vesting_schedules WHERE id = p_schedule_id;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_token_allocation(
  p_admin uuid, p_category text, p_token_amount numeric, p_wallet text, p_approval_ref text, p_notes text
) RETURNS public.token_allocations
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE a public.token_allocations;
BEGIN
  SELECT * INTO a FROM public.token_allocations WHERE category = p_category FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF p_approval_ref IS NULL OR length(trim(p_approval_ref)) < 3 THEN RAISE EXCEPTION 'APPROVAL_REFERENCE_REQUIRED'; END IF;
  IF a.status = 'approved' AND EXISTS (SELECT 1 FROM public.vesting_schedules WHERE allocation_id = a.id AND status <> 'draft') THEN
    RAISE EXCEPTION 'ALLOCATION_LOCKED_BY_VESTING';
  END IF;
  UPDATE public.token_allocations
  SET status = 'approved', token_amount = p_token_amount, wallet_address = p_wallet, approval_ref = p_approval_ref,
      approved_by = p_admin, approved_at = now(), notes = p_notes
  WHERE id = a.id RETURNING * INTO a;
  PERFORM public.log_financial_event('allocation', a.id::text, 'approved', p_admin, NULL,
    jsonb_build_object('category', p_category, 'token_amount', p_token_amount, 'approval_ref', p_approval_ref));
  RETURN a;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_record_vesting_release(
  p_schedule_id uuid, p_amount numeric, p_tx_hash text, p_idem text, p_actor uuid
) RETURNS public.vesting_schedules
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v public.vesting_schedules; claimable numeric(36, 18);
BEGIN
  IF p_idem IS NULL OR length(p_idem) < 8 THEN RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED'; END IF;
  SELECT * INTO v FROM public.vesting_schedules WHERE id = p_schedule_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF EXISTS (SELECT 1 FROM public.vesting_release_events WHERE idempotency_key = p_idem) THEN RETURN v; END IF;
  IF v.status <> 'active' THEN RAISE EXCEPTION 'VESTING_NOT_ACTIVE'; END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'INVALID_AMOUNT'; END IF;

  claimable := public.vesting_vested_amount(v.total_amount, v.start_time, v.cliff_seconds, v.duration_seconds, now()) - v.released_amount;
  IF p_amount > claimable THEN RAISE EXCEPTION 'EXCEEDS_CLAIMABLE'; END IF;

  IF p_tx_hash IS NOT NULL THEN PERFORM public.claim_tx_hash(p_tx_hash, 'vesting_release', p_idem); END IF;

  INSERT INTO public.vesting_release_events (schedule_id, amount, tx_hash, idempotency_key, actor_id)
  VALUES (v.id, p_amount, lower(p_tx_hash), p_idem, p_actor);

  UPDATE public.vesting_schedules
  SET released_amount = released_amount + p_amount,
      status = CASE WHEN released_amount + p_amount >= total_amount THEN 'completed' ELSE status END
  WHERE id = v.id RETURNING * INTO v;

  PERFORM public.log_financial_event('vesting', v.id::text, 'released', p_actor, v.beneficiary_user_id, jsonb_build_object('amount', p_amount, 'tx_hash', lower(p_tx_hash)));
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION public.token_supply_reconciliation()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  approved numeric(36, 18); drafts int; vest_committed numeric(36, 18); vest_released numeric(36, 18);
  v_sold numeric(36, 18); v_reserved numeric(36, 18); presale_alloc numeric(36, 18); mx numeric := public.platform_max_supply();
BEGIN
  SELECT coalesce(sum(token_amount), 0) INTO approved FROM public.token_allocations WHERE status = 'approved';
  SELECT count(*) INTO drafts FROM public.token_allocations WHERE status = 'draft';
  SELECT coalesce(sum(total_amount), 0), coalesce(sum(released_amount), 0) INTO vest_committed, vest_released
    FROM public.vesting_schedules WHERE status <> 'draft';
  SELECT coalesce(sum(r.sold), 0), coalesce(sum(r.reserved), 0) INTO v_sold, v_reserved FROM public.presale_rounds r;
  SELECT coalesce(token_amount, 0) INTO presale_alloc FROM public.token_allocations WHERE category = 'presale';
  RETURN jsonb_build_object(
    'max_supply', mx,
    'approved_allocated', approved,
    'unallocated', mx - approved,
    'draft_allocations', drafts,
    'vesting_committed', vest_committed,
    'vesting_released', vest_released,
    'presale_sold', v_sold,
    'presale_reserved', v_reserved,
    'presale_allocation', presale_alloc,
    'within_max_supply', approved <= mx,
    'presale_within_allocation', (presale_alloc = 0 AND v_sold + v_reserved = 0) OR v_sold + v_reserved <= presale_alloc,
    'ok', approved <= mx AND vest_committed <= approved AND vest_released <= vest_committed
  );
END;
$$;

-- ─── 6. Token transfers (wallet-to-wallet, verified on-chain) ───────────────
CREATE TABLE IF NOT EXISTS public.token_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  from_address text NOT NULL CHECK (from_address ~ '^0x[0-9a-fA-F]{40}$'),
  to_address text NOT NULL CHECK (to_address ~ '^0x[0-9a-fA-F]{40}$'),
  amount numeric(36, 18) NOT NULL CHECK (amount > 0),
  chain_id int NOT NULL,
  tx_hash text NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  gas_estimate numeric(36, 0),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'confirmed', 'failed')),
  block_number bigint,
  block_hash text,
  confirmations int NOT NULL DEFAULT 0,
  failure_reason text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  CHECK (lower(from_address) <> lower(to_address)),
  UNIQUE (user_id, idempotency_key),
  UNIQUE (tx_hash)
);
CREATE INDEX IF NOT EXISTS idx_token_transfers_user ON public.token_transfers (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_token_transfers_status ON public.token_transfers (status, created_at);

ALTER TABLE public.financial_controls
  ADD COLUMN IF NOT EXISTS transfers_paused boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS payouts_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS withdrawal_fee_bps int NOT NULL DEFAULT 0 CHECK (withdrawal_fee_bps BETWEEN 0 AND 1000),
  ADD COLUMN IF NOT EXISTS withdrawal_fee_flat numeric(36, 18) NOT NULL DEFAULT 0 CHECK (withdrawal_fee_flat >= 0),
  ADD COLUMN IF NOT EXISTS dual_approval_threshold numeric(36, 18) CHECK (dual_approval_threshold IS NULL OR dual_approval_threshold > 0);

CREATE OR REPLACE FUNCTION public.record_token_transfer(
  p_user_id uuid, p_from text, p_to text, p_amount numeric, p_chain_id int, p_tx_hash text, p_gas numeric, p_idem text
) RETURNS public.token_transfers
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t public.token_transfers; paused boolean;
BEGIN
  IF p_idem IS NULL OR length(p_idem) < 8 THEN RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED'; END IF;
  SELECT * INTO t FROM public.token_transfers WHERE user_id = p_user_id AND idempotency_key = p_idem;
  IF FOUND THEN RETURN t; END IF;
  SELECT transfers_paused INTO paused FROM public.financial_controls WHERE id = 1;
  IF coalesce(paused, false) THEN RAISE EXCEPTION 'TRANSFERS_PAUSED'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.wallets WHERE user_id = p_user_id AND lower(address) = lower(p_from)) THEN
    RAISE EXCEPTION 'WALLET_NOT_LINKED';
  END IF;
  PERFORM public.claim_tx_hash(p_tx_hash, 'transfer', p_user_id::text || ':' || p_idem);
  INSERT INTO public.token_transfers (user_id, from_address, to_address, amount, chain_id, tx_hash, gas_estimate, idempotency_key)
  VALUES (p_user_id, p_from, p_to, p_amount, p_chain_id, lower(p_tx_hash), p_gas, p_idem) RETURNING * INTO t;
  PERFORM public.log_financial_event('transfer', t.id::text, 'submitted', p_user_id, p_user_id, jsonb_build_object('tx_hash', t.tx_hash, 'amount', p_amount));
  RETURN t;
END;
$$;

CREATE OR REPLACE FUNCTION public.settle_token_transfer(
  p_transfer_id uuid, p_success boolean, p_block bigint, p_block_hash text, p_confirmations int, p_reason text
) RETURNS public.token_transfers
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t public.token_transfers;
BEGIN
  SELECT * INTO t FROM public.token_transfers WHERE id = p_transfer_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF t.status <> 'submitted' THEN RETURN t; END IF;
  IF p_success THEN
    UPDATE public.token_transfers SET status = 'confirmed', block_number = p_block, block_hash = p_block_hash,
      confirmations = p_confirmations, confirmed_at = now() WHERE id = t.id RETURNING * INTO t;
    INSERT INTO public.transactions (user_id, type, amount, symbol, status, tx_hash, block_number, chain_id, confirmed_at, metadata)
    VALUES (t.user_id, 'transfer_out', t.amount, 'TOKEN', 'confirmed', t.tx_hash, p_block, t.chain_id, now(), jsonb_build_object('transfer_id', t.id, 'to', t.to_address));
  ELSE
    UPDATE public.token_transfers SET status = 'failed', failure_reason = left(p_reason, 300) WHERE id = t.id RETURNING * INTO t;
  END IF;
  PERFORM public.log_financial_event('transfer', t.id::text, t.status, NULL, t.user_id, jsonb_build_object('block', p_block, 'reason', left(p_reason, 300)));
  RETURN t;
END;
$$;

-- ─── 7. Background jobs ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.background_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'dead')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  locked_until timestamptz,
  last_error text,
  result jsonb,
  idempotency_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_background_jobs_due ON public.background_jobs (status, run_at);
CREATE INDEX IF NOT EXISTS idx_background_jobs_type ON public.background_jobs (job_type, status);

CREATE OR REPLACE FUNCTION public.enqueue_job(p_type text, p_payload jsonb, p_idem text, p_run_at timestamptz DEFAULT now(), p_max_attempts int DEFAULT 5)
RETURNS public.background_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE j public.background_jobs;
BEGIN
  IF p_idem IS NOT NULL THEN
    SELECT * INTO j FROM public.background_jobs WHERE idempotency_key = p_idem;
    IF FOUND THEN RETURN j; END IF;
  END IF;
  INSERT INTO public.background_jobs (job_type, payload, idempotency_key, run_at, max_attempts)
  VALUES (p_type, coalesce(p_payload, '{}'::jsonb), p_idem, coalesce(p_run_at, now()), p_max_attempts)
  ON CONFLICT (idempotency_key) DO NOTHING RETURNING * INTO j;
  IF j.id IS NULL THEN SELECT * INTO j FROM public.background_jobs WHERE idempotency_key = p_idem; END IF;
  RETURN j;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_next_job(p_worker text, p_types text[], p_lease_seconds int DEFAULT 120)
RETURNS public.background_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE j public.background_jobs;
BEGIN
  SELECT * INTO j FROM public.background_jobs
  WHERE job_type = ANY (p_types)
    AND ((status = 'queued' AND run_at <= now()) OR (status = 'running' AND locked_until < now()))
  ORDER BY run_at ASC
  FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF j.attempts >= j.max_attempts THEN
    UPDATE public.background_jobs SET status = 'dead', locked_by = NULL, locked_until = NULL, updated_at = now(),
      last_error = coalesce(last_error, 'Lease expired after max attempts') WHERE id = j.id;
    RETURN NULL;
  END IF;
  UPDATE public.background_jobs
  SET status = 'running', attempts = attempts + 1, locked_by = p_worker,
      locked_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
  WHERE id = j.id RETURNING * INTO j;
  RETURN j;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_job(p_job_id uuid, p_worker text, p_result jsonb)
RETURNS public.background_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE j public.background_jobs;
BEGIN
  UPDATE public.background_jobs SET status = 'succeeded', result = p_result, locked_by = NULL, locked_until = NULL, last_error = NULL, updated_at = now()
  WHERE id = p_job_id AND locked_by = p_worker AND status = 'running' RETURNING * INTO j;
  IF NOT FOUND THEN RAISE EXCEPTION 'JOB_NOT_OWNED'; END IF;
  RETURN j;
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_job(p_job_id uuid, p_worker text, p_error text, p_retry_delay_s int DEFAULT 30, p_fatal boolean DEFAULT false)
RETURNS public.background_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE j public.background_jobs;
BEGIN
  SELECT * INTO j FROM public.background_jobs WHERE id = p_job_id AND locked_by = p_worker AND status = 'running' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'JOB_NOT_OWNED'; END IF;
  IF p_fatal OR j.attempts >= j.max_attempts THEN
    UPDATE public.background_jobs SET status = 'dead', last_error = left(p_error, 500), locked_by = NULL, locked_until = NULL, updated_at = now() WHERE id = j.id RETURNING * INTO j;
  ELSE
    UPDATE public.background_jobs
    SET status = 'queued', last_error = left(p_error, 500), locked_by = NULL, locked_until = NULL,
        run_at = now() + make_interval(secs => p_retry_delay_s * power(2, j.attempts - 1)::int), updated_at = now()
    WHERE id = j.id RETURNING * INTO j;
  END IF;
  RETURN j;
END;
$$;

-- ─── 8. Blockchain events, reserves & reconciliation ────────────────────────
CREATE TABLE IF NOT EXISTS public.blockchain_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chain_id int NOT NULL,
  tx_hash text NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  log_index int NOT NULL DEFAULT 0,
  block_number bigint NOT NULL,
  block_hash text NOT NULL,
  contract_address text NOT NULL,
  event_name text NOT NULL,
  args jsonb NOT NULL DEFAULT '{}'::jsonb,
  module text,
  ref_id text,
  status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'orphaned')),
  observed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_id, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_blockchain_events_block ON public.blockchain_events (chain_id, block_number DESC);
CREATE INDEX IF NOT EXISTS idx_blockchain_events_status ON public.blockchain_events (status);

CREATE TABLE IF NOT EXISTS public.reserve_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL DEFAULT 'treasury',
  chain_id int NOT NULL,
  token_address text NOT NULL,
  holder_address text NOT NULL,
  verified_balance numeric(36, 18) NOT NULL CHECK (verified_balance >= 0),
  block_number bigint NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_reserve_snapshots_latest ON public.reserve_snapshots (source, observed_at DESC);

CREATE TABLE IF NOT EXISTS public.financial_reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  triggered_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ledger_liability numeric(36, 18) NOT NULL,
  verified_reserve numeric(36, 18),
  reserve_age_seconds int,
  backed boolean NOT NULL,
  discrepancies jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL CHECK (status IN ('ok', 'discrepancy', 'unverifiable')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.ledger_total_liability()
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(sum(amount), 0)::numeric(36, 18) FROM public.ledger_entries
  WHERE type IN ('deposit', 'reward', 'adjustment', 'withdrawal_paid');
$$;

CREATE OR REPLACE FUNCTION public.user_redeemable(uid uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT GREATEST(0, LEAST(
    (SELECT available FROM public.user_balance(uid)),
    (SELECT coalesce(sum(amount), 0) FROM public.ledger_entries WHERE user_id = uid AND type IN ('deposit', 'reward', 'withdrawal_paid'))
  ))::numeric(36, 18);
$$;

CREATE OR REPLACE FUNCTION public.conversion_backing_check(p_amount numeric, p_max_age_seconds int DEFAULT 900)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE snap public.reserve_snapshots; liab numeric(36, 18); age int; ok boolean; reason text;
BEGIN
  liab := public.ledger_total_liability();
  SELECT * INTO snap FROM public.reserve_snapshots WHERE source = 'treasury' ORDER BY observed_at DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'NO_VERIFIED_RESERVE', 'liability', liab);
  END IF;
  age := extract(epoch FROM (now() - snap.observed_at))::int;
  IF age > p_max_age_seconds THEN ok := false; reason := 'RESERVE_STALE';
  ELSIF snap.verified_balance < liab THEN ok := false; reason := 'UNDERCOLLATERALIZED';
  ELSIF snap.verified_balance < p_amount THEN ok := false; reason := 'INSUFFICIENT_RESERVE';
  ELSE ok := true; reason := NULL; END IF;
  RETURN jsonb_build_object('ok', ok, 'reason', reason, 'liability', liab, 'reserve', snap.verified_balance, 'age_seconds', age, 'block_number', snap.block_number);
END;
$$;

CREATE OR REPLACE FUNCTION public.run_financial_reconciliation(p_actor uuid)
RETURNS public.financial_reconciliation_runs LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE run public.financial_reconciliation_runs; snap public.reserve_snapshots; liab numeric(36, 18); disc jsonb := '[]'::jsonb; st text; neg int;
BEGIN
  liab := public.ledger_total_liability();
  SELECT * INTO snap FROM public.reserve_snapshots WHERE source = 'treasury' ORDER BY observed_at DESC LIMIT 1;

  SELECT count(*) INTO neg FROM (
    SELECT user_id FROM public.ledger_entries GROUP BY user_id
    HAVING sum(CASE WHEN type IN ('deposit','reward','adjustment','withdrawal_hold','withdrawal_release') THEN amount ELSE 0 END) < 0
  ) x;
  IF neg > 0 THEN disc := disc || jsonb_build_object('code', 'NEGATIVE_USER_BALANCES', 'count', neg); END IF;

  IF EXISTS (SELECT 1 FROM public.reward_pools WHERE reserved_amount + claimed_amount > total_funded) THEN
    disc := disc || jsonb_build_object('code', 'POOL_INSOLVENT');
  END IF;
  IF NOT (public.token_supply_reconciliation() ->> 'ok')::boolean THEN
    disc := disc || jsonb_build_object('code', 'SUPPLY_RECONCILIATION_FAILED');
  END IF;
  IF EXISTS (SELECT 1 FROM public.withdrawal_requests w WHERE w.status IN ('pending','approved','submitted')
       AND NOT EXISTS (SELECT 1 FROM public.ledger_entries l WHERE l.ref_type = 'withdrawal' AND l.ref_id = w.id::text AND l.type = 'withdrawal_hold')) THEN
    disc := disc || jsonb_build_object('code', 'WITHDRAWAL_WITHOUT_HOLD');
  END IF;

  IF snap.id IS NULL THEN st := 'unverifiable';
  ELSIF snap.verified_balance < liab THEN st := 'discrepancy'; disc := disc || jsonb_build_object('code', 'UNDERCOLLATERALIZED', 'shortfall', liab - snap.verified_balance);
  ELSIF jsonb_array_length(disc) > 0 THEN st := 'discrepancy';
  ELSE st := 'ok'; END IF;
  IF st = 'unverifiable' AND jsonb_array_length(disc) > 0 THEN st := 'discrepancy'; END IF;

  INSERT INTO public.financial_reconciliation_runs (triggered_by, ledger_liability, verified_reserve, reserve_age_seconds, backed, discrepancies, status)
  VALUES (p_actor, liab, snap.verified_balance, CASE WHEN snap.id IS NULL THEN NULL ELSE extract(epoch FROM (now() - snap.observed_at))::int END,
          coalesce(snap.verified_balance >= liab, false), disc, st)
  RETURNING * INTO run;
  RETURN run;
END;
$$;

-- ─── 9. Withdrawal payout pipeline ──────────────────────────────────────────
ALTER TABLE public.withdrawal_requests
  ADD COLUMN IF NOT EXISTS fee_amount numeric(36, 18) NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
  ADD COLUMN IF NOT EXISTS payout_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS confirmed_block bigint,
  ADD COLUMN IF NOT EXISTS confirmations int,
  ADD COLUMN IF NOT EXISTS failure_reason text,
  ADD COLUMN IF NOT EXISTS second_approver uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS second_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS payout_queued_at timestamptz,
  ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_withdrawal_idempotency ON public.withdrawal_requests (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'public.withdrawal_requests'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%status%pending%'
  LOOP
    EXECUTE format('ALTER TABLE public.withdrawal_requests DROP CONSTRAINT %I', c);
  END LOOP;
  ALTER TABLE public.withdrawal_requests ADD CONSTRAINT withdrawal_requests_status_check
    CHECK (status IN ('pending', 'approved', 'rejected', 'submitted', 'processed', 'cancelled', 'failed'));
END $$;

-- Replace creation: adds configurable fee, pause check and idempotency (same signature)
CREATE OR REPLACE FUNCTION public.user_panel_withdrawal_create(uid uuid, payload jsonb)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  kyc text; wid uuid; amt numeric(36, 18); min_amt numeric(36, 18); max_amt numeric(36, 18);
  avail numeric(36, 18); sym text; addr text; ctrl public.financial_controls; fee numeric(36, 18); idem text;
BEGIN
  SELECT kyc_status INTO kyc FROM public.profiles WHERE id = uid FOR UPDATE;
  IF kyc IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'KYC_REQUIRED'; END IF;

  idem := nullif(payload->>'idempotencyKey', '');
  IF idem IS NOT NULL THEN
    SELECT id INTO wid FROM public.withdrawal_requests WHERE user_id = uid AND idempotency_key = idem;
    IF FOUND THEN RETURN wid; END IF;
  END IF;

  SELECT * INTO ctrl FROM public.financial_controls WHERE id = 1;
  IF coalesce(ctrl.withdrawals_paused, false) THEN RAISE EXCEPTION 'WITHDRAWALS_PAUSED'; END IF;

  IF EXISTS (SELECT 1 FROM public.withdrawal_requests WHERE user_id = uid AND status IN ('pending', 'approved', 'submitted')) THEN
    RAISE EXCEPTION 'WITHDRAWAL_PENDING';
  END IF;

  addr := coalesce(payload->>'walletAddress', '');
  IF addr !~ '^0x[0-9a-fA-F]{40}$' THEN RAISE EXCEPTION 'INVALID_WALLET'; END IF;

  amt := (payload->>'amount')::numeric(36, 18);
  min_amt := coalesce(nullif(payload->>'minAmount', '')::numeric(36, 18), 0.01::numeric(36, 18));
  max_amt := coalesce(nullif(payload->>'maxAmount', '')::numeric(36, 18), 1000000::numeric(36, 18));
  IF amt IS NULL OR amt <= 0 OR amt < min_amt OR amt > max_amt THEN RAISE EXCEPTION 'INVALID_AMOUNT'; END IF;

  fee := trunc(amt * coalesce(ctrl.withdrawal_fee_bps, 0) / 10000, 18) + coalesce(ctrl.withdrawal_fee_flat, 0);
  IF fee >= amt THEN RAISE EXCEPTION 'INVALID_AMOUNT'; END IF;

  SELECT b.available INTO avail FROM public.user_balance(uid) AS b;
  IF avail < amt THEN RAISE EXCEPTION 'INSUFFICIENT_BALANCE'; END IF;

  sym := coalesce(nullif(trim(payload->>'symbol'), ''), 'TOKEN');

  INSERT INTO public.withdrawal_requests (user_id, amount, symbol, wallet_address, note, status, fee_amount, idempotency_key)
  VALUES (uid, amt, sym, addr, payload->>'note', 'pending', fee, idem)
  RETURNING id INTO wid;

  INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
  VALUES (uid, 'withdrawal_hold', -amt, sym, 'withdrawal', wid::text, 'Withdrawal hold', uid);

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (uid, 'Withdrawal requested', 'Withdrawal request submitted. Processing within 1-3 business days.', 'info', '/withdrawals', 'withdrawal');

  INSERT INTO public.financial_events (module, ref_id, event, actor_id, user_id, data)
  VALUES ('withdrawal', wid::text, 'requested', uid, uid, jsonb_build_object('amount', amt, 'fee', fee));
  RETURN wid;
END $$;

CREATE OR REPLACE FUNCTION public.admin_withdrawal_second_approve(p_admin uuid, p_wid uuid)
RETURNS public.withdrawal_requests LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE w public.withdrawal_requests;
BEGIN
  SELECT * INTO w FROM public.withdrawal_requests WHERE id = p_wid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF w.status <> 'approved' THEN RAISE EXCEPTION 'INVALID_STATUS_TRANSITION'; END IF;
  IF w.reviewed_by IS NOT DISTINCT FROM p_admin THEN RAISE EXCEPTION 'SECOND_APPROVER_MUST_DIFFER'; END IF;
  UPDATE public.withdrawal_requests SET second_approver = p_admin, second_approved_at = now() WHERE id = w.id RETURNING * INTO w;
  PERFORM public.log_financial_event('withdrawal', w.id::text, 'second_approved', p_admin, w.user_id, '{}'::jsonb);
  RETURN w;
END;
$$;

CREATE OR REPLACE FUNCTION public.queue_withdrawal_payout(p_admin uuid, p_wid uuid)
RETURNS public.background_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE w public.withdrawal_requests; ctrl public.financial_controls; backing jsonb; redeem numeric(36, 18); j public.background_jobs;
BEGIN
  SELECT * INTO w FROM public.withdrawal_requests WHERE id = p_wid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF w.status <> 'approved' THEN RAISE EXCEPTION 'INVALID_STATUS_TRANSITION'; END IF;

  SELECT * INTO ctrl FROM public.financial_controls WHERE id = 1;
  IF coalesce(ctrl.withdrawals_paused, false) THEN RAISE EXCEPTION 'WITHDRAWALS_PAUSED'; END IF;
  IF ctrl.dual_approval_threshold IS NOT NULL AND w.amount >= ctrl.dual_approval_threshold
     AND (w.second_approver IS NULL OR w.second_approver IS NOT DISTINCT FROM w.reviewed_by) THEN
    RAISE EXCEPTION 'SECOND_APPROVAL_REQUIRED';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.wallets WHERE user_id = w.user_id AND lower(address) = lower(w.wallet_address)) THEN
    RAISE EXCEPTION 'WALLET_NOT_LINKED';
  END IF;

  -- Redeemable = deposits + claimed rewards (never unbacked admin adjustments). The hold has
  -- already left `available`, so add it back before comparing.
  SELECT LEAST(
           (SELECT available FROM public.user_balance(w.user_id)) + w.amount,
           (SELECT coalesce(sum(amount), 0) FROM public.ledger_entries WHERE user_id = w.user_id AND type IN ('deposit', 'reward', 'withdrawal_paid'))
         ) INTO redeem;
  IF redeem < w.amount THEN RAISE EXCEPTION 'NOT_REDEEMABLE'; END IF;
  -- Verify against the independently observed on-chain reserve, never admin-entered numbers.
  backing := public.conversion_backing_check(w.amount);
  IF NOT (backing ->> 'ok')::boolean THEN
    RAISE EXCEPTION 'UNBACKED_%', coalesce(backing ->> 'reason', 'UNKNOWN');
  END IF;

  UPDATE public.withdrawal_requests SET payout_queued_at = now() WHERE id = w.id;
  j := public.enqueue_job('withdrawal_payout', jsonb_build_object('withdrawal_id', w.id), 'withdrawal:' || w.id::text, now(), 5);
  PERFORM public.log_financial_event('withdrawal', w.id::text, 'payout_queued', p_admin, w.user_id, jsonb_build_object('job_id', j.id));
  RETURN j;
END;
$$;

CREATE OR REPLACE FUNCTION public.withdrawal_mark_submitted(p_wid uuid, p_tx_hash text, p_actor uuid)
RETURNS public.withdrawal_requests LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE w public.withdrawal_requests;
BEGIN
  SELECT * INTO w FROM public.withdrawal_requests WHERE id = p_wid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF w.status = 'submitted' AND lower(w.tx_hash) = lower(p_tx_hash) THEN RETURN w; END IF;
  IF w.status <> 'approved' THEN RAISE EXCEPTION 'INVALID_STATUS_TRANSITION'; END IF;
  PERFORM public.claim_tx_hash(p_tx_hash, 'withdrawal', w.id::text);
  UPDATE public.withdrawal_requests
  SET status = 'submitted', tx_hash = lower(p_tx_hash), submitted_at = now(), payout_attempts = payout_attempts + 1
  WHERE id = w.id RETURNING * INTO w;
  PERFORM public.log_financial_event('withdrawal', w.id::text, 'submitted', p_actor, w.user_id, jsonb_build_object('tx_hash', lower(p_tx_hash)));
  RETURN w;
END;
$$;

CREATE OR REPLACE FUNCTION public.withdrawal_settle(p_wid uuid, p_tx_hash text, p_block bigint, p_confirmations int, p_actor uuid)
RETURNS public.withdrawal_requests LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE w public.withdrawal_requests;
BEGIN
  SELECT * INTO w FROM public.withdrawal_requests WHERE id = p_wid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF w.status = 'processed' THEN RETURN w; END IF;
  IF w.status <> 'submitted' OR lower(w.tx_hash) IS DISTINCT FROM lower(p_tx_hash) THEN RAISE EXCEPTION 'INVALID_STATUS_TRANSITION'; END IF;

  UPDATE public.withdrawal_requests
  SET status = 'processed', processed_at = now(), confirmed_block = p_block, confirmations = p_confirmations
  WHERE id = w.id RETURNING * INTO w;

  INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
  VALUES (w.user_id, 'withdrawal_paid', -w.amount, w.symbol, 'withdrawal', w.id::text, 'Withdrawal paid: ' || w.tx_hash, p_actor)
  ON CONFLICT (ref_type, ref_id, type) DO NOTHING;

  INSERT INTO public.transactions (user_id, type, amount, symbol, status, tx_hash, block_number, confirmed_at, metadata)
  VALUES (w.user_id, 'transfer_out', w.amount - w.fee_amount, w.symbol, 'confirmed', w.tx_hash, p_block, now(),
          jsonb_build_object('withdrawal_id', w.id, 'fee', w.fee_amount));

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (w.user_id, 'Withdrawal paid', 'Your withdrawal of ' || w.amount::text || ' ' || w.symbol || ' has been paid.', 'success', '/transactions', 'transaction');

  PERFORM public.log_financial_event('withdrawal', w.id::text, 'settled', p_actor, w.user_id, jsonb_build_object('block', p_block, 'confirmations', p_confirmations));
  RETURN w;
END;
$$;

-- On failure the hold is either kept (retry) or released back to the user (final failure)
CREATE OR REPLACE FUNCTION public.withdrawal_fail_payout(p_wid uuid, p_reason text, p_actor uuid, p_release boolean DEFAULT false)
RETURNS public.withdrawal_requests LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE w public.withdrawal_requests;
BEGIN
  SELECT * INTO w FROM public.withdrawal_requests WHERE id = p_wid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF w.status NOT IN ('approved', 'submitted') THEN RAISE EXCEPTION 'INVALID_STATUS_TRANSITION'; END IF;

  IF p_release THEN
    UPDATE public.withdrawal_requests SET status = 'failed', failure_reason = left(p_reason, 500) WHERE id = w.id RETURNING * INTO w;
    INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
    VALUES (w.user_id, 'withdrawal_release', w.amount, w.symbol, 'withdrawal', w.id::text, 'Withdrawal payout failed: ' || left(p_reason, 200), p_actor)
    ON CONFLICT (ref_type, ref_id, type) DO NOTHING;
    INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
    VALUES (w.user_id, 'Withdrawal failed', 'Your withdrawal could not be completed. The funds were returned to your available balance.', 'warning', '/withdrawals', 'withdrawal');
  ELSE
    UPDATE public.withdrawal_requests SET status = 'approved', tx_hash = NULL, failure_reason = left(p_reason, 500) WHERE id = w.id RETURNING * INTO w;
  END IF;
  PERFORM public.log_financial_event('withdrawal', w.id::text, CASE WHEN p_release THEN 'failed_released' ELSE 'failed_retryable' END, p_actor, w.user_id, jsonb_build_object('reason', left(p_reason, 500)));
  RETURN w;
END;
$$;

-- Keep the legacy manual settlement path replay-safe across modules too
CREATE OR REPLACE FUNCTION public.admin_withdrawal_mark_paid(admin_id uuid, wid uuid, p_tx_hash text)
RETURNS public.withdrawal_requests
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE w public.withdrawal_requests; updated_row public.withdrawal_requests;
BEGIN
  IF coalesce(p_tx_hash, '') !~ '^0x[0-9a-fA-F]{64}$' THEN RAISE EXCEPTION 'INVALID_TX_HASH'; END IF;
  SELECT * INTO w FROM public.withdrawal_requests WHERE id = wid FOR UPDATE;
  IF w.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF w.status IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'INVALID_STATUS_TRANSITION'; END IF;

  IF EXISTS (SELECT 1 FROM public.withdrawal_requests WHERE lower(tx_hash) = lower(p_tx_hash) AND id <> wid)
     OR EXISTS (SELECT 1 FROM public.transactions WHERE lower(tx_hash) = lower(p_tx_hash)) THEN
    RAISE EXCEPTION 'DUPLICATE_TX_HASH';
  END IF;
  PERFORM public.claim_tx_hash(p_tx_hash, 'withdrawal', wid::text);

  UPDATE public.withdrawal_requests SET status = 'processed', tx_hash = p_tx_hash, processed_at = now()
  WHERE id = wid RETURNING * INTO updated_row;

  INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
  VALUES (w.user_id, 'withdrawal_paid', -w.amount, w.symbol, 'withdrawal', wid::text, 'Withdrawal paid: ' || p_tx_hash, admin_id);

  INSERT INTO public.transactions (user_id, type, amount, symbol, status, tx_hash, confirmed_at)
  VALUES (w.user_id, 'transfer_out', w.amount, w.symbol, 'confirmed', p_tx_hash, now());

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (w.user_id, 'Withdrawal paid', 'Your withdrawal of ' || w.amount::text || ' ' || w.symbol || ' has been paid.', 'success', '/transactions', 'transaction');

  PERFORM public.log_financial_event('withdrawal', wid::text, 'settled_manual', admin_id, w.user_id, jsonb_build_object('tx_hash', p_tx_hash));
  RETURN updated_row;
END $$;

-- ─── 10. RLS & grants ───────────────────────────────────────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['used_tx_hashes','idempotency_records','financial_events','presale_settings','token_purchases',
    'token_allocations','vesting_schedules','vesting_release_events','token_transfers','background_jobs',
    'blockchain_events','reserve_snapshots','financial_reconciliation_runs']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

DROP POLICY IF EXISTS "Users read own purchases" ON public.token_purchases;
CREATE POLICY "Users read own purchases" ON public.token_purchases FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users read own transfers" ON public.token_transfers;
CREATE POLICY "Users read own transfers" ON public.token_transfers FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users read own vesting" ON public.vesting_schedules;
CREATE POLICY "Users read own vesting" ON public.vesting_schedules FOR SELECT TO authenticated USING (auth.uid() = beneficiary_user_id);
DROP POLICY IF EXISTS "Users read own vesting releases" ON public.vesting_release_events;
CREATE POLICY "Users read own vesting releases" ON public.vesting_release_events FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.vesting_schedules s WHERE s.id = schedule_id AND s.beneficiary_user_id = auth.uid()));
DROP POLICY IF EXISTS "Users read own financial events" ON public.financial_events;
CREATE POLICY "Users read own financial events" ON public.financial_events FOR SELECT TO authenticated USING (auth.uid() = user_id);
GRANT SELECT ON public.token_purchases, public.token_transfers, public.vesting_schedules, public.vesting_release_events, public.financial_events TO authenticated;

REVOKE ALL ON FUNCTION
  public.claim_tx_hash(text, text, text),
  public.log_financial_event(text, text, text, uuid, uuid, jsonb),
  public.create_token_purchase(uuid, uuid, numeric, text, text),
  public.verify_token_purchase_payment(uuid, text, numeric, uuid, boolean),
  public.mark_purchase_delivered(uuid, text, uuid),
  public.fail_token_purchase(uuid, text, uuid, text),
  public.expire_stale_purchases(),
  public.vesting_claimable(uuid, timestamptz),
  public.admin_set_token_allocation(uuid, text, numeric, text, text, text),
  public.admin_record_vesting_release(uuid, numeric, text, text, uuid),
  public.token_supply_reconciliation(),
  public.record_token_transfer(uuid, text, text, numeric, int, text, numeric, text),
  public.settle_token_transfer(uuid, boolean, bigint, text, int, text),
  public.enqueue_job(text, jsonb, text, timestamptz, int),
  public.claim_next_job(text, text[], int),
  public.complete_job(uuid, text, jsonb),
  public.fail_job(uuid, text, text, int, boolean),
  public.ledger_total_liability(),
  public.user_redeemable(uuid),
  public.conversion_backing_check(numeric, int),
  public.run_financial_reconciliation(uuid),
  public.admin_withdrawal_second_approve(uuid, uuid),
  public.queue_withdrawal_payout(uuid, uuid),
  public.withdrawal_mark_submitted(uuid, text, uuid),
  public.withdrawal_settle(uuid, text, bigint, int, uuid),
  public.withdrawal_fail_payout(uuid, text, uuid, boolean),
  public.user_panel_withdrawal_create(uuid, jsonb),
  public.admin_withdrawal_mark_paid(uuid, uuid, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.claim_tx_hash(text, text, text),
  public.log_financial_event(text, text, text, uuid, uuid, jsonb),
  public.create_token_purchase(uuid, uuid, numeric, text, text),
  public.verify_token_purchase_payment(uuid, text, numeric, uuid, boolean),
  public.mark_purchase_delivered(uuid, text, uuid),
  public.fail_token_purchase(uuid, text, uuid, text),
  public.expire_stale_purchases(),
  public.vesting_claimable(uuid, timestamptz),
  public.admin_set_token_allocation(uuid, text, numeric, text, text, text),
  public.admin_record_vesting_release(uuid, numeric, text, text, uuid),
  public.token_supply_reconciliation(),
  public.record_token_transfer(uuid, text, text, numeric, int, text, numeric, text),
  public.settle_token_transfer(uuid, boolean, bigint, text, int, text),
  public.enqueue_job(text, jsonb, text, timestamptz, int),
  public.claim_next_job(text, text[], int),
  public.complete_job(uuid, text, jsonb),
  public.fail_job(uuid, text, text, int, boolean),
  public.ledger_total_liability(),
  public.user_redeemable(uuid),
  public.conversion_backing_check(numeric, int),
  public.run_financial_reconciliation(uuid),
  public.admin_withdrawal_second_approve(uuid, uuid),
  public.queue_withdrawal_payout(uuid, uuid),
  public.withdrawal_mark_submitted(uuid, text, uuid),
  public.withdrawal_settle(uuid, text, bigint, int, uuid),
  public.withdrawal_fail_payout(uuid, text, uuid, boolean),
  public.user_panel_withdrawal_create(uuid, jsonb),
  public.admin_withdrawal_mark_paid(uuid, uuid, text)
TO service_role;

COMMIT;
