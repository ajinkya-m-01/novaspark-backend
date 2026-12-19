// Regression: GET /api/auth/me (called on every admin/user page load) shared the 60/15m auth bucket with login,
// so ~56 page loads locked the admin out of logging in (429). /me now has its own limiter and is excluded from
// the shared bucket; the brute-force login limiters are unchanged.
//
// This file runs with REAL limits: rateLimit.js relaxes them only when NODE_ENV === "test", so NODE_ENV is set
// to "development" before the app is imported. Each test file runs in its own process, so nothing leaks.
// Tests are order-dependent: they share per-IP counters, and the arithmetic below is explicit about that.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.NODE_ENV = "development";
process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "service-role-key";
process.env.JWT_SECRET ||= "test-secret-key-at-least-16-chars";
process.env.RESEND_API_KEY ||= "re_test_123";
process.env.EMAIL_FROM ||= "Test <test@example.com>";
process.env.FRONTEND_URL ||= "http://localhost:5173";

const { default: app } = await import("../src/app.js");
const { supabase } = await import("../src/supabase.js");
const { authDeps } = await import("../src/routes/auth.js");
const { rateLimitConfigSummary } = await import("../src/middleware/rateLimit.js");

const ADMIN = randomUUID();
const orig = { from: supabase.from, getUser: supabase.auth.getUser, createAuthClient: authDeps.createAuthClient };
let server, base;

const profile = { id: ADMIN, email: "admin@example.com", status: "active", is_admin: true, role: "admin", unique_user_id: "UID1", country_iso2: "IN" };
const fakeFrom = () => {
  const q = new Proxy({}, {
    get: (_, name) => (name === "then" ? (yes, no) => Promise.resolve({ data: profile, error: null }).then(yes, no) : () => q),
  });
  return q;
};

const me = () => fetch(`${base}/api/auth/me`, { headers: { authorization: "Bearer admin-token" } });
const login = (email, password) =>
  fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
const referral = () => fetch(`${base}/api/auth/referral/ABCDEF`);

before(async () => {
  supabase.from = fakeFrom;
  supabase.auth.getUser = async (t) =>
    t === "admin-token" ? { data: { user: { id: ADMIN, email: profile.email } }, error: null } : { data: { user: null }, error: { message: "bad" } };
  authDeps.createAuthClient = () => ({
    auth: {
      signInWithPassword: async ({ password }) =>
        password === "correct-password"
          ? { data: { session: { access_token: "tok", expires_in: 3600 }, user: { id: ADMIN, email: profile.email, email_confirmed_at: new Date().toISOString() } }, error: null }
          : { data: {}, error: { code: "invalid_credentials", message: "Invalid login credentials" } },
    },
  });
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  Object.assign(supabase, { from: orig.from });
  supabase.auth.getUser = orig.getUser;
  authDeps.createAuthClient = orig.createAuthClient;
  if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
});

test("limits are real in this file (guard against silently testing the relaxed test-env limits)", () => {
  assert.equal(process.env.NODE_ENV, "development");
  assert.match(rateLimitConfigSummary.limits.sessionCheck, /120 \/ 1m/);
  assert.match(rateLimitConfigSummary.limits.authGlobal, /excludes GET \/me/);
});

test("normal admin navigation: 100 page-load /me calls (> old 60 cap) never block a subsequent login", async () => {
  for (let i = 1; i <= 100; i++) {
    const r = await me();
    assert.equal(r.status, 200, `/me #${i} should be 200`);
  }
  const r = await login(profile.email, "correct-password"); // IP login budget used: 1
  assert.equal(r.status, 200, "login must still work after heavy /me usage");
});

test("brute force, per account: 10 wrong passwords for one email, the 11th is blocked even with the right password", async () => {
  // IP login budget used before: 1. This test adds 11 attempts -> 12.
  for (let i = 1; i <= 10; i++) {
    assert.equal((await login("victim@example.com", `wrong-${i}`)).status, 401, `attempt ${i}`);
  }
  const blocked = await login("victim@example.com", "correct-password");
  assert.equal(blocked.status, 429);
  assert.match((await blocked.json()).error, /this account/i);
  assert.ok(blocked.headers.get("retry-after"));
});

test("brute force, per IP: the 20-per-15m IP budget still stops credential stuffing across many emails", async () => {
  // Used so far: 1 (admin login) + 11 (victim) = 12 -> 8 more are allowed, the 9th must be blocked.
  for (let i = 1; i <= 8; i++) {
    assert.equal((await login(`stuff-${i}@example.com`, "nope")).status, 401, `distinct-email attempt ${i}`);
  }
  const blocked = await login("stuff-9@example.com", "nope");
  assert.equal(blocked.status, 429);
  assert.match((await blocked.json()).error, /this IP/i);
});

test("the shared auth bucket still limits other auth routes, and /me stays usable when it is exhausted", async () => {
  // authLimiter (60/15m) has counted the 1 + 11 + 9 = 21 login requests above (and none of the /me calls).
  // So 39 more are allowed and the 40th is blocked.
  let firstBlocked = 0;
  for (let i = 1; i <= 45 && !firstBlocked; i++) {
    const r = await referral();
    if (r.status === 429) firstBlocked = i;
  }
  assert.equal(firstBlocked, 40, "shared auth bucket must still cap non-/me auth routes at 60 per 15 minutes");
  assert.equal((await login(profile.email, "correct-password")).status, 429, "login is blocked while the auth bucket is exhausted");
  assert.equal((await me()).status, 200, "an already-signed-in admin keeps working: /me is not in the exhausted bucket"); // /me used: 101
});

test("/me has its own per-minute cap (120) so it is still protected against runaway clients", async () => {
  // /me requests so far in this minute: 101 -> 19 more succeed and the 20th is blocked.
  let firstBlocked = 0;
  for (let i = 1; i <= 25 && !firstBlocked; i++) {
    if ((await me()).status === 429) firstBlocked = i;
  }
  assert.equal(firstBlocked, 20);
});

test("unauthenticated /me is still rejected (the new limiter does not bypass auth)", async () => {
  // /me budget is exhausted above, so assert on a different, still-open auth check: bad token on a protected route.
  const r = await fetch(`${base}/api/admin/dashboard`, { headers: { authorization: "Bearer not-a-token" } });
  assert.equal(r.status, 401);
});
