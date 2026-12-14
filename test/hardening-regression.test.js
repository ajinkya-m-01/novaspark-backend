import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "service-role-key";
process.env.JWT_SECRET ||= "test-secret-key-at-least-16-chars";
process.env.RESEND_API_KEY ||= "re_test_123";
process.env.EMAIL_FROM ||= "Test <test@example.com>";
process.env.FRONTEND_URL ||= "http://localhost:5173";

const { config } = await import("../src/config.js");
const { default: app } = await import("../src/app.js");
const { supabase } = await import("../src/supabase.js");

let server;
let base;
const origSupabase = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
  signOut: supabase.auth.admin.signOut,
};
const origConfig = {
  RPC_URL: config.RPC_URL,
  TOKEN_CONTRACT_ADDRESS: config.TOKEN_CONTRACT_ADDRESS,
  LOCK_CONTRACT_ADDRESS: config.LOCK_CONTRACT_ADDRESS,
  TREASURY_WALLET_ADDRESS: config.TREASURY_WALLET_ADDRESS,
};

const USER_ID = randomUUID();
const ADMIN_ID = randomUUID();
const USED_TX = "0x" + "a".repeat(64);

const db = {
  profiles: [
    { id: USER_ID, email: "user@example.com", status: "active", is_admin: false, role: "user", unique_user_id: "UID100001", country_iso2: "US" },
    { id: ADMIN_ID, email: "admin@example.com", status: "active", is_admin: true, role: "admin", unique_user_id: "UID100002", country_iso2: "US" },
  ],
  wallets: [{ id: randomUUID(), user_id: USER_ID, address: "0x1111111111111111111111111111111111111111", chain_id: 97, is_primary: true }],
  withdrawal_requests: [
    {
      id: randomUUID(),
      user_id: USER_ID,
      amount: "100",
      symbol: "NSP",
      wallet_address: "0x1111111111111111111111111111111111111111",
      status: "pending",
      tx_hash: null,
    },
  ],
  payment_verifications: [{ id: randomUUID(), tx_hash: USED_TX }],
  donations: [],
  staking_positions: [],
  ledger_entries: [],
  transactions: [],
  audit_logs: [],
  admin_audit_log: [],
};

function makeChain(table) {
  const ops = [];
  const exec = () => {
    const rows = (db[table] ||= []);
    const insertOp = ops.find(([op]) => op === "insert");
    if (insertOp) {
      const item = { id: randomUUID(), ...insertOp[1][0] };
      rows.push(item);
      return { data: item, error: null };
    }
    const filtered = rows.filter((row) =>
      ops.every(([op, args]) => {
        if (op === "eq") return row[args[0]] === args[1];
        if (op === "ilike") return String(row[args[0]] ?? "").toLowerCase() === String(args[1] ?? "").toLowerCase();
        if (op === "not" && args[1] === "is" && args[2] === null) return row[args[0]] != null;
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
  supabase.from = (t) => makeChain(t);
  supabase.auth.getUser = async (token) => {
    if (token === "user-token") return { data: { user: { id: USER_ID, email: "user@example.com" } }, error: null };
    if (token === "admin-token") return { data: { user: { id: ADMIN_ID, email: "admin@example.com" } }, error: null };
    return { data: { user: null }, error: { message: "invalid" } };
  };
  supabase.auth.admin.signOut = async () => ({ error: null });
  supabase.rpc = async () => ({ data: null, error: null });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(config, origConfig);
  supabase.from = origSupabase.from;
  supabase.rpc = origSupabase.rpc;
  supabase.auth.getUser = origSupabase.getUser;
  supabase.auth.admin.signOut = origSupabase.signOut;
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("Health and readiness endpoints return X-Request-Id and dependency checks", async () => {
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.ok(health.headers.get("x-request-id"));
  const hBody = await health.json();
  assert.equal(hBody.ok, true);
  assert.equal(hBody.status, "healthy");

  const ready = await fetch(`${base}/api/ready`);
  assert.equal(ready.status, 200);
  const rBody = await ready.json();
  assert.equal(rBody.ok, true);
  assert.equal(rBody.checks.database, "ok");
});

test("Cookie-based auth enforces CSRF token on state-changing requests", async () => {
  // Missing X-CSRF-Token on POST with nsp_session cookie -> 403
  const noCsrf = await fetch(`${base}/api/auth/logout-all`, {
    method: "POST",
    headers: {
      cookie: "nsp_session=user-token; nsp_csrf=csrf123",
    },
  });
  assert.equal(noCsrf.status, 403);
  const noCsrfBody = await noCsrf.json();
  assert.match(noCsrfBody.error, /CSRF/i);

  // Matching X-CSRF-Token on POST with nsp_session cookie -> 200
  const okCsrf = await fetch(`${base}/api/auth/logout-all`, {
    method: "POST",
    headers: {
      cookie: "nsp_session=user-token; nsp_csrf=csrf123",
      "x-csrf-token": "csrf123",
    },
  });
  assert.equal(okCsrf.status, 200);
  const okBody = await okCsrf.json();
  assert.equal(okBody.ok, true);
});

test("Deposit verify fails closed 503 when TREASURY_WALLET_ADDRESS is not configured", async () => {
  config.RPC_URL = "http://127.0.0.1:8545";
  config.TOKEN_CONTRACT_ADDRESS = "0x2222222222222222222222222222222222222222";
  config.TREASURY_WALLET_ADDRESS = "";

  const res = await fetch(`${base}/api/user/wallets/deposit-verify`, {
    method: "POST",
    headers: {
      authorization: "Bearer user-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      txHash: "0x" + "b".repeat(64),
      walletAddress: "0x1111111111111111111111111111111111111111",
      chainId: 97,
    }),
  });
  assert.equal(res.status, 503);
});

test("Admin blockchain config returns corrected keys and mark-paid blocks non-approved or reused tx", async () => {
  config.RPC_URL = "http://127.0.0.1:8545";
  config.TOKEN_CONTRACT_ADDRESS = "0x2222222222222222222222222222222222222222";
  config.LOCK_CONTRACT_ADDRESS = "0x3333333333333333333333333333333333333333";
  config.TREASURY_WALLET_ADDRESS = "0x4444444444444444444444444444444444444444";

  const cfgRes = await fetch(`${base}/api/admin/staking/blockchain`, {
    headers: { authorization: "Bearer admin-token" },
  });
  assert.equal(cfgRes.status, 200);
  const cfgBody = await cfgRes.json();
  assert.equal(cfgBody.contractConfig.rpcConfigured, true);
  assert.equal(cfgBody.contractConfig.tokenContract, config.TOKEN_CONTRACT_ADDRESS);
  assert.equal(cfgBody.contractConfig.lockContract, config.LOCK_CONTRACT_ADDRESS);
  assert.equal(cfgBody.contractConfig.treasuryWallet, config.TREASURY_WALLET_ADDRESS);

  // Pending withdrawal cannot be marked paid (409)
  const wid = db.withdrawal_requests[0].id;
  const pendingPay = await fetch(`${base}/api/admin/withdrawals/${wid}/mark-paid`, {
    method: "POST",
    headers: {
      authorization: "Bearer admin-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({ tx_hash: "0x" + "c".repeat(64) }),
  });
  assert.equal(pendingPay.status, 409);

  // Approved withdrawal with reused tx_hash is rejected (409)
  db.withdrawal_requests[0].status = "approved";
  const reusedPay = await fetch(`${base}/api/admin/withdrawals/${wid}/mark-paid`, {
    method: "POST",
    headers: {
      authorization: "Bearer admin-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({ tx_hash: USED_TX }),
  });
  assert.equal(reusedPay.status, 409);
});
