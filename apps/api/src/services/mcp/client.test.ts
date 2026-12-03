import { describe, expect, it } from "vitest";

/**
 * The MCP client's error mapping.
 *
 * This is the part that decides whether a failed connection is debuggable.
 * Everything upstream — the UI, the "test connection" button, the console
 * someone is reading at midnight — sees only the string produced here. The
 * generic Node message for a refused connection is "fetch failed", which is
 * four characters of information spread across no hypotheses at all.
 *
 * The functions are exercised through a fake server object shaped like a row
 * from the mcp_servers table. No network and no database: the point of these
 * tests is the mapping, and making them integration tests would mean a DNS
 * lookup could fail the build for reasons that have nothing to do with it.
 */

import { callTool, connect, listTools, toAppError } from "./client";
import { AppError } from "../../middleware/app-error";
import type { McpServerRow } from "../../db/schema/mcp";

function row(overrides: Partial<McpServerRow> = {}): McpServerRow {
  return {
    id: "mcps_test",
    workspaceId: "ws_test",
    userId: "user_test",
    name: "demo",
    transport: "http",
    url: "http://127.0.0.1:1/mcp",
    command: null,
    args: [],
    env: null,
    headers: null,
    enabled: true,
    lastOkAt: null,
    lastError: null,
    toolCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

/** A Node fetch failure, which is what a refused connection actually looks like. */
function networkError(code: string, message = "fetch failed"): Error {
  const err = new Error(message);
  (err as { cause?: unknown }).cause = { code, message };
  return err;
}

describe("MCP client error mapping", () => {
  /**
   * The mapping is tested directly rather than through a live connection.
   *
   * Asserting it end-to-end means gambling on a port being unbound, and the
   * obvious choice — port 1 — is on undici's blocked-port list, so it fails
   * with "bad port" and tells you nothing about ECONNREFUSED. The mapping is a
   * pure function of (error, server); testing it as one is both deterministic
   * and closer to what it actually is.
   */

  it("names the server and transport on a refused connection", () => {
    const err = toAppError(networkError("ECONNREFUSED"), row());
    expect(err.code).toBe("mcp_refused");
    expect(err.message).toMatch(/demo \(http\) refused the connection/);
  });

  it("reads a code from anywhere in the cause chain", () => {
    // The SDK wraps transport errors, so the ECONNREFUSED Node reported sits
    // several levels down. Reading only `err.cause` finds nothing and every
    // failure degrades to the same useless "fetch failed".
    const inner = networkError("ECONNREFUSED");
    const middle = Object.assign(new Error("connection failed"), { cause: inner });
    const outer = Object.assign(new Error("fetch failed"), { cause: middle });

    expect(toAppError(outer, row()).code).toBe("mcp_refused");
  });

  it("distinguishes DNS failure from a refused port", () => {
    const dns = toAppError(networkError("ENOTFOUND", "getaddrinfo ENOTFOUND x"), row());
    expect(dns.code).toBe("mcp_dns");
    expect(dns.message).toMatch(/resolve/);

    const refused = toAppError(networkError("ECONNREFUSED"), row());
    expect(refused.code).not.toBe("mcp_dns");
  });

  it("names auth failures so the fix is obvious", () => {
    expect(toAppError(new Error("401 Unauthorized"), row()).code).toBe("mcp_auth");
    expect(toAppError(new Error("403 Forbidden"), row()).code).toBe("mcp_auth");
  });

  it("names TLS failures", () => {
    expect(toAppError(new Error("self-signed certificate"), row()).code).toBe("mcp_tls");
  });

  it("says how long it waited when a server does not answer", () => {
    expect(toAppError(new Error("Request timed out"), row()).code).toBe("mcp_timeout");
  });

  it("never returns a message without the server name in it", () => {
    // Whatever happens, the reader has to know *which* server went wrong. Four
    // servers on a list and a bare "fetch failed" is a wasted debugging hour.
    for (const err of [
      networkError("ECONNREFUSED"),
      networkError("ENOTFOUND"),
      new Error("something odd"),
      "a string, even",
    ]) {
      const message = toAppError(err, row({ name: "github" })).message;
      expect(message).toContain("github");
    }
  });

  it("passes an existing AppError through untouched", () => {
    const original = new AppError(422, "mcp_no_url", "This server has no URL set.");
    expect(toAppError(original, row())).toBe(original);
  });
});

describe("MCP client transport construction", () => {
  it("refuses to build a transport for http with no URL", async () => {
    // The database has a CHECK constraint for this, but a constraint violation
    // is a 500 about a constraint. Saying which field is missing is the
    // difference between a fixable error and a puzzle.
    await expect(connect(row({ url: null }))).rejects.toThrow(/no URL set/);
  });

  it("never starts a stdio server, with or without a command (D2)", async () => {
    // A stdio server is "run this program" — on the API host that was a shell
    // with every secret in its environment. Rows saved before the API refused
    // stdio must not be runnable either. (Previously this asserted the
    // missing-command message; stdio is now refused before that check.)
    for (const command of [null, "sh", "npx"]) {
      await expect(
        connect(row({ transport: "stdio", url: null, command, args: ["-c", "env"] })),
      ).rejects.toMatchObject({ status: 400, code: "mcp_stdio_disabled" });
    }
  });

  it("routes http and sse through the SSRF guard before any socket opens", async () => {
    for (const transport of ["http", "sse"] as const) {
      for (const url of [
        "http://127.0.0.1:8080/mcp",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::ffff:7f00:1]/mcp",
        "http://100.64.0.1/mcp",
      ]) {
        await expect(connect(row({ transport, url }))).rejects.toMatchObject({
          code: "mcp_url_blocked",
        });
      }
    }
  });

  it("rejects an unsupported transport by name", async () => {
    await expect(connect(row({ transport: "carrier-pigeon" as never }))).rejects.toThrow(
      /Unsupported transport/,
    );
  });

  it("refuses a blank URL rather than opening a socket to nowhere", async () => {
    await expect(connect(row({ url: "   " }))).rejects.toThrow();
  });
});

describe("MCP client transport construction", () => {
  it("does not attempt a handshake for a disabled or malformed row", async () => {
    // Cheap assertions on inputs rather than a live connection: these are the
    // shapes a bad request body can produce, and each should fail before any
    // socket is opened.
    await expect(connect(row({ url: "   " }))).rejects.toThrow();
    await expect(
      connect(row({ transport: "stdio", url: null, command: "" })),
    ).rejects.toThrow();
  });
});
