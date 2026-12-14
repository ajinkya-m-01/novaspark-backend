// Offline tests: PGlite (in-memory) for RLS/grants, mocked supabase for wallet login. No live DB access.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import app from "../src/app.js";
import { supabase } from "../src/supabase.js";

// ─── 0011_lock_profiles.sql ───────────────────────────────────────────────────
test("SQL 0011: authenticated cannot update is_admin or insert profiles/wallets/notifications", async () => {
  const db = new PGlite();
  const uid = "11111111-1111-4111-8111-111111111111";
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('app.uid')::uuid $$;
    CREATE TABLE public.profiles(id uuid primary key, is_admin boolean default false);
    CREATE TABLE public.wallets(id serial primary key, user_id uuid);
    CREATE TABLE public.notifications(id serial primary key, user_id uuid);
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
    ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
    ALTER TABLE wallets ENABLE ROW LEVEL SECURITY;
    ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Users can view own profile" ON profiles FOR SELECT USING (auth.uid()=id);
    CREATE POLICY "Users can update own profile" ON profiles FOR UPDATE USING (auth.uid()=id);
    CREATE POLICY "Users can insert own profile" ON profiles FOR INSERT WITH CHECK (auth.uid()=id);
    CREATE POLICY "Users can insert own wallets" ON wallets FOR INSERT WITH CHECK (auth.uid()=user_id);
    CREATE POLICY "Users can insert own notifications" ON notifications FOR INSERT WITH CHECK (auth.uid()=user_id);
    INSERT INTO profiles(id) VALUES ('${uid}');`);
  const sql = await readFile(new URL("../sql/0011_lock_profiles.sql", import.meta.url), "utf8");
  await db.exec(sql);
  await db.exec(sql); // idempotent
  await db.exec(`SET app.uid='${uid}'; SET ROLE authenticated;`);
  await assert.rejects(db.query("UPDATE profiles SET is_admin=true WHERE id=$1", [uid]), /permission denied/);
  await assert.rejects(db.query("INSERT INTO profiles(id) VALUES (gen_random_uuid())"), /permission denied/);
  await assert.rejects(db.query("INSERT INTO wallets(user_id) VALUES ($1)", [uid]), /permission denied/);
  await assert.rejects(db.query("INSERT INTO notifications(user_id) VALUES ($1)", [uid]), /permission denied/);
  assert.equal((await db.query("SELECT is_admin FROM profiles")).rows[0].is_admin, false);
  await db.exec("RESET ROLE; SET ROLE service_role;");
  await db.query("UPDATE profiles SET is_admin=true WHERE id=$1", [uid]); // backend still can
  await db.close();
});

// ─── Wallet login ─────────────────────────────────────────────────────────────
const noopQuery = () => {
  const q = new Proxy({}, { get: (_, n) => (n === "then" ? (y, r) => Promise.resolve({ data: null, error: null }).then(y, r) : () => q) });
  return q;
};
async function withServer(fn) {
  const origFrom = supabase.from, origRpc = supabase.rpc, origAdmin = supabase.auth.admin;
  const created = [];
  const nonces = [];
  supabase.rpc = async (name, args) => {
    if (name === "ensure_wallet_user_profile") {
      return {
        data: {
          profile_id: args.p_user_id,
          unique_user_id: "UID100001",
          referral_code: "NSP-WALLET01",
          wallet_id: "w-1",
          wallet_address: args.p_wallet_address,
          is_primary: true,
        },
        error: null,
      };
    }
    return { data: null, error: null };
  };
  supabase.from = (table) => {
    if (table !== "auth_nonces") return noopQuery();
    const state = { op: null, filters: {}, payload: null };
    const q = {
      insert(row) { state.op = "insert"; state.payload = row; return q; },
      delete() { state.op = "delete"; return q; },
      eq(col, val) { state.filters[col] = val; return q; },
      select() { return q; },
      maybeSingle() { state.single = true; return q; },
      then(y, r) {
        if (state.op === "insert") {
          nonces.push({ ...state.payload });
          return Promise.resolve({ data: state.payload, error: null }).then(y, r);
        }
        if (state.op === "delete") {
          const idx = nonces.findIndex((n) => n.address === state.filters.address && n.nonce === state.filters.nonce);
          const found = idx >= 0 ? nonces.splice(idx, 1)[0] : null;
          return Promise.resolve({ data: found, error: null }).then(y, r);
        }
        return Promise.resolve({ data: null, error: null }).then(y, r);
      },
    };
    return q;
  };
  supabase.auth.admin = {
    createUser: async (a) => { created.push(a); return { data: { user: { id: "u-1", email: a.email, user_metadata: a.user_metadata } }, error: null }; },
    getUserById: async () => ({ data: { user: null } }),
  };
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try { await fn({ post, created }); } finally {
    server.closeAllConnections(); await new Promise((r) => server.close(r));
    supabase.from = origFrom; supabase.rpc = origRpc; supabase.auth.admin = origAdmin;
  }
}

test("wallet login: valid signature succeeds once, random password, nonce is single-use", async () => {
  await withServer(async ({ post, created }) => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const n = await post("/api/auth/nonce", { address: acct.address });
    assert.match(n.body.message, /Expiration Time: /);
    const signature = await acct.signMessage({ message: n.body.message });
    const body = { address: acct.address, nonce: n.body.nonce, message: n.body.message, signature };
    const ok = await post("/api/auth/verify-wallet", body);
    assert.equal(ok.status, 200);
    assert.ok(ok.body.session.access_token);
    assert.equal(created.length, 1);
    assert.ok(!created[0].password.startsWith("WLT_"));
    assert.ok(created[0].password.length >= 32);
    assert.equal((await post("/api/auth/verify-wallet", body)).status, 400); // replay
  });
});

test("wallet login: tampered domain/expiry/nonce are rejected", async () => {
  await withServer(async ({ post, created }) => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const attempt = async (mutate) => {
      const n = await post("/api/auth/nonce", { address: acct.address });
      const m = mutate(n.body);
      const signature = await acct.signMessage({ message: m.message });
      return post("/api/auth/verify-wallet", { address: acct.address, nonce: m.nonce, message: m.message, signature });
    };
    const badDomain = await attempt((b) => ({ ...b, message: b.message.replace(/^[^ ]+ wants/, "evil.example wants") }));
    assert.equal(badDomain.status, 400);
    const badExpiry = await attempt((b) => ({ ...b, message: b.message.replace(/Expiration Time: .*/, "Expiration Time: 2099-01-01T00:00:00.000Z") }));
    assert.equal(badExpiry.status, 400);
    const badNonce = await attempt((b) => ({ ...b, nonce: "00000000-0000-0000-0000-000000000000" }));
    assert.equal(badNonce.status, 400);
    assert.equal(created.length, 0);
  });
});
