import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { McpServerRow } from "../../db/schema/mcp";
import { AppError } from "../../middleware/app-error";
import { logger } from "../../config/logger";
import { decryptSecret } from "../crypto";
import { guardedFetch } from "../agents/ssrf";

/**
 * An MCP *client* — LayerFlow consuming someone else's MCP server.
 *
 * This is the piece that did not exist. LayerFlow serves MCP and the Go CLI
 * speaks a hand-rolled subset of the protocol, so the product could hand out
 * tools but could not take any in. Adding a third-party server meant leaving
 * the product entirely.
 *
 * The official SDK is used rather than a hand-rolled JSON-RPC client. The
 * protocol has more moving parts than it looks: a mandatory `initialize`
 * handshake that negotiates a version and capabilities, a separate
 * initialized notification, session headers that must be echoed back on every
 * subsequent request, and two different HTTP transports with different framing.
 * Getting any of that subtly wrong produces a client that connects and then
 * silently returns nothing — which is the failure the previous Go client had,
 * since it called `tools/call` with no handshake at all and relied on the
 * server tolerating it.
 */

/** The MCP protocol revision this client advertises. */
const CLIENT_INFO = { name: "layerflow", version: "1.0.0" };

/**
 * Per-request ceiling.
 *
 * A MCP tool can shell out, hit a database, or call a paid third-party API.
 * Without a ceiling one slow server holds an API worker open until the platform
 * kills it, which turns a misbehaving integration into an outage for everyone
 * else on the instance.
 */
const CALL_TIMEOUT_MS = 60_000;

/** Server-imposed: if the server sends no response at all, stop waiting. */
const HANDSHAKE_TIMEOUT_MS = 15_000;

/**
 * Bound a promise that may otherwise hang forever.
 *
 * `Promise.race` alone leaks: the losing promise keeps running and can hold a
 * socket open. The timer is always cleared, and the underlying transport is
 * closed by the caller's catch block.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  /** JSON Schema for the arguments. Passed through untouched. */
  inputSchema?: Record<string, unknown>;
}

export interface McpConnection {
  client: Client;
  close: () => Promise<void>;
}

/** Decrypt a headers/env blob. Returns {} / {} rather than throwing on junk. */
function readEncryptedJson(ciphertext: string | null | undefined): Record<string, string> {
  if (!ciphertext) return {};
  try {
    const parsed: unknown = JSON.parse(decryptSecret(ciphertext));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch (err) {
    // A secret that will not decrypt is almost always a rotated KEK. Surfacing
    // it as a connection error beats a stack trace from inside JSON.parse.
    logger.error(
      { err: err instanceof Error ? err.message : err },
      "mcp: could not decrypt stored credentials",
    );
    return {};
  }
}

/** Shown when a stored or submitted server uses the stdio transport. */
export const STDIO_REFUSED_MESSAGE =
  "Local (stdio) MCP servers run only in the lf CLI on your own machine. Connect an http or sse server here.";

/**
 * Every request a transport makes — the handshake, each POST, the SSE stream
 * and any redirect hop — goes through the SSRF guard, which pins the socket to
 * a checked public address. A URL that only *resolves* privately is caught
 * here even though it passed validation when it was saved.
 */
function buildTransport(server: McpServerRow) {
  const headers = readEncryptedJson(server.headers);

  switch (server.transport) {
    case "http": {
      if (!server.url) throw new AppError(422, "mcp_no_url", "This server has no URL set.");
      return new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers },
        fetch: guardedFetch,
      });
    }
    case "sse": {
      if (!server.url) throw new AppError(422, "mcp_no_url", "This server has no URL set.");
      return new SSEClientTransport(new URL(server.url), {
        requestInit: { headers },
        fetch: guardedFetch,
      });
    }
    case "stdio":
      // Never spawned on the server (D2): a stdio server is "run this
      // program", and here that would be a shell with every secret in the
      // environment. The API refuses to save one; this refuses rows that
      // predate that check.
      throw new AppError(400, "mcp_stdio_disabled", STDIO_REFUSED_MESSAGE);
    default:
      throw new AppError(
        422,
        "mcp_bad_transport",
        `Unsupported transport "${server.transport}".`,
      );
  }
}

/**
 * Open a connection and complete the handshake.
 *
 * `connect` alone is not enough and `tools/list` alone is not allowed — the
 * spec requires the client to initialize first and to wait for the server's
 * capabilities before it knows which requests are available. Skipping that is
 * how you get a client that appears to work and returns empty results.
 */
export async function connect(server: McpServerRow): Promise<McpConnection> {
  const client = new Client(CLIENT_INFO, { capabilities: {} });

  const transport = buildTransport(server);

  try {
    // The handshake gets its own ceiling rather than relying on the client's
    // default. `connect` is where a wrong URL, a dead host or a server that is
    // not MCP at all shows up, and without a bound here that is an API worker
    // held open for the platform's timeout — one misconfigured integration
    // becomes an outage for every other request on the instance.
    await withTimeout(
      client.connect(transport),
      HANDSHAKE_TIMEOUT_MS,
      `${server.name} did not complete the MCP handshake`,
    );
  } catch (err) {
    // Best effort: a half-open transport otherwise leaves a child process or a
    // socket behind on every failed attempt.
    await client.close().catch(() => undefined);
    throw toAppError(err, server);
  }

  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}

/** List a server's tools, refreshing the cached count and last-seen state. */
export async function listTools(server: McpServerRow): Promise<McpToolInfo[]> {
  const conn = await connect(server);
  try {
    const result = await conn.client.listTools();
    const tools = result.tools ?? [];
    return tools.map((tool) => ({
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.inputSchema
        ? { inputSchema: tool.inputSchema as Record<string, unknown> }
        : {}),
    }));
  } catch (err) {
    throw toAppError(err, server);
  } finally {
    await conn.close();
  }
}

export interface McpCallResult {
  content: Array<{ type: string; [key: string]: unknown }>;
  isError?: boolean;
}

/** Invoke a tool. Never throws for a tool-level error — that is a result. */
export async function callTool(
  server: McpServerRow,
  tool: string,
  args: Record<string, unknown>,
): Promise<McpCallResult> {
  const conn = await connect(server);
  try {
    const result = await conn.client.callTool(
      { name: tool, arguments: args },
      undefined,
      { timeout: CALL_TIMEOUT_MS },
    );
    return {
      content: (result.content ?? []) as McpCallResult["content"],
      ...(result.isError ? { isError: true } : {}),
    };
  } catch (err) {
    throw toAppError(err, server);
  } finally {
    await conn.close();
  }
}

/**
 * Turn a transport failure into something a person can act on.
 *
 * "fetch failed" is not a diagnosis. The distinctions that matter are: wrong
 * address, refused (nothing listening), timed out (something is listening but
 * not answering MCP), or a handshake rejection (something answered, and said
 * no). Each has a different fix.
 */
export function toAppError(err: unknown, server: McpServerRow): AppError {
  if (err instanceof AppError) return err;

  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";

  // Walk the whole cause chain, not just `err.cause`.
  //
  // The SDK wraps transport failures before they surface, so the ECONNREFUSED
  // that Node reports is two or three levels down. Reading a single level
  // finds nothing, and every connection failure then degrades to the same
  // useless "fetch failed" — which is exactly the diagnosis the mapping below
  // exists to replace.
  const chain: string[] = [];
  let code = "";
  for (let cur: unknown = err, depth = 0; cur && depth < 6; depth += 1) {
    if (typeof cur === "object" || typeof cur === "function") {
      const record = cur as { cause?: unknown; code?: unknown; message?: unknown };
      if (typeof record.message === "string") chain.push(record.message);
      if (!code && typeof record.code === "string") code = record.code;
      cur = record.cause;
    } else {
      chain.push(String(cur));
      break;
    }
  }
  // Match against every message in the chain, so a wrapped error is still
  // classifiable by the detail its innermost cause carries.
  const haystack = chain.join(" | ");

  const prefix = `${server.name} (${server.transport})`;

  // Checked first: "blocked" is a policy answer, not a network failure, and
  // retrying will never fix it.
  if (/SsrfBlockedError/.test(name) || /Blocked request to private IP|Redirect rejected|Too many redirects|Protocol ".*" is not allowed/.test(haystack)) {
    return new AppError(400, "mcp_url_blocked", `${prefix} is not reachable from LayerFlow: ${haystack}`);
  }

  if (/abort|timeout/i.test(haystack) || /timed out/i.test(haystack)) {
    return new AppError(
      504,
      "mcp_timeout",
      `${prefix} did not respond within ${Math.round(CALL_TIMEOUT_MS / 1000)}s. It may be starting up, or overloaded.`,
    );
  }

  if (code === "ECONNREFUSED" || /ECONNREFUSED/.test(haystack)) {
    return new AppError(
      502,
      "mcp_refused",
      `${prefix} refused the connection — nothing is listening at that address.`,
    );
  }

  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(haystack)) {
    return new AppError(
      502,
      "mcp_dns",
      `${prefix} could not resolve that hostname.`,
    );
  }

  if (/certificate|self.signed|SSL|TLS/i.test(haystack)) {
    return new AppError(
      502,
      "mcp_tls",
      `${prefix} failed TLS verification. If it uses a self-signed certificate it cannot be used from here.`,
    );
  }

  if (/401|403|unauthor|forbidden/i.test(haystack)) {
    return new AppError(
      502,
      "mcp_auth",
      `${prefix} rejected the credentials. Check the headers on this server.`,
    );
  }

  return new AppError(
    502,
    "mcp_failed",
    `${prefix} could not be reached: ${haystack || name || "unknown error"}`,
  );
}
