import test from "node:test";
import assert from "node:assert/strict";
import { notifyUser } from "../src/lib/notify.js";

function fakeSupabase(result) {
  const calls = [];
  return {
    calls,
    from(table) {
      return {
        insert: async (row) => {
          calls.push({ table, row });
          if (result instanceof Error) throw result;
          return result;
        },
      };
    },
  };
}

test("notifyUser inserts a well-formed notification", async () => {
  const sb = fakeSupabase({ error: null });
  const ok = await notifyUser(sb, { userId: "u1", title: "T", message: "M", type: "reward", link: "/rewards" });
  assert.equal(ok, true);
  assert.deepEqual(sb.calls[0], {
    table: "notifications",
    row: { user_id: "u1", title: "T", message: "M", type: "reward", link: "/rewards", link_type: "internal" },
  });
});

test("notifyUser never throws: database error or exception returns false", async () => {
  assert.equal(await notifyUser(fakeSupabase({ error: { message: "boom" } }), { userId: "u1", title: "T", message: "M" }), false);
  assert.equal(await notifyUser(fakeSupabase(new Error("network")), { userId: "u1", title: "T", message: "M" }), false);
});

test("notifyUser skips incomplete input without touching the database", async () => {
  const sb = fakeSupabase({ error: null });
  assert.equal(await notifyUser(sb, { userId: "", title: "T", message: "M" }), false);
  assert.equal(sb.calls.length, 0);
});
