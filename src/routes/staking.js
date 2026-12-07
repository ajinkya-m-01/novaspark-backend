import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { supabase } from "../supabase.js";
import { decimal, units } from "../lib/amounts.js";
import { checked, validate, empty, pagination, userLimiter } from "../lib/user-panel.js";

const router = Router();
router.use(userLimiter(30, 60_000));

const limiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: "Too many requests" }),
});

const VALID_LOCK_DAYS = [30, 90, 180, 365];
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const recordStakeSchema = z.object({
  amount: z
    .string()
    .refine((v) => Number(v) > 0, "Amount must be greater than 0"),
  walletAddress: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address"),
  lockDays: z.number().refine((v) => VALID_LOCK_DAYS.includes(v), `Lock days must be one of ${VALID_LOCK_DAYS.join(", ")}`),
  stakeTransactionHash: z.string().regex(TX_HASH_RE, "Invalid transaction hash"),
  rewardRate: z.number().min(0).max(100),
  symbol: z.string().min(1).max(20).default("TOKEN"),
});

const recordUnstakeSchema = z.object({
  positionId: z.string().uuid("Invalid position ID"),
  unstakeTransactionHash: z.string().regex(TX_HASH_RE, "Invalid transaction hash"),
});

// ─── GET /api/user/staking ──────────────────────────────────────────────────────
router.get("/", limiter, async (req, res, next) => {
  const userId = req.user.id;
  try {
    validate(empty, req.query);
    const [positionsResult, configResult, summaryResult] = await Promise.all([
      supabase
        .from("staking_positions")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(50),
      supabase.from("staking_config").select("*").eq("is_active", true).order("lock_days"),
      supabase.rpc("get_staking_summary", { p_user_id: userId }),
    ]);

    [positionsResult, configResult, summaryResult].forEach(checked);
    const positions = positionsResult.data ?? [];
    const rawSummary = summaryResult.data;
    const s = rawSummary && typeof rawSummary === "object" ? rawSummary : {};

    const totalPoolStaked = decimal(units(s.total_pool_staked ?? "0"), 4);
    const totalStaked = decimal(units(s.user_total_staked ?? "0"), 4);
    const totalEarned = decimal(units(s.user_total_earned ?? "0"), 4);
    const pendingRewards = decimal(units(s.user_pending_rewards ?? "0"), 4);

    return res.json({
      ok: true,
      positions,
      availableBalance: "0",
      rewardsPoolBalance: pendingRewards,
      lockOptions: configResult.data ?? [],
      totalPoolStaked,
      contractConfigured: false,
      summary: {
        totalStaked,
        activePositions: Number(s.user_active_positions ?? 0),
        totalEarned,
        pendingRewards,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/user/staking/positions ───────────────────────────────────────────
router.get("/positions", limiter, async (req, res) => {
  const userId = req.user.id;
  const parsedQuery = z
    .object({
      status: z.enum(["active", "unlocked", "claimed", "cancelled"]).optional(),
      page: pagination.page,
      limit: pagination.limit,
    })
    .strict()
    .safeParse(req.query);
  if (!parsedQuery.success) return res.status(400).json({ error: "Invalid query parameters" });
  const { status, page, limit } = parsedQuery.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("staking_positions")
      .select("*", { count: "exact" })
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) {
      query = query.eq("status", status);
    }

    const { data: positions, count, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to fetch positions" });
    }

    const total = count ?? 0;
    return res.json({
      ok: true,
      positions: positions ?? [],
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Positions GET error:", err);
    return res.status(500).json({ error: "Failed to fetch positions" });
  }
});

// ─── POST /api/user/staking/record ─────────────────────────────────────────────
router.post("/record", limiter, async (req, res) => {
  const parsed = recordStakeSchema.safeParse(req.body);
  if (!parsed.success) {
    const fields = {};
    for (const issue of parsed.error.issues) {
      const k = issue.path[0];
      if (k && !fields[k]) fields[k] = issue.message;
    }
    return res.status(400).json({ error: "Invalid staking data", fields });
  }

  return res.status(503).json({ error: "Staking contract receipt verification is not configured" });
});

// ─── POST /api/user/staking/record-unstake ──────────────────────────────────────
router.post("/record-unstake", limiter, async (req, res) => {
  const parsed = recordUnstakeSchema.safeParse(req.body);
  if (!parsed.success) {
    const fields = {};
    for (const issue of parsed.error.issues) {
      const k = issue.path[0];
      if (k && !fields[k]) fields[k] = issue.message;
    }
    return res.status(400).json({ error: "Invalid unstake data", fields });
  }

  return res.status(503).json({ error: "Staking contract receipt verification is not configured" });
});

export default router;
