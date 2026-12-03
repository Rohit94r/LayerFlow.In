import { spawn } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * D3: scripts/terminal-agent.mjs must not run a remote command without a
 * local "y". With no terminal attached (stdin is a pipe here), or once the
 * command has expired, it declines and reports that back.
 */

const AGENT = fileURLToPath(new URL("../../../../scripts/terminal-agent.mjs", import.meta.url));

async function readBody(req: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : null;
}

/** Serve one command to the agent and capture what it reports for it. */
async function runAgentAgainst(command: Record<string, unknown>) {
  let served = false;
  let resolveResult!: (body: unknown) => void;
  const result = new Promise<unknown>((r) => (resolveResult = r));

  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/v1/terminal/commands/poll") {
      res.end(JSON.stringify({ command: served ? null : command }));
      served = true;
      return;
    }
    if (req.url === `/api/v1/terminal/commands/${command.id}/result`) {
      resolveResult(body);
      res.end(JSON.stringify({ command: {} }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;

  const child = spawn(process.execPath, [AGENT], {
    env: {
      ...process.env,
      LF_API_URL: `http://127.0.0.1:${port}`,
      LF_API_KEY: "lf_live_test",
      LF_DEVICE_ID: "test-box",
      LF_POLL_MS: "50",
    },
    stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    return await Promise.race([
      result,
      new Promise((_, reject) => setTimeout(() => reject(new Error("agent never reported")), 10_000)),
    ]);
  } finally {
    child.kill();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe("terminal-agent local confirmation (D3)", () => {
  it("declines instead of running when no one can confirm at the device", async () => {
    const report = await runAgentAgainst({
      id: "cmd_1",
      command: "echo should-not-run",
      cwd: null,
      user_id: "user_1",
      requires_confirmation: true,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(report).toMatchObject({ declined: true });
    expect(report).not.toHaveProperty("output");
  });

  it("declines an expired command without prompting", async () => {
    const report = await runAgentAgainst({
      id: "cmd_2",
      command: "echo should-not-run",
      cwd: null,
      user_id: "user_1",
      requires_confirmation: true,
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    expect(report).toMatchObject({ declined: true, error: expect.stringMatching(/expired/) });
  });
});
