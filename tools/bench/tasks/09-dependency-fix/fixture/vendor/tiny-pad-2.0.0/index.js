/** pad("7", { length: 3, char: "0" }) === "007"; side "right" pads after. */
export function pad(str, { length, char = " ", side = "left" } = {}) {
  const s = String(str);
  if (s.length >= length) return s;
  const fill = char.repeat(length - s.length);
  return side === "right" ? s + fill : fill + s;
}
