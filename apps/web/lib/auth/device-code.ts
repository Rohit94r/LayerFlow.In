/**
 * Normalise a device code the way people type it (lower case, spaces, no dash)
 * into the terminal's `XXXX-XXXX` form. Partial input is left alone.
 */
export function normalizeUserCode(raw: string): string {
  const compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return compact.length === 8 ? `${compact.slice(0, 4)}-${compact.slice(4)}` : compact;
}
