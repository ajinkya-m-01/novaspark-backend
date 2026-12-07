import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { decimal, units } from "../../lib/amounts.js";
import { adminLimiter, MAX_LIMIT, parseFieldErrors } from "./_helpers.js";

const router = Router();
const limiter = adminLimiter(30);

const querySchema = z.object({
  type: z.enum(["users", "transactions", "staking", "referrals"]),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(50),
});

async function buildUsersReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("profiles")
    .select("id, created_at, status, kyc_status, country_iso2", { count: "exact" })
    .neq("role", "admin")
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("created_at", from);
  if (to) rowsQuery = rowsQuery.lte("created_at", to);

  const [aggRes, rowsRes] = await Promise.all([
    supabase.rpc("admin_report_users", { p_from: from ?? null, p_to: to ?? null }),
    rowsQuery,
  ]);
  if (aggRes.error) throw aggRes.error;
  if (rowsRes.error) throw rowsRes.error;

  const agg = aggRes.data ?? {};
  const total = rowsRes.count ?? Number(agg.total ?? 0);
  return {
    total: Number(agg.total ?? total),
    byStatus: agg.byStatus ?? {},
    byKycStatus: agg.byKycStatus ?? {},
    byCountry: agg.byCountry ?? {},
    signupsByDay: agg.signupsByDay ?? [],
    rows: rowsRes.data ?? [],
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

async function buildTransactionsReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("transactions")
    .select("id, created_at, type, status, amount, symbol, usd_value", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("created_at", from);
  if (to) rowsQuery = rowsQuery.lte("created_at", to);

  const [aggRes, rowsRes] = await Promise.all([
    supabase.rpc("admin_report_transactions", { p_from: from ?? null, p_to: to ?? null }),
    rowsQuery,
  ]);
  if (aggRes.error) throw aggRes.error;
  if (rowsRes.error) throw rowsRes.error;

  const agg = aggRes.data ?? {};
  const total = rowsRes.count ?? Number(agg.total ?? 0);
  return {
    total: Number(agg.total ?? total),
    totalVolumeUsd: decimal(units(agg.totalVolumeUsd ?? "0"), 2),
    byType: agg.byType ?? {},
    byStatus: agg.byStatus ?? {},
    volumeByDay: agg.volumeByDay ?? [],
    rows: rowsRes.data ?? [],
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

async function buildStakingReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("staking_positions")
    .select("id, created_at, lock_days, amount, earned, status", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("created_at", from);
  if (to) rowsQuery = rowsQuery.lte("created_at", to);

  const [aggRes, rowsRes] = await Promise.all([
    supabase.rpc("admin_report_staking", { p_from: from ?? null, p_to: to ?? null }),
    rowsQuery,
  ]);
  if (aggRes.error) throw aggRes.error;
  if (rowsRes.error) throw rowsRes.error;

  const agg = aggRes.data ?? {};
  const total = rowsRes.count ?? Number(agg.total ?? 0);
  return {
    total: Number(agg.total ?? total),
    totalStaked: decimal(units(agg.totalStaked ?? "0"), 4),
    totalEarned: decimal(units(agg.totalEarned ?? "0"), 4),
    byLockDays: agg.byLockDays ?? {},
    byStatus: agg.byStatus ?? {},
    positionsByDay: agg.positionsByDay ?? [],
    rows: rowsRes.data ?? [],
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

async function buildReferralsReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("profiles")
    .select("id, created_at, sponsor_id, display_name, email", { count: "exact" })
    .neq("role", "admin")
    .not("sponsor_id", "is", null)
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("created_at", from);
  if (to) rowsQuery = rowsQuery.lte("created_at", to);

  const [aggRes, rowsRes] = await Promise.all([
    supabase.rpc("admin_report_referrals", { p_from: from ?? null, p_to: to ?? null }),
    rowsQuery,
  ]);
  if (aggRes.error) throw aggRes.error;
  if (rowsRes.error) throw rowsRes.error;

  const agg = aggRes.data ?? {};
  const total = rowsRes.count ?? Number(agg.total ?? 0);
  return {
    total: Number(agg.total ?? total),
    topReferrers: agg.topReferrers ?? [],
    referralsByDay: agg.referralsByDay ?? [],
    rows: rowsRes.data ?? [],
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

// ─── GET /api/admin/reports ───────────────────────────────────────────────────
router.get("/", limiter, async (req, res) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters", fields: parseFieldErrors(parsed.error) });
  }
  const { type, from, to, page, limit } = parsed.data;

  try {
    let report;
    if (type === "users") report = await buildUsersReport(from, to, page, limit);
    else if (type === "transactions") report = await buildTransactionsReport(from, to, page, limit);
    else if (type === "staking") report = await buildStakingReport(from, to, page, limit);
    else report = await buildReferralsReport(from, to, page, limit);

    return res.json({ ok: true, type, from: from ?? null, to: to ?? null, report });
  } catch (err) {
    console.error("Admin report error:", err);
    return res.status(500).json({ error: "Failed to generate report" });
  }
});

export default router;
