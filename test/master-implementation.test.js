/**
 * Master implementation tests: security fixes, OTP concurrency, login/reset OTP,
 * wallet profile creation, UUID/ownership checks, silent RPC failure prevention,
 * ledger, primary wallet, referral cycle prevention, membership, donations, staking maturity.
 */
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import { privateKeyToAccount } from "viem/accounts";
import app from "../src/app.js";
import { supabase } from "../src/supabase.js";
import { authDeps } from "../src/routes/auth.js";

const TEST_USER_ID = "11111111-1111-4111-8111-111111111111";
const TEST_EMAIL = "master-test@example.com";
const TEST_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const testAccount = privateKeyToAccount(TEST_PK);

let server, base;
let mockTables;
let mockAuthUsers;
let rpcHandler;
let queryOverride;

function resetMocks() {
  mockTables = {
    email_otps: [],
    profiles: [
      {
        id: TEST_USER_ID,
        email: TEST_EMAIL,
        display_name: "Master Tester",
        unique_user_id: "UID100001",
        referral_code: "NSP-MASTER01",
        sponsor_id: null,
        status: "active",
        is_admin: false,
        role: "user",
        kyc_status: "approved",
        email_verified: true,
        email_verified_at: new Date().toISOString(),
        two_factor_enabled: false,
        notification_preferences: { transactions: true, referrals: false, governance: false, news: false },
      },
    ],
    wallets: [],
    auth_nonces: [],
    notifications: [],
    audit_logs: [],
    ledger_entries: [],
    staking_positions: [],
    staking_config: [],
    membership_tiers: [
      { id: randomUUID(), name: "Bronze", min_tokens: "100", reward_bonus_bps: 0, color: "amber", icon: "award" },
      { id: randomUUID(), name: "Silver", min_tokens: "500", reward_bonus_bps: 200, color: "gray", icon: "award" },
    ],
    withdrawal_requests: [],
    rewards: [],
    transactions: [],
    announcements: [],
  };
  mockAuthUsers = new Map([
    [TEST_USER_ID, { id: TEST_USER_ID, email: TEST_EMAIL, user_metadata: { display_name: "Master Tester" } }],
  ]);
  rpcHandler = (name, args) => {
    if (name === "user_balance") return { data: [{ available: "100.000000000000000000", held: "5.000000000000000000" }], error: null };
    if (name === "get_user_dashboard_stats") {
      return {
        data: {
          staked_balance: "200.0",
          active_positions: 1,
          claimable_rewards: "10.0",
          referrals_total: 0,
          referrals_verified: 0,
          unread_notifications: 0,
        },
        error: null,
      };
    }
    if (name === "get_user_financial_summary") {
      return {
        data: {
          available_balance: "100.000000000000000000",
          held_balance: "5.000000000000000000",
          staked_balance: "200.0",
          claimable_rewards: "10.0",
          claimed_rewards: "0",
          total_deposited: "100.0",
          total_withdrawn: "0",
          total_donated_usd: "0",
        },
        error: null,
      };
    }
    if (name === "otp_claim_attempt") {
      const now = new Date().toISOString();
      const candidates = mockTables.email_otps
        .filter((r) => r.destination === args.p_destination && r.type === args.p_type && !r.consumed && String(r.expires_at) > now)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const row = candidates[0];
      if (!row) return { data: { found: false, locked: false, attempts: 0, attempts_remaining: 0 }, error: null };
      const maxAttempts = args.p_max_attempts ?? 5;
      row.attempts += 1;
      if (row.attempts > maxAttempts) {
        row.consumed = true;
        return { data: { found: true, locked: true, otp_id: row.id, attempts: row.attempts, attempts_remaining: 0 }, error: null };
      }
      return {
        data: {
          found: true,
          locked: false,
          otp_id: row.id,
          code_hash: row.code_hash,
          attempts: row.attempts,
          attempts_remaining: maxAttempts - row.attempts,
        },
        error: null,
      };
    }
    if (name === "otp_consume") {
      const now = new Date().toISOString();
      const row = mockTables.email_otps.find((r) => r.id === args.p_otp_id && !r.consumed && String(r.expires_at) > now);
      if (!row) return { data: false, error: null };
      row.consumed = true;
      return { data: true, error: null };
    }
    if (name === "ensure_wallet_user_profile") {
      const addr = String(args.p_wallet_address || "").toLowerCase();
      let prof = mockTables.profiles.find((p) => p.id === args.p_user_id);
      if (!prof) {
        prof = {
          id: args.p_user_id,
          email: `${addr}@wallet.localhost`,
          display_name: `Wallet-${addr.slice(0, 8)}`,
          unique_user_id: "UID" + String(Math.floor(Math.random() * 900000 + 100000)),
          referral_code: "NSP-WLT00001",
          status: "active",
          is_admin: false,
          role: "user",
        };
        mockTables.profiles.push(prof);
      }
      const existingWallet = mockTables.wallets.find((w) => w.address === addr && w.chain_id === (args.p_chain_id ?? 97));
      if (existingWallet && existingWallet.user_id !== args.p_user_id) {
        return { data: null, error: { message: "WALLET_ALREADY_LINKED" } };
      }
      if (!existingWallet) {
        mockTables.wallets.push({
          id: randomUUID(),
          user_id: args.p_user_id,
          address: addr,
          chain_id: args.p_chain_id ?? 97,
          is_primary: !mockTables.wallets.some((w) => w.user_id === args.p_user_id && w.is_primary),
          verified_at: new Date().toISOString(),
        });
      }
      return {
        data: {
          profile_id: prof.id,
          unique_user_id: prof.unique_user_id,
          referral_code: prof.referral_code,
          wallet_address: addr,
          is_primary: true,
        },
        error: null,
      };
    }
    return { data: null, error: null };
  };
  queryOverride = null;
}

function runMockQuery(table, ops) {
  if (queryOverride) {
    const custom = queryOverride(table, ops);
    if (custom !== undefined) return custom;
  }

  const rows = (mockTables[table] ||= []);
  const has = (n) => ops.find(([k]) => k === n);
  const matches = (row) =>
    ops.every(([k, args]) => {
      if (k === "eq") return row[args[0]] === args[1];
      if (k === "ilike") return String(row[args[0]] ?? "").toLowerCase() === String(args[1] ?? "").toLowerCase();
      if (k === "is") return row[args[0]] === args[1];
      if (k === "in") return args[1].includes(row[args[0]]);
      if (k === "gt") return String(row[args[0]]) > String(args[1]);
      if (k === "gte") return String(row[args[0]]) >= String(args[1]);
      if (k === "lte") return String(row[args[0]]) <= String(args[1]);
      return true;
    });

  const ins = has("insert") || has("upsert");
  if (ins) {
    const payload = ins[1][0];
    const row = {
      id: payload.id || randomUUID(),
      created_at: new Date().toISOString(),
      attempts: 0,
      consumed: false,
      ...payload,
    };
    const existingIdx = has("upsert") ? rows.findIndex((r) => r.id === row.id) : -1;
    if (existingIdx >= 0) {
      rows[existingIdx] = { ...rows[existingIdx], ...row };
    } else {
      rows.push(row);
    }
    return { data: has("select") ? row : null, error: null };
  }

  const upd = has("update");
  if (upd) {
    const matched = rows.filter(matches);
    matched.forEach((r) => Object.assign(r, upd[1][0]));
    return { data: has("select") ? matched[0] ?? null : null, error: null };
  }

  const del = has("delete");
  if (del) {
    const matched = rows.filter(matches);
    mockTables[table] = rows.filter((r) => !matches(r));
    return { data: has("select") ? matched[0] ?? null : null, error: null };
  }

  let found = rows.filter(matches);
  const order = has("order");
  if (order) {
    const [col, opts] = order[1];
    const asc = opts?.ascending !== false;
    found = [...found].sort((a, b) =>
      asc ? String(a[col]).localeCompare(String(b[col])) : String(b[col]).localeCompare(String(a[col]))
    );
  }
  const single = has("single") || has("maybeSingle");
  if (single) {
    return { data: found[0] ?? null, error: null, count: found.length };
  }
  const range = has("range");
  const total = found.length;
  if (range) {
    found = found.slice(range[1][0], range[1][1] + 1);
  }
  return { data: found, count: total, error: null };
}

const orig = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
  createUser: supabase.auth.admin.createUser,
  getUserById: supabase.auth.admin.getUserById,
  updateUserById: supabase.auth.admin.updateUserById,
  deleteUser: supabase.auth.admin.deleteUser,
  authClient: authDeps.createAuthClient,
};

before(async () => {
  resetMocks();
  supabase.from = (table) => {
    const ops = [];
    const q = new Proxy(
      {},
      {
        get: (_, name) =>
          name === "then"
            ? (yes, no) => Promise.resolve().then(() => runMockQuery(table, ops)).then(yes, no)
            : (...args) => {
                ops.push([name, args]);
                return q;
              },
      }
    );
    return q;
  };
  supabase.rpc = async (name, params) => rpcHandler(name, params);
  supabase.auth.getUser = async (token) => {
    if (token === "valid-token") {
      return { data: { user: { id: TEST_USER_ID, email: TEST_EMAIL } }, error: null };
    }
    return { data: { user: null }, error: { message: "Invalid token" } };
  };
  supabase.auth.admin.createUser = async ({ email, user_metadata }) => {
    const id = randomUUID();
    const user = { id, email, user_metadata: user_metadata || {} };
    mockAuthUsers.set(id, user);
    return { data: { user }, error: null };
  };
  supabase.auth.admin.getUserById = async (id) => ({
    data: { user: mockAuthUsers.get(id) ?? null },
    error: null,
  });
  supabase.auth.admin.updateUserById = async () => ({ data: {}, error: null });
  supabase.auth.admin.deleteUser = async (id) => {
    mockAuthUsers.delete(id);
    return { data: {}, error: null };
  };
  authDeps.createAuthClient = () => ({
    auth: {
      signInWithPassword: async ({ password }) =>
        password === "CurrentPass1!"
          ? { data: { session: { access_token: "ok" } }, error: null }
          : { data: {}, error: { message: "Invalid login credentials" } },
    },
  });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(supabase, { from: orig.from, rpc: orig.rpc });
  supabase.auth.getUser = orig.getUser;
  supabase.auth.admin.createUser = orig.createUser;
  supabase.auth.admin.getUserById = orig.getUserById;
  supabase.auth.admin.updateUserById = orig.updateUserById;
  supabase.auth.admin.deleteUser = orig.deleteUser;
  authDeps.createAuthClient = orig.authClient;
  await new Promise((r) => server.close(r));
});

beforeEach(() => resetMocks());

async function req(method, path, body, auth = true) {
  const headers = { ...(body !== undefined ? { "Content-Type": "application/json" } : {}) };
  if (auth) headers.Authorization = "Bearer valid-token";
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

test("OTP concurrency: concurrent verify with same valid code allows only one success", async () => {
  const codeHash = await bcrypt.hash("123456", 10);
  mockTables.email_otps.push({
    id: randomUUID(),
    destination: TEST_EMAIL,
    code_hash: codeHash,
    type: "login",
    attempts: 0,
    consumed: false,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    created_at: new Date().toISOString(),
  });

  const [r1, r2] = await Promise.all([
    req("POST", "/api/auth/otp/verify", { destination: TEST_EMAIL, code: "123456", type: "login" }, false),
    req("POST", "/api/auth/otp/verify", { destination: TEST_EMAIL, code: "123456", type: "login" }, false),
  ]);

  const statuses = [r1.status, r2.status].sort();
  assert.equal(statuses[0], 200);
  assert.ok(statuses[1] === 409 || statuses[1] === 400);
});

test("OTP login & reset: login issues JWT session; reset issues short-lived resetToken", async () => {
  const loginHash = await bcrypt.hash("111111", 10);
  mockTables.email_otps.push({
    id: randomUUID(),
    destination: TEST_EMAIL,
    code_hash: loginHash,
    type: "login",
    attempts: 0,
    consumed: false,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    created_at: new Date().toISOString(),
  });

  const loginRes = await req("POST", "/api/auth/otp/verify", {
    destination: TEST_EMAIL,
    code: "111111",
    type: "login",
  }, false);
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.body.verified, true);
  assert.ok(loginRes.body.session?.access_token);

  const resetHash = await bcrypt.hash("222222", 10);
  mockTables.email_otps.push({
    id: randomUUID(),
    destination: TEST_EMAIL,
    code_hash: resetHash,
    type: "reset",
    attempts: 0,
    consumed: false,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    created_at: new Date().toISOString(),
  });

  const resetRes = await req("POST", "/api/auth/otp/verify", {
    destination: TEST_EMAIL,
    code: "222222",
    type: "reset",
  }, false);
  assert.equal(resetRes.status, 200);
  assert.ok(resetRes.body.resetToken);
  assert.equal(resetRes.body.session.expires_in, 600);
});

test("POST /api/auth/change-password verifies current password", async () => {
  const bad = await req("POST", "/api/auth/change-password", {
    currentPassword: "WrongPassword1!",
    newPassword: "NewPassword1!",
  });
  assert.equal(bad.status, 401);

  const ok = await req("POST", "/api/auth/change-password", {
    currentPassword: "CurrentPass1!",
    newPassword: "NewPassword1!",
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
});

test("Wallet login creates profile with unique_user_id and blocks suspended accounts before issuing session", async () => {
  const n1 = await req("POST", "/api/auth/nonce", { address: testAccount.address }, false);
  assert.equal(n1.status, 200);
  const sig1 = await testAccount.signMessage({ message: n1.body.message });

  const v1 = await req("POST", "/api/auth/verify-wallet", {
    address: testAccount.address,
    nonce: n1.body.nonce,
    message: n1.body.message,
    signature: sig1,
  }, false);
  assert.equal(v1.status, 200);
  assert.ok(v1.body.session?.access_token);
  assert.match(v1.body.profile?.unique_user_id ?? "", /^UID\d{6}$/);
  assert.match(v1.body.profile?.referral_code ?? "", /^NSP-/);

  // Suspend the wallet user and verify second login is blocked with 403 and no session
  const createdProfile = mockTables.profiles.find((p) => p.id === v1.body.user.id);
  createdProfile.status = "suspended";

  const n2 = await req("POST", "/api/auth/nonce", { address: testAccount.address }, false);
  const sig2 = await testAccount.signMessage({ message: n2.body.message });
  const v2 = await req("POST", "/api/auth/verify-wallet", {
    address: testAccount.address,
    nonce: n2.body.nonce,
    message: n2.body.message,
    signature: sig2,
  }, false);
  assert.equal(v2.status, 403);
  assert.equal(v2.body.session, undefined);
});

test("UUID validation and ownership checks on wallets and notifications", async () => {
  assert.equal((await req("DELETE", "/api/user/wallets/not-a-uuid")).status, 400);
  assert.equal((await req("DELETE", `/api/user/wallets/${randomUUID()}`)).status, 404);
  assert.equal((await req("PATCH", "/api/user/notifications/not-a-uuid/read")).status, 400);
  assert.equal((await req("PATCH", `/api/user/notifications/${randomUUID()}/read`)).status, 404);
});

test("Silent RPC/DB failure prevention: dashboard and user endpoints fail with 500", async () => {
  rpcHandler = (name) => {
    if (name === "user_balance") return { data: null, error: { message: "db down" } };
    return { data: {}, error: null };
  };
  const dash = await req("GET", "/api/user/dashboard");
  assert.equal(dash.status, 500);

  queryOverride = (table) => {
    if (table === "wallets") return { data: null, error: { message: "db error" } };
    return undefined;
  };
  const wallets = await req("GET", "/api/user/wallets");
  assert.equal(wallets.status, 500);
});

test("Primary wallet selection, deposit-verify 503, ledger, and security endpoints", async () => {
  const w1 = { id: randomUUID(), user_id: TEST_USER_ID, address: "0x1111111111111111111111111111111111111111", is_primary: true };
  const w2 = { id: randomUUID(), user_id: TEST_USER_ID, address: "0x2222222222222222222222222222222222222222", is_primary: false };
  mockTables.wallets.push(w1, w2);

  const prevRpc = rpcHandler;
  rpcHandler = (name, params) => {
    if (name === "switch_primary_wallet") {
      const target = mockTables.wallets.find((w) => w.id === params.p_wallet_id && w.user_id === params.p_user_id);
      if (!target) return { data: null, error: { code: "P0002", message: "WALLET_NOT_FOUND" } };
      for (const w of mockTables.wallets) {
        if (w.user_id === params.p_user_id) w.is_primary = w.id === params.p_wallet_id;
      }
      return { data: target, error: null };
    }
    return prevRpc(name, params);
  };

  const prim = await req("PATCH", `/api/user/wallets/${w2.id}/primary`);
  assert.equal(prim.status, 200);
  assert.equal(w1.is_primary, false);
  assert.equal(w2.is_primary, true);

  const depBad = await req("POST", "/api/user/wallets/deposit-verify", { txHash: "bad", walletAddress: "bad" });
  assert.equal(depBad.status, 400);

  const dep503 = await req("POST", "/api/user/wallets/deposit-verify", {
    txHash: "0x" + "a".repeat(64),
    walletAddress: w2.address,
  });
  assert.equal(dep503.status, 503);

  mockTables.ledger_entries.push({
    id: randomUUID(),
    user_id: TEST_USER_ID,
    type: "deposit",
    amount: "100.000000000000000000",
    symbol: "TOKEN",
    ref_type: "deposit",
    ref_id: "dep-1",
    created_at: new Date().toISOString(),
  });
  const ledger = await req("GET", "/api/user/ledger?page=1&limit=10");
  assert.equal(ledger.status, 200);
  assert.equal(ledger.body.balance.available, "100.000000000000000000");
  assert.equal(ledger.body.entries.length, 1);

  const sec = await req("GET", "/api/user/security");
  assert.equal(sec.status, 200);
  assert.equal(sec.body.security.emailVerified, true);
});

test("Referrals: bind prevents self-referral, circular chains, duplicate attribution; rewardsEarned uses exact math", async () => {
  // Self referral
  const selfRes = await req("POST", "/api/user/referrals/bind", { referralCode: "NSP-MASTER01" });
  assert.equal(selfRes.status, 400);

  // Circular referral: user B has sponsor_id = TEST_USER_ID, so TEST_USER_ID cannot bind to B
  const userB = randomUUID();
  mockTables.profiles.push({
    id: userB,
    email: "b@example.com",
    display_name: "User B",
    referral_code: "NSP-USERB123",
    sponsor_id: TEST_USER_ID,
    status: "active",
  });
  const circRes = await req("POST", "/api/user/referrals/bind", { referralCode: "NSP-USERB123" });
  assert.equal(circRes.status, 400);

  // Valid sponsor bind
  const userC = randomUUID();
  mockTables.profiles.push({
    id: userC,
    email: "c@example.com",
    display_name: "User C",
    referral_code: "NSP-USERC123",
    sponsor_id: null,
    status: "active",
  });
  const bindOk = await req("POST", "/api/user/referrals/bind", { referralCode: "NSP-USERC123" });
  assert.equal(bindOk.status, 200);

  // Duplicate attribution blocked
  const dupBind = await req("POST", "/api/user/referrals/bind", { referralCode: "NSP-USERC123" });
  assert.equal(dupBind.status, 409);

  // Exact BigInt decimal sum for rewardsEarned
  mockTables.rewards.push(
    { id: randomUUID(), user_id: TEST_USER_ID, source: "referral", amount: "0.1" },
    { id: randomUUID(), user_id: TEST_USER_ID, source: "referral", amount: "0.2" }
  );
  const refList = await req("GET", "/api/user/referrals");
  assert.equal(refList.status, 200);
  assert.equal(refList.body.rewardsEarned, "0.300000000000000000");
  assert.equal(refList.body.sponsor.referralCode, "NSP-USERC123");
});

test("Membership, Donations, and Staking Maturity endpoints", async () => {
  const plans = await req("GET", "/api/user/membership/plans");
  assert.equal(plans.status, 200);
  assert.equal(plans.body.plans.length, 2);

  const elig = await req("GET", "/api/user/membership/eligibility");
  assert.equal(elig.status, 200);
  assert.equal(elig.body.eligibility.recruitmentDependent, false);

  const upg = await req("POST", "/api/user/membership/upgrade", { tierId: randomUUID() });
  assert.equal(upg.status, 503);

  const donList = await req("GET", "/api/user/donations");
  assert.equal(donList.status, 200);
  assert.equal(donList.body.ok, true);
  assert.ok(Array.isArray(donList.body.donations));

  const hist = await req("GET", "/api/user/membership/history");
  assert.equal(hist.status, 200);
  assert.equal(hist.body.ok, true);
  assert.ok(Array.isArray(hist.body.history));

  const donBad = await req("POST", "/api/user/donations", { beneficiaryId: "bad", amount: "-5" });
  assert.equal(donBad.status, 400);

  const don503 = await req("POST", "/api/user/donations", { beneficiaryId: randomUUID(), amount: "25.50" });
  assert.equal(don503.status, 503);

  mockTables.staking_positions.push({
    id: randomUUID(),
    user_id: TEST_USER_ID,
    amount: "150",
    symbol: "TOKEN",
    lock_days: 30,
    started_at: new Date().toISOString(),
    unlocks_at: new Date(Date.now() + 86_400_000).toISOString(),
    status: "active",
  });
  const mat = await req("GET", "/api/user/staking/maturity");
  assert.equal(mat.status, 200);
  assert.equal(mat.body.positions.length, 1);
  assert.equal(mat.body.positions[0].isMatured, false);
  assert.ok(mat.body.positions[0].remainingSeconds > 0);
});
