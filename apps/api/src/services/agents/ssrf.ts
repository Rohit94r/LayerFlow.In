import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { logger } from "../../config/logger";

/**
 * SSRF (Server-Side Request Forgery) guard for every outbound request whose
 * URL comes from a user or a model: the agent `fetch_url` tool, the business
 * audits, and connected MCP servers (http/sse).
 *
 * The rules:
 *   - http and https only;
 *   - the hostname is resolved once and EVERY address is checked against the
 *     blocklist below (private, loopback, link-local incl. cloud metadata,
 *     CGNAT, 0.0.0.0/8, multicast/reserved, IPv6 ULA/link-local, and IPv6
 *     forms that embed an IPv4 address such as ::ffff:7f00:1);
 *   - the socket is then pinned to the address that was checked, so a DNS
 *     answer that changes between "check" and "connect" (rebinding) cannot
 *     steer the request somewhere else;
 *   - every redirect hop is checked the same way, at most 5 hops.
 *
 * The connection is made with node:http/https rather than global fetch,
 * because fetch has no hook to choose the address it connects to.
 */

export const MAX_SSRF_REDIRECTS = 5;

/** A URL refused by the guard. Distinct so callers can say "blocked", not "down". */
export class SsrfBlockedError extends Error {
  override name = "SsrfBlockedError";
}

// ── Address classification ─────────────────────────────────────

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // CGNAT (also Alibaba's metadata 100.100.100.200)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. 169.254.169.254 metadata
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

function isBlockedV4(n: number): boolean {
  return BLOCKED_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(n / size) === Math.floor(ipv4ToInt(base)! / size);
  });
}

/** Parse an IPv6 literal into its eight 16-bit groups, or null. */
function parseIPv6(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  // A dotted IPv4 tail (::ffff:127.0.0.1) becomes two hex groups.
  const lastColon = s.lastIndexOf(":");
  if (s.indexOf(".", lastColon) !== -1) {
    const v4 = ipv4ToInt(s.slice(lastColon + 1));
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) =>
    part === "" ? [] : part.split(":").map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if ([...head, ...tail].some(Number.isNaN)) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function isBlockedV6(g: number[]): boolean {
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // IPv4-mapped ::ffff:a.b.c.d — judged by the IPv4 address it carries.
  if (zero(0, 5) && g[5] === 0xffff) return isBlockedV4(g[6]! * 65536 + g[7]!);
  // ::/96: unspecified (::), loopback (::1) and the deprecated IPv4-compatible form.
  if (zero(0, 6)) return true;
  // NAT64 64:ff9b::/96 reaches the embedded IPv4 address; 64:ff9b:1::/48 is local-use.
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    return zero(2, 6) ? isBlockedV4(g[6]! * 65536 + g[7]!) : true;
  }
  // 6to4 2002::/16 embeds an IPv4 address in groups 1–2.
  if (g[0] === 0x2002) return isBlockedV4(g[1]! * 65536 + g[2]!);
  // Teredo 2001::/32 (obfuscated IPv4) and documentation 2001:db8::/32.
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true;
  // Discard-only 100::/64.
  if (g[0] === 0x100 && zero(1, 4)) return true;
  const first = g[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7 (incl. fd00:ec2::254)
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // site-local fec0::/10 (deprecated)
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

/**
 * Whether an address must never be reached by a user-supplied URL. Anything
 * that does not parse as an IP address is refused (fail closed).
 */
export function isPrivateIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const kind = isIP(bare);
  if (kind === 4) return isBlockedV4(ipv4ToInt(bare)!);
  if (kind === 6) {
    const groups = parseIPv6(bare);
    return groups === null || isBlockedV6(groups);
  }
  return true;
}

// ── URL validation ─────────────────────────────────────────────

export type ValidatedUrl = { ok: true; ip: string; family: 4 | 6; hostname: string; url: URL };

/**
 * TEST-ONLY. `E2E_SSRF_ALLOW_HOSTS=127.0.0.1:4399,...` exempts exactly those
 * host:port pairs from the private-address block so the native E2E stack can
 * monitor a local test server. Default off, exact match only (169.254.169.254
 * and every other private target stay refused), and the env schema refuses to
 * boot with it set when NODE_ENV=production; this function also ignores it.
 */
function e2eAllowedTarget(url: URL, hostname: string): ValidatedUrl | null {
  const raw = process.env.E2E_SSRF_ALLOW_HOSTS;
  if (!raw || process.env.NODE_ENV === "production") return null;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const allowed = raw.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(`${hostname}:${port}`)) return null;
  const kind = isIP(hostname);
  if (!kind) return null; // IP literals only: no DNS in the exemption
  return { ok: true, ip: hostname, family: kind as 4 | 6, hostname, url };
}

/**
 * Parse the URL, refuse non-http(s), resolve the hostname and refuse it if ANY
 * resolved address is blocked. On success returns the address to pin to.
 */
export async function validateUrl(
  urlString: string,
): Promise<ValidatedUrl | { ok: false; error: string }> {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    return { ok: false, error: `Invalid URL: "${urlString}"` };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      error: `Protocol "${url.protocol}" is not allowed — only http:// and https://`,
    };
  }

  // WHATWG URL already normalises odd IPv4 spellings (0x7f.1, 2130706433) to
  // dotted form and wraps IPv6 literals in brackets.
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!hostname) return { ok: false, error: `Invalid URL: "${urlString}"` };

  // Test-only escape hatch (see e2eAllowedTarget): lets the native E2E stack
  // point a Website Monitor at a throwaway local HTTP server.
  const e2e = e2eAllowedTarget(url, hostname);
  if (e2e) return e2e;

  // Refused by name: never ask a resolver what "localhost" means.
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return { ok: false, error: `Blocked request to private IP range: ${hostname}` };
  }

  const literal = isIP(hostname);
  if (literal) {
    if (isPrivateIp(hostname)) {
      return { ok: false, error: `Blocked request to private IP range: ${hostname}` };
    }
    return { ok: true, ip: hostname, family: literal as 4 | 6, hostname, url };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(hostname, { all: true, family: 0 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `DNS resolution failed for ${hostname}: ${message}` };
  }
  if (records.length === 0) {
    return { ok: false, error: `DNS resolution returned no records for: ${hostname}` };
  }
  // Every answer must be public. Checking only the first would let a mixed
  // answer (public + 169.254.169.254) through to whichever one connects.
  const blocked = records.map((r) => r.address).filter((addr) => isPrivateIp(addr));
  if (blocked.length > 0) {
    return {
      ok: false,
      error: `Blocked request to private IP range: ${blocked.join(", ")} (resolved from ${hostname})`,
    };
  }

  const pinned = records[0]!;
  return { ok: true, ip: pinned.address, family: pinned.family === 6 ? 6 : 4, hostname, url };
}

// ── Pinned transport ───────────────────────────────────────────

export interface PinnedRequestInit {
  method: string;
  headers: Headers;
  body?: Buffer | undefined;
  signal?: AbortSignal | null | undefined;
}

/**
 * One HTTP request whose socket connects to `ip`, whatever DNS now says about
 * the hostname. Host header and TLS SNI/certificate checks still use the
 * hostname, so https works exactly as it would through fetch.
 */
function pinnedRequest(
  url: URL,
  init: PinnedRequestInit,
  ip: string,
  family: 4 | 6,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = init.signal ?? undefined;
    const abortReason = () =>
      signal?.reason ?? new DOMException("This operation was aborted", "AbortError");
    if (signal?.aborted) {
      reject(abortReason());
      return;
    }

    const headers: Record<string, string> = {};
    init.headers.forEach((value, key) => {
      headers[key] = value;
    });
    headers["user-agent"] ??= "LayerFlow-Agent/1.0";
    headers["accept-encoding"] ??= "gzip, deflate, br";
    if (init.body) headers["content-length"] = String(init.body.length);

    const host = url.hostname.replace(/^\[|\]$/g, "");
    const options: https.RequestOptions = {
      protocol: url.protocol,
      hostname: host,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: init.method,
      headers,
      // No pooling: a reused socket could belong to an earlier resolution.
      agent: false,
      lookup: ((_hostname: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
        if (opts?.all) cb(null, [{ address: ip, family }]);
        else cb(null, ip, family);
      }) as unknown as https.RequestOptions["lookup"],
      ...(url.protocol === "https:" && !isIP(host) ? { servername: host } : {}),
    };

    const onAbort = () => req.destroy(abortReason());
    const req = (url.protocol === "https:" ? https : http).request(options, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 599) {
        res.destroy();
        reject(new Error(`Unexpected HTTP status ${status}`));
        return;
      }
      res.on("close", () => signal?.removeEventListener("abort", onAbort));

      const out = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const v of value) out.append(key, v);
        else out.set(key, value);
      }

      let stream: Readable = res;
      const encoding = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
      const decoder =
        encoding === "gzip" || encoding === "x-gzip"
          ? createGunzip()
          : encoding === "deflate"
            ? createInflate()
            : encoding === "br"
              ? createBrotliDecompress()
              : null;
      if (decoder) {
        res.on("error", (err) => decoder.destroy(err));
        stream = res.pipe(decoder);
        out.delete("content-encoding");
        out.delete("content-length");
      }

      const noBody = init.method === "HEAD" || status === 204 || status === 205 || status === 304;
      if (noBody) res.resume();
      resolve(
        new Response(noBody ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>), {
          status,
          statusText: res.statusMessage ?? "",
          headers: out,
        }),
      );
    });

    req.on("error", reject);
    signal?.addEventListener("abort", onAbort, { once: true });
    req.end(init.body);
  });
}

/**
 * The network layer behind the guard. An object so tests can replace the
 * socket with a stub; production code never touches it.
 */
export const ssrfTransport = { request: pinnedRequest };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function toBuffer(body: RequestInit["body"]): Promise<Buffer | undefined> {
  if (body == null) return undefined;
  if (typeof body === "string") return Buffer.from(body);
  return Buffer.from(await new Response(body).arrayBuffer());
}

/** Fetch from an already-validated first hop, re-validating every redirect. */
async function fetchFrom(
  first: ValidatedUrl,
  init: RequestInit = {},
  allowedHosts?: ReadonlySet<string>,
): Promise<Response> {
  const mode = init.redirect ?? "follow";
  let method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  let body = await toBuffer(init.body);
  let target = first;

  for (let hop = 0; ; hop++) {
    const response = await ssrfTransport.request(
      target.url,
      { method, headers, body, signal: init.signal },
      target.ip,
      target.family,
    );
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location || mode === "manual") {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    if (mode === "error") throw new SsrfBlockedError("Redirects are not allowed for this request");
    if (hop >= MAX_SSRF_REDIRECTS) {
      throw new SsrfBlockedError(`Too many redirects (max ${MAX_SSRF_REDIRECTS})`);
    }

    let next: URL;
    try {
      next = new URL(location, target.url);
    } catch {
      throw new SsrfBlockedError(`Redirect rejected: invalid Location "${location}"`);
    }
    if (allowedHosts && !allowedHosts.has(next.hostname.toLowerCase())) {
      throw new SsrfBlockedError(`Redirect rejected: ${next.hostname} is not an allowed host for this request`);
    }
    const checked = await validateUrl(next.href);
    if (!checked.ok) throw new SsrfBlockedError(`Redirect rejected: ${checked.error}`);

    // Same method/body rules as fetch: 303, and 301/302 after a POST, become GET.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      headers.delete("content-type");
      headers.delete("content-length");
    }
    // Credentials never follow a redirect to another origin.
    if (checked.url.origin !== target.url.origin) {
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("proxy-authorization");
    }
    target = checked;
  }
}

/**
 * A drop-in `fetch` for user-supplied URLs: validates, pins the resolved IP,
 * and re-checks every redirect. Throws SsrfBlockedError for a refused URL.
 * `redirect: "manual"` returns the 3xx untouched (the MCP SDK uses this and
 * calls back in for each hop, so each hop is still validated).
 */
export async function guardedFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const checked = await validateUrl(String(input));
  if (!checked.ok) throw new SsrfBlockedError(checked.error);
  return fetchFrom(checked, init);
}

export interface SafeRequestOptions {
  method?: "GET" | "HEAD" | "POST";
  headers?: Record<string, string>;
  /** A request body (POST only), sent as given. */
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  /**
   * Fixed-host tools (api.github.com, registry.npmjs.org, api.osv.dev) pass
   * their host here: the first URL and every redirect hop must be one of
   * them, on top of the private-network checks every request gets.
   */
  allowedHosts?: readonly string[];
  /** "error" refuses any redirect; default follows up to MAX_SSRF_REDIRECTS. */
  redirect?: "follow" | "error";
}

export type SafeResponse = {
  ok: true;
  status: number;
  statusText: string;
  headers: Headers;
  body: string;
  bytes: number;
  contentType: string;
  /** Time to the end of the body, in milliseconds. */
  elapsedMs: number;
};

/**
 * One HTTP request through the SSRF guard, with a timeout and a response size
 * cap. Unlike safeFetch it returns non-2xx responses too (status, headers and
 * the capped body), so callers can read rate-limit headers or record a 503.
 * Never throws: a refused or failed request is `{ ok: false, error }`.
 */
export async function safeRequest(
  urlString: string,
  options: SafeRequestOptions = {},
): Promise<SafeResponse | { ok: false; error: string; status?: number }> {
  const allowed = options.allowedHosts ? new Set(options.allowedHosts.map((h) => h.toLowerCase())) : undefined;
  if (allowed) {
    let host: string;
    try {
      host = new URL(urlString).hostname.toLowerCase();
    } catch {
      return { ok: false, error: `Invalid URL: "${urlString}"` };
    }
    if (!allowed.has(host)) return { ok: false, error: `${host} is not an allowed host for this request` };
  }
  const validated = await validateUrl(urlString);
  if (!validated.ok) return validated;

  const { timeoutMs = 15_000, maxBytes = 2 * 1024 * 1024 } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const response = await fetchFrom(
      validated,
      {
        method: options.method ?? "GET",
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
        redirect: options.redirect ?? "follow",
      },
      allowed,
    );

    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const contentLength = response.headers.get("content-length");
    if (contentLength && Number(contentLength) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, status: response.status, error: `Response too large: ${contentLength} bytes (max ${maxBytes})` };
    }

    let body = "";
    let total = 0;
    const reader = response.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel();
          return {
            ok: false,
            status: response.status,
            error: `Response exceeded ${maxBytes} bytes after reading ${total} bytes`,
          };
        }
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    }

    // The hostname only: a query string can carry a token.
    logger.info({ url: validated.hostname, status: response.status, bytes: total, contentType }, "safeRequest completed");
    return {
      ok: true,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body,
      bytes: total,
      contentType,
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, error: `Request timed out after ${timeoutMs}ms` };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch a URL safely — SSRF guard, timeout, and response size cap. Returns a
 * structured result instead of throwing; a non-2xx status is an error.
 */
export async function safeFetch(
  urlString: string,
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<{ ok: true; body: string; contentType: string } | { ok: false; error: string }> {
  const result = await safeRequest(urlString, options);
  if (!result.ok) return { ok: false, error: result.error };
  if (result.status < 200 || result.status > 299) {
    return { ok: false, error: `HTTP ${result.status} ${result.statusText}` };
  }
  return { ok: true, body: result.body, contentType: result.contentType };
}
