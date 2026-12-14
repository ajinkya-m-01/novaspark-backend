/**
 * Email verification (OTP) flow — fully mocked: no live Supabase, no Resend.
 * Run: node --test test/auth-otp.test.js
 */
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import app from "../src/app.js";
import { supabase } from "../src/supabase.js";
import { otpMailer, authDeps } from "../src/routes/auth.js";

// ─── In-memory Supabase fake (only what the auth routes use) ──────────────────
let tables, sentMail, authUsers, confirmCalls, signIn;

function resetState() {
  tables = { email_otps: [], profiles: [], audit_logs: [], notifications: [] };
  sentMail = [];
  authUsers = new Map(); // email -> { id, confirmed, password }
  confirmCalls = [];
  signIn = async ({ email, password }) => {
    const u = authUsers.get(email);
    if (!u || u.password !== password) {
      return { data: {}, error: { code: "invalid_credentials", message: "Invalid login credentials" } };
    }
    if (!u.confirmed) {
      return { data: {}, error: { code: "email_not_confirmed", message: "Email not confirmed" } };
    }
    return {
      data: {
        session: { access_token: "tok" },
        user: { id: u.id, email, email_confirmed_at: new Date().toISOString() },
      },
      error: null,
    };
  };
}

function runQuery(table, ops) {
  const rows = (tables[table] ||= []);
  const has = (n) => ops.find(([k]) => k === n);
  const matches = (row) =>
    ops.every(([k, [col, val]]) => {
      if (k === "eq") return row[col] === val;
      if (k === "gt") return String(row[col]) > String(val);
      return true;
    });

  const ins = has("insert") || has("upsert");
  if (ins) {
    const row = { id: randomUUID(), created_at: new Date().toISOString(), attempts: 0, consumed: false, ...ins[1][0] };
    rows.push(row);
    return { data: has("select") ? { id: row.id } : null, error: null };
  }
  const upd = has("update");
  if (upd) {
    const matched = rows.filter(matches);
    matched.forEach((r) => Object.assign(r, upd[1][0]));
    return { data: has("select") ? (matched[0] ? { id: matched[0].id } : null) : null, error: null };
  }
  let found = rows.filter(matches);
  const order = has("order");
  if (order) found = [...found].sort((a, b) => String(b[order[1][0]]).localeCompare(String(a[order[1][0]])));
  return { data: found[0] ?? null, error: null };
}

const original = {
  from: supabase.from,
  rpc: supabase.rpc,
  createUser: supabase.auth.admin.createUser,
  updateUserById: supabase.auth.admin.updateUserById,
  mailSend: otpMailer.send,
  authClient: authDeps.createAuthClient,
};

let server, base;

before(async () => {
  resetState();
  supabase.rpc = async (name, args) => {
    if (name === "otp_claim_attempt") {
      const now = new Date().toISOString();
      const candidates = tables.email_otps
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
      const row = tables.email_otps.find((r) => r.id === args.p_otp_id && !r.consumed && String(r.expires_at) > now);
      if (!row) return { data: false, error: null };
      row.consumed = true;
      return { data: true, error: null };
    }
    return { data: null, error: null };
  };
  supabase.from = (table) => {
    const ops = [];
    const q = new Proxy({}, {
      get: (_, name) =>
        name === "then"
          ? (yes, no) => Promise.resolve().then(() => runQuery(table, ops)).then(yes, no)
          : (...args) => {
              ops.push([name, args]);
              return q;
            },
    });
    return q;
  };
  supabase.auth.admin.createUser = async ({ email, password }) => {
    if (authUsers.has(email)) {
      return { data: {}, error: { code: "email_exists", message: "A user with this email address has already been registered" } };
    }
    const id = randomUUID();
    authUsers.set(email, { id, password, confirmed: false });
    return { data: { user: { id, email } }, error: null };
  };
  supabase.auth.admin.updateUserById = async (id, attrs) => {
    confirmCalls.push({ id, attrs });
    for (const u of authUsers.values()) if (u.id === id && attrs.email_confirm) u.confirmed = true;
    return { data: {}, error: null };
  };
  otpMailer.send = async (msg) => {
    sentMail.push(msg);
    return { data: { id: "x" }, error: null };
  };
  authDeps.createAuthClient = () => ({ auth: { signInWithPassword: (c) => signIn(c) } });

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(supabase, { from: original.from, rpc: original.rpc });
  supabase.auth.admin.createUser = original.createUser;
  supabase.auth.admin.updateUserById = original.updateUserById;
  otpMailer.send = original.mailSend;
  authDeps.createAuthClient = original.authClient;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(resetState);

const post = async (path, body) => {
  const r = await fetch(`${base}/api/auth${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};

let n = 0;
const newEmail = () => `user${++n}_${Date.now()}@example.com`;
const PASSWORD = "Password123!Secure";
const registerBody = (email) => ({
  email,
  password: PASSWORD,
  displayName: "Test User",
  mobileNumber: "+61412345678",
  countryCode: "+61",
  countryIso2: "AU",
  country: "Australia",
  agreeTerms: true,
});
const lastCode = () => sentMail.at(-1).html.match(/>(\d{6})</)[1];
const wrong = (code) => (code === "123456" ? "654321" : "123456");

async function signup(email) {
  const res = await post("/register", registerBody(email));
  assert.equal(res.status, 201);
  return res;
}

test("register creates an UNVERIFIED user, emails an OTP and returns no session", async () => {
  const email = newEmail();
  const res = await signup(email);
  assert.equal(res.body.verificationRequired, true);
  assert.equal(res.body.session, undefined);
  assert.equal(res.body.user, undefined);
  assert.equal(authUsers.get(email).confirmed, false);
  assert.equal(sentMail.length, 1);
  assert.equal(sentMail[0].to, email);
  assert.equal(tables.email_otps[0].type, "register");
  assert.match(tables.email_otps[0].code_hash, /^\$2[aby]\$/); // bcrypt, never plaintext
});

test("register answers identically for an existing email (no enumeration)", async () => {
  const email = newEmail();
  const first = await signup(email);
  const second = await post("/register", registerBody(email));
  assert.equal(second.status, first.status);
  assert.deepEqual(second.body, first.body);
  assert.equal(sentMail.length, 1); // no second email for the duplicate
});

test("login is blocked with EMAIL_NOT_VERIFIED until the email is verified", async () => {
  const email = newEmail();
  await signup(email);
  const res = await post("/login", { email, password: PASSWORD });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, "EMAIL_NOT_VERIFIED");
  assert.equal(res.body.session, undefined);
  assert.equal(confirmCalls.length, 0); // no auto-confirm
});

test("login gives the same generic error for a wrong password and an unknown email", async () => {
  const email = newEmail();
  await signup(email);
  const badPw = await post("/login", { email, password: "Wrong-password1!" });
  const unknown = await post("/login", { email: newEmail(), password: PASSWORD });
  assert.equal(badPw.status, 401);
  assert.deepEqual(badPw.body, unknown.body);
  assert.equal(badPw.body.error, "Invalid email or password");
});

test("wrong OTP is rejected and reports remaining attempts", async () => {
  const email = newEmail();
  await signup(email);
  const res = await post("/otp/verify", { destination: email, code: wrong(lastCode()), type: "register" });
  assert.equal(res.status, 400);
  assert.equal(res.body.attemptsRemaining, 4);
  assert.equal(authUsers.get(email).confirmed, false);
  assert.equal(confirmCalls.length, 0);
});

test("the code locks after 5 wrong attempts, even for the correct code", async () => {
  const email = newEmail();
  await signup(email);
  const good = lastCode();
  for (let i = 1; i <= 5; i++) {
    const r = await post("/otp/verify", { destination: email, code: wrong(good), type: "register" });
    assert.equal(r.status, 400);
    assert.equal(r.body.attemptsRemaining, 5 - i);
  }
  const locked = await post("/otp/verify", { destination: email, code: good, type: "register" });
  assert.equal(locked.status, 429);
  assert.equal(authUsers.get(email).confirmed, false);
  // The code is now dead; a fresh one is needed.
  const after = await post("/otp/verify", { destination: email, code: good, type: "register" });
  assert.equal(after.status, 400);
});

test("successful verify confirms the auth user and profile, then login works", async () => {
  const email = newEmail();
  await signup(email);
  const res = await post("/otp/verify", { destination: email, code: lastCode(), type: "register" });
  assert.equal(res.status, 200);
  assert.equal(res.body.verified, true);

  const userId = authUsers.get(email).id;
  assert.deepEqual(confirmCalls, [{ id: userId, attrs: { email_confirm: true } }]);
  const profile = tables.profiles.find((p) => p.id === userId);
  assert.equal(profile.email_verified, true);
  assert.ok(profile.email_verified_at);
  assert.equal(tables.email_otps[0].consumed, true);

  const login = await post("/login", { email, password: PASSWORD });
  assert.equal(login.status, 200);
  assert.equal(login.body.session.access_token, "tok");

  // A used code cannot be replayed.
  const replay = await post("/otp/verify", { destination: email, code: lastCode(), type: "register" });
  assert.equal(replay.status, 400);
});

test("resend is throttled for 60 seconds, then allowed", async () => {
  const email = newEmail();
  await signup(email); // register already sent one code
  const early = await post("/otp/send", { destination: email, type: "register" });
  assert.equal(early.status, 429);
  assert.ok(early.body.retryAfter > 0 && early.body.retryAfter <= 60);
  assert.equal(sentMail.length, 1);

  // Age the existing code past the cooldown window.
  tables.email_otps[0].created_at = new Date(Date.now() - 61_000).toISOString();
  const later = await post("/otp/send", { destination: email, type: "register" });
  assert.equal(later.status, 200);
  assert.equal(sentMail.length, 2);
});

test("OTP verify is rate limited per email", async () => {
  const email = newEmail();
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await post("/otp/verify", { destination: email, code: "123456", type: "register" })).status);
  }
  assert.equal(statuses.at(-1), 429);
  assert.ok(statuses.slice(0, 10).every((s) => s === 400));
});

test("forgot-password validates input with Zod", async () => {
  const bad = await post("/forgot-password", { email: "not-an-email" });
  assert.equal(bad.status, 400);
  const missing = await post("/forgot-password", {});
  assert.equal(missing.status, 400);
});
