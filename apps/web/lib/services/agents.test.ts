import { afterEach, describe, expect, it, vi } from "vitest";
import { agentsService } from "./agents";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const run = {
  id: "agr_1",
  agentId: "ag_1",
  workspaceId: "ws_1",
  input: "Check the repo",
  output: null,
  status: "running",
  errorMessage: null,
  inputTokens: 0,
  outputTokens: 0,
  cost: 0,
  costMicro: 0,
  updatedAt: "2026-12-05T09:01:00.000Z",
  createdAt: "2026-12-05T09:00:00.000Z",
  cancelRequestedAt: "2026-12-05T09:01:00.000Z",
};

describe("agentsService.cancelRun", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs to the run's cancel route and parses the run", async () => {
    const fn = vi.fn().mockResolvedValueOnce(json({ run }));
    globalThis.fetch = fn;
    const res = await agentsService.cancelRun("ag_1", "agr_1");
    expect(res.run.cancelRequestedAt).toBe(run.cancelRequestedAt);
    const [url, init] = fn.mock.calls[0];
    expect(String(url)).toContain("/api/agents/ag_1/runs/agr_1/cancel");
    expect(init.method).toBe("POST");
  });
});
