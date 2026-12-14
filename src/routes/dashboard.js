import { Router } from "express";
import rateLimit from "express-rate-limit";
import { supabase } from "../supabase.js";
import { decimal, sum, units } from "../lib/amounts.js";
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
      tiersResult,
      positionsResult,
      withdrawalsResult,
      financialSummaryResult,
      donationsResult,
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

      supabase
        .from("membership_tiers")
        .select("id, name, min_tokens, reward_bonus_bps, color, icon")
        .order("min_tokens", { ascending: true }),

      supabase
        .from("staking_positions")
        .select("amount")
        .eq("user_id", userId)
        .eq("status", "active"),

      supabase
        .from("withdrawal_requests")
        .select("id, status, amount, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(5),

      supabase.rpc("get_user_financial_summary", { p_user_id: userId }),

      supabase
        .from("donations")
        .select("id, beneficiary_name, amount, currency, usd_value, payment_status, receipt_number, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(5),
    ]);

    if (statsResult.error) throw statsResult.error;
    if (tiersResult.error) throw tiersResult.error;
    if (positionsResult.error) throw positionsResult.error;
    if (withdrawalsResult.error) throw withdrawalsResult.error;

    const stats = statsResult.data ?? {};
    const totalReferrals = Number(stats.referrals_total ?? 0);
    const verifiedReferrals = Number(stats.referrals_verified ?? 0);
    const stakedBalance = decimal(units(stats.staked_balance ?? "0"), 4);
    const activePositions = Number(stats.active_positions ?? 0);

    const tiers = tiersResult.data ?? [];
    const activeStakedUnits = units(sum(positionsResult.data ?? []));
    const currentTier = tiers.filter((t) => units(t.min_tokens) <= activeStakedUnits).at(-1) ?? null;
    const nextTierRow = tiers.find((t) => units(t.min_tokens) > activeStakedUnits) ?? null;

    const recentWithdrawals = withdrawalsResult.data ?? [];
    const pendingWithdrawals = recentWithdrawals.filter((w) => w.status === "pending");

    return res.json({
      ok: true,
      dashboard: {
        walletAddress: walletResult.data?.address ?? null,
        tokenBalance: balance.available,
        heldBalance: balance.held,
        balance,
        stakedBalance,
        activePositions,
        coinLock: {
          stakedBalance,
          activePositions,
        },
        claimableRewards: decimal(units(stats.claimable_rewards ?? "0"), 4),
        membership: {
          currentTier: currentTier ? { id: currentTier.id, name: currentTier.name, color: currentTier.color, icon: currentTier.icon } : null,
          nextTier: nextTierRow
            ? {
                name: nextTierRow.name,
                min_tokens: nextTierRow.min_tokens,
                tokensNeeded: decimal(units(nextTierRow.min_tokens) - activeStakedUnits),
              }
            : null,
        },
        withdrawals: {
          hasPending: pendingWithdrawals.length > 0,
          pendingCount: pendingWithdrawals.length,
          latestStatus: recentWithdrawals[0]?.status ?? null,
        },
        donations: {
          available: true,
          items: donationsResult.data ?? [],
        },
        financialSummary: financialSummaryResult.data ?? null,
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
