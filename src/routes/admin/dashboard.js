import { Router } from "express";
import { supabase } from "../../supabase.js";
import { decimal, units } from "../../lib/amounts.js";
import { adminLimiter, requirePermission } from "./_helpers.js";

const router = Router();
const limiter = adminLimiter(30);

// ─── GET /api/admin/dashboard ───────────────────────────────────────────────
router.get("/", limiter, requirePermission("dashboard:read"), async (_req, res) => {
  try {
    const [
      statsResult,
      activeRoundResult,
      usersReportResult,
      verifiedPaymentsResult,
      activeLocksResult,
      tiersCountResult,
      recentAuditResult,
      donationsResult,
      ledgerReconcileResult,
      supplySnapshotResult,
    ] = await Promise.all([
      supabase.rpc("get_admin_dashboard_stats"),
      supabase.from("presale_rounds").select("*").eq("status", "active").maybeSingle(),
      supabase.rpc("admin_report_users", { p_from: null, p_to: null }),
      supabase.from("transactions").select("id", { count: "exact", head: true }).eq("status", "confirmed"),
      supabase.from("staking_positions").select("id", { count: "exact", head: true }).eq("status", "active"),
      supabase.from("membership_tiers").select("id", { count: "exact", head: true }),
      supabase
        .from("admin_audit_log")
        .select("id, action, reason, created_at, admin:profiles!admin_audit_log_admin_id_fkey(display_name, email)")
        .order("created_at", { ascending: false })
        .limit(5),
      supabase
        .from("donations")
        .select("usd_value, payment_status")
        .eq("payment_status", "verified"),
      supabase.rpc("ledger_reconcile_summary"),
      supabase
        .from("token_supply_snapshots")
        .select("*")
        .order("recorded_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (statsResult.error) throw statsResult.error;
    const s = statsResult.data ?? {};
    const userAgg = usersReportResult.data ?? {};
    const byStatus = userAgg.byStatus ?? {};

    const tokensSoldUnits = units(s.sold ?? "0");
    const totalStakedUnits = units(s.total_staked ?? "0");
    const verifiedDonations = Array.isArray(donationsResult.data) ? donationsResult.data : [];
    const donationUsdUnits = verifiedDonations.reduce((acc, row) => acc + units(String(row.usd_value ?? "0")), 0n);
    const ledgerSummary = ledgerReconcileResult.data ?? null;
    const latestSnapshot = supplySnapshotResult.data ?? null;

    return res.json({
      ok: true,
      stats: {
        totalUsers: Number(s.total_users ?? 0),
        activeUsers: Number(byStatus.active ?? 0),
        suspendedUsers: Number(byStatus.suspended ?? 0) + Number(byStatus.frozen ?? 0) + Number(byStatus.blocked ?? 0),
        newUsersToday: Number(s.new_users_today ?? 0),
        kycPending: Number(s.kyc_pending ?? 0),
        tokensSold: decimal(tokensSoldUnits, 4),
        totalStaked: decimal(totalStakedUnits, 4),
        activeCoinLocks: activeLocksResult.count ?? 0,
        openTickets: Number(s.open_tickets ?? 0),
        pendingWithdrawals: Number(s.pending_withdrawals ?? 0),
        verifiedPayments: verifiedPaymentsResult.count ?? 0,
        revenueUsd: decimal(units(s.revenue_usd ?? "0"), 2),
        membershipTiers: tiersCountResult.count ?? 0,
        donations: {
          supported: true,
          count: verifiedDonations.length,
          totalUsd: decimal(donationUsdUnits, 2),
        },
        ledgerReconciliation: ledgerSummary,
        supplyReconciliation: {
          tokensSold: decimal(tokensSoldUnits, 4),
          totalLocked: decimal(totalStakedUnits, 4),
          circulatingEstimate: decimal(tokensSoldUnits > totalStakedUnits ? tokensSoldUnits - totalStakedUnits : 0n, 4),
          latestSnapshot,
        },
      },
      charts: {
        signupsLast7Days: s.signups_last_7_days ?? [],
      },
      activeRound: activeRoundResult.data ?? null,
      recentActivity: (recentAuditResult.data ?? []).map((row) => ({
        id: row.id,
        action: row.action,
        reason: row.reason,
        created_at: row.created_at,
        admin_name: row.admin?.display_name ?? row.admin?.email ?? null,
      })),
    });
  } catch (err) {
    console.error("Admin dashboard error:", err);
    return res.status(500).json({ error: "Failed to load dashboard" });
  }
});

export default router;
