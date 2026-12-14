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
    const [{ data: definitions, error: defErr }, { data: reviews, error: revErr }] = await Promise.all([
      supabase.from("seven_level_definitions").select("*").order("level", { ascending: true }),
      supabase.from("seven_level_rule_reviews").select("*").order("created_at", { ascending: true }),
    ]);
    if (defErr || revErr) {
      return res.status(500).json({ error: "Failed to load seven-level business rule reviews" });
    }
    return res.json({
      ok: true,
      compensationEnabled: false,
      definitions: definitions ?? [],
      reviews: reviews ?? [],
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

export default router;
