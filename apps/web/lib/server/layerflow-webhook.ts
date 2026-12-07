import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verify the `X-LayerFlow-Signature` header: HMAC-SHA256 of the raw request
 * body keyed with LAYERFLOW_SECRET. Accepts `sha256=<hex>` or bare `<hex>`.
 */
export function verifyLayerflowSignature(
  rawBody: string,
  header: string | null,
  secret: string | undefined,
): boolean {
  if (!secret || !header) return false;
  const got = header.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(got)) return false;
  const want = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(Buffer.from(got, "hex"), want);
}

/** Only same-site paths may be revalidated; never trust a path from the payload blindly. */
export function safeBlogPaths(slug: unknown): string[] {
  const paths = ["/blog"];
  if (typeof slug === "string" && /^[a-z0-9][a-z0-9-]{0,200}$/i.test(slug)) {
    paths.push(`/blog/${slug}`);
  }
  return paths;
}
