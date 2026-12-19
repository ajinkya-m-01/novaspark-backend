import { randomUUID } from "node:crypto";
import { supabase as defaultClient } from "../supabase.js";
import { config } from "../config.js";
import { getSigner, runPayoutTick } from "../lib/payouts.js";
import { isTreasuryConfigured, observeTreasuryReserve, findReorgedEvents } from "../lib/blockchain.js";
import { accrueDailyLockedCoinGrowth } from "../lib/seven-level-service.js";

/** Records an independently observed treasury balance (the only accepted reserve evidence). */
export async function snapshotReserve({ supabase = defaultClient, observe = observeTreasuryReserve } = {}) {
  if (!isTreasuryConfigured()) return { skipped: "treasury_unconfigured" };
  const snap = await observe();
  const { error } = await supabase.from("reserve_snapshots").insert({ source: "treasury", ...snap });
  if (error) throw new Error(error.message);
  return snap;
}

/** Marks stored blockchain events whose block hash left the canonical chain as orphaned. */
export async function reconcileReorgs({ supabase = defaultClient, findReorged = findReorgedEvents, depth = 200 } = {}) {
  const { data: events, error } = await supabase
    .from("blockchain_events").select("id,block_number,block_hash,module,ref_id")
    .eq("status", "confirmed").order("block_number", { ascending: false }).limit(depth);
  if (error) throw new Error(error.message);
  if (!events?.length) return { checked: 0, orphaned: 0 };
  const orphanIds = await findReorged(events);
  for (const id of orphanIds) {
    await supabase.from("blockchain_events").update({ status: "orphaned" }).eq("id", id);
  }
  return { checked: events.length, orphaned: orphanIds.length, orphanIds };
}

export function startWorkers({ enabled = config.ENABLE_WORKERS, supabase = defaultClient, logger = console, intervalMs = 15_000, simulatedSend } = {}) {
  if (!enabled) return { stop() {} };
  const workerId = `worker-${randomUUID().slice(0, 8)}`;
  const signer = getSigner(config.PAYOUT_SIGNER, simulatedSend);
  let busy = false;
  let n = 0;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await runPayoutTick({ supabase, signer, workerId });
      if (n % 4 === 0) {
        await supabase.rpc("expire_stale_purchases");
        await snapshotReserve({ supabase }).catch((e) => logger.warn?.("reserve snapshot:", e.message));
        await reconcileReorgs({ supabase }).catch((e) => logger.warn?.("reorg reconcile:", e.message));
        await accrueDailyLockedCoinGrowth({ supabase }).catch((e) => logger.warn?.("7-level growth:", e.message));
      }
      n += 1;
    } catch (e) {
      logger.warn?.("worker tick error:", e?.message ?? e);
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), workerId, signerMode: signer.mode };
}
