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

const { isPrivateIp, safeFetch, validateUrl, guardedFetch, ssrfTransport, SsrfBlockedError } =
  await import("../services/agents/ssrf");

/**
 * The guard connects through `ssrfTransport.request` (node:http with the
 * socket pinned to the checked IP), not global fetch — fetch has no way to
 * choose the address it connects to. Tests stub that one seam.
 */
function stubTransport(impl: (...args: any[]) => any) {
  return vi.spyOn(ssrfTransport, "request").mockImplementation(impl as never);
}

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
    vi.restoreAllMocks();
  });

  it("returns the body and content type for a public page", async () => {
    dnsTable.set("example.com", [{ address: "93.184.216.34", family: 4 }]);
    stubTransport(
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
    const spy = stubTransport(vi.fn());

    const result = await safeFetch("http://169.254.169.254/latest/meta-data/");
    expect(result.ok).toBe(false);
    // The point of validation is that nothing leaves the process. A rejection
    // that still performed the request would be no protection at all.
    expect(spy).not.toHaveBeenCalled();
  });

  it("revalidates a redirect that points at an internal address", async () => {
    dnsTable.set("public.example", [{ address: "93.184.216.34", family: 4 }]);
    dnsTable.set("internal.example", [{ address: "10.0.0.5", family: 4 }]);

    const spy = stubTransport(async () =>
      new Response(null, { status: 302, headers: { location: "http://internal.example/admin" } }),
    );

    const result = await safeFetch("https://public.example/");
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/redirect rejected/i);
    // One hop attempted, and the second never sent.
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("follows a redirect to another public host", async () => {
    dnsTable.set("a.example", [{ address: "93.184.216.34", family: 4 }]);
    dnsTable.set("b.example", [{ address: "93.184.216.35", family: 4 }]);

    stubTransport(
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
    stubTransport(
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
    stubTransport(vi.fn(async () => new Response("nope", { status: 404 })));

    const result = await safeFetch("https://gone.example/");
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("404") });
  });

  it("refuses a body larger than the cap instead of buffering it", async () => {
    dnsTable.set("big.example", [{ address: "93.184.216.34", family: 4 }]);
    stubTransport(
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
    stubTransport(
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
// ── V1 hardening (D2): address forms, pinning, redirects ─────────

describe("isPrivateIp — address forms an attacker reaches for", () => {
  it("blocks CGNAT 100.64.0.0/10 and nothing next to it", () => {
    expect(isPrivateIp("100.64.0.1")).toBe(true);
    expect(isPrivateIp("100.100.100.200")).toBe(true); // Alibaba metadata
    expect(isPrivateIp("100.127.255.255")).toBe(true);
    expect(isPrivateIp("100.63.255.255")).toBe(false);
    expect(isPrivateIp("100.128.0.0")).toBe(false);
  });

  it("blocks all of 0.0.0.0/8, multicast and the reserved block", () => {
    expect(isPrivateIp("0.1.2.3")).toBe(true);
    expect(isPrivateIp("224.0.0.1")).toBe(true);
    expect(isPrivateIp("255.255.255.255")).toBe(true);
  });

  it("judges IPv4-mapped IPv6 by the IPv4 address inside it, in both spellings", () => {
    // `new URL("http://[::ffff:127.0.0.1]/")` serialises to [::ffff:7f00:1];
    // a check that only knew the dotted form let that straight through.
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("::ffff:7f00:1")).toBe(true);
    expect(isPrivateIp("::ffff:a9fe:a9fe")).toBe(true); // 169.254.169.254
    expect(isPrivateIp("0:0:0:0:0:ffff:0a00:0001")).toBe(true); // 10.0.0.1
    expect(isPrivateIp("::ffff:8.8.8.8")).toBe(false);
  });

  it("blocks IPv6 forms that tunnel to an internal IPv4 address", () => {
    expect(isPrivateIp("::")).toBe(true);
    expect(isPrivateIp("::127.0.0.1")).toBe(true); // IPv4-compatible
    expect(isPrivateIp("64:ff9b::7f00:1")).toBe(true); // NAT64 → 127.0.0.1
    expect(isPrivateIp("2002:a9fe:a9fe::1")).toBe(true); // 6to4 → 169.254.169.254
    expect(isPrivateIp("fd00:ec2::254")).toBe(true); // AWS IPv6 metadata (ULA)
    expect(isPrivateIp("fe80::1%eth0")).toBe(true);
    expect(isPrivateIp("ff02::1")).toBe(true);
  });

  it("lets ordinary public IPv6 through", () => {
    expect(isPrivateIp("2606:4700:4700::1111")).toBe(false);
    expect(isPrivateIp("64:ff9b::808:808")).toBe(false); // NAT64 → 8.8.8.8
  });

  it("fails closed on anything that is not an IP address", () => {
    expect(isPrivateIp("example.com")).toBe(true);
    expect(isPrivateIp("")).toBe(true);
  });
});

describe("validateUrl — URL spellings of internal addresses", () => {
  beforeEach(() => dnsTable.clear());

  it("rejects IPv4-mapped IPv6 literals", async () => {
    await expect(validateUrl("http://[::ffff:127.0.0.1]/")).resolves.toMatchObject({ ok: false });
    await expect(validateUrl("http://[::ffff:7f00:1]:8080/")).resolves.toMatchObject({ ok: false });
  });

  it("rejects numeric and hex IPv4 spellings of loopback", async () => {
    await expect(validateUrl("http://2130706433/")).resolves.toMatchObject({ ok: false });
    await expect(validateUrl("http://0x7f.1/")).resolves.toMatchObject({ ok: false });
  });

  it("rejects CGNAT literals and a trailing-dot localhost", async () => {
    await expect(validateUrl("http://100.64.1.1/")).resolves.toMatchObject({ ok: false });
    await expect(validateUrl("http://localhost./")).resolves.toMatchObject({ ok: false });
  });

  it("rejects a hostname whose DNS answer is an IPv4-mapped private address", async () => {
    dnsTable.set("mapped.example", [{ address: "::ffff:10.0.0.1", family: 6 }]);
    await expect(validateUrl("https://mapped.example/")).resolves.toMatchObject({ ok: false });
  });
});

describe("guardedFetch — pinning and redirects", () => {
  beforeEach(() => {
    dnsTable.clear();
    lookup.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("connects to the address it checked, and resolves DNS only once", async () => {
    // DNS rebinding: first answer public, every later answer internal. The
    // request must go to the first (checked) address and never ask again.
    dnsTable.set("rebind.example", [{ address: "127.0.0.1", family: 4 }]);
    lookup.mockImplementationOnce(async () => [{ address: "93.184.216.34", family: 4 }]);
    const spy = stubTransport(async () => new Response("ok", { status: 200 }));

    const res = await guardedFetch("https://rebind.example/data");
    expect(await res.text()).toBe("ok");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![2]).toBe("93.184.216.34");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("throws SsrfBlockedError for a private target and sends nothing", async () => {
    const spy = stubTransport(vi.fn());
    await expect(guardedFetch("http://[::ffff:a9fe:a9fe]/latest/meta-data/")).rejects.toBeInstanceOf(
      SsrfBlockedError,
    );
    await expect(guardedFetch("file:///etc/passwd")).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("follows at most 5 redirects", async () => {
    dnsTable.set("loop.example", [{ address: "93.184.216.34", family: 4 }]);
    const spy = stubTransport(
      async () => new Response(null, { status: 302, headers: { location: "/again" } }),
    );
    await expect(guardedFetch("https://loop.example/")).rejects.toThrow(/Too many redirects \(max 5\)/);
    expect(spy).toHaveBeenCalledTimes(6); // the request + 5 redirects
  });

  it("drops credentials when a redirect leaves the origin", async () => {
    dnsTable.set("a.example", [{ address: "93.184.216.34", family: 4 }]);
    dnsTable.set("b.example", [{ address: "93.184.216.35", family: 4 }]);
    const spy = stubTransport(async (url: URL) =>
      url.hostname === "a.example"
        ? new Response(null, { status: 307, headers: { location: "https://b.example/x" } })
        : new Response("done", { status: 200 }),
    );
    await guardedFetch("https://a.example/", { headers: { authorization: "Bearer secret" } });
    const second = spy.mock.calls[1]![1] as { headers: Headers };
    expect(second.headers.get("authorization")).toBeNull();
  });

  it("returns a redirect untouched with redirect: manual", async () => {
    dnsTable.set("a.example", [{ address: "93.184.216.34", family: 4 }]);
    const spy = stubTransport(
      async () => new Response(null, { status: 302, headers: { location: "http://10.0.0.1/" } }),
    );
    const res = await guardedFetch("https://a.example/", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("the real pinned transport", () => {
  it("connects to the pinned IP without consulting DNS, keeping the Host header", async () => {
    const http = await import("node:http");
    const seen: Array<{ host?: string; url?: string }> = [];
    const server = http.createServer((req, res) => {
      seen.push({ host: req.headers.host, url: req.url });
      res.end("pinned");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    lookup.mockClear();
    try {
      // "pinned.example" is not in the DNS table: any lookup would throw.
      const res = await ssrfTransport.request(
        new URL(`http://pinned.example:${port}/path?q=1`),
        { method: "GET", headers: new Headers() },
        "127.0.0.1",
        4,
      );
      expect(await res.text()).toBe("pinned");
      expect(seen).toEqual([{ host: `pinned.example:${port}`, url: "/path?q=1" }]);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
