export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.priceCents * item.qty, 0);
}

export function applyDiscount(cents, code) {
  const c = String(code ?? "").trim().toUpperCase();
  if (c === "SAVE10") return Math.round(cents * 0.9);
  if (c === "FLAT500") return Math.max(0, cents - 500);
  return cents;
}

export function total(items, code) {
  return applyDiscount(subtotal(items), code);
}
