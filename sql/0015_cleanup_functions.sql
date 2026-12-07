-- ============================================================
-- Migration 0015: Expired Token & Nonce Cleanup Functions
-- Idempotent. Apply manually in Supabase SQL Editor.
-- ============================================================

-- Delete expired email_otps rows and return the number of deleted rows.
CREATE OR REPLACE FUNCTION public.cleanup_expired_email_otps()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  deleted_count integer;
BEGIN
  DELETE FROM public.email_otps
  WHERE expires_at < now();
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

-- Delete expired auth_nonces rows and return the number of deleted rows.
CREATE OR REPLACE FUNCTION public.cleanup_expired_auth_nonces()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  deleted_count integer;
BEGIN
  DELETE FROM public.auth_nonces
  WHERE expires_at < now();
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

-- Convenience wrapper that cleans up both expired email_otps and auth_nonces.
CREATE OR REPLACE FUNCTION public.cleanup_expired_tokens()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  otps_deleted integer;
  nonces_deleted integer;
BEGIN
  otps_deleted := public.cleanup_expired_email_otps();
  nonces_deleted := public.cleanup_expired_auth_nonces();
  RETURN jsonb_build_object(
    'email_otps_deleted', otps_deleted,
    'auth_nonces_deleted', nonces_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION
  public.cleanup_expired_email_otps(),
  public.cleanup_expired_auth_nonces(),
  public.cleanup_expired_tokens()
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.cleanup_expired_email_otps(),
  public.cleanup_expired_auth_nonces(),
  public.cleanup_expired_tokens()
TO service_role;

-- ============================================================
-- Scheduling in Supabase with pg_cron (run in SQL Editor):
-- 1. Enable the pg_cron extension (Dashboard -> Database -> Extensions -> pg_cron,
--    or: CREATE EXTENSION IF NOT EXISTS pg_cron;)
-- 2. Schedule hourly cleanup:
--    SELECT cron.schedule(
--      'cleanup-expired-tokens-hourly',
--      '0 * * * *',
--      $$SELECT public.cleanup_expired_tokens();$$
--    );
-- ============================================================
