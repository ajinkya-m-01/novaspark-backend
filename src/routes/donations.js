import { Router } from "express";
import { z } from "zod";
import { supabase } from "../supabase.js";
import { config } from "../config.js";
import { route, validate, checked, empty, idParams, pagination, userLimiter } from "../lib/user-panel.js";
import { units } from "../lib/amounts.js";
import { isTokenConfigured, isTxHashAlreadyUsed, verifyTokenTransfer } from "../lib/blockchain.js";

const router = Router();
router.use(userLimiter(30, 60_000));

const BLOCKED_WRITE_MSG =
  "New donations are disabled until beneficiary rules and payment verification are confirmed";

const listDonationsSchema = z.object(pagination).strict();

const createDonationSchema = z
  .object({
    beneficiaryId: z.string().uuid("Invalid beneficiary ID"),
    amount: z
      .string()
      .regex(/^\d{1,18}(\.\d{1,18})?$/, "Invalid amount format")
      .refine((v) => units(v) > 0n, "Amount must be greater than 0"),
    currency: z.string().trim().min(1).max(20).default("TOKEN"),
    txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Invalid transaction hash").optional(),
    walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address").optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

router.get(
  "/beneficiaries",
  route(async (req, res) => {
    validate(empty, req.query);
    const { data: beneficiaries } = checked(
      await supabase
        .from("donation_beneficiaries")
        .select("id, name, description, wallet_address, created_at")
        .eq("is_active", true)
        .order("name", { ascending: true })
    );
    return res.json({ ok: true, beneficiaries: beneficiaries ?? [] });
  })
);

router.get(
  "/",
  route(async (req, res) => {
    const { page, limit } = validate(listDonationsSchema, req.query);
    const offset = (page - 1) * limit;
    const { data: donations, count } = checked(
      await supabase
        .from("donations")
        .select(
          "id, beneficiary_name, beneficiary_address, amount, currency, usd_value, payment_status, tx_hash, receipt_number, receipt_issued_at, note, created_at",
          { count: "exact" }
        )
        .eq("user_id", req.user.id)
        .order("created_at", { ascending: false })
        .range(offset, offset + limit - 1)
    );
    const total = count ?? 0;
    return res.json({
      ok: true,
      donations: donations ?? [],
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  })
);

router.post(
  "/",
  route(async (req, res) => {
    const { beneficiaryId, currency, txHash, walletAddress, note } = validate(createDonationSchema, req.body);

    if (!isTokenConfigured() || !txHash || !walletAddress) {
      return res.status(503).json({ error: BLOCKED_WRITE_MSG });
    }

    const [{ data: beneficiary }, { data: walletRow }, { data: dupDonation }] = await Promise.all([
      supabase
        .from("donation_beneficiaries")
        .select("id, name, wallet_address, is_active")
        .eq("id", beneficiaryId)
        .eq("is_active", true)
        .maybeSingle()
        .then(checked),
      supabase
        .from("wallets")
        .select("id")
        .eq("user_id", req.user.id)
        .ilike("address", walletAddress)
        .maybeSingle()
        .then(checked),
      supabase
        .from("donations")
        .select("id")
        .ilike("tx_hash", txHash)
        .maybeSingle()
        .then(checked),
    ]);

    if (!beneficiary || !beneficiary.wallet_address) {
      return res.status(404).json({ error: "Approved donation beneficiary not found" });
    }
    if (!walletRow) {
      return res.status(403).json({ error: "Wallet address is not linked to your account" });
    }
    if (dupDonation || (await isTxHashAlreadyUsed(supabase, txHash))) {
      return res.status(409).json({ error: "Donation transaction hash has already been recorded" });
    }

    const { amountFormatted, confirmations, receipt } = await verifyTokenTransfer({
      txHash,
      expectedSender: walletAddress,
      expectedRecipient: beneficiary.wallet_address,
    });

    if (units(amountFormatted) <= 0n) {
      return res.status(400).json({ error: "Verified donation amount must be greater than 0" });
    }

    const { data: pv } = checked(
      await supabase
        .from("payment_verifications")
        .insert({
          user_id: req.user.id,
          purpose: "donation",
          expected_amount: amountFormatted,
          received_amount: amountFormatted,
          currency,
          chain_id: config.CHAIN_ID,
          tx_hash: txHash.toLowerCase(),
          block_number: Number(receipt.blockNumber),
          confirmations,
          from_address: receipt.from.toLowerCase(),
          to_address: beneficiary.wallet_address.toLowerCase(),
          status: "verified",
          verified_at: new Date().toISOString(),
        })
        .select("id")
        .single()
    );

    const receiptNumber = `DON-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${txHash.slice(2, 10).toUpperCase()}`;
    const nowIso = new Date().toISOString();

    const { data: donation, error: donErr } = await supabase
      .from("donations")
      .insert({
        user_id: req.user.id,
        beneficiary_name: beneficiary.name,
        beneficiary_address: beneficiary.wallet_address.toLowerCase(),
        amount: amountFormatted,
        currency,
        payment_status: "verified",
        payment_verification_id: pv.id,
        tx_hash: txHash.toLowerCase(),
        receipt_number: receiptNumber,
        receipt_issued_at: nowIso,
        note: note ?? null,
      })
      .select("*")
      .single();

    if (donErr) {
      if (donErr.code === "23505") {
        return res.status(409).json({ error: "Donation transaction hash has already been recorded" });
      }
      throw donErr;
    }

    await supabase.from("notifications").insert({
      user_id: req.user.id,
      title: "Donation verified",
      message: `Thank you! Your donation of ${amountFormatted} ${currency} to ${beneficiary.name} is verified. Receipt: ${receiptNumber}`,
      type: "transaction",
      link: "/donations",
      link_type: "internal",
    });

    return res.status(201).json({ ok: true, donation });
  })
);

router.get(
  "/:id/receipt",
  route(async (req, res) => {
    const { id } = validate(idParams, req.params);
    const { data: donation } = checked(
      await supabase
        .from("donations")
        .select(
          "id, user_id, beneficiary_name, beneficiary_address, amount, currency, usd_value, payment_status, tx_hash, receipt_number, receipt_issued_at, note, created_at"
        )
        .eq("id", id)
        .eq("user_id", req.user.id)
        .maybeSingle()
    );
    if (!donation) {
      return res.status(404).json({ error: "Donation record not found" });
    }
    return res.json({ ok: true, receipt: donation });
  })
);

export default router;
