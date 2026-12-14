-- 0023_financial_automation.sql
-- Additive, idempotent financial automation infrastructure:
--   - Independently funded reward pools with solvency constraints
--   - Immutable reward pool transaction log
--   - Emergency suspension controls (rewards_paused, withdrawals_paused, upgrades_paused)
--   - Atomic SECURITY DEFINER RPCs for pool funding, reward allocation, and user reward claims
-- Daily/monthly yield distribution remains strictly disabled (yield_distribution_enabled = false).

BEGIN;

-- 1. Independently funded reward pools
CREATE TABLE IF NOT EXISTS public.reward_pools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  source_type text NOT NULL CHECK (source_type IN ('product_revenue', 'service_revenue', 'treasury_grant', 'ecosystem_reserve')),
  symbol text NOT NULL DEFAULT 'TOKEN',
  total_funded numeric(36, 18) NOT NULL DEFAULT 0 CHECK (total_funded >= 0),
  reserved_amount numeric(36, 18) NOT NULL DEFAULT 0 CHECK (reserved_amount >= 0),
  claimed_amount numeric(36, 18) NOT NULL DEFAULT 0 CHECK (claimed_amount >= 0),
  available_amount numeric(36, 18) GENERATED ALWAYS AS (total_funded - reserved_amount - claimed_amount) STORED,
  is_active boolean NOT NULL DEFAULT true,
  yield_distribution_enabled boolean NOT NULL DEFAULT false CHECK (yield_distribution_enabled = false),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_reward_pool_solvency CHECK (reserved_amount + claimed_amount <= total_funded)
);

INSERT INTO public.reward_pools (name, source_type, symbol)
VALUES ('Product & Service Revenue Pool', 'product_revenue', 'TOKEN')
ON CONFLICT (name) DO NOTHING;

ALTER TABLE public.reward_pools ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Staff can read reward_pools" ON public.reward_pools;
CREATE POLICY "Staff can read reward_pools" ON public.reward_pools
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND (is_admin = true OR role IN ('admin', 'moderator')))
  );
REVOKE INSERT, UPDATE, DELETE ON public.reward_pools FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.reward_pools TO authenticated;
GRANT ALL ON public.reward_pools TO service_role;

-- 2. Immutable reward pool transactions
CREATE TABLE IF NOT EXISTS public.reward_pool_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id uuid NOT NULL REFERENCES public.reward_pools(id) ON DELETE RESTRICT,
  tx_type text NOT NULL CHECK (tx_type IN ('fund', 'allocate', 'release', 'claim')),
  amount numeric(36, 18) NOT NULL CHECK (amount > 0),
  reference_id text,
  idempotency_key text UNIQUE,
  notes text,
  actor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reward_pool_tx_pool_created
  ON public.reward_pool_transactions (pool_id, created_at DESC);

ALTER TABLE public.reward_pool_transactions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Staff can read reward_pool_transactions" ON public.reward_pool_transactions;
CREATE POLICY "Staff can read reward_pool_transactions" ON public.reward_pool_transactions
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND (is_admin = true OR role IN ('admin', 'moderator')))
  );
REVOKE INSERT, UPDATE, DELETE ON public.reward_pool_transactions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.reward_pool_transactions TO authenticated;
GRANT ALL ON public.reward_pool_transactions TO service_role;

-- 3. Emergency suspension controls
CREATE TABLE IF NOT EXISTS public.financial_controls (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  rewards_paused boolean NOT NULL DEFAULT false,
  withdrawals_paused boolean NOT NULL DEFAULT false,
  upgrades_paused boolean NOT NULL DEFAULT false,
  yield_distribution_enabled boolean NOT NULL DEFAULT false CHECK (yield_distribution_enabled = false),
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.financial_controls (id, rewards_paused, withdrawals_paused, upgrades_paused, yield_distribution_enabled)
VALUES (1, false, false, false, false)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.financial_controls ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Authenticated can read financial_controls" ON public.financial_controls;
CREATE POLICY "Authenticated can read financial_controls" ON public.financial_controls
  FOR SELECT USING (true);
REVOKE INSERT, UPDATE, DELETE ON public.financial_controls FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.financial_controls TO anon, authenticated;
GRANT ALL ON public.financial_controls TO service_role;

-- 4. Link rewards to pools + idempotency key
ALTER TABLE public.rewards ADD COLUMN IF NOT EXISTS pool_id uuid REFERENCES public.reward_pools(id) ON DELETE SET NULL;
ALTER TABLE public.rewards ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_rewards_idempotency_key
  ON public.rewards (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_reward_claim_ref
  ON public.ledger_entries (ref_type, ref_id)
  WHERE ref_type = 'reward_claim' AND ref_id IS NOT NULL;

-- 5. Atomic RPCs
CREATE OR REPLACE FUNCTION public.admin_fund_reward_pool(
  p_admin_id uuid,
  p_pool_id uuid,
  p_amount numeric,
  p_reference_id text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS public.reward_pools
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pool public.reward_pools%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT' USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.reward_pool_transactions WHERE idempotency_key = p_idempotency_key
  ) THEN
    SELECT * INTO v_pool FROM public.reward_pools WHERE id = p_pool_id;
    RETURN v_pool;
  END IF;

  SELECT * INTO v_pool FROM public.reward_pools WHERE id = p_pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'POOL_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.reward_pools
  SET total_funded = total_funded + p_amount,
      updated_at = now()
  WHERE id = p_pool_id
  RETURNING * INTO v_pool;

  INSERT INTO public.reward_pool_transactions (pool_id, tx_type, amount, reference_id, idempotency_key, notes, actor_id)
  VALUES (p_pool_id, 'fund', p_amount, p_reference_id, p_idempotency_key, p_notes, p_admin_id);

  INSERT INTO public.admin_audit_log (admin_id, action, reason, metadata)
  VALUES (
    p_admin_id,
    'reward_pool_fund',
    p_notes,
    jsonb_build_object('pool_id', p_pool_id, 'amount', p_amount::text, 'reference_id', p_reference_id)
  );

  RETURN v_pool;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_allocate_pool_reward(
  p_admin_id uuid,
  p_pool_id uuid,
  p_user_id uuid,
  p_amount numeric,
  p_source text DEFAULT 'bonus',
  p_idempotency_key text DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS public.rewards
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_paused boolean;
  v_pool public.reward_pools%ROWTYPE;
  v_reward public.rewards%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT' USING ERRCODE = '22023';
  END IF;

  SELECT rewards_paused INTO v_paused FROM public.financial_controls WHERE id = 1;
  IF COALESCE(v_paused, false) THEN
    RAISE EXCEPTION 'REWARDS_PAUSED' USING ERRCODE = 'P0001';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_reward FROM public.rewards WHERE idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN v_reward;
    END IF;
  END IF;

  SELECT * INTO v_pool FROM public.reward_pools WHERE id = p_pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'POOL_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF NOT v_pool.is_active THEN
    RAISE EXCEPTION 'POOL_INACTIVE' USING ERRCODE = 'P0001';
  END IF;
  IF (v_pool.total_funded - v_pool.reserved_amount - v_pool.claimed_amount) < p_amount THEN
    RAISE EXCEPTION 'INSUFFICIENT_POOL_RESERVES' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.reward_pools
  SET reserved_amount = reserved_amount + p_amount,
      updated_at = now()
  WHERE id = p_pool_id;

  INSERT INTO public.rewards (user_id, amount, symbol, source, status, pool_id, idempotency_key)
  VALUES (p_user_id, p_amount, v_pool.symbol, p_source, 'claimable', p_pool_id, p_idempotency_key)
  RETURNING * INTO v_reward;

  INSERT INTO public.reward_pool_transactions (pool_id, tx_type, amount, reference_id, idempotency_key, notes, actor_id)
  VALUES (p_pool_id, 'allocate', p_amount, v_reward.id::text, p_idempotency_key, p_notes, p_admin_id);

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (
    p_user_id,
    'Reward allocated',
    format('You received a %s %s reward ready to claim.', p_amount::text, v_pool.symbol),
    'reward',
    '/rewards',
    'internal'
  );

  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, reason, metadata)
  VALUES (
    p_admin_id,
    'reward_allocate',
    p_user_id,
    p_notes,
    jsonb_build_object('pool_id', p_pool_id, 'reward_id', v_reward.id, 'amount', p_amount::text, 'source', p_source)
  );

  RETURN v_reward;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_pool_reward(
  p_user_id uuid,
  p_reward_id uuid
)
RETURNS public.rewards
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_paused boolean;
  v_reward public.rewards%ROWTYPE;
BEGIN
  SELECT rewards_paused INTO v_paused FROM public.financial_controls WHERE id = 1;
  IF COALESCE(v_paused, false) THEN
    RAISE EXCEPTION 'REWARDS_PAUSED' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_reward
  FROM public.rewards
  WHERE id = p_reward_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REWARD_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_reward.status <> 'claimable' THEN
    RAISE EXCEPTION 'REWARD_NOT_CLAIMABLE' USING ERRCODE = 'P0001';
  END IF;

  IF v_reward.pool_id IS NOT NULL THEN
    PERFORM 1 FROM public.reward_pools WHERE id = v_reward.pool_id FOR UPDATE;
    UPDATE public.reward_pools
    SET reserved_amount = GREATEST(0, reserved_amount - v_reward.amount),
        claimed_amount = claimed_amount + v_reward.amount,
        updated_at = now()
    WHERE id = v_reward.pool_id;

    INSERT INTO public.reward_pool_transactions (pool_id, tx_type, amount, reference_id, actor_id, notes)
    VALUES (v_reward.pool_id, 'claim', v_reward.amount, v_reward.id::text, p_user_id, 'User claimed reward to available ledger');
  END IF;

  UPDATE public.rewards
  SET status = 'claimed',
      claimed_at = now()
  WHERE id = p_reward_id
  RETURNING * INTO v_reward;

  INSERT INTO public.ledger_entries (user_id, amount, symbol, type, ref_type, ref_id, note)
  VALUES (p_user_id, v_reward.amount, v_reward.symbol, 'reward', 'reward_claim', v_reward.id::text, 'Verified reward claim');

  RETURN v_reward;
END;
$$;

REVOKE ALL ON FUNCTION
  public.admin_fund_reward_pool(uuid, uuid, numeric, text, text, text),
  public.admin_allocate_pool_reward(uuid, uuid, uuid, numeric, text, text, text),
  public.claim_pool_reward(uuid, uuid)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.admin_fund_reward_pool(uuid, uuid, numeric, text, text, text),
  public.admin_allocate_pool_reward(uuid, uuid, uuid, numeric, text, text, text),
  public.claim_pool_reward(uuid, uuid)
TO service_role;

COMMIT;
