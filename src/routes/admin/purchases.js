import { Router } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { config } from "../../config.js";
import { route, validate, checked, fail, idParams, pagination } from "../../lib/user-panel.js";
import { adminLimiter, recordAdminAudit, requirePermission, sanitizeSearch } from "./_helpers.js";
import { confirmFields } from "./_confirm.js";
import { simulationAllowed } from "../presale.js";
import { isTokenConfigured, verifyTokenTransfer, verifyErc20Transfer } from "../../lib/blockchain.js";
import { units } from "../../lib/amounts.js";

const router = Router();
const limiter = adminLimiter(60);
const TX = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Invalid transaction hash");
const ADDRESS = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const listSchema = z.object({
  ...pagination,
  status: z.enum(["pending", "payment_verified", "delivered", "delivery_failed", "failed", "cancelled", "expired"]).optional(),
  search: z.string().trim().max(100).optional(),
});

const settingsSchema = z.object({
  pricing_approved: z.boolean().optional(),
  allocation_approved: z.boolean().optional(),
  compliance_approved: z.boolean().optional(),
  payment_approved: z.boolean().optional(),
  purchases_enabled: z.boolean().optional(),
  payment_symbol: z.string().trim().min(1).max(10).optional(),
  payment_chain_id: z.number().int().positive().optional(),
  payment_receiver: ADDRESS.nullable().optional(),
  purchase_expiry_minutes: z.number().int().min(5).max(1440).optional(),
  test_mode: z.boolean().optional(),
}).strict();

router.get("/settings", limiter, requirePermission("presale:read"), route(async (_req, res) => {
  const { data } = checked(await supabase.from("presale_settings").select("*").eq("id", 1).maybeSingle());
  res.json({ ok: true, settings: data, simulationAllowed: simulationAllowed(), paymentTokenConfigured: Boolean(config.PAYMENT_TOKEN_ADDRESS) });
}));

router.patch("/settings", limiter, requirePermission("presale:manage"), route(async (req, res) => {
  const { reason, ...rest } = req.body ?? {};
  const patch = validate(settingsSchema, rest);
  if (typeof reason !== "string" || reason.trim().length < 10) fail(400, "A reason of at least 10 characters is required");
  if (patch.test_mode === false && config.NODE_ENV !== "production") { /* allowed */ }
  if (Object.keys(patch).length === 0) fail(400, "No changes supplied");
  const { data } = checked(await supabase.from("presale_settings").update({ ...patch, updated_by: req.user.id, updated_at: new Date().toISOString() }).eq("id", 1).select().maybeSingle());
  await recordAdminAudit(req.user.id, "presale_settings_update", { reason, metadata: patch });
  res.json({ ok: true, settings: data });
}));

// Emergency suspension: needs typed confirmation + reason (additional verification).
const suspendSchema = z.object({ suspended: z.boolean(), ...confirmFields("SUSPEND PRESALE") }).strict();
const resumeSchema = z.object({ suspended: z.literal(false), ...confirmFields("RESUME PRESALE") }).strict();
router.post("/suspension", limiter, requirePermission("presale:emergency"), route(async (req, res) => {
  const body = req.body?.suspended === false ? validate(resumeSchema, req.body) : validate(suspendSchema, req.body);
  const { data } = checked(await supabase.from("presale_settings").update({ suspended: body.suspended, updated_by: req.user.id, updated_at: new Date().toISOString() }).eq("id", 1).select().maybeSingle());
  await recordAdminAudit(req.user.id, body.suspended ? "presale_suspend" : "presale_resume", { reason: body.reason });
  res.json({ ok: true, settings: data });
}));

router.get("/", limiter, requirePermission("presale:read"), route(async (req, res) => {
  const { page, limit, status, search } = validate(listSchema, req.query);
  let q = supabase.from("token_purchases").select("*, profiles!token_purchases_user_id_fkey(display_name,email,unique_user_id)", { count: "exact" })
    .order("created_at", { ascending: false }).range((page - 1) * limit, page * limit - 1);
  if (status) q = q.eq("status", status);
  const s = sanitizeSearch(search);
  if (s) q = q.or(`wallet_address.ilike.%${s}%,payment_tx_hash.ilike.%${s}%,delivery_tx_hash.ilike.%${s}%`);
  const { data, count } = checked(await q);
  res.json({ ok: true, purchases: data ?? [], total: count ?? 0, page, totalPages: Math.ceil((count ?? 0) / limit) });
}));

router.get("/:id", limiter, requirePermission("presale:read"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data } = checked(await supabase.from("token_purchases").select("*, profiles!token_purchases_user_id_fkey(display_name,email,unique_user_id)").eq("id", id).maybeSingle());
  if (!data) fail(404, "Purchase not found");
  const events = checked(await supabase.from("financial_events").select("*").eq("module", "presale").eq("ref_id", id).order("created_at")).data ?? [];
  res.json({ ok: true, purchase: data, events });
}));

// Admin verification of a payment (real chain read, or simulated in test mode only).
const verifySchema = z.object({ txHash: TX.optional(), simulated: z.boolean().optional() }).strict();
router.post("/:id/verify-payment", limiter, requirePermission("presale:manage"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const body = validate(verifySchema, req.body ?? {});
  const { data: p } = checked(await supabase.from("token_purchases").select("*").eq("id", id).maybeSingle());
  if (!p) fail(404, "Purchase not found");
  let txHash, paid, simulated = false;
  if (body.simulated) {
    if (!simulationAllowed()) fail(403, "Simulated payments are disabled");
    simulated = true;
    txHash = "0x" + crypto.createHash("sha256").update(`simulated-payment:${p.id}`).digest("hex");
    paid = p.payment_amount;
  } else {
    if (!body.txHash) fail(400, "txHash is required");
    const { data: s } = checked(await supabase.from("presale_settings").select("payment_receiver").eq("id", 1).maybeSingle());
    const v = await verifyErc20Transfer({ txHash: body.txHash, tokenAddress: config.PAYMENT_TOKEN_ADDRESS, expectedSender: p.wallet_address, expectedRecipient: s?.payment_receiver });
    txHash = body.txHash.toLowerCase();
    paid = v.amountFormatted;
  }
  const { data } = checked(await supabase.rpc("verify_token_purchase_payment", { p_purchase_id: id, p_tx_hash: txHash, p_paid_amount: paid, p_actor: req.user.id, p_simulated: simulated }));
  await recordAdminAudit(req.user.id, "purchase_verify_payment", { targetUserId: p.user_id, metadata: { purchase_id: id, simulated } });
  res.json({ ok: true, purchase: data });
}));

// Token delivery tracking: delivery must be an on-chain Transfer of the platform token to the buyer.
const deliverSchema = z.object({ txHash: TX, simulated: z.boolean().optional() }).strict();
router.post("/:id/deliver", limiter, requirePermission("presale:manage"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const body = validate(deliverSchema, req.body);
  const { data: p } = checked(await supabase.from("token_purchases").select("*").eq("id", id).maybeSingle());
  if (!p) fail(404, "Purchase not found");
  if (body.simulated) {
    if (!simulationAllowed()) fail(403, "Simulated delivery is disabled");
  } else if (isTokenConfigured()) {
    const v = await verifyTokenTransfer({ txHash: body.txHash, expectedRecipient: p.wallet_address });
    if (units(v.amountFormatted) < units(p.token_amount)) fail(400, "Delivered amount is lower than the purchased amount");
  } else {
    fail(503, "On-chain token verification must be configured before delivery can be recorded");
  }
  const { data } = checked(await supabase.rpc("mark_purchase_delivered", { p_purchase_id: id, p_tx_hash: body.txHash.toLowerCase(), p_actor: req.user.id }));
  await recordAdminAudit(req.user.id, "purchase_deliver", { targetUserId: p.user_id, metadata: { purchase_id: id, tx_hash: body.txHash } });
  res.json({ ok: true, purchase: data });
}));

const failSchema = z.object({ reason: z.string().trim().min(10).max(500), status: z.enum(["failed", "delivery_failed"]).default("failed") }).strict();
router.post("/:id/fail", limiter, requirePermission("presale:manage"), route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const body = validate(failSchema, req.body);
  const { data } = checked(await supabase.rpc("fail_token_purchase", { p_purchase_id: id, p_reason: body.reason, p_actor: req.user.id, p_new_status: body.status }));
  await recordAdminAudit(req.user.id, "purchase_fail", { reason: body.reason, metadata: { purchase_id: id, status: body.status } });
  res.json({ ok: true, purchase: data });
}));

export default router;
