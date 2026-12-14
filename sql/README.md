# Database Migrations (`backend/sql/`)

## Overview

For a **fresh database**, run [`BASELINE.sql`](./BASELINE.sql) once — it is fully idempotent (`IF NOT EXISTS` / `OR REPLACE` / `DROP IF EXISTS`) and supersedes all incremental files below.

For an **existing database**, apply only the incremental migrations that have not yet been applied, in the exact order listed below. The numbers are unique and ordered by dependency (e.g. `0013` needs `0005`'s `withdrawal_requests`). The former duplicate `0003_*` pair is the only remaining shared prefix (apply `0003_auth_registration.sql` first, then `0003_indexes.sql`).

> **Renumbered:** the late migrations were renumbered. If you already applied any of them by their old name, nothing needs re-running; they are idempotent. Old → new: `0012_balance_ledger`→`0013`, `0012_indexes`→`0014`, `0013_cleanup_functions`→`0015`, `0014_report_aggregates`→`0016`, `0015_data_and_referral_fixes`→`0017`.

---

## Migration Inventory & Apply Order

| Order | File | Purpose | Superseded / Notes | Check If Applied Query |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `schema.sql` | Initial public tables (`subscribers`, `contact_messages`, `roadmap`, `team`) and platform tables (`profiles`, `wallets`, `auth_nonces`, `notifications`, `audit_logs`) + RLS. | Overlaps with `0002_platform_tables.sql` on `profiles`, `wallets`, `auth_nonces`, `notifications`, `audit_logs`. `roadmap.quarter` NOT NULL was later relaxed by `0006`. Superseded by `BASELINE.sql` for fresh DBs. | `SELECT to_regclass('public.subscribers') IS NOT NULL AS applied;` |
| 2 | `0002_platform_tables.sql` | Additive creation of `profiles`, `wallets`, `auth_nonces`, `notifications`, `audit_logs`, RLS policies, and `handle_new_user()` trigger on `auth.users`. | Overlaps with `schema.sql` for the 5 platform tables; adds `handle_new_user()`. Superseded by `BASELINE.sql` for fresh DBs. | `SELECT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'handle_new_user') AS applied;` |
| 3 | `0003_auth_registration.sql` | Adds registration columns to `profiles`, `check_account_status`, `email_otps` table, and `admin_audit_log` table. | Shares `0003_` prefix with `0003_indexes.sql` (apply both). Superseded by `BASELINE.sql` for fresh DBs. | `SELECT to_regclass('public.email_otps') IS NOT NULL AND to_regclass('public.admin_audit_log') IS NOT NULL AS applied;` |
| 4 | `0003_indexes.sql` | Adds 6 baseline indexes on `profiles`, `wallets`, `notifications`, `audit_logs`. | Shares `0003_` prefix with `0003_auth_registration.sql`. Superseded by `BASELINE.sql` for fresh DBs. | `SELECT to_regclass('public.idx_profiles_referral_code') IS NOT NULL AND to_regclass('public.idx_audit_logs_user_id') IS NOT NULL AS applied;` |
| 5 | `0004_dashboard_tables.sql` | Creates `transactions`, `staking_positions`, `rewards`, `portfolio_snapshots`, `announcements`, plus `notifications.link` / `link_type`. | Superseded by `BASELINE.sql` for fresh DBs. | `SELECT to_regclass('public.transactions') IS NOT NULL AND to_regclass('public.staking_positions') IS NOT NULL AS applied;` |
| 6 | `0005_admin_panel.sql` | Adds `profiles.is_admin/role/kyc_status`, creates `kyc_submissions`, `presale_rounds`, `staking_config`, `withdrawal_requests`, `support_tickets`, `support_messages`, admin RLS, and `roadmap`/`team` extra columns. | `presale_rounds.updated_at` and `roadmap.date`/`category` were missed on live DB and fixed in `0006`. User insert policies were later removed in `0007`. Superseded by `BASELINE.sql` for fresh DBs. | `SELECT to_regclass('public.kyc_submissions') IS NOT NULL AND to_regclass('public.presale_rounds') IS NOT NULL AS applied;` |
| 7 | `0006_admin_panel_fixes.sql` | Adds missing `presale_rounds.updated_at`, `roadmap.date`, `roadmap.category`, and drops `NOT NULL` on `roadmap.quarter`. | Fixes `0005_admin_panel.sql` gaps. Superseded by `BASELINE.sql` for fresh DBs. | `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='presale_rounds' AND column_name='updated_at') AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='roadmap' AND column_name='category' ) AS applied;` |
| 8 | `0007_user_panel_real.sql` | Adds `notification_preferences`, `attachments`, `tx_hash`, `membership_tiers`, `driving_license` / `cancelled` checks, 5 `user_panel_*` RPCs, and drops client insert policies. | Note: `0008` and `0009` were never created. Superseded by `BASELINE.sql` for fresh DBs. | `SELECT to_regclass('public.membership_tiers') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='user_panel_kyc_submit') AS applied;` |
| 9 | `0010_qa_fixes.sql` | Adds partial unique indexes (`kyc_submissions`, `withdrawal_requests`, `wallets`), status/UID constraints, `admin_audit_log` RLS, removes permissive `auth_nonces`/`audit_logs` policies, ensures missing `profiles`/`notifications`/`support_tickets` columns. | Never confirmed applied on live DB; safe to run. Superseded by `BASELINE.sql` for fresh DBs. | `SELECT to_regclass('public.idx_kyc_submissions_one_active_per_user') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='auth_nonces' AND policyname='Enable all for auth_nonces') AS applied;` || 10 | `0011_lock_profiles.sql` | Revokes `INSERT, UPDATE` on `profiles` and `INSERT` on `notifications`/`wallets` from `anon`/`authenticated`; drops user write policies on those tables. | Superseded by `BASELINE.sql` for fresh DBs. | `SELECT NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='profiles' AND cmd IN ('UPDATE','INSERT','ALL')) AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename IN ('notifications','wallets') AND cmd IN ('INSERT','ALL')) AS applied;` |
| 10 | `0011_lock_profiles.sql` | Revokes `INSERT, UPDATE` on `profiles` and `INSERT` on `notifications`/`wallets` from `anon`/`authenticated`; drops user write policies on those tables. | Superseded by `BASELINE.sql` for fresh DBs. | `SELECT NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='profiles' AND cmd IN ('UPDATE','INSERT','ALL')) AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename IN ('notifications','wallets') AND cmd IN ('INSERT','ALL')) AS applied;` |
| 11 | `0012_email_verification.sql` | Adds `profiles.email_verified` / `email_verified_at` (backfilled from `auth.users`), plus OTP lookup indexes. Needed by the signup OTP flow. | Needs `email_otps` (`0003`). Included in `BASELINE.sql`. | `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='profiles' AND column_name='email_verified') AS applied;` |
| 12 | `0013_balance_ledger.sql` | Creates `ledger_entries`, `user_balance(uid)` (service_role only) and the atomic withdrawal RPCs `user_panel_withdrawal_create/cancel`, `admin_withdrawal_review`, `admin_withdrawal_mark_paid`; unique tx_hash index. | Needs `withdrawal_requests`, `transactions` (`0005`/`0004`) and the `0007` withdrawal RPC it replaces. Included in `BASELINE.sql`. | `SELECT to_regclass('public.ledger_entries') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN ('user_balance','admin_withdrawal_mark_paid') GROUP BY () HAVING count(*)=2) AS applied;` |
| 13 | `0014_indexes.sql` | Enables `pg_trgm` and adds all missing performance, composite, and trigram indexes. | Included in `BASELINE.sql`. | `SELECT to_regclass('public.idx_profiles_email_trgm') IS NOT NULL AND to_regclass('public.idx_notifications_user_read_created') IS NOT NULL AS applied;` |
| 14 | `0015_cleanup_functions.sql` | Adds `cleanup_expired_email_otps()`, `cleanup_expired_auth_nonces()`, and `cleanup_expired_tokens()` (service_role only) + `pg_cron` instructions. | Included in `BASELINE.sql`. | `SELECT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='cleanup_expired_tokens') AS applied;` |
| 15 | `0016_report_aggregates.sql` | Adds SQL aggregate RPCs (`get_user_dashboard_stats`, `get_user_rewards_summary`, `get_staking_summary`, `get_admin_dashboard_stats`, `admin_report_*`) to avoid 1000-row limits. | Included in `BASELINE.sql`. | `SELECT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='get_staking_summary') AND EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='admin_report_users') AS applied;` |
| 16 | `0017_data_and_referral_fixes.sql` | Backfills `sponsor_id` from `referred_by` and missing `unique_user_id`; sets `wallets.chain_id` default 97; enforces one primary wallet per user. | Needs `sponsor_id`/`unique_user_id` (`0003`/`0010`). Included in `BASELINE.sql` (backfills omitted there). | `SELECT to_regclass('public.idx_wallets_one_primary_per_user') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE unique_user_id IS NULL) AS applied;` |
| 17 | `0018_security_hardening.sql` | Removes permissive `audit_logs`/`admin_audit_log` client INSERT policies; locks `email_otps` + adds atomic `otp_claim_attempt`/`otp_consume`; hardens `handle_new_user()`, `ensure_wallet_user_profile()`, `sync_profile_sponsor()` trigger, and referral counting; adds atomic `admin_kyc_review`, `admin_update_staking_config`, `admin_upsert_presale_round`, `ledger_credit_deposit`, `ledger_admin_adjustment`, `ledger_reconcile_user`, `ledger_reconcile_summary`; adds financial sign/non-negative CHECK constraints and lowercase `tx_hash` unique indexes. | Needs `0003`–`0017`. Included in `BASELINE.sql`. | `SELECT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='otp_claim_attempt') AND EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='ledger_reconcile_summary') AS applied;` |
| 18 | `0019_database_coverage.sql` | Adds `membership_history`, `payment_verifications`, `membership_upgrade_requests`, `donations`, `token_supply_snapshots`, `get_user_financial_summary(uuid)`, and `admin_reconcile_token_supply(...)`. Preserves the 5-tier staking model; excludes unapproved 7-level compensation. | Needs `0013` and `0018`. Included in `BASELINE.sql`. | `SELECT to_regclass('public.donations') IS NOT NULL AND to_regclass('public.payment_verifications') IS NOT NULL AND to_regclass('public.token_supply_snapshots') IS NOT NULL AS applied;` |

---

## Verification

Run [`verify_schema.sql`](./verify_schema.sql) (read-only `SELECT`s) in the Supabase SQL Editor to verify all expected tables (incl. `ledger_entries`), columns (incl. `email_verified`, `sponsor_id`, `unique_user_id`), indexes, functions (incl. `user_balance` and the withdrawal RPCs), RLS policies, that no client write policies/grants remain on `profiles`, `notifications`, `wallets` or `ledger_entries`, and that no profile lacks a `unique_user_id`/`sponsor_id` or has two primary wallets.

---

## Scheduling Cleanup in Supabase (`pg_cron`)

1. Enable `pg_cron` in **Supabase Dashboard → Database → Extensions** (or `CREATE EXTENSION IF NOT EXISTS pg_cron;`).
2. Run in the SQL Editor:
   ```sql
   SELECT cron.schedule(
     'cleanup-expired-tokens-hourly',
     '0 * * * *',
     $$SELECT public.cleanup_expired_tokens();$$
   );
   ```
3. Alternatively, enable the optional in-process backend job by setting `ENABLE_CLEANUP_JOB=true` in the backend environment.

---

## Rollback & Recovery Notes (`0018` & `0019`)

- **Pre-migration**: Take a Supabase point-in-time backup / snapshot and run `verify_schema.sql` to record the current live state.
- **0018 constraints**: Before applying `0018_security_hardening.sql` on an existing database, verify no legacy rows violate the new CHECK constraints (e.g. negative amounts, `unlocks_at <= started_at`, or self-referrals `sponsor_id = id`).
- **Rollback**:
  - `0018` functions/triggers/constraints can be reverted non-destructively via `DROP TRIGGER IF EXISTS trg_profiles_sync_sponsor ON public.profiles;`, `DROP FUNCTION IF EXISTS ...`, and `ALTER TABLE ... DROP CONSTRAINT IF EXISTS ...` without losing any row data.
  - `0019` only adds new tables (`membership_history`, `payment_verifications`, `membership_upgrade_requests`, `donations`, `token_supply_snapshots`) and read/reconciliation RPCs; existing tables and data are untouched.

---

## `0024` Presale, Transfers, Allocations/Vesting & Payout Pipeline

Additive and idempotent (safe to apply twice; verified on PGlite on top of `BASELINE.sql`). **Not applied to any hosted Supabase project** — apply to a staging project first, then run `verify_schema.sql`.

- **New tables** (RLS on, no client grants; service-role RPCs only): `used_tx_hashes`, `idempotency_records`, `financial_events` (append-only), `presale_settings`, `token_purchases`, `token_allocations` (7 unapproved drafts seeded, 10,000,000 cap trigger), `vesting_schedules`, `vesting_release_events`, `token_transfers`, `background_jobs`, `blockchain_events`, `reserve_snapshots`, `financial_reconciliation_runs`.
- **Changed**: `withdrawal_requests` gains `submitted`/`failed` statuses plus fee, attempt and second-approver columns; `financial_controls` gains pause/payout/fee/dual-approval controls; `user_panel_withdrawal_create` and `admin_withdrawal_mark_paid` are replaced with the same signatures (fee, pause check, idempotency, tx-hash replay protection).
- **Pre-flight**: no legacy `withdrawal_requests.status` value outside the original set should exist (the CHECK is re-created).
- **Rollback**: new tables can be dropped (`DROP TABLE ... CASCADE`) without touching existing data; restore the previous two function bodies from `0023`/`BASELINE` history and re-create the original status CHECK. Take a point-in-time backup first.
- No pricing, allocation, vesting duration, fee or valuation figure is seeded: every gate starts closed and every number is entered by an administrator with an approval reference.
