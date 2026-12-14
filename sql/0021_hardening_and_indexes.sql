-- 0021_hardening_and_indexes.sql
-- Additive, idempotent performance & security indexes for pagination, filtering,
-- and cross-workflow transaction hash replay prevention.
-- DO NOT run destructively; safe to apply on top of 0020_remaining_modules.sql.

BEGIN;

-- User-panel pagination & sorting indexes
CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON public.notifications (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_staking_positions_user_created
  ON public.staking_positions (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_created
  ON public.withdrawal_requests (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_support_tickets_user_created
  ON public.support_tickets (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_donations_user_created
  ON public.donations (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rewards_user_created
  ON public.rewards (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_membership_upgrade_requests_user_created
  ON public.membership_upgrade_requests (user_id, created_at DESC);

-- Admin-panel pagination, status filtering, and audit log indexes
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
  ON public.audit_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at
  ON public.admin_audit_log (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_donations_status_created
  ON public.donations (payment_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rewards_status_created
  ON public.rewards (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_membership_upgrade_requests_status_created
  ON public.membership_upgrade_requests (status, created_at DESC);

-- Cross-workflow case-insensitive tx_hash lookup index
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_tx_hash_lower
  ON public.withdrawal_requests (lower(tx_hash))
  WHERE tx_hash IS NOT NULL;

COMMIT;
