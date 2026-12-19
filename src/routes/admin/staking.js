import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { config as appConfig } from "../../config.js";
import { decimal, units } from "../../lib/amounts.js";
import {
  adminLimiter,
  MAX_LIMIT,
  parseFieldErrors,
  recordAdminAudit,
  requirePermission,
  validateUuidParam,
} from "./_helpers.js";

const router = Router();

// Columns read from public.staking_positions for the admin list. `reward_rate` is the per-position
// column; `reward_rate_bps` exists only on staking_config. Exported so tests can check it against the schema.
export const STAKING_POSITION_SELECT =
  "id, user_id, amount, lock_days, reward_rate, earned, status, started_at, unlocks_at, created_at, profiles(display_name, email)";
const limiter = adminLimiter(60);

const updateConfigSchema = z.object({
  reward_rate_bps: z.coerce.number().int().min(0).max(10000).optional(),
  is_active: z.boolean().optional(),
});

const createConfigSchema = z.object({
  lock_days: z.coerce.number().int().positive(),
  reward_rate_bps: z.coerce.number().int().min(0).max(10000),
});

const positionsQuerySchema = z.object({
  status: z.enum(["active", "unlocked", "unstaked"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

const txQuerySchema = z.object({
  status: z.enum(["pending", "confirmed", "failed"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

// ─── GET /api/admin/staking/config ───────────────────────────────────────────
router.get("/config", limiter, requirePermission("staking:read"), async (_req, res) => {
  try {
    const { data: config, error } = await supabase
      .from("staking_config")
      .select("*")
      .order("lock_days", { ascending: true });

    if (error) {
      return res.status(500).json({ error: "Failed to fetch staking config" });
    }

    return res.json({ ok: true, config: config ?? [] });
  } catch (err) {
    console.error("Admin staking config error:", err);
    return res.status(500).json({ error: "Failed to fetch staking config" });
  }
});

// ─── POST /api/admin/staking/config ──────────────────────────────────────────
router.post("/config", limiter, requirePermission("staking:write"), async (req, res) => {
  const result = createConfigSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  try {
    const { data: existing } = await supabase
      .from("staking_config")
      .select("id")
      .eq("lock_days", result.data.lock_days)
      .maybeSingle();

    if (existing) {
      return res.status(409).json({ error: "A lock period with this duration already exists" });
    }

    const { data: config, error } = await supabase.rpc("admin_update_staking_config", {
      p_admin_id: req.user.id,
      p_lock_days: result.data.lock_days,
      p_reward_rate_bps: result.data.reward_rate_bps,
      p_is_active: true,
    });

    if (error) {
      const msg = error.message || "";
      if (msg.includes("INVALID_LOCK_DAYS") || msg.includes("INVALID_REWARD_RATE_BPS")) {
        return res.status(400).json({ error: "Invalid staking config parameters" });
      }
      return res.status(500).json({ error: "Failed to create staking config" });
    }

    return res.status(201).json({ ok: true, config });
  } catch (err) {
    console.error("Admin create staking config error:", err);
    return res.status(500).json({ error: "Failed to create staking config" });
  }
});

// ─── PATCH /api/admin/staking/config/:id ─────────────────────────────────────
router.patch("/config/:id", limiter, requirePermission("staking:write"), validateUuidParam("id"), async (req, res) => {
  const result = updateConfigSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  try {
    const { data: existing, error: fetchError } = await supabase
      .from("staking_config")
      .select("id, lock_days, reward_rate_bps, is_active")
      .eq("id", req.params.id)
      .maybeSingle();

    if (fetchError) {
      return res.status(500).json({ error: "Failed to update staking config" });
    }
    if (!existing) {
      return res.status(404).json({ error: "Staking config not found" });
    }

    const { data: config, error } = await supabase.rpc("admin_update_staking_config", {
      p_admin_id: req.user.id,
      p_lock_days: existing.lock_days,
      p_reward_rate_bps: result.data.reward_rate_bps ?? existing.reward_rate_bps,
      p_is_active: result.data.is_active ?? existing.is_active,
    });

    if (error) {
      const msg = error.message || "";
      if (msg.includes("INVALID_LOCK_DAYS") || msg.includes("INVALID_REWARD_RATE_BPS")) {
        return res.status(400).json({ error: "Invalid staking config parameters" });
      }
      return res.status(500).json({ error: "Failed to update staking config" });
    }

    return res.json({ ok: true, config });
  } catch (err) {
    console.error("Admin update staking config error:", err);
    return res.status(500).json({ error: "Failed to update staking config" });
  }
});

// ─── GET /api/admin/staking/stats ────────────────────────────────────────────
router.get("/stats", limiter, requirePermission("staking:read"), async (_req, res) => {
  try {
    const [reportRes, activeCountRes] = await Promise.all([
      supabase.rpc("admin_report_staking", { p_from: null, p_to: null }),
      supabase.from("staking_positions").select("id", { count: "exact", head: true }).eq("status", "active"),
    ]);

    if (reportRes.error) throw reportRes.error;
    const agg = reportRes.data ?? {};

    return res.json({
      ok: true,
      stats: {
        totalStaked: decimal(units(agg.totalStaked ?? "0"), 4),
        activePositions: activeCountRes.count ?? Number(agg.byStatus?.active ?? 0),
        totalEarned: decimal(units(agg.totalEarned ?? "0"), 4),
        rewardPoolBalance: "0.0000",
        rewardConfigEnabled: false,
      },
    });
  } catch (err) {
    console.error("Admin staking stats error:", err);
    return res.status(500).json({ error: "Failed to fetch staking stats" });
  }
});

// ─── GET /api/admin/staking/positions ────────────────────────────────────────
router.get("/positions", limiter, requirePermission("staking:read"), async (req, res) => {
  const parsed = positionsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters", fields: parseFieldErrors(parsed.error) });
  }
  const { status, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("staking_positions")
      .select(STAKING_POSITION_SELECT, { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("status", status);

    const { data, count, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to fetch coin-lock positions" });
    }

    const total = count ?? 0;
    return res.json({
      ok: true,
      positions: data ?? [],
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    console.error("Admin staking positions error:", err);
    return res.status(500).json({ error: "Failed to fetch coin-lock positions" });
  }
});

// ─── GET /api/admin/staking/blockchain ───────────────────────────────────────
router.get("/blockchain", limiter, requirePermission("staking:read"), async (req, res) => {
  const parsed = txQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters", fields: parseFieldErrors(parsed.error) });
  }
  const { status, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("transactions")
      .select("id, user_id, type, amount, symbol, usd_value, status, tx_hash, created_at, profiles(display_name, email)", {
        count: "exact",
      })
      .not("tx_hash", "is", null)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq("status", status);

    const { data, count, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to fetch blockchain transactions" });
    }

    const total = count ?? 0;
    return res.json({
      ok: true,
      transactions: data ?? [],
      total,
      page,
      totalPages: Math.ceil(total / limit),
      contractConfig: {
        chainId: appConfig.CHAIN_ID ?? 97,
        rpcConfigured: Boolean(appConfig.RPC_URL),
        tokenContract: appConfig.TOKEN_CONTRACT_ADDRESS || null,
        lockContract: appConfig.LOCK_CONTRACT_ADDRESS || null,
        treasuryWallet: appConfig.TREASURY_WALLET_ADDRESS || null,
        confirmationsRequired: appConfig.CONFIRMATIONS_REQUIRED ?? 5,
      },
    });
  } catch (err) {
    console.error("Admin blockchain monitoring error:", err);
    return res.status(500).json({ error: "Failed to fetch blockchain monitoring data" });
  }
});

export default router;
