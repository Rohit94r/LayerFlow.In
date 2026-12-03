/** Money helpers: API uses integer micro-dollars ($1 = 1_000_000). */

export const MICRO = 1_000_000;

export function microToUsd(micro: number): number {
  return micro / MICRO;
}

export function usdToMicro(usd: number): number {
  return Math.round(usd * MICRO);
}

export function formatUsd(amount: number, digits = 2): string {
  return `$${amount.toFixed(digits)}`;
}

export function formatMicroAsUsd(micro: number, digits = 2): string {
  return formatUsd(microToUsd(micro), digits);
}

/**
 * Parse a dollar amount typed by a person ("0.30", "$1,000", " 2 ") into
 * integer micro-dollars. Returns null for anything that is not a finite,
 * non-negative number — never NaN, never a float.
 */
export function parseUsdToMicro(input: string): number | null {
  const cleaned = input.trim().replace(/^\$/, "").replace(/,/g, "").trim();
  if (!/^(\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) return null;
  const micro = Math.round(n * MICRO);
  return Number.isSafeInteger(micro) ? micro : null;
}

/** Micro-dollars as an editable dollar string without the "$" ("0.3", "12.5"). */
export function microToUsdInput(micro: number): string {
  return String(Number((micro / MICRO).toFixed(6)));
}

/**
 * Micro-dollars as a price label that keeps sub-cent precision when it
 * matters: 300_000 → "$0.30", 6_000 → "$0.006", 15_000_000 → "$15.00".
 */
export function formatMicroPrecise(micro: number): string {
  const fixed = (micro / MICRO).toFixed(6);
  const [whole, frac = ""] = fixed.split(".");
  return `$${whole}.${frac.replace(/0+$/, "").padEnd(2, "0")}`;
}
