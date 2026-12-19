import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "service-role-key";
process.env.JWT_SECRET ||= "test-secret-key-at-least-16-chars";
process.env.RESEND_API_KEY ||= "re_test_123";
process.env.EMAIL_FROM ||= "Test <test@example.com>";
process.env.FRONTEND_URL ||= "http://localhost:5173";

const { default: app } = await import("../src/app.js");
const { config } = await import("../src/config.js");
const { supabase } = await import("../src/supabase.js");
const { distributeLevelPayment, distributeLevelPaymentDetailed, accrueDailyLockedCoinGrowth, splitFromDefinition } =
  await import("../src/lib/seven-level-service.js");
const { splitLevelPayment } = await import("../src/lib/seven-level-plan.js");
const { createPg, makeSupabase } = await import("./helpers/pg-supabase.js");

const ADMIN = randomUUID();
const MEMBER = randomUUID();
const orig = { from: supabase.from, rpc: supabase.rpc, getUser: supabase.auth.getUser, join: config.SEVEN_LEVEL_JOIN_ENABLED };

let pg;
let sb;
let server;
let base;
let seq = 0;

async function makeUser() {
  const id = randomUUID();
  seq += 1;
  await pg.query("INSERT INTO auth.users (id, email) VALUES ($1,$2)", [id, `ad${seq}-${id}@example.com`]);
  return id;
}
const dist = (beneficiaryUserId, payerUserId, level = 1) =>
  distributeLevelPaymentDetailed({ supabase: sb, beneficiaryUserId, payerUserId, level });
const count = async (table, where = "true", params = []) =>
  (await pg.query(`SELECT count(*)::int AS n FROM public.${table} WHERE ${where}`, params)).rows[0].n;
const member = async (id) => (await pg.query("SELECT * FROM public.seven_level_members WHERE user_id=$1", [id])).rows[0];
const supply = async () => (await pg.query("SELECT * FROM public.seven_level_coin_supply WHERE id=1")).rows[0];
const setComp = (level, on) => pg.query("UPDATE public.seven_level_definitions SET compensation_enabled=$2 WHERE level=$1", [level, on]);

const call = async (method, url, body, who = "admin") => {
  const res = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who}-token` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* empty */
  }
  return { status: res.status, json };
};

before(async () => {
  pg = await createPg();
  await pg.exec(fs.readFileSync(path.resolve("sql/0026_seven_level_income_ledger.sql"), "utf8"));
  await pg.exec(fs.readFileSync(path.resolve("sql/0027_seven_level_atomic_distribution.sql"), "utf8"));
  sb = makeSupabase(pg);
  for (const [id, n, admin] of [[ADMIN, 1, true], [MEMBER, 2, false]]) {
    await pg.query("INSERT INTO auth.users (id, email) VALUES ($1,$2)", [id, `ad-base${n}@example.com`]);
    await pg.query("UPDATE public.profiles SET is_admin=$2, role=$3, status='active' WHERE id=$1", [id, admin, admin ? "admin" : "user"]);
  }
  supabase.from = sb.from;
  supabase.rpc = sb.rpc;
  supabase.auth.getUser = async (t) => {
    const m = { "admin-token": [ADMIN, "ad-base1@example.com"], "member-token": [MEMBER, "ad-base2@example.com"] }[t];
    return m ? { data: { user: { id: m[0], email: m[1] } }, error: null } : { data: { user: null }, error: { message: "bad" } };
  };
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(supabase, { from: orig.from, rpc: orig.rpc });
  supabase.auth.getUser = orig.getUser;
  config.SEVEN_LEVEL_JOIN_ENABLED = orig.join;
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await pg?.close();
});

test("the split calculation is unchanged (database definitions first, constants as fallback)", () => {
  assert.deepEqual(splitFromDefinition(1, undefined), splitLevelPayment(1));
  const s = splitFromDefinition(1, { max_members: 2, proposed_fee_usd: 25, upgrade_usd: 20, donation_usd: 3, income_usd: 25, coin_reward: 2, coin_lock: 12.5, cash_income_usd: 12.5 });
  assert.equal(s.income, 12.5);
  assert.equal(s.upgrade, 10);
  assert.equal(s.coinLock, 6.25);
  assert.throws(() => splitFromDefinition(8, undefined), /Invalid level/);
});

test("concurrency: 20 simultaneous payments to one member lose no update", async () => {
  const beneficiary = await makeUser();
  const payers = await Promise.all(Array.from({ length: 20 }, makeUser));
  const supplyBefore = await supply();
  const results = await Promise.all(payers.map((p) => dist(beneficiary, p, 1)));
  assert.ok(results.every((r) => r.distributed === true));

  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [beneficiary]), 20);
  assert.equal(await count("seven_level_income_ledger", "member_user_id=$1", [beneficiary]), 20);
  const m = await member(beneficiary);
  assert.equal(Number(m.total_income_usd), 250);
  assert.equal(Number(m.total_cash_income_usd), 125);
  assert.equal(Number(m.total_donation_usd), 30);
  assert.equal(Number(m.total_coin_reward), 20);
  assert.equal(Number(m.total_locked_coin_principal), 125);
  assert.equal(Number(m.total_locked_coin_current), 125);
  // 20 x $10 upgrade share = $200: L1->L2 ($20), L2->L3 ($35), L3->L4 ($70); $75 stays in reserve
  assert.equal(m.current_level, 4);
  assert.equal(Number(m.total_upgrade_spent_usd), 125);
  assert.equal(Number(m.upgrade_reserve_usd), 75);
  const s = await supply();
  assert.equal(Number(s.allocated_coins) - Number(supplyBefore.allocated_coins), 20);
  assert.equal(Number(s.locked_coins_principal) - Number(supplyBefore.locked_coins_principal), 125);
});

test("duplicate calls: five identical simultaneous requests distribute exactly once", async () => {
  const beneficiary = await makeUser();
  const payer = await makeUser();
  const results = await Promise.all(Array.from({ length: 5 }, () => dist(beneficiary, payer, 1)));
  assert.equal(results.filter((r) => r.distributed).length, 1);
  assert.equal(results.filter((r) => r.reason === "duplicate").length, 4);
  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [beneficiary]), 1);
  assert.equal(await count("seven_level_income_ledger", "member_user_id=$1", [beneficiary]), 1);
  assert.equal(Number((await member(beneficiary)).total_income_usd), 12.5);
  // the old API contract: null when nothing new was distributed
  assert.equal(await distributeLevelPayment({ supabase: sb, beneficiaryUserId: beneficiary, payerUserId: payer, level: 1 }), null);
  assert.equal(Number((await member(beneficiary)).total_income_usd), 12.5);
});

test("invalid input: self payment and unknown level", async () => {
  const u = await makeUser();
  assert.equal((await dist(u, u, 1)).reason, "invalid_parties");
  await assert.rejects(dist(u, await makeUser(), 9), /Invalid level/);
  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [u]), 0);
});

test("partial failure: a failing ledger insert rolls back the distribution, member and supply", async () => {
  const beneficiary = await makeUser();
  const payer = await makeUser();
  const before = await supply();
  await pg.exec(`
    CREATE OR REPLACE FUNCTION public.t_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated ledger failure'; END; $$;
    CREATE TRIGGER t_fail_ledger BEFORE INSERT ON public.seven_level_income_ledger FOR EACH ROW EXECUTE FUNCTION public.t_fail();
  `);
  try {
    await assert.rejects(dist(beneficiary, payer, 1), /simulated ledger failure/);
  } finally {
    await pg.exec("DROP TRIGGER t_fail_ledger ON public.seven_level_income_ledger");
  }
  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [beneficiary]), 0);
  assert.equal(await member(beneficiary), undefined);
  assert.equal(Number((await supply()).allocated_coins), Number(before.allocated_coins));
  // a retry now succeeds and is complete
  assert.equal((await dist(beneficiary, payer, 1)).distributed, true);
  assert.equal(await count("seven_level_income_ledger", "member_user_id=$1", [beneficiary]), 1);
});

test("partial failure: a failure in the LAST step (coin supply) rolls everything back", async () => {
  const beneficiary = await makeUser();
  const payer = await makeUser();
  await pg.exec(`
    CREATE OR REPLACE FUNCTION public.t_fail2() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated supply failure'; END; $$;
    CREATE TRIGGER t_fail_supply BEFORE UPDATE ON public.seven_level_coin_supply FOR EACH ROW EXECUTE FUNCTION public.t_fail2();
  `);
  try {
    await assert.rejects(dist(beneficiary, payer, 1), /simulated supply failure/);
  } finally {
    await pg.exec("DROP TRIGGER t_fail_supply ON public.seven_level_coin_supply");
  }
  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [beneficiary]), 0);
  assert.equal(await count("seven_level_income_ledger", "member_user_id=$1", [beneficiary]), 0);
  assert.equal(await member(beneficiary), undefined);
});

test("disabled feature: a level with compensation off distributes nothing and writes nothing", async () => {
  const beneficiary = await makeUser();
  const payer = await makeUser();
  await setComp(1, false);
  try {
    const r = await dist(beneficiary, payer, 1);
    assert.equal(r.distributed, false);
    assert.equal(r.reason, "compensation_disabled");
    assert.equal(await distributeLevelPayment({ supabase: sb, beneficiaryUserId: beneficiary, payerUserId: payer, level: 1 }), null);
  } finally {
    await setComp(1, true);
  }
  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [beneficiary]), 0);
  assert.equal(await count("seven_level_income_ledger", "member_user_id=$1", [beneficiary]), 0);
  assert.equal(await member(beneficiary), undefined);
  assert.equal((await dist(beneficiary, payer, 1)).distributed, true);
});

test("cascade: an auto-upgrade pays the ancestor in the same transaction; a disabled upline level is skipped", async () => {
  const root = await makeUser();
  const mid = await makeUser();
  const payers = await Promise.all([makeUser(), makeUser(), makeUser(), makeUser()]);
  // `root` is the ancestor two levels above `mid` (mid sits at depth 2 in root's tree)
  await pg.query(
    "INSERT INTO public.team_hierarchy_nodes (root_user_id, member_user_id, parent_user_id, level, position_index, relationship_type) VALUES ($1,$2,$3,2,1,'indirect')",
    [root, mid, await makeUser()],
  );
  // two level-1 payments give `mid` a $20 upgrade reserve: mid moves to level 2 and root receives a level-2 payment
  const a = await dist(mid, payers[0], 1);
  assert.equal(a.cascade.length, 0);
  const b = await dist(mid, payers[1], 1);
  assert.equal(b.currentLevel, 2);
  assert.equal(b.cascade.length, 1);
  assert.equal(b.cascade[0].distributed, true);
  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1 AND payer_user_id=$2 AND level=2 AND is_auto_upgrade", [root, mid]), 1);
  assert.equal(await count("seven_level_income_ledger", "member_user_id=$1 AND level=2", [root]), 1);
  assert.ok(Number((await member(root)).total_income_usd) > 0);

  // second mid member with level 2 disabled: mid upgrades, the ancestor step is skipped
  const root2 = await makeUser();
  const mid2 = await makeUser();
  await pg.query(
    "INSERT INTO public.team_hierarchy_nodes (root_user_id, member_user_id, parent_user_id, level, position_index, relationship_type) VALUES ($1,$2,$3,2,1,'indirect')",
    [root2, mid2, await makeUser()],
  );
  await dist(mid2, payers[2], 1);
  await setComp(2, false);
  try {
    const c = await dist(mid2, payers[3], 1);
    assert.equal(c.currentLevel, 2);
    assert.equal(c.cascade[0].reason, "compensation_disabled");
  } finally {
    await setComp(2, true);
  }
  assert.equal(await member(root2), undefined);
});

test("growth: accrues only elapsed whole days, keeps the partial day, and cannot be repeated or forced", async () => {
  const u = await makeUser();
  await pg.query("INSERT INTO public.seven_level_members (user_id, total_locked_coin_principal, total_locked_coin_current, growth_mode, last_growth_at) VALUES ($1, 1000, 1000, 'simple', date_trunc('milliseconds', now() - interval '3 days 12 hours'))", [u]);
  const lastBefore = (await member(u)).last_growth_at;
  const supplyBefore = Number((await supply()).locked_coins_growth);

  // forcing `days` far above what has elapsed is capped at the 3 elapsed days
  const first = await accrueDailyLockedCoinGrowth({ supabase: sb, days: 30 });
  assert.equal(first.updatedCount >= 1, true);
  const after1 = await member(u);
  assert.equal(Number(after1.total_locked_coin_current), 1003); // 1000 + 1000 * 0.001 * 3 (simple)
  assert.equal(after1.last_growth_at.getTime() - lastBefore.getTime(), 3 * 86_400_000); // exactly 3 days, not "now"
  assert.equal(Number((await supply()).locked_coins_growth) - supplyBefore >= 3, true);

  // repeating immediately accrues nothing
  await accrueDailyLockedCoinGrowth({ supabase: sb });
  await accrueDailyLockedCoinGrowth({ supabase: sb, days: 365 });
  assert.equal(Number((await member(u)).total_locked_coin_current), 1003);
  assert.equal((await member(u)).last_growth_at.getTime(), after1.last_growth_at.getTime());
  // this member was created directly (no payments), so remove it to keep the later reconciliation test meaningful
  await pg.query("DELETE FROM public.seven_level_members WHERE user_id=$1", [u]);
});

test("growth: simultaneous runs accrue once (compare-and-set), and a cap below the elapsed time is respected", async () => {
  const u = await makeUser();
  await pg.query("INSERT INTO public.seven_level_members (user_id, total_locked_coin_principal, total_locked_coin_current, growth_mode, last_growth_at) VALUES ($1, 1000, 1000, 'simple', date_trunc('milliseconds', now() - interval '5 days 1 hour'))", [u]);
  await accrueDailyLockedCoinGrowth({ supabase: sb, days: 2 });
  assert.equal(Number((await member(u)).total_locked_coin_current), 1002);
  await Promise.all([accrueDailyLockedCoinGrowth({ supabase: sb }), accrueDailyLockedCoinGrowth({ supabase: sb }), accrueDailyLockedCoinGrowth({ supabase: sb })]);
  assert.equal(Number((await member(u)).total_locked_coin_current), 1005); // remaining 3 days, applied once
  // the database refuses time that has not elapsed, whatever the caller says
  const m = await member(u);
  const direct = await sb.rpc("apply_seven_level_growth", { p_user: u, p_expected_last_growth: m.last_growth_at.toISOString(), p_days: 2, p_growth: 5 });
  assert.equal(direct.data, false);
  const stale = await sb.rpc("apply_seven_level_growth", { p_user: u, p_expected_last_growth: new Date(0).toISOString(), p_days: 1, p_growth: 5 });
  assert.equal(stale.data, false);
  assert.equal(Number((await member(u)).total_locked_coin_current), 1005);
  await pg.query("DELETE FROM public.seven_level_members WHERE user_id=$1", [u]);
});

test("reconciliation: consistent after normal use, and every kind of drift is reported", async () => {
  const clean = await sb.rpc("seven_level_income_reconciliation", { p_limit: 50 });
  assert.equal(clean.error, null);
  assert.equal(clean.data.summary.consistent, true, JSON.stringify(clean.data.summary));
  assert.equal(clean.data.rows.length, 0);
  assert.ok(clean.data.summary.membersChecked >= 5);
  assert.equal(Number(clean.data.summary.ledgerIncomeTotalUsd), Number(clean.data.summary.distributionIncomeTotalUsd));

  const beneficiary = await makeUser();
  const payerA = await makeUser();
  const payerB = await makeUser();
  await dist(beneficiary, payerA, 1);
  await dist(beneficiary, payerB, 1);

  await pg.query("UPDATE public.seven_level_members SET total_income_usd = total_income_usd - 5 WHERE user_id=$1", [beneficiary]);
  let r = (await sb.rpc("seven_level_income_reconciliation", {})).data;
  let row = r.rows.find((x) => x.memberUserId === beneficiary);
  assert.ok(row.issues.includes("member_income_mismatch"));
  assert.equal(Number(row.differenceMemberVsLedger), -5);
  assert.equal(r.summary.consistent, false);
  await pg.query("UPDATE public.seven_level_members SET total_income_usd = total_income_usd + 5 WHERE user_id=$1", [beneficiary]);

  // a distribution that exists without a ledger row (the "gap" a crash used to leave behind);
  // ledger rows themselves can never be deleted (the event trail is append-only)
  const payerC = await makeUser();
  await pg.query(
    `INSERT INTO public.seven_level_distributions (beneficiary_user_id, payer_user_id, level, fee_paid_usd, upgrade_usd, donation_usd, income_usd, cash_income_usd, coin_reward, coin_lock)
     VALUES ($1,$2,1,25,0,0,10,0,0,0)`,
    [beneficiary, payerC],
  );
  r = (await sb.rpc("seven_level_income_reconciliation", {})).data;
  row = r.rows.find((x) => x.memberUserId === beneficiary);
  assert.ok(row.issues.includes("ledger_rows_missing") && row.issues.includes("ledger_income_mismatch"));
  await assert.rejects(pg.query("DELETE FROM public.seven_level_income_ledger WHERE member_user_id=$1", [beneficiary]), /append-only/);
  // the admin backfill repairs the ledger side; the member total is then the only difference
  await sb.rpc("backfill_seven_level_income_ledger");
  r = (await sb.rpc("seven_level_income_reconciliation", {})).data;
  row = r.rows.find((x) => x.memberUserId === beneficiary);
  assert.deepEqual(row.issues, ["member_income_mismatch"]);
  await pg.query("UPDATE public.seven_level_members SET total_income_usd = total_income_usd + 10 WHERE user_id=$1", [beneficiary]);
  r = (await sb.rpc("seven_level_income_reconciliation", {})).data;
  assert.equal(r.rows.find((x) => x.memberUserId === beneficiary), undefined);

  await pg.query("UPDATE public.seven_level_coin_supply SET locked_coins_principal = locked_coins_principal + 1 WHERE id=1");
  r = (await sb.rpc("seven_level_income_reconciliation", {})).data;
  assert.ok(r.summary.supplyIssues.includes("supply_locked_principal_mismatch"));
  await pg.query("UPDATE public.seven_level_coin_supply SET locked_coins_principal = locked_coins_principal - 1 WHERE id=1");
  assert.equal((await sb.rpc("seven_level_income_reconciliation", {})).data.summary.consistent, true);
});

test("reconciliation endpoint is admin only and read-only", async () => {
  const ok = await call("GET", "/api/admin/seven-level-income/reconciliation");
  assert.equal(ok.status, 200);
  assert.ok(ok.json.summary && Array.isArray(ok.json.rows));
  assert.equal((await call("GET", "/api/admin/seven-level-income/reconciliation", null, "member")).status, 403);
  assert.equal((await call("GET", "/api/admin/seven-level-income/reconciliation", null, null)).status, 401);
});

test("placement: asking for a distribution while the feature is disabled is refused before anything is placed", async () => {
  const root = await makeUser();
  const child = await makeUser();
  config.SEVEN_LEVEL_JOIN_ENABLED = false;
  const refused = await call("POST", "/api/admin/referrals/hierarchy/place", { rootUserId: root, memberUserId: child, triggerDistribution: true });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, "DISTRIBUTION_DISABLED");
  assert.equal(await count("team_hierarchy_nodes", "root_user_id=$1", [root]), 0);
  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [root]), 0);

  // plain (non-financial) placement still works while disabled
  const placed = await call("POST", "/api/admin/referrals/hierarchy/place", { rootUserId: root, memberUserId: child });
  assert.equal(placed.status, 201);
  assert.equal(placed.json.distribution, null);
  assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [root]), 0);
});

test("placement: with the feature on, the database compensation flag still decides", async () => {
  config.SEVEN_LEVEL_JOIN_ENABLED = true;
  try {
    const root = await makeUser();
    const child = await makeUser();
    await setComp(1, false);
    const skipped = await call("POST", "/api/admin/referrals/hierarchy/place", { rootUserId: root, memberUserId: child, triggerDistribution: true });
    assert.equal(skipped.status, 201);
    assert.equal(skipped.json.distribution, null);
    assert.equal(skipped.json.distributionSkipped, "compensation_disabled");
    assert.equal(await count("seven_level_distributions", "beneficiary_user_id=$1", [root]), 0);
    await setComp(1, true);

    const root2 = await makeUser();
    const child2 = await makeUser();
    const done = await call("POST", "/api/admin/referrals/hierarchy/place", { rootUserId: root2, memberUserId: child2, triggerDistribution: true });
    assert.equal(done.status, 201);
    assert.equal(done.json.distribution.split.income, 12.5);
    assert.equal(await count("seven_level_income_ledger", "member_user_id=$1", [root2]), 1);
    // a repeat is a harmless duplicate, reported as such
    const audit = (await pg.query("SELECT metadata FROM public.admin_audit_log WHERE action='team_hierarchy_place' ORDER BY created_at DESC LIMIT 1")).rows[0].metadata;
    assert.equal(audit.trigger_distribution, true);
  } finally {
    await setComp(1, true);
    config.SEVEN_LEVEL_JOIN_ENABLED = false;
  }
});

test("manual growth endpoint cannot force accrual", async () => {
  const before = Number((await supply()).locked_coins_growth);
  const res = await call("POST", "/api/admin/referrals/seven-level/accrue-growth", { days: 365 });
  assert.equal(res.status, 200);
  assert.equal(res.json.updatedCount, 0);
  assert.equal(Number((await supply()).locked_coins_growth), before);
});

test("API flags mirror the database, not hardcoded values", async () => {
  const state = async () => ({
    overview: (await call("GET", "/api/user/referrals/team-overview", null, "member")).json,
    status: (await call("GET", "/api/user/membership/seven-level-status", null, "member")).json,
    rules: (await call("GET", "/api/admin/membership/seven-level-rules")).json,
  });

  await pg.query("UPDATE public.seven_level_definitions SET compensation_enabled=false");
  let s = await state();
  assert.equal(s.overview.financialEntitlementsEnabled, false);
  assert.ok(s.overview.levels.every((l) => l.compensationEnabled === false));
  assert.equal(s.status.sevenLevelTracking.financialCompensationEnabled, false);
  assert.equal(s.status.sevenLevelTracking.automaticUpgradeEnabled, false);
  assert.equal(s.rules.compensationEnabled, false);

  await setComp(3, true);
  s = await state();
  assert.equal(s.overview.financialEntitlementsEnabled, true);
  assert.deepEqual(s.overview.levels.filter((l) => l.compensationEnabled).map((l) => l.level), [3]);
  assert.equal(s.status.sevenLevelTracking.financialCompensationEnabled, true);
  assert.equal(s.rules.compensationEnabled, true);

  await pg.query("UPDATE public.seven_level_definitions SET compensation_enabled=true");
  s = await state();
  assert.ok(s.overview.levels.every((l) => l.compensationEnabled === true));
});
