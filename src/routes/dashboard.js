import { Router } from "express";
import rateLimit from "express-rate-limit";
import { supabase } from "../supabase.js";
import { decimal, units } from "../lib/amounts.js";
import { getUserBalance } from "../lib/user-panel.js";

const router = Router();

const limiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: "Too many requests" }),
});

// ─── GET /api/user/dashboard ───────────────────────────────────────────────────
router.get("/", limiter, async (req, res) => {
  const userId = req.user.id;
  try {
    const [
      walletResult,
      statsResult,
      txResult,
      announcementsResult,
      balance,
    ] = await Promise.all([
      supabase
        .from("wallets")
        .select("address")
        .eq("user_id", userId)
        .eq("is_primary", true)
        .maybeSingle(),

      supabase.rpc("get_user_dashboard_stats", { p_user_id: userId }),

      supabase
        .from("transactions")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(4),

      supabase
        .from("announcements")
        .select("id, title, body, type, is_pinned, published_at")
        .eq("is_published", true)
        .order("is_pinned", { ascending: false })
        .order("published_at", { ascending: false })
        .limit(3),

      getUserBalance(supabase, userId),
    ]);

    if (statsResult.error) {
      throw statsResult.error;
    }

    const stats = statsResult.data ?? {};
    const totalReferrals = Number(stats.referrals_total ?? 0);
    const verifiedReferrals = Number(stats.referrals_verified ?? 0);

    return res.json({
      ok: true,
      dashboard: {
        walletAddress: walletResult.data?.address ?? null,
        tokenBalance: balance.available,
        heldBalance: balance.held,
        balance,
        stakedBalance: decimal(units(stats.staked_balance ?? "0"), 4),
        activePositions: Number(stats.active_positions ?? 0),
        claimableRewards: decimal(units(stats.claimable_rewards ?? "0"), 4),
        referrals: {
          total: totalReferrals,
          verified: verifiedReferrals,
          pending: Math.max(0, totalReferrals - verifiedReferrals),
        },
        recentTransactions: txResult.data ?? [],
        announcements: announcementsResult.data ?? [],
        unreadNotifications: Number(stats.unread_notifications ?? 0),
      },
    });
  } catch (err) {
    console.error("Dashboard error:", err);
    return res.status(500).json({ error: "Failed to load dashboard" });
  }
});

export default router;
