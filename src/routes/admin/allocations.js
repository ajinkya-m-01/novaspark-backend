import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { route, validate, checked, fail, idParams, pagination } from "../../lib/user-panel.js";
import { requireIdempotencyKey } from "../../lib/idempotency.js";
import { adminLimiter, recordAdminAudit, requirePermission } from "./_helpers.js";
import { vestingView } from "../../lib/vesting.js";

const router = Router();
const limiter = adminLimiter(60);
const CATEGORIES = ["presale", "reward_reserve", "liquidity", "team", "marketing", "treasury", "advisors"];
const AMOUNT = z.string().regex(/^\d{1,8}(\.\d{1,18})?$/, "Invalid amount");
const ADDRESS = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address");

router.get("/", limiter, requirePermission("allocations:read"), route(async (_req, res) => {
  const [{ data: rows }, { data: supply }] = await Promise.all([
    supabase.from("token_allocations").select("*").order("category").then(checked),
    supabase.rpc("token_supply_reconciliation").then(checked),
  ]);
  res.json({ ok: true, allocations: rows ?? [], supply });
}));

router.get("/supply", limiter, requirePermission("allocations:read"), route(async (_req, res) => {
  const { data } = checked(await supabase.rpc("token_supply_reconciliation"));
  res.json({ ok: true, supply: data });
}));

// Approving an allocation needs an approval reference (board/legal minute) — nothing is invented here.
const setSchema = z.object({ tokenAmount: AMOUNT, walletAddress: ADDRESS.optional(), approvalRef: z.string().trim().min(3).max(200), notes: z.string().trim().max(500).optional() }).strict();
router.put("/:category", limiter, requirePermission("allocations:manage"), route(async (req, res) => {
  const category = validate(z.object({ category: z.enum(CATEGORIES) }), req.params).category;
  const b = validate(setSchema, req.body);
  const { data } = checked(await supabase.rpc("admin_set_token_allocation", {
    p_admin: req.user.id, p_category: category, p_token_amount: b.tokenAmount, p_wallet: b.walletAddress ?? null, p_approval_ref: b.approvalRef, p_notes: b.notes ?? null,
  }));
  await recordAdminAudit(req.user.id, "allocation_approve", { reason: b.approvalRef, metadata: { category, tokenAmount: b.tokenAmount } });
  res.json({ ok: true, allocation: data });
}));

// ── Vesting schedules ───────────────────────────────────────────────────────
const createSchema = z.object({
  allocationCategory: z.enum(CATEGORIES),
  beneficiaryWallet: ADDRESS,
  beneficiaryUserId: z.string().uuid().optional(),
  label: z.string().trim().max(100).optional(),
  totalAmount: AMOUNT,
  startTime: z.string().datetime(),
  cliffSeconds: z.number().int().min(0),
  durationSeconds: z.number().int().min(1),
}).strict().refine((v) => v.cliffSeconds <= v.durationSeconds, { message: "Cliff cannot exceed duration", path: ["cliffSeconds"] });

router.get("/vesting", limiter, requirePermission("allocations:read"), route(async (req, res) => {
  const { page, limit } = validate(z.object({ ...pagination }), req.query);
  const { data, count } = checked(await supabase.from("vesting_schedules").select("*, token_allocations(category,label)", { count: "exact" }).order("created_at", { ascending: false }).range((page - 1) * limit, page * limit - 1));
  const now = new Date();
  res.json({ ok: true, schedules: (data ?? []).map((s) => ({ ...s, ...vestingView(s, now) })), total: count ?? 0, page, totalPages: Math.ceil((count ?? 0) / limit) });
}));

router.post("/vesting", limiter, requirePermission("allocations:manage"), route(async (req, res) => {
  const b = validate(createSchema, req.body);
  const { data: a } = checked(await supabase.from("token_allocations").select("id,status").eq("category", b.allocationCategory).maybeSingle());
  if (!a) fail(404, "Allocation not found");
  const { data } = checked(await supabase.from("vesting_schedules").insert({
    allocation_id: a.id, beneficiary_wallet: b.beneficiaryWallet, beneficiary_user_id: b.beneficiaryUserId ?? null, label: b.label ?? null,
    total_amount: b.totalAmount, start_time: b.startTime, cliff_seconds: b.cliffSeconds, duration_seconds: b.durationSeconds, status: "draft", created_by: req.user.id,
  }).select().single());
  await recordAdminAudit(req.user.id, "vesting_create", { metadata: { schedule_id: data?.id, category: b.allocationCategory } });
  res.status(201).json({ ok: true, schedule: data });
}));

// Activation requires an explicit approval reference; the DB trigger enforces allocation limits.
router.post("/vesting/:id/activate", limiter, requirePermission("allocations:manage"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { approvalRef } = validate(z.object({ approvalRef: z.string().trim().min(3).max(200) }).strict(), req.body);
  const { data } = checked(await supabase.from("vesting_schedules").update({ status: "active", approval_ref: approvalRef }).eq("id", id).eq("status", "draft").select().maybeSingle());
  if (!data) fail(409, "Only draft schedules can be activated");
  await recordAdminAudit(req.user.id, "vesting_activate", { reason: approvalRef, metadata: { schedule_id: id } });
  res.json({ ok: true, schedule: data });
}));

router.post("/vesting/:id/status", limiter, requirePermission("allocations:manage"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { status, reason } = validate(z.object({ status: z.enum(["active", "paused"]), reason: z.string().trim().min(10).max(300) }).strict(), req.body);
  const from = status === "paused" ? "active" : "paused";
  const { data } = checked(await supabase.from("vesting_schedules").update({ status }).eq("id", id).eq("status", from).select().maybeSingle());
  if (!data) fail(409, `Schedule is not ${from}`);
  await recordAdminAudit(req.user.id, `vesting_${status}`, { reason, metadata: { schedule_id: id } });
  res.json({ ok: true, schedule: data });
}));

const releaseSchema = z.object({ amount: AMOUNT, txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional() }).strict();
router.post("/vesting/:id/release", limiter, requirePermission("allocations:manage"), route(async (req, res) => {
  const idem = requireIdempotencyKey(req);
  const { id } = validate(idParams, req.params);
  const b = validate(releaseSchema, req.body);
  const { data } = checked(await supabase.rpc("admin_record_vesting_release", { p_schedule_id: id, p_amount: b.amount, p_tx_hash: b.txHash ?? null, p_idem: idem, p_actor: req.user.id }));
  await recordAdminAudit(req.user.id, "vesting_release", { metadata: { schedule_id: id, amount: b.amount } });
  res.json({ ok: true, schedule: data });
}));

router.get("/vesting/:id/events", limiter, requirePermission("allocations:read"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data } = checked(await supabase.from("vesting_release_events").select("*").eq("schedule_id", id).order("created_at", { ascending: false }));
  res.json({ ok: true, events: data ?? [] });
}));

export default router;
