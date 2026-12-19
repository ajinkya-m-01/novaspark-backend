-- 0026_seven_level_income_ledger.sql
-- Income LEDGER for the 7-level plan: a record-only trail of every calculated level income.
--
-- Hard restrictions (do not relax without written legal approval):
--   * This ledger never credits a wallet, never touches ledger_entries / balances and never
--     releases or transfers funds. There is deliberately no "paid" or "released" status.
--   * Approval is disabled at database level: financial_controls.seven_level_income_approval_enabled
--     has CHECK (... = false). Turning it on needs a new, reviewed migration.
--   * Writes are service_role only. Members can only read their own rows.
-- Depends on: 0023 (financial_controls), 0025 (seven_level_distributions).

BEGIN;

-- 1. Approval switch (locked off).
ALTER TABLE public.financial_controls
  ADD COLUMN IF NOT EXISTS seven_level_income_approval_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.financial_controls
  DROP CONSTRAINT IF EXISTS financial_controls_seven_level_income_approval_locked;
ALTER TABLE public.financial_controls
  ADD CONSTRAINT financial_controls_seven_level_income_approval_locked
  CHECK (seven_level_income_approval_enabled = false);

-- 2. Income ledger: one row per calculated income (one per source payment / distribution).
CREATE TABLE IF NOT EXISTS public.seven_level_income_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  payer_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  source_payment_id uuid NOT NULL REFERENCES public.seven_level_distributions(id) ON DELETE RESTRICT,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 7),
  amount_usd numeric(18, 4) NOT NULL CHECK (amount_usd >= 0),
  cash_income_usd numeric(18, 4) NOT NULL DEFAULT 0 CHECK (cash_income_usd >= 0),
  status text NOT NULL DEFAULT 'blocked' CHECK (status IN ('pending', 'approved', 'rejected', 'blocked')),
  status_reason text,
  idempotency_key text NOT NULL,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sl_income_ledger_idempotency ON public.seven_level_income_ledger (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sl_income_ledger_source ON public.seven_level_income_ledger (source_payment_id);
CREATE INDEX IF NOT EXISTS idx_sl_income_ledger_member ON public.seven_level_income_ledger (member_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sl_income_ledger_status ON public.seven_level_income_ledger (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sl_income_ledger_level ON public.seven_level_income_ledger (level);

ALTER TABLE public.seven_level_income_ledger ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Members read own seven_level_income_ledger" ON public.seven_level_income_ledger;
CREATE POLICY "Members read own seven_level_income_ledger" ON public.seven_level_income_ledger
  FOR SELECT USING (auth.uid() = member_user_id);
REVOKE INSERT, UPDATE, DELETE ON public.seven_level_income_ledger FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.seven_level_income_ledger TO authenticated;
GRANT ALL ON public.seven_level_income_ledger TO service_role;

-- 3. Append-only event trail (system creation + every admin action).
CREATE TABLE IF NOT EXISTS public.seven_level_income_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ledger_id uuid NOT NULL REFERENCES public.seven_level_income_ledger(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  action text NOT NULL,
  from_status text,
  to_status text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sl_income_events_ledger ON public.seven_level_income_events (ledger_id, created_at);

ALTER TABLE public.seven_level_income_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.seven_level_income_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.seven_level_income_events TO service_role;

CREATE OR REPLACE FUNCTION public.sl_income_events_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'seven_level_income_events is append-only' USING ERRCODE = 'P0001';
END;
$$;
DROP TRIGGER IF EXISTS trg_sl_income_events_immutable ON public.seven_level_income_events;
CREATE TRIGGER trg_sl_income_events_immutable
  BEFORE UPDATE OR DELETE ON public.seven_level_income_events
  FOR EACH ROW EXECUTE FUNCTION public.sl_income_events_immutable();

-- 4. Record the income for one source payment. Idempotent: the same payment never creates two rows.
--    Starts 'blocked' unless the level's compensation is enabled; never moves money.
CREATE OR REPLACE FUNCTION public.record_seven_level_income(p_distribution_id uuid)
RETURNS public.seven_level_income_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_dist public.seven_level_distributions;
  v_row public.seven_level_income_ledger;
  v_enabled boolean;
  v_status text;
  v_reason text;
  v_key text := 'sl-income:' || p_distribution_id::text;
BEGIN
  SELECT * INTO v_dist FROM public.seven_level_distributions WHERE id = p_distribution_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DISTRIBUTION_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  SELECT compensation_enabled INTO v_enabled FROM public.seven_level_definitions WHERE level = v_dist.level;
  IF COALESCE(v_enabled, false) THEN
    v_status := 'pending';
    v_reason := NULL;
  ELSE
    v_status := 'blocked';
    v_reason := 'Compensation for this level is not approved (pending legal review)';
  END IF;

  INSERT INTO public.seven_level_income_ledger
    (member_user_id, payer_user_id, source_payment_id, level, amount_usd, cash_income_usd, status, status_reason, idempotency_key)
  VALUES
    (v_dist.beneficiary_user_id, v_dist.payer_user_id, v_dist.id, v_dist.level, v_dist.income_usd, v_dist.cash_income_usd, v_status, v_reason, v_key)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING * INTO v_row;

  IF v_row.id IS NULL THEN
    SELECT * INTO v_row FROM public.seven_level_income_ledger WHERE idempotency_key = v_key;
    RETURN v_row;
  END IF;

  INSERT INTO public.seven_level_income_events (ledger_id, actor_id, action, from_status, to_status, reason)
  VALUES (v_row.id, NULL, 'recorded', NULL, v_row.status, v_reason);

  RETURN v_row;
END;
$$;

-- 5. Record every distribution that has no ledger row yet (safe to run repeatedly).
CREATE OR REPLACE FUNCTION public.backfill_seven_level_income_ledger()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_count integer := 0;
BEGIN
  FOR v_id IN
    SELECT d.id FROM public.seven_level_distributions d
    WHERE NOT EXISTS (SELECT 1 FROM public.seven_level_income_ledger l WHERE l.source_payment_id = d.id)
    ORDER BY d.created_at
  LOOP
    PERFORM public.record_seven_level_income(v_id);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

-- 6. Admin review. Atomic: status change + event + admin_audit_log in one transaction.
--    approve / unblock are refused while approval is disabled (always, in this migration).
CREATE OR REPLACE FUNCTION public.review_seven_level_income(
  p_entry_id uuid,
  p_admin_id uuid,
  p_action text,
  p_reason text
) RETURNS public.seven_level_income_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.seven_level_income_ledger;
  v_new text;
  v_allowed boolean;
  v_enabled boolean;
  v_old text;
BEGIN
  IF p_action NOT IN ('approve', 'reject', 'block', 'unblock') THEN
    RAISE EXCEPTION 'INVALID_ACTION' USING ERRCODE = 'P0001';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN
    RAISE EXCEPTION 'REASON_REQUIRED' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_row FROM public.seven_level_income_ledger WHERE id = p_entry_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTRY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  v_old := v_row.status;
  v_new := CASE p_action
    WHEN 'approve' THEN 'approved'
    WHEN 'reject' THEN 'rejected'
    WHEN 'block' THEN 'blocked'
    ELSE 'pending'
  END;

  IF p_action IN ('approve', 'unblock') THEN
    SELECT seven_level_income_approval_enabled INTO v_enabled FROM public.financial_controls WHERE id = 1;
    IF NOT COALESCE(v_enabled, false) THEN
      RAISE EXCEPTION 'APPROVAL_DISABLED' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_allowed := CASE v_row.status
    WHEN 'pending' THEN p_action IN ('approve', 'reject', 'block')
    WHEN 'blocked' THEN p_action IN ('unblock', 'reject')
    WHEN 'approved' THEN p_action IN ('block', 'reject')
    ELSE false
  END;
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'INVALID_TRANSITION' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.seven_level_income_ledger
     SET status = v_new,
         status_reason = btrim(p_reason),
         reviewed_by = p_admin_id,
         reviewed_at = now(),
         updated_at = now()
   WHERE id = p_entry_id
   RETURNING * INTO v_row;

  INSERT INTO public.seven_level_income_events (ledger_id, actor_id, action, from_status, to_status, reason)
  VALUES (p_entry_id, p_admin_id, p_action, v_old, v_new, btrim(p_reason));

  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, reason, metadata)
  VALUES (p_admin_id, 'seven_level_income_' || p_action, v_row.member_user_id, btrim(p_reason),
          jsonb_build_object('ledger_id', p_entry_id, 'level', v_row.level, 'amount_usd', v_row.amount_usd, 'to_status', v_new));

  RETURN v_row;
END;
$$;

-- 7. Exact totals per status (numeric math in SQL). p_member NULL = everyone (admin view).
CREATE OR REPLACE FUNCTION public.seven_level_income_summary(p_member uuid DEFAULT NULL)
RETURNS TABLE (status text, entry_count bigint, total_usd numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT s.status, COUNT(l.id), COALESCE(SUM(l.amount_usd), 0)
  FROM (VALUES ('pending'), ('approved'), ('rejected'), ('blocked')) AS s(status)
  LEFT JOIN public.seven_level_income_ledger l
    ON l.status = s.status AND (p_member IS NULL OR l.member_user_id = p_member)
  GROUP BY s.status;
$$;

REVOKE EXECUTE ON FUNCTION public.record_seven_level_income(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.backfill_seven_level_income_ledger() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.review_seven_level_income(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.seven_level_income_summary(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_seven_level_income(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.backfill_seven_level_income_ledger() TO service_role;
GRANT EXECUTE ON FUNCTION public.review_seven_level_income(uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.seven_level_income_summary(uuid) TO service_role;

COMMIT;
