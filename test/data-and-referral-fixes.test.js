// Offline mocked tests for data, referral, dashboard, and withdrawal fixes. No live DB access.
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import app from "../src/app.js";
import { supabase } from "../src/supabase.js";

let server;
let base;
let resolveQuery;
let resolveRpc;
let calls;
let deletedUsers;
let currentUser;

const original = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
  createUser: supabase.auth.admin.createUser,
  deleteUser: supabase.auth.admin.deleteUser,
};

function makeQuery(table) {
  const ops = [];
  const q = {
    select: (...a) => (ops.push(["select", a]), q),
    insert: (...a) => (ops.push(["insert", a]), q),
    upsert: (...a) => (ops.push(["upsert", a]), q),
    update: (...a) => (ops.push(["update", a]), q),
    delete: (...a) => (ops.push(["delete", a]), q),
    eq: (...a) => (ops.push(["eq", a]), q),
    neq: (...a) => (ops.push(["neq", a]), q),
    ilike: (...a) => (ops.push(["ilike", a]), q),
    gt: (...a) => (ops.push(["gt", a]), q),
    gte: (...a) => (ops.push(["gte", a]), q),
    in: (...a) => (ops.push(["in", a]), q),
    order: (...a) => (ops.push(["order", a]), q),
    limit: (...a) => (ops.push(["limit", a]), q),
    range: (...a) => (ops.push(["range", a]), q),
    single: () => (ops.push(["single", []]), q),
    maybeSingle: () => (ops.push(["maybeSingle", []]), q),
    then: (resolve, reject) => {
      calls.push({ table, ops });
      return Promise.resolve(resolveQuery(table, ops)).then(resolve, reject);
    },
  };
  return q;
}

async function req(path, method = "GET", body, token = "test-token") {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;

  supabase.from = (table) => makeQuery(table);
  supabase.rpc = async (fn, args) => {
    calls.push({ rpc: fn, args });
    return resolveRpc(fn, args);
  };
  supabase.auth.getUser = async () => ({
    data: { user: currentUser },
    error: null,
  });
});

after(async () => {
  supabase.from = original.from;
  supabase.rpc = original.rpc;
  supabase.auth.getUser = original.getUser;
  supabase.auth.admin.createUser = original.createUser;
  supabase.auth.admin.deleteUser = original.deleteUser;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  calls = [];
  deletedUsers = [];
  currentUser = { id: randomUUID(), email: "user@example.com" };
  resolveQuery = () => ({ data: null, error: null, count: 0 });
  resolveRpc = () => ({ data: null, error: null });
  supabase.auth.admin.createUser = async (payload) => ({
    data: { user: { id: randomUUID(), email: payload.email } },
    error: null,
  });
  supabase.auth.admin.deleteUser = async (id) => {
    deletedUsers.push(id);
    return { data: {}, error: null };
  };
});

const validRegisterBody = {
  displayName: "Ajinkya Mhetre",
  email: "ajinkya@example.com",
  password: "Password123!Secure",
  mobileNumber: "+61412345678",
  countryCode: "+61",
  countryIso2: "AU",
  country: "Australia",
  timezone: "Australia/Sydney",
  agreeTerms: true,
};

test("register saves phone, country, timezone, restricted flag, and unique_user_id", async () => {
  const r = await req("/api/auth/register", "POST", validRegisterBody, null);
  assert.equal(r.status, 201);

  const upsertCall = calls.find((c) => c.table === "profiles" && c.ops.some(([k]) => k === "upsert"));
  assert.ok(upsertCall, "expected profiles upsert");
  const row = upsertCall.ops.find(([k]) => k === "upsert")[1][0];
  assert.equal(row.mobile_number, "+61412345678");
  assert.equal(row.country_code, "+61");
  assert.equal(row.country_iso2, "AU");
  assert.equal(row.country, "Australia");
  assert.equal(row.timezone, "Australia/Sydney");
  assert.equal(row.is_restricted_country, false);
  assert.match(row.unique_user_id, /^UID\d{6}$/);
});

test("register rejects invalid referral code with 400 and does not create auth user", async () => {
  let authCreated = false;
  supabase.auth.admin.createUser = async () => {
    authCreated = true;
    return { data: { user: { id: randomUUID() } }, error: null };
  };
  resolveQuery = () => ({ data: null, error: null });

  const r = await req(
    "/api/auth/register",
    "POST",
    { ...validRegisterBody, referralCode: "NSP-BAD99" },
    null
  );
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "Invalid referral code");
  assert.equal(r.body.fields?.referralCode, "Invalid referral code");
  assert.equal(authCreated, false);
});

test("register sets sponsor_id and referred_by when referral code is valid", async () => {
  const sponsorId = randomUUID();
  resolveQuery = (table, ops) => {
    if (table === "profiles" && ops.some(([k]) => k === "ilike")) {
      return { data: { id: sponsorId, referral_code: "NSP-SPON01", email: "sponsor@example.com" }, error: null };
    }
    return { data: null, error: null };
  };

  const r = await req(
    "/api/auth/register",
    "POST",
    { ...validRegisterBody, referralCode: "nsp-spon01" },
    null
  );
  assert.equal(r.status, 201);

  const upsertCall = calls.find((c) => c.table === "profiles" && c.ops.some(([k]) => k === "upsert"));
  const row = upsertCall.ops.find(([k]) => k === "upsert")[1][0];
  assert.equal(row.sponsor_id, sponsorId);
  assert.equal(row.referred_by, "NSP-SPON01");
});

test("register deletes auth user if profile upsert fails", async () => {
  const createdId = randomUUID();
  supabase.auth.admin.createUser = async () => ({
    data: { user: { id: createdId, email: validRegisterBody.email } },
    error: null,
  });
  resolveQuery = (table, ops) => {
    if (table === "profiles" && ops.some(([k]) => k === "upsert")) {
      return { data: null, error: { message: "db constraint error" } };
    }
    return { data: null, error: null };
  };

  const r = await req("/api/auth/register", "POST", validRegisterBody, null);
  assert.equal(r.status, 500);
  assert.deepEqual(deletedUsers, [createdId]);
});

test("GET /api/auth/referral/:code returns only valid true/false", async () => {
  resolveQuery = (table, ops) => {
    const ilike = ops.find(([k]) => k === "ilike");
    if (table === "profiles" && ilike?.[1]?.[1] === "NSP-VALID1") {
      return { data: { id: randomUUID() }, error: null };
    }
    return { data: null, error: null };
  };

  const ok = await req("/api/auth/referral/nsp-valid1", "GET", null, null);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { valid: true });

  const missing = await req("/api/auth/referral/NSP-NOPE99", "GET", null, null);
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.body, { valid: false });
});

test("PATCH /api/user/profile saves country, mobileNumber, timezone and blocks privileged fields", async () => {
  resolveQuery = () => ({ data: { id: currentUser.id, status: "active", display_name: "Ajinkya", country: "India" }, error: null });

  const ok = await req("/api/user/profile", "PATCH", {
    country: "India",
    mobileNumber: "+919876543210",
    timezone: "Asia/Kolkata",
  });
  assert.equal(ok.status, 200);
  const updateCall = calls.find((c) => c.table === "profiles" && c.ops.some(([k]) => k === "update"));
  const updatePayload = updateCall.ops.find(([k]) => k === "update")[1][0];
  assert.equal(updatePayload.country, "India");
  assert.equal(updatePayload.mobile_number, "+919876543210");
  assert.equal(updatePayload.timezone, "Asia/Kolkata");

  const blocked = await req("/api/user/profile", "PATCH", {
    country: "India",
    is_admin: true,
    role: "admin",
    kyc_status: "approved",
  });
  assert.equal(blocked.status, 400);
});

test("GET /api/admin/dashboard reads sold and fails on RPC error", async () => {
  resolveQuery = (table, ops) => {
    if (table === "profiles" && ops.some(([k, v]) => k === "eq" && v[0] === "id")) {
      return { data: { id: currentUser.id, is_admin: true, role: "admin", status: "active" }, error: null };
    }
    if (table === "withdrawal_requests" && ops.some(([k, v]) => k === "eq" && v[0] === "id" && v[1] === wid)) {
      return { data: { id: wid, user_id: userId, amount: "10", wallet_address: "0x" + "1".repeat(40), status: "approved" }, error: null };
    }
    return { data: null, error: null };
  };
  resolveRpc = (fn) => {
    if (fn === "get_admin_dashboard_stats") {
      return { data: { sold: "1500.0000", total_users: 10 }, error: null };
    }
    return { data: null, error: null };
  };

  const ok = await req("/api/admin/dashboard");
  assert.equal(ok.status, 200);
  assert.equal(ok.body.stats.tokensSold, "1500.0000");

  resolveRpc = () => ({ data: null, error: { message: "rpc error" } });
  const fail = await req("/api/admin/dashboard");
  assert.equal(fail.status, 500);
});

test("withdrawal status flow: pending -> approved -> processed (mark-paid), rejects invalid tx_hash and duplicate tx_hash", async () => {
  const wid = randomUUID();
  const userId = randomUUID();
  const txHash = "0x" + "a".repeat(64);

  resolveQuery = (table, ops) => {
    if (table === "profiles" && ops.some(([k, v]) => k === "eq" && v[0] === "id")) {
      return { data: { id: currentUser.id, is_admin: true, role: "admin", status: "active" }, error: null };
    }
    if (table === "withdrawal_requests" && ops.some(([k, v]) => k === "eq" && v[0] === "id" && v[1] === wid)) {
      return { data: { id: wid, user_id: userId, amount: "10", wallet_address: "0x" + "1".repeat(40), status: "approved" }, error: null };
    }
    return { data: null, error: null };
  };

  // 1. pending -> approved via /review
  resolveRpc = (fn, args) => {
    if (fn === "admin_withdrawal_review") {
      return {
        data: { id: args.wid, user_id: userId, amount: "10", symbol: "NSP", status: args.new_status },
        error: null,
      };
    }
    return { data: null, error: null };
  };
  const approved = await req(`/api/admin/withdrawals/${wid}/review`, "PATCH", { status: "approved" });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.withdrawal.status, "approved");

  // 2. Invalid tx_hash format rejected at Zod validation
  const badHash = await req(`/api/admin/withdrawals/${wid}/mark-paid`, "POST", { tx_hash: "0x1234" });
  assert.equal(badHash.status, 400);

  // 3. Duplicate tx_hash blocked with 409
  resolveRpc = (fn) => {
    if (fn === "admin_withdrawal_mark_paid") {
      return { data: null, error: { message: "DUPLICATE_TX_HASH" } };
    }
    return { data: null, error: null };
  };
  const dup = await req(`/api/admin/withdrawals/${wid}/mark-paid`, "POST", { tx_hash: txHash });
  assert.equal(dup.status, 409);

  // 4. Valid unique tx_hash marks withdrawal as processed
  resolveRpc = (fn, args) => {
    if (fn === "admin_withdrawal_mark_paid") {
      return {
        data: { id: args.wid, user_id: userId, amount: "10", symbol: "NSP", status: "processed", tx_hash: args.p_tx_hash },
        error: null,
      };
    }
    return { data: null, error: null };
  };
  const processed = await req(`/api/admin/withdrawals/${wid}/mark-paid`, "POST", { tx_hash: txHash });
  assert.equal(processed.status, 200);
  assert.equal(processed.body.withdrawal.status, "processed");
  assert.equal(processed.body.withdrawal.tx_hash, txHash);
});
