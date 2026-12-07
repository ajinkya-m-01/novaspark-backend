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

-- Audit logs
DROP POLICY IF EXISTS "Enable select for audit_logs" ON public.audit_logs;
DROP POLICY IF EXISTS "Enable insert for audit_logs" ON public.audit_logs;
CREATE POLICY "Enable insert for audit_logs" ON public.audit_logs FOR INSERT WITH CHECK (true);

-- Admin audit log
DROP POLICY IF EXISTS "Admins read audit log" ON public.admin_audit_log;
DROP POLICY IF EXISTS "Admins can read audit log" ON public.admin_audit_log;
CREATE POLICY "Admins can read audit log" ON public.admin_audit_log
  FOR SELECT USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND is_admin = true));
DROP POLICY IF EXISTS "Service role insert audit log" ON public.admin_audit_log;
CREATE POLICY "Service role insert audit log" ON public.admin_audit_log
  FOR INSERT WITH CHECK (true);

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

COMMIT;
