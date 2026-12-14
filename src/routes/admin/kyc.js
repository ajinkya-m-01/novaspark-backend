import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import {
  adminLimiter,
  MAX_LIMIT,
  parseFieldErrors,
  recordAdminAudit,
  requirePermission,
  sanitizeSearch,
  validateUuidParam,
} from "./_helpers.js";
import { kycBucket } from "../../lib/storage.js";
import { checked } from "../../lib/user-panel.js";

const router = Router();
const limiter = adminLimiter(60);

const listQuerySchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "resubmit"]).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

const reviewSchema = z
  .object({
    status: z.enum(["approved", "rejected", "resubmit"]),
    reason: z.string().trim().min(10).optional(),
  })
  .refine((v) => v.status === "approved" || Boolean(v.reason), {
    message: "A reason is required when rejecting or requesting resubmission",
    path: ["reason"],
  });

// ─── GET /api/admin/kyc ──────────────────────────────────────────────────────
router.get("/", limiter, requirePermission("kyc:read"), async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters", fields: parseFieldErrors(parsed.error) });
  }
  const { status, search, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("kyc_submissions")
      .select("*, profiles!kyc_submissions_user_id_fkey(display_name, email, country)", { count: "exact" })
      .order("submitted_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("status", status);
    const cleanSearch = sanitizeSearch(search);
    if (cleanSearch) query = query.ilike("full_name", `%${cleanSearch}%`);

    const { data: submissions, count, error } = await query;
    if (error) {
      console.error("Admin KYC query error:", error.message);
      return res.status(500).json({ error: "Failed to fetch KYC queue" });
    }

    const total = count ?? 0;
    return res.json({
      ok: true,
      submissions: submissions ?? [],
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    console.error("Admin KYC error:", err);
    return res.status(500).json({ error: "Failed to fetch KYC queue" });
  }
});

// ─── GET /api/admin/kyc/:id ──────────────────────────────────────────────────
router.get("/:id", limiter, requirePermission("kyc:read"), validateUuidParam("id"), async (req, res) => {
  try {
    const { data: submission, error } = await supabase
      .from("kyc_submissions")
      .select("*, profiles!kyc_submissions_user_id_fkey(display_name, email, country, country_iso2, unique_user_id)")
      .eq("id", req.params.id)
      .maybeSingle();

    if (error || !submission) {
      return res.status(404).json({ error: "KYC submission not found" });
    }

    for (const key of ["front_url", "back_url", "selfie_url"]) {
      if (submission[key] && !submission[key].startsWith("https://")) {
        const { data } = checked(await supabase.storage.from(kycBucket).createSignedUrl(submission[key], 300));
        submission[key] = data.signedUrl;
      }
    }
    return res.json({ ok: true, submission });
  } catch (err) {
    console.error("Admin KYC detail error:", err);
    return res.status(500).json({ error: "Failed to fetch KYC submission" });
  }
});

// ─── PATCH /api/admin/kyc/:id/review ─────────────────────────────────────────
router.patch("/:id/review", limiter, requirePermission("kyc:review"), validateUuidParam("id"), async (req, res) => {
  const result = reviewSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const { status, reason } = result.data;
  const submissionId = req.params.id;

  try {
    const { data: updated, error: rpcError } = await supabase.rpc("admin_kyc_review", {
      p_admin_id: req.user.id,
      p_submission_id: submissionId,
      p_status: status,
      p_reason: reason ?? null,
    });

    if (rpcError) {
      const msg = rpcError.message || "";
      if (msg.includes("NOT_FOUND")) {
        return res.status(404).json({ error: "KYC submission not found" });
      }
      if (msg.includes("INVALID_STATUS_TRANSITION")) {
        return res.status(409).json({ error: "KYC submission has already been reviewed" });
      }
      if (msg.includes("INVALID_KYC_STATUS")) {
        return res.status(400).json({ error: "Invalid KYC status" });
      }
      console.error("Admin KYC review RPC error:", msg);
      return res.status(500).json({ error: "Failed to review KYC submission" });
    }

    return res.json({ ok: true, submission: updated });
  } catch (err) {
    console.error("Error in PATCH /admin/kyc/:id/review:", err);
    return res.status(500).json({ error: "Failed to review KYC submission" });
  }
});

export default router;
