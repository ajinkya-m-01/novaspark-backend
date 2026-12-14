import { Router } from "express";
import { supabase } from "../supabase.js";
import { route, checked, userLimiter } from "../lib/user-panel.js";
import { vestingView } from "../lib/vesting.js";

const router = Router();
router.use(userLimiter(60, 60_000));

/** Public transparency view: unapproved categories show no amounts ("pending approval"). */
router.get("/allocations", route(async (_req, res) => {
  const [{ data: rows }, { data: recon }] = await Promise.all([
    supabase.from("token_allocations").select("category,label,status,token_amount,approved_at").order("category").then(checked),
    supabase.rpc("token_supply_reconciliation").then(checked),
  ]);
  res.json({
    ok: true,
    allocations: (rows ?? []).map((r) => ({ category: r.category, label: r.label, status: r.status, tokenAmount: r.status === "approved" ? r.token_amount : null, approvedAt: r.approved_at })),
    supply: { max: recon?.max_supply, approvedAllocated: recon?.approved_allocated, unallocated: recon?.unallocated, ok: recon?.ok },
  });
}));

router.get("/schedules", route(async (req, res) => {
  const { data } = checked(await supabase.from("vesting_schedules").select("*").eq("beneficiary_user_id", req.user.id).neq("status", "draft").order("created_at", { ascending: false }));
  const ids = (data ?? []).map((s) => s.id);
  const events = ids.length
    ? checked(await supabase.from("vesting_release_events").select("*").in("schedule_id", ids).order("created_at", { ascending: false }).limit(200)).data ?? []
    : [];
  const now = new Date();
  res.json({
    ok: true,
    schedules: (data ?? []).map((s) => ({ ...s, ...vestingView(s, now), history: events.filter((e) => e.schedule_id === s.id) })),
  });
}));

export default router;
