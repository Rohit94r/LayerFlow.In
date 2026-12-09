/**
 * Aentazo's content.published webhook may carry only the slug/title ("content
 * stays in Aentazo"). Fetch the full article from its public API in that case.
 * Needs AENTAZO_API_URL and AENTAZO_API_KEY (scope content:read).
 */
export async function fetchAentazoArticle(slug: string): Promise<Record<string, unknown> | null> {
  const api = (process.env.AENTAZO_API_URL || process.env.LAYERFLOW_API_URL || "").trim().replace(/\/$/, "");
  const key = (process.env.AENTAZO_API_KEY || process.env.LAYERFLOW_API_KEY || "").trim();
  if (!api || !key || !/^[a-z0-9][a-z0-9-]{0,200}$/i.test(slug)) return null;
  try {
    const res = await fetch(`${api}/api/public/v1/content/${encodeURIComponent(slug)}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.error(`[aentazo] fetch ${slug} failed: ${res.status}`);
      return null;
    }
    const json = (await res.json()) as Record<string, unknown>;
    const inner = json.item ?? json.content ?? json.data;
    return inner && typeof inner === "object" ? (inner as Record<string, unknown>) : json;
  } catch (err) {
    console.error("[aentazo] fetch error:", err instanceof Error ? err.message : err);
    return null;
  }
}
