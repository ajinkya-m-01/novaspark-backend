import test, { after, before } from "node:test";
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

let pg;
let server;
let base;
const origSupabase = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
};

const USER_ID = randomUUID();
const ADMIN_ID = randomUUID();
const MOD_ID = randomUUID();
const POOL_ID = randomUUID();

const db = {
  profiles: [
    { id: USER_ID, email: "user@example.com", status: "active", is_admin: false, role: "user" },
    { id: ADMIN_ID, email: "admin@example.com", status: "active", is_admin: true, role: "admin" },
    { id: MOD_ID, email: "mod@example.com", status: "active", is_admin: false, role: "moderator" },
  ],
  reward_pools: [
    { id: POOL_ID, name: "Product Revenue Pool", source_type: "product_revenue", symbol: "TOKEN", total_funded: "500", reserved_amount: "100", claimed_amount: "50", available_amount: "350", is_active: true, yield_distribution_enabled: false },
  ],
  reward_pool_transactions: [],
  financial_controls: [
    { id: 1, rewards_paused: false, withdrawals_paused: false, upgrades_paused: false, yield_distribution_enabled: false },
  ],
  rewards: [
    { id: randomUUID(), user_id: USER_ID, amount: "25", symbol: "TOKEN", source: "bonus", status: "claimable", pool_id: POOL_ID, created_at: new Date().toISOString() },
  ],
  ledger_entries: [
    { id: randomUUID(), user_id: USER_ID, amount: "50", symbol: "TOKEN", type: "reward", ref_type: "reward_claim", ref_id: "r0" },
  ],
  admin_audit_log: [],
};

function makeChain(table) {
  const ops = [];
  const exec = () => {
    const rows = (db[table] ||= []);
    const updateOp = ops.find(([op]) => op === "update");
    if (updateOp) {
      const patch = updateOp[1][0];
      const matches = rows.filter((row) =>
        ops.every(([op, args]) => (op === "eq" ? row[args[0]] === args[1] : true))
      );
      if (matches[0]) Object.assign(matches[0], patch);
      return { data: matches[0] ?? null, error: null };
    }
    const filtered = rows.filter((row) =>
      ops.every(([op, args]) => (op === "eq" ? row[args[0]] === args[1] : true))
    );
    const isSingle = ops.some(([op]) => op === "single" || op === "maybeSingle");
    return {
      data: isSingle ? filtered[0] ?? null : filtered,
      count: filtered.length,
      error: null,
    };
  };
  const chain = new Proxy(
    {},
    {
      get: (_, prop) =>
        prop === "then"
          ? (res, rej) => Promise.resolve().then(exec).then(res, rej)
          : (...args) => (ops.push([prop, args]), chain),
    }
  );
  return chain;
}

before(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb);
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$ SELECT NULL::uuid; $$ LANGUAGE sql STABLE;
    DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  `);
  const baseline = fs
    .readFileSync(path.resolve("sql/BASELINE.sql"), "utf8")
    .replace(/CREATE EXTENSION IF NOT EXISTS[^;]*;/gi, "")
    .replace(/CREATE INDEX IF NOT EXISTS \S+\s+ON public\.profiles USING gin \([^)]+gin_trgm_ops\);/gi, "");
  await pg.exec(baseline);

  supabase.from = (t) => makeChain(t);
  supabase.auth.getUser = async (token) => {
    if (token === "user-token") return { data: { user: { id: USER_ID, email: "user@example.com" } }, error: null };
    if (token === "admin-token") return { data: { user: { id: ADMIN_ID, email: "admin@example.com" } }, error: null };
    if (token === "mod-token") return { data: { user: { id: MOD_ID, email: "mod@example.com" } }, error: null };
    return { data: { user: null }, error: { message: "invalid" } };
  };
  supabase.rpc = async (fn, args) => {
    if (fn === "admin_allocate_pool_reward") {
      if (Number(args.p_amount) > 350) {
        return { data: null, error: { code: "P0001", message: "INSUFFICIENT_POOL_RESERVES" } };
      }
      return { data: { id: randomUUID(), user_id: args.p_user_id, amount: args.p_amount, status: "claimable" }, error: null };
    }
    if (fn === "claim_pool_reward") {
      return { data: { id: args.p_reward_id, user_id: args.p_user_id, status: "claimed" }, error: null };
    }
    return { data: null, error: null };
  };

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(supabase, origSupabase);
  if (pg) await pg.close();
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("SQL PGlite: reward pool solvency, idempotency, claim to ledger, and emergency pause", async () => {
  await pg.query("INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4) ON CONFLICT DO NOTHING", [
    USER_ID,
    "u@example.com",
    ADMIN_ID,
    "a@example.com",
  ]);
  await pg.query(
    "INSERT INTO public.profiles (id, email, referral_code, unique_user_id, is_admin, role) VALUES ($1, $2, $3, $4, false, 'user'), ($5, $6, $7, $8, true, 'admin') ON CONFLICT DO NOTHING",
    [USER_ID, "u@example.com", "NSP-UFIN", "UID500001", ADMIN_ID, "a@example.com", "NSP-AFIN", "UID500002"]
  );

  const poolRow = (await pg.query("SELECT id FROM public.reward_pools LIMIT 1")).rows[0];
  assert.ok(poolRow?.id);

  // Fund pool with 100 tokens (idempotent on key)
  await pg.query("SELECT * FROM public.admin_fund_reward_pool($1, $2, 100, 'INV-001', 'idem-fund-1', 'Q4 revenue')", [
    ADMIN_ID,
    poolRow.id,
  ]);
  const idemPool = await pg.query(
    "SELECT * FROM public.admin_fund_reward_pool($1, $2, 100, 'INV-001', 'idem-fund-1', 'Q4 revenue')",
    [ADMIN_ID, poolRow.id]
  );
  assert.equal(Number(idemPool.rows[0].total_funded), 100);

  // Insufficient reserve check (trying to allocate 150 from 100 pool fails)
  await assert.rejects(
    pg.query("SELECT * FROM public.admin_allocate_pool_reward($1, $2, $3, 150, 'bonus', 'idem-alloc-fail', 'Too big')", [
      ADMIN_ID,
      poolRow.id,
      USER_ID,
    ]),
    /INSUFFICIENT_POOL_RESERVES/
  );

  // Valid allocation of 40 tokens
  const alloc = await pg.query(
    "SELECT * FROM public.admin_allocate_pool_reward($1, $2, $3, 40, 'bonus', 'idem-alloc-1', 'Product bonus')",
    [ADMIN_ID, poolRow.id, USER_ID]
  );
  const rewardId = alloc.rows[0].id;

  // Claim moves 40 from reserved to claimed and credits ledger_entries
  const claimed = await pg.query("SELECT * FROM public.claim_pool_reward($1, $2)", [USER_ID, rewardId]);
  assert.equal(claimed.rows[0].status, "claimed");

  // Duplicate claim rejected
  await assert.rejects(
    pg.query("SELECT * FROM public.claim_pool_reward($1, $2)", [USER_ID, rewardId]),
    /REWARD_NOT_CLAIMABLE/
  );

  const ledger = await pg.query("SELECT amount::text, type FROM public.ledger_entries WHERE user_id = $1 AND ref_id = $2", [
    USER_ID,
    rewardId,
  ]);
  assert.equal(ledger.rows.length, 1);
  assert.equal(Number(ledger.rows[0].amount), 40);
  assert.equal(ledger.rows[0].type, "reward");

  // Emergency pause blocks new allocations
  await pg.query("UPDATE public.financial_controls SET rewards_paused = true WHERE id = 1");
  await assert.rejects(
    pg.query("SELECT * FROM public.admin_allocate_pool_reward($1, $2, $3, 10, 'bonus', 'idem-paused', 'Paused')", [
      ADMIN_ID,
      poolRow.id,
      USER_ID,
    ]),
    /REWARDS_PAUSED/
  );
});

test("API: Admin reward allocation solvency, controls RBAC, reconciliation, and user claim", async () => {
  // Moderator blocked from pool funding, allocation, and emergency controls
  const modFund = await fetch(`${base}/api/admin/rewards/pools/fund`, {
    method: "POST",
    headers: { authorization: "Bearer mod-token", "content-type": "application/json" },
    body: JSON.stringify({ poolId: POOL_ID, amount: "100", referenceId: "INV-2" }),
  });
  assert.equal(modFund.status, 403);

  const modCtrl = await fetch(`${base}/api/admin/rewards/controls`, {
    method: "PATCH",
    headers: { authorization: "Bearer mod-token", "content-type": "application/json" },
    body: JSON.stringify({ rewards_paused: true }),
  });
  assert.equal(modCtrl.status, 403);

  // Admin allocation exceeding reserves -> 400
  const overAlloc = await fetch(`${base}/api/admin/rewards/allocate`, {
    method: "POST",
    headers: { authorization: "Bearer admin-token", "content-type": "application/json" },
    body: JSON.stringify({ poolId: POOL_ID, userId: USER_ID, amount: "999", source: "bonus" }),
  });
  assert.equal(overAlloc.status, 400);

  // Admin reconciliation endpoint
  const recon = await fetch(`${base}/api/admin/rewards/reconciliation`, {
    headers: { authorization: "Bearer admin-token" },
  });
  assert.equal(recon.status, 200);
  const reconBody = await recon.json();
  assert.equal(reconBody.reconciliation.totalPoolAvailable, "350.0000");

  // User claim endpoint
  const claimRes = await fetch(`${base}/api/user/rewards/${db.rewards[0].id}/claim`, {
    method: "POST",
    headers: { authorization: "Bearer user-token" },
  });
  assert.equal(claimRes.status, 200);
  const claimBody = await claimRes.json();
  assert.equal(claimBody.reward.status, "claimed");
});
