export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.priceCents * item.qty, 0);
}

export function applyDiscount(cents, code) {
  if (code === "SAVE10") return Math.round(cents * 0.9);
  if (code === "FLAT500") return cents - 500;
  return cents;
}

export function total(items, code) {
  return applyDiscount(subtotal(items), code);
}
