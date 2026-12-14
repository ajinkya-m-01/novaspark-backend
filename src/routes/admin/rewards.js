import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { decimal, units } from "../../lib/amounts.js";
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
  status: z.enum(["pending", "claimable", "claimed", "expired"]).optional(),
  source: z.enum(["staking", "referral", "bonus", "airdrop"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

const reviewSchema = z
  .object({
    decision: z.enum(["claimable", "expired"]),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

router.get("/", requirePermission("rewards:read"), async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters" });
  }
  const { status, source, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("rewards")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("status", status);
    if (source) query = query.eq("source", source);

    const { data: rewards, count, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to load rewards" });
    }
    const total = count ?? 0;
    return res.json({
      ok: true,
      rewards: rewards ?? [],
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Admin rewards error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

router.patch(
  "/:id/review",
  requirePermission("rewards:review"),
  validateUuidParam("id"),
  async (req, res) => {
    const parsed = reviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid review payload", fields: parseFieldErrors(parsed.error) });
    }

    const { decision, notes } = parsed.data;
    try {
      const { data: reward, error } = await supabase.rpc("admin_review_reward", {
        p_reward_id: req.params.id,
        p_admin_id: req.user.id,
        p_decision: decision,
        p_notes: notes ?? null,
      });

      if (error) {
        if (error.code === "P0002") {
          return res.status(404).json({ error: "Reward not found" });
        }
        if (error.code === "P0001" || /ALREADY_REVIEWED/i.test(error.message ?? "")) {
          return res.status(409).json({ error: "Reward has already been reviewed" });
        }
        return res.status(500).json({ error: "Failed to review reward" });
      }

      return res.json({ ok: true, reward });
    } catch (err) {
      console.error("Admin reward review error:", err);
      return res.status(500).json({ error: "Server error" });
    }
  }
);

// ─── GET /api/admin/rewards/pools ─────────────────────────────────────────────
router.get("/pools", requirePermission("rewards:read"), async (_req, res) => {
  try {
    const [{ data: pools, error: poolErr }, { data: transactions, error: txErr }, { data: controls }] =
      await Promise.all([
        supabase.from("reward_pools").select("*").order("created_at", { ascending: true }),
        supabase.from("reward_pool_transactions").select("*").order("created_at", { ascending: false }).limit(50),
        supabase.from("financial_controls").select("*").eq("id", 1).maybeSingle(),
      ]);

    if (poolErr || txErr) {
      return res.status(500).json({ error: "Failed to load reward pools" });
    }

    return res.json({
      ok: true,
      pools: pools ?? [],
      transactions: transactions ?? [],
      controls: controls ?? { rewards_paused: false, withdrawals_paused: false, upgrades_paused: false, yield_distribution_enabled: false },
    });
  } catch (err) {
    console.error("Admin reward pools error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

const fundPoolSchema = z
  .object({
    poolId: z.string().uuid(),
    amount: z
      .string()
      .regex(/^\d{1,18}(\.\d{1,18})?$/, "Invalid amount")
      .refine((v) => units(v) > 0n, "Amount must be greater than 0"),
    referenceId: z.string().trim().min(1).max(120),
    idempotencyKey: z.string().trim().min(4).max(120).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

// ─── POST /api/admin/rewards/pools/fund ───────────────────────────────────────
router.post("/pools/fund", requirePermission("rewards:review"), async (req, res) => {
  const parsed = fundPoolSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid pool funding payload", fields: parseFieldErrors(parsed.error) });
  }

  const { poolId, amount, referenceId, idempotencyKey, notes } = parsed.data;
  try {
    const { data: pool, error } = await supabase.rpc("admin_fund_reward_pool", {
      p_admin_id: req.user.id,
      p_pool_id: poolId,
      p_amount: amount,
      p_reference_id: referenceId,
      p_idempotency_key: idempotencyKey ?? null,
      p_notes: notes ?? null,
    });

    if (error) {
      if (error.code === "P0002") return res.status(404).json({ error: "Reward pool not found" });
      return res.status(500).json({ error: "Failed to fund reward pool" });
    }

    return res.status(201).json({ ok: true, pool });
  } catch (err) {
    console.error("Admin fund pool error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

const allocateRewardSchema = z
  .object({
    poolId: z.string().uuid(),
    userId: z.string().uuid(),
    amount: z
      .string()
      .regex(/^\d{1,18}(\.\d{1,18})?$/, "Invalid amount")
      .refine((v) => units(v) > 0n, "Amount must be greater than 0"),
    source: z.enum(["staking", "referral", "bonus", "airdrop"]).default("bonus"),
    idempotencyKey: z.string().trim().min(4).max(120).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

// ─── POST /api/admin/rewards/allocate ─────────────────────────────────────────
router.post("/allocate", requirePermission("rewards:review"), async (req, res) => {
  const parsed = allocateRewardSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid allocation payload", fields: parseFieldErrors(parsed.error) });
  }

  const { poolId, userId, amount, source, idempotencyKey, notes } = parsed.data;
  try {
    const { data: reward, error } = await supabase.rpc("admin_allocate_pool_reward", {
      p_admin_id: req.user.id,
      p_pool_id: poolId,
      p_user_id: userId,
      p_amount: amount,
      p_source: source,
      p_idempotency_key: idempotencyKey ?? null,
      p_notes: notes ?? null,
    });

    if (error) {
      const msg = error.message ?? "";
      if (error.code === "P0002") return res.status(404).json({ error: "Reward pool not found" });
      if (/REWARDS_PAUSED/i.test(msg)) return res.status(503).json({ error: "Rewards are temporarily paused" });
      if (/INSUFFICIENT_POOL_RESERVES/i.test(msg)) {
        return res.status(400).json({ error: "Insufficient available reserves in reward pool" });
      }
      if (/POOL_INACTIVE/i.test(msg)) return res.status(400).json({ error: "Reward pool is inactive" });
      return res.status(500).json({ error: "Failed to allocate reward" });
    }

    return res.status(201).json({ ok: true, reward });
  } catch (err) {
    console.error("Admin allocate reward error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ─── GET & PATCH /api/admin/rewards/controls ──────────────────────────────────
router.get("/controls", requirePermission("rewards:read"), async (_req, res) => {
  const { data, error } = await supabase.from("financial_controls").select("*").eq("id", 1).maybeSingle();
  if (error) return res.status(500).json({ error: "Failed to load financial controls" });
  return res.json({
    ok: true,
    controls: data ?? {
      rewards_paused: false,
      withdrawals_paused: false,
      upgrades_paused: false,
      yield_distribution_enabled: false,
    },
  });
});

const controlsPatchSchema = z
  .object({
    rewards_paused: z.boolean().optional(),
    withdrawals_paused: z.boolean().optional(),
    upgrades_paused: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

router.patch("/controls", requirePermission("rewards:review"), async (req, res) => {
  const parsed = controlsPatchSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid controls payload", fields: parseFieldErrors(parsed.error) });
  }

  const { reason, ...flags } = parsed.data;
  const { data: updated, error } = await supabase
    .from("financial_controls")
    .update({ ...flags, updated_by: req.user.id, updated_at: new Date().toISOString() })
    .eq("id", 1)
    .select("*")
    .single();

  if (error) return res.status(500).json({ error: "Failed to update financial controls" });

  await recordAdminAudit(req.user.id, "financial_controls_update", {
    reason: reason ?? null,
    metadata: flags,
  });

  return res.json({ ok: true, controls: updated });
});

// ─── GET /api/admin/rewards/reconciliation ────────────────────────────────────
router.get("/reconciliation", requirePermission("rewards:read"), async (_req, res) => {
  try {
    const [{ data: pools }, { data: rewards }, { data: ledgerRewards }] = await Promise.all([
      supabase.from("reward_pools").select("id, name, total_funded, reserved_amount, claimed_amount, available_amount"),
      supabase.from("rewards").select("amount, status"),
      supabase.from("ledger_entries").select("amount").eq("type", "reward"),
    ]);

    const sumCol = (rows, key) =>
      decimal((rows ?? []).reduce((acc, r) => acc + units(String(r?.[key] ?? "0")), 0n), 4);

    const rewardRows = rewards ?? [];
    const byStatus = (st) =>
      decimal(rewardRows.filter((r) => r.status === st).reduce((acc, r) => acc + units(String(r.amount ?? "0")), 0n), 4);

    return res.json({
      ok: true,
      reconciliation: {
        totalPoolFunded: sumCol(pools, "total_funded"),
        totalPoolReserved: sumCol(pools, "reserved_amount"),
        totalPoolClaimed: sumCol(pools, "claimed_amount"),
        totalPoolAvailable: sumCol(pools, "available_amount"),
        rewardsPending: byStatus("pending"),
        rewardsClaimable: byStatus("claimable"),
        rewardsClaimed: byStatus("claimed"),
        rewardsExpired: byStatus("expired"),
        ledgerRewardCredits: sumCol(ledgerRewards, "amount"),
      },
    });
  } catch (err) {
    console.error("Admin reward reconciliation error:", err);
    return res.status(500).json({ error: "Failed to run reward reconciliation" });
  }
});

export default router;
