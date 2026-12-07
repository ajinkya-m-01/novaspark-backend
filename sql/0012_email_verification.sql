-- 0012_email_verification.sql
-- Email verification (OTP at signup). Idempotent. Apply manually in the Supabase SQL editor.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;

-- Backfill: every account that already exists was auto-confirmed by the old flow,
-- so mirror the state Supabase Auth already holds and do not lock current users out.
UPDATE public.profiles p
   SET email_verified = true,
       email_verified_at = COALESCE(u.email_confirmed_at, now())
  FROM auth.users u
 WHERE u.id = p.id
   AND u.email_confirmed_at IS NOT NULL
   AND p.email_verified = false;

-- Used by OTP lookups by email (profiles.email is stored lower-cased by the backend).
CREATE INDEX IF NOT EXISTS idx_profiles_email_lower ON public.profiles (lower(email));

-- Resend throttling / lookups on the OTP table.
CREATE INDEX IF NOT EXISTS idx_email_otps_dest_type_created
  ON public.email_otps (destination, type, created_at DESC);
