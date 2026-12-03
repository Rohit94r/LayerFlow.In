import { computeLateFee } from "./lib/fees.js";

export function invoiceTotal(invoice, today = new Date()) {
  const daysLate = Math.floor((today - new Date(invoice.dueDate)) / 86_400_000);
  return invoice.amountCents + computeLateFee(invoice.amountCents, daysLate);
}
