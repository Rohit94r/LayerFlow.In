import { AppError } from "../../middleware/app-error";

/** A Website Monitor checks at most this many URLs. */
export const MAX_MONITOR_URLS = 10;

/**
 * Canonical form of a permitted URL, used both when the list is saved and
 * when `website_check` is asked to fetch one, so the two always compare equal.
 * http/https only, no credentials, no fragment. Null when unusable.
 */
export function normalizeMonitorUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

/** Validate and normalise a permitted-URL list; 400 on anything unusable. */
export function cleanMonitorUrls(urls: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of urls ?? []) {
    const url = normalizeMonitorUrl(raw);
    if (!url) {
      throw new AppError(400, "invalid_monitor_url", `"${String(raw).slice(0, 200)}" is not an http(s) URL that can be monitored.`);
    }
    if (!out.includes(url)) out.push(url);
  }
  if (out.length > MAX_MONITOR_URLS) {
    throw new AppError(400, "too_many_monitor_urls", `A Website Monitor checks at most ${MAX_MONITOR_URLS} URLs.`);
  }
  return out;
}
