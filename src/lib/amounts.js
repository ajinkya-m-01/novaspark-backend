// Exact fixed-point arithmetic for database numeric(36,18) values.
const SCALE = 10n ** 18n;

export function units(value) {
  if (value === null || value === undefined || value === "") return 0n;
  const str = String(value).trim();
  if (!str) return 0n;
  const neg = str.startsWith("-");
  const unsigned = neg ? str.slice(1) : str;
  const [whole, fraction = ""] = unsigned.split(".");
  const magnitude = BigInt(whole || "0") * SCALE + BigInt(fraction.padEnd(18, "0").slice(0, 18));
  return neg ? -magnitude : magnitude;
}

export function decimal(value, decimals = 18) {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const whole = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(18, "0").slice(0, decimals);
  const formatted = decimals > 0 ? `${whole}.${frac}` : `${whole}`;
  return neg && (whole > 0n || BigInt(frac || "0") > 0n) ? `-${formatted}` : formatted;
}

export function sumUnits(rows, field = "amount") {
  return (rows ?? []).reduce((total, row) => total + units(row?.[field]), 0n);
}

export function sum(rows, field = "amount", decimals = 18) {
  return decimal(sumUnits(rows, field), decimals);
}
