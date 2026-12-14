// Exact (BigInt, 18-decimal) linear vesting maths — mirrors SQL `vesting_vested_amount`.
import { units, decimal } from "./amounts.js";

/**
 * @param {{total_amount:string,released_amount?:string,start_time:string|Date,cliff_seconds:number|string,duration_seconds:number|string,status?:string}} s
 * @param {Date} at
 */
export function vestedAmount(s, at = new Date()) {
  const total = units(s.total_amount);
  const startMs = new Date(s.start_time).getTime();
  const cliff = BigInt(s.cliff_seconds ?? 0);
  const duration = BigInt(s.duration_seconds);
  if (duration <= 0n) throw new Error("Vesting duration must be positive");
  const elapsedMs = BigInt(Math.max(0, at.getTime() - startMs));
  const elapsed = elapsedMs / 1000n; // whole seconds (floor), as in SQL trunc(elapsed)
  if (at.getTime() < startMs || elapsed < cliff) return 0n;
  if (elapsed >= duration) return total;
  return (total * elapsed) / duration; // BigInt division floors => never over-releases
}

export function claimableAmount(s, at = new Date()) {
  if (s.status && s.status !== "active") return 0n;
  const vested = vestedAmount(s, at);
  const released = units(s.released_amount ?? "0");
  return vested > released ? vested - released : 0n;
}

export function vestingView(s, at = new Date()) {
  return {
    vested: decimal(vestedAmount(s, at)),
    claimable: decimal(claimableAmount(s, at)),
    released: decimal(units(s.released_amount ?? "0")),
    total: decimal(units(s.total_amount)),
    cliffEndsAt: new Date(new Date(s.start_time).getTime() + Number(s.cliff_seconds ?? 0) * 1000).toISOString(),
    endsAt: new Date(new Date(s.start_time).getTime() + Number(s.duration_seconds) * 1000).toISOString(),
  };
}
