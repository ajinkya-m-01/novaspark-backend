import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { supabase } from "../supabase.js";
import { decimal, units } from "../lib/amounts.js";
import { notifyUser } from "../lib/notify.js";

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
    const [listResult, summaryResult, controlsResult] = await Promise.all([
      supabase
        .from("rewards")
        .select("*", { count: "exact" })
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .range(offset, offset + limit - 1),
      supabase.rpc("get_user_rewards_summary", { p_user_id: userId }),
      supabase
        .from("financial_controls")
        .select("rewards_paused, yield_distribution_enabled")
        .eq("id", 1)
        .maybeSingle()
        .then((r) => (r.error ? { data: null } : r)),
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
    const pendingTotal = rewardList
      .filter((r) => r.status === "pending")
      .reduce((acc, r) => acc + units(r.amount ?? "0"), 0n);

    return res.json({
      ok: true,
      rewards: rewardList,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      summary: {
        totalEarned: decimal(units(summaryData.total_earned ?? "0"), 4),
        pending: decimal(pendingTotal, 4),
        claimable: decimal(units(summaryData.claimable ?? "0"), 4),
        claimed: decimal(units(summaryData.claimed ?? "0"), 4),
      },
      controls: {
        rewardsPaused: Boolean(controlsResult?.data?.rewards_paused),
        yieldDistributionEnabled: false,
      },
    });
  } catch (err) {
    console.error("Rewards GET error:", err);
    return res.status(500).json({ error: "Failed to fetch rewards" });
  }
});

// ─── POST /api/user/rewards/:id/claim ─────────────────────────────────────────
router.post("/:id/claim", limiter, async (req, res) => {
  const idCheck = z.string().uuid().safeParse(req.params.id);
  if (!idCheck.success) {
    return res.status(400).json({ error: "Invalid reward ID" });
  }

  try {
    const { data: reward, error } = await supabase.rpc("claim_pool_reward", {
      p_user_id: req.user.id,
      p_reward_id: idCheck.data,
    });

    if (error) {
      const msg = error.message ?? "";
      if (error.code === "P0002" || /REWARD_NOT_FOUND/i.test(msg)) {
        return res.status(404).json({ error: "Reward not found" });
      }
      if (/REWARDS_PAUSED/i.test(msg)) {
        return res.status(503).json({ error: "Reward claims are temporarily paused by administrator" });
      }
      if (/REWARD_NOT_CLAIMABLE/i.test(msg)) {
        return res.status(409).json({ error: "Reward is not in claimable state" });
      }
      return res.status(500).json({ error: "Failed to claim reward" });
    }

    await notifyUser(supabase, {
      userId: req.user.id,
      title: "Reward claimed",
      message: `Your reward of ${reward?.amount ?? ""} ${reward?.symbol ?? ""} was claimed and added to your available balance.`.replace(/\s+/g, " ").trim(),
      type: "reward",
      link: "/rewards",
    });
    return res.json({ ok: true, reward });
  } catch (err) {
    console.error("Reward claim error:", err);
    return res.status(500).json({ error: "Failed to claim reward" });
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
