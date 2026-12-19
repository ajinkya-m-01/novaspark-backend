-- 0027_seven_level_atomic_distribution.sql
-- Safety + consistency for the 7-level plan. Depends on 0022, 0025 and 0026.
--
--   * distribute_seven_level_payment: ONE transaction for the distribution row, the income ledger
--     row, the member totals (with auto-upgrade), the coin supply and the upline cascade.
--     Formulas are NOT here: the per-level split and next-level fees are passed in (p_plan) from the
--     application's existing calculation, so nothing about the amounts changes.
--   * The real seven_level_definitions.compensation_enabled flag is enforced per level (fail closed).
--   * apply_seven_level_growth: compare-and-set on last_growth_at, additive, refuses unelapsed time.
--   * seven_level_income_reconciliation: compares ledger, distributions and member totals.
--
-- This file creates functions only. It does not enable approval, payouts, joining or compensation.

BEGIN;

-- 1. One distribution step (internal). Recurses to the upline when a member is auto-upgraded.
CREATE OR REPLACE FUNCTION public.sl_apply_distribution_step(
  p_beneficiary uuid,
  p_payer uuid,
  p_level integer,
  p_is_auto boolean,
  p_plan jsonb,
  p_depth integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_spec jsonb;
  v_enabled boolean;
  v_dist_id uuid;
  v_member public.seven_level_members;
  v_level integer;
  v_reserve numeric;
  v_spent numeric;
  v_next numeric;
  v_auto3 boolean;
  v_triggered jsonb := '[]'::jsonb;
  v_cascade jsonb := '[]'::jsonb;
  v_up jsonb;
  v_cnt integer;
  v_root uuid;
  v_fee numeric; v_upgrade numeric; v_donation numeric; v_income numeric;
  v_cash numeric; v_coin numeric; v_lock numeric;
BEGIN
  IF p_beneficiary IS NULL OR p_payer IS NULL OR p_beneficiary = p_payer THEN
    RETURN jsonb_build_object('distributed', false, 'reason', 'invalid_parties');
  END IF;
  IF p_depth > 8 THEN
    RETURN jsonb_build_object('distributed', false, 'reason', 'max_depth');
  END IF;

  SELECT e INTO v_spec FROM jsonb_array_elements(p_plan) e WHERE (e->>'level')::integer = p_level;
  IF v_spec IS NULL THEN
    RAISE EXCEPTION 'INVALID_PLAN' USING ERRCODE = 'P0001';
  END IF;

  -- Real database flag, fail closed (a missing definition counts as disabled).
  SELECT compensation_enabled INTO v_enabled FROM public.seven_level_definitions WHERE level = p_level;
  IF NOT COALESCE(v_enabled, false) THEN
    RETURN jsonb_build_object('distributed', false, 'reason', 'compensation_disabled', 'level', p_level);
  END IF;

  v_fee := (v_spec->>'feePaid')::numeric;
  v_upgrade := (v_spec->>'upgrade')::numeric;
  v_donation := (v_spec->>'donation')::numeric;
  v_income := (v_spec->>'income')::numeric;
  v_cash := (v_spec->>'cashIncome')::numeric;
  v_coin := (v_spec->>'coin')::numeric;
  v_lock := (v_spec->>'coinLock')::numeric;

  -- Idempotent: a payer can pay a beneficiary once per level. A concurrent twin waits here.
  INSERT INTO public.seven_level_distributions
    (beneficiary_user_id, payer_user_id, level, fee_paid_usd, upgrade_usd, donation_usd, income_usd,
     cash_income_usd, coin_reward, coin_lock, is_auto_upgrade)
  VALUES
    (p_beneficiary, p_payer, p_level, v_fee, v_upgrade, v_donation, v_income, v_cash, v_coin, v_lock, p_is_auto)
  ON CONFLICT (beneficiary_user_id, payer_user_id, level) DO NOTHING
  RETURNING id INTO v_dist_id;

  IF v_dist_id IS NULL THEN
    SELECT id INTO v_dist_id FROM public.seven_level_distributions
      WHERE beneficiary_user_id = p_beneficiary AND payer_user_id = p_payer AND level = p_level;
    PERFORM public.record_seven_level_income(v_dist_id);  -- heals a missing ledger row, idempotent
    RETURN jsonb_build_object('distributed', false, 'reason', 'duplicate');
  END IF;

  PERFORM public.record_seven_level_income(v_dist_id);

  INSERT INTO public.seven_level_members (user_id, current_level, pocket_paid_usd)
  VALUES (p_beneficiary, 1, 25)
  ON CONFLICT (user_id) DO NOTHING;
  SELECT * INTO v_member FROM public.seven_level_members WHERE user_id = p_beneficiary FOR UPDATE;

  v_level := v_member.current_level;
  v_reserve := v_member.upgrade_reserve_usd + v_upgrade;
  v_spent := v_member.total_upgrade_spent_usd;
  v_auto3 := v_member.auto_moved_to_level_3;

  -- Auto-upgrade loop (same rule as before): upgrade while the reserve covers the next level fee.
  WHILE v_level < 7 LOOP
    SELECT (e->>'nextLevelFee')::numeric INTO v_next
      FROM jsonb_array_elements(p_plan) e WHERE (e->>'level')::integer = v_level;
    EXIT WHEN COALESCE(v_next, 0) <= 0 OR v_reserve < v_next;
    v_reserve := round(v_reserve - v_next, 4);
    v_spent := round(v_spent + v_next, 4);
    v_level := v_level + 1;
    IF v_level >= 3 THEN v_auto3 := true; END IF;
    v_triggered := v_triggered || jsonb_build_array(jsonb_build_object('newLevel', v_level, 'feePaid', v_next));
  END LOOP;

  UPDATE public.seven_level_members SET
    current_level = v_level,
    auto_moved_to_level_3 = v_auto3,
    upgrade_reserve_usd = v_reserve,
    total_upgrade_spent_usd = v_spent,
    total_income_usd = total_income_usd + v_income,
    total_cash_income_usd = total_cash_income_usd + v_cash,
    total_donation_usd = total_donation_usd + v_donation,
    total_coin_reward = total_coin_reward + v_coin,
    total_locked_coin_principal = total_locked_coin_principal + v_lock,
    total_locked_coin_current = total_locked_coin_current + v_lock,
    updated_at = now()
  WHERE user_id = p_beneficiary;

  UPDATE public.seven_level_coin_supply SET
    allocated_coins = LEAST(total_supply, allocated_coins + v_coin),
    locked_coins_principal = locked_coins_principal + v_lock,
    updated_at = now()
  WHERE id = 1;

  -- Propagate each triggered upgrade to the ancestor at that level (exactly one such node).
  FOR v_up IN SELECT * FROM jsonb_array_elements(v_triggered) LOOP
    SELECT count(*), (array_agg(root_user_id))[1] INTO v_cnt, v_root
      FROM public.team_hierarchy_nodes
      WHERE member_user_id = p_beneficiary AND level = (v_up->>'newLevel')::integer;
    IF v_cnt = 1 THEN
      v_cascade := v_cascade || jsonb_build_array(
        public.sl_apply_distribution_step(v_root, p_beneficiary, (v_up->>'newLevel')::integer, true, p_plan, p_depth + 1));
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'distributed', true,
    'distributionId', v_dist_id,
    'split', jsonb_build_object('level', p_level, 'feePaid', v_fee, 'upgrade', v_upgrade, 'donation', v_donation,
      'income', v_income, 'coin', v_coin, 'coinLock', v_lock, 'cashIncome', v_cash),
    'currentLevel', v_level,
    'triggeredUpgrades', v_triggered,
    'cascade', v_cascade
  );
END;
$$;

-- 2. Public entry point. Locks the coin-supply row FIRST so every distribution takes locks in the
--    same order (supply, then member rows): no lost updates and no deadlocks.
CREATE OR REPLACE FUNCTION public.distribute_seven_level_payment(
  p_beneficiary uuid,
  p_payer uuid,
  p_level integer,
  p_is_auto boolean,
  p_plan jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM public.seven_level_coin_supply WHERE id = 1 FOR UPDATE;
  RETURN public.sl_apply_distribution_step(p_beneficiary, p_payer, p_level, COALESCE(p_is_auto, false), p_plan, 0);
END;
$$;

-- 3. Locked-coin growth for one member. The application computes the amount with its existing
--    formula; this function only applies it safely:
--      * compare-and-set on last_growth_at (a concurrent accrual makes this return false)
--      * refuses time that has not elapsed yet (so repeated/forced calls cannot over-accrue)
--      * advances last_growth_at by exactly p_days (the remainder of a partial day is kept)
--      * adds to the totals instead of overwriting them
CREATE OR REPLACE FUNCTION public.apply_seven_level_growth(
  p_user uuid,
  p_expected_last_growth timestamptz,
  p_days integer,
  p_growth numeric
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_member public.seven_level_members;
BEGIN
  IF p_days IS NULL OR p_days < 1 OR p_growth IS NULL OR p_growth <= 0 THEN
    RETURN false;
  END IF;

  PERFORM 1 FROM public.seven_level_coin_supply WHERE id = 1 FOR UPDATE;
  SELECT * INTO v_member FROM public.seven_level_members WHERE user_id = p_user FOR UPDATE;
  IF NOT FOUND OR v_member.last_growth_at IS DISTINCT FROM p_expected_last_growth THEN
    RETURN false;
  END IF;
  IF v_member.last_growth_at + make_interval(days => p_days) > now() THEN
    RETURN false;
  END IF;

  UPDATE public.seven_level_members SET
    total_locked_coin_current = total_locked_coin_current + p_growth,
    last_growth_at = last_growth_at + make_interval(days => p_days),
    updated_at = now()
  WHERE user_id = p_user;

  UPDATE public.seven_level_coin_supply SET
    locked_coins_growth = locked_coins_growth + p_growth,
    updated_at = now()
  WHERE id = 1;

  RETURN true;
END;
$$;

-- 4. Reconciliation: ledger vs distributions vs member calculated totals. Read-only.
CREATE OR REPLACE FUNCTION public.seven_level_income_reconciliation(p_limit integer DEFAULT 200)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows jsonb;
  v_summary jsonb;
  v_supply public.seven_level_coin_supply;
  v_sum_principal numeric;
  v_sum_reward numeric;
  v_supply_issues text[] := ARRAY[]::text[];
BEGIN
  WITH ids AS (
    SELECT user_id AS id FROM public.seven_level_members
    UNION SELECT beneficiary_user_id FROM public.seven_level_distributions
    UNION SELECT member_user_id FROM public.seven_level_income_ledger
  ), d AS (
    SELECT beneficiary_user_id AS id, SUM(income_usd) AS income, SUM(cash_income_usd) AS cash,
           SUM(coin_lock) AS lock, SUM(coin_reward) AS coin, COUNT(*) AS n
    FROM public.seven_level_distributions GROUP BY 1
  ), l AS (
    SELECT member_user_id AS id, SUM(amount_usd) AS amount, COUNT(*) AS n
    FROM public.seven_level_income_ledger GROUP BY 1
  ), r AS (
    SELECT ids.id,
           m.user_id IS NOT NULL AS has_member,
           COALESCE(m.total_income_usd, 0) AS member_income,
           COALESCE(m.total_cash_income_usd, 0) AS member_cash,
           COALESCE(m.total_locked_coin_principal, 0) AS member_lock,
           COALESCE(m.total_coin_reward, 0) AS member_coin,
           COALESCE(d.income, 0) AS dist_income,
           COALESCE(d.cash, 0) AS dist_cash,
           COALESCE(d.lock, 0) AS dist_lock,
           COALESCE(d.coin, 0) AS dist_coin,
           COALESCE(l.amount, 0) AS ledger_income,
           COALESCE(d.n, 0) AS dist_count,
           COALESCE(l.n, 0) AS ledger_count
    FROM ids
    LEFT JOIN public.seven_level_members m ON m.user_id = ids.id
    LEFT JOIN d ON d.id = ids.id
    LEFT JOIN l ON l.id = ids.id
  ), x AS (
    SELECT r.*,
      array_remove(ARRAY[
        CASE WHEN NOT has_member AND dist_count > 0 THEN 'no_member_row' END,
        CASE WHEN has_member AND abs(member_income - dist_income) > 0.00005 THEN 'member_income_mismatch' END,
        CASE WHEN abs(ledger_income - dist_income) > 0.00005 THEN 'ledger_income_mismatch' END,
        CASE WHEN ledger_count < dist_count THEN 'ledger_rows_missing' END,
        CASE WHEN has_member AND abs(member_cash - dist_cash) > 0.00005 THEN 'member_cash_mismatch' END,
        CASE WHEN has_member AND abs(member_lock - dist_lock) > 0.0000005 THEN 'member_coin_lock_mismatch' END,
        CASE WHEN has_member AND abs(member_coin - dist_coin) > 0.0000005 THEN 'member_coin_reward_mismatch' END
      ], NULL) AS issues
    FROM r
  )
  SELECT
    COALESCE(jsonb_agg(jsonb_build_object(
      'memberUserId', id,
      'memberIncomeUsd', member_income,
      'distributionIncomeUsd', dist_income,
      'ledgerIncomeUsd', ledger_income,
      'differenceMemberVsLedger', member_income - ledger_income,
      'memberCashIncomeUsd', member_cash,
      'distributionCashIncomeUsd', dist_cash,
      'distributionCount', dist_count,
      'ledgerCount', ledger_count,
      'issues', to_jsonb(issues)
    ) ORDER BY id) FILTER (WHERE cardinality(issues) > 0), '[]'::jsonb),
    jsonb_build_object(
      'membersChecked', COUNT(*),
      'membersWithIssues', COUNT(*) FILTER (WHERE cardinality(issues) > 0),
      'memberIncomeTotalUsd', COALESCE(SUM(member_income), 0),
      'distributionIncomeTotalUsd', COALESCE(SUM(dist_income), 0),
      'ledgerIncomeTotalUsd', COALESCE(SUM(ledger_income), 0),
      'distributionCount', COALESCE(SUM(dist_count), 0),
      'ledgerCount', COALESCE(SUM(ledger_count), 0)
    )
  INTO v_rows, v_summary
  FROM (SELECT * FROM x) q;

  -- the returned rows are limited; the summary above always covers everybody
  IF jsonb_array_length(v_rows) > GREATEST(p_limit, 1) THEN
    SELECT jsonb_agg(e) INTO v_rows FROM (
      SELECT e FROM jsonb_array_elements(v_rows) e LIMIT GREATEST(p_limit, 1)
    ) t;
  END IF;

  SELECT * INTO v_supply FROM public.seven_level_coin_supply WHERE id = 1;
  IF FOUND THEN
    SELECT COALESCE(SUM(total_locked_coin_principal), 0), COALESCE(SUM(total_coin_reward), 0)
      INTO v_sum_principal, v_sum_reward FROM public.seven_level_members;
    IF abs(v_supply.locked_coins_principal - v_sum_principal) > 0.0000005 THEN
      v_supply_issues := array_append(v_supply_issues, 'supply_locked_principal_mismatch'::text);
    END IF;
    IF v_sum_reward <= v_supply.total_supply
       AND abs(v_supply.allocated_coins - v_sum_reward) > 0.0000005 THEN
      v_supply_issues := array_append(v_supply_issues, 'supply_allocated_mismatch'::text);
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'summary', v_summary || jsonb_build_object(
      'consistent', (v_summary->>'membersWithIssues')::integer = 0 AND cardinality(v_supply_issues) = 0,
      'supplyIssues', to_jsonb(v_supply_issues)),
    'rows', COALESCE(v_rows, '[]'::jsonb)
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sl_apply_distribution_step(uuid, uuid, integer, boolean, jsonb, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.distribute_seven_level_payment(uuid, uuid, integer, boolean, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.apply_seven_level_growth(uuid, timestamptz, integer, numeric) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.seven_level_income_reconciliation(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sl_apply_distribution_step(uuid, uuid, integer, boolean, jsonb, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.distribute_seven_level_payment(uuid, uuid, integer, boolean, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_seven_level_growth(uuid, timestamptz, integer, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.seven_level_income_reconciliation(integer) TO service_role;

COMMIT;
