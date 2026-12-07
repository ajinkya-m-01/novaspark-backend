import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { supabase } from "../supabase.js";
import { decimal, units } from "../lib/amounts.js";

const router = Router();

const limiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: "Too many requests" }),
});

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const rewardsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const recordClaimSchema = z.object({
  rewardIds: z.array(z.string().uuid()).min(1, "At least one reward ID required").max(100),
  claimTransactionHash: z.string().regex(TX_HASH_RE, "Invalid transaction hash"),
});

// ─── GET /api/user/rewards ──────────────────────────────────────────────────────
router.get("/", limiter, async (req, res) => {
  const parsed = rewardsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters" });
  }

  const { page, limit } = parsed.data;
  const offset = (page - 1) * limit;
  const userId = req.user.id;

  try {
    const [listResult, summaryResult] = await Promise.all([
      supabase
        .from("rewards")
        .select("*", { count: "exact" })
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .range(offset, offset + limit - 1),
      supabase.rpc("get_user_rewards_summary", { p_user_id: userId }),
    ]);

    if (listResult.error) {
      console.error("Rewards query error:", listResult.error.message);
      return res.status(500).json({ error: "Failed to fetch rewards" });
    }
    if (summaryResult.error) {
      console.error("Rewards summary error:", summaryResult.error.message);
      return res.status(500).json({ error: "Failed to fetch rewards" });
    }

    const rewardList = listResult.data ?? [];
    const total = listResult.count ?? 0;
    const summaryData = summaryResult.data ?? {};

    return res.json({
      ok: true,
      rewards: rewardList,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      summary: {
        totalEarned: decimal(units(summaryData.total_earned ?? "0"), 4),
        claimable: decimal(units(summaryData.claimable ?? "0"), 4),
        claimed: decimal(units(summaryData.claimed ?? "0"), 4),
      },
    });
  } catch (err) {
    console.error("Rewards GET error:", err);
    return res.status(500).json({ error: "Failed to fetch rewards" });
  }
});

// ─── POST /api/user/rewards/record-claim ───────────────────────────────────────
router.post("/record-claim", limiter, async (req, res) => {
  const parsed = recordClaimSchema.safeParse(req.body);
  if (!parsed.success) {
    const fields = {};
    for (const issue of parsed.error.issues) {
      const k = issue.path[0];
      if (k && !fields[k]) fields[k] = issue.message;
    }
    return res.status(400).json({ error: "Invalid claim data", fields });
  }

  return res.status(503).json({ error: "Reward contract receipt verification is not configured" });
});
export default router;
