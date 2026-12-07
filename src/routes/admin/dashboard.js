import { Router } from "express";
import { supabase } from "../../supabase.js";
import { decimal, units } from "../../lib/amounts.js";
import { adminLimiter } from "./_helpers.js";

const router = Router();
const limiter = adminLimiter(30);

// ─── GET /api/admin/dashboard ───────────────────────────────────────────────
router.get("/", limiter, async (_req, res) => {
  try {
    const [statsResult, activeRoundResult] = await Promise.all([
      supabase.rpc("get_admin_dashboard_stats"),
      supabase.from("presale_rounds").select("*").eq("status", "active").maybeSingle(),
    ]);

    if (statsResult.error) throw statsResult.error;
    const s = statsResult.data ?? {};

    return res.json({
      ok: true,
      stats: {
        totalUsers: Number(s.total_users ?? 0),
        newUsersToday: Number(s.new_users_today ?? 0),
        kycPending: Number(s.kyc_pending ?? 0),
        tokensSold: decimal(units(s.sold ?? "0"), 4),
        totalStaked: decimal(units(s.total_staked ?? "0"), 4),
        openTickets: Number(s.open_tickets ?? 0),
        pendingWithdrawals: Number(s.pending_withdrawals ?? 0),
        revenueUsd: decimal(units(s.revenue_usd ?? "0"), 2),
      },
      charts: {
        signupsLast7Days: s.signups_last_7_days ?? [],
      },
      activeRound: activeRoundResult.data ?? null,
    });
  } catch (err) {
    console.error("Admin dashboard error:", err);
    return res.status(500).json({ error: "Failed to load dashboard" });
  }
});

export default router;
