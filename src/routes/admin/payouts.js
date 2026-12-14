import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { config } from "../../config.js";
import { route, validate, checked, fail, idParams, pagination } from "../../lib/user-panel.js";
import { adminLimiter, recordAdminAudit, requirePermission } from "./_helpers.js";
import { confirmFields } from "./_confirm.js";
import { isBlockchainConfigured, isTokenConfigured, isTreasuryConfigured, observeTreasuryReserve } from "../../lib/blockchain.js";
import { reconcileReorgs } from "../../jobs/workers.js";

const router = Router();
const limiter = adminLimiter(60);

router.get("/overview", limiter, requirePermission("payouts:read"), route(async (_req, res) => {
  const [jobs, ctrl, reserve, recon, queue] = await Promise.all([
    supabase.from("background_jobs").select("status").then(checked),
    supabase.from("financial_controls").select("*").eq("id", 1).maybeSingle().then(checked),
    supabase.from("reserve_snapshots").select("*").eq("source", "treasury").order("observed_at", { ascending: false }).limit(1).maybeSingle().then(checked),
    supabase.from("financial_reconciliation_runs").select("*").order("created_at", { ascending: false }).limit(1).maybeSingle().then(checked),
    supabase.from("withdrawal_requests").select("status").in("status", ["approved", "submitted", "failed"]).then(checked),
  ]);
  const count = (rows, key) => (rows ?? []).reduce((m, r) => ({ ...m, [r[key]]: (m[r[key]] ?? 0) + 1 }), {});
  res.json({
    ok: true,
    jobs: count(jobs.data, "status"),
    payoutQueue: count(queue.data, "status"),
    controls: ctrl.data,
    latestReserve: reserve.data,
    latestReconciliation: recon.data,
    infrastructure: {
      payoutSigner: config.PAYOUT_SIGNER, workersEnabled: config.ENABLE_WORKERS, chainId: config.CHAIN_ID,
      rpcConfigured: Boolean(config.RPC_URL), tokenConfigured: isTokenConfigured(), vaultConfigured: isBlockchainConfigured(), treasuryConfigured: isTreasuryConfigured(),
      confirmationsRequired: config.CONFIRMATIONS_REQUIRED,
    },
  });
}));

// ── Withdrawal payout queue ────────────────────────────────────────────────
router.get("/queue", limiter, requirePermission("payouts:read"), route(async (req, res) => {
  const { page, limit } = validate(z.object({ ...pagination }), req.query);
  const { data, count } = checked(await supabase.from("withdrawal_requests")
    .select("*, profiles!withdrawal_requests_user_id_fkey(display_name,email,unique_user_id)", { count: "exact" })
    .in("status", ["approved", "submitted", "failed"]).order("created_at", { ascending: false }).range((page - 1) * limit, page * limit - 1));
  res.json({ ok: true, withdrawals: data ?? [], total: count ?? 0, page, totalPages: Math.ceil((count ?? 0) / limit) });
}));

router.post("/:id/second-approve", limiter, requirePermission("withdrawals:review"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data } = checked(await supabase.rpc("admin_withdrawal_second_approve", { p_admin: req.user.id, p_wid: id }));
  await recordAdminAudit(req.user.id, "withdrawal_second_approve", { targetUserId: data?.user_id, metadata: { withdrawal_id: id } });
  res.json({ ok: true, withdrawal: data });
}));

router.post("/:id/queue", limiter, requirePermission("withdrawals:settle"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data: job } = checked(await supabase.rpc("queue_withdrawal_payout", { p_admin: req.user.id, p_wid: id }));
  await recordAdminAudit(req.user.id, "withdrawal_queue_payout", { metadata: { withdrawal_id: id, job_id: job?.id } });
  res.status(202).json({ ok: true, job });
}));

// Final failure: releases the held balance back to the user.
const releaseSchema = z.object({ release: z.boolean().default(true), ...confirmFields("RELEASE HOLD") }).strict();
router.post("/:id/fail", limiter, requirePermission("withdrawals:settle"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const b = validate(releaseSchema, req.body);
  const { data } = checked(await supabase.rpc("withdrawal_fail_payout", { p_wid: id, p_reason: b.reason, p_actor: req.user.id, p_release: b.release }));
  await recordAdminAudit(req.user.id, "withdrawal_fail_payout", { targetUserId: data?.user_id, reason: b.reason, metadata: { withdrawal_id: id, release: b.release } });
  res.json({ ok: true, withdrawal: data });
}));

// ── Background jobs ────────────────────────────────────────────────────────
router.get("/jobs", limiter, requirePermission("payouts:read"), route(async (req, res) => {
  const { page, limit, status } = validate(z.object({ ...pagination, status: z.enum(["queued", "running", "succeeded", "failed", "dead"]).optional() }), req.query);
  let q = supabase.from("background_jobs").select("*", { count: "exact" }).order("created_at", { ascending: false }).range((page - 1) * limit, page * limit - 1);
  if (status) q = q.eq("status", status);
  const { data, count } = checked(await q);
  res.json({ ok: true, jobs: data ?? [], total: count ?? 0, page, totalPages: Math.ceil((count ?? 0) / limit) });
}));

router.post("/jobs/:id/requeue", limiter, requirePermission("payouts:manage"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data } = checked(await supabase.from("background_jobs").update({ status: "queued", run_at: new Date().toISOString(), attempts: 0, locked_by: null, locked_until: null }).eq("id", id).in("status", ["dead", "failed"]).select().maybeSingle());
  if (!data) fail(409, "Only dead or failed jobs can be requeued");
  await recordAdminAudit(req.user.id, "job_requeue", { metadata: { job_id: id } });
  res.json({ ok: true, job: data });
}));

// ── Inspection, blockchain monitoring & reconciliation ─────────────────────
router.get("/events", limiter, requirePermission("payouts:read"), route(async (req, res) => {
  const q = validate(z.object({ ...pagination, module: z.string().max(40).optional(), ref: z.string().max(80).optional() }), req.query);
  let query = supabase.from("financial_events").select("*", { count: "exact" }).order("created_at", { ascending: false }).range((q.page - 1) * q.limit, q.page * q.limit - 1);
  if (q.module) query = query.eq("module", q.module);
  if (q.ref) query = query.eq("ref_id", q.ref);
  const { data, count } = checked(await query);
  res.json({ ok: true, events: data ?? [], total: count ?? 0, page: q.page, totalPages: Math.ceil((count ?? 0) / q.limit) });
}));

router.get("/blockchain-events", limiter, requirePermission("payouts:read"), route(async (req, res) => {
  const { page, limit, status } = validate(z.object({ ...pagination, status: z.enum(["confirmed", "orphaned"]).optional() }), req.query);
  let q = supabase.from("blockchain_events").select("*", { count: "exact" }).order("block_number", { ascending: false }).range((page - 1) * limit, page * limit - 1);
  if (status) q = q.eq("status", status);
  const { data, count } = checked(await q);
  res.json({ ok: true, events: data ?? [], total: count ?? 0, page, totalPages: Math.ceil((count ?? 0) / limit) });
}));

router.post("/reorg-check", limiter, requirePermission("payouts:manage"), route(async (req, res) => {
  if (!config.RPC_URL) fail(503, "RPC is not configured");
  const result = await reconcileReorgs({ supabase });
  await recordAdminAudit(req.user.id, "reorg_check", { metadata: { checked: result.checked, orphaned: result.orphaned } });
  res.json({ ok: true, ...result });
}));

router.post("/reserve/snapshot", limiter, requirePermission("payouts:manage"), route(async (req, res) => {
  const snap = await observeTreasuryReserve();
  checked(await supabase.from("reserve_snapshots").insert({ source: "treasury", ...snap }));
  await recordAdminAudit(req.user.id, "reserve_snapshot", { metadata: { block: snap.block_number, balance: snap.verified_balance } });
  res.status(201).json({ ok: true, snapshot: snap });
}));

router.get("/reconciliation", limiter, requirePermission("payouts:read"), route(async (req, res) => {
  const { page, limit } = validate(z.object({ ...pagination }), req.query);
  const { data, count } = checked(await supabase.from("financial_reconciliation_runs").select("*", { count: "exact" }).order("created_at", { ascending: false }).range((page - 1) * limit, page * limit - 1));
  res.json({ ok: true, runs: data ?? [], total: count ?? 0, page, totalPages: Math.ceil((count ?? 0) / limit) });
}));

router.post("/reconciliation/run", limiter, requirePermission("payouts:manage"), route(async (req, res) => {
  const { data } = checked(await supabase.rpc("run_financial_reconciliation", { p_actor: req.user.id }));
  await recordAdminAudit(req.user.id, "financial_reconciliation_run", { metadata: { status: data?.status } });
  res.status(201).json({ ok: true, run: data });
}));

// ── Emergency & fee controls (typed confirmation + reason, audited) ─────────
const controlsSchema = z.object({
  transfers_paused: z.boolean().optional(),
  withdrawals_paused: z.boolean().optional(),
  payouts_enabled: z.boolean().optional(),
  withdrawal_fee_bps: z.number().int().min(0).max(1000).optional(),
  withdrawal_fee_flat: z.string().regex(/^\d{1,18}(\.\d{1,18})?$/).optional(),
  dual_approval_threshold: z.string().regex(/^\d{1,18}(\.\d{1,18})?$/).nullable().optional(),
  ...confirmFields("CHANGE FINANCIAL CONTROLS"),
}).strict();

router.get("/controls", limiter, requirePermission("payouts:read"), route(async (_req, res) => {
  const { data } = checked(await supabase.from("financial_controls").select("*").eq("id", 1).maybeSingle());
  res.json({ ok: true, controls: data });
}));

router.patch("/controls", limiter, requirePermission("payouts:emergency"), route(async (req, res) => {
  const { confirm: _c, reason, ...patch } = validate(controlsSchema, req.body);
  if (Object.keys(patch).length === 0) fail(400, "No changes supplied");
  if (patch.payouts_enabled === true && config.PAYOUT_SIGNER === "disabled" && config.NODE_ENV === "production") {
    fail(409, "Cannot enable payouts while no approved payout signer is configured");
  }
  const { data } = checked(await supabase.from("financial_controls").update({ ...patch, updated_by: req.user.id, updated_at: new Date().toISOString() }).eq("id", 1).select().maybeSingle());
  await recordAdminAudit(req.user.id, "financial_controls_update", { reason, metadata: patch });
  res.json({ ok: true, controls: data });
}));

export default router;
