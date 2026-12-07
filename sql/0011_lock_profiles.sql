-- 0011_lock_profiles.sql
-- All writes to profiles / wallets / notifications must go through the backend (service_role).
-- Idempotent. Apply manually.

-- profiles: no direct INSERT/UPDATE from client roles (prevents self-granting is_admin etc.)
REVOKE INSERT, UPDATE ON public.profiles FROM anon, authenticated;
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can insert own profile" ON public.profiles;

-- notifications / wallets: remove user INSERT policies
DROP POLICY IF EXISTS "Users can insert own notifications" ON public.notifications;
DROP POLICY IF EXISTS "Users can insert own wallets" ON public.wallets;
REVOKE INSERT ON public.notifications FROM anon, authenticated;
REVOKE INSERT ON public.wallets FROM anon, authenticated;
