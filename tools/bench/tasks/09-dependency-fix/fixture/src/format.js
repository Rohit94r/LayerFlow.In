import { pad } from "tiny-pad";

/** One fixed-width row: name left-aligned in 12, amount right-aligned in 8. */
export function formatRow(name, amount) {
  return pad(name, { length: 12, side: "right" }) + pad(String(amount), { length: 8, char: "." });
}
