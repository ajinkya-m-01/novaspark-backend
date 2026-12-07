// Offline mocked tests for the public presale/staking endpoints. No live DB access.
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import app from "../src/app.js";
import { supabase } from "../src/supabase.js";

let server;
let base;
let result;
let seen;
const originalFrom = supabase.from;

function makeQuery(table) {
  const ops = [];
  const q = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "then") {
          return (resolve, reject) => {
            seen = { table, ops };
            return Promise.resolve(result).then(resolve, reject);
          };
        }
        return (...args) => (ops.push([prop, args]), q);
      },
    },
  );
  return q;
}

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  supabase.from = (table) => makeQuery(table);
});

after(async () => {
  supabase.from = originalFrom;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  result = { data: [], error: null };
  seen = null;
});

test("GET /api/presale/active returns null when no round is live", async () => {
  const res = await fetch(`${base}/api/presale/active`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { round: null });
  assert.equal(seen.table, "presale_rounds");
  assert.ok(seen.ops.some(([k, a]) => k === "eq" && a[0] === "status" && a[1] === "active"));
});

test("GET /api/presale/active returns the live round", async () => {
  const round = { name: "Round 1", price_usd: "0.05", hard_cap: "1000", sold: "250" };
  result = { data: [round], error: null };
  const res = await fetch(`${base}/api/presale/active`);
  assert.deepEqual(await res.json(), { round });
});

test("GET /api/presale/active hides database errors", async () => {
  result = { data: null, error: { message: "secret detail" } };
  const res = await fetch(`${base}/api/presale/active`);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "Could not load presale" });
});

test("GET /api/staking/config maps basis points to APY percent", async () => {
  result = {
    data: [
      { lock_days: 30, reward_rate_bps: 500 },
      { lock_days: 365, reward_rate_bps: 2050 },
    ],
    error: null,
  };
  const res = await fetch(`${base}/api/staking/config`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    options: [
      { lock_days: 30, apy_percent: 5 },
      { lock_days: 365, apy_percent: 20.5 },
    ],
  });
  assert.ok(seen.ops.some(([k, a]) => k === "eq" && a[0] === "is_active" && a[1] === true));
});
