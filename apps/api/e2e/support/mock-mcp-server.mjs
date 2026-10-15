/**
 * A throwaway MCP server, used only to prove the client works against a real
 * protocol implementation rather than against a mock that agrees with our own
 * assumptions.
 *
 * Run: node e2e/support/mock-mcp-server.mjs [port]
 *
 * Each session gets its own McpServer and transport: a Protocol instance
 * refuses to connect twice, so sharing one across sessions crashes the process
 * on the second client.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const PORT = Number(process.argv[2] ?? 39123);
const REQUIRE_TOKEN = process.env.MOCK_MCP_TOKEN ?? "";

function buildServer() {
  const server = new McpServer(
    { name: "mock-mcp", version: "1.2.3" },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    "echo",
    { description: "Echo a message back, uppercased.", inputSchema: { message: z.string() } },
    async ({ message }) => ({ content: [{ type: "text", text: message.toUpperCase() }] }),
  );

  server.registerTool(
    "add",
    { description: "Add two numbers.", inputSchema: { a: z.number(), b: z.number() } },
    async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }),
  );

  server.registerTool(
    "slow",
    {
      description: "Never resolves quickly. Used to prove the client times out.",
      inputSchema: {},
    },
    async () => {
      await new Promise((r) => setTimeout(r, 120_000));
      return { content: [{ type: "text", text: "eventually" }] };
    },
  );

  return server;
}

const sessions = new Map();

const app = createServer(async (req, res) => {
  // Header auth is the whole point of a remote MCP server, so exercise it.
  if (REQUIRE_TOKEN && req.headers.authorization !== `Bearer ${REQUIRE_TOKEN}`) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  const sid = req.headers["mcp-session-id"];
  let entry = sid ? sessions.get(sid) : undefined;

  if (!entry) {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport });
        process.stdout.write(`mock-mcp session ${id}\n`);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    const server = buildServer();
    await server.connect(transport);
    entry = { transport, server };
  }

  await entry.transport.handleRequest(req, res, req.body);
});

app.listen(PORT, () => {
  process.stdout.write(`mock-mcp listening on http://127.0.0.1:${PORT}\n`);
});
