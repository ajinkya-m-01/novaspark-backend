// Offline mocked & PGlite tests for pagination, SQL aggregate RPCs, BigInt money sums, and cleanup.
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import app from "../src/app.js";
import { supabase } from "../src/supabase.js";
import { runCleanup, startCleanupJob } from "../src/jobs/cleanup.js";
import { decimal, units } from "../src/lib/amounts.js";

let server, base, uid, isAdmin, resolveQuery, rpcHandler, calls;
const orig = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
};

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;

  supabase.auth.getUser = async () => ({
    data: { user: { id: uid, email: "tester@example.com" } },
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
                    calls.push({ table, ops });
                    if (
                      table === "profiles" &&
                      ops.some(([k, v]) => k === "select" && typeof v[0] === "string" && v[0].startsWith("status, is_admin"))
                    ) {
                      return {
                        data: { status: "active", is_admin: isAdmin, role: isAdmin ? "admin" : "user" },
                        error: null,
                      };
                    }
                    return resolveQuery(table, ops);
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

  supabase.rpc = async (name, args) => {
    calls.push({ rpc: name, args });
    return rpcHandler(name, args);
  };
});

after(async () => {
  supabase.from = orig.from;
  supabase.rpc = orig.rpc;
  supabase.auth.getUser = orig.getUser;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  uid = randomUUID();
  isAdmin = false;
  calls = [];
  resolveQuery = () => ({ data: [], count: 0, error: null });
  rpcHandler = () => ({ data: {}, error: null });
});

async function getJson(path) {
  const res = await fetch(`${base}${path}`, {
    headers: { Authorization: "Bearer test-token" },
  });
  return { status: res.status, body: await res.json() };
}

test("GET /api/user/notifications paginates with page & limit and returns pagination metadata", async () => {
  resolveQuery = () => ({
    data: [{ id: "n1", title: "Hi", message: "Msg", type: "info", read: false, created_at: "2026-01-01T00:00:00Z" }],
    count: 23,
    error: null,
  });

  const r = await getJson("/api/user/notifications?page=2&limit=5");
  assert.equal(r.status, 200);
  assert.equal(r.body.notifications.length, 1);
  assert.deepEqual(r.body.pagination, { page: 2, limit: 5, total: 23, totalPages: 5 });

  const qCall = calls.find((c) => c.table === "notifications");
  assert.deepEqual(qCall.ops.find(([k]) => k === "range")[1], [5, 9]);

  const bad = await getJson("/api/user/notifications?page=0&limit=500");
  assert.equal(bad.status, 400);
});

test("GET /api/user/rewards paginates and uses SQL summary RPC with BigInt precision", async () => {
  resolveQuery = () => ({
    data: [{ id: "r1", amount: "100.5", status: "claimable" }],
    count: 42,
    error: null,
  });
  rpcHandler = (name) => {
    if (name === "get_user_rewards_summary") {
      return {
        data: {
          total_earned: "9007199254740993.12345",
          claimable: "123456.78909",
          claimed: "8000000.00000",
        },
        error: null,
      };
    }
    return { data: {}, error: null };
  };

  const r = await getJson("/api/user/rewards?page=3&limit=10");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.pagination, { page: 3, limit: 10, total: 42, totalPages: 5 });
  assert.equal(r.body.summary.totalEarned, "9007199254740993.1234");
  assert.equal(r.body.summary.claimable, "123456.7890");
  assert.equal(r.body.summary.claimed, "8000000.0000");

  const qCall = calls.find((c) => c.table === "rewards");
  assert.deepEqual(qCall.ops.find(([k]) => k === "range")[1], [20, 29]);
});

test("GET /api/user/staking uses get_staking_summary RPC instead of full-table read", async () => {
  rpcHandler = (name) => {
    if (name === "get_staking_summary") {
      return {
        data: {
          total_pool_staked: "9876543210987654.5000",
          user_total_staked: "500.2500",
          user_active_positions: 2,
          user_total_earned: "12.3456",
          user_pending_rewards: "3.2100",
        },
        error: null,
      };
    }
    return { data: {}, error: null };
  };

  const r = await getJson("/api/user/staking");
  assert.equal(r.status, 200);
  assert.equal(r.body.totalPoolStaked, "9876543210987654.5000");
  assert.equal(r.body.summary.totalStaked, "500.2500");
  assert.equal(r.body.summary.activePositions, 2);
  assert.equal(r.body.summary.totalEarned, "12.3456");
  assert.equal(r.body.summary.pendingRewards, "3.2100");
  assert.equal(calls.filter((c) => c.table === "staking_positions").length, 1);
  assert.ok(calls.some((c) => c.rpc === "get_staking_summary"));
});

test("GET /api/user/staking/positions paginates and filters by status", async () => {
  resolveQuery = () => ({ data: [{ id: "p1", status: "active" }], count: 15, error: null });
  const r = await getJson("/api/user/staking/positions?status=active&page=2&limit=5");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.pagination, { page: 2, limit: 5, total: 15, totalPages: 3 });

  const qCall = calls.find((c) => c.table === "staking_positions");
  assert.deepEqual(qCall.ops.find(([k]) => k === "range")[1], [5, 9]);
  assert.ok(qCall.ops.some(([k, v]) => k === "eq" && v[0] === "status" && v[1] === "active"));
});

test("GET /api/user/dashboard uses get_user_dashboard_stats RPC with BigInt formatting", async () => {
  rpcHandler = (name) => {
    if (name === "get_user_dashboard_stats") {
      return {
        data: {
          staked_balance: "1234.56789",
          active_positions: 3,
          claimable_rewards: "99.9999",
          referrals_total: 10,
          referrals_verified: 7,
          unread_notifications: 4,
        },
        error: null,
      };
    }
    return { data: null, error: null };
  };

  const r = await getJson("/api/user/dashboard");
  assert.equal(r.status, 200);
  assert.equal(r.body.dashboard.stakedBalance, "1234.5678");
  assert.equal(r.body.dashboard.claimableRewards, "99.9999");
  assert.deepEqual(r.body.dashboard.referrals, { total: 10, verified: 7, pending: 3 });
  assert.equal(r.body.dashboard.unreadNotifications, 4);
});

test("GET /api/admin/reports paginates rows and uses SQL aggregate RPCs with BigInt sums", async () => {
  isAdmin = true;
  resolveQuery = () => ({
    data: [{ id: "tx1", created_at: "2026-01-01T00:00:00Z", type: "buy", status: "confirmed", usd_value: "100.00" }],
    count: 120,
    error: null,
  });
  rpcHandler = (name) => {
    if (name === "admin_report_transactions") {
      return {
        data: {
          total: 120,
          totalVolumeUsd: "9007199254740993.55",
          byType: { buy: 120 },
          byStatus: { confirmed: 120 },
          volumeByDay: [{ date: "2026-01-01", count: 120 }],
        },
        error: null,
      };
    }
    return { data: {}, error: null };
  };

  const r = await getJson("/api/admin/reports?type=transactions&page=2&limit=25");
  assert.equal(r.status, 200);
  assert.equal(r.body.report.total, 120);
  assert.equal(r.body.report.totalVolumeUsd, "9007199254740993.55");
  assert.deepEqual(r.body.report.pagination, { page: 2, limit: 25, total: 120, totalPages: 5 });

  const qCall = calls.find((c) => c.table === "transactions");
  assert.deepEqual(qCall.ops.find(([k]) => k === "range")[1], [25, 49]);
});

test("amounts.js handles null, negative, and 18-decimal precision without JS Number", () => {
  assert.equal(units(null), 0n);
  assert.equal(units(undefined), 0n);
  assert.equal(units("-12.3456"), -12345600000000000000n);
  assert.equal(decimal(units("9007199254740993.12345"), 4), "9007199254740993.1234");
  assert.equal(decimal(units("-0.5"), 2), "-0.50");
});

test("Cleanup job: runCleanup calls RPC and startCleanupJob respects enabled flag and stop()", async () => {
  let rpcCount = 0;
  const mockSupabase = {
    rpc: async (name) => {
      assert.equal(name, "cleanup_expired_tokens");
      rpcCount += 1;
      return { data: { email_otps_deleted: 2, auth_nonces_deleted: 3 }, error: null };
    },
  };

  const disabled = startCleanupJob({ enabled: false, intervalMs: 10, supabaseClient: mockSupabase });
  await new Promise((r) => setTimeout(r, 30));
  disabled.stop();
  assert.equal(rpcCount, 0);

  const res = await runCleanup({ supabaseClient: mockSupabase });
  assert.deepEqual(res, { ok: true, email_otps_deleted: 2, auth_nonces_deleted: 3 });

  const enabled = startCleanupJob({ enabled: true, intervalMs: 15, supabaseClient: mockSupabase });
  await new Promise((r) => setTimeout(r, 40));
  enabled.stop();
  assert.ok(rpcCount >= 2);
});

test("SQL 0015 cleanup functions delete only expired email_otps and auth_nonces in PGlite", async () => {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE public.email_otps (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), destination text, code_hash text, type text, expires_at timestamptz NOT NULL);
    CREATE TABLE public.auth_nonces (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), address text, nonce text, expires_at timestamptz NOT NULL);
    INSERT INTO public.email_otps (destination, code_hash, type, expires_at) VALUES
      ('a@example.com', 'h1', 'registration', now() - interval '1 hour'),
      ('b@example.com', 'h2', 'registration', now() + interval '1 hour');
    INSERT INTO public.auth_nonces (address, nonce, expires_at) VALUES
      ('0x1', 'n1', now() - interval '5 minutes'),
      ('0x2', 'n2', now() + interval '5 minutes');
  `);

  const sql = await readFile(new URL("../sql/0015_cleanup_functions.sql", import.meta.url), "utf8");
  await db.exec(sql);
  await db.exec(sql); // idempotent

  const priv = await db.query(
    "SELECT has_function_privilege('authenticated', 'cleanup_expired_tokens()', 'EXECUTE') AS allowed"
  );
  assert.equal(priv.rows[0].allowed, false);

  const res = await db.query("SELECT public.cleanup_expired_tokens() AS result");
  assert.deepEqual(res.rows[0].result, { email_otps_deleted: 1, auth_nonces_deleted: 1 });
  assert.equal((await db.query("SELECT count(*)::int AS c FROM public.email_otps")).rows[0].c, 1);
  assert.equal((await db.query("SELECT count(*)::int AS c FROM public.auth_nonces")).rows[0].c, 1);

  await db.close();
});
