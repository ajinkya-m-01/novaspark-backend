import { Router } from "express";
import { z } from "zod";
import { supabase } from "../supabase.js";
import { config } from "../config.js";
import { route, validate, checked, fail, userLimiter, getUserBalance } from "../lib/user-panel.js";
import { requireIdempotencyKey } from "../lib/idempotency.js";
import { units, decimal } from "../lib/amounts.js";

// Coin conversion: internal ledger balance -> real on-chain tokens in a linked wallet.
// Only VERIFIED, REDEEMABLE (deposits + claimed rewards), FULLY BACKED balances can convert.
// Admin adjustments and anything else never become redeemable here, so no unbacked tokens are created.
const router = Router();
router.use(userLimiter(30, 60_000));

const schema = z.object({
  amount: z.string().regex(/^\d{1,18}(\.\d{1,18})?$/, "Invalid amount format"),
  walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address"),
}).strict();

const scalar = (r) => (Array.isArray(r) ? r[0] : r);

async function snapshot(userId) {
  const [balance, redeemable, ctrl, backing] = await Promise.all([
    getUserBalance(supabase, userId),
    supabase.rpc("user_redeemable", { uid: userId }).then(checked),
    supabase.from("financial_controls").select("withdrawals_paused,payouts_enabled,withdrawal_fee_bps,withdrawal_fee_flat").eq("id", 1).maybeSingle().then(checked),
    supabase.rpc("conversion_backing_check", { p_amount: "0", p_max_age_seconds: config.RESERVE_MAX_AGE_SECONDS }).then(checked),
  ]);
  const redeem = String(scalar(redeemable.data) ?? "0");
  const available = units(balance.available);
  const nonRedeemable = available > units(redeem) ? available - units(redeem) : 0n;
  return {
    ledgerAvailable: balance.available,
    ledgerHeld: balance.held,
    redeemable: redeem,
    nonRedeemable: decimal(nonRedeemable),
    backing: backing.data,
    controls: ctrl.data ?? {},
  };
}

router.get("/eligibility", route(async (req, res) => {
  const snap = await snapshot(req.user.id);
  const { data: wallets } = checked(await supabase.from("wallets").select("id,address,chain_id,is_primary").eq("user_id", req.user.id));
  res.json({
    ok: true,
    ...snap,
    wallets: wallets ?? [],
    limits: { min: config.WITHDRAWAL_MIN_AMOUNT, max: config.WITHDRAWAL_MAX_AMOUNT },
    fee: { bps: snap.controls.withdrawal_fee_bps ?? 0, flat: String(snap.controls.withdrawal_fee_flat ?? "0") },
    canConvert: !snap.controls.withdrawals_paused && units(snap.redeemable) > 0n,
    payoutsEnabled: Boolean(snap.controls.payouts_enabled),
    explanation: "Only deposits and claimed rewards are redeemable. Payouts also require the on-chain reserve to fully back all balances.",
  });
}));

router.post("/", route(async (req, res) => {
  const idem = requireIdempotencyKey(req);
  const body = validate(schema, req.body);
  const amount = units(body.amount);
  if (amount < units(config.WITHDRAWAL_MIN_AMOUNT) || amount > units(config.WITHDRAWAL_MAX_AMOUNT)) fail(400, "Amount is outside allowed limits");

  const { data: wallet } = checked(await supabase.from("wallets").select("id").eq("user_id", req.user.id).ilike("address", body.walletAddress).limit(1).maybeSingle());
  if (!wallet) fail(400, "Destination wallet must be linked to your account");

  const redeemable = String(scalar(checked(await supabase.rpc("user_redeemable", { uid: req.user.id })).data) ?? "0");
  if (amount > units(redeemable)) fail(409, "Amount exceeds your verified, redeemable balance");

  const { data: withdrawalId } = checked(await supabase.rpc("user_panel_withdrawal_create", {
    uid: req.user.id,
    payload: { amount: body.amount, symbol: "TOKEN", walletAddress: body.walletAddress, note: "Coin conversion", idempotencyKey: idem, minAmount: config.WITHDRAWAL_MIN_AMOUNT, maxAmount: config.WITHDRAWAL_MAX_AMOUNT },
  }));
  res.status(201).json({ ok: true, withdrawalId });
}));

export default router;
