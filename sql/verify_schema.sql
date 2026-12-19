-- ============================================================
-- verify_schema.sql: Read-only verification queries
-- Run in Supabase SQL Editor to inspect live schema state.
-- ============================================================

-- 1. Expected tables check
WITH expected_tables(table_name) AS (
  VALUES
    ('subscribers'), ('contact_messages'), ('roadmap'), ('team'),
    ('profiles'), ('wallets'), ('auth_nonces'), ('email_otps'),
    ('notifications'), ('audit_logs'), ('admin_audit_log'),
    ('transactions'), ('staking_positions'), ('rewards'),
    ('portfolio_snapshots'), ('announcements'), ('kyc_submissions'),
    ('presale_rounds'), ('staking_config'), ('withdrawal_requests'),
    ('support_tickets'), ('support_messages'), ('membership_tiers'),
    ('ledger_entries'),
    ('membership_history'), ('payment_verifications'),
    ('membership_upgrade_requests'), ('donations'),
    ('token_supply_snapshots'),
    ('used_tx_hashes'), ('idempotency_records'), ('financial_events'), ('presale_settings'),
    ('token_purchases'), ('token_allocations'), ('vesting_schedules'), ('vesting_release_events'),
    ('token_transfers'), ('background_jobs'), ('blockchain_events'), ('reserve_snapshots'),
    ('financial_reconciliation_runs')
)
SELECT
  e.table_name,
  (t.table_name IS NOT NULL) AS exists_in_db
FROM expected_tables e
LEFT JOIN information_schema.tables t
  ON t.table_schema = 'public' AND t.table_name = e.table_name
ORDER BY exists_in_db ASC, e.table_name;

-- 2. Expected columns check (key columns added across 0003-0012)
WITH expected_columns(table_name, column_name) AS (
  VALUES
    ('profiles', 'mobile_number'), ('profiles', 'country_code'),
    ('profiles', 'country_iso2'), ('profiles', 'country'),
    ('profiles', 'timezone'), ('profiles', 'unique_user_id'),
    ('profiles', 'sponsor_id'), ('profiles', 'is_restricted_country'),
    ('profiles', 'is_admin'), ('profiles', 'role'),
    ('profiles', 'kyc_status'), ('profiles', 'two_factor_enabled'),
    ('profiles', 'notification_preferences'),
    ('profiles', 'email_verified'), ('profiles', 'email_verified_at'),
    ('notifications', 'link'), ('notifications', 'link_type'),
    ('presale_rounds', 'updated_at'),
    ('roadmap', 'date'), ('roadmap', 'category'),
    ('team', 'bio'), ('team', 'social_links'),
    ('support_messages', 'attachments'),
    ('support_tickets', 'tx_hash'),
    ('kyc_submissions', 'address'), ('kyc_submissions', 'country'),
    ('withdrawal_requests', 'note'), ('withdrawal_requests', 'processed_at'),
    ('withdrawal_requests', 'fee_amount'), ('withdrawal_requests', 'second_approver'),
    ('presale_rounds', 'reserved'), ('financial_controls', 'payouts_enabled')
)
SELECT
  e.table_name,
  e.column_name,
  (c.column_name IS NOT NULL) AS exists_in_db
FROM expected_columns e
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
  AND c.table_name = e.table_name
  AND c.column_name = e.column_name
ORDER BY exists_in_db ASC, e.table_name, e.column_name;

-- 3. Expected indexes check (0003_indexes, 0010, 0012_email_verification, 0014_indexes, 0013, 0017)
WITH expected_indexes(index_name) AS (
  VALUES
    ('idx_profiles_referred_by'), ('idx_profiles_referral_code'),
    ('idx_profiles_role'), ('idx_profiles_kyc_status'),
    ('idx_profiles_sponsor_id'), ('idx_profiles_sponsor_id_fk'),
    ('idx_profiles_unique_user_id'),
    ('idx_profiles_email_trgm'), ('idx_profiles_display_name_trgm'),
    ('idx_wallets_address'), ('idx_wallets_user_id'), ('idx_wallets_address_chain_unique'),
    ('idx_auth_nonces_address'), ('idx_auth_nonces_expires_at'),
    ('idx_email_otps_lookup'), ('idx_email_otps_expires_at'), ('idx_email_otps_destination_type'),
    ('idx_notifications_user_id'), ('idx_notifications_user_read_created'),
    ('idx_audit_logs_user_id'), ('idx_audit_logs_created_at'),
    ('idx_admin_audit_log_created_at'), ('idx_admin_audit_log_admin_id'),
    ('idx_admin_audit_log_target_user_id'), ('idx_admin_audit_log_action'),
    ('idx_support_tickets_user_status'), ('idx_support_tickets_updated_at'),
    ('idx_support_messages_ticket_created'),
    ('idx_rewards_user_status'),
    ('idx_staking_positions_user_status'),
    ('idx_withdrawal_requests_wallet_address'), ('idx_withdrawal_requests_user_status'),
    ('idx_withdrawal_requests_one_pending_per_user'),
    ('idx_kyc_submissions_full_name'), ('idx_kyc_submissions_one_active_per_user'),
    ('idx_contact_messages_created_at'),
    ('idx_profiles_email_lower'), ('idx_email_otps_dest_type_created'),
    ('idx_ledger_entries_idempotency'), ('idx_ledger_entries_user_created'),
    ('idx_withdrawal_requests_unique_tx_hash'),
    ('idx_wallets_one_primary_per_user'),
    ('idx_transactions_unique_tx_hash_lower'),
    ('idx_staking_positions_unique_stake_tx_hash'),
    ('idx_staking_positions_unique_unstake_tx_hash'),
    ('idx_rewards_unique_claim_tx_hash'),
    ('idx_kyc_submissions_reviewed_by'),
    ('idx_withdrawal_requests_reviewed_by'),
    ('idx_membership_history_user_effective'),
    ('idx_payment_verifications_unique_tx_hash'),
    ('idx_payment_verifications_user_status'),
    ('idx_membership_upgrade_one_pending_per_user'),
    ('idx_membership_upgrade_user_created'),
    ('idx_donations_unique_tx_hash'),
    ('idx_donations_user_created'),
    ('idx_donations_status'),
    ('idx_token_supply_snapshots_symbol_recorded')
)
SELECT
  e.index_name,
  (i.indexname IS NOT NULL) AS exists_in_db
FROM expected_indexes e
LEFT JOIN pg_indexes i
  ON i.schemaname = 'public' AND i.indexname = e.index_name
ORDER BY exists_in_db ASC, e.index_name;

-- 4. Expected functions check
WITH expected_functions(function_name) AS (
  VALUES
    ('handle_new_user'),
    ('user_panel_kyc_submit'), ('user_panel_kyc_reset'),
    ('user_panel_ticket_create'), ('user_panel_ticket_reply'),
    ('user_panel_withdrawal_create'), ('user_panel_withdrawal_cancel'),
    ('admin_withdrawal_review'), ('admin_withdrawal_mark_paid'), ('user_balance'),
    ('cleanup_expired_email_otps'), ('cleanup_expired_auth_nonces'), ('cleanup_expired_tokens'),
    ('get_user_dashboard_stats'), ('get_user_rewards_summary'), ('get_staking_summary'),
    ('get_admin_dashboard_stats'),
    ('admin_report_users'), ('admin_report_transactions'),
    ('admin_report_staking'), ('admin_report_referrals'),
    ('otp_claim_attempt'), ('otp_consume'),
    ('sync_profile_sponsor'), ('ensure_wallet_user_profile'),
    ('admin_kyc_review'), ('admin_update_staking_config'),
    ('admin_upsert_presale_round'), ('ledger_credit_deposit'),
    ('ledger_admin_adjustment'), ('ledger_reconcile_user'),
    ('ledger_reconcile_summary'), ('get_user_financial_summary'),
    ('admin_reconcile_token_supply')
)
SELECT
  e.function_name,
  (p.proname IS NOT NULL) AS exists_in_db
FROM expected_functions e
LEFT JOIN pg_proc p
  ON p.pronamespace = 'public'::regnamespace AND p.proname = e.function_name
ORDER BY exists_in_db ASC, e.function_name;

-- 5. Current RLS policies on key tables
SELECT schemaname, tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 6. SECURITY CHECK: Any RLS policy or grant that still lets users update profiles,
--    insert notifications, or insert wallets (expected: 0 rows!)
SELECT
  'POLICY' AS source,
  tablename,
  policyname AS detail,
  cmd,
  roles::text
FROM pg_policies
WHERE schemaname = 'public'
  AND (
    (tablename = 'profiles' AND cmd IN ('UPDATE', 'INSERT', 'ALL'))
    OR (tablename = 'notifications' AND cmd IN ('INSERT', 'ALL'))
    OR (tablename = 'wallets' AND cmd IN ('INSERT', 'ALL'))
    OR (tablename IN ('audit_logs', 'admin_audit_log', 'email_otps') AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL'))
  )
UNION ALL
SELECT
  'GRANT' AS source,
  table_name AS tablename,
  grantee || ' -> ' || privilege_type AS detail,
  privilege_type AS cmd,
  grantee AS roles
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND grantee IN ('anon', 'authenticated', 'PUBLIC')
  AND (
    (table_name = 'profiles' AND privilege_type IN ('INSERT', 'UPDATE'))
    OR (table_name = 'notifications' AND privilege_type = 'INSERT')
    OR (table_name = 'wallets' AND privilege_type = 'INSERT')
    OR (table_name IN ('audit_logs', 'admin_audit_log', 'email_otps', 'membership_history', 'payment_verifications', 'membership_upgrade_requests', 'donations', 'token_supply_snapshots', 'donation_beneficiaries', 'seven_level_definitions', 'seven_level_rule_reviews', 'team_hierarchy_nodes', 'seven_level_coin_supply', 'seven_level_members', 'seven_level_distributions', 'reward_pools', 'reward_pool_transactions', 'financial_controls', 'used_tx_hashes', 'idempotency_records', 'financial_events', 'presale_settings', 'token_purchases', 'token_allocations', 'vesting_schedules', 'vesting_release_events', 'token_transfers', 'background_jobs', 'blockchain_events', 'reserve_snapshots', 'financial_reconciliation_runs') AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE'))
  )
ORDER BY tablename, source;

-- 7. Data sanity (read-only). Expected: every count below is 0.
SELECT
  (SELECT count(*) FROM public.profiles WHERE unique_user_id IS NULL)            AS profiles_missing_unique_user_id,
  (SELECT count(*) FROM public.profiles
     WHERE sponsor_id IS NULL AND referred_by IS NOT NULL AND btrim(referred_by) <> '') AS profiles_referred_but_no_sponsor_id,
  (SELECT count(*) FROM (SELECT user_id FROM public.wallets WHERE is_primary GROUP BY user_id HAVING count(*) > 1) x) AS users_with_multiple_primary_wallets;

-- 8. Is the user_balance RPC / ledger locked to service_role writes? (expected: 0 rows)
SELECT grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public' AND table_name = 'ledger_entries'
  AND grantee IN ('anon', 'authenticated', 'PUBLIC')
  AND privilege_type <> 'SELECT';
