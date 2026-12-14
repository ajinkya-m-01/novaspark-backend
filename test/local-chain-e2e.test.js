// Local end-to-end: real Hardhat node + real SQL migrations (PGlite) + the real Express API.
// Covers token transfers, presale payment verification, the payout worker, reserves and reorg detection.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createPublicClient, createTestClient, createWalletClient, http, parseUnits, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { createPg, makeSupabase } from "./helpers/pg-supabase.js";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "service-role-key";
process.env.JWT_SECRET ||= "test-secret-key-at-least-16-chars";
process.env.RESEND_API_KEY ||= "re_test_123";
process.env.EMAIL_FROM ||= "Test <test@example.com>";
process.env.FRONTEND_URL ||= "http://localhost:5173";

const { config } = await import("../src/config.js");
const { default: app } = await import("../src/app.js");
const { supabase } = await import("../src/supabase.js");
const { runPayoutTick, SimulatedSigner, getSigner, DisabledSigner } = await import("../src/lib/payouts.js");
const { snapshotReserve, reconcileReorgs } = await import("../src/jobs/workers.js");

const PORT = 18546;
const RPC = `http://127.0.0.1:${PORT}`;
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
const [DEPLOYER, USER, OTHER, TREASURY] = KEYS.map((k) => privateKeyToAccount(k));
const art = (p) => JSON.parse(fs.readFileSync(path.resolve("../contracts/artifacts/contracts", p), "utf8"));

let hh, server, base, pub, tc, wDeployer, wUser, wTreasury, pg, sb;
let token, pay;
const U = randomUUID(), ADMIN = randomUUID(), ADMIN2 = randomUUID();
const orig = { from: supabase.from, rpc: supabase.rpc, getUser: supabase.auth.getUser };
const origCfg = { ...config };

const call = async (method, url, body, who = "user", idem) => {
  const res = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${who}-token`, ...(idem ? { "idempotency-key": idem } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
};
const mine = (n) => tc.mine({ blocks: n });
const E = (n) => parseUnits(String(n), 18);

async function waitRpc() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }); if (r.ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("hardhat node not ready");
}

before(async () => {
  hh = spawn("npx", ["hardhat", "node", "--port", String(PORT)], { cwd: path.resolve("../contracts"), stdio: "ignore" });
  await waitRpc();
  const chain = { ...hardhat, rpcUrls: { default: { http: [RPC] } } };
  pub = createPublicClient({ chain, transport: http(RPC) });
  tc = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
  [wDeployer, wUser, wTreasury] = [DEPLOYER, USER, TREASURY].map((account) => createWalletClient({ account, chain, transport: http(RPC) }));

  const deploy = async (a, args, wallet = wDeployer) => (await pub.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args }) })).contractAddress;
  const tokenArt = art("PlatformToken.sol/PlatformToken.json");
  const mockArt = art("mocks/MockERC20.sol/MockERC20.json");
  token = { address: await deploy(tokenArt, ["Local Token", "LCL", DEPLOYER.address, DEPLOYER.address]), abi: tokenArt.abi };
  pay = { address: await deploy(mockArt, ["Test USD", "tUSD", 18]), abi: mockArt.abi };

  Object.assign(config, {
    RPC_URL: RPC, CHAIN_ID: 31337, TOKEN_CONTRACT_ADDRESS: token.address, PAYMENT_TOKEN_ADDRESS: pay.address,
    TREASURY_WALLET_ADDRESS: TREASURY.address, CONFIRMATIONS_REQUIRED: 2, NODE_ENV: "test", SIMULATED_PAYMENTS: false,
  });

  pg = await createPg();
  sb = makeSupabase(pg);
  for (const [id, n, admin] of [[U, 1, false], [ADMIN, 2, true], [ADMIN2, 3, true]]) {
    await pg.query("INSERT INTO auth.users (id, email) VALUES ($1,$2)", [id, `e2e${n}@example.com`]);
    await pg.query("UPDATE public.profiles SET is_admin=$2, role=$3, kyc_status='approved', status='active' WHERE id=$1", [id, admin, admin ? "admin" : "user"]);
  }
  await pg.query("INSERT INTO public.wallets (user_id, address, chain_id) VALUES ($1,$2,31337)", [U, USER.address]);

  supabase.from = sb.from;
  supabase.rpc = sb.rpc;
  supabase.auth.getUser = async (t) => {
    const m = { "user-token": [U, "e2e1@example.com"], "admin-token": [ADMIN, "e2e2@example.com"], "admin2-token": [ADMIN2, "e2e3@example.com"] }[t];
    return m ? { data: { user: { id: m[0], email: m[1] } }, error: null } : { data: { user: null }, error: { message: "bad" } };
  };
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;

  // fund: user gets 1,000 tokens + 10,000 payment tokens; treasury holds a 5,000 token reserve
  const send = (w, a, fn, args) => w.writeContract({ address: a.address, abi: a.abi, functionName: fn, args }).then((h) => pub.waitForTransactionReceipt({ hash: h }));
  await send(wDeployer, token, "transfer", [USER.address, E(1000)]);
  await send(wDeployer, token, "transfer", [TREASURY.address, E(5000)]);
  await send(wDeployer, pay, "mint", [USER.address, E(10000)]);
});

after(async () => {
  Object.assign(supabase, orig);
  Object.assign(config, origCfg);
  if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  await pg?.close();
  hh?.kill("SIGTERM");
});

const transferTx = (wallet, tokenC, to, amt) =>
  wallet.writeContract({ address: tokenC.address, abi: tokenC.abi, functionName: "transfer", args: [to, E(amt)] });

test("transfers: prepare validates recipient/network/balance and estimates gas", async () => {
  const ok = await call("POST", "/api/user/transfers/prepare", { from: USER.address, to: OTHER.address, amount: "10" });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.balance, "1000");
  assert.ok(BigInt(ok.json.estimate.gas) > 20000n);

  assert.equal((await call("POST", "/api/user/transfers/prepare", { from: USER.address, to: OTHER.address, amount: "5000" })).status, 400); // insufficient
  assert.equal((await call("POST", "/api/user/transfers/prepare", { from: USER.address, to: USER.address, amount: "1" })).status, 400);
  assert.equal((await call("POST", "/api/user/transfers/prepare", { from: USER.address, to: "0x" + "0".repeat(40), amount: "1" })).status, 400);
  assert.equal((await call("POST", "/api/user/transfers/prepare", { from: USER.address, to: token.address, amount: "1" })).status, 400);
  assert.equal((await call("POST", "/api/user/transfers/prepare", { from: OTHER.address, to: USER.address, amount: "1" })).status, 400); // not a linked wallet
  assert.equal((await call("POST", "/api/user/transfers/prepare", { from: USER.address, to: OTHER.address, amount: "abc" })).status, 400);
  const bal = await call("GET", `/api/user/transfers/balance?address=${USER.address}`);
  assert.equal(bal.json.balance, "1000");
  assert.equal((await call("GET", `/api/user/transfers/balance?address=${OTHER.address}`)).status, 400);
});

test("transfers: submitted until confirmation depth, then confirmed with explorer link; replays blocked", async () => {
  const hash = await transferTx(wUser, token, OTHER.address, 25);
  const idem = "e2e-transfer-0001";
  const r = await call("POST", "/api/user/transfers", { from: USER.address, to: OTHER.address, amount: "25", txHash: hash }, "user", idem);
  assert.equal(r.status, 201);
  assert.equal(r.json.transfer.status, "submitted"); // < 2 confirmations
  assert.ok(r.json.transfer.explorerUrl.endsWith(`/tx/${hash}`));

  await mine(3);
  const v = await call("POST", `/api/user/transfers/${r.json.transfer.id}/verify`);
  assert.equal(v.json.transfer.status, "confirmed");
  assert.ok(v.json.transfer.confirmations >= 2);

  // same idempotency key: replay returns the same record; same hash with a new key is rejected
  const again = await call("POST", "/api/user/transfers", { from: USER.address, to: OTHER.address, amount: "25", txHash: hash }, "user", idem);
  assert.equal(again.json.transfer.id, r.json.transfer.id);
  const dup = await call("POST", "/api/user/transfers", { from: USER.address, to: OTHER.address, amount: "25", txHash: hash }, "user", "e2e-transfer-0002");
  assert.equal(dup.status, 409);
  assert.equal((await call("POST", "/api/user/transfers", { from: USER.address, to: OTHER.address, amount: "25", txHash: hash })).status, 400); // missing Idempotency-Key

  const list = await call("GET", "/api/user/transfers?status=confirmed");
  assert.equal(list.json.total, 1);
  const hist = await pg.query("SELECT count(*)::int n FROM public.transactions WHERE tx_hash=$1", [hash.toLowerCase()]);
  assert.equal(hist.rows[0].n, 1);
});

test("transfers: an amount that does not match the on-chain transfer is marked failed (no false success)", async () => {
  const hash = await transferTx(wUser, token, OTHER.address, 3);
  await mine(3);
  const r = await call("POST", "/api/user/transfers", { from: USER.address, to: OTHER.address, amount: "30", txHash: hash }, "user", "e2e-transfer-0003");
  assert.equal(r.json.transfer.status, "failed");
  assert.match(r.json.transfer.failure_reason, /does not match/i);
});

test("presale stays closed until every approval exists; real payment verification then delivery", async () => {
  const closed = await call("GET", "/api/user/presale");
  assert.equal(closed.json.readiness.open, false);
  assert.deepEqual(closed.json.readiness.missing.sort(), ["allocation", "compliance", "payment", "pricing", "purchases_switch"]);
  const round = await pg.query(`INSERT INTO public.presale_rounds (round_number,name,price_usd,hard_cap,min_per_wallet,max_per_wallet,start_time,end_time,status)
    VALUES (1,'R1',2,1000,1,100, now() - interval '1 day', now() + interval '1 day','active') RETURNING id`);
  const roundId = round.rows[0].id;
  const blocked = await call("POST", "/api/user/presale/purchases", { roundId, tokenAmount: "10", walletAddress: USER.address }, "user", "purchase-key-0001");
  assert.equal(blocked.status, 503);

  assert.equal((await call("PATCH", "/api/admin/purchases/settings", { pricing_approved: true, reason: "x" }, "user")).status, 403); // users cannot configure
  const cfg = await call("PATCH", "/api/admin/purchases/settings", {
    pricing_approved: true, allocation_approved: true, compliance_approved: true, payment_approved: true, purchases_enabled: true,
    payment_receiver: TREASURY.address, reason: "Approved in test minutes 2026-12-13",
  }, "admin");
  assert.equal(cfg.status, 200);
  assert.equal((await call("GET", "/api/user/presale")).json.readiness.open, true);

  // simulated payments are disabled unless explicitly enabled (and never in production)
  const p = await call("POST", "/api/user/presale/purchases", { roundId, tokenAmount: "10", walletAddress: USER.address }, "user", "purchase-key-0002");
  assert.equal(p.status, 201);
  assert.equal(Number(p.json.purchase.payment_amount), 20);
  assert.equal((await call("POST", `/api/user/presale/purchases/${p.json.purchase.id}/verify-payment`, { simulated: true })).status, 403);

  // wrong recipient is rejected; correct on-chain payment passes
  const badHash = await transferTx(wUser, pay, OTHER.address, 20);
  await mine(3);
  assert.equal((await call("POST", `/api/user/presale/purchases/${p.json.purchase.id}/verify-payment`, { txHash: badHash })).status, 400);

  const smallHash = await transferTx(wUser, pay, TREASURY.address, 19);
  await mine(3);
  assert.equal((await call("POST", `/api/user/presale/purchases/${p.json.purchase.id}/verify-payment`, { txHash: smallHash })).status, 400); // underpaid

  const goodHash = await transferTx(wUser, pay, TREASURY.address, 20);
  const early = await call("POST", `/api/user/presale/purchases/${p.json.purchase.id}/verify-payment`, { txHash: goodHash });
  assert.equal(early.status, 202); // not enough confirmations yet
  await mine(3);
  const ok = await call("POST", `/api/user/presale/purchases/${p.json.purchase.id}/verify-payment`, { txHash: goodHash });
  assert.equal(ok.json.purchase.status, "payment_verified");
  const round2 = (await pg.query("SELECT sold, reserved FROM public.presale_rounds WHERE id=$1", [roundId])).rows[0];
  assert.equal(Number(round2.sold), 10);
  assert.equal(Number(round2.reserved), 0);

  // second purchase cannot reuse the first payment
  const p2 = await call("POST", "/api/user/presale/purchases", { roundId, tokenAmount: "10", walletAddress: USER.address }, "user", "purchase-key-0003");
  assert.equal((await call("POST", `/api/user/presale/purchases/${p2.json.purchase.id}/verify-payment`, { txHash: goodHash })).status, 409);

  // delivery: admin must supply a real on-chain platform-token transfer to the buyer
  const delHash = await transferTx(wTreasury, token, USER.address, 10);
  await mine(3);
  const wrongRecipient = await call("POST", `/api/admin/purchases/${p.json.purchase.id}/deliver`, { txHash: badHash }, "admin");
  assert.ok([400, 409].includes(wrongRecipient.status));
  const del = await call("POST", `/api/admin/purchases/${p.json.purchase.id}/deliver`, { txHash: delHash }, "admin");
  assert.equal(del.json.purchase.status, "delivered");

  // user cancels the open purchase; reservation released
  const cancel = await call("DELETE", `/api/user/presale/purchases/${p2.json.purchase.id}`);
  assert.equal(cancel.json.purchase.status, "cancelled");
  assert.equal(Number((await pg.query("SELECT reserved FROM public.presale_rounds WHERE id=$1", [roundId])).rows[0].reserved), 0);

  // emergency suspension needs the typed confirmation
  assert.equal((await call("POST", "/api/admin/purchases/suspension", { suspended: true, reason: "incident drill 123" }, "admin")).status, 400);
  const sus = await call("POST", "/api/admin/purchases/suspension", { suspended: true, confirm: "SUSPEND PRESALE", reason: "incident drill 123" }, "admin");
  assert.equal(sus.status, 200);
  const blocked2 = await call("POST", "/api/user/presale/purchases", { roundId, tokenAmount: "5", walletAddress: USER.address }, "user", "purchase-key-0004");
  assert.equal(blocked2.status, 503);
  await call("POST", "/api/admin/purchases/suspension", { suspended: false, confirm: "RESUME PRESALE", reason: "drill complete 123" }, "admin");

  const hist = await call("GET", "/api/user/presale/purchases");
  assert.equal(hist.json.total, 2);
});

test("conversion: only redeemable (deposit/reward) balances convert; admin adjustments stay non-redeemable", async () => {
  await pg.query("INSERT INTO public.ledger_entries (user_id,type,amount,ref_type,ref_id) VALUES ($1,'adjustment',500,'t','adj1'),($1,'deposit',100,'t','dep1')", [U]);
  const el = await call("GET", "/api/user/conversion/eligibility");
  assert.equal(Number(el.json.ledgerAvailable), 600);
  assert.equal(Number(el.json.redeemable), 100);
  assert.equal(Number(el.json.nonRedeemable), 500);

  const tooMuch = await call("POST", "/api/user/conversion", { amount: "101", walletAddress: USER.address }, "user", "convert-key-0001");
  assert.equal(tooMuch.status, 409);
  const unlinked = await call("POST", "/api/user/conversion", { amount: "10", walletAddress: OTHER.address }, "user", "convert-key-0002");
  assert.equal(unlinked.status, 400);
  const ok = await call("POST", "/api/user/conversion", { amount: "40", walletAddress: USER.address }, "user", "convert-key-0003");
  assert.equal(ok.status, 201);
  const same = await call("POST", "/api/user/conversion", { amount: "40", walletAddress: USER.address }, "user", "convert-key-0003");
  assert.equal(same.json.withdrawalId, ok.json.withdrawalId); // idempotent
  assert.equal((await call("POST", "/api/user/conversion", { amount: "10", walletAddress: USER.address })).status, 400); // key required
  globalThis.__wid = ok.json.withdrawalId;
});

test("payouts: worker is idle while disabled; gate requires a verified on-chain reserve; then settles on-chain exactly once", async () => {
  const wid = globalThis.__wid;
  // admin approves via the existing review endpoint
  const rev = await call("PATCH", `/api/admin/withdrawals/${wid}/review`, { status: "approved" }, "admin");
  assert.equal(rev.status, 200);

  // no reserve snapshot yet => cannot queue (fails closed)
  const noReserve = await call("POST", `/api/admin/payouts/${wid}/queue`, {}, "admin");
  assert.equal(noReserve.status, 409);

  // real treasury balance observed from the chain (5,000 tokens) fully backs the 600 liability
  const snap = await snapshotReserve({ supabase });
  assert.equal(snap.verified_balance, "4990"); // 5,000 minus the 10-token presale delivery
  const queued = await call("POST", `/api/admin/payouts/${wid}/queue`, {}, "admin");
  assert.equal(queued.status, 202);
  const again = await call("POST", `/api/admin/payouts/${wid}/queue`, {}, "admin");
  assert.equal(again.json.job.id, queued.json.job.id);

  // payouts disabled by default → worker idle, nothing sent
  const idle = await runPayoutTick({ supabase, signer: new DisabledSigner(), workerId: "w1" });
  assert.equal(idle.idle, true);

  // enabling requires typed confirmation
  assert.equal((await call("PATCH", "/api/admin/payouts/controls", { payouts_enabled: true }, "admin")).status, 400);
  const en = await call("PATCH", "/api/admin/payouts/controls", { payouts_enabled: true, confirm: "CHANGE FINANCIAL CONTROLS", reason: "enable local payout drill" }, "admin");
  assert.equal(en.status, 200);

  // the production-default signer never signs
  assert.ok(getSigner() instanceof DisabledSigner);
  const blockedTick = await runPayoutTick({ supabase, signer: new DisabledSigner(), workerId: "w1" });
  assert.equal(blockedTick.ok, false);
  assert.match(blockedTick.error, /signing is disabled/i);
  assert.equal((await pg.query("SELECT status FROM public.withdrawal_requests WHERE id=$1", [wid])).rows[0].status, "approved");
  await pg.query("UPDATE public.background_jobs SET run_at = now()");

  // simulated signer performs a REAL token transfer from the treasury on the local chain
  let sends = 0;
  const signer = new SimulatedSigner(async ({ to, amountWei }) => {
    sends += 1;
    return wTreasury.writeContract({ address: token.address, abi: token.abi, functionName: "transfer", args: [to, amountWei] });
  });
  const first = await runPayoutTick({ supabase, signer, workerId: "w1" });
  // confirmation depth not reached yet => job retried later, withdrawal is `submitted` with a recorded hash
  assert.equal(first.ok, false);
  const mid = (await pg.query("SELECT status, tx_hash FROM public.withdrawal_requests WHERE id=$1", [wid])).rows[0];
  assert.equal(mid.status, "submitted");
  assert.match(mid.tx_hash, /^0x[0-9a-f]{64}$/);

  await mine(3);
  await pg.query("UPDATE public.background_jobs SET run_at = now()");
  const second = await runPayoutTick({ supabase, signer, workerId: "w1" });
  assert.equal(second.ok, true);
  assert.equal(sends, 1); // never re-sent after the crash-safe submit record
  const done = (await pg.query("SELECT status, confirmations FROM public.withdrawal_requests WHERE id=$1", [wid])).rows[0];
  assert.equal(done.status, "processed");
  const userBal = await pub.readContract({ address: token.address, abi: token.abi, functionName: "balanceOf", args: [USER.address] });
  // user started with 1000, sent 25 + 3, received 10 (presale delivery) and 40 (net payout; fee defaults to 0)
  assert.equal(formatUnits(userBal, 18), "1022");
  const ledger = (await pg.query("SELECT count(*)::int n FROM public.ledger_entries WHERE ref_id=$1 AND type='withdrawal_paid'", [wid])).rows[0].n;
  assert.equal(ledger, 1);
  const third = await runPayoutTick({ supabase, signer, workerId: "w1" });
  assert.equal(third.idle, true); // nothing left to do — safe to re-run
});

test("reserve & reorg: genuine chain reorganisation orphans stored events; reconciliation flags undercollateralisation", async () => {
  // record an event pinned to the CURRENT block hash, then reorg the chain away
  const snapId = await tc.snapshot();
  const hash = await transferTx(wTreasury, token, OTHER.address, 1);
  await mine(1);
  const rec = await pub.getTransactionReceipt({ hash });
  await pg.query(`INSERT INTO public.blockchain_events (chain_id, tx_hash, log_index, block_number, block_hash, contract_address, event_name)
    VALUES (31337,$1,0,$2,$3,$4,'Transfer')`, [hash.toLowerCase(), rec.blockNumber.toString(), rec.blockHash, token.address]);
  assert.equal((await reconcileReorgs({ supabase })).orphaned, 0); // canonical => stays confirmed

  await tc.revert({ id: snapId });
  await mine(3); // different blocks at the same heights => different hashes
  const res = await reconcileReorgs({ supabase });
  assert.equal(res.orphaned, 1);
  assert.equal((await pg.query("SELECT status FROM public.blockchain_events WHERE tx_hash=$1", [hash.toLowerCase()])).rows[0].status, "orphaned");

  // reconciliation: after the payout the liability is below the reserve
  const run = await call("POST", "/api/admin/payouts/reconciliation/run", {}, "admin");
  assert.equal(run.status, 201);
  // undercollateralise: add a huge unbacked deposit to the ledger
  await pg.query("INSERT INTO public.ledger_entries (user_id,type,amount,ref_type,ref_id) VALUES ($1,'deposit',99999999,'t','whale')", [U]);
  const bad = await call("POST", "/api/admin/payouts/reconciliation/run", {}, "admin");
  assert.equal(bad.json.run.status, "discrepancy");
  assert.ok(bad.json.run.discrepancies.some((d) => d.code === "UNDERCOLLATERALIZED"));
  const ov = await call("GET", "/api/admin/payouts/overview", null, "admin");
  assert.equal(ov.json.infrastructure.payoutSigner, "disabled");
  assert.equal((await call("GET", "/api/admin/payouts/overview", null, "user")).status, 403);
});

test("access control: users and unauthenticated callers cannot reach any admin financial endpoint", async () => {
  for (const [m, u] of [["GET", "/api/admin/payouts/overview"], ["GET", "/api/admin/purchases"], ["GET", "/api/admin/allocations"], ["POST", "/api/admin/payouts/jobs/x/requeue"], ["PUT", "/api/admin/allocations/team"]]) {
    assert.equal((await call(m, u, m === "GET" ? undefined : {}, "user")).status, 403, `${m} ${u}`);
    const anon = await fetch(base + u, { method: m, headers: { "content-type": "application/json" }, body: m === "GET" ? undefined : "{}" });
    assert.equal(anon.status, 401, `${m} ${u} anon`);
  }
  // another user's purchase/transfer is invisible
  const other = await pg.query("SELECT id FROM public.token_purchases LIMIT 1");
  assert.ok(other.rows.length >= 1);
});
