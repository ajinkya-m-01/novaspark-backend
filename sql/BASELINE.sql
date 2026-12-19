-- ============================================================
-- BASELINE.sql: Full Idempotent Schema for a Fresh Database
-- Includes ALL migrations 0002-0017 (see README.md for the numbered files).
-- Safe to re-run (IF NOT EXISTS / OR REPLACE / DROP IF EXISTS).
-- ============================================================

BEGIN;

-- Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ─── PUBLIC CONTENT & FORMS ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.subscribers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.contact_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL,
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.roadmap (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quarter text,
  title text NOT NULL,
  description text,
  status text DEFAULT 'planned',
  sort_order int DEFAULT 0,
  date date,
  category text DEFAULT 'general'
);

CREATE TABLE IF NOT EXISTS public.team (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  role text NOT NULL,
  avatar_url text,
  linkedin_url text,
  sort_order int DEFAULT 0,
  bio text,
  social_links jsonb DEFAULT '{}'::jsonb
);

ALTER TABLE public.subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.roadmap ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "public read roadmap" ON public.roadmap;
CREATE POLICY "public read roadmap" ON public.roadmap FOR SELECT USING (true);

DROP POLICY IF EXISTS "public read team" ON public.team;
CREATE POLICY "public read team" ON public.team FOR SELECT USING (true);

INSERT INTO public.roadmap (quarter, title, description, status, sort_order)
SELECT v.quarter, v.title, v.description, v.status, v.sort_order
FROM (VALUES
  ('Q1 2026', 'Token launch and audit', 'Launch and third-party audit.', 'done', 1),
  ('Q2 2026', 'Mobile app beta', 'Beta release of the mobile app.', 'in-progress', 2),
  ('Q3 2026', 'Governance portal live', 'Community governance portal.', 'planned', 3),
  ('Q4 2026', 'Partnerships and exchange listings', 'Partner integrations and listings.', 'planned', 4)
) AS v(quarter, title, description, status, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM public.roadmap LIMIT 1);

INSERT INTO public.team (name, role, avatar_url, linkedin_url, sort_order)
SELECT v.name, v.role, v.avatar_url, v.linkedin_url, v.sort_order
FROM (VALUES
  ('Alex Morgan', 'CEO', '', '#', 1),
  ('Priya Raman', 'CTO', '', '#', 2),
  ('Jordan Lee', 'Head of Product', '', '#', 3)
) AS v(name, role, avatar_url, linkedin_url, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM public.team LIMIT 1);

-- ─── PROFILES, WALLETS, AUTH, NOTIFICATIONS, AUDIT ──────────────────────────
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text,
  display_name text,
  referral_code text UNIQUE NOT NULL,
  referred_by text,
  status text DEFAULT 'active',
  mobile_number text,
  country_code text,
  country_iso2 text,
  country text,
  timezone text DEFAULT 'UTC',
  unique_user_id text UNIQUE,
  sponsor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  is_restricted_country boolean DEFAULT false,
  is_admin boolean NOT NULL DEFAULT false,
  role text NOT NULL DEFAULT 'user',
  kyc_status text NOT NULL DEFAULT 'not_started',
  two_factor_enabled boolean DEFAULT false,
  email_verified boolean NOT NULL DEFAULT false,
  email_verified_at timestamptz,
  notification_preferences jsonb NOT NULL DEFAULT '{"transactions":false,"referrals":false,"governance":false,"news":false}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT check_account_status CHECK (status IN ('active', 'suspended', 'frozen', 'blocked')),
  CONSTRAINT check_profile_status CHECK (status IN ('active', 'suspended', 'frozen', 'blocked')),
  CONSTRAINT check_unique_user_id_format CHECK (unique_user_id IS NULL OR unique_user_id ~ '^UID[0-9]{6}$'),
  CONSTRAINT check_role CHECK (role IN ('user', 'admin', 'moderator')),
  CONSTRAINT check_kyc_status CHECK (kyc_status IN ('not_started', 'pending', 'approved', 'rejected', 'resubmit'))
);

CREATE TABLE IF NOT EXISTS public.wallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  address text NOT NULL,
  chain_id int DEFAULT 97,
  is_primary boolean DEFAULT true,
  verified_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, address, chain_id)
);

CREATE TABLE IF NOT EXISTS public.auth_nonces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  address text NOT NULL,
  nonce text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.email_otps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  destination text NOT NULL,
  code_hash text NOT NULL,
  type text NOT NULL DEFAULT 'registration',
  expires_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  consumed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL,
  message text NOT NULL,
  type text DEFAULT 'info',
  read boolean DEFAULT false,
  link text,
  link_type text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid,
  action text NOT NULL,
  details jsonb DEFAULT '{}'::jsonb,
  ip_address text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.admin_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid REFERENCES public.profiles(id),
  action text NOT NULL,
  target_user_id uuid REFERENCES public.profiles(id),
  reason text,
  metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_otps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_audit_log ENABLE ROW LEVEL SECURITY;

-- Profiles RLS + Grants (locked down: writes via service_role only)
REVOKE INSERT, UPDATE ON public.profiles FROM anon, authenticated;
DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
CREATE POLICY "Users can view own profile" ON public.profiles FOR SELECT USING (auth.uid() = id);
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can insert own profile" ON public.profiles;

-- Wallets RLS + Grants (no client insert)
REVOKE INSERT ON public.wallets FROM anon, authenticated;
DROP POLICY IF EXISTS "Users can view own wallets" ON public.wallets;
CREATE POLICY "Users can view own wallets" ON public.wallets FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can insert own wallets" ON public.wallets;
DROP POLICY IF EXISTS "Users can delete own wallets" ON public.wallets;
CREATE POLICY "Users can delete own wallets" ON public.wallets FOR DELETE USING (auth.uid() = user_id);

-- Notifications RLS + Grants (no client insert)
REVOKE INSERT ON public.notifications FROM anon, authenticated;
DROP POLICY IF EXISTS "Users can view own notifications" ON public.notifications;
CREATE POLICY "Users can view own notifications" ON public.notifications FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can insert own notifications" ON public.notifications;
DROP POLICY IF EXISTS "Users can update own notifications" ON public.notifications;
CREATE POLICY "Users can update own notifications" ON public.notifications FOR UPDATE USING (auth.uid() = user_id);

-- Auth nonces & email_otps: service_role only (no client policies)
DROP POLICY IF EXISTS "Enable all for auth_nonces" ON public.auth_nonces;

-- Audit logs (service_role only for writes)
DROP POLICY IF EXISTS "Enable select for audit_logs" ON public.audit_logs;
DROP POLICY IF EXISTS "Enable insert for audit_logs" ON public.audit_logs;
REVOKE INSERT, UPDATE, DELETE ON public.audit_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.audit_logs TO service_role;

-- Admin audit log (admins read, service_role only for writes)
DROP POLICY IF EXISTS "Admins read audit log" ON public.admin_audit_log;
DROP POLICY IF EXISTS "Admins can read audit log" ON public.admin_audit_log;
CREATE POLICY "Admins can read audit log" ON public.admin_audit_log
  FOR SELECT USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_admin = true));
DROP POLICY IF EXISTS "Service role insert audit log" ON public.admin_audit_log;
REVOKE INSERT, UPDATE, DELETE ON public.admin_audit_log FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.admin_audit_log TO service_role;

-- Email OTPs (service_role only)
REVOKE ALL ON public.email_otps FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.email_otps TO service_role;

-- Auth user creation trigger
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger AS $$
DECLARE
  new_ref_code text;
BEGIN
  new_ref_code := 'NSP-' || upper(substr(md5(random()::text), 1, 8));
  INSERT INTO public.profiles (id, email, display_name, referral_code, referred_by)
  VALUES (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'display_name', split_part(new.email, '@', 1)),
    new_ref_code,
    new.raw_user_meta_data->>'referred_by'
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN new;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ─── DASHBOARD & FINANCIAL TABLES ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  wallet_id uuid REFERENCES public.wallets(id) ON DELETE SET NULL,
  type text NOT NULL CHECK (type IN ('buy', 'sell', 'stake', 'unstake', 'claim', 'referral_bonus', 'transfer_in', 'transfer_out')),
  amount numeric(36, 18) NOT NULL DEFAULT 0,
  symbol text NOT NULL DEFAULT 'TOKEN',
  usd_value numeric(18, 2),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'failed')),
  tx_hash text,
  block_number bigint,
  chain_id integer NOT NULL DEFAULT 97,
  metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);

ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own transactions" ON public.transactions;
CREATE POLICY "Users see own transactions" ON public.transactions FOR SELECT USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.staking_positions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  wallet_address text NOT NULL,
  amount numeric(36, 18) NOT NULL DEFAULT 0,
  symbol text NOT NULL DEFAULT 'TOKEN',
  started_at timestamptz NOT NULL DEFAULT now(),
  lock_days integer NOT NULL DEFAULT 30,
  unlocks_at timestamptz NOT NULL,
  earned numeric(36, 18) NOT NULL DEFAULT 0,
  reward_rate numeric(10, 4) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unlocked', 'claimed', 'cancelled')),
  stake_tx_hash text,
  unstake_tx_hash text,
  chain_id integer NOT NULL DEFAULT 97,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.staking_positions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own staking" ON public.staking_positions;
CREATE POLICY "Users see own staking" ON public.staking_positions FOR SELECT USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.rewards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  staking_position_id uuid REFERENCES public.staking_positions(id) ON DELETE SET NULL,
  source text NOT NULL CHECK (source IN ('staking', 'referral', 'bonus', 'airdrop')),
  amount numeric(36, 18) NOT NULL DEFAULT 0,
  symbol text NOT NULL DEFAULT 'TOKEN',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimable', 'claimed', 'expired')),
  claim_tx_hash text,
  claimable_at timestamptz,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.rewards ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own rewards" ON public.rewards;
CREATE POLICY "Users see own rewards" ON public.rewards FOR SELECT USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.portfolio_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  total_value numeric(18, 2) NOT NULL DEFAULT 0,
  token_balance numeric(36, 18) NOT NULL DEFAULT 0,
  staked_balance numeric(36, 18) NOT NULL DEFAULT 0,
  rewards_balance numeric(36, 18) NOT NULL DEFAULT 0,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.portfolio_snapshots ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own portfolio" ON public.portfolio_snapshots;
CREATE POLICY "Users see own portfolio" ON public.portfolio_snapshots FOR SELECT USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  body text NOT NULL,
  type text NOT NULL DEFAULT 'general' CHECK (type IN ('general', 'update', 'alert', 'maintenance')),
  is_pinned boolean NOT NULL DEFAULT false,
  is_published boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  created_by uuid REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.announcements ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone can read published announcements" ON public.announcements;
CREATE POLICY "Anyone can read published announcements" ON public.announcements FOR SELECT USING (is_published = true);

INSERT INTO public.announcements (title, body, type, is_pinned, is_published, published_at)
SELECT 'Welcome to the platform', 'Thank you for joining. Complete your KYC to unlock all features.', 'general', true, true, now()
WHERE NOT EXISTS (SELECT 1 FROM public.announcements LIMIT 1);

-- ─── ADMIN & USER PANEL TABLES ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.kyc_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  document_type text NOT NULL DEFAULT 'passport' CHECK (document_type IN ('passport', 'national_id', 'driving_license')),
  document_number text,
  full_name text NOT NULL,
  date_of_birth date,
  country_iso2 text,
  country text,
  address text,
  front_url text,
  back_url text,
  selfie_url text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'resubmit')),
  reason text,
  reviewed_by uuid REFERENCES public.profiles(id),
  reviewed_at timestamptz,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.kyc_submissions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own KYC submissions" ON public.kyc_submissions;
CREATE POLICY "Users see own KYC submissions" ON public.kyc_submissions FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users insert own KYC submissions" ON public.kyc_submissions;
DROP POLICY IF EXISTS "Admins manage kyc submissions" ON public.kyc_submissions;
CREATE POLICY "Admins manage kyc submissions" ON public.kyc_submissions
  FOR ALL USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_admin = true));

CREATE TABLE IF NOT EXISTS public.presale_rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_number int NOT NULL DEFAULT 1,
  name text NOT NULL,
  price_usd numeric(18, 8) NOT NULL CHECK (price_usd > 0),
  hard_cap numeric(36, 18) NOT NULL CHECK (hard_cap > 0),
  sold numeric(36, 18) NOT NULL DEFAULT 0,
  min_per_wallet numeric(36, 18) NOT NULL DEFAULT 0,
  max_per_wallet numeric(36, 18) NOT NULL,
  start_time timestamptz NOT NULL,
  end_time timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'active', 'paused', 'ended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_time > start_time),
  CHECK (min_per_wallet < max_per_wallet)
);

ALTER TABLE public.presale_rounds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone can read presale rounds" ON public.presale_rounds;
CREATE POLICY "Anyone can read presale rounds" ON public.presale_rounds FOR SELECT USING (true);
DROP POLICY IF EXISTS "Admins manage presale rounds" ON public.presale_rounds;
CREATE POLICY "Admins manage presale rounds" ON public.presale_rounds
  FOR ALL USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_admin = true));

CREATE TABLE IF NOT EXISTS public.staking_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lock_days int NOT NULL UNIQUE,
  reward_rate_bps int NOT NULL CHECK (reward_rate_bps >= 0 AND reward_rate_bps <= 10000),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.staking_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone can read staking config" ON public.staking_config;
CREATE POLICY "Anyone can read staking config" ON public.staking_config FOR SELECT USING (true);
DROP POLICY IF EXISTS "Admins manage staking config" ON public.staking_config;
CREATE POLICY "Admins manage staking config" ON public.staking_config
  FOR ALL USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_admin = true));

INSERT INTO public.staking_config (lock_days, reward_rate_bps, is_active) VALUES
  (30, 500, true),
  (90, 900, true),
  (180, 1400, true),
  (365, 2000, true)
ON CONFLICT (lock_days) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.withdrawal_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  amount numeric(36, 18) NOT NULL CHECK (amount > 0),
  symbol text NOT NULL DEFAULT 'TOKEN',
  wallet_address text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'processed', 'cancelled')),
  tx_hash text,
  reason text,
  note text,
  reviewed_by uuid REFERENCES public.profiles(id),
  reviewed_at timestamptz,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.withdrawal_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own withdrawal requests" ON public.withdrawal_requests;
CREATE POLICY "Users see own withdrawal requests" ON public.withdrawal_requests FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users insert own withdrawal requests" ON public.withdrawal_requests;
DROP POLICY IF EXISTS "Admins manage withdrawal requests" ON public.withdrawal_requests;
CREATE POLICY "Admins manage withdrawal requests" ON public.withdrawal_requests
  FOR ALL USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_admin = true));

CREATE TABLE IF NOT EXISTS public.support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  subject text NOT NULL,
  category text NOT NULL DEFAULT 'general',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  assigned_to uuid REFERENCES public.profiles(id),
  tx_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.support_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
  sender_id uuid REFERENCES public.profiles(id),
  message text NOT NULL,
  is_internal boolean NOT NULL DEFAULT false,
  attachments jsonb DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own tickets" ON public.support_tickets;
CREATE POLICY "Users see own tickets" ON public.support_tickets FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users insert own tickets" ON public.support_tickets;
DROP POLICY IF EXISTS "Admins manage support tickets" ON public.support_tickets;
CREATE POLICY "Admins manage support tickets" ON public.support_tickets
  FOR ALL USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_admin = true));

ALTER TABLE public.support_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see messages on own tickets" ON public.support_messages;
CREATE POLICY "Users see messages on own tickets" ON public.support_messages
  FOR SELECT USING (
    is_internal = false AND
    ticket_id IN (SELECT id FROM public.support_tickets WHERE user_id = auth.uid())
  );
DROP POLICY IF EXISTS "Users insert messages on own tickets" ON public.support_messages;
DROP POLICY IF EXISTS "Admins manage support messages" ON public.support_messages;
CREATE POLICY "Admins manage support messages" ON public.support_messages
  FOR ALL USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_admin = true));

CREATE TABLE IF NOT EXISTS public.membership_tiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  min_tokens numeric(36, 18) NOT NULL DEFAULT 0,
  reward_bonus_bps integer NOT NULL DEFAULT 0,
  color text NOT NULL DEFAULT 'gray',
  icon text NOT NULL DEFAULT 'star',
  benefits jsonb DEFAULT '[]',
  created_at timestamptz DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS membership_tiers_name_key ON public.membership_tiers(name);
INSERT INTO public.membership_tiers (name, min_tokens, reward_bonus_bps, color, icon, benefits) VALUES
  ('Bronze', 100, 0, 'amber', 'award', '["Access to staking","1-level referral bonus","Basic support"]'),
  ('Silver', 500, 200, 'gray', 'award', '["Bronze benefits","+2% staking bonus","Priority support"]'),
  ('Gold', 2000, 500, 'yellow', 'crown', '["Silver benefits","+5% staking bonus","Governance voting weight x2"]'),
  ('Platinum', 5000, 1000, 'purple', 'diamond', '["Gold benefits","+10% staking bonus","Early presale access","VIP support"]'),
  ('Diamond', 10000, 2000, 'blue', 'gem', '["Platinum benefits","+20% staking bonus","Advisory board access"]')
ON CONFLICT (name) DO NOTHING;

ALTER TABLE public.membership_tiers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone can read tiers" ON public.membership_tiers;
CREATE POLICY "Anyone can read tiers" ON public.membership_tiers FOR SELECT USING (true);

-- ─── INDEXES (0003_indexes + 0004 + 0005 + 0010 + 0012_email_verification + 0014_indexes) ──────────────────────
CREATE INDEX IF NOT EXISTS idx_profiles_referred_by ON public.profiles(referred_by);
CREATE INDEX IF NOT EXISTS idx_profiles_referral_code ON public.profiles(referral_code);
CREATE INDEX IF NOT EXISTS idx_profiles_role ON public.profiles(role);
CREATE INDEX IF NOT EXISTS idx_profiles_kyc_status ON public.profiles(kyc_status);
CREATE INDEX IF NOT EXISTS idx_profiles_sponsor_id ON public.profiles(sponsor_id);
CREATE INDEX IF NOT EXISTS idx_profiles_sponsor_id_fk ON public.profiles(sponsor_id) WHERE sponsor_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_unique_user_id ON public.profiles(unique_user_id) WHERE unique_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_profiles_email_trgm ON public.profiles USING gin (email gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_profiles_display_name_trgm ON public.profiles USING gin (display_name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_wallets_address ON public.wallets(address);
CREATE INDEX IF NOT EXISTS idx_wallets_user_id ON public.wallets(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_address_chain_unique ON public.wallets(address, chain_id);

CREATE INDEX IF NOT EXISTS idx_auth_nonces_address ON public.auth_nonces(address);
CREATE INDEX IF NOT EXISTS idx_auth_nonces_expires_at ON public.auth_nonces(expires_at);

CREATE INDEX IF NOT EXISTS idx_email_otps_lookup ON public.email_otps(destination, expires_at) WHERE consumed = false;
CREATE INDEX IF NOT EXISTS idx_email_otps_expires_at ON public.email_otps(expires_at);
CREATE INDEX IF NOT EXISTS idx_email_otps_destination_type ON public.email_otps(destination, type);

CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON public.notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user_read_created ON public.notifications(user_id, read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON public.audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON public.audit_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at ON public.admin_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_admin_id ON public.admin_audit_log(admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_target_user_id ON public.admin_audit_log(target_user_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_action ON public.admin_audit_log(action);

CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON public.transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_transactions_created_at ON public.transactions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_type ON public.transactions(type);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON public.transactions(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_tx_hash ON public.transactions(tx_hash) WHERE tx_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_staking_user_id ON public.staking_positions(user_id);
CREATE INDEX IF NOT EXISTS idx_staking_status ON public.staking_positions(status);
CREATE INDEX IF NOT EXISTS idx_staking_positions_user_status ON public.staking_positions(user_id, status);

CREATE INDEX IF NOT EXISTS idx_rewards_user_id ON public.rewards(user_id);
CREATE INDEX IF NOT EXISTS idx_rewards_status ON public.rewards(status);
CREATE INDEX IF NOT EXISTS idx_rewards_source ON public.rewards(source);
CREATE INDEX IF NOT EXISTS idx_rewards_user_status ON public.rewards(user_id, status);

CREATE INDEX IF NOT EXISTS idx_portfolio_user_recorded ON public.portfolio_snapshots(user_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_announcements_published ON public.announcements(published_at DESC) WHERE is_published = true;

CREATE INDEX IF NOT EXISTS idx_kyc_submissions_user_id ON public.kyc_submissions(user_id);
CREATE INDEX IF NOT EXISTS idx_kyc_submissions_status ON public.kyc_submissions(status);
CREATE INDEX IF NOT EXISTS idx_kyc_submissions_submitted_at ON public.kyc_submissions(submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_kyc_submissions_full_name ON public.kyc_submissions(full_name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kyc_submissions_one_active_per_user ON public.kyc_submissions(user_id) WHERE status IN ('pending', 'approved');

CREATE INDEX IF NOT EXISTS idx_presale_rounds_status ON public.presale_rounds(status);

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_id ON public.withdrawal_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_status ON public.withdrawal_requests(status);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_created_at ON public.withdrawal_requests(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_wallet_address ON public.withdrawal_requests(wallet_address);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_status ON public.withdrawal_requests(user_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawal_requests_one_pending_per_user ON public.withdrawal_requests(user_id) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_support_tickets_user_id ON public.support_tickets(user_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON public.support_tickets(status);
CREATE INDEX IF NOT EXISTS idx_support_tickets_priority ON public.support_tickets(priority);
CREATE INDEX IF NOT EXISTS idx_support_tickets_user_status ON public.support_tickets(user_id, status);
CREATE INDEX IF NOT EXISTS idx_support_tickets_updated_at ON public.support_tickets(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_support_messages_ticket_id ON public.support_messages(ticket_id);
CREATE INDEX IF NOT EXISTS idx_support_messages_ticket_created ON public.support_messages(ticket_id, created_at);

CREATE INDEX IF NOT EXISTS idx_contact_messages_created_at ON public.contact_messages(created_at DESC);

-- ─── FUNCTIONS (0007 + 0015 + 0016) ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.user_panel_kyc_submit(uid uuid, payload jsonb)
RETURNS uuid LANGUAGE plpgsql SET search_path = public AS $$
DECLARE sid uuid;
BEGIN
  PERFORM 1 FROM profiles WHERE id=uid FOR UPDATE;
  IF EXISTS(SELECT 1 FROM kyc_submissions WHERE user_id=uid AND status IN ('pending','approved')) THEN RAISE EXCEPTION 'KYC_DUPLICATE'; END IF;
  INSERT INTO kyc_submissions(user_id,full_name,date_of_birth,country,document_type,document_number,address,front_url,back_url,selfie_url,status,submitted_at)
  VALUES(uid,payload->>'fullName',(payload->>'dateOfBirth')::date,payload->>'country',payload->>'documentType',payload->>'documentNumber',payload->>'address',payload->>'front',payload->>'back',payload->>'selfie','pending',now()) RETURNING id INTO sid;
  UPDATE profiles SET kyc_status='pending' WHERE id=uid;
  INSERT INTO notifications(user_id,title,message,type,link,link_type) VALUES(uid,'KYC submitted','KYC submitted successfully. We will review within 24-48 hours.','info','/kyc','kyc');
  RETURN sid;
END $$;

CREATE OR REPLACE FUNCTION public.user_panel_kyc_reset(uid uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE row kyc_submissions;
BEGIN
  PERFORM 1 FROM profiles WHERE id=uid FOR UPDATE;
  SELECT * INTO row FROM kyc_submissions WHERE user_id=uid ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF row.id IS NULL OR row.status NOT IN ('rejected','resubmit') THEN RAISE EXCEPTION 'KYC_RESET'; END IF;
  DELETE FROM kyc_submissions WHERE id=row.id;
  UPDATE profiles SET kyc_status='not_started' WHERE id=uid;
  RETURN jsonb_build_array(row.front_url,row.back_url,row.selfie_url);
END $$;

CREATE OR REPLACE FUNCTION public.user_panel_ticket_create(uid uuid, tid uuid, payload jsonb)
RETURNS uuid LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM 1 FROM profiles WHERE id=uid FOR UPDATE;
  IF (SELECT count(*) FROM support_tickets WHERE user_id=uid AND status IN ('open','in_progress')) >= 5 THEN RAISE EXCEPTION 'OPEN_TICKET_LIMIT'; END IF;
  INSERT INTO support_tickets(id,user_id,subject,category,tx_hash) VALUES(tid,uid,payload->>'subject',payload->>'category',nullif(payload->>'txHash',''));
  INSERT INTO support_messages(ticket_id,sender_id,message,attachments) VALUES(tid,uid,payload->>'message',coalesce(payload->'attachments','[]'::jsonb));
  INSERT INTO notifications(user_id,title,message,type,link,link_type) VALUES(uid,'Support ticket created','Support ticket #'||tid||' created. We''ll respond within 24 hours.','info','/support/'||tid,'support');
  RETURN tid;
END $$;

CREATE OR REPLACE FUNCTION public.user_panel_ticket_reply(uid uuid, tid uuid, payload jsonb)
RETURNS uuid LANGUAGE plpgsql SET search_path = public AS $$
DECLARE row support_tickets; mid uuid;
BEGIN
  PERFORM 1 FROM profiles WHERE id=uid FOR UPDATE;
  SELECT * INTO row FROM support_tickets WHERE id=tid AND user_id=uid FOR UPDATE;
  IF row.id IS NULL THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF row.status='closed' THEN RAISE EXCEPTION 'TICKET_CLOSED'; END IF;
  IF row.status='resolved' AND (SELECT count(*) FROM support_tickets WHERE user_id=uid AND status IN ('open','in_progress')) >= 5 THEN RAISE EXCEPTION 'OPEN_TICKET_LIMIT'; END IF;
  INSERT INTO support_messages(ticket_id,sender_id,message,attachments) VALUES(tid,uid,payload->>'message',coalesce(payload->'attachments','[]'::jsonb)) RETURNING id INTO mid;
  UPDATE support_tickets SET updated_at=now(),status=CASE WHEN status='resolved' THEN 'open' ELSE status END WHERE id=tid;
  RETURN mid;
END $$;

CREATE OR REPLACE FUNCTION public.user_panel_withdrawal_create(uid uuid, payload jsonb)
RETURNS uuid LANGUAGE plpgsql SET search_path = public AS $$
DECLARE kyc text; wid uuid;
BEGIN
  SELECT kyc_status INTO kyc FROM profiles WHERE id=uid FOR UPDATE;
  IF kyc IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'KYC_REQUIRED'; END IF;
  IF EXISTS(SELECT 1 FROM withdrawal_requests WHERE user_id=uid AND status='pending') THEN RAISE EXCEPTION 'WITHDRAWAL_PENDING'; END IF;
  IF (payload->>'amount')::numeric < 0.01 THEN RAISE EXCEPTION 'Invalid amount'; END IF;
  INSERT INTO withdrawal_requests(user_id,amount,symbol,wallet_address,note,status) VALUES(uid,(payload->>'amount')::numeric,payload->>'symbol',payload->>'walletAddress',payload->>'note','pending') RETURNING id INTO wid;
  INSERT INTO notifications(user_id,title,message,type,link,link_type) VALUES(uid,'Withdrawal requested','Withdrawal request submitted. Processing within 1-3 business days.','info','/withdrawals','withdrawal');
  RETURN wid;
END $$;

REVOKE ALL ON FUNCTION public.user_panel_kyc_submit(uuid,jsonb), public.user_panel_kyc_reset(uuid), public.user_panel_ticket_create(uuid,uuid,jsonb), public.user_panel_ticket_reply(uuid,uuid,jsonb), public.user_panel_withdrawal_create(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.user_panel_kyc_submit(uuid,jsonb), public.user_panel_kyc_reset(uuid), public.user_panel_ticket_create(uuid,uuid,jsonb), public.user_panel_ticket_reply(uuid,uuid,jsonb), public.user_panel_withdrawal_create(uuid,jsonb) TO service_role;

-- Cleanup functions (0015)
CREATE OR REPLACE FUNCTION public.cleanup_expired_email_otps()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE deleted_count integer;
BEGIN
  DELETE FROM public.email_otps WHERE expires_at < now();
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_expired_auth_nonces()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE deleted_count integer;
BEGIN
  DELETE FROM public.auth_nonces WHERE expires_at < now();
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_expired_tokens()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE otps_deleted integer; nonces_deleted integer;
BEGIN
  otps_deleted := public.cleanup_expired_email_otps();
  nonces_deleted := public.cleanup_expired_auth_nonces();
  RETURN jsonb_build_object('email_otps_deleted', otps_deleted, 'auth_nonces_deleted', nonces_deleted);
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_email_otps(), public.cleanup_expired_auth_nonces(), public.cleanup_expired_tokens() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_email_otps(), public.cleanup_expired_auth_nonces(), public.cleanup_expired_tokens() TO service_role;

-- Aggregate RPCs (0016)
CREATE OR REPLACE FUNCTION public.get_user_dashboard_stats(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH user_prof AS (SELECT referral_code FROM public.profiles WHERE id = p_user_id)
  SELECT jsonb_build_object(
    'staked_balance', COALESCE((SELECT sum(amount)::text FROM public.staking_positions WHERE user_id = p_user_id AND status = 'active'), '0'),
    'active_positions', COALESCE((SELECT count(*) FROM public.staking_positions WHERE user_id = p_user_id AND status = 'active'), 0),
    'claimable_rewards', COALESCE((SELECT sum(amount)::text FROM public.rewards WHERE user_id = p_user_id AND status = 'claimable'), '0'),
    'referrals_total', COALESCE((SELECT count(*) FROM public.profiles p, user_prof up WHERE up.referral_code IS NOT NULL AND p.referred_by = up.referral_code), 0),
    'referrals_verified', COALESCE((SELECT count(*) FROM public.profiles p, user_prof up WHERE up.referral_code IS NOT NULL AND p.referred_by = up.referral_code AND p.status = 'active'), 0),
    'unread_notifications', COALESCE((SELECT count(*) FROM public.notifications WHERE user_id = p_user_id AND read = false), 0)
  );
$$;

CREATE OR REPLACE FUNCTION public.get_user_rewards_summary(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'total_earned', COALESCE(sum(amount), 0)::text,
    'claimable', COALESCE(sum(amount) FILTER (WHERE status = 'claimable'), 0)::text,
    'claimed', COALESCE(sum(amount) FILTER (WHERE status = 'claimed'), 0)::text
  )
  FROM public.rewards WHERE user_id = p_user_id;
$$;

CREATE OR REPLACE FUNCTION public.get_staking_summary(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'total_pool_staked', COALESCE((SELECT sum(amount)::text FROM public.staking_positions WHERE status IN ('active', 'unlocked')), '0'),
    'user_total_staked', COALESCE((SELECT sum(amount)::text FROM public.staking_positions WHERE user_id = p_user_id AND status IN ('active', 'unlocked')), '0'),
    'user_active_positions', COALESCE((SELECT count(*) FROM public.staking_positions WHERE user_id = p_user_id AND status IN ('active', 'unlocked')), 0),
    'user_total_earned', COALESCE((SELECT sum(earned)::text FROM public.staking_positions WHERE user_id = p_user_id), '0'),
    'user_pending_rewards', COALESCE((SELECT sum(amount)::text FROM public.rewards WHERE user_id = p_user_id AND status = 'claimable'), '0')
  );
$$;

CREATE OR REPLACE FUNCTION public.get_admin_dashboard_stats()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'total_users', (SELECT count(*) FROM public.profiles WHERE role <> 'admin'),
    'new_users_today', (SELECT count(*) FROM public.profiles WHERE role <> 'admin' AND created_at >= date_trunc('day', now())),
    'kyc_pending', (SELECT count(*) FROM public.profiles WHERE kyc_status = 'pending'),
    'sold', COALESCE((SELECT sum(sold)::text FROM public.presale_rounds), '0'),
    'total_staked', COALESCE((SELECT sum(amount)::text FROM public.staking_positions WHERE status = 'active'), '0'),
    'open_tickets', (SELECT count(*) FROM public.support_tickets WHERE status = 'open'),
    'pending_withdrawals', (SELECT count(*) FROM public.withdrawal_requests WHERE status = 'pending'),
    'revenue_usd', COALESCE((SELECT sum(usd_value)::text FROM public.transactions WHERE status = 'confirmed'), '0'),
    'signups_last_7_days', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day)
      FROM (SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt FROM public.profiles WHERE role <> 'admin' AND created_at >= now() - interval '7 days' GROUP BY 1) s
    ), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.admin_report_users(p_from timestamptz DEFAULT NULL, p_to timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH filtered AS (
    SELECT status, kyc_status, country_iso2, created_at FROM public.profiles
    WHERE role <> 'admin' AND (p_from IS NULL OR created_at >= p_from) AND (p_to IS NULL OR created_at <= p_to)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'byStatus', COALESCE((SELECT jsonb_object_agg(status, cnt) FROM (SELECT status, count(*) AS cnt FROM filtered GROUP BY status) s), '{}'::jsonb),
    'byKycStatus', COALESCE((SELECT jsonb_object_agg(kyc_status, cnt) FROM (SELECT kyc_status, count(*) AS cnt FROM filtered GROUP BY kyc_status) k), '{}'::jsonb),
    'byCountry', COALESCE((SELECT jsonb_object_agg(country_iso2, cnt) FROM (SELECT country_iso2, count(*) AS cnt FROM filtered WHERE country_iso2 IS NOT NULL GROUP BY country_iso2) c), '{}'::jsonb),
    'signupsByDay', COALESCE((SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day) FROM (SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt FROM filtered GROUP BY 1) d), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.admin_report_transactions(p_from timestamptz DEFAULT NULL, p_to timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH filtered AS (
    SELECT type, status, usd_value, created_at FROM public.transactions
    WHERE (p_from IS NULL OR created_at >= p_from) AND (p_to IS NULL OR created_at <= p_to)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'totalVolumeUsd', COALESCE((SELECT sum(usd_value)::text FROM filtered WHERE status = 'confirmed'), '0'),
    'byType', COALESCE((SELECT jsonb_object_agg(type, cnt) FROM (SELECT type, count(*) AS cnt FROM filtered GROUP BY type) t), '{}'::jsonb),
    'byStatus', COALESCE((SELECT jsonb_object_agg(status, cnt) FROM (SELECT status, count(*) AS cnt FROM filtered GROUP BY status) s), '{}'::jsonb),
    'volumeByDay', COALESCE((SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day) FROM (SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt FROM filtered GROUP BY 1) d), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.admin_report_staking(p_from timestamptz DEFAULT NULL, p_to timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH filtered AS (
    SELECT lock_days, status, amount, earned, created_at FROM public.staking_positions
    WHERE (p_from IS NULL OR created_at >= p_from) AND (p_to IS NULL OR created_at <= p_to)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'totalStaked', COALESCE((SELECT sum(amount)::text FROM filtered), '0'),
    'totalEarned', COALESCE((SELECT sum(earned)::text FROM filtered), '0'),
    'byLockDays', COALESCE((SELECT jsonb_object_agg(lock_days::text, cnt) FROM (SELECT lock_days, count(*) AS cnt FROM filtered GROUP BY lock_days) l), '{}'::jsonb),
    'byStatus', COALESCE((SELECT jsonb_object_agg(status, cnt) FROM (SELECT status, count(*) AS cnt FROM filtered GROUP BY status) s), '{}'::jsonb),
    'positionsByDay', COALESCE((SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day) FROM (SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt FROM filtered GROUP BY 1) d), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.admin_report_referrals(p_from timestamptz DEFAULT NULL, p_to timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH filtered AS (
    SELECT sponsor_id, created_at FROM public.profiles
    WHERE role <> 'admin' AND sponsor_id IS NOT NULL AND (p_from IS NULL OR created_at >= p_from) AND (p_to IS NULL OR created_at <= p_to)
  ),
  top_sponsors AS (
    SELECT f.sponsor_id AS id, COALESCE(s.display_name, s.email) AS name, count(*) AS count
    FROM filtered f JOIN public.profiles s ON s.id = f.sponsor_id
    GROUP BY f.sponsor_id, s.display_name, s.email ORDER BY count(*) DESC LIMIT 20
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'topReferrers', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name, 'count', count) ORDER BY count DESC) FROM top_sponsors), '[]'::jsonb),
    'referralsByDay', COALESCE((SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day) FROM (SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt FROM filtered GROUP BY 1) d), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION
  public.get_user_dashboard_stats(uuid),
  public.get_user_rewards_summary(uuid),
  public.get_staking_summary(uuid),
  public.get_admin_dashboard_stats(),
  public.admin_report_users(timestamptz, timestamptz),
  public.admin_report_transactions(timestamptz, timestamptz),
  public.admin_report_staking(timestamptz, timestamptz),
  public.admin_report_referrals(timestamptz, timestamptz)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.get_user_dashboard_stats(uuid),
  public.get_user_rewards_summary(uuid),
  public.get_staking_summary(uuid),
  public.get_admin_dashboard_stats(),
  public.admin_report_users(timestamptz, timestamptz),
  public.admin_report_transactions(timestamptz, timestamptz),
  public.admin_report_staking(timestamptz, timestamptz),
  public.admin_report_referrals(timestamptz, timestamptz)
TO service_role;


-- ─── EMAIL VERIFICATION INDEXES (0012_email_verification) ───────────────────
-- (email_verified / email_verified_at columns are declared on public.profiles above.)
CREATE INDEX IF NOT EXISTS idx_profiles_email_lower ON public.profiles (lower(email));
CREATE INDEX IF NOT EXISTS idx_email_otps_dest_type_created
  ON public.email_otps (destination, type, created_at DESC);

-- ─── BALANCE LEDGER & ATOMIC WITHDRAWALS (0013_balance_ledger) ──────────────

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


-- ─── WALLET FIXES (0017_data_and_referral_fixes) ────────────────────────────
-- chain_id default is 97 (declared above). Backfills for sponsor_id / unique_user_id
-- only matter for existing data and are intentionally omitted from the baseline.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_one_primary_per_user
  ON public.wallets(user_id)
  WHERE is_primary = true;

-- ─── SECURITY HARDENING & DATABASE COVERAGE (0018 & 0019) ────────────────────
ALTER TABLE public.email_otps
  DROP CONSTRAINT IF EXISTS check_email_otps_attempts_non_negative,
  ADD CONSTRAINT check_email_otps_attempts_non_negative CHECK (attempts >= 0);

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

ALTER TABLE public.profiles
  DROP CONSTRAINT IF EXISTS check_profiles_no_self_sponsor,
  ADD CONSTRAINT check_profiles_no_self_sponsor CHECK (sponsor_id IS NULL OR sponsor_id <> id);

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

  SELECT * INTO v_sub FROM public.kyc_submissions WHERE id = p_submission_id FOR UPDATE;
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

  UPDATE public.profiles SET kyc_status = p_status, updated_at = now() WHERE id = v_sub.user_id;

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
    jsonb_build_object('lock_days', p_lock_days, 'reward_rate_bps', p_reward_rate_bps, 'is_active', v_row.is_active)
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_unique_tx_hash_lower
  ON public.transactions (lower(tx_hash)) WHERE tx_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_staking_positions_unique_stake_tx_hash
  ON public.staking_positions (lower(stake_tx_hash)) WHERE stake_tx_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_staking_positions_unique_unstake_tx_hash
  ON public.staking_positions (lower(unstake_tx_hash)) WHERE unstake_tx_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_rewards_unique_claim_tx_hash
  ON public.rewards (lower(claim_tx_hash)) WHERE claim_tx_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kyc_submissions_reviewed_by
  ON public.kyc_submissions (reviewed_by) WHERE reviewed_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_reviewed_by
  ON public.withdrawal_requests (reviewed_by) WHERE reviewed_by IS NOT NULL;

ALTER TABLE public.ledger_entries
  DROP CONSTRAINT IF EXISTS check_ledger_entries_nonzero,
  ADD CONSTRAINT check_ledger_entries_nonzero CHECK (amount <> 0),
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
  ADD CONSTRAINT check_transactions_amount_non_negative CHECK (amount >= 0),
  DROP CONSTRAINT IF EXISTS check_transactions_usd_non_negative,
  ADD CONSTRAINT check_transactions_usd_non_negative CHECK (usd_value IS NULL OR usd_value >= 0);

ALTER TABLE public.staking_positions
  DROP CONSTRAINT IF EXISTS check_staking_amount_positive,
  ADD CONSTRAINT check_staking_amount_positive CHECK (amount > 0),
  DROP CONSTRAINT IF EXISTS check_staking_lock_days_positive,
  ADD CONSTRAINT check_staking_lock_days_positive CHECK (lock_days > 0),
  DROP CONSTRAINT IF EXISTS check_staking_earned_non_negative,
  ADD CONSTRAINT check_staking_earned_non_negative CHECK (earned >= 0),
  DROP CONSTRAINT IF EXISTS check_staking_reward_rate_non_negative,
  ADD CONSTRAINT check_staking_reward_rate_non_negative CHECK (reward_rate >= 0),
  DROP CONSTRAINT IF EXISTS check_staking_unlocks_after_start,
  ADD CONSTRAINT check_staking_unlocks_after_start CHECK (unlocks_at > started_at);

ALTER TABLE public.rewards
  DROP CONSTRAINT IF EXISTS check_rewards_amount_non_negative,
  ADD CONSTRAINT check_rewards_amount_non_negative CHECK (amount >= 0);

ALTER TABLE public.presale_rounds
  DROP CONSTRAINT IF EXISTS check_presale_sold_non_negative,
  ADD CONSTRAINT check_presale_sold_non_negative CHECK (sold >= 0);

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
CREATE INDEX IF NOT EXISTS idx_membership_history_user_effective ON public.membership_history (user_id, effective_from DESC);
ALTER TABLE public.membership_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own membership history" ON public.membership_history;
CREATE POLICY "Users see own membership history" ON public.membership_history FOR SELECT TO authenticated USING (auth.uid() = user_id);
REVOKE ALL ON public.membership_history FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.membership_history TO authenticated;
GRANT ALL ON public.membership_history TO service_role;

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
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_verifications_unique_tx_hash ON public.payment_verifications (lower(tx_hash)) WHERE tx_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payment_verifications_user_status ON public.payment_verifications (user_id, status, created_at DESC);
ALTER TABLE public.payment_verifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own payment verifications" ON public.payment_verifications;
CREATE POLICY "Users see own payment verifications" ON public.payment_verifications FOR SELECT TO authenticated USING (auth.uid() = user_id);
REVOKE ALL ON public.payment_verifications FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_verifications TO authenticated;
GRANT ALL ON public.payment_verifications TO service_role;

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
CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_upgrade_one_pending_per_user ON public.membership_upgrade_requests (user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_membership_upgrade_user_created ON public.membership_upgrade_requests (user_id, created_at DESC);
ALTER TABLE public.membership_upgrade_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own membership upgrade requests" ON public.membership_upgrade_requests;
CREATE POLICY "Users see own membership upgrade requests" ON public.membership_upgrade_requests FOR SELECT TO authenticated USING (auth.uid() = user_id);
REVOKE ALL ON public.membership_upgrade_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.membership_upgrade_requests TO authenticated;
GRANT ALL ON public.membership_upgrade_requests TO service_role;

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
CREATE UNIQUE INDEX IF NOT EXISTS idx_donations_unique_tx_hash ON public.donations (lower(tx_hash)) WHERE tx_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_donations_user_created ON public.donations (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_donations_status ON public.donations (payment_status);
ALTER TABLE public.donations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users see own donations" ON public.donations;
CREATE POLICY "Users see own donations" ON public.donations FOR SELECT TO authenticated USING (auth.uid() = user_id);
REVOKE ALL ON public.donations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.donations TO authenticated;
GRANT ALL ON public.donations TO service_role;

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
CREATE INDEX IF NOT EXISTS idx_token_supply_snapshots_symbol_recorded ON public.token_supply_snapshots (symbol, recorded_at DESC);
ALTER TABLE public.token_supply_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.token_supply_snapshots FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.token_supply_snapshots TO service_role;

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
  public.otp_claim_attempt(text, text, int),
  public.otp_consume(uuid),
  public.ensure_wallet_user_profile(uuid, text, int, text),
  public.admin_kyc_review(uuid, uuid, text, text),
  public.admin_update_staking_config(uuid, int, int, boolean),
  public.admin_upsert_presale_round(uuid, uuid, jsonb),
  public.ledger_credit_deposit(uuid, numeric, text, text, int, text, uuid),
  public.ledger_admin_adjustment(uuid, uuid, numeric, text, text, text),
  public.ledger_reconcile_user(uuid),
  public.ledger_reconcile_summary(),
  public.get_user_financial_summary(uuid),
  public.admin_reconcile_token_supply(uuid, text, numeric, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.otp_claim_attempt(text, text, int),
  public.otp_consume(uuid),
  public.ensure_wallet_user_profile(uuid, text, int, text),
  public.admin_kyc_review(uuid, uuid, text, text),
  public.admin_update_staking_config(uuid, int, int, boolean),
  public.admin_upsert_presale_round(uuid, uuid, jsonb),
  public.ledger_credit_deposit(uuid, numeric, text, text, int, text, uuid),
  public.ledger_admin_adjustment(uuid, uuid, numeric, text, text, text),
  public.ledger_reconcile_user(uuid),
  public.ledger_reconcile_summary(),
  public.get_user_financial_summary(uuid),
  public.admin_reconcile_token_supply(uuid, text, numeric, text)
TO service_role;

-- ─── Migration 0020: Remaining Modules Completion & Atomic RPCs ───────────────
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

-- ─── 0021 Hardening & Pagination Indexes ─────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON public.notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_staking_positions_user_created ON public.staking_positions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_created ON public.withdrawal_requests (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_user_created ON public.support_tickets (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_donations_user_created ON public.donations (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rewards_user_created ON public.rewards (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_membership_upgrade_requests_user_created ON public.membership_upgrade_requests (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON public.audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at ON public.admin_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_donations_status_created ON public.donations (payment_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rewards_status_created ON public.rewards (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_membership_upgrade_requests_status_created ON public.membership_upgrade_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_tx_hash_lower ON public.withdrawal_requests (lower(tx_hash)) WHERE tx_hash IS NOT NULL;

-- ─── 0022 Seven-Level Non-Financial Team Hierarchy ─────────────────────────────
CREATE TABLE IF NOT EXISTS public.seven_level_definitions (
  level smallint PRIMARY KEY CHECK (level BETWEEN 1 AND 7),
  name text NOT NULL,
  max_members integer NOT NULL CHECK (max_members = (2 ^ level)::integer),
  proposed_fee_usd numeric(18, 2) NOT NULL DEFAULT 0,
  compensation_enabled boolean NOT NULL DEFAULT false,
  rule_version text NOT NULL DEFAULT 'pdf-2026-12-13',
  review_status text NOT NULL DEFAULT 'blocked_pending_legal_and_math_review',
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.seven_level_definitions (level, name, max_members, proposed_fee_usd, compensation_enabled, notes)
VALUES
  (1, 'Level 1', 2,   25.00,   false, '2-wide direct tier; non-financial team tracking only'),
  (2, 'Level 2', 4,   20.00,   false, '4-member depth tier; financial rules blocked'),
  (3, 'Level 3', 8,   35.00,   false, '8-member depth tier; financial rules blocked'),
  (4, 'Level 4', 16,  70.00,   false, '16-member depth tier; financial rules blocked'),
  (5, 'Level 5', 32,  300.00,  false, '32-member depth tier; financial rules blocked'),
  (6, 'Level 6', 64,  1500.00, false, '64-member depth tier; PDF $96k/$97k mismatch unresolved'),
  (7, 'Level 7', 128, 6000.00, false, '128-member depth tier; financial rules blocked')
ON CONFLICT (level) DO NOTHING;

ALTER TABLE public.seven_level_definitions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone can read seven_level_definitions" ON public.seven_level_definitions;
CREATE POLICY "Anyone can read seven_level_definitions" ON public.seven_level_definitions FOR SELECT USING (true);
REVOKE INSERT, UPDATE, DELETE ON public.seven_level_definitions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.seven_level_definitions TO anon, authenticated;
GRANT ALL ON public.seven_level_definitions TO service_role;

CREATE TABLE IF NOT EXISTS public.seven_level_rule_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_version text NOT NULL DEFAULT 'pdf-2026-12-13',
  issue_key text NOT NULL UNIQUE,
  title text NOT NULL,
  description text NOT NULL,
  status text NOT NULL DEFAULT 'blocked' CHECK (status IN ('open', 'under_review', 'resolved', 'blocked')),
  resolution_notes text,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.seven_level_rule_reviews (rule_version, issue_key, title, description, status)
VALUES
  ('pdf-2026-12-13', 'level_6_allocation_mismatch', 'Level 6 collects $96,000 but allocates $97,000', 'Upgrade ($6,000) + Donation ($1,000) + Income ($90,000) = $97,000 against $96,000 collected (64 x $1,500).', 'blocked'),
  ('pdf-2026-12-13', 'level_4_donation_inconsistency', 'Level 4 donation per-person calculation inconsistency', 'Notes state $1.85 per person, whereas $20 / 16 = $1.25.', 'blocked'),
  ('pdf-2026-12-13', 'level_7_rounding_inconsistency', 'Level 7 per-person rounding inconsistency', 'Notes show 532 and 5,468, whereas exact figures are $531.25 and $5,468.75.', 'blocked'),
  ('pdf-2026-12-13', 'coin_units_and_valuation', 'Coin units and USD valuation undefined', 'Coin numbers (2, 4, 6, 8, 100, 420, 1,400) do not specify whether they are token units or USD values, and Level 1 deducts coin from $50 while Levels 2-7 add it on top.', 'blocked'),
  ('pdf-2026-12-13', 'coin_allocation_funding_source', 'Coin allocation funding source undefined', 'No verified treasury/mint-free funding pool is defined for coin rewards.', 'blocked'),
  ('pdf-2026-12-13', 'coin_locking_after_level_4', 'Coin-locking rule changes after Level 4', 'Levels 1-4 lock 50% of income; Levels 5-7 drop to 12.5%, 3.33%, and 1.00% without a confirmed cap rule.', 'blocked'),
  ('pdf-2026-12-13', 'simple_vs_compounded_growth', 'Simple vs compounded daily coin growth unresolved', '0.10% daily growth yields 36.5% simple vs ~44.03% compounded annually with no verified yield source.', 'blocked'),
  ('pdf-2026-12-13', 'donation_beneficiaries', 'Donation beneficiaries unspecified in PDF', 'Notes allocate $69,138 total to donations without naming legal recipients.', 'blocked'),
  ('pdf-2026-12-13', 'unclear_rule_5', 'Rule 5 crossed out and unclear', 'Handwritten Rule 5 is partially crossed out (only "automatic" is legible).', 'blocked'),
  ('pdf-2026-12-13', 'upgrade_funding_source', 'Upgrade funding source ambiguity', 'Assumes recycled collected fees ($7,925) rather than fresh member deposits ($25 initial); changes sustainability math if member-funded.', 'blocked'),
  ('pdf-2026-12-13', 'financial_sustainability_and_legal_compliance', 'Financial sustainability & legal compliance blocker', 'Recruitment-funded payouts require ~31,963 joiners per full top income and implicate India Prize Chits and Money Circulation Schemes (Banning) Act, 1978.', 'blocked')
ON CONFLICT (issue_key) DO NOTHING;

ALTER TABLE public.seven_level_rule_reviews ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Staff can read seven_level_rule_reviews" ON public.seven_level_rule_reviews;
CREATE POLICY "Staff can read seven_level_rule_reviews" ON public.seven_level_rule_reviews
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND (is_admin = true OR role IN ('admin', 'moderator')))
  );
REVOKE INSERT, UPDATE, DELETE ON public.seven_level_rule_reviews FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.seven_level_rule_reviews TO authenticated;
GRANT ALL ON public.seven_level_rule_reviews TO service_role;

CREATE TABLE IF NOT EXISTS public.team_hierarchy_nodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  root_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  member_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  parent_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 7),
  position_index smallint NOT NULL CHECK (position_index IN (1, 2)),
  relationship_type text NOT NULL DEFAULT 'direct' CHECK (relationship_type IN ('direct', 'indirect')),
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_team_no_self_root CHECK (root_user_id <> member_user_id),
  CONSTRAINT chk_team_no_self_parent CHECK (parent_user_id IS NULL OR parent_user_id <> member_user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_team_hierarchy_root_member ON public.team_hierarchy_nodes (root_user_id, member_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_team_hierarchy_parent_slot ON public.team_hierarchy_nodes (root_user_id, COALESCE(parent_user_id, root_user_id), position_index);
CREATE INDEX IF NOT EXISTS idx_team_hierarchy_root_level_created ON public.team_hierarchy_nodes (root_user_id, level, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_team_hierarchy_member ON public.team_hierarchy_nodes (member_user_id);

ALTER TABLE public.team_hierarchy_nodes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can view own team hierarchy" ON public.team_hierarchy_nodes;
CREATE POLICY "Users can view own team hierarchy" ON public.team_hierarchy_nodes FOR SELECT USING (auth.uid() = root_user_id);
REVOKE INSERT, UPDATE, DELETE ON public.team_hierarchy_nodes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.team_hierarchy_nodes TO authenticated;
GRANT ALL ON public.team_hierarchy_nodes TO service_role;

CREATE OR REPLACE FUNCTION public.place_team_hierarchy_node(
  p_root_user_id uuid,
  p_member_user_id uuid,
  p_parent_user_id uuid DEFAULT NULL,
  p_actor_id uuid DEFAULT NULL
)
RETURNS public.team_hierarchy_nodes
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_parent_id uuid;
  v_parent_node public.team_hierarchy_nodes%ROWTYPE;
  v_level smallint;
  v_max_at_level integer;
  v_count_at_level integer;
  v_total_count integer;
  v_slot smallint;
  v_rel_type text;
  v_cursor uuid;
  v_hops integer := 0;
  v_inserted public.team_hierarchy_nodes%ROWTYPE;
BEGIN
  IF p_root_user_id IS NULL OR p_member_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: root_user_id and member_user_id are required' USING ERRCODE = '22023';
  END IF;
  IF p_root_user_id = p_member_user_id THEN
    RAISE EXCEPTION 'SELF_REFERRAL_NOT_ALLOWED' USING ERRCODE = 'P0001';
  END IF;
  PERFORM 1 FROM public.profiles WHERE id = p_root_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ROOT_USER_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  PERFORM 1 FROM public.profiles WHERE id = p_member_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'MEMBER_USER_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF EXISTS (SELECT 1 FROM public.team_hierarchy_nodes WHERE root_user_id = p_root_user_id AND member_user_id = p_member_user_id) THEN
    RAISE EXCEPTION 'DUPLICATE_TEAM_MEMBER' USING ERRCODE = '23505';
  END IF;
  IF EXISTS (SELECT 1 FROM public.team_hierarchy_nodes WHERE root_user_id = p_member_user_id AND member_user_id = p_root_user_id) THEN
    RAISE EXCEPTION 'CIRCULAR_HIERARCHY_NOT_ALLOWED' USING ERRCODE = 'P0001';
  END IF;
  v_parent_id := COALESCE(p_parent_user_id, p_root_user_id);
  IF v_parent_id = p_member_user_id THEN RAISE EXCEPTION 'CIRCULAR_HIERARCHY_NOT_ALLOWED' USING ERRCODE = 'P0001'; END IF;
  IF v_parent_id = p_root_user_id THEN
    v_level := 1;
    v_rel_type := 'direct';
  ELSE
    SELECT * INTO v_parent_node FROM public.team_hierarchy_nodes WHERE root_user_id = p_root_user_id AND member_user_id = v_parent_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'PARENT_NOT_IN_TREE' USING ERRCODE = 'P0002'; END IF;
    IF v_parent_node.level >= 7 THEN RAISE EXCEPTION 'MAX_DEPTH_EXCEEDED' USING ERRCODE = 'P0001'; END IF;
    v_cursor := v_parent_node.parent_user_id;
    WHILE v_cursor IS NOT NULL AND v_cursor <> p_root_user_id LOOP
      v_hops := v_hops + 1;
      IF v_cursor = p_member_user_id OR v_hops > 10 THEN RAISE EXCEPTION 'CIRCULAR_HIERARCHY_NOT_ALLOWED' USING ERRCODE = 'P0001'; END IF;
      SELECT parent_user_id INTO v_cursor FROM public.team_hierarchy_nodes WHERE root_user_id = p_root_user_id AND member_user_id = v_cursor;
    END LOOP;
    v_level := v_parent_node.level + 1;
    v_rel_type := 'indirect';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.team_hierarchy_nodes WHERE root_user_id = p_root_user_id AND COALESCE(parent_user_id, root_user_id) = v_parent_id AND position_index = 1) THEN
    v_slot := 1;
  ELSIF NOT EXISTS (SELECT 1 FROM public.team_hierarchy_nodes WHERE root_user_id = p_root_user_id AND COALESCE(parent_user_id, root_user_id) = v_parent_id AND position_index = 2) THEN
    v_slot := 2;
  ELSE
    RAISE EXCEPTION 'PARENT_CAPACITY_FULL' USING ERRCODE = 'P0001';
  END IF;
  v_max_at_level := (2 ^ v_level)::integer;
  SELECT count(*)::integer INTO v_count_at_level FROM public.team_hierarchy_nodes WHERE root_user_id = p_root_user_id AND level = v_level;
  IF v_count_at_level >= v_max_at_level THEN RAISE EXCEPTION 'LEVEL_CAPACITY_FULL' USING ERRCODE = 'P0001'; END IF;
  SELECT count(*)::integer INTO v_total_count FROM public.team_hierarchy_nodes WHERE root_user_id = p_root_user_id;
  IF v_total_count >= 254 THEN RAISE EXCEPTION 'TREE_CAPACITY_FULL' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO public.team_hierarchy_nodes (root_user_id, member_user_id, parent_user_id, level, position_index, relationship_type, created_by)
  VALUES (p_root_user_id, p_member_user_id, v_parent_id, v_level, v_slot, v_rel_type, COALESCE(p_actor_id, p_root_user_id))
  RETURNING * INTO v_inserted;
  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (COALESCE(p_actor_id, p_root_user_id), 'team_hierarchy.place_member', jsonb_build_object('root_user_id', p_root_user_id, 'member_user_id', p_member_user_id, 'parent_user_id', v_parent_id, 'level', v_level, 'position_index', v_slot));
  RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.place_team_hierarchy_node(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_team_hierarchy_node(uuid, uuid, uuid, uuid) TO service_role;

-- ─── 0023 Financial Automation & Independently Funded Reward Pools ──────────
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

CREATE INDEX IF NOT EXISTS idx_reward_pool_tx_pool_created ON public.reward_pool_transactions (pool_id, created_at DESC);
ALTER TABLE public.reward_pool_transactions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Staff can read reward_pool_transactions" ON public.reward_pool_transactions;
CREATE POLICY "Staff can read reward_pool_transactions" ON public.reward_pool_transactions
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND (is_admin = true OR role IN ('admin', 'moderator')))
  );
REVOKE INSERT, UPDATE, DELETE ON public.reward_pool_transactions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.reward_pool_transactions TO authenticated;
GRANT ALL ON public.reward_pool_transactions TO service_role;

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
CREATE POLICY "Authenticated can read financial_controls" ON public.financial_controls FOR SELECT USING (true);
REVOKE INSERT, UPDATE, DELETE ON public.financial_controls FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.financial_controls TO anon, authenticated;
GRANT ALL ON public.financial_controls TO service_role;

ALTER TABLE public.rewards ADD COLUMN IF NOT EXISTS pool_id uuid REFERENCES public.reward_pools(id) ON DELETE SET NULL;
ALTER TABLE public.rewards ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_rewards_idempotency_key ON public.rewards (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_reward_claim_ref ON public.ledger_entries (ref_type, ref_id) WHERE ref_type = 'reward_claim' AND ref_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.admin_fund_reward_pool(
  p_admin_id uuid, p_pool_id uuid, p_amount numeric, p_reference_id text DEFAULT NULL, p_idempotency_key text DEFAULT NULL, p_notes text DEFAULT NULL
)
RETURNS public.reward_pools LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_pool public.reward_pools%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'INVALID_AMOUNT' USING ERRCODE = '22023'; END IF;
  IF p_idempotency_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.reward_pool_transactions WHERE idempotency_key = p_idempotency_key) THEN
    SELECT * INTO v_pool FROM public.reward_pools WHERE id = p_pool_id;
    RETURN v_pool;
  END IF;
  SELECT * INTO v_pool FROM public.reward_pools WHERE id = p_pool_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POOL_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  UPDATE public.reward_pools SET total_funded = total_funded + p_amount, updated_at = now() WHERE id = p_pool_id RETURNING * INTO v_pool;
  INSERT INTO public.reward_pool_transactions (pool_id, tx_type, amount, reference_id, idempotency_key, notes, actor_id)
  VALUES (p_pool_id, 'fund', p_amount, p_reference_id, p_idempotency_key, p_notes, p_admin_id);
  INSERT INTO public.admin_audit_log (admin_id, action, reason, metadata)
  VALUES (p_admin_id, 'reward_pool_fund', p_notes, jsonb_build_object('pool_id', p_pool_id, 'amount', p_amount::text, 'reference_id', p_reference_id));
  RETURN v_pool;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_allocate_pool_reward(
  p_admin_id uuid, p_pool_id uuid, p_user_id uuid, p_amount numeric, p_source text DEFAULT 'bonus', p_idempotency_key text DEFAULT NULL, p_notes text DEFAULT NULL
)
RETURNS public.rewards LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_paused boolean; v_pool public.reward_pools%ROWTYPE; v_reward public.rewards%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'INVALID_AMOUNT' USING ERRCODE = '22023'; END IF;
  SELECT rewards_paused INTO v_paused FROM public.financial_controls WHERE id = 1;
  IF COALESCE(v_paused, false) THEN RAISE EXCEPTION 'REWARDS_PAUSED' USING ERRCODE = 'P0001'; END IF;
  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_reward FROM public.rewards WHERE idempotency_key = p_idempotency_key;
    IF FOUND THEN RETURN v_reward; END IF;
  END IF;
  SELECT * INTO v_pool FROM public.reward_pools WHERE id = p_pool_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POOL_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF NOT v_pool.is_active THEN RAISE EXCEPTION 'POOL_INACTIVE' USING ERRCODE = 'P0001'; END IF;
  IF (v_pool.total_funded - v_pool.reserved_amount - v_pool.claimed_amount) < p_amount THEN
    RAISE EXCEPTION 'INSUFFICIENT_POOL_RESERVES' USING ERRCODE = 'P0001';
  END IF;
  UPDATE public.reward_pools SET reserved_amount = reserved_amount + p_amount, updated_at = now() WHERE id = p_pool_id;
  INSERT INTO public.rewards (user_id, amount, symbol, source, status, pool_id, idempotency_key)
  VALUES (p_user_id, p_amount, v_pool.symbol, p_source, 'claimable', p_pool_id, p_idempotency_key) RETURNING * INTO v_reward;
  INSERT INTO public.reward_pool_transactions (pool_id, tx_type, amount, reference_id, idempotency_key, notes, actor_id)
  VALUES (p_pool_id, 'allocate', p_amount, v_reward.id::text, p_idempotency_key, p_notes, p_admin_id);
  INSERT INTO public.notifications (user_id, title, message, type, link, link_type)
  VALUES (p_user_id, 'Reward allocated', format('You received a %s %s reward ready to claim.', p_amount::text, v_pool.symbol), 'reward', '/rewards', 'internal');
  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, reason, metadata)
  VALUES (p_admin_id, 'reward_allocate', p_user_id, p_notes, jsonb_build_object('pool_id', p_pool_id, 'reward_id', v_reward.id, 'amount', p_amount::text, 'source', p_source));
  RETURN v_reward;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_pool_reward(p_user_id uuid, p_reward_id uuid)
RETURNS public.rewards LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_paused boolean; v_reward public.rewards%ROWTYPE;
BEGIN
  SELECT rewards_paused INTO v_paused FROM public.financial_controls WHERE id = 1;
  IF COALESCE(v_paused, false) THEN RAISE EXCEPTION 'REWARDS_PAUSED' USING ERRCODE = 'P0001'; END IF;
  SELECT * INTO v_reward FROM public.rewards WHERE id = p_reward_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REWARD_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_reward.status <> 'claimable' THEN RAISE EXCEPTION 'REWARD_NOT_CLAIMABLE' USING ERRCODE = 'P0001'; END IF;
  IF v_reward.pool_id IS NOT NULL THEN
    PERFORM 1 FROM public.reward_pools WHERE id = v_reward.pool_id FOR UPDATE;
    UPDATE public.reward_pools SET reserved_amount = GREATEST(0, reserved_amount - v_reward.amount), claimed_amount = claimed_amount + v_reward.amount, updated_at = now() WHERE id = v_reward.pool_id;
    INSERT INTO public.reward_pool_transactions (pool_id, tx_type, amount, reference_id, actor_id, notes)
    VALUES (v_reward.pool_id, 'claim', v_reward.amount, v_reward.id::text, p_user_id, 'User claimed reward to available ledger');
  END IF;
  UPDATE public.rewards SET status = 'claimed', claimed_at = now() WHERE id = p_reward_id RETURNING * INTO v_reward;
  INSERT INTO public.ledger_entries (user_id, amount, symbol, type, ref_type, ref_id, note)
  VALUES (p_user_id, v_reward.amount, v_reward.symbol, 'reward', 'reward_claim', v_reward.id::text, 'Verified reward claim');
  RETURN v_reward;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_fund_reward_pool(uuid, uuid, numeric, text, text, text), public.admin_allocate_pool_reward(uuid, uuid, uuid, numeric, text, text, text), public.claim_pool_reward(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_fund_reward_pool(uuid, uuid, numeric, text, text, text), public.admin_allocate_pool_reward(uuid, uuid, uuid, numeric, text, text, text), public.claim_pool_reward(uuid, uuid) TO service_role;

COMMIT;

-- ─── 0024 Presale, Transfers, Allocations/Vesting, Payout Pipeline ──────────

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

-- 0025_seven_level_affiliate_plan.sql
-- Enables the 7-Level Affiliate Coin Plan as specified in the PDF:
-- - Exact 7-level fee, collected, upgrade, donation, income, coin, and coin_lock schedule
-- - $25 initial pocket join fee, recycled upgrades ($20 -> $35 -> $70 -> $300 -> $1,500 -> $6,000)
-- - Auto-move into Level 3 after completing Levels 1 & 2 (Rule 6)
-- - 10,000,000 (1 crore) total coin supply on BNB Chain
-- - 0.10% daily locked coin growth (~3% monthly)

BEGIN;

-- 1. Extend seven_level_definitions with exact PDF financial & coin fields
ALTER TABLE public.seven_level_definitions
  ADD COLUMN IF NOT EXISTS collected_usd numeric(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS upgrade_usd numeric(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS donation_usd numeric(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS income_usd numeric(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS coin_reward numeric(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS coin_lock numeric(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cash_income_usd numeric(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lock_percent numeric(6, 2) NOT NULL DEFAULT 0;

UPDATE public.seven_level_definitions AS d
SET
  proposed_fee_usd = v.fee_each,
  collected_usd = v.collected,
  upgrade_usd = v.upgrade,
  donation_usd = v.donation,
  income_usd = v.income,
  coin_reward = v.coin,
  coin_lock = v.coin_lock,
  cash_income_usd = v.cash_income,
  lock_percent = v.lock_pct,
  compensation_enabled = true,
  review_status = 'active',
  notes = v.note
FROM (VALUES
  (1, 25.00,   50.00,     20.00,   3.00,     25.00,     2.0000,    12.5000,   12.50,     50.00, '2 people x $25 = $50; $2 coin taken from $50; $20 upgrade = L2 fee'),
  (2, 20.00,   80.00,     35.00,   5.00,     40.00,     4.0000,    20.0000,   20.00,     50.00, '4 people x $20 = $80; $35 upgrade = L3 fee; Rule 6 auto-move to L3'),
  (3, 35.00,   280.00,    70.00,   10.00,    200.00,    6.0000,    100.0000,  100.00,    50.00, '8 people x $35 = $280; $70 upgrade = L4 fee'),
  (4, 70.00,   1120.00,   300.00,  20.00,    800.00,    8.0000,    400.0000,  400.00,    50.00, '16 people x $70 = $1,120; $300 upgrade = L5 fee'),
  (5, 300.00,  9600.00,   1500.00, 100.00,   8000.00,   100.0000,  1000.0000, 7000.00,   12.50, '32 people x $300 = $9,600; $1,500 upgrade = L6 fee'),
  (6, 1500.00, 96000.00,  6000.00, 1000.00,  90000.00,  420.0000,  3000.0000, 87000.00,  3.33,  '64 people x $1,500 = $96,000; $6,000 upgrade = L7 fee'),
  (7, 6000.00, 768000.00, 0.00,    68000.00, 700000.00, 1400.0000, 7000.0000, 693000.00, 1.00,  '128 people x $6,000 = $768,000; final level')
) AS v(level, fee_each, collected, upgrade, donation, income, coin, coin_lock, cash_income, lock_pct, note)
WHERE d.level = v.level;

-- 2. Coin Supply Pool (1 crore = 10,000,000 coins on BNB Chain)
CREATE TABLE IF NOT EXISTS public.seven_level_coin_supply (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  blockchain text NOT NULL DEFAULT 'BNB Chain',
  total_supply numeric(24, 6) NOT NULL DEFAULT 10000000.000000,
  allocated_coins numeric(24, 6) NOT NULL DEFAULT 0,
  locked_coins_principal numeric(24, 6) NOT NULL DEFAULT 0,
  locked_coins_growth numeric(24, 6) NOT NULL DEFAULT 0,
  daily_growth_rate numeric(10, 6) NOT NULL DEFAULT 0.001000,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.seven_level_coin_supply (id, blockchain, total_supply, daily_growth_rate)
VALUES (1, 'BNB Chain', 10000000.000000, 0.001000)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.seven_level_coin_supply ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone can read seven_level_coin_supply" ON public.seven_level_coin_supply;
CREATE POLICY "Anyone can read seven_level_coin_supply" ON public.seven_level_coin_supply
  FOR SELECT USING (true);
REVOKE INSERT, UPDATE, DELETE ON public.seven_level_coin_supply FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.seven_level_coin_supply TO anon, authenticated;
GRANT ALL ON public.seven_level_coin_supply TO service_role;

-- 3. Seven-Level Member State (tracks pocket fee, upgrade reserve, current level, Rule 6 auto-move, cash income, locked coins)
CREATE TABLE IF NOT EXISTS public.seven_level_members (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  sponsor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  tree_parent_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  wallet_address text,
  current_level smallint NOT NULL DEFAULT 1 CHECK (current_level BETWEEN 1 AND 7),
  auto_moved_to_level_3 boolean NOT NULL DEFAULT false,
  pocket_paid_usd numeric(18, 4) NOT NULL DEFAULT 25.0000,
  upgrade_reserve_usd numeric(18, 4) NOT NULL DEFAULT 0,
  total_upgrade_spent_usd numeric(18, 4) NOT NULL DEFAULT 0,
  total_income_usd numeric(18, 4) NOT NULL DEFAULT 0,
  total_cash_income_usd numeric(18, 4) NOT NULL DEFAULT 0,
  total_donation_usd numeric(18, 4) NOT NULL DEFAULT 0,
  total_coin_reward numeric(18, 6) NOT NULL DEFAULT 0,
  total_locked_coin_principal numeric(18, 6) NOT NULL DEFAULT 0,
  total_locked_coin_current numeric(18, 6) NOT NULL DEFAULT 0,
  growth_mode text NOT NULL DEFAULT 'compounded' CHECK (growth_mode IN ('simple', 'compounded')),
  last_growth_at timestamptz NOT NULL DEFAULT now(),
  joined_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_seven_level_members_sponsor ON public.seven_level_members (sponsor_id);
CREATE INDEX IF NOT EXISTS idx_seven_level_members_level ON public.seven_level_members (current_level);

ALTER TABLE public.seven_level_members ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can view own seven_level_members" ON public.seven_level_members;
CREATE POLICY "Users can view own seven_level_members" ON public.seven_level_members
  FOR SELECT USING (auth.uid() = user_id);
REVOKE INSERT, UPDATE, DELETE ON public.seven_level_members FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.seven_level_members TO authenticated;
GRANT ALL ON public.seven_level_members TO service_role;

-- 4. Seven-Level Distribution Events (every fee split: Upgrade, Donation, Cash Income, Coin Lock, Coin Reward)
CREATE TABLE IF NOT EXISTS public.seven_level_distributions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  beneficiary_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  payer_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 7),
  fee_paid_usd numeric(18, 4) NOT NULL,
  upgrade_usd numeric(18, 4) NOT NULL,
  donation_usd numeric(18, 4) NOT NULL,
  income_usd numeric(18, 4) NOT NULL,
  cash_income_usd numeric(18, 4) NOT NULL,
  coin_reward numeric(18, 6) NOT NULL,
  coin_lock numeric(18, 6) NOT NULL,
  is_auto_upgrade boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_seven_level_dist_beneficiary_payer_level
  ON public.seven_level_distributions (beneficiary_user_id, payer_user_id, level);

CREATE INDEX IF NOT EXISTS idx_seven_level_dist_beneficiary
  ON public.seven_level_distributions (beneficiary_user_id, level, created_at DESC);

ALTER TABLE public.seven_level_distributions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can view own seven_level_distributions" ON public.seven_level_distributions;
CREATE POLICY "Users can view own seven_level_distributions" ON public.seven_level_distributions
  FOR SELECT USING (auth.uid() = beneficiary_user_id OR auth.uid() = payer_user_id);
REVOKE INSERT, UPDATE, DELETE ON public.seven_level_distributions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.seven_level_distributions TO authenticated;
GRANT ALL ON public.seven_level_distributions TO service_role;

COMMIT;
