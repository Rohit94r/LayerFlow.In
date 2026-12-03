// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Server-side apiFetch. Runs in the node environment (no `window`), which is
 * what a React Server Component sees.
 *
 * Regression: /home rendered empty for every signed-in user because several
 * service methods called apiFetch from a server component without forwarding
 * the session cookie, so the API answered as if nobody was signed in.
 */
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [
      { name: "better-auth.session_token", value: "tok123" },
      { name: "theme", value: "dark" },
    ],
  }),
}));

describe("apiFetch on the server", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("forwards the incoming session cookie without the caller asking", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ sessions: [] }), { status: 200 }),
    );
    globalThis.fetch = fetchMock;

    const { apiFetch } = await import("./client");
    await apiFetch("/api/chat");

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Cookie).toBe(
      "better-auth.session_token=tok123; theme=dark",
    );
  });

  it("keeps an explicit Cookie header from the caller", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    globalThis.fetch = fetchMock;

    const { apiFetch } = await import("./client");
    await apiFetch("/api/chat", { headers: { Cookie: "explicit=1" } });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Cookie).toBe("explicit=1");
  });
});
