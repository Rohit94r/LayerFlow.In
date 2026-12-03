/**
 * Where to send someone after they sign in, sign up or verify their email.
 *
 * Only same-origin paths are allowed (no `//evil.com`, no backslashes, no
 * control characters, no absolute URLs). The query string and hash are KEPT:
 * a team invite arrives as `/team?invite=<token>`, and the previous check —
 * a character allow-list without `?` or `=` — silently dropped it, so the
 * invitee landed on /home and the invitation was never accepted.
 */
export function safeNextPath(raw: string | null | undefined, fallback = "/home"): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return fallback;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return fallback;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return fallback;
  const base = "http://next.invalid";
  try {
    const url = new URL(raw, base);
    if (url.origin !== base) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

/** Build an auth-page href that carries `next` along (omitted when it is the default). */
export function withNext(path: string, next: string | null | undefined, defaultNext = "/home"): string {
  const safe = safeNextPath(next, defaultNext);
  if (safe === defaultNext) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}next=${encodeURIComponent(safe)}`;
}
