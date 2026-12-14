import { Router } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { supabase } from "../supabase.js";
import { config } from "../config.js";
import { route, validate, checked, fail, idParams, pagination, userLimiter } from "../lib/user-panel.js";
import { requireIdempotencyKey } from "../lib/idempotency.js";
import { verifyErc20Transfer } from "../lib/blockchain.js";
import { units } from "../lib/amounts.js";

const router = Router();
router.use(userLimiter(60, 60_000));

const AMOUNT = z.string().regex(/^\d{1,18}(\.\d{1,18})?$/, "Invalid amount format");
const ADDRESS = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address");
const TX = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Invalid transaction hash");

const purchaseSchema = z.object({ roundId: z.string().uuid(), tokenAmount: AMOUNT, walletAddress: ADDRESS }).strict();
const verifySchema = z.object({ txHash: TX.optional(), simulated: z.boolean().optional() }).strict();
const listSchema = z.object({
  ...pagination,
  status: z.enum(["pending", "payment_verified", "delivered", "delivery_failed", "failed", "cancelled", "expired"]).optional(),
}).strict();

export const simulationAllowed = () => config.SIMULATED_PAYMENTS && config.NODE_ENV !== "production";

/** Public-safe presale readiness. Missing approvals are listed so the UI can explain why it is disabled. */
export function describeReadiness(s) {
  const missing = [];
  if (!s?.pricing_approved) missing.push("pricing");
  if (!s?.allocation_approved) missing.push("allocation");
  if (!s?.compliance_approved) missing.push("compliance");
  if (!s?.payment_approved) missing.push("payment");
  if (!s?.purchases_enabled) missing.push("purchases_switch");
  return { open: missing.length === 0 && !s?.suspended, suspended: Boolean(s?.suspended), missing };
}

router.get("/", route(async (req, res) => {
  const [{ data: s }, { data: rounds }] = await Promise.all([
    supabase.from("presale_settings").select("*").eq("id", 1).maybeSingle().then(checked),
    supabase.from("presale_rounds").select("id,round_number,name,price_usd,hard_cap,sold,reserved,min_per_wallet,max_per_wallet,start_time,end_time,status").order("round_number").then(checked),
  ]);
  const readiness = describeReadiness(s);
  res.json({
    ok: true,
    readiness,
    paymentSymbol: s?.payment_symbol ?? "USDT",
    paymentChainId: s?.payment_chain_id ?? config.CHAIN_ID,
    paymentReceiver: readiness.open ? s?.payment_receiver ?? null : null,
    testMode: Boolean(s?.test_mode),
    simulationAvailable: Boolean(s?.test_mode) && simulationAllowed(),
    rounds: rounds ?? [],
  });
}));

router.get("/purchases", route(async (req, res) => {
  const { page, limit, status } = validate(listSchema, req.query);
  let q = supabase.from("token_purchases").select("*", { count: "exact" }).eq("user_id", req.user.id)
    .order("created_at", { ascending: false }).range((page - 1) * limit, page * limit - 1);
  if (status) q = q.eq("status", status);
  const { data, count } = checked(await q);
  res.json({ ok: true, purchases: data ?? [], total: count ?? 0, page, totalPages: Math.ceil((count ?? 0) / limit) });
}));

router.post("/purchases", route(async (req, res) => {
  const idem = requireIdempotencyKey(req);
  const body = validate(purchaseSchema, req.body);
  if (units(body.tokenAmount) <= 0n) fail(400, "Amount must be greater than zero");
  const { data } = checked(await supabase.rpc("create_token_purchase", {
    p_user_id: req.user.id, p_round_id: body.roundId, p_token_amount: body.tokenAmount, p_wallet: body.walletAddress, p_idem: idem,
  }));
  res.status(201).json({ ok: true, purchase: data });
}));

async function ownedPurchase(userId, id) {
  const { data } = checked(await supabase.from("token_purchases").select("*").eq("id", id).eq("user_id", userId).maybeSingle());
  if (!data) fail(404, "Purchase not found");
  return data;
}

router.delete("/purchases/:id", route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const p = await ownedPurchase(req.user.id, id);
  if (p.status !== "pending") fail(409, "Only pending purchases can be cancelled");
  const { data } = checked(await supabase.rpc("fail_token_purchase", { p_purchase_id: id, p_reason: "Cancelled by user", p_actor: req.user.id, p_new_status: "cancelled" }));
  res.json({ ok: true, purchase: data });
}));

/**
 * Verifies the buyer's payment. Real mode reads the payment-token Transfer event on-chain
 * (confirmation depth enforced). Simulated mode only works in non-production with test_mode on.
 */
router.post("/purchases/:id/verify-payment", route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const body = validate(verifySchema, req.body ?? {});
  const p = await ownedPurchase(req.user.id, id);

  let txHash;
  let paid;
  let simulated = false;
  if (body.simulated) {
    if (!simulationAllowed()) fail(403, "Simulated payments are disabled");
    simulated = true;
    txHash = "0x" + crypto.createHash("sha256").update(`simulated-payment:${p.id}`).digest("hex");
    paid = p.payment_amount;
  } else {
    if (!body.txHash) fail(400, "txHash is required");
    const { data: s } = checked(await supabase.from("presale_settings").select("payment_receiver,payment_approved").eq("id", 1).maybeSingle());
    if (!s?.payment_approved || !s?.payment_receiver) fail(503, "Payment configuration is not approved");
    let v;
    try {
      v = await verifyErc20Transfer({
        txHash: body.txHash, tokenAddress: config.PAYMENT_TOKEN_ADDRESS,
        expectedSender: p.wallet_address, expectedRecipient: s.payment_receiver,
      });
    } catch (e) {
      if (e.code === "PENDING") return res.status(202).json({ ok: true, pending: true, message: e.message });
      throw e;
    }
    txHash = body.txHash.toLowerCase();
    paid = v.amountFormatted;
  }
  const { data } = checked(await supabase.rpc("verify_token_purchase_payment", {
    p_purchase_id: id, p_tx_hash: txHash, p_paid_amount: paid, p_actor: req.user.id, p_simulated: simulated,
  }));
  res.json({ ok: true, purchase: data });
}));

export default router;
