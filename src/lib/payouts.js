// Withdrawal payout worker core. Pure orchestration: every state change goes through atomic SQL RPCs,
// so the worker is idempotent and safe to run on several instances (jobs are leased with SKIP LOCKED).
//
// REAL SIGNING IS DISABLED BY DEFAULT. The default signer refuses to send anything. A production
// signer must be backed by approved custody (HSM/MPC/multisig) and MUST honour `idempotencyKey`
// (same key => same on-chain transaction), otherwise a crash between send and record could double-pay.
import { units, decimal } from "./amounts.js";
import { verifyTokenTransfer } from "./blockchain.js";
import { config } from "../config.js";

const MAX_CHAIN_FAILURES = 3;

export class PayoutError extends Error {
  constructor(message, { fatal = false, retryDelayS = 60 } = {}) {
    super(message);
    this.fatal = fatal;
    this.retryDelayS = retryDelayS;
  }
}

export class DisabledSigner {
  mode = "disabled";
  async send() {
    throw new PayoutError("Payout signing is disabled: secure custody infrastructure is not configured", { fatal: false, retryDelayS: 3600 });
  }
}

/** Local/test only. Never selectable when NODE_ENV=production. */
export class SimulatedSigner {
  mode = "simulated";
  constructor(sendFn) {
    this.sendFn = sendFn;
    this.sent = new Map();
  }
  async send({ idempotencyKey, to, amountWei }) {
    if (config.NODE_ENV === "production") throw new PayoutError("Simulated signer is not allowed in production", { fatal: true });
    if (this.sent.has(idempotencyKey)) return this.sent.get(idempotencyKey);
    const hash = await this.sendFn({ to, amountWei, idempotencyKey });
    this.sent.set(idempotencyKey, hash);
    return hash;
  }
}

export function getSigner(mode = config.PAYOUT_SIGNER, simulatedSend) {
  if (mode === "simulated" && config.NODE_ENV !== "production" && simulatedSend) return new SimulatedSigner(simulatedSend);
  return new DisabledSigner();
}

const rpcData = async (supabase, fn, args) => {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
  return data;
};

/**
 * Processes one leased `withdrawal_payout` job. Throws PayoutError to request retry/dead-letter.
 * Returns a result object stored on the job.
 */
export async function processPayoutJob({ supabase, job, signer, verify = verifyTokenTransfer, workerId = "worker" }) {
  const wid = job.payload?.withdrawal_id;
  if (!wid) throw new PayoutError("Job payload missing withdrawal_id", { fatal: true });

  const { data: w, error } = await supabase.from("withdrawal_requests").select("*").eq("id", wid).maybeSingle();
  if (error) throw new PayoutError(`Failed to load withdrawal: ${error.message}`);
  if (!w) throw new PayoutError("Withdrawal not found", { fatal: true });
  if (w.status === "processed") return { skipped: "already_processed", tx_hash: w.tx_hash };
  if (!["approved", "submitted"].includes(w.status)) return { skipped: `status_${w.status}` };

  const net = units(w.amount) - units(w.fee_amount ?? 0);
  if (net <= 0n) throw new PayoutError("Net payout is not positive", { fatal: true });

  let txHash = w.tx_hash;
  if (w.status === "approved") {
    // Re-verify controls and independently-sourced backing immediately before funds could move.
    const { data: ctrl } = await supabase.from("financial_controls").select("withdrawals_paused,payouts_enabled").eq("id", 1).maybeSingle();
    if (!ctrl?.payouts_enabled) throw new PayoutError("Payouts are not enabled", { retryDelayS: 900 });
    if (ctrl.withdrawals_paused) throw new PayoutError("Withdrawals are paused", { retryDelayS: 900 });
    const backing = await rpcData(supabase, "conversion_backing_check", { p_amount: decimal(units(w.amount)), p_max_age_seconds: config.RESERVE_MAX_AGE_SECONDS });
    if (!backing?.ok) throw new PayoutError(`Funds not verified as backed: ${backing?.reason ?? "unknown"}`, { retryDelayS: 300 });

    txHash = await signer.send({ idempotencyKey: `withdrawal:${w.id}`, to: w.wallet_address, amountWei: net });
    await rpcData(supabase, "withdrawal_mark_submitted", { p_wid: w.id, p_tx_hash: txHash, p_actor: null });
  }

  try {
    const verified = await verify({ txHash, expectedRecipient: w.wallet_address, expectedSender: config.TREASURY_WALLET_ADDRESS || undefined });
    if (units(verified.amountFormatted) !== net) {
      await rpcData(supabase, "withdrawal_fail_payout", { p_wid: w.id, p_reason: "On-chain amount does not match the expected net payout", p_actor: null, p_release: false });
      throw new PayoutError("Settlement amount mismatch", { fatal: true });
    }
    await rpcData(supabase, "withdrawal_settle", {
      p_wid: w.id, p_tx_hash: txHash, p_block: Number(verified.receipt.blockNumber), p_confirmations: verified.confirmations, p_actor: null,
    });
    return { settled: true, tx_hash: txHash, confirmations: verified.confirmations };
  } catch (err) {
    if (err instanceof PayoutError) throw err;
    if (err.code === "PENDING" || err.status === 409) throw new PayoutError(err.message, { retryDelayS: 20 });
    if (err.code === "REVERTED" || err.status === 400) {
      const release = (w.payout_attempts ?? 1) >= MAX_CHAIN_FAILURES;
      await rpcData(supabase, "withdrawal_fail_payout", { p_wid: w.id, p_reason: err.message, p_actor: null, p_release: release });
      throw new PayoutError(release ? "Payout failed permanently; hold released to user" : err.message, { fatal: release, retryDelayS: 120 });
    }
    throw new PayoutError(err.message ?? "Unknown verification error", { retryDelayS: 60 });
  }
}

/** Runs one worker tick: claims at most one job, executes it, and records the outcome. */
export async function runPayoutTick({ supabase, signer, workerId, verify }) {
  const { data: ctrl } = await supabase.from("financial_controls").select("withdrawals_paused,payouts_enabled").eq("id", 1).maybeSingle();
  if (!ctrl?.payouts_enabled || ctrl.withdrawals_paused) return { idle: true, reason: "payouts_disabled" };

  const job = await rpcData(supabase, "claim_next_job", { p_worker: workerId, p_types: ["withdrawal_payout"], p_lease_seconds: 120 });
  if (!job || !job.id) return { idle: true };
  try {
    const result = await processPayoutJob({ supabase, job, signer, verify, workerId });
    await rpcData(supabase, "complete_job", { p_job_id: job.id, p_worker: workerId, p_result: result });
    return { jobId: job.id, ok: true, result };
  } catch (err) {
    const fatal = err instanceof PayoutError ? err.fatal : false;
    await rpcData(supabase, "fail_job", {
      p_job_id: job.id, p_worker: workerId, p_error: String(err.message).slice(0, 400),
      p_retry_delay_s: err instanceof PayoutError ? err.retryDelayS : 60, p_fatal: fatal,
    });
    return { jobId: job.id, ok: false, error: err.message, fatal };
  }
}
