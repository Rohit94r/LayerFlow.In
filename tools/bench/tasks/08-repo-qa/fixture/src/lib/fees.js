import { config } from "../config.js";
import { LATE_FEE_BPS_PER_DAY, MAX_LATE_FEE_RATIO } from "./rates.js";

/** @deprecated flat fee from v1; nothing calls it any more. */
export function legacyLateFee(amountCents, daysLate) {
  return daysLate > 0 ? Math.round(amountCents * 0.01 * daysLate) : 0;
}

/** Late fee in cents after the grace period, capped at 25% of the amount. */
export function computeLateFee(amountCents, daysLate) {
  const billable = Math.max(0, daysLate - config.graceDays);
  const fee = amountCents * (LATE_FEE_BPS_PER_DAY / 10_000) * billable;
  return Math.round(Math.min(fee, amountCents * MAX_LATE_FEE_RATIO));
}
