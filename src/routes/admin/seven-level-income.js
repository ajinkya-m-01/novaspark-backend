import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import {
  MAX_LIMIT,
  adminLimiter,
  parseFieldErrors,
  recordAdminAudit,
  requirePermission,
  validateUuidParam,
} from "./_helpers.js";

/**
 * 7-level income LEDGER admin API. Record-and-review only: nothing here credits a wallet or
 * releases funds, and approval is locked off in the database until legal approval exists.
 */
const router = Router();
router.use(adminLimiter(60));

const STATUSES = ["pending", "approved", "rejected", "blocked"];
const SORTABLE = ["created_at", "amount_usd", "level", "status"];

const listSchema = z
  .object({
    status: z.enum(STATUSES).optional(),
    level: z.coerce.number().int().min(1).max(7).optional(),
    member: z.string().uuid().optional(),
    payer: z.string().uuid().optional(),
    uid: z.string().trim().regex(/^UID[0-9]{6}$/i, "Use a UID like UID100001").optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
    sort_by: z.enum(SORTABLE).default("created_at"),
    sort_order: z.enum(["asc", "desc"]).default("desc"),
  })
  .strict();

const reviewSchema = z
  .object({
    action: z.enum(["approve", "reject", "block", "unblock"]),
    reason: z.string().trim().min(10, "Reason must be at least 10 characters").max(500),
  })
  .strict();

const REVIEW_ERRORS = {
  APPROVAL_DISABLED: [403, "Income approval is disabled until the business model has legal approval"],
  INVALID_TRANSITION: [409, "This status change is not allowed from the current status"],
  ENTRY_NOT_FOUND: [404, "Income ledger entry not found"],
  REASON_REQUIRED: [400, "A reason of at least 10 characters is required"],
  INVALID_ACTION: [400, "Invalid review action"],
};

async function approvalEnabled() {
  const { data } = await supabase
    .from("financial_controls")
    .select("seven_level_income_approval_enabled")
    .eq("id", 1)
    .maybeSingle();
  return data?.seven_level_income_approval_enabled === true;
}

async function attachNames(rows) {
  const ids = [...new Set(rows.flatMap((r) => [r.member_user_id, r.payer_user_id]))];
  if (ids.length === 0) return rows;
  const { data } = await supabase.from("profiles").select("id, display_name, unique_user_id").in("id", ids);
  const byId = new Map((data ?? []).map((p) => [p.id, p]));
  return rows.map((r) => ({
    ...r,
    member: byId.get(r.member_user_id) ?? null,
    payer: byId.get(r.payer_user_id) ?? null,
  }));
}

// GET /api/admin/seven-level-income  (list + filters)
router.get("/", requirePermission("income:read"), async (req, res) => {
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters", fields: parseFieldErrors(parsed.error) });
  }
  const { status, level, member, payer, uid, from, to, page, limit, sort_by, sort_order } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let memberId = member;
    if (uid) {
      const { data: prof } = await supabase
        .from("profiles")
        .select("id")
        .eq("unique_user_id", uid.toUpperCase())
        .maybeSingle();
      if (!prof) {
        return res.json({ ok: true, entries: [], total: 0, page, totalPages: 0 });
      }
      memberId = prof.id;
    }

    let query = supabase
      .from("seven_level_income_ledger")
      .select("*", { count: "exact" })
      .order(sort_by, { ascending: sort_order === "asc" })
      .range(offset, offset + limit - 1);
    if (status) query = query.eq("status", status);
    if (level) query = query.eq("level", level);
    if (memberId) query = query.eq("member_user_id", memberId);
    if (payer) query = query.eq("payer_user_id", payer);
    if (from) query = query.gte("created_at", from);
    if (to) query = query.lte("created_at", to);

    const { data, count, error } = await query;
    if (error) {
      console.error("Admin income ledger list error:", error.message);
      return res.status(500).json({ error: "Failed to load income ledger" });
    }
    const total = count ?? 0;
    return res.json({
      ok: true,
      entries: await attachNames(data ?? []),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    console.error("Admin income ledger list error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/seven-level-income/summary
router.get("/summary", requirePermission("income:read"), async (_req, res) => {
  try {
    const { data, error } = await supabase.rpc("seven_level_income_summary", { p_member: null });
    if (error) {
      return res.status(500).json({ error: "Failed to load income summary" });
    }
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, { count: 0, totalUsd: "0" }]));
    for (const row of data ?? []) {
      byStatus[row.status] = { count: Number(row.entry_count), totalUsd: String(row.total_usd) };
    }
    return res.json({
      ok: true,
      byStatus,
      approvalEnabled: await approvalEnabled(),
      payoutReleaseEnabled: false,
    });
  } catch (err) {
    console.error("Admin income summary error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/seven-level-income/reconciliation
// Compares the income ledger, the distribution records and the members' calculated totals. Read-only.
router.get("/reconciliation", requirePermission("income:read"), async (_req, res) => {
  try {
    const { data, error } = await supabase.rpc("seven_level_income_reconciliation", { p_limit: 200 });
    if (error) {
      console.error("Admin income reconciliation error:", error.message);
      return res.status(500).json({ error: "Failed to run reconciliation" });
    }
    return res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Admin income reconciliation error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// POST /api/admin/seven-level-income/backfill  (record missing ledger rows; idempotent)
router.post("/backfill", requirePermission("income:review"), async (req, res) => {
  try {
    const { data, error } = await supabase.rpc("backfill_seven_level_income_ledger");
    if (error) {
      return res.status(500).json({ error: "Failed to backfill income ledger" });
    }
    const recorded = Number(data ?? 0);
    await recordAdminAudit(req.user.id, "seven_level_income_backfill", { metadata: { recorded } });
    return res.json({ ok: true, recorded });
  } catch (err) {
    console.error("Admin income backfill error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/seven-level-income/:id  (entry + full event trail)
router.get("/:id", requirePermission("income:read"), validateUuidParam("id"), async (req, res) => {
  try {
    const { data: entry, error } = await supabase
      .from("seven_level_income_ledger")
      .select("*")
      .eq("id", req.params.id)
      .maybeSingle();
    if (error) return res.status(500).json({ error: "Failed to load income entry" });
    if (!entry) return res.status(404).json({ error: "Income ledger entry not found" });

    const { data: events } = await supabase
      .from("seven_level_income_events")
      .select("id, actor_id, action, from_status, to_status, reason, created_at")
      .eq("ledger_id", entry.id)
      .order("created_at", { ascending: true });

    const actorIds = [...new Set((events ?? []).map((e) => e.actor_id).filter(Boolean))];
    const actors = new Map();
    if (actorIds.length > 0) {
      const { data: profs } = await supabase.from("profiles").select("id, display_name").in("id", actorIds);
      for (const p of profs ?? []) actors.set(p.id, p.display_name);
    }
    const [withNames] = await attachNames([entry]);
    return res.json({
      ok: true,
      entry: withNames,
      events: (events ?? []).map((e) => ({ ...e, actor_name: e.actor_id ? (actors.get(e.actor_id) ?? null) : null })),
    });
  } catch (err) {
    console.error("Admin income detail error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/admin/seven-level-income/:id/review
router.patch("/:id/review", requirePermission("income:review"), validateUuidParam("id"), async (req, res) => {
  const parsed = reviewSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid review payload", fields: parseFieldErrors(parsed.error) });
  }
  try {
    const { data, error } = await supabase.rpc("review_seven_level_income", {
      p_entry_id: req.params.id,
      p_admin_id: req.user.id,
      p_action: parsed.data.action,
      p_reason: parsed.data.reason,
    });
    if (error) {
      const key = Object.keys(REVIEW_ERRORS).find((k) => (error.message ?? "").includes(k));
      if (key) {
        const [status, message] = REVIEW_ERRORS[key];
        return res.status(status).json({ error: message, code: key });
      }
      console.error("Admin income review error:", error.message);
      return res.status(500).json({ error: "Failed to review income entry" });
    }
    return res.json({ ok: true, entry: data });
  } catch (err) {
    console.error("Admin income review error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

export default router;
