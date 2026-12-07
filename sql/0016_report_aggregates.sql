-- ============================================================
-- Migration 0016: SQL Aggregate RPCs for Dashboards & Reports
-- Removes 1000-row limits by computing counts and sums in SQL.
-- Idempotent. Apply manually in Supabase SQL Editor.
-- ============================================================

-- 1. User dashboard summary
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
      WHERE up.referral_code IS NOT NULL AND p.referred_by = up.referral_code
    ), 0),
    'referrals_verified', COALESCE((
      SELECT count(*) FROM public.profiles p, user_prof up
      WHERE up.referral_code IS NOT NULL AND p.referred_by = up.referral_code AND p.status = 'active'
    ), 0),
    'unread_notifications', COALESCE((
      SELECT count(*) FROM public.notifications
      WHERE user_id = p_user_id AND read = false
    ), 0)
  );
$$;

-- 2. User rewards summary
CREATE OR REPLACE FUNCTION public.get_user_rewards_summary(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'total_earned', COALESCE(sum(amount), 0)::text,
    'claimable', COALESCE(sum(amount) FILTER (WHERE status = 'claimable'), 0)::text,
    'claimed', COALESCE(sum(amount) FILTER (WHERE status = 'claimed'), 0)::text
  )
  FROM public.rewards
  WHERE user_id = p_user_id;
$$;

-- 3. User staking + global pool summary
CREATE OR REPLACE FUNCTION public.get_staking_summary(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'total_pool_staked', COALESCE((
      SELECT sum(amount)::text FROM public.staking_positions
      WHERE status IN ('active', 'unlocked')
    ), '0'),
    'user_total_staked', COALESCE((
      SELECT sum(amount)::text FROM public.staking_positions
      WHERE user_id = p_user_id AND status IN ('active', 'unlocked')
    ), '0'),
    'user_active_positions', COALESCE((
      SELECT count(*) FROM public.staking_positions
      WHERE user_id = p_user_id AND status IN ('active', 'unlocked')
    ), 0),
    'user_total_earned', COALESCE((
      SELECT sum(earned)::text FROM public.staking_positions
      WHERE user_id = p_user_id
    ), '0'),
    'user_pending_rewards', COALESCE((
      SELECT sum(amount)::text FROM public.rewards
      WHERE user_id = p_user_id AND status = 'claimable'
    ), '0')
  );
$$;

-- 4. Admin dashboard stats
CREATE OR REPLACE FUNCTION public.get_admin_dashboard_stats()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'total_users', (SELECT count(*) FROM public.profiles WHERE role <> 'admin'),
    'new_users_today', (
      SELECT count(*) FROM public.profiles
      WHERE role <> 'admin' AND created_at >= date_trunc('day', now())
    ),
    'kyc_pending', (SELECT count(*) FROM public.profiles WHERE kyc_status = 'pending'),
    'sold', COALESCE((SELECT sum(sold)::text FROM public.presale_rounds), '0'),
    'total_staked', COALESCE((
      SELECT sum(amount)::text FROM public.staking_positions WHERE status = 'active'
    ), '0'),
    'open_tickets', (SELECT count(*) FROM public.support_tickets WHERE status = 'open'),
    'pending_withdrawals', (SELECT count(*) FROM public.withdrawal_requests WHERE status = 'pending'),
    'revenue_usd', COALESCE((
      SELECT sum(usd_value)::text FROM public.transactions WHERE status = 'confirmed'
    ), '0'),
    'signups_last_7_days', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day)
      FROM (
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt
        FROM public.profiles
        WHERE role <> 'admin' AND created_at >= now() - interval '7 days'
        GROUP BY 1
      ) s
    ), '[]'::jsonb)
  );
$$;

-- 5. Admin report: users
CREATE OR REPLACE FUNCTION public.admin_report_users(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH filtered AS (
    SELECT status, kyc_status, country_iso2, created_at
    FROM public.profiles
    WHERE role <> 'admin'
      AND (p_from IS NULL OR created_at >= p_from)
      AND (p_to IS NULL OR created_at <= p_to)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'byStatus', COALESCE((
      SELECT jsonb_object_agg(status, cnt)
      FROM (SELECT status, count(*) AS cnt FROM filtered GROUP BY status) s
    ), '{}'::jsonb),
    'byKycStatus', COALESCE((
      SELECT jsonb_object_agg(kyc_status, cnt)
      FROM (SELECT kyc_status, count(*) AS cnt FROM filtered GROUP BY kyc_status) k
    ), '{}'::jsonb),
    'byCountry', COALESCE((
      SELECT jsonb_object_agg(country_iso2, cnt)
      FROM (SELECT country_iso2, count(*) AS cnt FROM filtered WHERE country_iso2 IS NOT NULL GROUP BY country_iso2) c
    ), '{}'::jsonb),
    'signupsByDay', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day)
      FROM (
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt
        FROM filtered GROUP BY 1
      ) d
    ), '[]'::jsonb)
  );
$$;

-- 6. Admin report: transactions
CREATE OR REPLACE FUNCTION public.admin_report_transactions(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH filtered AS (
    SELECT type, status, usd_value, created_at
    FROM public.transactions
    WHERE (p_from IS NULL OR created_at >= p_from)
      AND (p_to IS NULL OR created_at <= p_to)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'totalVolumeUsd', COALESCE((
      SELECT sum(usd_value)::text FROM filtered WHERE status = 'confirmed'
    ), '0'),
    'byType', COALESCE((
      SELECT jsonb_object_agg(type, cnt)
      FROM (SELECT type, count(*) AS cnt FROM filtered GROUP BY type) t
    ), '{}'::jsonb),
    'byStatus', COALESCE((
      SELECT jsonb_object_agg(status, cnt)
      FROM (SELECT status, count(*) AS cnt FROM filtered GROUP BY status) s
    ), '{}'::jsonb),
    'volumeByDay', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day)
      FROM (
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt
        FROM filtered GROUP BY 1
      ) d
    ), '[]'::jsonb)
  );
$$;

-- 7. Admin report: staking
CREATE OR REPLACE FUNCTION public.admin_report_staking(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH filtered AS (
    SELECT lock_days, status, amount, earned, created_at
    FROM public.staking_positions
    WHERE (p_from IS NULL OR created_at >= p_from)
      AND (p_to IS NULL OR created_at <= p_to)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'totalStaked', COALESCE((SELECT sum(amount)::text FROM filtered), '0'),
    'totalEarned', COALESCE((SELECT sum(earned)::text FROM filtered), '0'),
    'byLockDays', COALESCE((
      SELECT jsonb_object_agg(lock_days::text, cnt)
      FROM (SELECT lock_days, count(*) AS cnt FROM filtered GROUP BY lock_days) l
    ), '{}'::jsonb),
    'byStatus', COALESCE((
      SELECT jsonb_object_agg(status, cnt)
      FROM (SELECT status, count(*) AS cnt FROM filtered GROUP BY status) s
    ), '{}'::jsonb),
    'positionsByDay', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day)
      FROM (
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt
        FROM filtered GROUP BY 1
      ) d
    ), '[]'::jsonb)
  );
$$;

-- 8. Admin report: referrals
CREATE OR REPLACE FUNCTION public.admin_report_referrals(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH filtered AS (
    SELECT sponsor_id, created_at
    FROM public.profiles
    WHERE role <> 'admin'
      AND sponsor_id IS NOT NULL
      AND (p_from IS NULL OR created_at >= p_from)
      AND (p_to IS NULL OR created_at <= p_to)
  ),
  top_sponsors AS (
    SELECT f.sponsor_id AS id,
           COALESCE(s.display_name, s.email) AS name,
           count(*) AS count
    FROM filtered f
    JOIN public.profiles s ON s.id = f.sponsor_id
    GROUP BY f.sponsor_id, s.display_name, s.email
    ORDER BY count(*) DESC
    LIMIT 20
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'topReferrers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name, 'count', count) ORDER BY count DESC)
      FROM top_sponsors
    ), '[]'::jsonb),
    'referralsByDay', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('date', day, 'count', cnt) ORDER BY day)
      FROM (
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS cnt
        FROM filtered GROUP BY 1
      ) d
    ), '[]'::jsonb)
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
