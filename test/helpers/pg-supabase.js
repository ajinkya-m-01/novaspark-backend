// A small PostgREST/supabase-js look-alike backed by PGlite so API routes can be tested against the
// REAL SQL migrations (RPCs, constraints, triggers). Covers only what the tested routes use.
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

export async function createPg() {
  const pg = new PGlite();
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb);
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$ SELECT NULL::uuid; $$ LANGUAGE sql STABLE;
    DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  `);
  const baseline = fs.readFileSync(path.resolve("sql/BASELINE.sql"), "utf8")
    .replace(/CREATE EXTENSION IF NOT EXISTS[^;]*;/gi, "")
    .replace(/CREATE INDEX IF NOT EXISTS \S+\s+ON public\.profiles USING gin \([^)]+gin_trgm_ops\);/gi, "");
  await pg.exec(baseline);
  return pg;
}

const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;
const fnMeta = new Map();

async function rpcMeta(pg, fn) {
  if (fnMeta.has(fn)) return fnMeta.get(fn);
  const r = await pg.query(
    `SELECT p.proretset, t.typtype, t.typname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_type t ON t.oid = p.prorettype
     WHERE n.nspname = 'public' AND p.proname = $1 LIMIT 1`, [fn]);
  const meta = r.rows[0] ? { set: r.rows[0].proretset, composite: r.rows[0].typtype === "c", jsonb: r.rows[0].typname === "jsonb" || r.rows[0].typname === "json" } : { set: false, composite: false, jsonb: false };
  fnMeta.set(fn, meta);
  return meta;
}

const toErr = (e) => ({ message: e.message, code: e.code });

export function makeSupabase(pg) {
  async function rpc(fn, args = {}) {
    try {
      const keys = Object.keys(args);
      const params = keys.map((k) => { const v = args[k]; const objArray = Array.isArray(v) && v.some((x) => x !== null && typeof x === "object"); return v !== null && typeof v === "object" && (!Array.isArray(v) || objArray) ? JSON.stringify(v) : v; });
      const sql = `SELECT * FROM public.${ident(fn)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(", ")})`;
      const meta = await rpcMeta(pg, fn);
      const r = await pg.query(sql, params);
      if (meta.set) return { data: r.rows, error: null };
      const row = r.rows[0];
      if (!row) return { data: null, error: null };
      if (meta.composite) return { data: Object.values(row).every((v) => v === null) ? null : row, error: null };
      const only = Object.values(row);
      return { data: only.length === 1 ? only[0] : row, error: null };
    } catch (e) {
      return { data: null, error: toErr(e) };
    }
  }

  function from(table) {
    const st = { table, op: "select", where: [], order: [], range: null, limit: null, count: false, single: null, patch: null, rows: null, returning: false };
    const api = {
      select(_cols, opts) { if (st.op === "select") st.op = "select"; else st.returning = true; if (opts?.count) st.count = true; return api; },
      insert(rows) { st.op = "insert"; st.rows = Array.isArray(rows) ? rows : [rows]; return api; },
      update(patch) { st.op = "update"; st.patch = patch; return api; },
      delete() { st.op = "delete"; return api; },
      eq(c, v) { st.where.push([c, "=", v]); return api; },
      neq(c, v) { st.where.push([c, "<>", v]); return api; },
      gt(c, v) { st.where.push([c, ">", v]); return api; },
      gte(c, v) { st.where.push([c, ">=", v]); return api; },
      lt(c, v) { st.where.push([c, "<", v]); return api; },
      lte(c, v) { st.where.push([c, "<=", v]); return api; },
      ilike(c, v) { st.where.push([c, "ILIKE", v]); return api; },
      is(c, v) { st.where.push([c, v === null ? "IS NULL" : "IS", v]); return api; },
      in(c, arr) { st.where.push([c, "IN", arr]); return api; },
      order(c, o = {}) { st.order.push(`${ident(c)} ${o.ascending === false ? "DESC" : "ASC"}`); return api; },
      range(a, b) { st.range = [a, b]; return api; },
      limit(n) { st.limit = n; return api; },
      maybeSingle() { st.single = "maybe"; return api; },
      single() { st.single = "one"; return api; },
      then(res, rej) { return run().then(res, rej); },
    };
    const clause = (params) => {
      if (!st.where.length) return "";
      const parts = st.where.map(([c, op, v]) => {
        if (op === "IS NULL") return `${ident(c)} IS NULL`;
        if (op === "IN") { const ph = v.map((x) => { params.push(x); return `$${params.length}`; }); return `${ident(c)} IN (${ph.join(",") || "NULL"})`; }
        params.push(v); return `${ident(c)} ${op} $${params.length}`;
      });
      return ` WHERE ${parts.join(" AND ")}`;
    };
    async function run() {
      try {
        const params = [];
        let rows;
        let count;
        if (st.op === "select") {
          const w = clause(params);
          if (st.count) count = Number((await pg.query(`SELECT count(*)::int AS n FROM public.${ident(table)}${w}`, params)).rows[0].n);
          let sql = `SELECT * FROM public.${ident(table)}${w}`;
          if (st.order.length) sql += ` ORDER BY ${st.order.join(", ")}`;
          if (st.range) sql += ` LIMIT ${st.range[1] - st.range[0] + 1} OFFSET ${st.range[0]}`;
          else if (st.limit) sql += ` LIMIT ${st.limit}`;
          rows = (await pg.query(sql, params)).rows;
        } else if (st.op === "insert") {
          rows = [];
          for (const row of st.rows) {
            const keys = Object.keys(row);
            const p = keys.map((k) => (row[k] !== null && typeof row[k] === "object" ? JSON.stringify(row[k]) : row[k]));
            const sql = keys.length
              ? `INSERT INTO public.${ident(table)} (${keys.map(ident).join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`
              : `INSERT INTO public.${ident(table)} DEFAULT VALUES RETURNING *`;
            rows.push(...(await pg.query(sql, p)).rows);
          }
        } else if (st.op === "update") {
          const keys = Object.keys(st.patch);
          keys.forEach((k) => params.push(st.patch[k] !== null && typeof st.patch[k] === "object" ? JSON.stringify(st.patch[k]) : st.patch[k]));
          const sets = keys.map((k, i) => `${ident(k)} = $${i + 1}`).join(", ");
          rows = (await pg.query(`UPDATE public.${ident(table)} SET ${sets}${clause(params)} RETURNING *`, params)).rows;
        } else {
          rows = (await pg.query(`DELETE FROM public.${ident(table)}${clause(params)} RETURNING *`, params)).rows;
        }
        if (st.single) {
          if (rows.length > 1) return { data: null, error: { message: "multiple rows" } };
          if (!rows.length && st.single === "one") return { data: null, error: { message: "no rows", code: "PGRST116" } };
          return { data: rows[0] ?? null, error: null, count };
        }
        return { data: rows, error: null, count };
      } catch (e) {
        return { data: null, error: toErr(e) };
      }
    }
    return api;
  }
  return { rpc, from };
}
