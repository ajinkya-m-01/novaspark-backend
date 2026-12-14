-- ============================================================================
-- Migration 0018: Security Hardening, Atomic RPCs, Constraints & Ledger Safety
-- Additive & idempotent migration. Do NOT run against production without review.
-- ============================================================================

BEGIN;

-- ─── 1. Audit Logs Hardening (Remove permissive client INSERT policies) ──────
DROP POLICY IF EXISTS "Enable insert for audit_logs" ON public.audit_logs;
DROP POLICY IF EXISTS "Service role insert audit log" ON public.admin_audit_log;

REVOKE INSERT, UPDATE, DELETE ON public.audit_logs FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.admin_audit_log FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.audit_logs TO service_role;
GRANT ALL ON public.admin_audit_log TO service_role;

-- ─── 2. Email OTPs Hardening & Atomic Verification / Attempt Counting ────────
ALTER TABLE public.email_otps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_otps FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.email_otps TO service_role;

ALTER TABLE public.email_otps
  DROP CONSTRAINT IF EXISTS check_email_otps_attempts_non_negative;
ALTER TABLE public.email_otps
  ADD CONSTRAINT check_email_otps_attempts_non_negative CHECK (attempts >= 0);

-- Atomically locks the latest active OTP, increments attempts, and locks/consumes
-- if max_attempts is exceeded. Returns JSONB for backend bcrypt comparison.
CREATE OR REPLACE FUNCTION public.otp_claim_attempt(
  p_destination text,
  p_type text,
  p_max_attempts int DEFAULT 5
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.email_otps;
  v_new_attempts int;
BEGIN
  IF p_max_attempts IS NULL OR p_max_attempts < 1 THEN
    p_max_attempts := 5;
  END IF;

  SELECT *
  INTO v_row
  FROM public.email_otps
  WHERE destination = lower(btrim(p_destination))
    AND type = p_type
    AND consumed = false
    AND expires_at > now()
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF v_row.id IS NULL THEN
    RETURN jsonb_build_object(
      'found', false,
      'locked', false,
      'attempts', 0,
      'attempts_remaining', 0
    );
  END IF;

  v_new_attempts := v_row.attempts + 1;

  IF v_new_attempts > p_max_attempts THEN
    UPDATE public.email_otps
    SET attempts = v_new_attempts,
        consumed = true
    WHERE id = v_row.id;

    RETURN jsonb_build_object(
      'found', true,
      'locked', true,
      'otp_id', v_row.id,
      'attempts', v_new_attempts,
      'attempts_remaining', 0
    );
  END IF;

  UPDATE public.email_otps
  SET attempts = v_new_attempts
  WHERE id = v_row.id;

  RETURN jsonb_build_object(
    'found', true,
    'locked', false,
    'otp_id', v_row.id,
    'code_hash', v_row.code_hash,
    'attempts', v_new_attempts,
    'attempts_remaining', p_max_attempts - v_new_attempts
  );
END;
$$;

-- Atomically marks an OTP as consumed once verified. Returns true iff this call consumed it.
CREATE OR REPLACE FUNCTION public.otp_consume(p_otp_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.email_otps
  SET consumed = true
  WHERE id = p_otp_id
    AND consumed = false
    AND expires_at > now();

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION
  public.otp_claim_attempt(text, text, int),
  public.otp_consume(uuid)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.otp_claim_attempt(text, text, int),
  public.otp_consume(uuid)
TO service_role;

-- ─── 3. Profile Creation Guarantees & Sponsor / Referred-By Consistency ──────
ALTER TABLE public.profiles
  DROP CONSTRAINT IF EXISTS check_profiles_no_self_sponsor;
ALTER TABLE public.profiles
  ADD CONSTRAINT check_profiles_no_self_sponsor
    CHECK (sponsor_id IS NULL OR sponsor_id <> id);

CREATE OR REPLACE FUNCTION public.sync_profile_sponsor()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sponsor_id uuid;
  v_ref_code text;
BEGIN
  IF NEW.sponsor_id IS NOT NULL AND NEW.sponsor_id = NEW.id THEN
    RAISE EXCEPTION 'SELF_REFERRAL_NOT_ALLOWED';
  END IF;

  IF NEW.sponsor_id IS NULL
     AND NEW.referred_by IS NOT NULL
     AND btrim(NEW.referred_by) <> '' THEN
    SELECT id, referral_code
    INTO v_sponsor_id, v_ref_code
    FROM public.profiles
    WHERE upper(referral_code) = upper(btrim(NEW.referred_by))
      AND id <> NEW.id
    LIMIT 1;

    IF v_sponsor_id IS NOT NULL THEN
      NEW.sponsor_id := v_sponsor_id;
      NEW.referred_by := v_ref_code;
    END IF;
  ELSIF NEW.sponsor_id IS NOT NULL
        AND (NEW.referred_by IS NULL OR btrim(NEW.referred_by) = '') THEN
    SELECT referral_code
    INTO v_ref_code
    FROM public.profiles
    WHERE id = NEW.sponsor_id
    LIMIT 1;

    IF v_ref_code IS NOT NULL THEN
      NEW.referred_by := v_ref_code;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_sync_sponsor ON public.profiles;
CREATE TRIGGER trg_profiles_sync_sponsor
  BEFORE INSERT OR UPDATE OF referred_by, sponsor_id ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_profile_sponsor();

-- Harden handle_new_user() with SET search_path = public, unique_user_id generation,
-- wallet-only fallback display_name, and sponsor_id resolution.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref_code text;
  v_uid text;
  v_referred_by text;
  v_sponsor_id uuid;
  v_display_name text;
BEGIN
  LOOP
    v_ref_code := 'NSP-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.profiles WHERE referral_code = v_ref_code);
  END LOOP;

  LOOP
    v_uid := 'UID' || floor(random() * 900000 + 100000)::int::text;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.profiles WHERE unique_user_id = v_uid);
  END LOOP;

  v_referred_by := nullif(btrim(coalesce(new.raw_user_meta_data->>'referred_by', '')), '');
  IF v_referred_by IS NOT NULL THEN
    SELECT id INTO v_sponsor_id
    FROM public.profiles
    WHERE upper(referral_code) = upper(v_referred_by)
      AND id <> new.id
    LIMIT 1;
  END IF;

  v_display_name := coalesce(
    nullif(btrim(coalesce(new.raw_user_meta_data->>'display_name', '')), ''),
    nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
    'User-' || substr(new.id::text, 1, 8)
  );

  INSERT INTO public.profiles (
    id, email, display_name, referral_code, referred_by, sponsor_id, unique_user_id
  )
  VALUES (
    new.id, new.email, v_display_name, v_ref_code, v_referred_by, v_sponsor_id, v_uid
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN new;
END;
$$;

-- Atomic guarantee for wallet-only users: ensures profile + primary wallet exist.
CREATE OR REPLACE FUNCTION public.ensure_wallet_user_profile(
  p_user_id uuid,
  p_wallet_address text,
  p_chain_id int DEFAULT 97,
  p_referred_by text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_addr text;
  v_ref_code text;
  v_uid text;
  v_sponsor_id uuid;
  v_referred_by text;
  v_profile public.profiles;
  v_wallet public.wallets;
BEGIN
  v_addr := lower(btrim(coalesce(p_wallet_address, '')));
  IF v_addr !~ '^0x[0-9a-f]{40}$' THEN
    RAISE EXCEPTION 'INVALID_WALLET_ADDRESS';
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = p_user_id FOR UPDATE;

  IF v_profile.id IS NULL THEN
    LOOP
      v_ref_code := 'NSP-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
      EXIT WHEN NOT EXISTS (SELECT 1 FROM public.profiles WHERE referral_code = v_ref_code);
    END LOOP;

    LOOP
      v_uid := 'UID' || floor(random() * 900000 + 100000)::int::text;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM public.profiles WHERE unique_user_id = v_uid);
    END LOOP;

    v_referred_by := nullif(btrim(coalesce(p_referred_by, '')), '');
    IF v_referred_by IS NOT NULL THEN
      SELECT id INTO v_sponsor_id
      FROM public.profiles
      WHERE upper(referral_code) = upper(v_referred_by)
        AND id <> p_user_id
      LIMIT 1;
    END IF;

    INSERT INTO public.profiles (
      id, display_name, referral_code, referred_by, sponsor_id, unique_user_id
    )
    VALUES (
      p_user_id,
      'Wallet-' || substr(v_addr, 1, 8),
      v_ref_code,
      v_referred_by,
      v_sponsor_id,
      v_uid
    )
    RETURNING * INTO v_profile;
  ELSIF v_profile.sponsor_id IS NULL AND nullif(btrim(coalesce(p_referred_by, '')), '') IS NOT NULL THEN
    v_referred_by := btrim(p_referred_by);
    SELECT id INTO v_sponsor_id
    FROM public.profiles
    WHERE upper(referral_code) = upper(v_referred_by)
      AND id <> p_user_id
    LIMIT 1;

    IF v_sponsor_id IS NOT NULL THEN
      UPDATE public.profiles
      SET sponsor_id = v_sponsor_id,
          referred_by = coalesce(nullif(btrim(referred_by), ''), v_referred_by),
          updated_at = now()
      WHERE id = p_user_id
      RETURNING * INTO v_profile;
    END IF;
  END IF;

  -- Check if wallet is already linked to another user on this chain
  SELECT * INTO v_wallet
  FROM public.wallets
  WHERE lower(address) = v_addr AND chain_id = p_chain_id
  FOR UPDATE;

  IF v_wallet.id IS NOT NULL AND v_wallet.user_id <> p_user_id THEN
    RAISE EXCEPTION 'WALLET_ALREADY_LINKED';
  END IF;

  IF v_wallet.id IS NULL THEN
    INSERT INTO public.wallets (user_id, address, chain_id, is_primary, verified_at)
    VALUES (
      p_user_id,
      v_addr,
      p_chain_id,
      NOT EXISTS (SELECT 1 FROM public.wallets WHERE user_id = p_user_id AND is_primary = true),
      now()
    )
    RETURNING * INTO v_wallet;
  ELSE
    UPDATE public.wallets
    SET verified_at = now()
    WHERE id = v_wallet.id
    RETURNING * INTO v_wallet;
  END IF;

  RETURN jsonb_build_object(
    'profile_id', v_profile.id,
    'unique_user_id', v_profile.unique_user_id,
    'referral_code', v_profile.referral_code,
    'wallet_id', v_wallet.id,
    'wallet_address', v_wallet.address,
    'is_primary', v_wallet.is_primary
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_wallet_user_profile(uuid, text, int, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_wallet_user_profile(uuid, text, int, text) TO service_role;

-- Update get_user_dashboard_stats to count referrals consistently across sponsor_id and referred_by
CREATE OR REPLACE FUNCTION public.get_user_dashboard_stats(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH user_prof AS (
    SELECT referral_code FROM public.profiles WHERE id = p_user_id
  )
  SELECT jsonb_build_object(
    'staked_balance', COALESCE((
      SELECT sum(amount)::text FROM public.staking_positions
      WHERE user_id = p_user_id AND status = 'active'
    ), '0'),
    'active_positions', COALESCE((
      SELECT count(*) FROM public.staking_positions
      WHERE user_id = p_user_id AND status = 'active'
    ), 0),
    'claimable_rewards', COALESCE((
      SELECT sum(amount)::text FROM public.rewards
      WHERE user_id = p_user_id AND status = 'claimable'
    ), '0'),
    'referrals_total', COALESCE((
      SELECT count(*) FROM public.profiles p, user_prof up
      WHERE p.id <> p_user_id
        AND (
          p.sponsor_id = p_user_id
          OR (up.referral_code IS NOT NULL AND upper(p.referred_by) = upper(up.referral_code))
        )
    ), 0),
    'referrals_verified', COALESCE((
      SELECT count(*) FROM public.profiles p, user_prof up
      WHERE p.id <> p_user_id
        AND p.status = 'active'
        AND (
          p.sponsor_id = p_user_id
          OR (up.referral_code IS NOT NULL AND upper(p.referred_by) = upper(up.referral_code))
        )
    ), 0),
    'unread_notifications', COALESCE((
      SELECT count(*) FROM public.notifications
      WHERE user_id = p_user_id AND read = false
    ), 0)
  );
$$;

-- ─── 4. Atomic KYC Status Review RPC ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_kyc_review(
  p_admin_id uuid,
  p_submission_id uuid,
  p_status text,
  p_reason text DEFAULT NULL
)
RETURNS public.kyc_submissions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub public.kyc_submissions;
  v_updated public.kyc_submissions;
  v_notif_title text;
  v_notif_msg text;
  v_notif_type text;
BEGIN
  IF p_status NOT IN ('approved', 'rejected', 'resubmit') THEN
    RAISE EXCEPTION 'INVALID_KYC_STATUS';
  END IF;

  SELECT * INTO v_sub
  FROM public.kyc_submissions
  WHERE id = p_submission_id
  FOR UPDATE;

  IF v_sub.id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;

  PERFORM 1 FROM public.profiles WHERE id = v_sub.user_id FOR UPDATE;

  IF v_sub.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION';
  END IF;

  UPDATE public.kyc_submissions
  SET status = p_status,
      reason = CASE WHEN p_status = 'approved' THEN NULL ELSE p_reason END,
      reviewed_by = p_admin_id,
      reviewed_at = now()
  WHERE id = p_submission_id
  RETURNING * INTO v_updated;

  UPDATE public.profiles
  SET kyc_status = p_status,
      updated_at = now()
  WHERE id = v_sub.user_id;

  IF p_status = 'approved' THEN
    v_notif_title := 'KYC approved';
    v_notif_msg := 'Your identity verification has been approved.';
    v_notif_type := 'success';
  ELSIF p_status = 'resubmit' THEN
    v_notif_title := 'KYC resubmission required';
    v_notif_msg := coalesce(p_reason, 'Please resubmit your KYC documents.');
    v_notif_type := 'warning';
  ELSE
    v_notif_title := 'KYC rejected';
    v_notif_msg := coalesce(p_reason, 'Your KYC submission was rejected.');
    v_notif_type := 'warning';
  END IF;

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (v_sub.user_id, v_notif_title, v_notif_msg, v_notif_type, '/kyc', 'kyc');

  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, reason, metadata)
  VALUES (
    p_admin_id,
    'kyc.' || p_status,
    v_sub.user_id,
    p_reason,
    jsonb_build_object('submission_id', p_submission_id, 'previous_status', v_sub.status, 'new_status', p_status)
  );

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_kyc_review(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_kyc_review(uuid, uuid, text, text) TO service_role;

-- ─── 5. Atomic Administrative Configuration RPCs ────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_update_staking_config(
  p_admin_id uuid,
  p_lock_days int,
  p_reward_rate_bps int,
  p_is_active boolean DEFAULT true
)
RETURNS public.staking_config
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.staking_config;
BEGIN
  IF p_lock_days IS NULL OR p_lock_days <= 0 THEN
    RAISE EXCEPTION 'INVALID_LOCK_DAYS';
  END IF;
  IF p_reward_rate_bps IS NULL OR p_reward_rate_bps < 0 OR p_reward_rate_bps > 10000 THEN
    RAISE EXCEPTION 'INVALID_REWARD_RATE_BPS';
  END IF;

  INSERT INTO public.staking_config (lock_days, reward_rate_bps, is_active, updated_at)
  VALUES (p_lock_days, p_reward_rate_bps, coalesce(p_is_active, true), now())
  ON CONFLICT (lock_days) DO UPDATE
  SET reward_rate_bps = EXCLUDED.reward_rate_bps,
      is_active = EXCLUDED.is_active,
      updated_at = now()
  RETURNING * INTO v_row;

  INSERT INTO public.admin_audit_log (admin_id, action, metadata)
  VALUES (
    p_admin_id,
    'staking_config.upsert',
    jsonb_build_object(
      'lock_days', p_lock_days,
      'reward_rate_bps', p_reward_rate_bps,
      'is_active', v_row.is_active
    )
  );

  RETURN v_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_upsert_presale_round(
  p_admin_id uuid,
  p_round_id uuid,
  p_payload jsonb
)
RETURNS public.presale_rounds
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.presale_rounds;
  v_status text;
  v_price numeric(18, 8);
  v_hard_cap numeric(36, 18);
  v_min_w numeric(36, 18);
  v_max_w numeric(36, 18);
  v_start timestamptz;
  v_end timestamptz;
BEGIN
  v_status := coalesce(nullif(p_payload->>'status', ''), 'upcoming');
  IF v_status NOT IN ('upcoming', 'active', 'paused', 'ended') THEN
    RAISE EXCEPTION 'INVALID_PRESALE_STATUS';
  END IF;

  v_price := (p_payload->>'price_usd')::numeric(18, 8);
  v_hard_cap := (p_payload->>'hard_cap')::numeric(36, 18);
  v_min_w := coalesce((p_payload->>'min_per_wallet')::numeric(36, 18), 0);
  v_max_w := (p_payload->>'max_per_wallet')::numeric(36, 18);
  v_start := (p_payload->>'start_time')::timestamptz;
  v_end := (p_payload->>'end_time')::timestamptz;

  IF v_price IS NULL OR v_price <= 0 OR v_hard_cap IS NULL OR v_hard_cap <= 0 THEN
    RAISE EXCEPTION 'INVALID_PRESALE_AMOUNTS';
  END IF;
  IF v_start IS NULL OR v_end IS NULL OR v_end <= v_start THEN
    RAISE EXCEPTION 'INVALID_PRESALE_WINDOW';
  END IF;
  IF v_min_w < 0 OR v_max_w IS NULL OR v_min_w >= v_max_w THEN
    RAISE EXCEPTION 'INVALID_WALLET_LIMITS';
  END IF;

  IF v_status = 'active' THEN
    IF EXISTS (
      SELECT 1 FROM public.presale_rounds
      WHERE status = 'active' AND (p_round_id IS NULL OR id <> p_round_id)
    ) THEN
      RAISE EXCEPTION 'ACTIVE_ROUND_EXISTS';
    END IF;
  END IF;

  IF p_round_id IS NULL THEN
    INSERT INTO public.presale_rounds (
      round_number, name, price_usd, hard_cap, min_per_wallet, max_per_wallet,
      start_time, end_time, status, updated_at
    )
    VALUES (
      coalesce((p_payload->>'round_number')::int, 1),
      p_payload->>'name',
      v_price, v_hard_cap, v_min_w, v_max_w, v_start, v_end, v_status, now()
    )
    RETURNING * INTO v_row;
  ELSE
    SELECT * INTO v_row FROM public.presale_rounds WHERE id = p_round_id FOR UPDATE;
    IF v_row.id IS NULL THEN
      RAISE EXCEPTION 'NOT_FOUND';
    END IF;

    UPDATE public.presale_rounds
    SET round_number = coalesce((p_payload->>'round_number')::int, round_number),
        name = coalesce(nullif(p_payload->>'name', ''), name),
        price_usd = v_price,
        hard_cap = v_hard_cap,
        min_per_wallet = v_min_w,
        max_per_wallet = v_max_w,
        start_time = v_start,
        end_time = v_end,
        status = v_status,
        updated_at = now()
    WHERE id = p_round_id
    RETURNING * INTO v_row;
  END IF;

  INSERT INTO public.admin_audit_log (admin_id, action, metadata)
  VALUES (
    p_admin_id,
    CASE WHEN p_round_id IS NULL THEN 'presale_round.create' ELSE 'presale_round.update' END,
    jsonb_build_object('round_id', v_row.id, 'round_number', v_row.round_number, 'status', v_row.status)
  );

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION
  public.admin_update_staking_config(uuid, int, int, boolean),
  public.admin_upsert_presale_round(uuid, uuid, jsonb)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.admin_update_staking_config(uuid, int, int, boolean),
  public.admin_upsert_presale_round(uuid, uuid, jsonb)
TO service_role;

-- ─── 6. Missing Constraints & Duplicate-Transaction Prevention Indexes ───────
CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_unique_tx_hash_lower
  ON public.transactions (lower(tx_hash))
  WHERE tx_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staking_positions_unique_stake_tx_hash
  ON public.staking_positions (lower(stake_tx_hash))
  WHERE stake_tx_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staking_positions_unique_unstake_tx_hash
  ON public.staking_positions (lower(unstake_tx_hash))
  WHERE unstake_tx_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_rewards_unique_claim_tx_hash
  ON public.rewards (lower(claim_tx_hash))
  WHERE claim_tx_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kyc_submissions_reviewed_by
  ON public.kyc_submissions (reviewed_by)
  WHERE reviewed_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_reviewed_by
  ON public.withdrawal_requests (reviewed_by)
  WHERE reviewed_by IS NOT NULL;

ALTER TABLE public.ledger_entries
  DROP CONSTRAINT IF EXISTS check_ledger_entries_nonzero,
  ADD CONSTRAINT check_ledger_entries_nonzero CHECK (amount <> 0);

ALTER TABLE public.ledger_entries
  DROP CONSTRAINT IF EXISTS check_ledger_entries_sign_consistency,
  ADD CONSTRAINT check_ledger_entries_sign_consistency CHECK (
    (type = 'deposit' AND amount > 0)
    OR (type = 'reward' AND amount > 0)
    OR (type = 'withdrawal_hold' AND amount < 0)
    OR (type = 'withdrawal_release' AND amount > 0)
    OR (type = 'withdrawal_paid' AND amount < 0)
    OR (type = 'adjustment')
  );

ALTER TABLE public.transactions
  DROP CONSTRAINT IF EXISTS check_transactions_amount_non_negative,
  ADD CONSTRAINT check_transactions_amount_non_negative CHECK (amount >= 0);

ALTER TABLE public.transactions
  DROP CONSTRAINT IF EXISTS check_transactions_usd_non_negative,
  ADD CONSTRAINT check_transactions_usd_non_negative CHECK (usd_value IS NULL OR usd_value >= 0);

ALTER TABLE public.staking_positions
  DROP CONSTRAINT IF EXISTS check_staking_amount_positive,
  ADD CONSTRAINT check_staking_amount_positive CHECK (amount > 0);

ALTER TABLE public.staking_positions
  DROP CONSTRAINT IF EXISTS check_staking_lock_days_positive,
  ADD CONSTRAINT check_staking_lock_days_positive CHECK (lock_days > 0);

ALTER TABLE public.staking_positions
  DROP CONSTRAINT IF EXISTS check_staking_earned_non_negative,
  ADD CONSTRAINT check_staking_earned_non_negative CHECK (earned >= 0);

ALTER TABLE public.staking_positions
  DROP CONSTRAINT IF EXISTS check_staking_reward_rate_non_negative,
  ADD CONSTRAINT check_staking_reward_rate_non_negative CHECK (reward_rate >= 0);

ALTER TABLE public.staking_positions
  DROP CONSTRAINT IF EXISTS check_staking_unlocks_after_start,
  ADD CONSTRAINT check_staking_unlocks_after_start CHECK (unlocks_at > started_at);

ALTER TABLE public.rewards
  DROP CONSTRAINT IF EXISTS check_rewards_amount_non_negative,
  ADD CONSTRAINT check_rewards_amount_non_negative CHECK (amount >= 0);

ALTER TABLE public.presale_rounds
  DROP CONSTRAINT IF EXISTS check_presale_sold_non_negative,
  ADD CONSTRAINT check_presale_sold_non_negative CHECK (sold >= 0);

-- ─── 7. Atomic Ledger Deposit, Admin Adjustment & Reconciliation RPCs ────────
CREATE OR REPLACE FUNCTION public.ledger_credit_deposit(
  p_user_id uuid,
  p_amount numeric,
  p_symbol text,
  p_tx_hash text,
  p_chain_id int DEFAULT 97,
  p_note text DEFAULT NULL,
  p_actor_id uuid DEFAULT NULL
)
RETURNS TABLE (available numeric(36, 18), held numeric(36, 18))
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_amt numeric(36, 18);
  v_sym text;
  v_hash text;
BEGIN
  PERFORM 1 FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  v_amt := p_amount::numeric(36, 18);
  IF v_amt IS NULL OR v_amt <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  v_hash := lower(btrim(coalesce(p_tx_hash, '')));
  IF v_hash !~ '^0x[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_TX_HASH';
  END IF;

  IF EXISTS (SELECT 1 FROM public.transactions WHERE lower(tx_hash) = v_hash)
     OR EXISTS (SELECT 1 FROM public.ledger_entries WHERE ref_type = 'tx_hash' AND ref_id = v_hash AND type = 'deposit') THEN
    RAISE EXCEPTION 'DUPLICATE_TX_HASH';
  END IF;

  v_sym := coalesce(nullif(btrim(p_symbol), ''), 'TOKEN');

  INSERT INTO public.transactions (user_id, type, amount, symbol, status, tx_hash, chain_id, confirmed_at)
  VALUES (p_user_id, 'transfer_in', v_amt, v_sym, 'confirmed', v_hash, coalesce(p_chain_id, 97), now());

  INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
  VALUES (p_user_id, 'deposit', v_amt, v_sym, 'tx_hash', v_hash, coalesce(p_note, 'On-chain deposit ' || v_hash), coalesce(p_actor_id, p_user_id));

  RETURN QUERY SELECT b.available, b.held FROM public.user_balance(p_user_id) AS b;
END;
$$;

CREATE OR REPLACE FUNCTION public.ledger_admin_adjustment(
  p_admin_id uuid,
  p_user_id uuid,
  p_amount numeric,
  p_symbol text,
  p_ref_id text,
  p_reason text
)
RETURNS TABLE (available numeric(36, 18), held numeric(36, 18))
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_amt numeric(36, 18);
  v_sym text;
  v_avail numeric(36, 18);
BEGIN
  PERFORM 1 FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  v_amt := p_amount::numeric(36, 18);
  IF v_amt IS NULL OR v_amt = 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT';
  END IF;

  IF p_ref_id IS NULL OR btrim(p_ref_id) = '' THEN
    RAISE EXCEPTION 'INVALID_REF_ID';
  END IF;

  SELECT b.available INTO v_avail FROM public.user_balance(p_user_id) AS b;
  IF v_avail + v_amt < 0 THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE';
  END IF;

  v_sym := coalesce(nullif(btrim(p_symbol), ''), 'TOKEN');

  INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
  VALUES (p_user_id, 'adjustment', v_amt, v_sym, 'admin_adjustment', btrim(p_ref_id), p_reason, p_admin_id);

  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, reason, metadata)
  VALUES (
    p_admin_id,
    'ledger.adjustment',
    p_user_id,
    p_reason,
    jsonb_build_object('amount', v_amt::text, 'symbol', v_sym, 'ref_id', btrim(p_ref_id))
  );

  RETURN QUERY SELECT b.available, b.held FROM public.user_balance(p_user_id) AS b;
END;
$$;

CREATE OR REPLACE FUNCTION public.ledger_reconcile_user(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH bal AS (
    SELECT available, held FROM public.user_balance(p_user_id)
  ),
  active_withdrawals AS (
    SELECT COALESCE(sum(amount), 0::numeric(36, 18)) AS expected_held
    FROM public.withdrawal_requests
    WHERE user_id = p_user_id AND status IN ('pending', 'approved')
  )
  SELECT jsonb_build_object(
    'user_id', p_user_id,
    'available', bal.available::text,
    'held', bal.held::text,
    'expected_held', aw.expected_held::text,
    'held_discrepancy', (bal.held - aw.expected_held)::text,
    'is_balanced', (bal.available >= 0 AND bal.held >= 0 AND bal.held = aw.expected_held)
  )
  FROM bal, active_withdrawals aw;
$$;

CREATE OR REPLACE FUNCTION public.ledger_reconcile_summary()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH per_user AS (
    SELECT
      p.id AS user_id,
      COALESCE(SUM(CASE WHEN l.type IN ('deposit','reward','adjustment','withdrawal_hold','withdrawal_release') THEN l.amount ELSE 0 END), 0)::numeric(36,18) AS available,
      COALESCE(SUM(CASE WHEN l.type = 'withdrawal_hold' THEN -l.amount WHEN l.type = 'withdrawal_release' THEN -l.amount WHEN l.type = 'withdrawal_paid' THEN l.amount ELSE 0 END), 0)::numeric(36,18) AS held
    FROM public.profiles p
    LEFT JOIN public.ledger_entries l ON l.user_id = p.id
    GROUP BY p.id
  ),
  expected_holds AS (
    SELECT user_id, COALESCE(sum(amount), 0)::numeric(36,18) AS expected_held
    FROM public.withdrawal_requests
    WHERE status IN ('pending', 'approved')
    GROUP BY user_id
  ),
  mismatches AS (
    SELECT u.user_id
    FROM per_user u
    LEFT JOIN expected_holds eh ON eh.user_id = u.user_id
    WHERE u.available < 0
       OR u.held < 0
       OR u.held <> COALESCE(eh.expected_held, 0::numeric(36,18))
  )
  SELECT jsonb_build_object(
    'total_available', COALESCE((SELECT sum(available)::text FROM per_user), '0'),
    'total_held', COALESCE((SELECT sum(held)::text FROM per_user), '0'),
    'total_expected_held', COALESCE((SELECT sum(expected_held)::text FROM expected_holds), '0'),
    'mismatch_count', (SELECT count(*) FROM mismatches),
    'is_healthy', ((SELECT count(*) FROM mismatches) = 0)
  );
$$;

REVOKE ALL ON FUNCTION
  public.ledger_credit_deposit(uuid, numeric, text, text, int, text, uuid),
  public.ledger_admin_adjustment(uuid, uuid, numeric, text, text, text),
  public.ledger_reconcile_user(uuid),
  public.ledger_reconcile_summary()
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.ledger_credit_deposit(uuid, numeric, text, text, int, text, uuid),
  public.ledger_admin_adjustment(uuid, uuid, numeric, text, text, text),
  public.ledger_reconcile_user(uuid),
  public.ledger_reconcile_summary()
TO service_role;

COMMIT;
