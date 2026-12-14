import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import app from '../src/app.js';
import { supabase } from '../src/supabase.js';

// ─── Part 1: PGlite SQL Tests for 0013_balance_ledger.sql ─────────────────────

const db = new PGlite();
const sqlUid = '11111111-1111-4111-8111-111111111111';
const sqlAdminId = '99999999-9999-4999-8999-999999999999';
const walletAddr = '0x' + 'a'.repeat(40);

const rpcSql = (name, args) =>
  db.query(`SELECT ${name}(${args.map((_, i) => '$' + (i + 1)).join(',')}) AS result`, args);

before(async () => {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${sqlUid}'::uuid; $$;

    CREATE TABLE public.profiles (
      id uuid PRIMARY KEY,
      kyc_status text DEFAULT 'not_started'
    );
    CREATE TABLE public.notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid,
      title text,
      message text,
      type text,
      link text,
      link_type text,
      created_at timestamptz DEFAULT now()
    );
    CREATE TABLE public.withdrawal_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      amount numeric(36,18) NOT NULL,
      symbol text NOT NULL,
      wallet_address text NOT NULL,
      note text,
      status text NOT NULL CHECK (status IN ('pending','approved','rejected','processed','cancelled')),
      reason text,
      tx_hash text,
      reviewed_by uuid,
      reviewed_at timestamptz,
      processed_at timestamptz,
      created_at timestamptz DEFAULT now()
    );
    CREATE TABLE public.transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      type text NOT NULL,
      amount numeric(36,18) NOT NULL,
      symbol text NOT NULL,
      status text NOT NULL,
      tx_hash text,
      confirmed_at timestamptz,
      created_at timestamptz DEFAULT now()
    );

    INSERT INTO public.profiles (id, kyc_status) VALUES ('${sqlUid}', 'approved');
    INSERT INTO public.profiles (id, kyc_status) VALUES ('${sqlAdminId}', 'approved');
  `);

  const migration = await readFile(new URL('../sql/0013_balance_ledger.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  // Verify idempotent re-application
  await db.exec(migration);
});

after(() => db.close());

test('SQL 0013: ledger_entries RLS and function privileges block authenticated writes', async () => {
  const canInsert = await db.query(
    "SELECT has_table_privilege('authenticated', 'public.ledger_entries', 'INSERT') AS allowed",
  );
  assert.equal(canInsert.rows[0].allowed, false);

  const canExecCreate = await db.query(
    "SELECT has_function_privilege('authenticated', 'public.user_panel_withdrawal_create(uuid,jsonb)', 'EXECUTE') AS allowed",
  );
  assert.equal(canExecCreate.rows[0].allowed, false);
});

test('SQL 0013: balance check blocks overdraw, hold and release restore exact balance', async () => {
  // Credit 100.5 tokens
  await db.query(
    `INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note, created_by)
     VALUES ($1, 'deposit', '100.500000000000000000', 'TOKEN', 'test_seed', 'seed-1', 'Initial deposit', $2)`,
    [sqlUid, sqlAdminId],
  );

  // Overdraw should fail
  await assert.rejects(
    rpcSql('user_panel_withdrawal_create', [
      sqlUid,
      { amount: '100.500000000000000001', symbol: 'TOKEN', walletAddress: walletAddr },
    ]),
    /INSUFFICIENT_BALANCE/,
  );

  // Valid withdrawal of 40.25 creates hold
  const res = await rpcSql('user_panel_withdrawal_create', [
    sqlUid,
    { amount: '40.25', symbol: 'TOKEN', walletAddress: walletAddr },
  ]);
  const wid = res.rows[0].result;
  assert.ok(wid);

  let bal = (await db.query('SELECT available::text, held::text FROM public.user_balance($1)', [sqlUid])).rows[0];
  assert.equal(bal.available, '60.250000000000000000');
  assert.equal(bal.held, '40.250000000000000000');

  // Double-submit pending withdrawal blocked
  await assert.rejects(
    rpcSql('user_panel_withdrawal_create', [
      sqlUid,
      { amount: '10', symbol: 'TOKEN', walletAddress: walletAddr },
    ]),
    /WITHDRAWAL_PENDING/,
  );

  // User cancel releases hold
  await rpcSql('user_panel_withdrawal_cancel', [sqlUid, wid]);
  bal = (await db.query('SELECT available::text, held::text FROM public.user_balance($1)', [sqlUid])).rows[0];
  assert.equal(bal.available, '100.500000000000000000');
  assert.equal(bal.held, '0.000000000000000000');

  // Final status (cancelled) cannot be changed by admin
  await assert.rejects(
    rpcSql('admin_withdrawal_review', [sqlAdminId, wid, 'approved', null]),
    /INVALID_STATUS_TRANSITION/,
  );
});

test('SQL 0013: double-submit ledger idempotency index blocks duplicate (ref_type, ref_id, type)', async () => {
  await assert.rejects(
    db.query(
      `INSERT INTO public.ledger_entries (user_id, type, amount, symbol, ref_type, ref_id, note)
       VALUES ($1, 'deposit', '10', 'TOKEN', 'test_seed', 'seed-1', 'Duplicate')`,
      [sqlUid],
    ),
    /idx_ledger_entries_idempotency/,
  );
});

test('SQL 0013: admin reject releases hold, approve -> mark paid settles hold & blocks duplicate tx_hash', async () => {
  // 1. Create and reject
  const wid1 = (
    await rpcSql('user_panel_withdrawal_create', [
      sqlUid,
      { amount: '20', symbol: 'TOKEN', walletAddress: walletAddr },
    ])
  ).rows[0].result;

  await rpcSql('admin_withdrawal_review', [sqlAdminId, wid1, 'rejected', 'Compliance check failed']);
  let bal = (await db.query('SELECT available::text, held::text FROM public.user_balance($1)', [sqlUid])).rows[0];
  assert.equal(bal.available, '100.500000000000000000');
  assert.equal(bal.held, '0.000000000000000000');

  // Final status (rejected) cannot be marked paid
  const txHash = '0x' + 'b'.repeat(64);
  await assert.rejects(
    rpcSql('admin_withdrawal_mark_paid', [sqlAdminId, wid1, txHash]),
    /INVALID_STATUS_TRANSITION/,
  );

  // 2. Create, approve, and mark paid
  const wid2 = (
    await rpcSql('user_panel_withdrawal_create', [
      sqlUid,
      { amount: '25.5', symbol: 'TOKEN', walletAddress: walletAddr },
    ])
  ).rows[0].result;

  await rpcSql('admin_withdrawal_review', [sqlAdminId, wid2, 'approved', null]);
  await rpcSql('admin_withdrawal_mark_paid', [sqlAdminId, wid2, txHash]);

  bal = (await db.query('SELECT available::text, held::text FROM public.user_balance($1)', [sqlUid])).rows[0];
  assert.equal(bal.available, '75.000000000000000000');
  assert.equal(bal.held, '0.000000000000000000');

  // Final status (processed) cannot be changed
  await assert.rejects(
    rpcSql('admin_withdrawal_mark_paid', [sqlAdminId, wid2, '0x' + 'c'.repeat(64)]),
    /INVALID_STATUS_TRANSITION/,
  );

  // Duplicate tx_hash blocked on another withdrawal
  const wid3 = (
    await rpcSql('user_panel_withdrawal_create', [
      sqlUid,
      { amount: '5', symbol: 'TOKEN', walletAddress: walletAddr },
    ])
  ).rows[0].result;
  await rpcSql('admin_withdrawal_review', [sqlAdminId, wid3, 'approved', null]);
  await assert.rejects(
    rpcSql('admin_withdrawal_mark_paid', [sqlAdminId, wid3, txHash]),
    /DUPLICATE_TX_HASH/,
  );
});

// ─── Part 2: Mocked Express API Tests ─────────────────────────────────────────

let server, base, currentUid, isAdmin, resolveQuery, rpcResult, calls;
const original = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
};

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  supabase.auth.getUser = async () => ({
    data: { user: { id: currentUid, email: isAdmin ? 'admin@example.com' : 'user@example.com' } },
  });

  supabase.from = (table) => {
    const ops = [];
    const q = new Proxy(
      {},
      {
        get: (_, name) =>
          name === 'then'
            ? (yes, no) =>
                Promise.resolve()
                  .then(() => {
                    calls.push({ table, ops });
                    if (table === 'profiles' && ops.some(([k, v]) => k === 'select' && String(v[0]).startsWith('status, is_admin'))) {
                      return { data: { status: 'active', is_admin: isAdmin, role: isAdmin ? 'admin' : 'user' }, error: null };
                    }
                    return resolveQuery(table, ops);
                  })
                  .then(yes, no)
            : (...args) => {
                ops.push([name, args]);
                return q;
              },
      },
    );
    return q;
  };

  supabase.rpc = async (name, args) => {
    calls.push({ rpc: name, args });
    return typeof rpcResult === 'function' ? rpcResult(name, args) : rpcResult;
  };
});

after(async () => {
  Object.assign(supabase, { from: original.from, rpc: original.rpc });
  supabase.auth.getUser = original.getUser;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  currentUid = randomUUID();
  isAdmin = false;
  calls = [];
  rpcResult = { data: null, error: null };
  resolveQuery = () => ({ data: null, count: 0, error: null });
});

async function api(path, method = 'GET', body) {
  const headers = { Authorization: 'Bearer test' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

test('API: GET /api/user/referrals returns referralCode, referralLink, pagination and masks email/phone', async () => {
  resolveQuery = (table, ops) => {
    if (table === 'profiles' && ops.some(([k, v]) => k === 'select' && v[0] === 'referral_code')) {
      return { data: { referral_code: 'NSP-TEST1234' }, error: null };
    }
    if (table === 'profiles' && ops.some(([k]) => k === 'range')) {
      return {
        data: [
          { id: 'u1', display_name: 'alice.smith@gmail.com', created_at: '2026-01-01T00:00:00Z', kyc_status: 'approved' },
          { id: 'u2', display_name: '+919876543210', created_at: '2026-01-02T00:00:00Z', kyc_status: 'pending' },
          { id: 'u3', display_name: 'John Doe', created_at: '2026-01-03T00:00:00Z', kyc_status: 'not_started' },
        ],
        count: 3,
        error: null,
      };
    }
    if (table === 'profiles' && ops.some(([k, v]) => k === 'eq' && v[0] === 'kyc_status')) {
      return { count: 1, error: null };
    }
    if (table === 'rewards') {
      return { data: [], error: null };
    }
    return { data: null, count: 0, error: null };
  };

  const r = await api('/api/user/referrals?page=1&limit=10');
  assert.equal(r.status, 200);
  assert.equal(r.body.referralCode, 'NSP-TEST1234');
  assert.match(r.body.referralLink, /\/register\?ref=NSP-TEST1234$/);
  assert.equal(r.body.totalReferrals, 3);
  assert.equal(r.body.verified, 1);
  assert.equal(r.body.pending, 2);
  assert.equal(r.body.referrals.length, 3);
  assert.equal(r.body.referrals[0].display_name, 'al***@gmail.com');
  assert.equal(r.body.referrals[1].display_name, '+91****10');
  assert.equal(r.body.referrals[2].display_name, 'Jo*** D.');
  assert.equal(r.body.referrals[0].email, undefined);
  assert.equal(r.body.referrals[1].mobile_number, undefined);
});

test('API: GET /api/user/dashboard reads tokenBalance from ledger user_balance', async () => {
  rpcResult = (name) =>
    name === 'user_balance'
      ? { data: [{ available: '250.750000000000000000', held: '10.000000000000000000' }], error: null }
      : { data: null, error: null };
  resolveQuery = (table) =>
    table === 'profiles' ? { data: { referral_code: 'NSP-ABC' }, count: 0, error: null } : { data: [], count: 0, error: null };

  const r = await api('/api/user/dashboard');
  assert.equal(r.status, 200);
  assert.equal(r.body.dashboard.tokenBalance, '250.750000000000000000');
  assert.equal(r.body.dashboard.heldBalance, '10.000000000000000000');
});

test('API: POST /api/user/withdrawals rejects INSUFFICIENT_BALANCE with 400', async () => {
  rpcResult = { error: { message: 'INSUFFICIENT_BALANCE' } };
  const r = await api('/api/user/withdrawals', 'POST', {
    amount: '50',
    symbol: 'TOKEN',
    walletAddress: walletAddr,
  });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Insufficient/i);
});

test('API: POST /api/admin/users/:id/ledger records adjustment and audit log', async () => {
  isAdmin = true;
  const targetId = randomUUID();
  resolveQuery = (table, ops) => {
    if (table === 'profiles') return { data: { id: targetId }, error: null };
    if (table === 'ledger_entries' && ops.some(([k]) => k === 'insert')) {
      return { data: { id: randomUUID(), user_id: targetId, amount: '500', type: 'adjustment' }, error: null };
    }
    return { data: null, error: null };
  };
  rpcResult = { data: [{ available: '500', held: '0' }], error: null };

  const r = await api(`/api/admin/users/${targetId}/ledger`, 'POST', {
    amount: '500',
    symbol: 'TOKEN',
    note: 'Testnet funding',
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.balance.available, '500');
  assert.ok(calls.some((c) => c.rpc === 'ledger_admin_adjustment'));
});

test('API: POST /api/admin/withdrawals/:id/mark-paid validates tx_hash and blocks duplicate/final status', async () => {
  isAdmin = true;
  const wid = randomUUID();
  resolveQuery = (table, ops) => {
    if (table === 'withdrawal_requests' && ops.some(([k, v]) => k === 'eq' && v[0] === 'id' && v[1] === wid)) {
      return { data: { id: wid, user_id: randomUUID(), amount: '100', wallet_address: '0x' + '1'.repeat(40), status: 'approved' }, error: null };
    }
    return { data: null, error: null };
  };

  // Invalid hash -> 400
  const bad = await api(`/api/admin/withdrawals/${wid}/mark-paid`, 'POST', { tx_hash: '0x123' });
  assert.equal(bad.status, 400);

  // Duplicate tx_hash -> 409
  rpcResult = { error: { message: 'DUPLICATE_TX_HASH' } };
  const dup = await api(`/api/admin/withdrawals/${wid}/mark-paid`, 'POST', { tx_hash: '0x' + 'd'.repeat(64) });
  assert.equal(dup.status, 409);

  // Final status -> 409
  rpcResult = { error: { message: 'INVALID_STATUS_TRANSITION' } };
  const fin = await api(`/api/admin/withdrawals/${wid}/mark-paid`, 'POST', { tx_hash: '0x' + 'e'.repeat(64) });
  assert.equal(fin.status, 409);

  // Valid -> 200 + audit log
  rpcResult = { data: { id: wid, user_id: randomUUID(), status: 'processed' }, error: null };
  const ok = await api(`/api/admin/withdrawals/${wid}/mark-paid`, 'POST', { tx_hash: '0x' + 'f'.repeat(64) });
  assert.equal(ok.status, 200);
  assert.ok(calls.some((c) => c.table === 'admin_audit_log'));
});

test('API: GET /api/admin/users/:id includes sponsor and direct referrals', async () => {
  isAdmin = true;
  const targetId = randomUUID();
  const sponsorId = randomUUID();
  resolveQuery = (table, ops) => {
    if (table === 'profiles' && ops.some(([k, v]) => k === 'eq' && v[0] === 'id' && v[1] === targetId)) {
      return { data: { id: targetId, email: 'u@example.com', sponsor_id: sponsorId, status: 'active', role: 'user' }, error: null };
    }
    if (table === 'profiles' && ops.some(([k, v]) => k === 'eq' && v[0] === 'id' && v[1] === sponsorId)) {
      return { data: { id: sponsorId, display_name: 'Sponsor One', email: 's@example.com' }, error: null };
    }
    if (table === 'profiles' && ops.some(([k, v]) => k === 'eq' && v[0] === 'sponsor_id')) {
      return { data: [{ id: randomUUID(), display_name: 'Child One', email: 'c@example.com', status: 'active', kyc_status: 'approved', created_at: '2026-01-01' }], error: null };
    }
    return { data: [], error: null };
  };
  rpcResult = { data: [{ available: '10', held: '0' }], error: null };

  const r = await api(`/api/admin/users/${targetId}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.sponsor.id, sponsorId);
  assert.equal(r.body.referrals.length, 1);
  assert.equal(r.body.balance.available, '10');
});
