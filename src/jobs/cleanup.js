import { supabase } from "../supabase.js";

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Deletes expired email_otps and auth_nonces via the idempotent SQL RPC.
 * Safe to run concurrently across multiple backend instances.
 */
export async function runCleanup({ supabaseClient = supabase, logger = console } = {}) {
  const { data, error } = await supabaseClient.rpc("cleanup_expired_tokens");
  if (error) {
    logger.warn?.("Cleanup job error:", error.message);
    return { ok: false, error: error.message };
  }
  return { ok: true, ...(data ?? {}) };
}

/**
 * Starts the optional hourly in-process cleanup timer.
 * Does nothing when `enabled` is false (e.g. when using pg_cron in Supabase).
 */
export function startCleanupJob({
  enabled = false,
  intervalMs = DEFAULT_INTERVAL_MS,
  supabaseClient = supabase,
  logger = console,
} = {}) {
  if (!enabled) {
    return { stop() {} };
  }

  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await runCleanup({ supabaseClient, logger });
    } catch (err) {
      logger.warn?.("Cleanup job unexpected error:", err?.message ?? err);
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === "function") timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
