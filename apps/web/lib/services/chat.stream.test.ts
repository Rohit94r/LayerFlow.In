// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@layerflow/contracts";
import { ApiClientError } from "@/lib/api/client";
import { streamChatMessage } from "./chat";

/** A fetch Response whose body yields the given chunks. */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function frame(event: ChatEvent | string): string {
  return `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`;
}

async function run(chunks: string[]) {
  vi.stubGlobal("fetch", vi.fn(async () => sseResponse(chunks)));
  const events: ChatEvent[] = [];
  const end = await streamChatMessage({ sessionId: "s1", content: "hi", onEvent: (e) => events.push(e) });
  return { end, events };
}

const doneMessage = {
  id: "m1",
  sessionId: "s1",
  role: "assistant",
  content: "Hello",
  model: "auto",
  provider: "openai",
  keyHint: null,
  switchedFrom: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("streamChatMessage", () => {
  it("reports done after the final frame, with frames split across chunks", async () => {
    const all = frame({ type: "delta", text: "Hel" }) + frame({ type: "delta", text: "lo" }) +
      frame({ type: "done", message: doneMessage } as unknown as ChatEvent) + frame("[DONE]");
    const { end, events } = await run([all.slice(0, 9), all.slice(9, 40), all.slice(40)]);
    expect(end).toBe("done");
    expect(events.map((e) => e.type)).toEqual(["delta", "delta", "done"]);
  });

  it("reports eof when the stream closes without a done frame", async () => {
    const { end, events } = await run([frame({ type: "delta", text: "partial" })]);
    expect(end).toBe("eof");
    expect(events).toHaveLength(1);
  });

  it("flushes a last frame sent without the trailing blank line, and accepts CRLF", async () => {
    const { end, events } = await run([
      "data: " + JSON.stringify({ type: "delta", text: "a" }) + "\r\n\r\n",
      "data: " + JSON.stringify({ type: "error", code: "provider_error", message: "boom" }),
    ]);
    expect(end).toBe("error");
    expect(events.map((e) => e.type)).toEqual(["delta", "error"]);
  });

  it("throws ApiClientError with status and code for a refused request", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: "budget_exceeded", message: "Cap reached" } }), {
          status: 402,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const err = await streamChatMessage({ sessionId: "s1", content: "hi", onEvent: () => undefined }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ status: 402, code: "budget_exceeded", message: "Cap reached" });
  });
});
