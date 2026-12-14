import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "service-role-key";
process.env.JWT_SECRET ||= "test-secret-key-at-least-16-chars";
process.env.RESEND_API_KEY ||= "re_test_123";
process.env.EMAIL_FROM ||= "Test <test@example.com>";
process.env.FRONTEND_URL ||= "http://localhost:5173";

const { default: app } = await import("../src/app.js");
const { supabase } = await import("../src/supabase.js");

let server;
let base;
const original = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
};

let currentUid;
let currentRole = "admin";
let currentIsAdmin = true;
let queryHandler = () => ({ data: [], count: 0, error: null });
let rpcHandler = () => ({ data: null, error: null });

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;

  supabase.auth.getUser = async () => ({
    data: { user: { id: currentUid, email: `${currentRole}@example.com` } },
    error: null,
  });

  supabase.from = (table) => {
    const ops = [];
    const chain = {
      select: (...a) => (ops.push(["select", a]), chain),
      insert: (...a) => (ops.push(["insert", a]), chain),
      update: (...a) => (ops.push(["update", a]), chain),
      delete: (...a) => (ops.push(["delete", a]), chain),
      eq: (...a) => (ops.push(["eq", a]), chain),
      ilike: (...a) => (ops.push(["ilike", a]), chain),
      in: (...a) => (ops.push(["in", a]), chain),
      is: (...a) => (ops.push(["is", a]), chain),
      not: (...a) => (ops.push(["not", a]), chain),
      order: (...a) => (ops.push(["order", a]), chain),
      range: (...a) => (ops.push(["range", a]), chain),
      limit: (...a) => (ops.push(["limit", a]), chain),
      maybeSingle: async () => {
        if (table === "profiles" && ops.some(([k, a]) => k === "eq" && a[0] === "id" && a[1] === currentUid)) {
          return {
            data: { id: currentUid, email: `${currentRole}@example.com`, role: currentRole, is_admin: currentIsAdmin, status: "active" },
            error: null,
          };
        }
        return queryHandler(table, ops, true);
      },
      single: async () => queryHandler(table, ops, true),
      then: (res, rej) => Promise.resolve(queryHandler(table, ops, false)).then(res, rej),
    };
    return chain;
  };

  supabase.rpc = async (name, args) => rpcHandler(name, args);
});

after(async () => {
  Object.assign(supabase, { from: original.from, rpc: original.rpc });
  supabase.auth.getUser = original.getUser;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  currentUid = randomUUID();
  currentRole = "admin";
  currentIsAdmin = true;
  queryHandler = () => ({ data: [], count: 0, error: null });
  rpcHandler = () => ({ data: null, error: null });
});

async function api(urlPath, method = "GET", body) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      authorization: "Bearer test-token",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test("SQL 0020: atomic wallet switch, membership review, donation review, reward review & RLS", async () => {
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY,
      email text,
      email_confirmed_at timestamptz,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb
    );
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;
  `);

  const baselineSql = fs
    .readFileSync(path.resolve("sql/BASELINE.sql"), "utf8")
    .replace(/CREATE EXTENSION IF NOT EXISTS "pgcrypto";/gi, "")
    .replace(/CREATE EXTENSION IF NOT EXISTS pg_trgm;/gi, "")
    .replace(/CREATE INDEX IF NOT EXISTS \S+\s+ON public\.profiles USING gin \([^)]+gin_trgm_ops\);/gi, "");
  const m0020Sql = fs.readFileSync(path.resolve("sql/0020_remaining_modules.sql"), "utf8");
  await db.exec(baselineSql);
  // Also apply 0020 twice to verify idempotency
  await db.exec(m0020Sql);
  await db.exec(m0020Sql);

  const userId = randomUUID();
  const adminId = randomUUID();
  await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'u@test.local'), ($2, 'a@test.local')`, [userId, adminId]);
  await db.query(`INSERT INTO public.profiles (id, email, display_name, unique_user_id, referral_code, status) VALUES ($1, 'u@test.local', 'User', 'UID100001', 'NSP-U1', 'active'), ($2, 'a@test.local', 'Admin', 'UID100002', 'NSP-A1', 'active') ON CONFLICT (id) DO NOTHING`, [userId, adminId]);

  // 1. Atomic primary wallet switch
  const w1 = randomUUID();
  const w2 = randomUUID();
  await db.query(
    `INSERT INTO public.wallets (id, user_id, address, chain_id, is_primary) VALUES ($1, $3, '0x1111111111111111111111111111111111111111', 97, true), ($2, $3, '0x2222222222222222222222222222222222222222', 97, false)`,
    [w1, w2, userId]
  );
  await db.query(`SELECT public.switch_primary_wallet($1, $2)`, [userId, w2]);
  const walletsRes = await db.query(`SELECT id, is_primary FROM public.wallets WHERE user_id = $1 ORDER BY address`, [userId]);
  assert.equal(walletsRes.rows[0].is_primary, false);
  assert.equal(walletsRes.rows[1].is_primary, true);

  await assert.rejects(
    () => db.query(`SELECT public.switch_primary_wallet($1, $2)`, [userId, randomUUID()]),
    /WALLET_NOT_FOUND/
  );

  // 2. Membership upgrade review RPC
  const tierId = (await db.query(`SELECT id FROM public.membership_tiers ORDER BY min_tokens ASC LIMIT 1`)).rows[0].id;
  const reqId = randomUUID();
  await db.query(
    `INSERT INTO public.membership_upgrade_requests (id, user_id, requested_tier_id, status) VALUES ($1, $2, $3, 'pending')`,
    [reqId, userId, tierId]
  );
  await db.query(`SELECT public.admin_review_membership_upgrade($1, $2, 'approved', 'Verified staking')`, [reqId, adminId]);
  const histRes = await db.query(`SELECT tier_id, source FROM public.membership_history WHERE user_id = $1`, [userId]);
  assert.equal(histRes.rows.length, 1);
  assert.equal(histRes.rows[0].source, "upgrade_request");

  await assert.rejects(
    () => db.query(`SELECT public.admin_review_membership_upgrade($1, $2, 'rejected', 'dup')`, [reqId, adminId]),
    /UPGRADE_ALREADY_REVIEWED/
  );

  // 3. Donation review RPC
  const donId = randomUUID();
  await db.query(
    `INSERT INTO public.donations (id, user_id, beneficiary_name, amount, currency) VALUES ($1, $2, 'Clean Water Fund', '50', 'TOKEN')`,
    [donId, userId]
  );
  const donRes = await db.query(`SELECT receipt_number, payment_status FROM public.admin_review_donation($1, $2, 'verified', 'Checked')`, [donId, adminId]);
  assert.equal(donRes.rows[0].payment_status, "verified");
  assert.match(donRes.rows[0].receipt_number, /^DON-\d{8}-[A-F0-9]{8}$/);

  // 4. Reward review RPC
  const rewId = randomUUID();
  await db.query(
    `INSERT INTO public.rewards (id, user_id, source, amount, symbol, status) VALUES ($1, $2, 'bonus', '15', 'TOKEN', 'pending')`,
    [rewId, userId]
  );
  const rewRes = await db.query(`SELECT status FROM public.admin_review_reward($1, $2, 'claimable', 'Approved grant')`, [rewId, adminId]);
  assert.equal(rewRes.rows[0].status, "claimable");

  // 5. Authenticated role cannot call admin RPCs
  const privRes = await db.query(
    `SELECT has_function_privilege('authenticated', 'public.admin_review_membership_upgrade(uuid, uuid, text, text)', 'EXECUTE') AS can_exec`
  );
  assert.equal(privRes.rows[0].can_exec, false);
});

test("User & Admin API routes for membership requests, donations, rewards, and referrals", async () => {
  // User: membership requests & beneficiaries
  currentRole = "user";
  currentIsAdmin = false;
  const reqRes = await api("/api/user/membership/requests");
  assert.equal(reqRes.status, 200);
  assert.equal(reqRes.body.ok, true);

  const benRes = await api("/api/user/donations/beneficiaries");
  assert.equal(benRes.status, 200);
  assert.equal(benRes.body.ok, true);

  // Moderator: allowed on referrals read, blocked on privileged membership/donations/rewards
  currentRole = "moderator";
  currentIsAdmin = false;
  assert.equal((await api("/api/admin/referrals")).status, 200);
  assert.equal((await api("/api/admin/membership/requests")).status, 403);
  assert.equal((await api("/api/admin/donations")).status, 403);
  assert.equal((await api("/api/admin/rewards")).status, 403);

  // Admin: full access
  currentRole = "admin";
  currentIsAdmin = true;
  assert.equal((await api("/api/admin/membership/requests")).status, 200);
  assert.equal((await api("/api/admin/donations")).status, 200);
  assert.equal((await api("/api/admin/rewards")).status, 200);
  assert.equal((await api("/api/admin/referrals")).status, 200);

  const rid = randomUUID();
  rpcHandler = (name) => {
    if (name === "admin_review_membership_upgrade") return { data: { id: rid, status: "approved" }, error: null };
    if (name === "admin_review_donation") return { data: { id: rid, payment_status: "verified" }, error: null };
    if (name === "admin_review_reward") return { data: { id: rid, status: "claimable" }, error: null };
    return { data: null, error: null };
  };

  const revMem = await api(`/api/admin/membership/requests/${rid}/review`, "PATCH", { decision: "approved", notes: "ok" });
  assert.equal(revMem.status, 200);
  assert.equal(revMem.body.request.status, "approved");

  const revDon = await api(`/api/admin/donations/${rid}/review`, "PATCH", { status: "verified", notes: "ok" });
  assert.equal(revDon.status, 200);
  assert.equal(revDon.body.donation.payment_status, "verified");

  const revRew = await api(`/api/admin/rewards/${rid}/review`, "PATCH", { decision: "claimable", notes: "ok" });
  assert.equal(revRew.status, 200);
  assert.equal(revRew.body.reward.status, "claimable");
});
