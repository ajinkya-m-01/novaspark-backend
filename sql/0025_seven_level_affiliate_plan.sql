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
