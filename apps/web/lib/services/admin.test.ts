import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClientError } from "@/lib/api/client";
import { adminService } from "./admin";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const settings = {
  globalDailyCapMicro: 20_000_000,
  globalMonthlyCapMicro: 300_000_000,
  planMonthlyCapMicro: { free: 500_000, pro: 5_000_000, max: 10_000_000, team: 10_000_000 },
  trialCreditMicro: 250_000,
  aiPaused: false,
  agentsPaused: false,
  freeTokensPerDay: 250_000,
  requireEmailVerification: true,
};

describe("adminService", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetch(...responses: Response[]) {
    const fn = vi.fn();
    for (const r of responses) fn.mockResolvedValueOnce(r);
    globalThis.fetch = fn;
    return fn;
  }

  it("parses the provider list with the contract schema", async () => {
    mockFetch(
      json({
        providers: [
          {
            provider: "deepseek",
            label: "DeepSeek",
            source: "db",
            enabled: true,
            baseUrl: null,
            keyHint: "a1b2",
            notice: null,
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const res = await adminService.listProviders();
    expect(res.providers[0].keyHint).toBe("a1b2");
  });

  it("rejects a provider list that does not match the contract", async () => {
    mockFetch(json({ providers: [{ provider: "not-a-slot" }] }));
    await expect(adminService.listProviders()).rejects.toBeInstanceOf(ApiClientError);
  });

  it("PUTs a new key without expecting it back", async () => {
    const fn = mockFetch(new Response(null, { status: 204 }));
    await adminService.upsertProvider("openrouter", { apiKey: "sk-or-12345678", enabled: true });
    const [url, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/admin\/platform\/providers\/openrouter$/);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ apiKey: "sk-or-12345678", enabled: true });
  });

  it("refuses a non-https base URL before sending anything", async () => {
    const fn = mockFetch();
    await expect(
      adminService.upsertProvider("openai", { baseUrl: "http://internal.local/v1" }),
    ).rejects.toThrow();
    expect(fn).not.toHaveBeenCalled();
  });

  it("lets only self-hosted Ollama use a plain http base URL", async () => {
    const fn = mockFetch(new Response(null, { status: 200 }));
    await adminService.upsertProvider("ollama", { baseUrl: "http://host.docker.internal:11434/v1" });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("URL-encodes model ids that contain slashes", async () => {
    const fn = mockFetch(json({ ok: true }));
    await adminService.updateModel("deepseek/deepseek-v4.1-flash", { enabled: false });
    const [url] = fn.mock.calls[0] as [string];
    expect(url).toMatch(/\/api\/admin\/platform\/models\/deepseek%2Fdeepseek-v4\.1-flash$/);
  });

  it("accepts settings bare (contract) or wrapped", async () => {
    mockFetch(json(settings), json({ settings }));
    expect((await adminService.getSettings()).trialCreditMicro).toBe(250_000);
    expect((await adminService.getSettings()).planMonthlyCapMicro.pro).toBe(5_000_000);
  });

  it("passes search and cursor to the user list", async () => {
    const fn = mockFetch(json({ users: [], nextCursor: null }));
    await adminService.listUsers({ q: " ada ", cursor: "c2" });
    const [url] = fn.mock.calls[0] as [string];
    const u = new URL(url);
    expect(u.pathname).toBe("/api/admin/users");
    expect(u.searchParams.get("q")).toBe("ada");
    expect(u.searchParams.get("cursor")).toBe("c2");
  });
});
