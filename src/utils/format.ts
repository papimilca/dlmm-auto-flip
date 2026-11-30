import { Decimal } from "decimal.js";

/**
 * Format a raw on-chain amount (integer string) as a human-readable decimal
 * string, e.g. raw "1500000000" with 9 decimals → "1.5". Trailing zero
 * fractions are trimmed; large amounts are cut to 6 fraction digits to keep
 * notifications readable (raw value stays in the logs).
 */
export function formatAmount(raw: string, decimals: number): string {
  if (raw === "n/a" || decimals < 0) return raw;
  const value = new Decimal(raw).div(new Decimal(10).pow(decimals));
  // Keep leading-significant fraction digits: cap fraction length only when
  // it exceeds 6 digits AFTER the first non-zero fraction digit.
  const fixed = value.toFixed(Math.max(decimals, 0));
  const trimmed = trimZeros(fixed);
  const [int, frac = ""] = trimmed.split(".");
  const firstSig = frac.search(/[1-9]/);
  if (firstSig === -1) return int || "0";
  const keep = Math.min(frac.length, firstSig + 1 + 5);
  return trimZeros(`${int}.${frac.slice(0, keep)}`);
}

function trimZeros(s: string): string {
  if (!s.includes(".")) return s;
  return s.replace(/0+$/, "").replace(/\.$/, "");
}
