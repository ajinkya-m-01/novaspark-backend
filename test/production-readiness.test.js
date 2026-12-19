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
const { setSessionCookies, clearSessionCookies } = await import("../src/middleware/auth.js");

const USER_ID = randomUUID();
const orig = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
  updateUserById: supabase.auth.admin.updateUserById,
  signOut: supabase.auth.admin.signOut,
  samesite: config.COOKIE_SAMESITE,
  joinEnabled: config.SEVEN_LEVEL_JOIN_ENABLED,
};
const signOutCalls = [];
const rpcCalls = [];
let server;
let base;

function chain(result) {
  const c = new Proxy(
    {},
    {
      get: (_, prop) =>
        prop === "then"
          ? (res, rej) => Promise.resolve(result).then(res, rej)
          : () => c,
    },
  );
  return c;
}

before(async () => {
  supabase.from = (table) =>
    chain(
      table === "profiles"
        ? { data: { status: "active", is_admin: false, role: "user", unique_user_id: "UID100001", country_iso2: "US" }, error: null }
        : { data: [], count: 0, error: null },
    );
  supabase.rpc = async (name, args) => {
    rpcCalls.push([name, args]);
    return { data: null, error: null };
  };
  supabase.auth.getUser = async (token) =>
    token === "user-token"
      ? { data: { user: { id: USER_ID, email: "user@example.com" } }, error: null }
      : { data: { user: null }, error: { message: "invalid" } };
  supabase.auth.admin.updateUserById = async () => ({ error: null });
  supabase.auth.admin.signOut = async (token, scope) => {
    signOutCalls.push([token, scope]);
    return { error: null };
  };
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  supabase.from = orig.from;
  supabase.rpc = orig.rpc;
  supabase.auth.getUser = orig.getUser;
  supabase.auth.admin.updateUserById = orig.updateUserById;
  supabase.auth.admin.signOut = orig.signOut;
  config.COOKIE_SAMESITE = orig.samesite;
  config.SEVEN_LEVEL_JOIN_ENABLED = orig.joinEnabled;
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

const post = (path, body, token = "user-token") =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

test("seven-level self-join is closed by default and never reaches placement", async () => {
  assert.equal(config.SEVEN_LEVEL_JOIN_ENABLED, false);
  const res = await post("/api/user/membership/seven-level/join", {});
  assert.equal(res.status, 503);
  assert.equal(rpcCalls.filter(([n]) => n === "place_team_hierarchy_node").length, 0);
});

test("reset-password revokes all sessions and clears cookies", async () => {
  signOutCalls.length = 0;
  const res = await post("/api/auth/reset-password", { password: "NewStrong#Pass123" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sessionsRevoked, true);
  assert.deepEqual(signOutCalls, [["user-token", "global"]]);
  const cookies = res.headers.getSetCookie().join(";");
  assert.match(cookies, /nsp_session=;/);
});

test("session cookies follow COOKIE_SAMESITE and force Secure for SameSite=None", () => {
  const out = [];
  const fake = { cookie: (n, v, o) => out.push([n, o]), setHeader: () => {}, clearCookie: () => {} };
  config.COOKIE_SAMESITE = "none";
  setSessionCookies(fake, "tok");
  for (const [, o] of out) {
    assert.equal(o.sameSite, "none");
    assert.equal(o.secure, true);
  }
  out.length = 0;
  config.COOKIE_SAMESITE = "lax";
  setSessionCookies(fake, "tok");
  assert.ok(out.every(([, o]) => o.sameSite === "lax"));
  clearSessionCookies(fake);
});

test("CSRF token is exposed to cross-site frontends and PUT is allowed by CORS", async () => {
  const res = await fetch(`${base}/api/user/wallets/deposit-config`, {
    headers: { cookie: "nsp_session=user-token; nsp_csrf=csrf123" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-csrf-token"), "csrf123");
  const pre = await fetch(`${base}/api/health`, {
    method: "OPTIONS",
    headers: { origin: config.CORS_ORIGIN, "access-control-request-method": "PUT" },
  });
  assert.match(pre.headers.get("access-control-allow-methods") ?? "", /PUT/);
});

test("deposit-config reveals no address until token and treasury are configured", async () => {
  const res = await fetch(`${base}/api/user/wallets/deposit-config`, {
    headers: { authorization: "Bearer user-token" },
  });
  const body = await res.json();
  assert.equal(body.configured, false);
  assert.equal(body.depositAddress, null);
  const anon = await fetch(`${base}/api/user/wallets/deposit-config`);
  assert.equal(anon.status, 401);
});
