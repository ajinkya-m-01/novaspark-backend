// API + real SQL: token allocation, vesting, supply reconciliation, RBAC, concurrency invariants.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPg, makeSupabase } from "./helpers/pg-supabase.js";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "service-role-key";
process.env.JWT_SECRET ||= "test-secret-key-at-least-16-chars";
process.env.RESEND_API_KEY ||= "re_test_123";
process.env.EMAIL_FROM ||= "Test <test@example.com>";
process.env.FRONTEND_URL ||= "http://localhost:5173";
process.env.NODE_ENV ||= "test";

const { default: app } = await import("../src/app.js");
const { supabase } = await import("../src/supabase.js");

let pg, server, base;
const U = randomUUID(), U2 = randomUUID(), ADMIN = randomUUID(), MOD = randomUUID();
const W = "0x" + "ab".repeat(20);
const orig = { from: supabase.from, rpc: supabase.rpc, getUser: supabase.auth.getUser };

const call = async (method, url, body, who = "user", idem) => {
  const res = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${who}-token`, ...(idem ? { "idempotency-key": idem } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
};

before(async () => {
  pg = await createPg();
  const sb = makeSupabase(pg);
  const users = [[U, "user", false], [U2, "user", false], [ADMIN, "admin", true], [MOD, "moderator", false]];
  for (const [id, role, admin] of users) {
    await pg.query("INSERT INTO auth.users (id,email) VALUES ($1,$2)", [id, `${id}@example.com`]);
    await pg.query("UPDATE public.profiles SET role=$2, is_admin=$3, kyc_status='approved', status='active' WHERE id=$1", [id, role, admin]);
  }
  await pg.query("INSERT INTO public.wallets (user_id,address,chain_id) VALUES ($1,$2,97),($3,$4,97)", [U, W, U2, "0x" + "cd".repeat(20)]);
  supabase.from = sb.from; supabase.rpc = sb.rpc;
  supabase.auth.getUser = async (t) => {
    const m = { "user-token": U, "user2-token": U2, "admin-token": ADMIN, "mod-token": MOD }[t];
    return m ? { data: { user: { id: m, email: "x@example.com" } }, error: null } : { data: { user: null }, error: { message: "bad" } };
  };
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  Object.assign(supabase, orig);
  if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  await pg?.close();
});

test("allocations start unapproved and the public view hides amounts until approval", async () => {
  const r = await call("GET", "/api/user/vesting/allocations");
  assert.equal(r.status, 200);
  assert.equal(r.json.allocations.length, 7);
  assert.ok(r.json.allocations.every((a) => a.status === "draft" && a.tokenAmount === null));
  assert.equal(Number(r.json.supply.max), 10000000);
  assert.equal(Number(r.json.supply.unallocated), 10000000);
});

test("RBAC: moderators and users cannot manage allocations; admins need an approval reference", async () => {
  for (const who of ["user", "mod"]) {
    assert.equal((await call("PUT", "/api/admin/allocations/team", { tokenAmount: "1", approvalRef: "REF-1" }, who)).status, 403, who);
  }
  assert.equal((await call("PUT", "/api/admin/allocations/team", { tokenAmount: "1000000" }, "admin")).status, 400);
  assert.equal((await call("PUT", "/api/admin/allocations/bogus", { tokenAmount: "1", approvalRef: "REF-1" }, "admin")).status, 400);
  const ok = await call("PUT", "/api/admin/allocations/team", { tokenAmount: "1000000", approvalRef: "BOARD-2026-12-A", walletAddress: W }, "admin");
  assert.equal(ok.status, 200);
  assert.equal(ok.json.allocation.status, "approved");
  const over = await call("PUT", "/api/admin/allocations/treasury", { tokenAmount: "9000001", approvalRef: "BOARD-2026-12-B" }, "admin");
  assert.equal(over.status, 409);
  assert.match(over.json.error, /maximum supply/i);
  const fine = await call("PUT", "/api/admin/allocations/treasury", { tokenAmount: "9000000", approvalRef: "BOARD-2026-12-B" }, "admin");
  assert.equal(fine.status, 200);
  const supply = await call("GET", "/api/admin/allocations/supply", null, "admin");
  assert.equal(Number(supply.json.supply.unallocated), 0);
  assert.equal(supply.json.supply.ok, true);
  const audit = await pg.query("SELECT count(*)::int n FROM public.admin_audit_log WHERE action='allocation_approve'");
  assert.equal(audit.rows[0].n, 2);
});

let schedId;
test("vesting: create draft, activate with approval, user sees computed claimable, admin records capped releases", async () => {
  const start = new Date(Date.now() - 3600_000).toISOString();
  const create = await call("POST", "/api/admin/allocations/vesting", {
    allocationCategory: "team", beneficiaryWallet: W, beneficiaryUserId: U, totalAmount: "1000", startTime: start, cliffSeconds: 600, durationSeconds: 7200,
  }, "admin");
  assert.equal(create.status, 201);
  schedId = create.json.schedule.id;
  assert.equal(create.json.schedule.status, "draft");
  assert.equal((await call("GET", "/api/user/vesting/schedules")).json.schedules.length, 0); // drafts are hidden

  assert.equal((await call("POST", `/api/admin/allocations/vesting/${schedId}/activate`, {}, "admin")).status, 400);
  const act = await call("POST", `/api/admin/allocations/vesting/${schedId}/activate`, { approvalRef: "BOARD-VEST-1" }, "admin");
  assert.equal(act.json.schedule.status, "active");

  const mine = await call("GET", "/api/user/vesting/schedules");
  assert.equal(mine.json.schedules.length, 1);
  const s = mine.json.schedules[0];
  assert.ok(Number(s.claimable) > 450 && Number(s.claimable) < 550, `claimable ${s.claimable}`); // ~half of 7200s elapsed
  assert.equal((await call("GET", "/api/user/vesting/schedules", null, "user2")).json.schedules.length, 0); // not other users'

  const tooMuch = await call("POST", `/api/admin/allocations/vesting/${schedId}/release`, { amount: "900" }, "admin", "release-key-0001");
  assert.equal(tooMuch.status, 409);
  assert.equal((await call("POST", `/api/admin/allocations/vesting/${schedId}/release`, { amount: "100" }, "admin")).status, 400); // key required
  const r1 = await call("POST", `/api/admin/allocations/vesting/${schedId}/release`, { amount: "100" }, "admin", "release-key-0002");
  assert.equal(Number(r1.json.schedule.released_amount), 100);
  const dup = await call("POST", `/api/admin/allocations/vesting/${schedId}/release`, { amount: "100" }, "admin", "release-key-0002");
  assert.equal(Number(dup.json.schedule.released_amount), 100);
  const hist = await call("GET", `/api/admin/allocations/vesting/${schedId}/events`, null, "admin");
  assert.equal(hist.json.events.length, 1);

  const paused = await call("POST", `/api/admin/allocations/vesting/${schedId}/status`, { status: "paused", reason: "audit hold requested" }, "admin");
  assert.equal(paused.json.schedule.status, "paused");
  assert.equal((await call("POST", `/api/admin/allocations/vesting/${schedId}/release`, { amount: "1" }, "admin", "release-key-0003")).status, 409);
});

test("vesting cannot be created beyond its allocation or against an unapproved one", async () => {
  const start = new Date().toISOString();
  const bad = await call("POST", "/api/admin/allocations/vesting", { allocationCategory: "marketing", beneficiaryWallet: W, totalAmount: "1", startTime: start, cliffSeconds: 0, durationSeconds: 10 }, "admin");
  assert.equal(bad.status, 201); // draft is allowed...
  const act = await call("POST", `/api/admin/allocations/vesting/${bad.json.schedule.id}/activate`, { approvalRef: "REF-X" }, "admin");
  assert.ok(act.status >= 400); // ...activation is not (allocation unapproved)
  const invalid = await call("POST", "/api/admin/allocations/vesting", { allocationCategory: "team", beneficiaryWallet: W, totalAmount: "1", startTime: start, cliffSeconds: 20, durationSeconds: 10 }, "admin");
  assert.equal(invalid.status, 400);
});

test("concurrent conversions cannot double-spend a balance (only one pending withdrawal allowed)", async () => {
  await pg.query("INSERT INTO public.ledger_entries (user_id,type,amount,ref_type,ref_id) VALUES ($1,'deposit',100,'t','d1')", [U]);
  const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => call("POST", "/api/user/conversion", { amount: "60", walletAddress: W }, "user", `race-key-000${i}`)));
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  assert.ok(rs.filter((r) => r.status !== 201).every((r) => r.status === 409));
  const bal = (await pg.query("SELECT * FROM public.user_balance($1)", [U])).rows[0];
  assert.equal(Number(bal.available), 40);
  assert.equal(Number(bal.held), 60);
});

test("failed withdrawal recovery via admin releases the hold exactly once, typed confirmation required", async () => {
  const w = (await pg.query("SELECT id FROM public.withdrawal_requests WHERE user_id=$1 AND status='pending'", [U])).rows[0].id;
  await call("PATCH", `/api/admin/withdrawals/${w}/review`, { status: "approved" }, "admin");
  assert.equal((await call("POST", `/api/admin/payouts/${w}/fail`, { release: true, reason: "custody provider rejected" }, "admin")).status, 400);
  const ok = await call("POST", `/api/admin/payouts/${w}/fail`, { release: true, confirm: "RELEASE HOLD", reason: "custody provider rejected" }, "admin");
  assert.equal(ok.json.withdrawal.status, "failed");
  assert.equal(Number((await pg.query("SELECT available FROM public.user_balance($1)", [U])).rows[0].available), 100);
  assert.equal((await call("POST", `/api/admin/payouts/${w}/fail`, { release: true, confirm: "RELEASE HOLD", reason: "custody provider rejected" }, "admin")).status, 409);
  assert.equal(Number((await pg.query("SELECT available FROM public.user_balance($1)", [U])).rows[0].available), 100);
  const events = await call("GET", `/api/admin/payouts/events?module=withdrawal&ref=${w}`, null, "admin");
  assert.ok(events.json.events.some((e) => e.event === "failed_released"), JSON.stringify(events.json.events));
});

test("withdrawal config exposes limits and fee settings; fee is deducted from the net payout", async () => {
  const cfg = await call("GET", "/api/user/withdrawals/config");
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.feeBps, 0);
  const set = await call("PATCH", "/api/admin/payouts/controls", { withdrawal_fee_bps: 250, withdrawal_fee_flat: "0.5", confirm: "CHANGE FINANCIAL CONTROLS", reason: "approved fee schedule v1" }, "admin");
  assert.equal(set.status, 200);
  const bad = await call("PATCH", "/api/admin/payouts/controls", { withdrawal_fee_bps: 5000, confirm: "CHANGE FINANCIAL CONTROLS", reason: "approved fee schedule v1" }, "admin");
  assert.equal(bad.status, 400);
  const mod = await call("PATCH", "/api/admin/payouts/controls", { withdrawal_fee_bps: 1, confirm: "CHANGE FINANCIAL CONTROLS", reason: "approved fee schedule v1" }, "mod");
  assert.equal(mod.status, 403);
  const w = await call("POST", "/api/user/withdrawals", { amount: "50", symbol: "TOKEN", walletAddress: W }, "user", "wd-fee-key-0001");
  assert.equal(w.status, 201);
  const row = (await pg.query("SELECT fee_amount FROM public.withdrawal_requests WHERE id=$1", [w.json.withdrawalId])).rows[0];
  assert.equal(Number(row.fee_amount), 1.75); // 2.5% of 50 + 0.5 flat
});
