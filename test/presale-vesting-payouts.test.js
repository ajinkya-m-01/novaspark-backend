// Real-SQL (PGlite) tests for migration 0024: presale, replay protection, vesting, allocations,
// withdrawal payout pipeline, background jobs and reconciliation.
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

const { vestedAmount, claimableAmount } = await import("../src/lib/vesting.js");
const { units } = await import("../src/lib/amounts.js");

let pg;
const U1 = randomUUID(), U2 = randomUUID(), ADMIN = randomUUID(), ADMIN2 = randomUUID();
const W1 = "0x" + "a1".repeat(20), W2 = "0x" + "b2".repeat(20), WX = "0x" + "c3".repeat(20);
const hash = (n) => "0x" + n.toString(16).padStart(64, "0");

const q = (sql, params) => pg.query(sql, params);
const expectErr = async (p, code) => {
  await assert.rejects(p, (e) => { assert.match(String(e.message), new RegExp(code)); return true; });
};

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
  const baseline = fs.readFileSync(path.resolve("sql/BASELINE.sql"), "utf8")
    .replace(/CREATE EXTENSION IF NOT EXISTS[^;]*;/gi, "")
    .replace(/CREATE INDEX IF NOT EXISTS \S+\s+ON public\.profiles USING gin \([^)]+gin_trgm_ops\);/gi, "");
  await pg.exec(baseline);
  // 0024 on its own must also be re-runnable on top of the baseline (idempotent)
  await pg.exec(fs.readFileSync(path.resolve("sql/0024_presale_transfers_vesting_payouts.sql"), "utf8"));

  for (const [id, n, admin] of [[U1, 1, false], [U2, 2, false], [ADMIN, 3, true], [ADMIN2, 4, true]]) {
    await q("INSERT INTO auth.users (id, email) VALUES ($1, $2)", [id, `u${n}@example.com`]);
    await q("UPDATE public.profiles SET is_admin=$2, role=$3, kyc_status='approved', status='active' WHERE id=$1", [id, admin, admin ? "admin" : "user"]);
  }
  await q("INSERT INTO public.wallets (user_id, address, chain_id) VALUES ($1,$2,97),($3,$4,97)", [U1, W1, U2, W2]);
});

after(async () => { await pg?.close(); });

test("claim_tx_hash blocks cross-module replay but is idempotent for the same owner", async () => {
  await q("SELECT public.claim_tx_hash($1,'transfer','a')", [hash(1)]);
  await q("SELECT public.claim_tx_hash($1,'transfer','a')", [hash(1).toUpperCase().replace("0X", "0x")]);
  await expectErr(q("SELECT public.claim_tx_hash($1,'presale_payment','b')", [hash(1)]), "DUPLICATE_TX_HASH");
  await expectErr(q("SELECT public.claim_tx_hash($1,'transfer','a')", ["0x1234"]), "INVALID_TX_HASH");
});

test("used_tx_hashes also rejects hashes already consumed by legacy modules", async () => {
  await q("INSERT INTO public.withdrawal_requests (user_id, amount, wallet_address, status, tx_hash) VALUES ($1, 1, $2, 'processed', $3)", [U1, W1, hash(2)]);
  await expectErr(q("SELECT public.claim_tx_hash($1,'presale_payment','x')", [hash(2)]), "DUPLICATE_TX_HASH");
});

let roundId;
test("presale is disabled until pricing, allocation, compliance and payment are all approved", async () => {
  const r = await q(`INSERT INTO public.presale_rounds (round_number, name, price_usd, hard_cap, min_per_wallet, max_per_wallet, start_time, end_time, status)
    VALUES (1,'R1',0.5,1000,10,500, now() - interval '1 day', now() + interval '1 day','active') RETURNING id`);
  roundId = r.rows[0].id;
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,100,$3,'idem-key-0001')", [U1, roundId, W1]), "PRESALE_NOT_CONFIGURED");
  await q("UPDATE public.presale_settings SET pricing_approved=true, allocation_approved=true, compliance_approved=true, purchases_enabled=true WHERE id=1");
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,100,$3,'idem-key-0001')", [U1, roundId, W1]), "PRESALE_NOT_CONFIGURED"); // payment still unapproved
  await q("UPDATE public.presale_settings SET payment_approved=true WHERE id=1");
});

test("purchase validation: KYC, wallet ownership, min/max, supply and suspension", async () => {
  await q("UPDATE public.profiles SET kyc_status='pending' WHERE id=$1", [U2]);
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,100,$3,'idem-key-0002')", [U2, roundId, W2]), "KYC_REQUIRED");
  await q("UPDATE public.profiles SET kyc_status='approved' WHERE id=$1", [U2]);
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,100,$3,'idem-key-0003')", [U2, roundId, WX]), "WALLET_NOT_LINKED");
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,5,$3,'idem-key-0004')", [U2, roundId, W2]), "BELOW_MINIMUM");
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,501,$3,'idem-key-0005')", [U2, roundId, W2]), "ABOVE_MAXIMUM");
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,100,$3,'short')", [U2, roundId, W2]), "IDEMPOTENCY_KEY_REQUIRED");
  await q("UPDATE public.presale_settings SET suspended=true WHERE id=1");
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,100,$3,'idem-key-0006')", [U2, roundId, W2]), "PRESALE_SUSPENDED");
  await q("UPDATE public.presale_settings SET suspended=false WHERE id=1");
});

let purchase;
test("purchase reserves supply, is idempotent, and is cancellable with reservation release", async () => {
  const a = await q("SELECT * FROM public.create_token_purchase($1,$2,100,$3,'idem-key-1001')", [U1, roundId, W1]);
  purchase = a.rows[0];
  assert.equal(Number(purchase.payment_amount), 50); // 100 * 0.5
  const again = await q("SELECT * FROM public.create_token_purchase($1,$2,100,$3,'idem-key-1001')", [U1, roundId, W1]);
  assert.equal(again.rows[0].id, purchase.id);
  let round = (await q("SELECT sold, reserved FROM public.presale_rounds WHERE id=$1", [roundId])).rows[0];
  assert.equal(Number(round.reserved), 100);

  const b = (await q("SELECT * FROM public.create_token_purchase($1,$2,50,$3,'idem-key-1002')", [U1, roundId, W1])).rows[0];
  await q("SELECT * FROM public.fail_token_purchase($1,'changed my mind',$2,'cancelled')", [b.id, U1]);
  round = (await q("SELECT sold, reserved FROM public.presale_rounds WHERE id=$1", [roundId])).rows[0];
  assert.equal(Number(round.reserved), 100);
  await expectErr(q("SELECT * FROM public.fail_token_purchase($1,'again',$2,'cancelled')", [b.id, U1]), "INVALID_PURCHASE_STATE");
});

test("per-wallet maximum counts pending purchases; supply can never be oversold under concurrency", async () => {
  await expectErr(q("SELECT * FROM public.create_token_purchase($1,$2,450,$3,'idem-key-1003')", [U1, roundId, W1]), "ABOVE_MAXIMUM");
  // hard cap 1000, 100 reserved. U2 buys 500 → 600 used. Two more concurrent 300s: only one fits under 1000? 600+300=900 ok, +300=1200 no.
  await q("SELECT * FROM public.create_token_purchase($1,$2,500,$3,'idem-key-2001')", [U2, roundId, W2]);
  await q("UPDATE public.presale_rounds SET max_per_wallet = 1000 WHERE id=$1", [roundId]);
  await q("UPDATE public.presale_rounds SET hard_cap = 1000 WHERE id=$1", [roundId]);
  await q("INSERT INTO public.wallets (user_id, address, chain_id) VALUES ($1,$2,97) ON CONFLICT DO NOTHING", [U1, W1]);
  const results = await Promise.allSettled([
    q("SELECT * FROM public.create_token_purchase($1,$2,300,$3,'idem-key-3001')", [U1, roundId, W1]),
    q("SELECT * FROM public.create_token_purchase($1,$2,300,$3,'idem-key-3002')", [U2, roundId, W2]),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const round = (await q("SELECT sold, reserved, hard_cap FROM public.presale_rounds WHERE id=$1", [roundId])).rows[0];
  assert.ok(Number(round.sold) + Number(round.reserved) <= Number(round.hard_cap));
});

test("payment verification: amount check, simulation gate, replay protection, delivery tracking", async () => {
  await expectErr(q("SELECT * FROM public.verify_token_purchase_payment($1,$2,49,$3,false)", [purchase.id, hash(10), ADMIN]), "PAYMENT_AMOUNT_MISMATCH");
  await q("UPDATE public.presale_settings SET test_mode=false WHERE id=1");
  await expectErr(q("SELECT * FROM public.verify_token_purchase_payment($1,$2,50,$3,true)", [purchase.id, hash(10), ADMIN]), "SIMULATION_DISABLED");
  await q("UPDATE public.presale_settings SET test_mode=true WHERE id=1");

  const ok = (await q("SELECT * FROM public.verify_token_purchase_payment($1,$2,50,$3,false)", [purchase.id, hash(10), ADMIN])).rows[0];
  assert.equal(ok.status, "payment_verified");
  const same = (await q("SELECT * FROM public.verify_token_purchase_payment($1,$2,50,$3,false)", [purchase.id, hash(10), ADMIN])).rows[0];
  assert.equal(same.id, ok.id); // idempotent re-verify

  // a second purchase cannot reuse the same payment hash
  const p2 = (await q("SELECT * FROM public.create_token_purchase($1,$2,20,$3,'idem-key-4001')", [U1, roundId, W1])).rows[0];
  await expectErr(q("SELECT * FROM public.verify_token_purchase_payment($1,$2,10,$3,false)", [p2.id, hash(10), ADMIN]), "DUPLICATE_TX_HASH");
  // and a payment hash cannot double as a transfer or withdrawal hash
  await expectErr(q("SELECT public.claim_tx_hash($1,'withdrawal','w')", [hash(10)]), "DUPLICATE_TX_HASH");

  const d = (await q("SELECT * FROM public.mark_purchase_delivered($1,$2,$3)", [purchase.id, hash(11), ADMIN])).rows[0];
  assert.equal(d.status, "delivered");
  const tx = (await q("SELECT count(*)::int AS n FROM public.transactions WHERE tx_hash=$1 AND type='buy'", [hash(11)])).rows[0];
  assert.equal(tx.n, 1);
  await expectErr(q("SELECT * FROM public.fail_token_purchase($1,'late',$2,'failed')", [purchase.id, ADMIN]), "INVALID_PURCHASE_STATE");
});

test("expired purchases release their reservation", async () => {
  const before = Number((await q("SELECT reserved FROM public.presale_rounds WHERE id=$1", [roundId])).rows[0].reserved);
  const p = (await q("SELECT * FROM public.create_token_purchase($1,$2,10,$3,'idem-key-5001')", [U1, roundId, W1])).rows[0];
  await q("UPDATE public.token_purchases SET expires_at = now() - interval '1 minute' WHERE id=$1", [p.id]);
  const n = (await q("SELECT public.expire_stale_purchases() AS n")).rows[0].n;
  assert.ok(n >= 1);
  assert.equal(Number((await q("SELECT reserved FROM public.presale_rounds WHERE id=$1", [roundId])).rows[0].reserved), before);
  await expectErr(q("SELECT * FROM public.verify_token_purchase_payment($1,$2,5,$3,false)", [p.id, hash(12), ADMIN]), "INVALID_PURCHASE_STATE");
});

test("allocations start as unapproved drafts and can never exceed the fixed 10,000,000 supply", async () => {
  const rows = (await q("SELECT category, status, token_amount FROM public.token_allocations ORDER BY category")).rows;
  assert.equal(rows.length, 7);
  assert.ok(rows.every((r) => r.status === "draft" && r.token_amount === null));
  await q("SELECT * FROM public.admin_set_token_allocation($1,'team',2000000,$2,'BOARD-MIN-1','x')", [ADMIN, W1]);
  await q("SELECT * FROM public.admin_set_token_allocation($1,'treasury',3000000,$2,'BOARD-MIN-1','x')", [ADMIN, W2]);
  await expectErr(q("SELECT * FROM public.admin_set_token_allocation($1,'liquidity',5000001,NULL,'BOARD-MIN-2','x')", [ADMIN]), "ALLOCATION_EXCEEDS_MAX_SUPPLY");
  await expectErr(q("SELECT * FROM public.admin_set_token_allocation($1,'liquidity',1,NULL,'','x')", [ADMIN]), "APPROVAL_REFERENCE_REQUIRED");
  await q("SELECT * FROM public.admin_set_token_allocation($1,'liquidity',5000000,NULL,'BOARD-MIN-2','x')", [ADMIN]);
  const supply = (await q("SELECT public.token_supply_reconciliation() AS s")).rows[0].s;
  assert.equal(Number(supply.approved_allocated), 10000000);
  assert.equal(Number(supply.unallocated), 0);
  assert.equal(supply.ok, true);
});

let sched;
test("vesting: cliff, linear release, claimable maths match the JS implementation and never over-release", async () => {
  const alloc = (await q("SELECT id FROM public.token_allocations WHERE category='team'")).rows[0].id;
  const start = new Date(Date.now() - 50 * 1000);
  const ins = await q(`INSERT INTO public.vesting_schedules (allocation_id, beneficiary_user_id, beneficiary_wallet, total_amount, start_time, cliff_seconds, duration_seconds, status, approval_ref)
     VALUES ($1,$2,$3,1000,$4,10,100,'active','BOARD-V-1') RETURNING *`, [alloc, U1, W1, start.toISOString()]);
  sched = ins.rows[0];
  const claimableSql = Number((await q("SELECT public.vesting_claimable($1) AS c", [sched.id])).rows[0].c);
  const js = Number(claimableAmount({ ...sched, status: "active" }) / 10n ** 18n);
  assert.ok(Math.abs(claimableSql - js) <= 10 + 1, `sql ${claimableSql} vs js ${js}`);
  assert.ok(claimableSql >= 490 && claimableSql <= 520);

  // pure maths: before cliff 0, at cliff proportional, after end full
  const s = { total_amount: "1000", released_amount: "0", start_time: "2030-01-01T00:00:00Z", cliff_seconds: 100, duration_seconds: 1000, status: "active" };
  assert.equal(vestedAmount(s, new Date("2029-12-31T00:00:00Z")), 0n);
  assert.equal(vestedAmount(s, new Date("2030-01-01T00:01:39Z")), 0n);
  assert.equal(vestedAmount(s, new Date("2030-01-01T00:01:40Z")), units("100"));
  assert.equal(vestedAmount(s, new Date("2030-01-01T00:08:20Z")), units("500"));
  assert.equal(vestedAmount(s, new Date("2031-01-01T00:00:00Z")), units("1000"));
  const odd = { ...s, total_amount: "1", duration_seconds: 3, cliff_seconds: 0 };
  assert.ok(vestedAmount(odd, new Date("2030-01-01T00:00:01Z")) <= units("1") / 3n); // floors, never rounds up
});

test("vesting releases are capped by the claimable amount and deduplicated by idempotency key", async () => {
  await expectErr(q("SELECT * FROM public.admin_record_vesting_release($1,900,NULL,'rel-key-0001',$2)", [sched.id, ADMIN]), "EXCEEDS_CLAIMABLE");
  const r1 = (await q("SELECT * FROM public.admin_record_vesting_release($1,100,$2,'rel-key-0002',$3)", [sched.id, hash(20), ADMIN])).rows[0];
  assert.equal(Number(r1.released_amount), 100);
  const dup = (await q("SELECT * FROM public.admin_record_vesting_release($1,100,$2,'rel-key-0002',$3)", [sched.id, hash(20), ADMIN])).rows[0];
  assert.equal(Number(dup.released_amount), 100); // duplicate claim ignored
  await expectErr(q("SELECT * FROM public.admin_record_vesting_release($1,10,$2,'rel-key-0003',$3)", [sched.id, hash(20), ADMIN]), "DUPLICATE_TX_HASH");
  await q("UPDATE public.vesting_schedules SET status='paused' WHERE id=$1", [sched.id]);
  await expectErr(q("SELECT * FROM public.admin_record_vesting_release($1,1,NULL,'rel-key-0005',$2)", [sched.id, ADMIN]), "VESTING_NOT_ACTIVE");
  await q("UPDATE public.vesting_schedules SET status='active' WHERE id=$1", [sched.id]);
});

test("vesting schedules cannot exceed their approved allocation or use an unapproved one", async () => {
  const mkt = (await q("SELECT id FROM public.token_allocations WHERE category='marketing'")).rows[0].id;
  await expectErr(q(`INSERT INTO public.vesting_schedules (allocation_id, beneficiary_wallet, total_amount, start_time, duration_seconds, status, approval_ref)
    VALUES ($1,$2,10,now(),100,'active','X-REF')`, [mkt, W1]), "ALLOCATION_NOT_APPROVED");
  const team = (await q("SELECT id FROM public.token_allocations WHERE category='team'")).rows[0].id;
  await expectErr(q(`INSERT INTO public.vesting_schedules (allocation_id, beneficiary_wallet, total_amount, start_time, duration_seconds, status, approval_ref)
    VALUES ($1,$2,2000000,now(),100,'active','X-REF')`, [team, W1]), "VESTING_EXCEEDS_ALLOCATION");
  await expectErr(q("SELECT * FROM public.admin_set_token_allocation($1,'team',1,NULL,'BOARD-MIN-3','x')", [ADMIN]), "ALLOCATION_LOCKED_BY_VESTING");
});

// ── Withdrawals ─────────────────────────────────────────────────────────────
const credit = (uid, amt, type = "deposit", ref = randomUUID()) =>
  q("INSERT INTO public.ledger_entries (user_id, type, amount, ref_type, ref_id) VALUES ($1,$2,$3,'test',$4)", [uid, type, amt, ref]);
const wd = (uid, amt, addr, idem) =>
  q("SELECT public.user_panel_withdrawal_create($1, $2::jsonb) AS id", [uid, JSON.stringify({ amount: String(amt), symbol: "TOKEN", walletAddress: addr, ...(idem ? { idempotencyKey: idem } : {}) })]);
const balance = async (uid) => (await q("SELECT * FROM public.user_balance($1)", [uid])).rows[0];

test("withdrawal: atomic hold, configurable fee, idempotency and duplicate-pending prevention", async () => {
  await credit(U1, 1000);
  await q("UPDATE public.financial_controls SET withdrawal_fee_bps = 100, withdrawal_fee_flat = 1 WHERE id = 1");
  const id1 = (await wd(U1, 100, W1, "wd-idem-0001")).rows[0].id;
  const id1b = (await wd(U1, 100, W1, "wd-idem-0001")).rows[0].id;
  assert.equal(id1, id1b);
  const w = (await q("SELECT fee_amount, status FROM public.withdrawal_requests WHERE id=$1", [id1])).rows[0];
  assert.equal(Number(w.fee_amount), 2); // 1% of 100 + flat 1
  assert.equal(Number((await balance(U1)).available), 900);
  await expectErr(wd(U1, 10, W1, "wd-idem-0002"), "WITHDRAWAL_PENDING");
  await q("UPDATE public.financial_controls SET withdrawals_paused = true WHERE id = 1");
  await expectErr(wd(U2, 10, W2, "wd-idem-0003"), "WITHDRAWALS_PAUSED");
  await q("UPDATE public.financial_controls SET withdrawals_paused = false, withdrawal_fee_bps = 0, withdrawal_fee_flat = 0 WHERE id = 1");
  await q("SELECT * FROM public.user_panel_withdrawal_cancel($1,$2)", [U1, id1]);
  assert.equal(Number((await balance(U1)).available), 1000);
});

let wid;
test("payout gate: needs a verified on-chain reserve that fully backs all balances", async () => {
  wid = (await wd(U1, 100, W1, "wd-idem-0010")).rows[0].id;
  await q("SELECT * FROM public.admin_withdrawal_review($1,$2,'approved',NULL)", [ADMIN, wid]);
  await expectErr(q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, wid]), "UNBACKED_NO_VERIFIED_RESERVE");
  const liability = Number((await q("SELECT public.ledger_total_liability() AS l")).rows[0].l);
  assert.ok(liability >= 1000);
  await q("INSERT INTO public.reserve_snapshots (chain_id, token_address, holder_address, verified_balance, block_number) VALUES (97,$1,$1,$2,1)", [W1, liability - 1]);
  await expectErr(q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, wid]), "UNBACKED_UNDERCOLLATERALIZED");
  await q("INSERT INTO public.reserve_snapshots (chain_id, token_address, holder_address, verified_balance, block_number, observed_at) VALUES (97,$1,$1,$2,2, now() - interval '2 hours')", [W1, liability + 1000]);
  // latest snapshot (by observed_at) is still the undercollateralised one
  await expectErr(q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, wid]), "UNBACKED_UNDERCOLLATERALIZED");
  await q("INSERT INTO public.reserve_snapshots (chain_id, token_address, holder_address, verified_balance, block_number) VALUES (97,$1,$1,$2,3)", [W1, liability + 1000]);
});

test("payout gate: unbacked admin adjustments are not redeemable, unlinked wallets are rejected, dual approval enforced", async () => {
  await credit(U2, 500, "adjustment");
  const w2 = (await wd(U2, 50, W2, "wd-idem-0020")).rows[0].id;
  await q("SELECT * FROM public.admin_withdrawal_review($1,$2,'approved',NULL)", [ADMIN, w2]);
  await q("INSERT INTO public.reserve_snapshots (chain_id, token_address, holder_address, verified_balance, block_number) VALUES (97,$1,$1,$2,4)", [W1, 10_000_000]);
  await expectErr(q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, w2]), "NOT_REDEEMABLE");

  await credit(U2, 500, "deposit");
  await q("UPDATE public.withdrawal_requests SET wallet_address=$1 WHERE id=$2", [WX, w2]);
  await expectErr(q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, w2]), "WALLET_NOT_LINKED");
  await q("UPDATE public.withdrawal_requests SET wallet_address=$1 WHERE id=$2", [W2, w2]);
  await q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, w2]); // now redeemable via deposit

  await q("UPDATE public.financial_controls SET dual_approval_threshold = 100 WHERE id = 1");
  await expectErr(q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, wid]), "SECOND_APPROVAL_REQUIRED");
  await q("UPDATE public.withdrawal_requests SET reviewed_by=$1 WHERE id=$2", [ADMIN, wid]);
  await expectErr(q("SELECT * FROM public.admin_withdrawal_second_approve($1,$2)", [ADMIN, wid]), "SECOND_APPROVER_MUST_DIFFER");
  await q("SELECT * FROM public.admin_withdrawal_second_approve($1,$2)", [ADMIN2, wid]);
  const job = (await q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, wid])).rows[0];
  assert.equal(job.job_type, "withdrawal_payout");
  const again = (await q("SELECT * FROM public.queue_withdrawal_payout($1,$2)", [ADMIN, wid])).rows[0];
  assert.equal(again.id, job.id); // one job per withdrawal
  await q("UPDATE public.financial_controls SET dual_approval_threshold = NULL WHERE id = 1");
});

test("settlement: submit → settle posts a single ledger payment; replays and double-settles are harmless", async () => {
  const before = await balance(U1);
  await q("SELECT * FROM public.withdrawal_mark_submitted($1,$2,NULL)", [wid, hash(30)]);
  await expectErr(q("SELECT * FROM public.withdrawal_mark_submitted($1,$2,NULL)", [wid, hash(31)]), "INVALID_STATUS_TRANSITION");
  const s1 = (await q("SELECT * FROM public.withdrawal_settle($1,$2,500,6,NULL)", [wid, hash(30)])).rows[0];
  assert.equal(s1.status, "processed");
  const s2 = (await q("SELECT * FROM public.withdrawal_settle($1,$2,500,6,NULL)", [wid, hash(30)])).rows[0];
  assert.equal(s2.status, "processed");
  const paid = (await q("SELECT count(*)::int n FROM public.ledger_entries WHERE ref_id=$1 AND type='withdrawal_paid'", [wid])).rows[0].n;
  assert.equal(paid, 1);
  const after = await balance(U1);
  assert.equal(Number(after.available), Number(before.available));
  assert.equal(Number(after.held), 0);
  // the settlement hash can't be reused by another module
  await expectErr(q("SELECT public.claim_tx_hash($1,'transfer','z')", [hash(30)]), "DUPLICATE_TX_HASH");
});

test("failed payouts either stay retryable (hold kept) or release the hold exactly once", async () => {
  await credit(U1, 300);
  const w3 = (await wd(U1, 50, W1, "wd-idem-0030")).rows[0].id;
  await q("SELECT * FROM public.admin_withdrawal_review($1,$2,'approved',NULL)", [ADMIN, w3]);
  await q("SELECT * FROM public.withdrawal_mark_submitted($1,$2,NULL)", [w3, hash(40)]);
  const heldBefore = Number((await balance(U1)).held);
  const retry = (await q("SELECT * FROM public.withdrawal_fail_payout($1,'tx reverted',NULL,false)", [w3])).rows[0];
  assert.equal(retry.status, "approved");
  assert.equal(retry.tx_hash, null);
  assert.equal(Number((await balance(U1)).held), heldBefore); // hold untouched
  const before = Number((await balance(U1)).available);
  const rel = (await q("SELECT * FROM public.withdrawal_fail_payout($1,'permanent failure',NULL,true)", [w3])).rows[0];
  assert.equal(rel.status, "failed");
  assert.equal(Number((await balance(U1)).available), before + 50);
  await expectErr(q("SELECT * FROM public.withdrawal_fail_payout($1,'again',NULL,true)", [w3]), "INVALID_STATUS_TRANSITION");
  assert.equal(Number((await balance(U1)).available), before + 50); // not released twice
});

test("transfers: duplicate tx hash and duplicate idempotency key are rejected / replayed safely", async () => {
  const t = (await q("SELECT * FROM public.record_token_transfer($1,$2,$3,5,97,$4,21000,'tr-idem-0001')", [U1, W1, WX, hash(50)])).rows[0];
  const same = (await q("SELECT * FROM public.record_token_transfer($1,$2,$3,5,97,$4,21000,'tr-idem-0001')", [U1, W1, WX, hash(50)])).rows[0];
  assert.equal(t.id, same.id);
  await expectErr(q("SELECT * FROM public.record_token_transfer($1,$2,$3,5,97,$4,21000,'tr-idem-0002')", [U1, W1, WX, hash(50)]), "DUPLICATE_TX_HASH");
  await expectErr(q("SELECT * FROM public.record_token_transfer($1,$2,$3,5,97,$4,21000,'tr-idem-0003')", [U1, W2, WX, hash(51)]), "WALLET_NOT_LINKED");
  const ok = (await q("SELECT * FROM public.settle_token_transfer($1,true,10,$2,6,NULL)", [t.id, hash(99)])).rows[0];
  assert.equal(ok.status, "confirmed");
  const noop = (await q("SELECT * FROM public.settle_token_transfer($1,false,NULL,NULL,0,'x')", [t.id])).rows[0];
  assert.equal(noop.status, "confirmed"); // terminal state is immutable
  await q("UPDATE public.financial_controls SET transfers_paused=true WHERE id=1");
  await expectErr(q("SELECT * FROM public.record_token_transfer($1,$2,$3,5,97,$4,21000,'tr-idem-0004')", [U1, W1, WX, hash(52)]), "TRANSFERS_PAUSED");
  await q("UPDATE public.financial_controls SET transfers_paused=false WHERE id=1");
});

test("background jobs: leased exclusively, retried with backoff, dead-lettered after max attempts, idempotent enqueue", async () => {
  const j = (await q("SELECT * FROM public.enqueue_job('demo','{\"a\":1}','job-idem-1',now(),2)")).rows[0];
  const j2 = (await q("SELECT * FROM public.enqueue_job('demo','{\"a\":1}','job-idem-1',now(),2)")).rows[0];
  assert.equal(j.id, j2.id);
  const c1 = (await q("SELECT * FROM public.claim_next_job('w1', ARRAY['demo'], 60)")).rows[0];
  assert.equal(c1.id, j.id);
  const none = (await q("SELECT * FROM public.claim_next_job('w2', ARRAY['demo'], 60)")).rows[0];
  assert.equal(none.id, null); // leased: other worker gets nothing
  await expectErr(q("SELECT * FROM public.complete_job($1,'w2','{}')", [j.id]), "JOB_NOT_OWNED");
  const f1 = (await q("SELECT * FROM public.fail_job($1,'w1','boom',0,false)", [j.id])).rows[0];
  assert.equal(f1.status, "queued");
  await q("SELECT * FROM public.claim_next_job('w1', ARRAY['demo'], 60)");
  const f2 = (await q("SELECT * FROM public.fail_job($1,'w1','boom again',0,false)", [j.id])).rows[0];
  assert.equal(f2.status, "dead");
  const j3 = (await q("SELECT * FROM public.enqueue_job('demo','{}','job-idem-2')")).rows[0];
  await q("SELECT * FROM public.claim_next_job('w1', ARRAY['demo'], 60)");
  const done = (await q("SELECT * FROM public.complete_job($1,'w1','{\"ok\":true}')", [j3.id])).rows[0];
  assert.equal(done.status, "succeeded");
});

test("an expired job lease is reclaimed by another worker", async () => {
  const j = (await q("SELECT * FROM public.enqueue_job('lease','{}','job-idem-3')")).rows[0];
  await q("SELECT * FROM public.claim_next_job('crashed', ARRAY['lease'], 60)");
  await q("UPDATE public.background_jobs SET locked_until = now() - interval '1 second' WHERE id=$1", [j.id]);
  const re = (await q("SELECT * FROM public.claim_next_job('rescuer', ARRAY['lease'], 60)")).rows[0];
  assert.equal(re.id, j.id);
  assert.equal(re.locked_by, "rescuer");
});

test("financial reconciliation flags undercollateralisation and negative balances", async () => {
  await q("DELETE FROM public.reserve_snapshots");
  const unverifiable = (await q("SELECT * FROM public.run_financial_reconciliation($1)", [ADMIN])).rows[0];
  assert.equal(unverifiable.status, "unverifiable");
  await q("INSERT INTO public.reserve_snapshots (chain_id, token_address, holder_address, verified_balance, block_number) VALUES (97,$1,$1,1,9)", [W1]);
  const bad = (await q("SELECT * FROM public.run_financial_reconciliation($1)", [ADMIN])).rows[0];
  assert.equal(bad.status, "discrepancy");
  assert.ok(bad.discrepancies.some((d) => d.code === "UNDERCOLLATERALIZED"));
  await q("INSERT INTO public.reserve_snapshots (chain_id, token_address, holder_address, verified_balance, block_number) VALUES (97,$1,$1,100000000,10)", [W1]);
  const good = (await q("SELECT * FROM public.run_financial_reconciliation($1)", [ADMIN])).rows[0];
  assert.equal(good.status, "ok");
  assert.equal(good.backed, true);
});

test("financial_events is append-only and all new tables deny client writes", async () => {
  await expectErr(q("UPDATE public.financial_events SET event='tampered'"), "FINANCIAL_EVENTS_IMMUTABLE");
  await expectErr(q("DELETE FROM public.financial_events"), "FINANCIAL_EVENTS_IMMUTABLE");
  const tables = ["used_tx_hashes", "token_purchases", "token_allocations", "vesting_schedules", "token_transfers", "background_jobs", "reserve_snapshots", "presale_settings"];
  for (const t of tables) {
    const r = await q("SELECT has_table_privilege('authenticated', $1, 'INSERT') ins, has_table_privilege('authenticated', $1, 'UPDATE') upd, has_table_privilege('anon', $1, 'SELECT') anon_sel", [`public.${t}`]);
    assert.deepEqual(r.rows[0], { ins: false, upd: false, anon_sel: false }, t);
  }
  const fn = await q("SELECT has_function_privilege('authenticated','public.queue_withdrawal_payout(uuid,uuid)','EXECUTE') a, has_function_privilege('anon','public.claim_tx_hash(text,text,text)','EXECUTE') b");
  assert.deepEqual(fn.rows[0], { a: false, b: false });
});
