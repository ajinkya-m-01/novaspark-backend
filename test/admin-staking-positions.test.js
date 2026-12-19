// Regression: GET /api/admin/staking/positions returned 500 because it selected staking_positions.reward_rate_bps,
// a column that only exists on staking_config. The per-position column is `reward_rate`.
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
const { STAKING_POSITION_SELECT } = await import("../src/routes/admin/staking.js");

let pg, server, base;
const ADMIN = randomUUID(), USER = randomUUID();
const selects = [];
const orig = { from: supabase.from, rpc: supabase.rpc, getUser: supabase.auth.getUser };

const get = async (url, token = "admin-token") => {
  const res = await fetch(base + url, { headers: { authorization: `Bearer ${token}` } });
  let json = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
};

// Base (non-embedded) columns of the select list, e.g. "id, user_id, ..., profiles(display_name, email)" -> [...]
const baseColumns = (select) => select.replace(/\w+\([^)]*\)/g, "").split(",").map((c) => c.trim()).filter(Boolean);

before(async () => {
  pg = await createPg();
  const sb = makeSupabase(pg);
  for (const [id, role, admin] of [[ADMIN, "admin", true], [USER, "user", false]]) {
    await pg.query("INSERT INTO auth.users (id,email) VALUES ($1,$2)", [id, `${id}@example.com`]);
    await pg.query("UPDATE public.profiles SET role=$2, is_admin=$3, status='active' WHERE id=$1", [id, role, admin]);
  }
  await pg.query(
    `INSERT INTO public.staking_positions (user_id, wallet_address, amount, lock_days, unlocks_at, reward_rate, status)
     VALUES ($1, $2, 100, 90, now() + interval '90 days', 9, 'active')`,
    [USER, "0x" + "ab".repeat(20)],
  );
  supabase.rpc = sb.rpc;
  // Record the column list the route asks for; delegate execution to the PGlite-backed client.
  supabase.from = (table) => {
    const q = sb.from(table);
    if (table !== "staking_positions") return q;
    return new Proxy(q, {
      get: (t, prop) => (prop === "select" ? (cols, opts) => { selects.push(cols); return t.select(cols, opts); } : t[prop]),
    });
  };
  supabase.auth.getUser = async (t) =>
    t === "admin-token" ? { data: { user: { id: ADMIN, email: "a@example.com" } }, error: null }
    : t === "user-token" ? { data: { user: { id: USER, email: "u@example.com" } }, error: null }
    : { data: { user: null }, error: { message: "bad" } };
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  Object.assign(supabase, orig);
  if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  await pg?.close();
});

test("positions select never references reward_rate_bps and uses the per-position reward_rate", () => {
  assert.ok(!/reward_rate_bps/.test(STAKING_POSITION_SELECT));
  assert.ok(baseColumns(STAKING_POSITION_SELECT).includes("reward_rate"));
});

test("every column the positions route selects exists on staking_positions in the BASELINE schema", async () => {
  const cols = baseColumns(STAKING_POSITION_SELECT);
  const r = await pg.query(`SELECT ${cols.map((c) => `"${c}"`).join(", ")} FROM public.staking_positions LIMIT 1`);
  assert.equal(r.rows.length, 1);
  // The old column is exactly what used to break: confirm it is genuinely absent from this table.
  await assert.rejects(pg.query("SELECT reward_rate_bps FROM public.staking_positions"), /reward_rate_bps/);
});

test("GET /api/admin/staking/positions returns 200 with the row and per-position reward_rate", async () => {
  selects.length = 0;
  const r = await get("/api/admin/staking/positions?page=1&limit=15");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.total, 1);
  assert.equal(r.json.positions.length, 1);
  assert.equal(Number(r.json.positions[0].reward_rate), 9);
  assert.equal(selects.at(-1), STAKING_POSITION_SELECT);
});

test("positions status filter still works for every allowed status and rejects others", async () => {
  for (const s of ["active", "unlocked", "unstaked"]) {
    const r = await get(`/api/admin/staking/positions?status=${s}&page=1&limit=15`);
    assert.equal(r.status, 200, `status=${s}`);
  }
  assert.equal((await get("/api/admin/staking/positions?status=bogus")).status, 400);
});

test("positions endpoint stays admin-only", async () => {
  assert.equal((await get("/api/admin/staking/positions", "user-token")).status, 403);
  assert.equal((await get("/api/admin/staking/positions", "nobody")).status, 401);
});
