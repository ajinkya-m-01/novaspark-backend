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

const ROOT_ID = randomUUID();
const ADMIN_ID = randomUUID();
const MOD_ID = randomUUID();
const MEMBER_1 = randomUUID();
const MEMBER_2 = randomUUID();
const MEMBER_3 = randomUUID();
const RULE_ID = randomUUID();

const db = {
  profiles: [
    { id: ROOT_ID, email: "root@example.com", display_name: "Root User", unique_user_id: "UID200001", kyc_status: "approved", status: "active", is_admin: false, role: "user", referral_code: "NSP-ROOT" },
    { id: ADMIN_ID, email: "admin@example.com", display_name: "Admin User", unique_user_id: "UID200002", kyc_status: "approved", status: "active", is_admin: true, role: "admin", referral_code: "NSP-ADMIN" },
    { id: MOD_ID, email: "mod@example.com", display_name: "Mod User", unique_user_id: "UID200003", kyc_status: "approved", status: "active", is_admin: false, role: "moderator", referral_code: "NSP-MOD" },
    { id: MEMBER_1, email: "m1@example.com", display_name: "Member One", unique_user_id: "UID200004", kyc_status: "approved", status: "active", is_admin: false, role: "user", referral_code: "NSP-M1" },
    { id: MEMBER_2, email: "m2@example.com", display_name: "Member Two", unique_user_id: "UID200005", kyc_status: "pending", status: "active", is_admin: false, role: "user", referral_code: "NSP-M2" },
  ],
  seven_level_definitions: [
    { level: 1, name: "Level 1", max_members: 2, proposed_fee_usd: "25.00", compensation_enabled: false, review_status: "blocked_pending_legal_and_math_review" },
    { level: 2, name: "Level 2", max_members: 4, proposed_fee_usd: "20.00", compensation_enabled: false, review_status: "blocked_pending_legal_and_math_review" },
    { level: 3, name: "Level 3", max_members: 8, proposed_fee_usd: "35.00", compensation_enabled: false, review_status: "blocked_pending_legal_and_math_review" },
    { level: 4, name: "Level 4", max_members: 16, proposed_fee_usd: "70.00", compensation_enabled: false, review_status: "blocked_pending_legal_and_math_review" },
    { level: 5, name: "Level 5", max_members: 32, proposed_fee_usd: "300.00", compensation_enabled: false, review_status: "blocked_pending_legal_and_math_review" },
    { level: 6, name: "Level 6", max_members: 64, proposed_fee_usd: "1500.00", compensation_enabled: false, review_status: "blocked_pending_legal_and_math_review" },
    { level: 7, name: "Level 7", max_members: 128, proposed_fee_usd: "6000.00", compensation_enabled: false, review_status: "blocked_pending_legal_and_math_review" },
  ],
  seven_level_rule_reviews: [
    { id: RULE_ID, rule_version: "pdf-2026-12-13", issue_key: "level_6_allocation_mismatch", title: "Level 6 mismatch", description: "96k vs 97k", status: "blocked", resolution_notes: null },
  ],
  team_hierarchy_nodes: [
    { id: randomUUID(), root_user_id: ROOT_ID, member_user_id: MEMBER_1, parent_user_id: ROOT_ID, level: 1, position_index: 1, relationship_type: "direct", created_at: new Date().toISOString() },
    { id: randomUUID(), root_user_id: ROOT_ID, member_user_id: MEMBER_2, parent_user_id: MEMBER_1, level: 2, position_index: 1, relationship_type: "indirect", created_at: new Date().toISOString() },
  ],
  membership_tiers: [
    { id: randomUUID(), name: "Bronze", min_tokens: "100", reward_bonus_bps: 0, color: "amber", icon: "award", benefits: [] },
  ],
  staking_positions: [],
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
    const insertOp = ops.find(([op]) => op === "insert");
    if (insertOp) {
      const item = { id: randomUUID(), ...insertOp[1][0] };
      rows.push(item);
      return { data: item, error: null };
    }
    const filtered = rows.filter((row) =>
      ops.every(([op, args]) => {
        if (op === "eq") return row[args[0]] === args[1];
        if (op === "in") return Array.isArray(args[1]) && args[1].includes(row[args[0]]);
        return true;
      })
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
  // 1. Initialize PGlite with BASELINE.sql (includes 0022_seven_level_hierarchy)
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

  // 2. Setup Express API mocks
  supabase.from = (t) => makeChain(t);
  supabase.auth.getUser = async (token) => {
    if (token === "root-token") return { data: { user: { id: ROOT_ID, email: "root@example.com" } }, error: null };
    if (token === "admin-token") return { data: { user: { id: ADMIN_ID, email: "admin@example.com" } }, error: null };
    if (token === "mod-token") return { data: { user: { id: MOD_ID, email: "mod@example.com" } }, error: null };
    return { data: { user: null }, error: { message: "invalid" } };
  };
  supabase.rpc = async (fn, args) => {
    if (fn === "place_team_hierarchy_node") {
      return {
        data: {
          id: randomUUID(),
          root_user_id: args.p_root_user_id,
          member_user_id: args.p_member_user_id,
          parent_user_id: args.p_parent_user_id ?? args.p_root_user_id,
          level: 1,
          position_index: 2,
          relationship_type: "direct",
        },
        error: null,
      };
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

test("SQL PGlite: 7-level definitions (2..128, total 254), 11 rule reviews, and place_team_hierarchy_node invariants", async () => {
  const defs = await pg.query("SELECT level, max_members, compensation_enabled FROM public.seven_level_definitions ORDER BY level");
  assert.equal(defs.rows.length, 7);
  assert.deepEqual(
    defs.rows.map((r) => r.max_members),
    [2, 4, 8, 16, 32, 64, 128]
  );
  assert.equal(defs.rows.reduce((s, r) => s + r.max_members, 0), 254);
  assert.ok(defs.rows.every((r) => r.compensation_enabled === false));

  const rules = await pg.query("SELECT count(*)::int AS c FROM public.seven_level_rule_reviews");
  assert.equal(rules.rows[0].c, 11);

  // Seed users in auth.users + profiles
  const ids = [ROOT_ID, MEMBER_1, MEMBER_2, MEMBER_3];
  for (let i = 0; i < ids.length; i++) {
    await pg.query("INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING", [ids[i], `u${i}@example.com`]);
    await pg.query(
      "INSERT INTO public.profiles (id, email, referral_code, unique_user_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
      [ids[i], `u${i}@example.com`, `NSP-${i}AAA`, `UID30000${i}`]
    );
  }

  // Self-referral rejected
  await assert.rejects(
    pg.query("SELECT * FROM public.place_team_hierarchy_node($1, $1, NULL, $1)", [ROOT_ID]),
    /SELF_REFERRAL_NOT_ALLOWED/
  );

  // Place MEMBER_1 & MEMBER_2 at Level 1 (2-wide)
  const n1 = await pg.query("SELECT * FROM public.place_team_hierarchy_node($1, $2, NULL, $1)", [ROOT_ID, MEMBER_1]);
  assert.equal(n1.rows[0].level, 1);
  assert.equal(n1.rows[0].position_index, 1);

  // Duplicate member rejected
  await assert.rejects(
    pg.query("SELECT * FROM public.place_team_hierarchy_node($1, $2, NULL, $1)", [ROOT_ID, MEMBER_1]),
    /DUPLICATE_TEAM_MEMBER/
  );

  // Circular hierarchy rejected (MEMBER_1 cannot add ROOT_ID as child)
  await assert.rejects(
    pg.query("SELECT * FROM public.place_team_hierarchy_node($1, $2, NULL, $1)", [MEMBER_1, ROOT_ID]),
    /CIRCULAR_HIERARCHY_NOT_ALLOWED/
  );

  const n2 = await pg.query("SELECT * FROM public.place_team_hierarchy_node($1, $2, NULL, $1)", [ROOT_ID, MEMBER_2]);
  assert.equal(n2.rows[0].level, 1);
  assert.equal(n2.rows[0].position_index, 2);

  // 3rd direct child under ROOT_ID rejected (2-wide capacity full)
  await assert.rejects(
    pg.query("SELECT * FROM public.place_team_hierarchy_node($1, $2, NULL, $1)", [ROOT_ID, MEMBER_3]),
    /PARENT_CAPACITY_FULL/
  );

  // Placing MEMBER_3 under MEMBER_1 succeeds at Level 2 (indirect)
  const n3 = await pg.query("SELECT * FROM public.place_team_hierarchy_node($1, $2, $3, $1)", [ROOT_ID, MEMBER_3, MEMBER_1]);
  assert.equal(n3.rows[0].level, 2);
  assert.equal(n3.rows[0].relationship_type, "indirect");

  // RPC execute privilege revoked from authenticated & anon
  const priv = await pg.query(
    "SELECT has_function_privilege('authenticated', 'public.place_team_hierarchy_node(uuid, uuid, uuid, uuid)', 'EXECUTE') AS ok"
  );
  assert.equal(priv.rows[0].ok, false);
});

test("API: User 7-level team-overview, team-tree, and membership seven-level-status", async () => {
  const ovRes = await fetch(`${base}/api/user/referrals/team-overview`, {
    headers: { authorization: "Bearer root-token" },
  });
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.equal(ov.maxTotalMembers, 254);
  assert.equal(ov.directCount, 1);
  assert.equal(ov.indirectCount, 1);
  assert.equal(ov.financialEntitlementsEnabled, false);
  assert.equal(ov.levels.length, 7);

  const treeRes = await fetch(`${base}/api/user/referrals/team-tree?level=2&page=1&limit=10`, {
    headers: { authorization: "Bearer root-token" },
  });
  assert.equal(treeRes.status, 200);
  const tree = await treeRes.json();
  assert.equal(tree.members.length, 1);
  assert.equal(tree.members[0].level, 2);
  assert.equal(tree.financialEntitlementsEnabled, false);

  const msRes = await fetch(`${base}/api/user/membership/seven-level-status`, {
    headers: { authorization: "Bearer root-token" },
  });
  assert.equal(msRes.status, 200);
  const ms = await msRes.json();
  assert.equal(ms.sevenLevelTracking.financialCompensationEnabled, false);
  assert.equal(ms.sevenLevelTracking.automaticUpgradeEnabled, false);
  assert.equal(ms.sevenLevelTracking.maxTeamMembers, 254);
});

test("API RBAC: Admin 7-level hierarchy & rule review enforces permissions (moderator 403)", async () => {
  // Moderator blocked from placing hierarchy node & updating rule reviews
  const modPlace = await fetch(`${base}/api/admin/referrals/hierarchy/place`, {
    method: "POST",
    headers: { authorization: "Bearer mod-token", "content-type": "application/json" },
    body: JSON.stringify({ rootUserId: ROOT_ID, memberUserId: MEMBER_3 }),
  });
  assert.equal(modPlace.status, 403);

  const modRule = await fetch(`${base}/api/admin/membership/seven-level-rules/${RULE_ID}`, {
    method: "PATCH",
    headers: { authorization: "Bearer mod-token", "content-type": "application/json" },
    body: JSON.stringify({ status: "under_review" }),
  });
  assert.equal(modRule.status, 403);

  // Admin can inspect & update rule review
  const adminRules = await fetch(`${base}/api/admin/membership/seven-level-rules`, {
    headers: { authorization: "Bearer admin-token" },
  });
  assert.equal(adminRules.status, 200);
  const rulesBody = await adminRules.json();
  assert.equal(rulesBody.compensationEnabled, false);

  const updRule = await fetch(`${base}/api/admin/membership/seven-level-rules/${RULE_ID}`, {
    method: "PATCH",
    headers: { authorization: "Bearer admin-token", "content-type": "application/json" },
    body: JSON.stringify({ status: "under_review", resolution_notes: "Pending CFO sign-off" }),
  });
  assert.equal(updRule.status, 200);
  const updBody = await updRule.json();
  assert.equal(updBody.review.status, "under_review");
});
