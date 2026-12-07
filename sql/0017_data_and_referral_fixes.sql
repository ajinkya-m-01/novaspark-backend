-- ============================================================
-- Migration 0017: Data, Referral, Unique ID & Wallet Fixes
-- Do NOT run automatically; apply manually in Supabase SQL editor.
-- ============================================================

BEGIN;

-- ─── 1. Backfill profiles.sponsor_id from profiles.referred_by ───────────────
UPDATE public.profiles p
SET sponsor_id = s.id
FROM public.profiles s
WHERE p.sponsor_id IS NULL
  AND p.referred_by IS NOT NULL
  AND btrim(p.referred_by) <> ''
  AND upper(p.referred_by) = upper(s.referral_code)
  AND p.id <> s.id;

-- ─── 2. Backfill profiles.unique_user_id for existing users ──────────────────
DO $$
DECLARE
  rec record;
  candidate text;
BEGIN
  FOR rec IN SELECT id FROM public.profiles WHERE unique_user_id IS NULL LOOP
    LOOP
      candidate := 'UID' || floor(random() * 900000 + 100000)::int::text;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM public.profiles WHERE unique_user_id = candidate
      );
    END LOOP;
    UPDATE public.profiles SET unique_user_id = candidate WHERE id = rec.id;
  END LOOP;
END $$;

-- ─── 3. Fix wallets.chain_id default (97) & one primary wallet per user ──────
ALTER TABLE public.wallets
  ALTER COLUMN chain_id SET DEFAULT 97;

WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY user_id
           ORDER BY verified_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
         ) AS rn
  FROM public.wallets
  WHERE is_primary = true
)
UPDATE public.wallets w
SET is_primary = false
FROM ranked r
WHERE w.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_one_primary_per_user
  ON public.wallets(user_id)
  WHERE is_primary = true;

COMMIT;
