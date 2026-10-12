# 04 — Streaming and SSE

**Read this when:** a chat reply arrives all at once instead of token by token,
or you are writing a new streaming endpoint and need to know why the shape is
the way it is.

This repo has four streaming endpoints. They do not use one mechanism, and
knowing why is the point:

| Endpoint | Mechanism | Why |
|---|---|---|
| `POST /api/chat/:id/messages` | hand-rolled `ReadableStream` | needs heartbeat + abort + custom frames |
| `POST /api/runs/stream` | hand-rolled `ReadableStream` | needs named `event:` frames and a `start` frame |
| `GET /api/agents/:id/stream` | Hono's `streamSSE` | a simple poll-and-push feed |
| `POST /v1/chat/completions` (`stream: true`) | hand-rolled `ReadableStream` | must be a byte-compatible OpenAI stream |

All four are HTTP responses. All four are behind a proxy that will break them if
configured wrong.

---

## Why streaming matters for an LLM

A single assistant turn might take 8 seconds. How those 8 seconds are spent
decides whether the product feels instant or broken.

| | Non-streaming | Streaming |
|---|---|---|
| First visible feedback | 8 s | 0.6 s (time-to-first-token) |
| Perceived speed | "loading…" | "typing…" |
| CPU cost to the browser | one big re-render | many small ones |
| Can the user cancel? | only by navigating away | yes, at any point |
| Can a server render progressively? | no | yes |
| Failure appearance | a 500, 8 s later | a partial answer, then an error |

**Time-to-first-token is the metric that matters**, not total time. Streaming
does not make the model faster; it changes what the user is looking at during
the wait.

That is also why this repo goes to real lengths for the *first* byte, before any
model token exists. From `routes/chat/chat.ts`:

```ts
// Send initial connect frame immediately so proxies flush response headers
// and the client connection transitions to active without buffering delay.
try {
  controller.enqueue(encoder.encode(": connect\n\n"));
} catch {
  /* client disconnected immediately */
}
```

A SSE comment is a valid event that carries no payload. It exists purely to make
the server write **something** — which forces the headers out — so the browser's
`fetch()` promise resolves and the UI can switch from "connecting" to "waiting".

Without it, the `await fetch(...)` on the client does not return until either
the first real token or the whole response arrives. Building the context window
for a long conversation can take seconds. That silence is what users report as
"the app froze".

---

## What HTTP streaming actually is

Ordinary HTTP responses carry a `Content-Length` and arrive all at once.
Streaming responses **omit `Content-Length`** and use chunked transfer encoding:
the body is a sequence of chunks, each one flushed as it is produced.

```
HTTP/1.1 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
Transfer-Encoding: chunked

: connect

data: {"type":"start","messageId":"...","model":"...","provider":"...","keyHint":null}

data: {"type":"delta","text":"Hello"}

data: [DONE]

```

The HTTP framing is handled for you — you just have to not set
`Content-Length` and to flush. The visible consequence for the user is that
`res.json()` cannot be used: you have to read the body incrementally.

### The four headers this repo always sets

From `routes/chat/chat.ts`, verbatim:

```ts
return new Response(sse, {
  status: 200,
  headers: {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  },
});
```

| Header | Why |
|---|---|
| `Content-Type: text/event-stream` | tells `EventSource` and any other client this is an event stream |
| `Cache-Control: no-cache, no-transform` | `no-transform` is the important half — it forbids proxies from transforming the body |
| `Connection: keep-alive` | keep the socket for the next event |
| `X-Accel-Buffering: no` | **nginx-specific**. Turns off `proxy_buffering` for this response, without touching the global config. Nginx is not used here, but the header costs nothing and saves a future operator an outage. |

The same four appear in `routes/runs/runs.ts` and `gateway/router.ts`.

---

## Server-Sent Events

SSE is a text format carried over an ordinary HTTP response. The rules are
small enough to state completely.

### The wire format

An event is zero or more **field lines**, terminated by a **blank line**.

```
event: delta
data: {"text":"hi"}
<blank line>
```

| Line | Meaning |
|---|---|
| `data: <text>` | the payload. **Multiple `data:` lines concatenate** with newlines |
| `event: <name>` | the event name; defaults to `message` |
| `id: <string>` | sets `Last-Event-ID` for reconnection |
| `retry: <ms>` | tells the client how long to wait before reconnecting |
| `: <text>` | a **comment**. Ignored by clients, but it is a complete event, so it still flushes |

The blank line is the terminator. Nothing is delivered to the client until the
server sends it. This is the single detail most hand-rolled implementations get
wrong — and it is why the buffer logic on the client is non-trivial
[below](#reading-the-stream-on-the-client).

### Real frames from this repo

**Comment frames** — `routes/chat/chat.ts`:

```ts
controller.enqueue(encoder.encode(": connect\n\n"));
...
controller.enqueue(encoder.encode(": keepalive\n\n"));
```

**Anonymous data frames** — the chat protocol puts everything in `data:` and
discriminates on a `type` field inside the JSON:

```ts
const emit = (obj: ChatEvent) => {
  if (closed) return;
  try {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
  } catch {
    closed = true;
  }
};
```

**Named frames** — `routes/runs/runs.ts` uses the `event:` field instead:

```ts
const send = (event: string, data: unknown) => {
  controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
};

send("start", { model: body.model, requestId });
...
send("delta", { content: text });
...
send("done", { run: toRunDetailDto(run) });
```

**The terminator** — OpenAI-compatible, because `/v1/chat/completions` has to
speak the protocol its clients already understand:

```ts
controller.enqueue(encoder.encode("data: [DONE]\n\n"));
```

### Why the chat protocol uses one event name and the runs protocol uses many

`EventSource` dispatches by event name, so named events give you
`es.addEventListener("progress", ...)` with no parsing. But `EventSource` cannot
be used for a `POST` at all, so the chat client has to parse the body manually
anyway — and once you are parsing, putting the discriminator in the JSON is no
worse, and it gives you a **Zod-inferred type on both sides**:

```ts
// packages/contracts/src/chat.ts
export const chatEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), messageId: idSchema, model: z.string(), provider: z.string(), keyHint: z.string().nullable() }),
  z.object({ type: z.literal("delta"), text: z.string() }),
  z.object({ type: z.literal("switched"), fromModel: z.string(), toModel: z.string(), reason: z.string() }),
  z.object({ type: z.literal("done"), message: chatMessageRecordSchema }),
  z.object({ type: z.literal("error"), code: z.string(), message: z.string() }),
]);

export type ChatEvent = z.infer<typeof chatEventSchema>;
```

`ChatEvent` is imported by `apps/web/lib/services/chat.ts` and by
`routes/chat/chat.ts`. One schema, one type, one wire format, both ends.

---

## SSE versus WebSockets

For a chat reply, SSE wins, and not narrowly.

| | SSE over HTTP | WebSocket |
|---|---|---|
| Direction | server → client only | bidirectional |
| Protocol | plain HTTP/1.1 or HTTP/2 | HTTP upgrade, then a different framing |
| Client API | `EventSource` (built in) | none in browsers — you write the framing |
| Through HTTP proxies | works | often needs `Upgrade`/`Connection` headers explicitly allowed |
| Auth | ordinary headers and cookies | must be in the handshake |
| Reconnection | automatic, with `Last-Event-ID` | yours to implement |
| Firewall/load balancer | unremarkable | sometimes blocked |
| Binary | no (text only) | yes |

The decisive point: **every SSE use case in this repo is one-directional.**
The browser sends a message, the server streams tokens back. There is nothing
for the client to say mid-stream. Adding a WebSocket buys bidirectional
capability that no current endpoint uses.

The one exception the repo actually needs is **agent approvals**: a human must
be told an agent wants permission while the agent is waiting. Still
server → client. The client answers with a normal `POST /api/agents/:id/approve`.

So the repo has both — `routes/ws/ws.ts` exists and does real work — but the
streaming *chat* path is SSE, for the reasons above.

---

## Hono's `streamSSE`

`hono/streaming` provides a helper that builds the `TransformStream`, sets the
headers, and formats each event. The one place it is used:

```ts
import { streamSSE } from "hono/streaming";

// GET /api/agents/:id/stream — SSE progress feed for live dashboards
agentsRouter.get("/:id/stream", async (c) => {
  const workspaceId = c.get("workspaceId");
  const agentId = c.req.param("id");
  return streamSSE(c, async (stream) => {
    for (let i = 0; i < 60; i += 1) {
      const snapshot = await progressDto(workspaceId, agentId);
      await stream.writeSSE({
        event: "progress",
        data: JSON.stringify(snapshot),
        id: `${Date.now()}`,
      });
      await stream.sleep(2_000);
    }
  });
});
```

Six lines of stream handling, no `TextEncoder`, no `controller.enqueue`, no
manual `\n\n`. `writeSSE` emits the frame; `stream.sleep(2_000)` yields to the
event loop for two seconds.

### What it does under the hood

From the installed `hono/dist/helper/streaming/sse.js`:

```js
var SSEStreamingApi = class extends StreamingApi {
  async writeSSE(message) {
    const dataLines = (await resolveCallback(message.data, ..., {})).split(/\r\n|\r|\n/).map((line) => {
      return `data: ${line}`;
    }).join("\n");
    for (const key of ["event", "id"]) {
      const value = message[key];
      if (value && /[\r\n]/.test(value)) throw new Error(`${key} must not contain "\\r" or "\\n"`);
    }
    const sseData = [
      message.event && `event: ${message.event}`,
      dataLines,
      message.id !== void 0 && `id: ${message.id}`,
      message.retry !== void 0 && `retry: ${message.retry}`
    ].filter(Boolean).join("\n") + "\n\n";
    await this.write(sseData);
  }
};

const streamSSE = (c, cb, onError) => {
  const { readable, writable } = new TransformStream();
  const stream = new SSEStreamingApi(writable, readable);
  c.header("Transfer-Encoding", "chunked");
  c.header("Content-Type", "text/event-stream");
  c.header("Cache-Control", "no-cache");
  c.header("Connection", "keep-alive");
  run(stream, cb, onError);
  return c.newResponse(stream.responseReadable);
};
```

Three things worth knowing:

1. **Multi-line data is handled.** A `data` string containing newlines is
   split and each line gets its own `data:` prefix — exactly what the spec
   requires. The hand-rolled version in `chat.ts` gets this right for free only
   because it `JSON.stringify`s, and JSON escapes newlines inside strings.
2. **`event` and `id` are validated.** A newline in either throws, because it
   would otherwise inject a frame. `routes/agents/agents.ts` passes
   `id: \`${Date.now()}\``, which is safe.
3. **The callback is not awaited by the framework.** `run(stream, cb, onError)`
   is fire-and-forget: it catches, optionally writes an `error` SSE, and closes
   in a `finally`. The `Response` is returned immediately. This is what makes a
   streaming handler work at all — the handler must return before the stream is
   finished.

### When to use it, and when not to

`streamSSE` is right when your loop is "do something, push a frame, wait". It is
wrong when you need:

- access to `c.req.raw.signal` to notice a disconnect — as an `AbortSignal`
- a heartbeat on an independent interval
- a frame emitted from a callback the service owns (`onEvent`)
- the `closed` / `closed` bookkeeping that keeps `enqueue` from throwing

All four are true of the chat route, which is why `chat.ts`, `runs.ts` and
`gateway/router.ts` build the `ReadableStream` by hand.

---

## The hand-rolled version, line by line

This is the real implementation of `POST /api/chat/:id/messages`. It is worth
reading closely, because every awkward-looking line is there for a reason.

```ts
chatRouter.post("/:id/messages", async (c) => {
  const workspaceId = c.get("workspaceId");
  const sessionId = c.req.param("id");
  const body = sendChatMessageRequestSchema.parse(await c.req.json());

  const session = await db.query.aiChatSessions.findFirst({
    where: (s, { and, eq }) => and(eq(s.id, sessionId), eq(s.workspaceId, workspaceId)),
  });
  if (!session || session.status !== "active") {
    throw new AppError(404, "not_found", "Chat session not found");
  }

  const encoder = new TextEncoder();
  const signal = c.req.raw.signal;
```

The `throw` before the stream starts is important: **before** you return a
`Response`, the error system is still fully available. Errors thrown before the
return become a proper 404 with a JSON body. Errors after it cannot.

```ts
  const sse = new ReadableStream({
    async start(controller) {
      let closed = false;
      const emit = (obj: ChatEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        } catch {
          closed = true;
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
```

`closed` is a latch. Once the client disconnects, every later `enqueue` throws,
so calling it a hundred more times just produces a hundred exceptions in a loop
nobody is watching. One flag stops that.

```ts
      // Send initial connect frame immediately so proxies flush response headers
      // and the client connection transitions to active without buffering delay.
      try {
        controller.enqueue(encoder.encode(": connect\n\n"));
      } catch {
        /* client disconnected immediately */
      }

      // Keep-alive heartbeat so proxies never kill the connection while the
      // context window is being built (the first byte may take seconds).
      const heartbeat = setInterval(() => {
        if (signal.aborted) {
          clearInterval(heartbeat);
          safeClose();
          return;
        }
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          clearInterval(heartbeat);
          closed = true;
        }
      }, 15_000);
```

Two separate jobs:

- The **`: connect`** frame is emitted once, immediately, to flush headers.
- The **`: keepalive` every 15 s** exists because proxies have idle timeouts.
  Caddy's default `read_timeout` will close a connection that has been silent.
  A 15-second comment beats a stream dying at minute two.

```ts
      const onAbort = () => {
        clearInterval(heartbeat);
        safeClose();
      };
      signal.addEventListener("abort", onAbort, { once: true });
```

This is the disconnect hook — see [Aborting](#aborting-a-stream).

```ts
      try {
        await runChatMessage({
          workspaceId,
          sessionId,
          content: body.content,
          userModel: body.model,
          autoSwitch: body.autoSwitch ?? session.autoSwitch,
          signal,
          userId: c.get("userId"),
          onEvent: (e: ChatRunEvent) => {
            const event = toSseEvent(e);
            if (event) emit(event);
          },
        }).catch((err) => {
          const code = err instanceof AppError ? err.code : "internal_error";
          const message = err instanceof Error ? err.message : "Chat failed";
          emit({ type: "error", code, message });
        });

        try {
          controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
        } catch {
          /* client gone */
        }
      } finally {
        clearInterval(heartbeat);
        signal.removeEventListener("abort", onAbort);
        safeClose();
      }
    },
  });
```

Three details:

**`.catch()` rather than `try`/`catch` around the whole thing.** The failure is
converted into an in-band `error` event and then the stream still terminates
normally with `[DONE]`. See [error handling mid-stream](#errors-mid-stream).

**The `finally` always clears the interval.** A leaked `setInterval` keeps the
event loop alive and keeps writing to a dead socket forever.

**`signal` is passed down.** `runChatMessage` forwards it to the provider call,
so a client disconnect actually cancels the upstream HTTP request — the thing
from [1.7](../01-typescript/07-async-and-promises.md) that matters most: *you
are paying for tokens nobody will read*.

### Mapping internal events to the public contract

The service knows more than the client should. The route translates:

```ts
/** Map the router's events to the public SSE contract. */
function toSseEvent(e: ChatRunEvent): ChatEvent | null {
  switch (e.type) {
    case "start":
      return { type: "start", messageId: e.messageId!, model: e.model!, provider: e.provider!, keyHint: e.keyHint ?? null };
    case "delta":
      return { type: "delta", text: e.text ?? "" };
    case "switched":
      return { type: "switched", fromModel: e.fromModel!, toModel: e.toModel!, reason: e.reason ?? "" };
    case "done":
      return e.reply ? { type: "done", message: e.reply } : null;
    case "error":
      return { type: "error", code: e.code ?? "internal_error", message: e.message ?? "Chat failed" };
    default:
      return null;
  }
}
```

`keyHint` and `reason` are **nulled on the way out**. The service knows which
key mask failed; the client gets a human string. Internal detail does not cross
the wire. `default: return null` means an unmapped internal event is dropped
rather than leaked.

---

## Reading the stream on the client

Two APIs, two use cases.

### `EventSource` — the browser built-in

Used for the agent progress feed, `apps/web/app/(dashboard)/agents/[id]/page.tsx`:

```tsx
// Live progress via SSE (/stream). The stream is a snapshot projection that
// reverts to the DB on reconnect, so a slow fallback poll below covers any
// gap and refreshes run cost/token details that the SSE payload omits.
useEffect(() => {
  if (!agentId) return;
  let es: EventSource | null = null;
  let disposed = false;

  const openStream = () => {
    if (disposed) return;
    try {
      es = new EventSource(`/api/agents/${agentId}/stream`);
    } catch {
      es = null;
    }
    if (!es) return;
    es.onopen = () => {
      if (!disposed) setLive(true);
    };
    es.addEventListener("progress", (event: MessageEvent) => {
      if (disposed) return;
      try {
        const data = JSON.parse(event.data) as AgentProgressResponse;
        if (data && data.agent) {
          setProgress(data);
          setLoadError(null);
        }
      } catch {
        // ignore a malformed frame; the poll fallback recovers
      }
    });
    es.onerror = () => {
      setLive(false);
      es?.close();
      es = null;
    };
  };

  openStream();

  const idle = setInterval(() => {
    if (!es || es.readyState === EventSource.CLOSED) {
      es.close();
      openStream();
    } else {
      void agentsService.get(agentId).then((d) => setRuns(d.runs)).catch(() => undefined);
    }
  }, 12000);

  return () => {
    disposed = true;
    if (es) es.close();
    clearInterval(idle);
  };
}, [agentId]);
```

Free things `EventSource` gives you: the framing is parsed for you, `event.data`
is already the payload string, and reconnection is automatic.

Things you must handle yourself, and this file handles all of them:

- **`onerror` closes and nulls.** Otherwise `readyState` flaps.
- **A `disposed` flag.** Without it, a frame arriving after unmount calls
  `setProgress` on a dead component.
- **`clearInterval` in cleanup.** A leaked interval keeps polling a page nobody
  is on.
- **A 12-second poll alongside the stream.** SSE can drop; the UI must not be
  permanently stale.

### `fetch` + `ReadableStream` — when `EventSource` will not do

`EventSource` has three hard limits:

1. **`GET` only.** No request body.
2. **No custom headers.** Cookies are sent automatically, which is why auth
   works here — but you cannot set `Authorization`.
3. **No `credentials` control** in the general case, and no way to read the
   response status before the body.

Sending a chat message is a `POST` with a JSON body. `EventSource` is out. So
`apps/web/lib/services/chat.ts` parses the stream itself:

```ts
export async function streamChatMessage(input: {
  sessionId: string;
  content: string;
  model?: string;
  autoSwitch?: boolean;
  signal?: AbortSignal;
  onEvent: (event: ChatEvent) => void;
}): Promise<void> {
  const { sessionId, content, model, autoSwitch, signal, onEvent } = input;

  const res = await fetch(`${getApiBaseUrl()}/api/chat/${sessionId}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ content, model, autoSwitch }),
    credentials: "include",
    signal,
  });

  if (!res.ok) {
    let code = `http_${res.status}`;
    let message = res.statusText || `Request failed (${res.status})`;
    try {
      const json = (await res.json()) as { error?: { code?: string; message?: string } };
      if (json.error?.code) code = json.error.code;
      if (json.error?.message) message = json.error.message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiClientError(res.status, code, message);
  }

  if (!res.body) {
    throw new ApiClientError(0, "no_stream", "No response stream from the server");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const chunk = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") return;
        try {
          onEvent(JSON.parse(data) as ChatEvent);
        } catch {
          /* ignore malformed frame */
        }
      }
    }
  }
}
```

Every line in the tail is load-bearing.

| Line | Why it must be there |
|---|---|
| `credentials: "include"` | the session cookie must be sent to a different origin |
| `signal` | the abort comes from the caller |
| `if (!res.ok)` | **before** touching the body — a 401 has a JSON body, not a stream |
| `res.body` null check | a 204 or a bodyless response |
| `buffer` | **a chunk boundary is not an event boundary.** The buffer holds a partial event until its `\n\n` arrives. Without it, roughly half of all frames would be truncated. |
| `decoder.decode(value, { stream: true })` | a multi-byte character can straddle two chunks |
| `if (data === "[DONE]") return` | the OpenAI-style terminator ends the loop early rather than reading to EOF |
| `catch {}` on `JSON.parse` | one malformed frame must not kill a working stream |

Note what it does **not** do: it never calls `reader.releaseLock()`. It exits
via `return` when `[DONE]` arrives, and the `fetch`'s own lifecycle handles the
rest. Contrast with the server-side parser in
`services/ai/providers/sse.ts`, which reads to EOF and *does* clean up:

```ts
export async function* parseSseJson(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
        buffer = buffer.slice(newlineIdx + 1);

        if (!line.startsWith("data:")) continue;
        const payload = line.slice("data:".length).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          yield JSON.parse(payload) as Record<string, unknown>;
        } catch {
          // Partial/garbled event — ignore rather than kill the stream.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
```

It is an **async generator**. `for await (const event of parseSseJson(res.body))`
consumes it — which means a consumer that breaks out of the loop gets the
`finally` block run. Both OpenAI-compatible and Anthropic adapters use it:

```ts
for await (const event of parseSseJson(res.body)) {
  const choices = event.choices as Array<{ delta?: { content?: string | null } }> | undefined;
  const delta = choices?.[0]?.delta;
  if (delta) {
    if (typeof delta.content === "string" && delta.content.length > 0) {
      content += delta.content;
      await handlers.onDelta(delta.content);
    }
  }
}
```

Note it splits on a single `\n`, not `\n\n`. Provider streams are line-oriented;
SSE framing is event-oriented. Same idea, different level. This is also why
LayerFlow can speak to a dozen vendors with one parser.

---

## Backpressure, and the proxy that broke it

Backpressure is the producer slowing down when the consumer cannot keep up. In
a browser, "the consumer cannot keep up" means React is busy or the tab is
throttled. In practice this is not the constraint for LLM streams — the producer
is a network socket delivering tokens at human reading speed.

**The real constraint is the middle.** Every hop between your server and the
browser may buffer the whole response before forwarding it.

```
browser ← Caddy ← Next.js ← Hono API ← provider
          ↑      ↑        ↑
        each of these may buffer
```

If even one of them buffers, token-by-token streaming becomes one lump at the
end. The user sees nothing for thirty seconds, then a wall of text —
**indistinguishable from a hung backend.**

This repo hit exactly that. `infra/Caddyfile.layerflow`, in a comment that
reads like a post-mortem:

```caddy
# flush_interval -1: without it Caddy buffers the whole response and
# token-by-token streaming arrives as one lump at the end, which looks
# exactly like a broken backend.
handle {
    reverse_proxy 127.0.0.1:3200 {
        flush_interval -1
    }
}
```

and again for the API host:

```caddy
api.layerflow.dev {
	encode zstd gzip

	reverse_proxy 127.0.0.1:3100 {
		flush_interval -1
	}
```

`flush_interval -1` means **flush immediately, do not batch**. Caddy's default
is to buffer response bodies to compress them; with SSE there is nothing to
compress (the payload is JSON fragments, each tiny and already-compressed by
the provider) and everything to lose.

Three things to know:

1. **Compression and streaming conflict.** `encode zstd gzip` is still on, and
   buffering is what makes compression worthwhile. `flush_interval -1` is the
   explicit override that says "stream this".
2. **`Content-Encoding` will make the client decompress incrementally**, which
   is fine — browsers handle chunked gzip transparently.
3. **Every hop needs the fix.** Caddy is not the only one. Next's
   `runtime = "nodejs"` (not an edge runtime) is required in
   `app/api/[[...route]]/route.ts` for the same reason: an edge runtime may
   buffer or have a different streaming model.

### The heartbeat, again

Buffering proxies and idle timeouts are separate problems. `flush_interval -1`
stops Caddy from holding the body; the 15-second `: keepalive` comment stops an
idle-timeout from killing the connection. You need both.

---

## Aborting a stream

### Client side

`apps/web/components/features/chat/chat-client.tsx`:

```tsx
const controller = new AbortController();
streamAbortRef.current = controller;
// ...
await streamChatMessage({
  sessionId,
  content: text,
  model: active.defaultModel ?? undefined,
  autoSwitch,
  signal: controller.signal,
  onEvent,
});
```

and the abort, in three places:

```tsx
// newSession()
streamAbortRef.current?.abort();

// importRescue()
streamAbortRef.current?.abort();

// chooseModel() — with the reasoning written down:
/**
 * Reset the live stream before switching: abort the current provider call,
 * drop the temporary assistant draft, and clear cached stream state so the
 * next send goes to the NEW model with a clean provider session.
 */
if (streaming) {
  streamAbortRef.current?.abort();
  streamAbortRef.current = null;
  contentRef.current = "";
  setStream(null);
  setMessages((prev) => prev.filter((m) => m.id !== stream?.placeholderId));
}
```

And the catch must not treat an intentional abort as a failure:

```tsx
} catch (err) {
  // An intentional abort (model switched mid-stream) is a clean reset —
  // the temporary draft is already gone; do not surface it as an error.
  if (err instanceof DOMException && err.name === "AbortError") {
    setStream(null);
    return;
  }
  const hasContent = contentRef.current.length > 0;
  const msg = err instanceof Error ? err.message : "";
  const friendlyMsg =
    /fetch|network|ECONNREFUSED|Failed to fetch/i.test(msg)
      ? "Cannot reach the API server. Make sure the backend is running."
      : msg || "Could not reach the chat server.";
  // ...
}
```

Without that `AbortError` check, every model switch would pop an error toast
about a failure the user deliberately caused.

### Server side

`c.req.raw.signal` is the `AbortSignal` for the incoming request. When the
client aborts, the connection closes and the signal fires. Three uses in
`routes/chat/chat.ts`:

```ts
const signal = c.req.raw.signal;
```

```ts
const onAbort = () => {
  clearInterval(heartbeat);
  safeClose();
};
signal.addEventListener("abort", onAbort, { once: true });
```

```ts
} finally {
  clearInterval(heartbeat);
  signal.removeEventListener("abort", onAbort);
  safeClose();
}
```

`{ once: true }` — an abort fires once; the listener does not need to outlive
it. `removeEventListener` in the `finally` is not strictly required for a
one-shot listener, but it keeps the code correct if the flag is ever removed,
and it documents that the listener's lifetime is the stream's.

The most important part is passing it down:

```ts
await runChatMessage({ workspaceId, sessionId, content: body.content, signal, /* ... */ });
```

which reaches the provider adapter, which puts it on the `fetch`:

```ts
res = await fetch(`${baseUrlFor(req)}/chat/completions`, {
  method: "POST",
  headers,
  body: JSON.stringify({ /* ... */ }),
  ...(req.signal ? { signal: req.signal } : {}),
});
```

**The whole chain is one cancellation.** Browser → Caddy → Hono →
`AbortController` → provider `fetch`. A user who hits stop at second two does not
pay for the other eighteen seconds of tokens.

---

## Errors mid-stream

**Once the handler returns a `Response` with status 200, the status is sent.**
You cannot change it to 500. The bytes are already in flight.

This is the rule:

| When it fails | What you can do |
|---|---|
| Before the `Response` is returned | throw `AppError` — normal 4xx/5xx JSON |
| After the first byte | send an in-band `error` **event**, then close normally |

`routes/chat/chat.ts`:

```ts
}).catch((err) => {
  const code = err instanceof AppError ? err.code : "internal_error";
  const message = err instanceof Error ? err.message : "Chat failed";
  emit({ type: "error", code, message });
});
```

`routes/runs/runs.ts`:

```ts
} catch (err) {
  const message = err instanceof Error ? err.message : "Run failed";
  const code = err instanceof AppError ? err.code : "run_failed";
  send("error", { code, message });
} finally {
  controller.close();
}
```

`gateway/router.ts` does the same and additionally releases the budget
reservation, because an aborted provider call must not shrink a job's claim:

```ts
} catch (err) {
  if (!settled && reservation) {
    await releaseBudget({
      reservationId: reservation.reservationId,
      // Return the job's claim too — a failed call must not shrink it.
      jobId: reservation.jobId ?? null,
      jobReservedMicro: reservation.jobReservedMicro ?? 0,
    }).catch(() => undefined);
  }
  const code = err instanceof AppError ? err.code : "provider_error";
  const message = err instanceof Error ? err.message : "stream failed";
  emit({ error: { code, message } });
  // ...
}
```

### What the client does with it

`chat-client.tsx` handles the `error` event by keeping whatever partial text
arrived:

```tsx
case "error": {
  const partial = contentRef.current;
  const errored: UiMessage = {
    id: placeholderId,
    role: "assistant",
    content: partial,
    error: event.message,
    streaming: false,
    createdAt: Date.now(),
    switchedFrom: switchedFrom ?? undefined,
  };
  setMessages((prev) => [
    ...prev.filter((m) => m.id !== placeholderId),
    ...(partial.length > 0 ? [] : [errored]),
  ]);
  if (partial.length > 0) {
    setMessages((prev) => [...prev, errored]);
  }
  setStream(null);
  break;
}
```

A user who got 400 tokens and then a provider error **keeps the 400 tokens** and
sees the error next to them. Discarding partial output on failure is a real UX
bug; the repo avoids it.

### The gateway protocol exception

`/v1/chat/completions` is OpenAI-compatible. It cannot invent an `error` event —
its clients expect OpenAI's shape, so:

```ts
emit({ error: { code, message } });
```

and the HTTP status is still 200, because the stream already started. That is
protocol compliance, not a mistake. If you are writing a new endpoint, you get
to choose; choose the one your clients can parse.

---

## Timeouts specific to streams

An ordinary request has one timeout: how long until the handler returns. A
stream has three different failure modes, and this repo has a timeout for each.

From `apps/api/src/config/env.ts`:

```ts
// Provider-call watchdog (ms). A provider that opens a connection but never
// responds is aborted and marked timed-out so failover moves on instead of
// hanging chat/streams forever.
/** Abort a streaming provider call when no first delta arrives. Default 25000. */
PROVIDER_FIRST_DELTA_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional(),
/** Abort a streaming provider call when no delta arrives for this long. Default 45000. */
PROVIDER_STREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional(),
/** Total budget for non-streaming provider calls. Default 90000. */
PROVIDER_TOTAL_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional(),
```

| Variable | Window | Failure it catches |
|---|---|---|
| `PROVIDER_FIRST_DELTA_TIMEOUT_MS` | time from request → **first** token | provider accepted the connection and went quiet. Rate limits, capacity issues, a blocked network path. |
| `PROVIDER_STREAM_IDLE_TIMEOUT_MS` | time **between** tokens, re-armed on each one | the stream started then stalled mid-answer. Network drop, provider-side hang. |
| `PROVIDER_TOTAL_TIMEOUT_MS` | the whole call, for **non-streaming** adapters only | a provider with no streaming support where the single "delta" is the entire response. |

Defaults live in the watchdog, not in the schema — the schema makes them
optional, the watchdog supplies the fallback:

```ts
const DEFAULT_FIRST_DELTA_MS = 25_000;
const DEFAULT_IDLE_MS = 45_000;
/** Total budget for non-streaming adapter calls (the whole response is one delta). */
const DEFAULT_TOTAL_MS = 90_000;
```

### The implementation

```ts
export function createProviderWatchdog(
  parentSignal: AbortSignal | undefined,
  cfg: WatchdogConfig = {},
): ProviderWatchdog {
  const firstDeltaMs = cfg.firstDeltaMs ?? firstDeltaDefault();
  const idleMs = cfg.idleMs ?? idleDefault();

  const controller = new AbortController();
  let watchdogFired = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const arm = (ms: number, label: string) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      watchdogFired = true;
      controller.abort(new Error(label));
    }, ms);
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", () => controller.abort(parentSignal.reason), { once: true });
    }
  }

  arm(firstDeltaMs, `provider timed out: no response within ${Math.round(firstDeltaMs / 1000)}s`);

  const wrapOnDelta =
    (onDelta: (text: string) => void | Promise<void>) =>
    (text: string): void => {
      arm(idleMs, `provider timed out: stream stalled for ${Math.round(idleMs / 1000)}s`);
      void onDelta(text);
    };

  return {
    signal: controller.signal,
    wrapOnDelta,
    timedOut: () => watchdogFired,
    callerAborted: () => Boolean(parentSignal?.aborted) && !watchdogFired,
    dispose: () => { if (timer) clearTimeout(timer); },
  };
}
```

Four design points:

1. **`arm()` clears the previous timer before setting a new one.** One timer,
   re-armed. Not two timers racing.
2. **The watchdog has its own `AbortController`, a child of the caller's signal.**
   That separation is what makes `timedOut()` and `callerAborted()`
   distinguishable. A user pressing stop is **not** a provider failure, and the
   two must not be conflated — one should move to the next provider, the other
   should just stop.
3. **`wrapOnDelta` is a decorator on the consumer's callback.** The watchdog
   learns about progress without the adapter knowing it exists. The adapter
   keeps calling `handlers.onDelta(text)` and the timer resets underneath.
4. **`dispose()` must be called** when the call settles, or the timer keeps the
   event loop alive.

And the typed error that lets a failover chain catch it specifically:

```ts
/** Typed error for watchdog timeouts — failover chains catch and move on. */
export function providerTimeoutError(): AppError {
  return new AppError(
    504,
    "provider_timeout",
    "The provider did not respond in time — trying the next available model.",
  );
}
```

The message tells the user what is about to happen. It is not `"timeout"`.

The chat router surfaces it as a `switched` or `error` event, because a
mid-stream provider timeout in chat is a failover opportunity, not a crash:

```ts
case "error":
  return { type: "error", code: e.code ?? "internal_error", message: e.message ?? "Chat failed" };
```

and `pickChatModel` / `runChatMessage` in `services/chat/router.ts` skip
providers whose keys are already known dead, so "auto" never wastes a turn on
an account that is out of credits.

### The other two timeouts

**Hono's request deadline**, in `app.ts`:

```ts
// Hard request deadline. SSE routes return their Response immediately and
// stream afterwards, so this only bounds time-to-first-byte for them.
app.use("/api/*", timeout(120_000));
app.use("/v1/*", timeout(120_000));
```

`hono/timeout` is a `Promise.race` between `next()` and a timer that rejects
with an `HTTPException(504)` — which `handleError` turns into
`{"error":{"code":"http_error",...}}`. The comment is important and correct:
**it does not bound a stream's length**, only the time to the first byte.
A five-minute agent run that is streaming happily is not killed by this.

**The platform's own ceiling**, in `apps/web/app/api/[[...route]]/route.ts`:

```ts
export const maxDuration = 120;
```

When Next serves the API in-process, this is the host's limit on the whole
request. It is set to match Hono's `timeout(120_000)` deliberately — they must
not disagree, or one of them is dead code.

---

## The four endpoints, side by side

| | `POST /api/chat/:id/messages` | `POST /api/runs/stream` | `GET /api/agents/:id/stream` | `POST /v1/chat/completions` |
|---|---|---|---|---|
| Mechanism | `ReadableStream` | `ReadableStream` | `streamSSE` | `ReadableStream` |
| Frames | `data:` only | `event:` + `data:` | `event: progress` | OpenAI chunks |
| Terminator | `data: [DONE]` | `done` event | loop ends after 60 | `data: [DONE]` |
| Comments | `: connect`, `: keepalive` every 15 s | `: keepalive` once | none | none |
| Abort | `c.req.raw.signal` → provider | n/a | n/a | provider signal |
| Error | `error` event, partial kept | `error` event | `streamSSE`'s `onError` | OpenAI `{error:{...}}` |
| Client | `fetch` + `getReader()` | manual | `EventSource` | SDK |
| Heartbeat needed? | yes — context build can take seconds | yes — same | no — polls every 2 s | no — provider drives |

---

## Building a new streaming endpoint

1. **Do the auth and validation before the `Response` exists.** `throw
   new AppError(...)` works normally there, and the client gets a proper status.
2. **Enqueue one comment frame immediately** so headers flush. Nothing else
   gives you time-to-first-byte.
3. **Return `new Response(stream, { headers })` with the four SSE headers.**
4. **Latch `closed` and wrap every `enqueue`/`close` in try/catch.** The client
   can leave at any moment.
5. **Listen to `c.req.raw.signal`** for `abort`; clear the heartbeat and close.
6. **Pass that signal to the provider `fetch`** so cancellation actually saves
   money.
7. **Set a heartbeat interval and clear it in a `finally`.**
8. **Convert failures to an in-band `error` frame**, then close normally.
9. **Check the proxy.** `flush_interval -1` in `infra/Caddyfile.layerflow`, and
   `runtime = "nodejs"` in the Next catch-all.
10. **Read it back with a buffer that splits on `\n\n`**, and
    `decoder.decode(value, { stream: true })`.

---

## A summary to remember

| Topic | The point |
|---|---|
| Why stream | time-to-first-token, not total time. Streaming does not make the model faster |
| HTTP streaming | no `Content-Length`; chunked; you cannot call `res.json()` |
| SSE headers | `text/event-stream`, `no-cache, no-transform`, `keep-alive`, `X-Accel-Buffering: no` |
| SSE format | field lines, **blank line terminates**; `: text` is a comment that still flushes |
| `no-transform` | forbids proxies transforming the body — the header that matters most |
| SSE vs WebSocket | SSE when server → client only; plain HTTP; `EventSource`; auto-reconnect |
| `streamSSE` | `TransformStream` + headers + framing, callback is fire-and-forget |
| When not to use `streamSSE` | you need `c.req.raw.signal`, a heartbeat interval, or `onEvent` callbacks |
| Hand-rolled stream | latch `closed`; try/catch every enqueue; always clear the interval in `finally` |
| `: connect` | forces headers out before the first token exists |
| `: keepalive` | defeats proxy idle timeouts while the context window builds |
| `EventSource` | `GET` only, no custom headers — fine for agent progress |
| `fetch` + `getReader()` | required for `POST`; check `res.ok` **before** touching the body |
| Frame buffering | a chunk boundary is not an event boundary; split on `\n\n` with a leftover buffer |
| `decode(value, { stream: true })` | a UTF-8 character can straddle two chunks |
| `Caddy flush_interval -1` | without it streaming looks exactly like a hung backend |
| Compression vs streaming | buffering is what makes compression work; SSE overrides it |
| Abort chain | `AbortController` → `c.req.raw.signal` → provider `fetch` — one cancellation |
| `AbortError` | an intentional abort is not a user-visible error |
| Mid-stream failure | status is already sent; send an `error` frame and close normally |
| Keep partial output | a 400-token answer plus an error beats an empty bubble |
| `PROVIDER_FIRST_DELTA_TIMEOUT_MS` | provider went quiet before the first token (default 25 s) |
| `PROVIDER_STREAM_IDLE_TIMEOUT_MS` | stream stalled mid-answer (default 45 s) |
| `PROVIDER_TOTAL_TIMEOUT_MS` | whole call, non-streaming adapters only (default 90 s) |
| `timeout(120_000)` | bounds time-to-first-byte only, **not** stream length |
| `maxDuration = 120` | the platform ceiling; must agree with Hono's timeout |

---

**Next:** [05 — Background jobs](05-background-jobs.md) →

Framework context: [02 — Hono](02-hono.md) ·
Runtime context: [01 — Node and HTTP](01-node-and-http.md) ·
Async foundations: [1.7 — Async and promises](../01-typescript/07-async-and-promises.md)
