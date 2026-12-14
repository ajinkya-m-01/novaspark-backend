import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import app from "../src/app.js";
import { supabase } from "../src/supabase.js";

let server, base, currentUid, currentRole, currentIsAdmin, currentStatus, rpcHandler, queryHandler;

const original = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
};

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;

  supabase.auth.getUser = async () => ({
    data: { user: { id: currentUid, email: `${currentRole}@example.com` } },
  });

  supabase.from = (table) => {
    const ops = [];
    const q = new Proxy(
      {},
      {
        get: (_, name) =>
          name === "then"
            ? (yes, no) =>
                Promise.resolve()
                  .then(() => {
                    if (table === "profiles" && ops.some(([k, v]) => k === "select" && String(v[0]).startsWith("status, is_admin"))) {
                      return { data: { status: currentStatus, is_admin: currentIsAdmin, role: currentRole }, error: null };
                    }
                    return queryHandler(table, ops);
                  })
                  .then(yes, no)
            : (...args) => {
                ops.push([name, args]);
                return q;
              },
      }
    );
    return q;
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
  currentRole = "moderator";
  currentIsAdmin = false;
  currentStatus = "active";
  queryHandler = () => ({ data: [], count: 0, error: null });
  rpcHandler = () => ({ data: {}, error: null });
});

async function api(path, method = "GET", body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: "Bearer test-token",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test("MODERATOR RBAC: allowed on scoped routes, blocked (403) on privileged routes", async () => {
  currentRole = "moderator";
  currentIsAdmin = false;

  // Allowed moderator endpoints
  assert.equal((await api("/api/admin/dashboard")).status, 200);
  assert.equal((await api("/api/admin/users")).status, 200);
  assert.equal((await api("/api/admin/kyc")).status, 200);
  assert.equal((await api("/api/admin/support/tickets")).status, 200);
  assert.equal((await api("/api/admin/content/platform")).status, 200);
  assert.equal((await api("/api/admin/audit-log")).status, 200);

  // Blocked admin-only endpoints
  const targetId = randomUUID();
  assert.equal((await api("/api/admin/withdrawals")).status, 403);
  assert.equal((await api("/api/admin/presale/rounds")).status, 403);
  assert.equal((await api("/api/admin/staking/config")).status, 403);
  assert.equal((await api("/api/admin/reports?type=users")).status, 403);
  assert.equal((await api("/api/admin/reports/reconcile-supply", "POST", {})).status, 403);
  assert.equal((await api(`/api/admin/users/${targetId}/ledger`, "POST", { amount: "10", note: "test" })).status, 403);
  assert.equal((await api(`/api/admin/users/${targetId}/role`, "PATCH", { role: "admin" })).status, 403);
  assert.equal((await api(`/api/admin/users/${targetId}/status`, "PATCH", { status: "suspended", reason: "test" })).status, 403);

  // Regular user is blocked everywhere
  currentRole = "user";
  assert.equal((await api("/api/admin/dashboard")).status, 403);
  assert.equal((await api("/api/admin/kyc")).status, 403);
});

test("ADMIN REPORTS: reconcile-supply calls admin_reconcile_token_supply", async () => {
  currentRole = "admin";
  currentIsAdmin = true;
  let calledWith = null;
  rpcHandler = (name, args) => {
    if (name === "admin_reconcile_token_supply") {
      calledWith = args;
      return { data: { id: randomUUID(), symbol: "TOKEN", discrepancy: "0" }, error: null };
    }
    return { data: null, error: null };
  };

  const r = await api("/api/admin/reports/reconcile-supply", "POST", {
    symbol: "TOKEN",
    totalSupply: "10000000",
    notes: "QA check",
  });
  assert.equal(r.status, 201);
  assert.equal(calledWith.p_symbol, "TOKEN");
  assert.equal(calledWith.p_total_supply, "10000000");
});

test("USER WALLET & DONATIONS: primary wallet ownership and donation receipt ownership", async () => {
  currentRole = "user";
  currentIsAdmin = false;
  const walletId = randomUUID();
  queryHandler = () => ({ data: null, error: null });
  rpcHandler = (name) => {
    if (name === "switch_primary_wallet") {
      return { data: null, error: { code: "P0002", message: "WALLET_NOT_FOUND" } };
    }
    return { data: null, error: null };
  };

  const notOwned = await api(`/api/user/wallets/${walletId}/primary`, "PATCH", {});
  assert.equal(notOwned.status, 404);

  const missingReceipt = await api(`/api/user/donations/${randomUUID()}/receipt`);
  assert.equal(missingReceipt.status, 404);
});

test("SQL BASELINE.sql: fresh database migration succeeds and passes key checks", async () => {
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
      SELECT NULLIF(current_setting('app.uid', true), '')::uuid;
    $$;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;
  `);

  const rawBaselineSql = await readFile(new URL("../sql/BASELINE.sql", import.meta.url), "utf8");
  const baselineSql = rawBaselineSql
    .replace(/CREATE EXTENSION IF NOT EXISTS "pgcrypto";/gi, "")
    .replace(/CREATE EXTENSION IF NOT EXISTS pg_trgm;/gi, "")
    .replace(/CREATE INDEX IF NOT EXISTS \S+\s+ON public\.profiles USING gin \([^)]+gin_trgm_ops\);/gi, "");
  await db.exec(baselineSql);
  // Idempotency: running BASELINE.sql a second time must succeed
  await db.exec(baselineSql);

  const tablesRes = await db.query(`
    SELECT count(*)::int AS cnt
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name IN (
        'profiles', 'wallets', 'email_otps', 'ledger_entries',
        'membership_history', 'payment_verifications', 'membership_upgrade_requests',
        'donations', 'token_supply_snapshots'
      )
  `);
  assert.equal(tablesRes.rows[0].cnt, 9);
  await db.close();
});
