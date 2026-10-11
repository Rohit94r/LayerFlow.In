/**
 * SSRF protection — tested against the module that actually runs.
 *
 * This suite previously pointed at `services/security/ssrf`, a duplicate of
 * `services/agents/ssrf` that nothing in production imports. It looked like
 * the guardrails were covered; the fetch path used by `fetch_url` and every
 * agent tool was not tested at all.
 *
 * The live module is the harder one, so the tests have to be harder too:
 *
 *   - It resolves DNS and rejects a public hostname that points at a private
 *     address. That is the DNS-rebinding defence, and it only exists here.
 *   - It revalidates every redirect hop, because a public URL that 302s to
 *     127.0.0.1 is the same attack one hop later.
 *   - It bounds response size and timeout so a hostile endpoint cannot pin a
 *     worker open.
 *
 * DNS is mocked rather than reached. A test that depends on a live resolver
 * is a test that fails when the network is down and proves nothing about the
 * logic under test.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── DNS mock ─────────────────────────────────────────────────────
//
// Keyed by hostname. A miss throws, which is what a real NXDOMAIN does —
// that path matters too, so it must not silently succeed.

const dnsTable = new Map<string, Array<{ address: string; family: number }>>();

// The module imports this with a dynamic `import()` and then calls
// `dns.lookup(...)` — the NAMED export. Node's real module also carries a
// `default`, and an ESM interop namespace has both, so the mock must too.
const lookup = vi.fn(async (hostname: string) => {
  const rows = dnsTable.get(hostname);
  if (!rows) {
    throw new Error(`getaddrinfo ENOTFOUND ${hostname}`);
  }
  return rows;
});

vi.mock("node:dns/promises", () => ({
  lookup,
  default: { lookup },
}));

const { isPrivateIp, safeFetch, validateUrl } = await import(
  "../services/agents/ssrf"
);

// ── isPrivateIp ──────────────────────────────────────────────────

describe("isPrivateIp", () => {
  it("blocks the RFC1918 ranges", () => {
    expect(isPrivateIp("10.0.0.1")).toBe(true);
    expect(isPrivateIp("10.255.255.255")).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("172.20.10.5")).toBe(true);
    expect(isPrivateIp("172.31.255.255")).toBe(true);
    expect(isPrivateIp("192.168.1.1")).toBe(true);
  });

  it("blocks loopback and link-local, including the cloud metadata address", () => {
    // 169.254.169.254 is the single most valuable SSRF target on any cloud
    // host: it hands out credentials to anything that can reach it.
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
    expect(isPrivateIp("0.0.0.0")).toBe(true);
  });

  it("does not block the public addresses just above each range", () => {
    // Off-by-one here would silently break every crawl of a real site.
    expect(isPrivateIp("172.15.255.255")).toBe(false);
    expect(isPrivateIp("172.32.0.1")).toBe(false);
    expect(isPrivateIp("9.255.255.255")).toBe(false);
    expect(isPrivateIp("11.0.0.0")).toBe(false);
    expect(isPrivateIp("193.168.0.1")).toBe(false);
    expect(isPrivateIp("8.8.8.8")).toBe(false);
  });

  it("blocks IPv6 loopback and unique-local", () => {
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("fc00::1")).toBe(true);
    expect(isPrivateIp("fe80::1")).toBe(true);
  });
});

// ── validateUrl ──────────────────────────────────────────────────

describe("validateUrl", () => {
  beforeEach(() => dnsTable.clear());

  it("rejects non-HTTP(S) schemes", async () => {
    await expect(validateUrl("file:///etc/passwd")).resolves.toMatchObject({ ok: false });
    await expect(validateUrl("ftp://files.example.com/f")).resolves.toMatchObject({
      ok: false,
    });
    await expect(validateUrl("gopher://example.com/")).resolves.toMatchObject({ ok: false });
  });

  it("rejects malformed input", async () => {
    await expect(validateUrl("not-a-url")).resolves.toMatchObject({
      ok: false,
      error: /Invalid URL/i,
    });
  });

  it("rejects loopback hostnames without touching DNS", async () => {
    // `localhost` must be refused by name. If it fell through to DNS it would
    // depend on the resolver's answer, which is exactly what an attacker
    // controls on a self-hosted instance.
    await expect(validateUrl("http://localhost:8080/api")).resolves.toMatchObject({
      ok: false,
    });
    await expect(validateUrl("http://foo.localhost/")).resolves.toMatchObject({ ok: false });
  });

  it("rejects private IP literals", async () => {
    await expect(validateUrl("http://127.0.0.1:3000/")).resolves.toMatchObject({ ok: false });
    await expect(validateUrl("http://10.0.0.1/secret")).resolves.toMatchObject({ ok: false });
    await expect(validateUrl("http://192.168.1.1/admin")).resolves.toMatchObject({ ok: false });
    await expect(validateUrl("http://169.254.169.254/latest/meta-data/")).resolves.toMatchObject({
      ok: false,
    });
  });

  it("rejects IPv6 loopback literal", async () => {
    await expect(validateUrl("http://[::1]:8080/")).resolves.toMatchObject({ ok: false });
  });

  it("accepts a public hostname and reports the resolved address", async () => {
    dnsTable.set("example.com", [{ address: "93.184.216.34", family: 4 }]);
    const result = await validateUrl("https://example.com/pricing");
    expect(result).toMatchObject({ ok: true, ip: "93.184.216.34", hostname: "example.com" });
  });

  // ── the defence that only the live module has ──

  it("rejects a public hostname that resolves to a private address", async () => {
    // The attack: register a domain, point it at 127.0.0.1, and hand the
    // agent that domain. Any check that only inspects the hostname string
    // passes it straight through.
    dnsTable.set("totally-legit.example", [{ address: "127.0.0.1", family: 4 }]);
    const result = await validateUrl("http://totally-legit.example/admin");
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/private IP range/i);
  });

  it("rejects when only ONE of several resolved addresses is private", async () => {
    // DNS returns a mix. Taking addresses[0] and checking it alone would pass
    // this, and the fetch would still be free to connect to the private one.
    dnsTable.set("split-horizon.example", [
      { address: "93.184.216.34", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ]);
    await expect(validateUrl("http://split-horizon.example/")).resolves.toMatchObject({
      ok: false,
    });
  });

  it("fails closed when DNS cannot resolve", async () => {
    // An unresolvable name is refused, not waved through. Failing open here
    // turns every transient DNS blip into an SSRF bypass.
    await expect(validateUrl("http://does-not-exist.invalid/")).resolves.toMatchObject({
      ok: false,
      error: /DNS resolution failed/i,
    });
  });

  it("fails closed when DNS returns nothing", async () => {
    dnsTable.set("empty.example", []);
    await expect(validateUrl("http://empty.example/")).resolves.toMatchObject({ ok: false });
  });
});

// ── safeFetch ────────────────────────────────────────────────────

describe("safeFetch", () => {
  beforeEach(() => {
    dnsTable.clear();
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the body and content type for a public page", async () => {
    dnsTable.set("example.com", [{ address: "93.184.216.34", family: 4 }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("<html><title>Example</title></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );

    const result = await safeFetch("https://example.com/");
    expect(result).toMatchObject({ ok: true, contentType: "text/html" });
    expect((result as { body: string }).body).toContain("<title>Example</title>");
  });

  it("refuses to fetch a private target without issuing a request", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);

    const result = await safeFetch("http://169.254.169.254/latest/meta-data/");
    expect(result.ok).toBe(false);
    // The point of validation is that nothing leaves the process. A rejection
    // that still performed the request would be no protection at all.
    expect(spy).not.toHaveBeenCalled();
  });

  it("revalidates a redirect that points at an internal address", async () => {
    dnsTable.set("public.example", [{ address: "93.184.216.34", family: 4 }]);
    dnsTable.set("internal.example", [{ address: "10.0.0.5", family: 4 }]);

    const spy = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: "http://internal.example/admin" } }),
    );
    vi.stubGlobal("fetch", spy);

    const result = await safeFetch("https://public.example/");
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/redirect rejected/i);
    // One hop attempted, and the second never sent.
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("follows a redirect to another public host", async () => {
    dnsTable.set("a.example", [{ address: "93.184.216.34", family: 4 }]);
    dnsTable.set("b.example", [{ address: "93.184.216.35", family: 4 }]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("b.example")
          ? new Response("arrived", { status: 200 })
          : new Response(null, { status: 301, headers: { location: "https://b.example/final" } }),
      ),
    );

    const result = await safeFetch("https://a.example/");
    expect(result).toMatchObject({ ok: true, body: "arrived" });
  });

  it("stops after too many redirects", async () => {
    // An unbounded redirect chain is a denial-of-service on the worker pool.
    dnsTable.set("loop.example", [{ address: "93.184.216.34", family: 4 }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, { status: 302, headers: { location: "https://loop.example/next" } }),
      ),
    );

    const result = await safeFetch("https://loop.example/");
    expect(result.ok).toBe(false);
  });

  it("reports an HTTP error status", async () => {
    dnsTable.set("gone.example", [{ address: "93.184.216.34", family: 4 }]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));

    const result = await safeFetch("https://gone.example/");
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("404") });
  });

  it("refuses a body larger than the cap instead of buffering it", async () => {
    dnsTable.set("big.example", [{ address: "93.184.216.34", family: 4 }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("x", {
            status: 200,
            headers: { "content-length": String(50 * 1024 * 1024) },
          }),
      ),
    );

    const result = await safeFetch("https://big.example/", { maxBytes: 1024 });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("too large") });
  });

  it("gives up on a host that never responds", async () => {
    dnsTable.set("hang.example", [{ address: "93.184.216.34", family: 4 }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_res, rej) => {
            init.signal?.addEventListener("abort", () => rej(new Error("aborted")));
          }),
      ),
    );

    const result = await safeFetch("https://hang.example/", { timeoutMs: 20 });
    expect(result.ok).toBe(false);
  });
});