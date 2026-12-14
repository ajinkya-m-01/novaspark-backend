import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { decimal, units } from "../../lib/amounts.js";
import { adminLimiter, MAX_LIMIT, parseFieldErrors, requirePermission } from "./_helpers.js";

const router = Router();
const limiter = adminLimiter(30);

const REPORT_TYPES = [
  "users",
  "transactions",
  "staking",
  "referrals",
  "withdrawals",
  "kyc",
  "support",
  "ledger",
  "membership",
  "donations",
];

const querySchema = z.object({
  type: z.enum(REPORT_TYPES),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(50),
});

function countBy(rows, key) {
  const counts = {};
  for (const r of rows) {
    const val = String(r[key] ?? "unknown");
    counts[val] = (counts[val] ?? 0) + 1;
  }
  return counts;
}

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
    .select("id, created_at, type, status, amount, symbol, usd_value, tx_hash", { count: "exact" })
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
    .select("id, created_at, lock_days, amount, earned, status, unlocks_at", { count: "exact" })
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

async function buildWithdrawalsReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("withdrawal_requests")
    .select("id, user_id, amount, symbol, wallet_address, status, tx_hash, created_at, processed_at", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("created_at", from);
  if (to) rowsQuery = rowsQuery.lte("created_at", to);

  const rowsRes = await rowsQuery;
  if (rowsRes.error) throw rowsRes.error;
  const rows = rowsRes.data ?? [];
  const total = rowsRes.count ?? rows.length;
  const processedUnits = rows
    .filter((r) => r.status === "processed")
    .reduce((acc, r) => acc + units(String(r.amount ?? "0")), 0n);

  return {
    total,
    processedAmount: decimal(processedUnits, 4),
    byStatus: countBy(rows, "status"),
    rows,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

async function buildKycReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("kyc_submissions")
    .select("id, user_id, document_type, country_iso2, status, submitted_at, reviewed_at", { count: "exact" })
    .order("submitted_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("submitted_at", from);
  if (to) rowsQuery = rowsQuery.lte("submitted_at", to);

  const rowsRes = await rowsQuery;
  if (rowsRes.error) throw rowsRes.error;
  const rows = rowsRes.data ?? [];
  const total = rowsRes.count ?? rows.length;

  return {
    total,
    byStatus: countBy(rows, "status"),
    byDocumentType: countBy(rows, "document_type"),
    rows,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

async function buildSupportReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("support_tickets")
    .select("id, user_id, subject, category, status, priority, assigned_to, created_at, updated_at", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("created_at", from);
  if (to) rowsQuery = rowsQuery.lte("created_at", to);

  const rowsRes = await rowsQuery;
  if (rowsRes.error) throw rowsRes.error;
  const rows = rowsRes.data ?? [];
  const total = rowsRes.count ?? rows.length;

  return {
    total,
    byStatus: countBy(rows, "status"),
    byPriority: countBy(rows, "priority"),
    rows,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

async function buildLedgerReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("ledger_entries")
    .select("id, user_id, type, amount, symbol, ref_type, ref_id, note, created_at", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("created_at", from);
  if (to) rowsQuery = rowsQuery.lte("created_at", to);

  const [rowsRes, reconcileRes] = await Promise.all([
    rowsQuery,
    supabase.rpc("ledger_reconcile_summary"),
  ]);
  if (rowsRes.error) throw rowsRes.error;
  const rows = rowsRes.data ?? [];
  const total = rowsRes.count ?? rows.length;

  return {
    total,
    byType: countBy(rows, "type"),
    reconciliation: reconcileRes.data ?? null,
    rows,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

async function buildMembershipReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let historyQuery = supabase
    .from("membership_history")
    .select("id, user_id, tier_id, tier_name, effective_from, effective_to, source, notes, created_at", { count: "exact" })
    .order("effective_from", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) historyQuery = historyQuery.gte("effective_from", from);
  if (to) historyQuery = historyQuery.lte("effective_from", to);

  const [tiersRes, activeStakingRes, historyRes] = await Promise.all([
    supabase.from("membership_tiers").select("id, name, min_tokens, color, benefits, created_at").order("min_tokens", { ascending: true }),
    supabase.from("staking_positions").select("id", { count: "exact", head: true }).eq("status", "active"),
    historyQuery,
  ]);
  if (tiersRes.error) throw tiersRes.error;
  if (historyRes.error) throw historyRes.error;
  const rows = tiersRes.data ?? [];
  const history = historyRes.data ?? [];
  const historyTotal = historyRes.count ?? history.length;
  return {
    total: rows.length,
    activeLockedPositions: activeStakingRes.count ?? 0,
    blockedNotice: "Recruitment-funded compensation and seven-level progression are disabled pending compliance approval.",
    rows,
    history,
    historyTotal,
    pagination: { page, limit, total: historyTotal, totalPages: Math.ceil(historyTotal / limit) },
  };
}

async function buildDonationsReport(from, to, page, limit) {
  const offset = (page - 1) * limit;
  let rowsQuery = supabase
    .from("donations")
    .select("id, user_id, beneficiary_name, beneficiary_address, amount, currency, usd_value, payment_status, tx_hash, receipt_number, receipt_issued_at, created_at", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (from) rowsQuery = rowsQuery.gte("created_at", from);
  if (to) rowsQuery = rowsQuery.lte("created_at", to);

  const rowsRes = await rowsQuery;
  if (rowsRes.error) throw rowsRes.error;
  const rows = rowsRes.data ?? [];
  const total = rowsRes.count ?? rows.length;
  const verifiedUsdUnits = rows
    .filter((r) => r.payment_status === "verified")
    .reduce((acc, r) => acc + units(String(r.usd_value ?? "0")), 0n);

  return {
    supported: true,
    total,
    totalUsd: decimal(verifiedUsdUnits, 2),
    byStatus: countBy(rows, "payment_status"),
    rows,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

// ─── GET /api/admin/reports ───────────────────────────────────────────────────
router.get("/", limiter, requirePermission("reports:read"), async (req, res) => {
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
    else if (type === "referrals") report = await buildReferralsReport(from, to, page, limit);
    else if (type === "withdrawals") report = await buildWithdrawalsReport(from, to, page, limit);
    else if (type === "kyc") report = await buildKycReport(from, to, page, limit);
    else if (type === "support") report = await buildSupportReport(from, to, page, limit);
    else if (type === "ledger") report = await buildLedgerReport(from, to, page, limit);
    else if (type === "membership") report = await buildMembershipReport(from, to, page, limit);
    else report = await buildDonationsReport(from, to, page, limit);

    return res.json({ ok: true, type, from: from ?? null, to: to ?? null, report });
  } catch (err) {
    console.error("Admin report error:", err);
    return res.status(500).json({ error: "Failed to generate report" });
  }
});

const reconcileSupplySchema = z.object({
  symbol: z.string().trim().min(1).max(20).default("TOKEN"),
  totalSupply: z.string().regex(/^\d{1,18}(\.\d{1,18})?$/).optional(),
  notes: z.string().trim().max(500).optional(),
});

// ─── POST /api/admin/reports/reconcile-supply ─────────────────────────────────
router.post("/reconcile-supply", limiter, requirePermission("ledger:adjust"), async (req, res) => {
  const parsed = reconcileSupplySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(parsed.error) });
  }
  try {
    const { data: snapshot, error } = await supabase.rpc("admin_reconcile_token_supply", {
      p_admin_id: req.user.id,
      p_symbol: parsed.data.symbol,
      p_total_supply: parsed.data.totalSupply ?? null,
      p_notes: parsed.data.notes ?? null,
    });
    if (error) {
      console.error("Token supply reconciliation error:", error.message);
      return res.status(500).json({ error: "Failed to reconcile token supply" });
    }
    return res.status(201).json({ ok: true, snapshot });
  } catch (err) {
    console.error("Token supply reconciliation error:", err);
    return res.status(500).json({ error: "Failed to reconcile token supply" });
  }
});

export default router;
