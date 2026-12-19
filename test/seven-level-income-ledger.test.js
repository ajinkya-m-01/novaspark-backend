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
const { supabase } = await import("../src/supabase.js");
const { distributeLevelPayment, recordIncomeLedger } = await import("../src/lib/seven-level-service.js");
const { splitLevelPayment } = await import("../src/lib/seven-level-plan.js");
const { createPg, makeSupabase } = await import("./helpers/pg-supabase.js");

const ADMIN = randomUUID();
const MEMBER = randomUUID();
const PAYER = randomUUID();
const PAYER2 = randomUUID();
const OTHER = randomUUID();
const orig = { from: supabase.from, rpc: supabase.rpc, getUser: supabase.auth.getUser };

let pg;
let sb;
let server;
let base;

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
    /* empty body */
  }
  return { status: res.status, json };
};

async function addDistribution(beneficiary, payer, level, when) {
  const s = splitLevelPayment(level);
  const { rows } = await pg.query(
    `INSERT INTO public.seven_level_distributions
      (beneficiary_user_id, payer_user_id, level, fee_paid_usd, upgrade_usd, donation_usd, income_usd, cash_income_usd, coin_reward, coin_lock, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11, now())) RETURNING id`,
    [beneficiary, payer, level, s.feePaid, s.upgrade, s.donation, s.income, s.cashIncome, s.coin, s.coinLock, when ?? null],
  );
  return rows[0].id;
}

const ledgerRows = async () => (await pg.query("SELECT * FROM public.seven_level_income_ledger ORDER BY created_at, id")).rows;

before(async () => {
  pg = await createPg();
  const sql = fs.readFileSync(path.resolve("sql/0026_seven_level_income_ledger.sql"), "utf8");
  await pg.exec(sql);
  await pg.exec(fs.readFileSync(path.resolve("sql/0027_seven_level_atomic_distribution.sql"), "utf8"));
  sb = makeSupabase(pg);
  for (const [id, n, admin] of [[ADMIN, 1, true], [MEMBER, 2, false], [PAYER, 3, false], [PAYER2, 4, false], [OTHER, 5, false]]) {
    await pg.query("INSERT INTO auth.users (id, email) VALUES ($1,$2)", [id, `il${n}@example.com`]);
    await pg.query("UPDATE public.profiles SET is_admin=$2, role=$3, status='active' WHERE id=$1", [id, admin, admin ? "admin" : "user"]);
  }
  supabase.from = sb.from;
  supabase.rpc = sb.rpc;
  supabase.auth.getUser = async (t) => {
    const m = { "admin-token": [ADMIN, "il1@example.com"], "member-token": [MEMBER, "il2@example.com"], "other-token": [OTHER, "il5@example.com"] }[t];
    return m ? { data: { user: { id: m[0], email: m[1] } }, error: null } : { data: { user: null }, error: { message: "bad" } };
  };
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(supabase, orig);
  supabase.auth.getUser = orig.getUser;
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await pg?.close();
});

test("recording is idempotent: duplicate and concurrent calls create one ledger row and one event", async () => {
  const dist = await addDistribution(MEMBER, PAYER, 1);
  const results = await Promise.all([1, 2, 3, 4].map(() => sb.rpc("record_seven_level_income", { p_distribution_id: dist })));
  assert.ok(results.every((r) => !r.error), JSON.stringify(results.map((r) => r.error)));
  await sb.rpc("record_seven_level_income", { p_distribution_id: dist });

  const rows = (await ledgerRows()).filter((r) => r.source_payment_id === dist);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.member_user_id, MEMBER);
  assert.equal(row.payer_user_id, PAYER);
  assert.equal(row.level, 1);
  assert.equal(Number(row.amount_usd), 12.5);
  assert.equal(row.idempotency_key, `sl-income:${dist}`);
  // migration 0025 enables compensation per level, so a fresh row waits for review as pending
  assert.equal(row.status, "pending");
  const events = (await pg.query("SELECT * FROM public.seven_level_income_events WHERE ledger_id=$1", [row.id])).rows;
  assert.equal(events.length, 1);
  assert.equal(events[0].action, "recorded");

  const unknown = await sb.rpc("record_seven_level_income", { p_distribution_id: randomUUID() });
  assert.match(unknown.error.message, /DISTRIBUTION_NOT_FOUND/);
});

test("a second ledger row for the same source payment is rejected by the database", async () => {
  const [row] = await ledgerRows();
  await assert.rejects(
    pg.query(
      `INSERT INTO public.seven_level_income_ledger (member_user_id,payer_user_id,source_payment_id,level,amount_usd,idempotency_key)
       VALUES ($1,$2,$3,1,1,'another-key')`,
      [row.member_user_id, row.payer_user_id, row.source_payment_id],
    ),
    /uq_sl_income_ledger_source|duplicate key/,
  );
});

test("no schema path exists to pay out: only four statuses and approval is locked off", async () => {
  await assert.rejects(
    pg.query("UPDATE public.seven_level_income_ledger SET status='paid'"),
    /check constraint/i,
  );
  await assert.rejects(
    pg.query("UPDATE public.financial_controls SET seven_level_income_approval_enabled = true WHERE id = 1"),
    /check constraint/i,
  );
  const cols = (await pg.query("SELECT column_name FROM information_schema.columns WHERE table_name='seven_level_income_ledger'")).rows.map((r) => r.column_name);
  assert.ok(!cols.some((c) => /paid|released|wallet|tx_hash/.test(c)));
});

test("a level whose compensation is not approved starts blocked", async () => {
  await pg.query("UPDATE public.seven_level_definitions SET compensation_enabled = false WHERE level = 2");
  const dist = await addDistribution(MEMBER, PAYER2, 2);
  const { data } = await sb.rpc("record_seven_level_income", { p_distribution_id: dist });
  assert.equal(data.status, "blocked");
  assert.match(data.status_reason, /not approved/);
  await pg.query("UPDATE public.seven_level_definitions SET compensation_enabled = true WHERE level = 2");
});

test("review: approval is refused (disabled), reject/block work, all with reason and audit trail", async () => {
  const pending = (await ledgerRows()).find((r) => r.status === "pending");
  assert.ok(pending);
  const url = `/api/admin/seven-level-income/${pending.id}/review`;

  const approve = await call("PATCH", url, { action: "approve", reason: "Looks right to me" });
  assert.equal(approve.status, 403);
  assert.equal(approve.json.code, "APPROVAL_DISABLED");
  assert.equal((await ledgerRows()).find((r) => r.id === pending.id).status, "pending");

  assert.equal((await call("PATCH", url, { action: "reject", reason: "short" })).status, 400);
  assert.equal((await call("PATCH", url, { action: "pay", reason: "this is a long enough reason" })).status, 400);
  assert.equal((await call("PATCH", url, { action: "block", reason: "Hold for legal review" }, "member")).status, 403);
  assert.equal((await call("PATCH", url, { action: "block", reason: "Hold for legal review" }, null)).status, 401);

  const block = await call("PATCH", url, { action: "block", reason: "Hold for legal review" });
  assert.equal(block.status, 200);
  assert.equal(block.json.entry.status, "blocked");

  const unblock = await call("PATCH", url, { action: "unblock", reason: "Release the hold again" });
  assert.equal(unblock.status, 403);

  const reject = await call("PATCH", url, { action: "reject", reason: "Duplicate of an offline record" });
  assert.equal(reject.status, 200);
  assert.equal(reject.json.entry.status, "rejected");
  assert.equal(reject.json.entry.reviewed_by, ADMIN);

  const again = await call("PATCH", url, { action: "block", reason: "Trying to change a rejected row" });
  assert.equal(again.status, 409);

  const events = (await pg.query("SELECT * FROM public.seven_level_income_events WHERE ledger_id=$1 ORDER BY created_at, id", [pending.id])).rows;
  assert.deepEqual(events.map((e) => e.action), ["recorded", "block", "reject"]);
  assert.equal(events[1].from_status, "pending");
  assert.equal(events[2].from_status, "blocked");
  assert.equal(events[2].actor_id, ADMIN);
  const audit = (await pg.query("SELECT action, admin_id, reason FROM public.admin_audit_log WHERE action LIKE 'seven_level_income_%' ORDER BY created_at, id")).rows;
  assert.deepEqual(audit.map((a) => a.action), ["seven_level_income_block", "seven_level_income_reject"]);
  assert.ok(audit.every((a) => a.admin_id === ADMIN && a.reason.length >= 10));

  const detail = await call("GET", `/api/admin/seven-level-income/${pending.id}`);
  assert.equal(detail.json.events.length, 3);

  await assert.rejects(pg.query("UPDATE public.seven_level_income_events SET reason='x'"), /append-only/);
  await assert.rejects(pg.query("DELETE FROM public.seven_level_income_events"), /append-only/);

  assert.equal((await call("PATCH", `/api/admin/seven-level-income/${randomUUID()}/review`, { action: "reject", reason: "Does not exist anywhere" })).status, 404);
});

test("admin list filters, summary and exact totals", async () => {
  await addDistribution(MEMBER, PAYER, 3);
  await addDistribution(OTHER, PAYER, 1);
  await call("POST", "/api/admin/seven-level-income/backfill", {});

  const all = await call("GET", "/api/admin/seven-level-income?limit=100");
  assert.equal(all.status, 200);
  const expectedTotal = (await ledgerRows()).length;
  assert.equal(all.json.total, expectedTotal);
  assert.ok(all.json.entries[0].member);

  const level3 = await call("GET", "/api/admin/seven-level-income?level=3");
  assert.equal(level3.json.total, 1);
  assert.equal((await call("GET", "/api/admin/seven-level-income?status=rejected")).json.total, 1);
  assert.equal((await call("GET", `/api/admin/seven-level-income?member=${OTHER}`)).json.total, 1);
  assert.equal((await call("GET", "/api/admin/seven-level-income?status=blocked")).json.total, 1);
  const uid = (await pg.query("SELECT unique_user_id FROM public.profiles WHERE id=$1", [MEMBER])).rows[0].unique_user_id;
  const memberCount = (await ledgerRows()).filter((r) => r.member_user_id === MEMBER).length;
  if (uid) assert.equal((await call("GET", `/api/admin/seven-level-income?uid=${uid}`)).json.total, memberCount);
  assert.equal((await call("GET", "/api/admin/seven-level-income?from=2999-01-01T00:00:00Z")).json.total, 0);
  assert.equal((await call("GET", "/api/admin/seven-level-income?status=nope")).status, 400);
  assert.equal((await call("GET", "/api/admin/seven-level-income", null, "member")).status, 403);

  const summary = await call("GET", "/api/admin/seven-level-income/summary");
  const sum = ["pending", "approved", "rejected", "blocked"].reduce((t, s) => t + summary.json.byStatus[s].count, 0);
  assert.equal(sum, expectedTotal);
  assert.equal(summary.json.approvalEnabled, false);
  assert.equal(summary.json.payoutReleaseEnabled, false);
  const expectedBlocked = (await pg.query("SELECT COALESCE(SUM(amount_usd),0)::text AS t FROM public.seven_level_income_ledger WHERE status='blocked'")).rows[0].t;
  assert.equal(Number(summary.json.byStatus.blocked.totalUsd), Number(expectedBlocked));
});

test("backfill records only missing rows and is repeatable", async () => {
  const dist = await addDistribution(MEMBER, PAYER2, 4);
  const first = await call("POST", "/api/admin/seven-level-income/backfill", {});
  assert.equal(first.json.recorded, 1);
  const second = await call("POST", "/api/admin/seven-level-income/backfill", {});
  assert.equal(second.json.recorded, 0);
  assert.equal((await ledgerRows()).filter((r) => r.source_payment_id === dist).length, 1);
  assert.equal((await call("POST", "/api/admin/seven-level-income/backfill", {}, "member")).status, 403);
});

test("member sees only their own income and an exact summary", async () => {
  const sum = await call("GET", "/api/user/seven-level/income-summary", null, "member");
  assert.equal(sum.status, 200);
  const mine = (await ledgerRows()).filter((r) => r.member_user_id === MEMBER);
  const expected = mine.reduce((t, r) => t + Number(r.amount_usd), 0);
  assert.equal(Number(sum.json.totalRecordedUsd), expected);
  assert.equal(sum.json.payoutReleaseEnabled, false);
  const counted = Object.values(sum.json.byStatus).reduce((t, s) => t + s.count, 0);
  assert.equal(counted, mine.length);

  const list = await call("GET", "/api/user/seven-level/income-ledger?limit=50", null, "member");
  assert.equal(list.json.entries.length, mine.length);
  assert.ok(list.json.entries.every((e) => e.id && e.status && e.level && e.amount_usd !== undefined));

  const other = await call("GET", "/api/user/seven-level/income-ledger", null, "other");
  assert.equal(other.json.entries.length, 1);
  assert.equal((await call("GET", "/api/user/seven-level/income-ledger", null, null)).status, 401);
  assert.equal((await call("GET", "/api/user/seven-level/income-ledger?status=paid", null, "member")).status, 400);
});

test("service: a duplicate payment creates one distribution and one ledger row, no wallet credit", async () => {
  const beneficiary = randomUUID();
  const payer = randomUUID();
  for (const id of [beneficiary, payer]) await pg.query("INSERT INTO auth.users (id, email) VALUES ($1,$2)", [id, `svc-${id}@example.com`]);
  const balanceBefore = (await pg.query("SELECT count(*)::int AS n FROM public.ledger_entries")).rows[0].n;

  const first = await distributeLevelPayment({ supabase: sb, beneficiaryUserId: beneficiary, payerUserId: payer, level: 1 });
  const second = await distributeLevelPayment({ supabase: sb, beneficiaryUserId: beneficiary, payerUserId: payer, level: 1 });
  assert.ok(first);
  assert.equal(second, null);

  const dists = (await pg.query("SELECT id FROM public.seven_level_distributions WHERE beneficiary_user_id=$1", [beneficiary])).rows;
  const rows = (await ledgerRows()).filter((r) => r.member_user_id === beneficiary);
  assert.equal(dists.length, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source_payment_id, dists[0].id);
  assert.equal(Number(rows[0].amount_usd), splitLevelPayment(1).income);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM public.ledger_entries")).rows[0].n, balanceBefore);
});

test("service: a ledger failure rolls the whole distribution back, and a retry completes it", async () => {
  const beneficiary = randomUUID();
  const payer = randomUUID();
  for (const id of [beneficiary, payer]) await pg.query("INSERT INTO auth.users (id, email) VALUES ($1,$2)", [id, `fail-${id}@example.com`]);
  await pg.exec(`
    CREATE OR REPLACE FUNCTION public.t_ledger_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ledger down'; END; $$;
    CREATE TRIGGER t_ledger_fail BEFORE INSERT ON public.seven_level_income_ledger FOR EACH ROW EXECUTE FUNCTION public.t_ledger_fail();
  `);
  try {
    await assert.rejects(
      distributeLevelPayment({ supabase: sb, beneficiaryUserId: beneficiary, payerUserId: payer, level: 1 }),
      /ledger down/,
    );
  } finally {
    await pg.exec("DROP TRIGGER t_ledger_fail ON public.seven_level_income_ledger");
  }
  // nothing was left half-done: no distribution, no ledger row, no member totals
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM public.seven_level_distributions WHERE beneficiary_user_id=$1", [beneficiary])).rows[0].n, 0);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM public.seven_level_members WHERE user_id=$1", [beneficiary])).rows[0].n, 0);
  assert.equal((await ledgerRows()).filter((r) => r.member_user_id === beneficiary).length, 0);

  assert.ok(await distributeLevelPayment({ supabase: sb, beneficiaryUserId: beneficiary, payerUserId: payer, level: 1 }));
  assert.equal((await ledgerRows()).filter((r) => r.member_user_id === beneficiary).length, 1);
  // the standalone helper still never throws
  assert.equal(await recordIncomeLedger({ rpc: async () => { throw new Error("network"); } }, randomUUID()), null);
});
