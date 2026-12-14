import { Router } from "express";
import { z } from "zod";
import { parseUnits } from "viem";
import { supabase } from "../supabase.js";
import { config } from "../config.js";
import { route, validate, checked, fail, idParams, pagination, userLimiter } from "../lib/user-panel.js";
import { requireIdempotencyKey } from "../lib/idempotency.js";
import { getOnChainTokenBalance, estimateTokenTransfer, isTokenConfigured, verifyTokenTransfer } from "../lib/blockchain.js";
import { units } from "../lib/amounts.js";

const router = Router();
router.use(userLimiter(60, 60_000));

const ADDRESS = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address");
const AMOUNT = z.string().regex(/^\d{1,18}(\.\d{1,18})?$/, "Invalid amount format");
const ZERO = "0x0000000000000000000000000000000000000000";

const prepareSchema = z.object({ from: ADDRESS, to: ADDRESS, amount: AMOUNT }).strict();
const submitSchema = prepareSchema.extend({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), gasEstimate: z.string().regex(/^\d{1,30}$/).optional() }).strict();
const listSchema = z.object({ ...pagination, status: z.enum(["submitted", "confirmed", "failed"]).optional() }).strict();

const explorerUrl = (hash) => `${config.EXPLORER_BASE_URL.replace(/\/$/, "")}/tx/${hash}`;
const withExplorer = (t) => (t ? { ...t, explorerUrl: explorerUrl(t.tx_hash) } : t);

async function assertOwnedWallet(userId, address) {
  const { data } = checked(await supabase.from("wallets").select("id,chain_id").eq("user_id", userId).ilike("address", address).limit(1).maybeSingle());
  if (!data) fail(400, "Sender wallet is not linked to your account");
  return data;
}

function assertValidRecipient({ from, to }) {
  if (to.toLowerCase() === ZERO) fail(400, "Cannot send to the zero address");
  if (to.toLowerCase() === from.toLowerCase()) fail(400, "Sender and recipient must differ");
  if (config.TOKEN_CONTRACT_ADDRESS && to.toLowerCase() === config.TOKEN_CONTRACT_ADDRESS.toLowerCase()) {
    fail(400, "Cannot send tokens to the token contract itself");
  }
}

router.get("/config", route(async (_req, res) => {
  const { data: ctrl } = await supabase.from("financial_controls").select("transfers_paused").eq("id", 1).maybeSingle();
  res.json({
    ok: true,
    configured: isTokenConfigured(),
    chainId: config.CHAIN_ID,
    tokenAddress: config.TOKEN_CONTRACT_ADDRESS || null,
    confirmationsRequired: config.CONFIRMATIONS_REQUIRED,
    explorerBaseUrl: config.EXPLORER_BASE_URL,
    paused: Boolean(ctrl?.transfers_paused),
  });
}));

/** Verified on-chain balance for one of the caller's linked wallets (never trusts the client). */
router.get("/balance", route(async (req, res) => {
  const { address } = validate(z.object({ address: ADDRESS }).strict(), req.query);
  await assertOwnedWallet(req.user.id, address);
  const b = await getOnChainTokenBalance(address);
  res.json({ ok: true, address, balance: b.balance, blockNumber: Number(b.blockNumber), chainId: config.CHAIN_ID });
}));

router.post("/prepare", route(async (req, res) => {
  const body = validate(prepareSchema, req.body);
  assertValidRecipient(body);
  if (units(body.amount) <= 0n) fail(400, "Amount must be greater than zero");
  await assertOwnedWallet(req.user.id, body.from);
  const { data: ctrl } = await supabase.from("financial_controls").select("transfers_paused").eq("id", 1).maybeSingle();
  if (ctrl?.transfers_paused) fail(503, "Transfers are temporarily paused by administrator");

  const bal = await getOnChainTokenBalance(body.from);
  const wei = parseUnits(body.amount, 18);
  if (bal.raw < wei) fail(400, "Insufficient on-chain token balance");
  let gas = null;
  try {
    const e = await estimateTokenTransfer({ from: body.from, to: body.to, amountWei: wei });
    gas = { gas: e.gas.toString(), gasPrice: e.gasPrice.toString(), fee: e.fee, feeWei: e.feeWei.toString() };
  } catch (e) {
    gas = { error: "Gas estimation failed; the transfer may revert" };
  }
  res.json({ ok: true, chainId: config.CHAIN_ID, tokenAddress: config.TOKEN_CONTRACT_ADDRESS, balance: bal.balance, estimate: gas });
}));

/** Records a transfer the wallet already broadcast, then verifies its receipt. */
router.post("/", route(async (req, res) => {
  const idem = requireIdempotencyKey(req);
  const body = validate(submitSchema, req.body);
  assertValidRecipient(body);
  await assertOwnedWallet(req.user.id, body.from);
  const { data: t } = checked(await supabase.rpc("record_token_transfer", {
    p_user_id: req.user.id, p_from: body.from, p_to: body.to, p_amount: body.amount, p_chain_id: config.CHAIN_ID,
    p_tx_hash: body.txHash, p_gas: body.gasEstimate ?? null, p_idem: idem,
  }));
  const result = await settleIfConfirmed(t);
  res.status(201).json({ ok: true, transfer: withExplorer(result) });
}));

async function settleIfConfirmed(t) {
  if (t.status !== "submitted") return t;
  try {
    const v = await verifyTokenTransfer({ txHash: t.tx_hash, expectedSender: t.from_address, expectedRecipient: t.to_address });
    if (units(v.amountFormatted) !== units(t.amount)) {
      return checked(await supabase.rpc("settle_token_transfer", { p_transfer_id: t.id, p_success: false, p_block: null, p_block_hash: null, p_confirmations: 0, p_reason: "On-chain amount does not match" })).data;
    }
    return checked(await supabase.rpc("settle_token_transfer", {
      p_transfer_id: t.id, p_success: true, p_block: Number(v.receipt.blockNumber), p_block_hash: v.receipt.blockHash, p_confirmations: v.confirmations, p_reason: null,
    })).data;
  } catch (e) {
    if (e.code === "PENDING" || e.status === 503) return t; // still confirming / not configured: stays "submitted"
    if (e.code === "REVERTED" || e.status === 400 || e.status === 403) {
      return checked(await supabase.rpc("settle_token_transfer", { p_transfer_id: t.id, p_success: false, p_block: null, p_block_hash: null, p_confirmations: 0, p_reason: e.message })).data;
    }
    throw e;
  }
}

router.post("/:id/verify", route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data: t } = checked(await supabase.from("token_transfers").select("*").eq("id", id).eq("user_id", req.user.id).maybeSingle());
  if (!t) fail(404, "Transfer not found");
  res.json({ ok: true, transfer: withExplorer(await settleIfConfirmed(t)) });
}));

router.get("/", route(async (req, res) => {
  const { page, limit, status } = validate(listSchema, req.query);
  let q = supabase.from("token_transfers").select("*", { count: "exact" }).eq("user_id", req.user.id)
    .order("created_at", { ascending: false }).range((page - 1) * limit, page * limit - 1);
  if (status) q = q.eq("status", status);
  const { data, count } = checked(await q);
  res.json({ ok: true, transfers: (data ?? []).map(withExplorer), total: count ?? 0, page, totalPages: Math.ceil((count ?? 0) / limit) });
}));

export default router;
