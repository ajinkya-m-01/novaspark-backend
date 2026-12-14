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
  status: z.enum(["pending", "verified", "failed", "refunded"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

const reviewSchema = z
  .object({
    status: z.enum(["verified", "failed", "refunded"]),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

const beneficiarySchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    description: z.string().trim().max(500).optional(),
    walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address").optional(),
    isActive: z.boolean().default(true),
  })
  .strict();

router.get("/", requirePermission("donations:read"), async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters" });
  }
  const { status, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("donations")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("payment_status", status);

    const { data: donations, count, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to load donations" });
    }
    const total = count ?? 0;
    return res.json({
      ok: true,
      donations: donations ?? [],
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Admin donations error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

router.patch(
  "/:id/review",
  requirePermission("donations:review"),
  validateUuidParam("id"),
  async (req, res) => {
    const parsed = reviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid review payload", fields: parseFieldErrors(parsed.error) });
    }

    const { status, notes } = parsed.data;
    try {
      const { data: donation, error } = await supabase.rpc("admin_review_donation", {
        p_donation_id: req.params.id,
        p_admin_id: req.user.id,
        p_status: status,
        p_notes: notes ?? null,
      });

      if (error) {
        if (error.code === "P0002") {
          return res.status(404).json({ error: "Donation record not found" });
        }
        return res.status(500).json({ error: "Failed to review donation" });
      }

      return res.json({ ok: true, donation });
    } catch (err) {
      console.error("Admin donation review error:", err);
      return res.status(500).json({ error: "Server error" });
    }
  }
);

router.get("/beneficiaries", requirePermission("donations:read"), async (_req, res) => {
  try {
    const { data, error } = await supabase
      .from("donation_beneficiaries")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) {
      return res.status(500).json({ error: "Failed to load beneficiaries" });
    }
    return res.json({ ok: true, beneficiaries: data ?? [] });
  } catch (err) {
    console.error("Admin beneficiaries error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

router.post("/beneficiaries", requirePermission("donations:review"), async (req, res) => {
  const parsed = beneficiarySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid beneficiary data", fields: parseFieldErrors(parsed.error) });
  }
  const { name, description, walletAddress, isActive } = parsed.data;
  try {
    const { data: beneficiary, error } = await supabase
      .from("donation_beneficiaries")
      .insert({
        name,
        description: description ?? null,
        wallet_address: walletAddress ? walletAddress.toLowerCase() : null,
        is_active: isActive,
      })
      .select("*")
      .single();

    if (error) {
      return res.status(500).json({ error: "Failed to create beneficiary" });
    }

    await recordAdminAudit(req.user.id, "donation_beneficiary_created", {
      metadata: { beneficiary_id: beneficiary.id, name },
    });

    return res.status(201).json({ ok: true, beneficiary });
  } catch (err) {
    console.error("Admin beneficiary create error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

export default router;
