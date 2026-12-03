import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "node:http";
import type { LayerFlowEvent } from "@layerflow/contracts";
import {
  computeWsAcceptKey,
  broadcastEvent,
  registerClient,
  unregisterClient,
  resolveWsIdentity,
  isAllowedWsOrigin,
  setupWsServer,
} from "./ws";

function makeRequest(headers: Record<string, string | undefined>): IncomingMessage {
  const req = { headers } as unknown as IncomingMessage;
  return req;
}

describe("computeWsAcceptKey", () => {
  it("returns the RFC 6455 example value", () => {
    // RFC 6455 §4.2.2: key "dGhlIHNhbXBsZSBub25jZQ==" concatenated with
    // the magic GUID "258EAFA5-E914-47DA-95CA-C5AB0DC85B11" produces the
    // example accept value below.
    expect(computeWsAcceptKey("dGhlIHNhbXBsZSBub25jZQ==")).toBe(
      "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
    );
  });
});

describe("broadcastEvent tenant isolation", () => {
  it("does not deliver workspace-scoped events to clients in another workspace", () => {
    const delivered: string[] = [];
    const a = registerClient("client-a", { userId: "u1", workspaceId: "ws-a", sessionId: null }, (e) => delivered.push(e.type), () => {});
    const b = registerClient("client-b", { userId: "u2", workspaceId: "ws-b", sessionId: null }, (e) => delivered.push(e.type), () => {});

    broadcastEvent(
      { type: "agent.completed", agentId: "ag", workspaceId: "ws-a" } as unknown as LayerFlowEvent,
      { workspaceId: "ws-a" },
    );

    unregisterClient(a.id);
    unregisterClient(b.id);
    expect(delivered).toEqual(["agent.completed"]);
  });
});

describe("resolveWsIdentity", () => {
  it("rejects a request with no session credentials", async () => {
    const identity = await resolveWsIdentity(makeRequest({}));
    expect(identity).toBeNull();
  });

  it("never trusts query params for identity", async () => {
    // Only query params + a nonsense bearer are present — no session cookie.
    const identity = await resolveWsIdentity(
      makeRequest({ authorization: "Bearer invalid-token" }),
    );
    expect(identity).toBeNull();
  });
});

describe("WebSocket Origin check", () => {
  it("accepts only the web app's origins", () => {
    // setup.ts: WEB_URL / CORS_ORIGINS = http://localhost:3000
    expect(isAllowedWsOrigin("http://localhost:3000")).toBe(true);
    expect(isAllowedWsOrigin("https://evil.example")).toBe(false);
    expect(isAllowedWsOrigin("http://localhost:3000.evil.example")).toBe(false);
    expect(isAllowedWsOrigin("null")).toBe(false);
    expect(isAllowedWsOrigin(undefined)).toBe(false);
    expect(isAllowedWsOrigin("")).toBe(false);
  });

  it("refuses a cross-site upgrade with 403 before looking at the session", () => {
    let onUpgrade!: (req: IncomingMessage, socket: never, head: Buffer) => void;
    setupWsServer({ on: (_event, listener) => void (onUpgrade = listener as typeof onUpgrade) });

    for (const origin of ["https://evil.example", undefined]) {
      const socket = { write: vi.fn(), destroy: vi.fn() };
      onUpgrade(
        {
          url: "/api/ws",
          headers: {
            origin,
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            cookie: "better-auth.session_token=stolen",
          },
        } as unknown as IncomingMessage,
        socket as never,
        Buffer.alloc(0),
      );
      expect(socket.write).toHaveBeenCalledWith(expect.stringMatching(/^HTTP\/1\.1 403 Forbidden/));
      expect(socket.destroy).toHaveBeenCalled();
    }
  });
});
