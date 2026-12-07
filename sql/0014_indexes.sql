-- ============================================================
-- Migration 0014: Missing Performance & Search Indexes
-- Idempotent (IF NOT EXISTS). Apply manually in Supabase SQL Editor.
-- ============================================================

-- Enable trigram extension for fast ILIKE / similarity searches on profiles
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- admin_audit_log
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at
  ON public.admin_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_admin_id
  ON public.admin_audit_log (admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_target_user_id
  ON public.admin_audit_log (target_user_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_action
  ON public.admin_audit_log (action);

-- audit_logs
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
  ON public.audit_logs (created_at DESC);

-- auth_nonces
CREATE INDEX IF NOT EXISTS idx_auth_nonces_address
  ON public.auth_nonces (address);
CREATE INDEX IF NOT EXISTS idx_auth_nonces_expires_at
  ON public.auth_nonces (expires_at);

-- email_otps
CREATE INDEX IF NOT EXISTS idx_email_otps_expires_at
  ON public.email_otps (expires_at);
CREATE INDEX IF NOT EXISTS idx_email_otps_destination_type
  ON public.email_otps (destination, type);

-- support_tickets
CREATE INDEX IF NOT EXISTS idx_support_tickets_user_status
  ON public.support_tickets (user_id, status);
CREATE INDEX IF NOT EXISTS idx_support_tickets_updated_at
  ON public.support_tickets (updated_at DESC);

-- support_messages
CREATE INDEX IF NOT EXISTS idx_support_messages_ticket_created
  ON public.support_messages (ticket_id, created_at);

-- notifications
CREATE INDEX IF NOT EXISTS idx_notifications_user_read_created
  ON public.notifications (user_id, read, created_at DESC);

-- rewards
CREATE INDEX IF NOT EXISTS idx_rewards_user_status
  ON public.rewards (user_id, status);

-- staking_positions
CREATE INDEX IF NOT EXISTS idx_staking_positions_user_status
  ON public.staking_positions (user_id, status);

-- profiles (trigram GIN indexes for email and display_name search)
CREATE INDEX IF NOT EXISTS idx_profiles_email_trgm
  ON public.profiles USING gin (email gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_profiles_display_name_trgm
  ON public.profiles USING gin (display_name gin_trgm_ops);

-- withdrawal_requests
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_wallet_address
  ON public.withdrawal_requests (wallet_address);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_status
  ON public.withdrawal_requests (user_id, status);

-- kyc_submissions
CREATE INDEX IF NOT EXISTS idx_kyc_submissions_full_name
  ON public.kyc_submissions (full_name);

-- contact_messages
CREATE INDEX IF NOT EXISTS idx_contact_messages_created_at
  ON public.contact_messages (created_at DESC);
