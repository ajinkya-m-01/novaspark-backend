-- ============================================================================
-- Migration 0020: Remaining Modules Completion & Atomic RPCs
-- Additive & idempotent migration. Preserves existing data & 5-tier model.
-- Does NOT enable unapproved 7-level compensation or automated yield payouts.
-- ============================================================================

BEGIN;

-- ─── 1. Staking Positions On-Chain Tracking & Replay Protection ───────────────
ALTER TABLE public.staking_positions
  ADD COLUMN IF NOT EXISTS on_chain_position_id bigint;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staking_positions_chain_pos_id
  ON public.staking_positions (chain_id, on_chain_position_id)
  WHERE on_chain_position_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staking_positions_unique_stake_tx
  ON public.staking_positions (lower(stake_tx_hash))
  WHERE stake_tx_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staking_positions_unique_unstake_tx
  ON public.staking_positions (lower(unstake_tx_hash))
  WHERE unstake_tx_hash IS NOT NULL;

-- ─── 2. Atomic Primary Wallet Switch RPC ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.switch_primary_wallet(
  p_user_id uuid,
  p_wallet_id uuid
)
RETURNS public.wallets
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet public.wallets;
BEGIN
  SELECT * INTO v_wallet
  FROM public.wallets
  WHERE id = p_wallet_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.wallets
  SET is_primary = false
  WHERE user_id = p_user_id AND is_primary = true AND id <> p_wallet_id;

  UPDATE public.wallets
  SET is_primary = true
  WHERE id = p_wallet_id AND user_id = p_user_id
  RETURNING * INTO v_wallet;

  RETURN v_wallet;
END;
$$;

-- ─── 3. Approved Donation Beneficiaries Registry ─────────────────────────────
CREATE TABLE IF NOT EXISTS public.donation_beneficiaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
  wallet_address text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.donation_beneficiaries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone can read active donation beneficiaries" ON public.donation_beneficiaries;
CREATE POLICY "Anyone can read active donation beneficiaries"
  ON public.donation_beneficiaries FOR SELECT
  USING (is_active = true);

REVOKE ALL ON public.donation_beneficiaries FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.donation_beneficiaries TO anon, authenticated;
GRANT ALL ON public.donation_beneficiaries TO service_role;

-- ─── 4. Atomic Admin Membership Upgrade Review RPC ───────────────────────────
CREATE OR REPLACE FUNCTION public.admin_review_membership_upgrade(
  p_request_id uuid,
  p_admin_id uuid,
  p_decision text,
  p_notes text DEFAULT NULL
)
RETURNS public.membership_upgrade_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req public.membership_upgrade_requests;
  v_tier public.membership_tiers;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'INVALID_DECISION' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_req
  FROM public.membership_upgrade_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'UPGRADE_REQUEST_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'UPGRADE_ALREADY_REVIEWED' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_tier
  FROM public.membership_tiers
  WHERE id = v_req.requested_tier_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TIER_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.membership_upgrade_requests
  SET status = p_decision,
      reason = COALESCE(NULLIF(btrim(p_notes), ''), reason),
      reviewed_by = p_admin_id,
      reviewed_at = now(),
      updated_at = now()
  WHERE id = p_request_id
  RETURNING * INTO v_req;

  IF p_decision = 'approved' THEN
    UPDATE public.membership_history
    SET effective_to = now()
    WHERE user_id = v_req.user_id AND effective_to IS NULL;

    INSERT INTO public.membership_history (
      user_id, tier_id, tier_name, effective_from, source, notes, created_by
    )
    VALUES (
      v_req.user_id, v_tier.id, v_tier.name, now(), 'upgrade_request', p_notes, p_admin_id
    );
  END IF;

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (
    v_req.user_id,
    CASE WHEN p_decision = 'approved' THEN 'Membership upgrade approved' ELSE 'Membership upgrade rejected' END,
    CASE WHEN p_decision = 'approved'
      THEN 'Your membership upgrade to ' || v_tier.name || ' has been approved.'
      ELSE 'Your membership upgrade request to ' || v_tier.name || ' was not approved.' || COALESCE(' Reason: ' || NULLIF(btrim(p_notes), ''), '')
    END,
    'system',
    '/membership',
    'internal'
  );

  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, reason, metadata)
  VALUES (
    p_admin_id,
    'membership_upgrade_' || p_decision,
    v_req.user_id,
    p_notes,
    jsonb_build_object('request_id', p_request_id, 'requested_tier_id', v_req.requested_tier_id, 'tier_name', v_tier.name)
  );

  RETURN v_req;
END;
$$;

-- ─── 5. Atomic Admin Donation Verification RPC ────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_review_donation(
  p_donation_id uuid,
  p_admin_id uuid,
  p_status text,
  p_notes text DEFAULT NULL
)
RETURNS public.donations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_don public.donations;
  v_receipt text;
BEGIN
  IF p_status NOT IN ('verified', 'failed', 'refunded') THEN
    RAISE EXCEPTION 'INVALID_DONATION_STATUS' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_don
  FROM public.donations
  WHERE id = p_donation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DONATION_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  v_receipt := v_don.receipt_number;
  IF p_status = 'verified' AND v_receipt IS NULL THEN
    v_receipt := 'DON-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substring(replace(v_don.id::text, '-', ''), 1, 8));
  END IF;

  UPDATE public.donations
  SET payment_status = p_status,
      receipt_number = v_receipt,
      receipt_issued_at = CASE WHEN p_status = 'verified' THEN COALESCE(receipt_issued_at, now()) ELSE receipt_issued_at END,
      note = COALESCE(NULLIF(btrim(p_notes), ''), note),
      updated_at = now()
  WHERE id = p_donation_id
  RETURNING * INTO v_don;

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (
    v_don.user_id,
    'Donation status updated',
    'Your donation to ' || v_don.beneficiary_name || ' is now ' || p_status || '.' ||
      CASE WHEN v_receipt IS NOT NULL THEN ' Receipt: ' || v_receipt ELSE '' END,
    'transaction',
    '/transactions',
    'internal'
  );

  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, reason, metadata)
  VALUES (
    p_admin_id,
    'donation_' || p_status,
    v_don.user_id,
    p_notes,
    jsonb_build_object('donation_id', p_donation_id, 'receipt_number', v_receipt, 'amount', v_don.amount::text, 'currency', v_don.currency)
  );

  RETURN v_don;
END;
$$;

-- ─── 6. Atomic Admin Reward Review RPC (Independently Funded Only) ─────────────
CREATE OR REPLACE FUNCTION public.admin_review_reward(
  p_reward_id uuid,
  p_admin_id uuid,
  p_decision text,
  p_notes text DEFAULT NULL
)
RETURNS public.rewards
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reward public.rewards;
BEGIN
  IF p_decision NOT IN ('claimable', 'expired') THEN
    RAISE EXCEPTION 'INVALID_REWARD_DECISION' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_reward
  FROM public.rewards
  WHERE id = p_reward_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REWARD_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_reward.status <> 'pending' THEN
    RAISE EXCEPTION 'REWARD_ALREADY_REVIEWED' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.rewards
  SET status = p_decision,
      claimable_at = CASE WHEN p_decision = 'claimable' THEN now() ELSE claimable_at END
  WHERE id = p_reward_id
  RETURNING * INTO v_reward;

  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (
    v_reward.user_id,
    CASE WHEN p_decision = 'claimable' THEN 'Reward approved' ELSE 'Reward expired' END,
    CASE WHEN p_decision = 'claimable'
      THEN 'A reward of ' || v_reward.amount::text || ' ' || v_reward.symbol || ' has been approved.'
      ELSE 'A pending reward of ' || v_reward.amount::text || ' ' || v_reward.symbol || ' was marked expired.'
    END,
    'reward',
    '/rewards',
    'internal'
  );

  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, reason, metadata)
  VALUES (
    p_admin_id,
    'reward_' || p_decision,
    v_reward.user_id,
    p_notes,
    jsonb_build_object('reward_id', p_reward_id, 'source', v_reward.source, 'amount', v_reward.amount::text, 'symbol', v_reward.symbol)
  );

  RETURN v_reward;
END;
$$;

REVOKE ALL ON FUNCTION
  public.switch_primary_wallet(uuid, uuid),
  public.admin_review_membership_upgrade(uuid, uuid, text, text),
  public.admin_review_donation(uuid, uuid, text, text),
  public.admin_review_reward(uuid, uuid, text, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.switch_primary_wallet(uuid, uuid),
  public.admin_review_membership_upgrade(uuid, uuid, text, text),
  public.admin_review_donation(uuid, uuid, text, text),
  public.admin_review_reward(uuid, uuid, text, text)
TO service_role;

COMMIT;
