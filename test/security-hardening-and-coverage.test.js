import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();

const user1 = '11111111-1111-4111-8111-111111111111';
const user2 = '22222222-2222-4222-8222-222222222222';
const admin1 = '99999999-9999-4999-8999-999999999999';

before(async () => {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY,
      email text,
      email_confirmed_at timestamptz,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb
    );
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${user1}'::uuid; $$;
  `);

  // Load baseline schema (strip pgcrypto extension since PGlite doesn't bundle it)
  const rawSchemaSql = await readFile(new URL('../sql/schema.sql', import.meta.url), 'utf8');
  const initSchemaSql = rawSchemaSql.replace(/create extension if not exists "pgcrypto";/i, '');
  const m0002Sql = await readFile(new URL('../sql/0002_platform_tables.sql', import.meta.url), 'utf8');
  const regSql = await readFile(new URL('../sql/0003_auth_registration.sql', import.meta.url), 'utf8');
  const dashSql = await readFile(new URL('../sql/0004_dashboard_tables.sql', import.meta.url), 'utf8');
  const adminSql = await readFile(new URL('../sql/0005_admin_panel.sql', import.meta.url), 'utf8');
  const userPanelSql = await readFile(new URL('../sql/0007_user_panel_real.sql', import.meta.url), 'utf8');
  const qaSql = await readFile(new URL('../sql/0010_qa_fixes.sql', import.meta.url), 'utf8');
  const lockSql = await readFile(new URL('../sql/0011_lock_profiles.sql', import.meta.url), 'utf8');
  const emailVerSql = await readFile(new URL('../sql/0012_email_verification.sql', import.meta.url), 'utf8');
  const ledgerSql = await readFile(new URL('../sql/0013_balance_ledger.sql', import.meta.url), 'utf8');
  const reportSql = await readFile(new URL('../sql/0016_report_aggregates.sql', import.meta.url), 'utf8');
  const dataFixSql = await readFile(new URL('../sql/0017_data_and_referral_fixes.sql', import.meta.url), 'utf8');
  const m0018 = await readFile(new URL('../sql/0018_security_hardening.sql', import.meta.url), 'utf8');
  const m0019 = await readFile(new URL('../sql/0019_database_coverage.sql', import.meta.url), 'utf8');

  for (const sql of [
    initSchemaSql, m0002Sql, regSql, dashSql, adminSql, userPanelSql,
    qaSql, lockSql, emailVerSql, ledgerSql, reportSql, dataFixSql,
  ]) {
    await db.exec(sql);
  }

  // Apply 0018 and 0019 twice to verify idempotency
  await db.exec(m0018);
  await db.exec(m0018);
  await db.exec(m0019);
  await db.exec(m0019);

  // Seed test users via auth.users (triggers handle_new_user)
  await db.query(
    `INSERT INTO auth.users (id, email, email_confirmed_at, raw_user_meta_data)
     VALUES ($1, 'admin@example.com', now(), '{"display_name":"Admin One"}'::jsonb)`,
    [admin1],
  );
  await db.query(`UPDATE public.profiles SET is_admin = true, role = 'admin', kyc_status = 'approved' WHERE id = $1`, [admin1]);

  await db.query(
    `INSERT INTO auth.users (id, email, email_confirmed_at, raw_user_meta_data)
     VALUES ($1, 'user1@example.com', now(), '{"display_name":"User One"}'::jsonb)`,
    [user1],
  );
  await db.query(`UPDATE public.profiles SET kyc_status = 'approved' WHERE id = $1`, [user1]);
});

after(() => db.close());

test('0018 RLS & Authorization: permissive audit_logs/admin_audit_log policies removed and client writes revoked', async () => {
  const policies = await db.query(`
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND (
        (tablename = 'audit_logs' AND policyname = 'Enable insert for audit_logs')
        OR (tablename = 'admin_audit_log' AND policyname = 'Service role insert audit log')
      )
  `);
  assert.equal(policies.rows.length, 0);

  for (const tbl of [
    'audit_logs', 'admin_audit_log', 'email_otps',
    'membership_history', 'payment_verifications', 'membership_upgrade_requests',
    'donations', 'token_supply_snapshots',
  ]) {
    for (const role of ['anon', 'authenticated']) {
      const priv = await db.query(
        `SELECT has_table_privilege($1, $2, 'INSERT') AS ins,
                has_table_privilege($1, $2, 'UPDATE') AS upd,
                has_table_privilege($1, $2, 'DELETE') AS del`,
        [role, `public.${tbl}`],
      );
      assert.equal(priv.rows[0].ins, false, `${role} should not INSERT ${tbl}`);
      assert.equal(priv.rows[0].upd, false, `${role} should not UPDATE ${tbl}`);
      assert.equal(priv.rows[0].del, false, `${role} should not DELETE ${tbl}`);
    }
  }
});

test('0018 & 0019 RPC privileges: sensitive RPCs restricted to service_role only', async () => {
  const rpcs = [
    'public.otp_claim_attempt(text, text, int)',
    'public.otp_consume(uuid)',
    'public.ensure_wallet_user_profile(uuid, text, int, text)',
    'public.admin_kyc_review(uuid, uuid, text, text)',
    'public.admin_update_staking_config(uuid, int, int, boolean)',
    'public.admin_upsert_presale_round(uuid, uuid, jsonb)',
    'public.ledger_credit_deposit(uuid, numeric, text, text, int, text, uuid)',
    'public.ledger_admin_adjustment(uuid, uuid, numeric, text, text, text)',
    'public.ledger_reconcile_user(uuid)',
    'public.ledger_reconcile_summary()',
    'public.get_user_financial_summary(uuid)',
    'public.admin_reconcile_token_supply(uuid, text, numeric, text)',
  ];
  for (const fn of rpcs) {
    const authAllowed = await db.query(`SELECT has_function_privilege('authenticated', $1, 'EXECUTE') AS ok`, [fn]);
    const anonAllowed = await db.query(`SELECT has_function_privilege('anon', $1, 'EXECUTE') AS ok`, [fn]);
    const svcAllowed = await db.query(`SELECT has_function_privilege('service_role', $1, 'EXECUTE') AS ok`, [fn]);
    assert.equal(authAllowed.rows[0].ok, false, `authenticated must not execute ${fn}`);
    assert.equal(anonAllowed.rows[0].ok, false, `anon must not execute ${fn}`);
    assert.equal(svcAllowed.rows[0].ok, true, `service_role must execute ${fn}`);
  }
});

test('0018 OTP concurrency: otp_claim_attempt locks after max attempts and otp_consume is single-use', async () => {
  const dest = 'otp-race@example.com';
  await db.query(
    `INSERT INTO public.email_otps (destination, code_hash, type, expires_at)
     VALUES ($1, '$2b$10$hashvalue', 'register', now() + interval '10 minutes')`,
    [dest],
  );

  // 5 attempts succeed in claiming, 6th locks
  for (let i = 1; i <= 5; i++) {
    const res = await db.query(`SELECT public.otp_claim_attempt($1, 'register', 5) AS r`, [dest]);
    assert.equal(res.rows[0].r.found, true);
    assert.equal(res.rows[0].r.locked, false);
    assert.equal(res.rows[0].r.attempts, i);
    assert.equal(res.rows[0].r.attempts_remaining, 5 - i);
  }

  const lockedRes = await db.query(`SELECT public.otp_claim_attempt($1, 'register', 5) AS r`, [dest]);
  assert.equal(lockedRes.rows[0].r.locked, true);
  assert.equal(lockedRes.rows[0].r.attempts_remaining, 0);

  // Fresh OTP: test single-use otp_consume
  const dest2 = 'otp-consume@example.com';
  const ins = await db.query(
    `INSERT INTO public.email_otps (destination, code_hash, type, expires_at)
     VALUES ($1, '$2b$10$hashvalue2', 'register', now() + interval '10 minutes') RETURNING id`,
    [dest2],
  );
  const otpId = ins.rows[0].id;
  const firstConsume = await db.query(`SELECT public.otp_consume($1) AS ok`, [otpId]);
  const secondConsume = await db.query(`SELECT public.otp_consume($1) AS ok`, [otpId]);
  assert.equal(firstConsume.rows[0].ok, true);
  assert.equal(secondConsume.rows[0].ok, false);
});

test('0018 Wallet-only profile guarantee & sponsor/referred_by consistency', async () => {
  const u1Prof = await db.query(`SELECT referral_code, unique_user_id FROM public.profiles WHERE id = $1`, [user1]);
  assert.match(u1Prof.rows[0].unique_user_id, /^UID[0-9]{6}$/);
  const refCode = u1Prof.rows[0].referral_code;

  // Create wallet-only user2 with referred_by = u1's referral_code
  await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, NULL)`, [user2]);
  const walletAddr = '0x' + 'b'.repeat(40);
  const res = await db.query(
    `SELECT public.ensure_wallet_user_profile($1, $2, 97, $3) AS r`,
    [user2, walletAddr, refCode],
  );
  assert.equal(res.rows[0].r.profile_id, user2);
  assert.match(res.rows[0].r.unique_user_id, /^UID[0-9]{6}$/);
  assert.equal(res.rows[0].r.wallet_address, walletAddr);
  assert.equal(res.rows[0].r.is_primary, true);

  // Check sponsor_id and dashboard referral count
  const u2Prof = await db.query(`SELECT sponsor_id, referred_by FROM public.profiles WHERE id = $1`, [user2]);
  assert.equal(u2Prof.rows[0].sponsor_id, user1);
  assert.equal(u2Prof.rows[0].referred_by, refCode);

  const stats = await db.query(`SELECT public.get_user_dashboard_stats($1) AS s`, [user1]);
  assert.equal(Number(stats.rows[0].s.referrals_total), 1);

  // Linking same wallet to user1 must fail
  await assert.rejects(
    () => db.query(`SELECT public.ensure_wallet_user_profile($1, $2, 97, NULL)`, [user1, walletAddr]),
    /WALLET_ALREADY_LINKED/,
  );

  // Self-referral blocked
  await assert.rejects(
    () => db.query(`UPDATE public.profiles SET sponsor_id = id WHERE id = $1`, [user1]),
    /SELF_REFERRAL_NOT_ALLOWED|check_profiles_no_self_sponsor/,
  );
});

test('0018 Atomic KYC review & admin config updates', async () => {
  const sub = await db.query(
    `INSERT INTO public.kyc_submissions (user_id, document_type, document_number, full_name, status)
     VALUES ($1, 'passport', 'P123456', 'User Two', 'pending') RETURNING id`,
    [user2],
  );
  const subId = sub.rows[0].id;

  const reviewed = await db.query(
    `SELECT status, reviewed_by FROM public.admin_kyc_review($1, $2, 'approved', NULL)`,
    [admin1, subId],
  );
  assert.equal(reviewed.rows[0].status, 'approved');
  assert.equal(reviewed.rows[0].reviewed_by, admin1);

  const prof = await db.query(`SELECT kyc_status FROM public.profiles WHERE id = $1`, [user2]);
  assert.equal(prof.rows[0].kyc_status, 'approved');

  // Re-reviewing non-pending submission must fail
  await assert.rejects(
    () => db.query(`SELECT public.admin_kyc_review($1, $2, 'rejected', 'dup')`, [admin1, subId]),
    /INVALID_STATUS_TRANSITION/,
  );

  // Staking config atomic upsert
  const sc = await db.query(`SELECT lock_days, reward_rate_bps FROM public.admin_update_staking_config($1, 60, 750, true)`, [admin1]);
  assert.equal(sc.rows[0].lock_days, 60);
  assert.equal(sc.rows[0].reward_rate_bps, 750);

  // Presale round atomic upsert + single active round guard
  const r1 = await db.query(
    `SELECT id, status FROM public.admin_upsert_presale_round($1, NULL, $2::jsonb)`,
    [admin1, JSON.stringify({
      round_number: 1, name: 'Round 1', price_usd: '0.05', hard_cap: '1000000',
      min_per_wallet: '10', max_per_wallet: '10000',
      start_time: '2026-01-01T00:00:00Z', end_time: '2026-12-31T00:00:00Z', status: 'active',
    })],
  );
  assert.equal(r1.rows[0].status, 'active');

  await assert.rejects(
    () => db.query(
      `SELECT public.admin_upsert_presale_round($1, NULL, $2::jsonb)`,
      [admin1, JSON.stringify({
        round_number: 2, name: 'Round 2', price_usd: '0.08', hard_cap: '1000000',
        min_per_wallet: '10', max_per_wallet: '10000',
        start_time: '2026-01-01T00:00:00Z', end_time: '2026-12-31T00:00:00Z', status: 'active',
      })],
    ),
    /ACTIVE_ROUND_EXISTS/,
  );
});

test('0018 Financial integrity: deposit precision, duplicate tx_hash prevention, negative balance guard, reconciliation', async () => {
  const txHashMixed = '0x' + 'AbCdEf1234567890'.repeat(4);
  const bal1 = await db.query(
    `SELECT * FROM public.ledger_credit_deposit($1, '100.123456789012345678', 'TOKEN', $2, 97, 'Initial deposit', $3)`,
    [user1, txHashMixed, admin1],
  );
  assert.equal(bal1.rows[0].available, '100.123456789012345678');
  assert.equal(bal1.rows[0].held, '0.000000000000000000');

  // Case-insensitive duplicate tx_hash must fail
  await assert.rejects(
    () => db.query(
      `SELECT * FROM public.ledger_credit_deposit($1, '50', 'TOKEN', $2, 97, 'Dup', $3)`,
      [user1, txHashMixed.toLowerCase(), admin1],
    ),
    /DUPLICATE_TX_HASH/,
  );

  // Admin negative adjustment exceeding available balance must fail
  await assert.rejects(
    () => db.query(
      `SELECT * FROM public.ledger_admin_adjustment($1, $2, '-200', 'TOKEN', $3, 'Too big')`,
      [admin1, user1, randomUUID()],
    ),
    /INSUFFICIENT_BALANCE/,
  );

  // Sign consistency constraint blocks negative deposit
  await assert.rejects(
    () => db.query(
      `INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id)
       VALUES ($1, 'deposit', -5, 'TOKEN', 'test', $2)`,
      [user1, randomUUID()],
    ),
    /check_ledger_entries_sign_consistency/,
  );

  // Withdrawal hold -> cancel -> release -> reconcile
  const wRes = await db.query(
    `SELECT public.user_panel_withdrawal_create($1, $2::jsonb) AS wid`,
    [user1, JSON.stringify({ amount: '25.000000000000000000', symbol: 'TOKEN', walletAddress: '0x' + 'c'.repeat(40) })],
  );
  const wid = wRes.rows[0].wid;

  const recHold = await db.query(`SELECT public.ledger_reconcile_user($1) AS r`, [user1]);
  assert.equal(recHold.rows[0].r.is_balanced, true);
  assert.equal(recHold.rows[0].r.held, '25.000000000000000000');

  await db.query(`SELECT public.user_panel_withdrawal_cancel($1, $2)`, [user1, wid]);

  const summary = await db.query(`SELECT public.ledger_reconcile_summary() AS s`);
  assert.equal(summary.rows[0].s.is_healthy, true);
  assert.equal(Number(summary.rows[0].s.mismatch_count), 0);
});

test('0019 Database coverage: donations, payment_verifications, membership_history, upgrade_requests, token_supply_snapshots', async () => {
  const pv = await db.query(
    `INSERT INTO public.payment_verifications (user_id, purpose, expected_amount, received_amount, currency, tx_hash, status, verified_by, verified_at)
     VALUES ($1, 'donation', 100, 100, 'USDT', $2, 'verified', $3, now()) RETURNING id`,
    [user1, '0x' + '1'.repeat(64), admin1],
  );

  const don = await db.query(
    `INSERT INTO public.donations (user_id, beneficiary_name, amount, currency, usd_value, payment_status, payment_verification_id, tx_hash, receipt_number, receipt_issued_at)
     VALUES ($1, 'Clean Water Fund', 100, 'USDT', 100.00, 'verified', $2, $3, 'RCPT-0001', now()) RETURNING id`,
    [user1, pv.rows[0].id, '0x' + '1'.repeat(64)],
  );
  assert.ok(don.rows[0].id);

  // Duplicate donation tx_hash (uppercase) blocked
  await assert.rejects(
    () => db.query(
      `INSERT INTO public.donations (user_id, beneficiary_name, amount, currency, tx_hash)
       VALUES ($1, 'Dup', 10, 'USDT', $2)`,
      [user1, '0x' + '1'.repeat(64).toUpperCase()],
    ),
  );

  // Membership history & upgrade request (max 1 pending per user)
  const tiers = await db.query(`SELECT id, name FROM public.membership_tiers ORDER BY min_tokens ASC LIMIT 2`);
  await db.query(
    `INSERT INTO public.membership_history (user_id, tier_id, tier_name, source, created_by)
     VALUES ($1, $2, $3, 'admin_grant', $4)`,
    [user1, tiers.rows[0].id, tiers.rows[0].name, admin1],
  );
  await db.query(
    `INSERT INTO public.membership_upgrade_requests (user_id, current_tier_id, requested_tier_id, status)
     VALUES ($1, $2, $3, 'pending')`,
    [user1, tiers.rows[0].id, tiers.rows[1].id],
  );
  await assert.rejects(
    () => db.query(
      `INSERT INTO public.membership_upgrade_requests (user_id, current_tier_id, requested_tier_id, status)
       VALUES ($1, $2, $3, 'pending')`,
      [user1, tiers.rows[0].id, tiers.rows[1].id],
    ),
  );

  // User financial summary & token supply reconciliation
  const fin = await db.query(`SELECT public.get_user_financial_summary($1) AS f`, [user1]);
  assert.equal(fin.rows[0].f.total_donated_usd, '100.00');
  assert.equal(fin.rows[0].f.total_deposited, '100.123456789012345678');

  const snap = await db.query(
    `SELECT circulating_supply, locked_supply, discrepancy FROM public.admin_reconcile_token_supply($1, 'TOKEN', 1000, 'Daily check')`,
    [admin1],
  );
  assert.equal(snap.rows[0].circulating_supply, '100.123456789012345678');
});
