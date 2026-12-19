import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { SEVEN_LEVEL_PLAN, SEVEN_LEVEL_PLAN_CONSTANTS } from "../../lib/seven-level-plan.js";
import { summarizeCompensation } from "../../lib/seven-level-flags.js";
import {
  MAX_LIMIT,
  adminLimiter,
  parseFieldErrors,
  recordAdminAudit,
  requirePermission,
  validateUuidParam,
} from "./_helpers.js";

const router = Router();
router.use(adminLimiter(60));

const listQuerySchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

const reviewSchema = z
  .object({
    decision: z.enum(["approved", "rejected"]),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

router.get("/requests", requirePermission("membership:read"), async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters" });
  }
  const { status, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("membership_upgrade_requests")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("status", status);

    const { data: requests, count, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to load membership upgrade requests" });
    }
    const total = count ?? 0;
    return res.json({
      ok: true,
      requests: requests ?? [],
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Admin membership requests error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

router.patch(
  "/requests/:id/review",
  requirePermission("membership:review"),
  validateUuidParam("id"),
  async (req, res) => {
    const parsed = reviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid review payload", fields: parseFieldErrors(parsed.error) });
    }

    const { decision, notes } = parsed.data;
    try {
      const { data: updated, error } = await supabase.rpc("admin_review_membership_upgrade", {
        p_request_id: req.params.id,
        p_admin_id: req.user.id,
        p_decision: decision,
        p_notes: notes ?? null,
      });

      if (error) {
        if (error.code === "P0002") {
          return res.status(404).json({ error: "Membership upgrade request not found" });
        }
        if (error.code === "P0001" || /ALREADY_REVIEWED/i.test(error.message ?? "")) {
          return res.status(409).json({ error: "Membership upgrade request has already been reviewed" });
        }
        return res.status(500).json({ error: "Failed to review membership upgrade request" });
      }

      return res.json({ ok: true, request: updated });
    } catch (err) {
      console.error("Admin membership review error:", err);
      return res.status(500).json({ error: "Server error" });
    }
  }
);

router.get("/seven-level-rules", requirePermission("membership:read"), async (_req, res) => {
  try {
    const [
      { data: definitions, error: defErr },
      { data: reviews, error: revErr },
      { data: coinSupply },
    ] = await Promise.all([
      supabase.from("seven_level_definitions").select("*").order("level", { ascending: true }),
      supabase.from("seven_level_rule_reviews").select("*").order("created_at", { ascending: true }),
      supabase.from("seven_level_coin_supply").select("*").eq("id", 1).maybeSingle().then((r) => (r.error ? { data: null } : r)),
    ]);
    if (defErr || revErr) {
      const errMsg = defErr?.message ?? revErr?.message ?? "";
      const errCode = defErr?.code ?? revErr?.code ?? "";
      if (errCode === "42P01" || errCode === "PGRST205" || /does not exist|schema cache/i.test(errMsg)) {
        return res.json({
          ok: true,
          compensationEnabled: false,
          migrationRequired: true,
          definitions: SEVEN_LEVEL_PLAN.map((l) => ({
            level: l.level,
            name: l.name,
            max_members: l.people,
            proposed_fee_usd: l.feeEach,
            collected_usd: l.collected,
            upgrade_usd: l.upgrade,
            donation_usd: l.donation,
            income_usd: l.income,
            coin_reward: l.coin,
            coin_lock: l.coinLock,
            cash_income_usd: l.cashIncome,
            lock_percent: l.lockPercent,
            compensation_enabled: false,
            review_status: "unavailable",
          })),
          reviews: [],
          coinSupply: {
            id: 1,
            blockchain: SEVEN_LEVEL_PLAN_CONSTANTS.BLOCKCHAIN,
            total_supply: SEVEN_LEVEL_PLAN_CONSTANTS.TOTAL_COIN_SUPPLY,
            allocated_coins: 0,
            locked_coins_principal: 0,
            locked_coins_growth: 0,
            daily_growth_rate: SEVEN_LEVEL_PLAN_CONSTANTS.DAILY_GROWTH_RATE,
          },
        });
      }
      return res.status(500).json({ error: "Failed to load seven-level business rule reviews" });
    }
    return res.json({
      ok: true,
      compensationEnabled: summarizeCompensation(definitions ?? []).anyEnabled,
      definitions: definitions ?? [],
      reviews: reviews ?? [],
      coinSupply: coinSupply ?? null,
    });
  } catch (err) {
    console.error("Admin seven-level rules error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

const ruleReviewSchema = z
  .object({
    status: z.enum(["open", "under_review", "resolved", "blocked"]),
    resolution_notes: z.string().trim().max(1000).optional(),
  })
  .strict();

router.patch(
  "/seven-level-rules/:id",
  requirePermission("membership:review"),
  validateUuidParam("id"),
  async (req, res) => {
    const parsed = ruleReviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid rule review payload", fields: parseFieldErrors(parsed.error) });
    }

    try {
      const { data: updated, error } = await supabase
        .from("seven_level_rule_reviews")
        .update({
          status: parsed.data.status,
          resolution_notes: parsed.data.resolution_notes ?? null,
          reviewed_by: req.user.id,
          reviewed_at: new Date().toISOString(),
        })
        .eq("id", req.params.id)
        .select("*")
        .maybeSingle();

      if (error) {
        return res.status(500).json({ error: "Failed to update rule review" });
      }
      if (!updated) {
        return res.status(404).json({ error: "Rule review item not found" });
      }

      await recordAdminAudit(req.user.id, "seven_level_rule_review", {
        reason: parsed.data.resolution_notes ?? null,
        metadata: { rule_id: req.params.id, issue_key: updated.issue_key, status: updated.status },
      });

      return res.json({ ok: true, review: updated });
    } catch (err) {
      console.error("Admin seven-level rule update error:", err);
      return res.status(500).json({ error: "Server error" });
    }
  }
);

const levelDefUpdateSchema = z
  .object({
    proposed_fee_usd: z.coerce.number().min(0).optional(),
    collected_usd: z.coerce.number().min(0).optional(),
    upgrade_usd: z.coerce.number().min(0).optional(),
    donation_usd: z.coerce.number().min(0).optional(),
    income_usd: z.coerce.number().min(0).optional(),
    coin_reward: z.coerce.number().min(0).optional(),
    coin_lock: z.coerce.number().min(0).optional(),
    cash_income_usd: z.coerce.number().min(0).optional(),
    lock_percent: z.coerce.number().min(0).max(100).optional(),
    compensation_enabled: z.boolean().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

router.patch(
  "/seven-level-definitions/:level",
  requirePermission("membership:review"),
  async (req, res) => {
    const level = Number(req.params.level);
    if (!Number.isInteger(level) || level < 1 || level > 7) {
      return res.status(400).json({ error: "Level must be an integer between 1 and 7" });
    }
    const parsed = levelDefUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid level definition payload", fields: parseFieldErrors(parsed.error) });
    }

    try {
      const { data: updated, error } = await supabase
        .from("seven_level_definitions")
        .update(parsed.data)
        .eq("level", level)
        .select("*")
        .maybeSingle();

      if (error) return res.status(500).json({ error: "Failed to update level definition" });
      if (!updated) return res.status(404).json({ error: "Level definition not found" });

      await recordAdminAudit(req.user.id, "seven_level_definition_update", {
        metadata: { level, ...parsed.data },
      });

      return res.json({ ok: true, definition: updated });
    } catch (err) {
      console.error("Admin seven-level definition update error:", err);
      return res.status(500).json({ error: "Server error" });
    }
  }
);

const supplyUpdateSchema = z
  .object({
    total_supply: z.coerce.number().positive().optional(),
    daily_growth_rate: z.coerce.number().min(0).max(0.5).optional(),
    blockchain: z.string().trim().min(2).max(64).optional(),
  })
  .strict();

router.patch(
  "/seven-level-supply",
  requirePermission("membership:review"),
  async (req, res) => {
    const parsed = supplyUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid coin supply payload", fields: parseFieldErrors(parsed.error) });
    }

    try {
      const { data: updated, error } = await supabase
        .from("seven_level_coin_supply")
        .update({ ...parsed.data, updated_at: new Date().toISOString() })
        .eq("id", 1)
        .select("*")
        .maybeSingle();

      if (error) return res.status(500).json({ error: "Failed to update coin supply config" });

      await recordAdminAudit(req.user.id, "seven_level_supply_update", {
        metadata: parsed.data,
      });

      return res.json({ ok: true, coinSupply: updated });
    } catch (err) {
      console.error("Admin seven-level supply update error:", err);
      return res.status(500).json({ error: "Server error" });
    }
  }
);

export default router;
