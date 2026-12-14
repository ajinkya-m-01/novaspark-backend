import { Router } from "express";
import { randomUUID } from "crypto";
import { Resend } from "resend";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { config } from "../../config.js";
import { getUserBalance } from "../../lib/user-panel.js";
import { decimal, units } from "../../lib/amounts.js";
import {
  adminLimiter,
  escapeHtml,
  MAX_LIMIT,
  parseFieldErrors,
  recordAdminAudit,
  requirePermission,
  sanitizeSearch,
  validateUuidParam,
} from "./_helpers.js";

const router = Router();
const limiter = adminLimiter(60);
const resend = new Resend(config.RESEND_API_KEY);

const SORTABLE = ["created_at", "display_name", "email", "status", "kyc_status"];

const listQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  status: z.enum(["active", "suspended", "frozen", "blocked"]).optional(),
  role: z.enum(["user", "admin", "moderator"]).optional(),
  kyc_status: z.enum(["not_started", "pending", "approved", "rejected", "resubmit"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
  sort_by: z.enum(SORTABLE).default("created_at"),
  sort_order: z.enum(["asc", "desc"]).default("desc"),
});

const updateRoleSchema = z.object({
  role: z.enum(["user", "admin", "moderator"]),
  reason: z.string().trim().min(10, "Reason must be at least 10 characters"),
});

const updateStatusSchema = z.object({
  status: z.enum(["active", "suspended", "frozen", "blocked"]),
  reason: z.string().trim().min(10, "Reason must be at least 10 characters"),
});

const notifySchema = z.object({
  title: z.string().trim().min(1).max(150),
  message: z.string().trim().min(1).max(2000),
  type: z.enum(["info", "success", "warning", "error"]).default("info"),
});

const noteSchema = z.object({
  note: z.string().trim().min(3, "Note must be at least 3 characters").max(1000),
});

const ledgerAdjustSchema = z.object({
  amount: z
    .string()
    .trim()
    .regex(/^-?\d{1,18}(\.\d{1,18})?$/, "Invalid decimal amount")
    .refine((v) => {
      try {
        const neg = v.startsWith("-");
        const mag = units(neg ? v.slice(1) : v);
        return mag > 0n;
      } catch {
        return false;
      }
    }, "Amount must be non-zero"),
  symbol: z.string().trim().min(1).max(20).default("TOKEN"),
  type: z.enum(["adjustment", "deposit"]).default("adjustment"),
  note: z.string().trim().min(3, "Note is required (min 3 characters)").max(500),
  refId: z.string().trim().min(1).max(100).optional(),
});

// ─── GET /api/admin/users ────────────────────────────────────────────────────
router.get("/", limiter, requirePermission("users:read"), async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters", fields: parseFieldErrors(parsed.error) });
  }
  const { search, status, role, kyc_status, page, limit, sort_by, sort_order } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("profiles")
      .select(
        "id, email, display_name, unique_user_id, country, country_iso2, status, kyc_status, role, created_at, sponsor_id",
        { count: "exact" },
      )
      .order(sort_by, { ascending: sort_order === "asc" })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("status", status);
    if (role) query = query.eq("role", role);
    if (kyc_status) query = query.eq("kyc_status", kyc_status);
    const cleanSearch = sanitizeSearch(search);
    if (cleanSearch) {
      query = query.or(
        `display_name.ilike.%${cleanSearch}%,email.ilike.%${cleanSearch}%,unique_user_id.ilike.%${cleanSearch}%`,
      );
    }

    const { data: users, count, error } = await query;
    if (error) {
      console.error("Admin users query error:", error.message);
      return res.status(500).json({ error: "Failed to fetch users" });
    }

    const rows = users ?? [];
    const ids = rows.map((u) => u.id);
    const referralCounts = {};
    if (ids.length > 0) {
      const { data: referrals } = await supabase
        .from("profiles")
        .select("sponsor_id")
        .in("sponsor_id", ids);
      for (const r of referrals ?? []) {
        referralCounts[r.sponsor_id] = (referralCounts[r.sponsor_id] ?? 0) + 1;
      }
    }

    const total = count ?? 0;
    return res.json({
      ok: true,
      users: rows.map((u) => ({ ...u, referral_count: referralCounts[u.id] ?? 0 })),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    console.error("Admin users error:", err);
    return res.status(500).json({ error: "Failed to fetch users" });
  }
});

// ─── GET /api/admin/users/:id ────────────────────────────────────────────────
router.get("/:id", limiter, requirePermission("users:read"), validateUuidParam("id"), async (req, res) => {
  const userId = req.params.id;
  try {
    const { data: profile, error } = await supabase
      .from("profiles")
      .select(
        "id, email, display_name, referral_code, referred_by, status, country_iso2, country, timezone, unique_user_id, sponsor_id, is_restricted_country, is_admin, role, kyc_status, two_factor_enabled, email_verified, created_at, updated_at",
      )
      .eq("id", userId)
      .maybeSingle();

    if (error || !profile) {
      return res.status(404).json({ error: "User not found" });
    }

    const [
      walletsResult,
      kycResult,
      txResult,
      stakingResult,
      referralsResult,
      ticketsResult,
      sponsorResult,
      balance,
      ledgerResult,
      withdrawalsResult,
      notesResult,
      tiersResult,
      reconcileResult,
      membershipHistoryResult,
    ] = await Promise.all([
      supabase.from("wallets").select("id, address, chain_id, is_primary, verified_at, created_at").eq("user_id", userId),
      supabase
        .from("kyc_submissions")
        .select("id, user_id, document_type, country_iso2, status, reason, submitted_at, reviewed_at")
        .eq("user_id", userId)
        .order("submitted_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabase
        .from("transactions")
        .select("id, type, amount, symbol, usd_value, status, tx_hash, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(20),
      supabase
        .from("staking_positions")
        .select("id, amount, lock_days, reward_rate_bps, earned, status, started_at, unlocks_at, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false }),
      supabase
        .from("profiles")
        .select("id, display_name, email, status, kyc_status, created_at")
        .eq("sponsor_id", userId)
        .order("created_at", { ascending: false }),
      supabase
        .from("support_tickets")
        .select("id, subject, status, priority, created_at, updated_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false }),
      profile.sponsor_id
        ? supabase
            .from("profiles")
            .select("id, display_name, email, unique_user_id, referral_code")
            .eq("id", profile.sponsor_id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      getUserBalance(supabase, userId),
      supabase
        .from("ledger_entries")
        .select("id, type, amount, symbol, ref_type, ref_id, note, created_by, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(20),
      supabase
        .from("withdrawal_requests")
        .select("id, amount, symbol, wallet_address, status, tx_hash, reason, created_at, reviewed_at, processed_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(10),
      supabase
        .from("admin_audit_log")
        .select("id, admin_id, action, reason, metadata, created_at, admin:profiles!admin_audit_log_admin_id_fkey(display_name, email)")
        .eq("target_user_id", userId)
        .order("created_at", { ascending: false })
        .limit(15),
      supabase.from("membership_tiers").select("id, name, min_tokens, color").order("min_tokens", { ascending: true }),
      supabase.rpc("ledger_reconcile_user", { p_user_id: userId }),
      supabase
        .from("membership_history")
        .select("id, tier_id, tier_name, effective_from, effective_to, source, notes, created_at")
        .eq("user_id", userId)
        .order("effective_from", { ascending: false })
        .limit(20),
    ]);

    const stakingRows = Array.isArray(stakingResult.data) ? stakingResult.data : [];
    const activeStakedUnits = stakingRows
      .filter((s) => s.status === "active")
      .reduce((acc, s) => acc + units(String(s.amount ?? "0")), 0n);

    const tiers = Array.isArray(tiersResult.data) ? tiersResult.data : [];
    let currentTier = null;
    for (const tier of tiers) {
      if (activeStakedUnits >= units(String(tier.min_tokens ?? "0"))) {
        currentTier = { id: tier.id, name: tier.name, min_tokens: String(tier.min_tokens), color: tier.color };
      }
    }

    return res.json({
      ok: true,
      profile,
      sponsor: sponsorResult.data ?? null,
      balance,
      membership: {
        currentTier,
        activeStaked: decimal(activeStakedUnits, 4),
      },
      wallets: walletsResult.data ?? [],
      kyc: kycResult.data ?? null,
      transactions: txResult.data ?? [],
      staking: stakingRows,
      referrals: referralsResult.data ?? [],
      tickets: ticketsResult.data ?? [],
      ledger: ledgerResult.data ?? [],
      reconciliation: reconcileResult.data ?? null,
      membershipHistory: membershipHistoryResult.data ?? [],
      withdrawals: withdrawalsResult.data ?? [],
      adminNotes: (notesResult.data ?? []).map((n) => ({
        ...n,
        admin_name: n.admin?.display_name ?? n.admin?.email ?? null,
      })),
    });
  } catch (err) {
    console.error("Admin user detail error:", err);
    return res.status(500).json({ error: "Failed to fetch user detail" });
  }
});

// ─── PATCH /api/admin/users/:id/status ───────────────────────────────────────
router.patch("/:id/status", limiter, requirePermission("users:write"), validateUuidParam("id"), async (req, res) => {
  const result = updateStatusSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const { status, reason } = result.data;
  const targetId = req.params.id;

  if (targetId === req.user.id && status !== "active") {
    return res.status(400).json({ error: "You cannot suspend, freeze, or block your own admin account" });
  }

  try {
    const { data: current } = await supabase
      .from("profiles")
      .select("status, role, is_admin, email, display_name")
      .eq("id", targetId)
      .maybeSingle();

    if (!current) {
      return res.status(404).json({ error: "User not found" });
    }

    if ((current.role === "admin" || current.is_admin) && status !== "active" && current.status === "active") {
      const { count } = await supabase
        .from("profiles")
        .select("id", { count: "exact", head: true })
        .eq("role", "admin")
        .eq("status", "active");
      if ((count ?? 0) <= 1) {
        return res.status(409).json({ error: "Cannot deactivate the last active administrator" });
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from("profiles")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", targetId)
      .select()
      .single();

    if (updateError) {
      console.error("Error updating status:", updateError);
      return res.status(500).json({ error: "Failed to update status" });
    }

    await recordAdminAudit(req.user.id, "update_status", {
      targetUserId: targetId,
      reason,
      metadata: { old_status: current.status, new_status: status },
    });

    try {
      let subject = "";
      let body = "";
      const safeName = escapeHtml(current.display_name || "there");
      const safeStatus = escapeHtml(status);

      if (status === "active") {
        subject = "Your account has been reactivated";
        body = `
          <p>Hello ${safeName},</p>
          <p>Your account has been reactivated and you can now sign in again.</p>
          <p>If you have any questions, please contact us at <a href="mailto:${escapeHtml(config.EMAIL_FROM)}">${escapeHtml(config.EMAIL_FROM)}</a>.</p>
        `;
      } else if (status === "suspended" || status === "frozen" || status === "blocked") {
        subject = "Your account status has changed";
        body = `
          <p>Hello ${safeName},</p>
          <p>Your account status has been changed to <strong>${safeStatus}</strong>.</p>
          <p>Please contact our support team for assistance: <a href="mailto:${escapeHtml(config.EMAIL_FROM)}">${escapeHtml(config.EMAIL_FROM)}</a>.</p>
        `;
      }

      if (subject && current.email) {
        await resend.emails.send({
          from: config.EMAIL_FROM,
          to: current.email,
          subject,
          html: `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:32px;color:#374151;">${body}</body></html>`,
        });
      }
    } catch (emailErr) {
      console.warn("Could not send status change email:", emailErr?.message);
    }

    return res.json({ ok: true, profile: updated });
  } catch (err) {
    console.error("Error in PATCH /admin/users/:id/status:", err);
    return res.status(500).json({ error: "Failed to update user status" });
  }
});

// ─── PATCH /api/admin/users/:id/role ─────────────────────────────────────────
router.patch("/:id/role", limiter, requirePermission("users:role"), validateUuidParam("id"), async (req, res) => {
  const result = updateRoleSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const { role, reason } = result.data;
  const targetId = req.params.id;

  if (targetId === req.user.id && role !== "admin") {
    return res.status(400).json({ error: "You cannot demote your own admin role" });
  }

  try {
    const { data: current } = await supabase
      .from("profiles")
      .select("role, is_admin, status")
      .eq("id", targetId)
      .maybeSingle();

    if (!current) {
      return res.status(404).json({ error: "User not found" });
    }

    if ((current.role === "admin" || current.is_admin) && role !== "admin") {
      const { count } = await supabase
        .from("profiles")
        .select("id", { count: "exact", head: true })
        .eq("role", "admin")
        .eq("status", "active");
      if ((count ?? 0) <= 1) {
        return res.status(409).json({ error: "Cannot remove the last active administrator" });
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from("profiles")
      .update({ role, is_admin: role === "admin", updated_at: new Date().toISOString() })
      .eq("id", targetId)
      .select()
      .single();

    if (updateError) {
      return res.status(500).json({ error: "Failed to update role" });
    }

    await recordAdminAudit(req.user.id, "update_role", {
      targetUserId: targetId,
      reason,
      metadata: { old_role: current.role, new_role: role },
    });

    return res.json({ ok: true, profile: updated });
  } catch (err) {
    console.error("Error in PATCH /admin/users/:id/role:", err);
    return res.status(500).json({ error: "Failed to update user role" });
  }
});

// ─── POST /api/admin/users/:id/notify ────────────────────────────────────────
router.post("/:id/notify", limiter, requirePermission("users:write"), validateUuidParam("id"), async (req, res) => {
  const result = notifySchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const { title, message, type } = result.data;
  const targetId = req.params.id;

  try {
    const { data: target } = await supabase.from("profiles").select("id").eq("id", targetId).maybeSingle();
    if (!target) {
      return res.status(404).json({ error: "User not found" });
    }

    const { error: insertError } = await supabase.from("notifications").insert({
      user_id: targetId,
      title,
      message,
      type,
    });

    if (insertError) {
      return res.status(500).json({ error: "Failed to send notification" });
    }

    await recordAdminAudit(req.user.id, "notify_user", {
      targetUserId: targetId,
      metadata: { title, type },
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error("Error in POST /admin/users/:id/notify:", err);
    return res.status(500).json({ error: "Failed to send notification" });
  }
});

// ─── POST /api/admin/users/:id/notes ─────────────────────────────────────────
router.post("/:id/notes", limiter, requirePermission("users:write"), validateUuidParam("id"), async (req, res) => {
  const result = noteSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const targetId = req.params.id;
  const { note } = result.data;

  try {
    const { data: target } = await supabase.from("profiles").select("id").eq("id", targetId).maybeSingle();
    if (!target) {
      return res.status(404).json({ error: "User not found" });
    }

    await recordAdminAudit(req.user.id, "admin_note", {
      targetUserId: targetId,
      reason: note,
    });

    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error("Error in POST /admin/users/:id/notes:", err);
    return res.status(500).json({ error: "Failed to save note" });
  }
});

// ─── POST /api/admin/users/:id/ledger ────────────────────────────────────────
router.post("/:id/ledger", limiter, requirePermission("ledger:adjust"), validateUuidParam("id"), async (req, res) => {
  const result = ledgerAdjustSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const { amount, symbol, note, refId } = result.data;
  const targetId = req.params.id;
  const ref_id = refId ?? randomUUID();

  try {
    const { data: balRows, error: rpcError } = await supabase.rpc("ledger_admin_adjustment", {
      p_admin_id: req.user.id,
      p_user_id: targetId,
      p_amount: amount,
      p_symbol: symbol,
      p_ref_id: ref_id,
      p_reason: note,
    });

    if (rpcError) {
      const msg = rpcError.message || "";
      if (rpcError.code === "23505") {
        return res.status(409).json({ error: "Duplicate ledger adjustment reference" });
      }
      if (msg.includes("USER_NOT_FOUND")) {
        return res.status(404).json({ error: "User not found" });
      }
      if (msg.includes("INSUFFICIENT_BALANCE")) {
        return res.status(400).json({ error: "Insufficient available balance for negative adjustment" });
      }
      if (msg.includes("INVALID_AMOUNT") || msg.includes("INVALID_REF_ID")) {
        return res.status(400).json({ error: msg });
      }
      console.error("Error in ledger_admin_adjustment RPC:", msg);
      return res.status(500).json({ error: "Failed to record ledger entry" });
    }

    const row = Array.isArray(balRows) ? balRows[0] : balRows;
    const balance = row
      ? { available: String(row.available ?? "0"), held: String(row.held ?? "0") }
      : await getUserBalance(supabase, targetId);
    return res.status(201).json({
      ok: true,
      entry: { user_id: targetId, type: "adjustment", amount, symbol, ref_type: "admin_adjustment", ref_id, note },
      balance,
    });
  } catch (err) {
    console.error("Error in POST /admin/users/:id/ledger:", err);
    return res.status(500).json({ error: "Failed to record ledger entry" });
  }
});

export default router;
