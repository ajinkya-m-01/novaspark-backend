import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { checked, getUserBalance } from "../../lib/user-panel.js";
import { config } from "../../config.js";
import { units } from "../../lib/amounts.js";
import { isTokenConfigured, isTxHashAlreadyUsed, verifyTokenTransfer } from "../../lib/blockchain.js";
import {
  adminLimiter,
  MAX_LIMIT,
  parseFieldErrors,
  recordAdminAudit,
  requirePermission,
  sanitizeSearch,
  validateUuidParam,
} from "./_helpers.js";

const router = Router();
const limiter = adminLimiter(60);
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const listQuerySchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "processed", "cancelled"]).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

const reviewSchema = z
  .object({
    status: z.enum(["approved", "rejected"]),
    reason: z.string().trim().min(10).optional(),
  })
  .refine((v) => v.status !== "rejected" || Boolean(v.reason), {
    message: "A reason is required when rejecting",
    path: ["reason"],
  });

const markPaidSchema = z.object({
  tx_hash: z.string().trim().regex(TX_HASH_RE, "Invalid transaction hash (0x + 64 hex chars)"),
});

// ─── GET /api/admin/withdrawals ──────────────────────────────────────────────
router.get("/", limiter, requirePermission("withdrawals:read"), async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters", fields: parseFieldErrors(parsed.error) });
  }
  const { status, search, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("withdrawal_requests")
      .select("*, profiles!withdrawal_requests_user_id_fkey(display_name, email, kyc_status, status)", {
        count: "exact",
      })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("status", status);
    const cleanSearch = sanitizeSearch(search);
    if (cleanSearch) {
      query = query.or(`wallet_address.ilike.%${cleanSearch}%,tx_hash.ilike.%${cleanSearch}%`);
    }

    const { data: withdrawals, count, error } = await query;
    if (error) {
      console.error("Admin withdrawals query error:", error.message);
      return res.status(500).json({ error: "Failed to fetch withdrawals" });
    }

    const total = count ?? 0;
    return res.json({
      ok: true,
      withdrawals: withdrawals ?? [],
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    console.error("Admin withdrawals error:", err);
    return res.status(500).json({ error: "Failed to fetch withdrawals" });
  }
});

// ─── GET /api/admin/withdrawals/:id ──────────────────────────────────────────
router.get("/:id", limiter, requirePermission("withdrawals:read"), validateUuidParam("id"), async (req, res) => {
  try {
    const { data: withdrawal, error } = await supabase
      .from("withdrawal_requests")
      .select("*, profiles!withdrawal_requests_user_id_fkey(id, display_name, email, kyc_status, status, unique_user_id)")
      .eq("id", req.params.id)
      .maybeSingle();

    if (error || !withdrawal) {
      return res.status(404).json({ error: "Withdrawal request not found" });
    }

    const balance = await getUserBalance(supabase, withdrawal.user_id);
    const eligibility = {
      kycApproved: withdrawal.profiles?.kyc_status === "approved",
      accountActive: withdrawal.profiles?.status === "active",
      settled: withdrawal.status === "processed" && Boolean(withdrawal.tx_hash),
    };

    return res.json({ ok: true, withdrawal, balance, eligibility });
  } catch (err) {
    console.error("Admin withdrawal detail error:", err);
    return res.status(500).json({ error: "Failed to fetch withdrawal detail" });
  }
});

// ─── PATCH /api/admin/withdrawals/:id/review ─────────────────────────────────
router.patch("/:id/review", limiter, requirePermission("withdrawals:review"), validateUuidParam("id"), async (req, res, next) => {
  const result = reviewSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const { status, reason } = result.data;
  const requestId = req.params.id;

  try {
    const { data: updated } = checked(
      await supabase.rpc("admin_withdrawal_review", {
        admin_id: req.user.id,
        wid: requestId,
        new_status: status,
        p_reason: reason ?? null,
      }),
    );

    await recordAdminAudit(req.user.id, "withdrawal_review", {
      targetUserId: updated?.user_id ?? null,
      reason: reason ?? null,
      metadata: { request_id: requestId, status },
    });

    return res.json({ ok: true, withdrawal: updated });
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    console.error("Error in PATCH /admin/withdrawals/:id/review:", err);
    return next(err);
  }
});

// ─── POST /api/admin/withdrawals/:id/mark-paid ───────────────────────────────
router.post("/:id/mark-paid", limiter, requirePermission("withdrawals:settle"), validateUuidParam("id"), async (req, res, next) => {
  const result = markPaidSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const { tx_hash } = result.data;
  const requestId = req.params.id;

  try {
    const { data: withdrawal, error: fetchErr } = await supabase
      .from("withdrawal_requests")
      .select("id, user_id, amount, wallet_address, status")
      .eq("id", requestId)
      .maybeSingle();

    if (fetchErr) {
      return res.status(500).json({ error: "Failed to load withdrawal request" });
    }
    if (!withdrawal) {
      return res.status(404).json({ error: "Withdrawal request not found" });
    }
    if (withdrawal.status !== "approved") {
      return res.status(409).json({ error: `Cannot mark ${withdrawal.status} withdrawal as paid` });
    }

    if (await isTxHashAlreadyUsed(supabase, tx_hash)) {
      return res.status(409).json({ error: "Settlement transaction hash has already been used" });
    }

    if (isTokenConfigured()) {
      const { amountFormatted } = await verifyTokenTransfer({
        txHash: tx_hash,
        expectedRecipient: withdrawal.wallet_address,
      });
      if (units(amountFormatted) !== units(withdrawal.amount)) {
        return res.status(400).json({
          error: `Settlement amount mismatch: expected ${withdrawal.amount}, verified ${amountFormatted}`,
        });
      }
    } else if (config.NODE_ENV === "production") {
      return res.status(503).json({
        error: "On-chain token verification must be configured before marking withdrawals paid in production",
      });
    }

    const { data: updated } = checked(
      await supabase.rpc("admin_withdrawal_mark_paid", {
        admin_id: req.user.id,
        wid: requestId,
        p_tx_hash: tx_hash,
      }),
    );

    await recordAdminAudit(req.user.id, "withdrawal_mark_paid", {
      targetUserId: updated?.user_id ?? null,
      metadata: { request_id: requestId, tx_hash },
    });

    return res.json({ ok: true, withdrawal: updated });
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    console.error("Error in POST /admin/withdrawals/:id/mark-paid:", err);
    return next(err);
  }
});

export default router;
