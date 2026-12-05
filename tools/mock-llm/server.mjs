#!/usr/bin/env node
// mock-llm — a deterministic, OpenAI-compatible chat server for E2E and load tests.
//
// Node built-ins only (no npm install). It never calls a real model and never
// costs money. Everything it says is decided by "markers" in the LAST user
// message, so a test can script an exact conversation:
//
//   [[tool:read_file {"path":"README.md"}]]   ask the client to call a tool
//   [[tool:write_file {"path":"a.txt","content":"hi\n"}]]
//   [[tool:run_command {"command":"echo ok"}]]
//   [[parallel]]          emit every [[tool:...]] in ONE turn (default: one per turn)
//   [[reply:any text]]    reply with exactly this text (first turn only; agent loops get a plain answer next)
//   [[echo:system]]       reply with the system prompt (to assert injected context)
//   [[echo:user]]         reply with the last user message
//   [[tokens:200]]        reply with exactly 200 words (load tests)
//   [[slow:3000]]         wait 3000 ms before the first byte (watchdog tests)
//   [[error:429]]         fail with this HTTP status and an OpenAI-style error body
//
// Tool flow: with N [[tool:...]] markers, turn k (k = number of assistant
// tool-call messages after the last user message) emits marker k. Once every
// marker has been emitted and the tool results came back, the reply is a final
// text answer that names the tools and quotes the last tool result.
//
// Endpoints:
//   GET  /health                   {"status":"ok"}
//   GET  /v1/models                model list (MOCK_MODELS)
//   POST /v1/chat/completions      non-stream and SSE stream (usage in the last chunk)
//   POST /v1/embeddings            deterministic vectors (MOCK_EMBED_DIM)
// The /v1 prefix is optional, so a base URL with or without /v1 both work.
//
// Environment:
//   PORT=4010                plain HTTP port
//   MOCK_TLS_PORT=4443       also serve HTTPS (self-signed, generated with openssl
//                            into MOCK_CERT_DIR on first start). Unset = HTTP only.
//   MOCK_CERT_DIR=/certs     where ca.crt / server.crt / server.key live
//   MOCK_API_KEY=            if set, require "Authorization: Bearer <key>"
//   MOCK_MODELS=mock-chat,mock-coder
//   MOCK_CHUNK_DELAY_MS=10   delay between streamed chunks
//   MOCK_EMBED_DIM=1536
//   MOCK_QUIET=1             no per-request log lines

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_REPLY_WORDS = 24;

// ---------------------------------------------------------------- helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Rough, deterministic token estimate: 1 token per 4 characters, minimum 1. */
function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? "").length / 4));
}

/** OpenAI content can be a string or an array of parts. Return plain text. */
function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : ""))
      .join("");
  }
  return "";
}

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function openAiError(res, status, message, type = "invalid_request_error", code = null) {
  json(res, status, { error: { message, type, param: null, code } });
}

async function readBody(req, limitBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------- the script

/** Parse every marker out of the last user message. Pure; exported for the self-test. */
export function parseMarkers(text) {
  const tools = [];
  const toolRe = /\[\[tool:([\w.-]+)(?:\s+(\{[\s\S]*?\}))?\]\]/g;
  for (const m of text.matchAll(toolRe)) {
    tools.push({ name: m[1], arguments: m[2] ?? "{}" });
  }
  const one = (re) => {
    const m = re.exec(text);
    return m ? m[1] : undefined;
  };
  return {
    tools,
    parallel: /\[\[parallel\]\]/.test(text),
    reply: one(/\[\[reply:([\s\S]*?)\]\]/),
    echo: one(/\[\[echo:(system|user)\]\]/),
    tokens: one(/\[\[tokens:(\d+)\]\]/),
    slowMs: one(/\[\[slow:(\d+)\]\]/),
    errorStatus: one(/\[\[error:(\d{3})\]\]/),
  };
}

/**
 * Decide the assistant's next turn from the conversation. Pure and
 * deterministic: the same messages always give the same answer.
 * Returns { content, toolCalls, slowMs, errorStatus }.
 */
export function planTurn(messages) {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUser = i;
      break;
    }
  }
  const userText = lastUser >= 0 ? textOf(messages[lastUser].content) : "";
  const systemText = messages
    .filter((m) => m?.role === "system")
    .map((m) => textOf(m.content))
    .join("\n");
  const after = lastUser >= 0 ? messages.slice(lastUser + 1) : [];
  const toolTurnsDone = after.filter(
    (m) => m?.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0,
  ).length;
  const toolResults = after.filter((m) => m?.role === "tool");

  const mk = parseMarkers(userText);
  const turn = {
    content: "",
    toolCalls: [],
    slowMs: mk.slowMs ? Number(mk.slowMs) : 0,
    errorStatus: mk.errorStatus ? Number(mk.errorStatus) : 0,
  };

  // 1. Tool calls still to emit?
  if (mk.tools.length > 0) {
    const pending = mk.parallel
      ? toolTurnsDone === 0
        ? mk.tools
        : []
      : toolTurnsDone < mk.tools.length
        ? [mk.tools[toolTurnsDone]]
        : [];
    if (pending.length > 0) {
      turn.toolCalls = pending.map((t, i) => ({
        id: `call_mock_${toolTurnsDone}_${i}`,
        type: "function",
        function: { name: t.name, arguments: t.arguments },
      }));
      return turn;
    }
    // 2. Every tool ran: final answer.
    const names = mk.tools.map((t) => t.name).join(", ");
    const last = toolResults.length > 0 ? textOf(toolResults[toolResults.length - 1].content) : "";
    turn.content =
      `Mock agent finished after ${mk.tools.length} tool call(s): ${names}.` +
      (last ? ` Last tool result: ${last.slice(0, 200)}` : " No tool results were returned.");
    return turn;
  }

  // 3. Plain replies. A [[reply:..]] answers the first turn only: an agent that
  // loops (text TOOL_CALL protocol) gets a plain final answer on the next turn
  // instead of the same reply forever.
  const answered = after.some((m) => m?.role === "assistant");
  if (mk.reply !== undefined && answered) {
    turn.content = "Mock agent: done. The tool result was received.";
  } else if (mk.reply !== undefined) {
    turn.content = mk.reply;
  } else if (mk.echo === "system") {
    turn.content = systemText ? systemText.slice(0, 4000) : "(no system prompt)";
  } else if (mk.echo === "user") {
    turn.content = userText.slice(0, 4000);
  } else {
    const n = mk.tokens ? Math.min(Number(mk.tokens), 8000) : DEFAULT_REPLY_WORDS;
    const words = [];
    for (let i = 0; i < n; i++) words.push(`w${i % 100}`);
    const head = userText ? `Mock reply to: ${userText.replace(/\s+/g, " ").slice(0, 60)}. ` : "";
    turn.content = mk.tokens ? words.join(" ") : head + words.join(" ");
  }
  return turn;
}

/** Split text into stream chunks of one word each (keeps the spaces). */
function chunkText(text) {
  if (!text) return [];
  return text.match(/\S+\s*|\s+/g) ?? [text];
}

/** Split tool arguments into ~3 pieces so clients must accumulate by index. */
function splitArgs(args) {
  if (args.length < 3) return [args];
  const a = Math.ceil(args.length / 3);
  return [args.slice(0, a), args.slice(a, 2 * a), args.slice(2 * a)].filter(Boolean);
}

// ---------------------------------------------------------------- handlers

function checkAuth(req, res, apiKey) {
  if (!apiKey) return true;
  const header = req.headers.authorization ?? "";
  if (header === `Bearer ${apiKey}`) return true;
  openAiError(res, 401, "Incorrect API key provided.", "invalid_request_error", "invalid_api_key");
  return false;
}

/**
 * Ring buffer of the chat requests the mock received (what the app really sent:
 * system prompt, messages, tools), for E2E assertions such as "the repository
 * chunk reached the model". GET /_requests?limit=N, DELETE /_requests.
 */
const RECEIVED_MAX = 200;
const received = [];

async function handleChat(req, res, cfg) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (err) {
    return openAiError(res, err.status ?? 400, "Request body must be JSON.");
  }
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    return openAiError(res, 400, "'messages' must be a non-empty array.");
  }
  received.push({ at: new Date().toISOString(), model: body.model ?? null, stream: !!body.stream, messages: body.messages, tools: body.tools ?? null });
  if (received.length > RECEIVED_MAX) received.shift();
  const model = typeof body.model === "string" && body.model ? body.model : cfg.models[0];
  const turn = planTurn(body.messages);

  if (turn.slowMs > 0) await sleep(Math.min(turn.slowMs, 120_000));
  if (turn.errorStatus >= 400) {
    const type = turn.errorStatus === 429 ? "rate_limit_exceeded" : "mock_error";
    return openAiError(res, turn.errorStatus, `Mock error ${turn.errorStatus} (scripted).`, type);
  }

  const promptTokens = estimateTokens(JSON.stringify(body.messages) + JSON.stringify(body.tools ?? ""));
  const completionTokens = turn.toolCalls.length
    ? estimateTokens(JSON.stringify(turn.toolCalls))
    : Math.max(1, chunkText(turn.content).filter((c) => c.trim()).length);
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
  const id = `chatcmpl-mock-${createHash("sha256").update(JSON.stringify(body.messages)).digest("hex").slice(0, 16)}`;
  const created = Math.floor(Date.now() / 1000);
  const finishReason = turn.toolCalls.length ? "tool_calls" : "stop";

  if (!body.stream) {
    return json(res, 200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: turn.toolCalls.length ? null : turn.content,
            ...(turn.toolCalls.length ? { tool_calls: turn.toolCalls } : {}),
          },
          finish_reason: finishReason,
        },
      ],
      usage,
    });
  }

  // ---- SSE stream, OpenAI chunk format
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  let closed = false;
  res.on("close", () => {
    closed = true;
  });
  const send = (delta, finish = null) => {
    if (closed) return;
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    );
  };

  send({ role: "assistant", content: "" });
  if (turn.toolCalls.length) {
    for (const [index, call] of turn.toolCalls.entries()) {
      send({
        tool_calls: [{ index, id: call.id, type: "function", function: { name: call.function.name, arguments: "" } }],
      });
      for (const piece of splitArgs(call.function.arguments)) {
        if (cfg.delayMs) await sleep(cfg.delayMs);
        send({ tool_calls: [{ index, function: { arguments: piece } }] });
      }
    }
  } else {
    for (const piece of chunkText(turn.content)) {
      if (closed) break;
      if (cfg.delayMs) await sleep(cfg.delayMs);
      send({ content: piece });
    }
  }
  send({}, finishReason);
  if (!closed) {
    // Usage rides in the final chunk with empty choices — the OpenAI
    // `stream_options.include_usage` shape. Sent always: clients that did not
    // ask for it ignore a chunk with no choices.
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

async function handleEmbeddings(req, res, cfg) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (err) {
    return openAiError(res, err.status ?? 400, "Request body must be JSON.");
  }
  const inputs = Array.isArray(body?.input) ? body.input : [body?.input ?? ""];
  const data = inputs.map((input, index) => {
    // Deterministic unit-ish vector from a hash chain of the input.
    const vec = new Array(cfg.embedDim);
    let seed = createHash("sha256").update(String(input)).digest();
    for (let i = 0; i < cfg.embedDim; i++) {
      if (i % 32 === 0 && i > 0) seed = createHash("sha256").update(seed).digest();
      vec[i] = (seed[i % 32] - 127.5) / 127.5;
    }
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
    return { object: "embedding", index, embedding: vec.map((v) => v / norm) };
  });
  const tokens = inputs.reduce((s, i) => s + estimateTokens(i), 0);
  json(res, 200, {
    object: "list",
    data,
    model: body?.model ?? "mock-embed",
    usage: { prompt_tokens: tokens, total_tokens: tokens },
  });
}

export function createHandler(cfg) {
  return async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://mock");
    const route = url.pathname.replace(/^\/v1(?=\/)/, "").replace(/\/+$/, "") || "/";
    if (!cfg.quiet) {
      res.on("finish", () =>
        console.log(`${new Date().toISOString()} ${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`),
      );
    }
    try {
      if (req.method === "GET" && (route === "/health" || route === "/")) {
        return json(res, 200, { status: "ok", service: "mock-llm" });
      }
      if (route === "/_requests") {
        if (req.method === "DELETE") {
          received.length = 0;
          return json(res, 200, { cleared: true });
        }
        const limit = Math.max(1, Math.min(RECEIVED_MAX, Number(url.searchParams.get("limit") ?? RECEIVED_MAX)));
        return json(res, 200, { requests: received.slice(-limit) });
      }
      if (!checkAuth(req, res, cfg.apiKey)) return;
      if (req.method === "GET" && route === "/models") {
        return json(res, 200, {
          object: "list",
          data: cfg.models.map((id) => ({ id, object: "model", created: 1700000000, owned_by: "mock-llm" })),
        });
      }
      if (req.method === "POST" && route === "/chat/completions") return await handleChat(req, res, cfg);
      if (req.method === "POST" && route === "/embeddings") return await handleEmbeddings(req, res, cfg);
      return openAiError(res, 404, `Unknown route ${req.method} ${url.pathname}`);
    } catch (err) {
      if (!res.headersSent) openAiError(res, 500, `mock-llm internal error: ${err?.message ?? err}`, "server_error");
      else res.end();
    }
  };
}

export function configFromEnv(env = process.env) {
  return {
    port: Number(env.PORT ?? 4010),
    tlsPort: env.MOCK_TLS_PORT ? Number(env.MOCK_TLS_PORT) : 0,
    certDir: env.MOCK_CERT_DIR ?? "/certs",
    apiKey: env.MOCK_API_KEY ?? "",
    models: (env.MOCK_MODELS ?? "mock-chat,mock-coder")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    delayMs: Number(env.MOCK_CHUNK_DELAY_MS ?? 10),
    embedDim: Number(env.MOCK_EMBED_DIM ?? 1536),
    quiet: env.MOCK_QUIET === "1",
  };
}

/**
 * Make (once) a tiny CA and a server cert for the names "mock-llm" and
 * "localhost", so an https base URL works inside the E2E stack. Clients trust
 * it via NODE_EXTRA_CA_CERTS=<certDir>/ca.crt. Needs the openssl binary
 * (present in the Docker image); returns null when it is missing.
 */
function ensureCerts(certDir) {
  const ca = path.join(certDir, "ca.crt");
  const crt = path.join(certDir, "server.crt");
  const key = path.join(certDir, "server.key");
  if (existsSync(ca) && existsSync(crt) && existsSync(key)) return { crt, key };
  try {
    mkdirSync(certDir, { recursive: true });
    const run = (...args) => execFileSync("openssl", args, { stdio: "pipe" });
    const caKey = path.join(certDir, "ca.key");
    const csr = path.join(certDir, "server.csr");
    const ext = path.join(certDir, "server.ext");
    run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=mock-llm test CA",
      "-keyout", caKey, "-out", ca);
    run("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=mock-llm", "-keyout", key, "-out", csr);
    writeFileSync(ext, "subjectAltName=DNS:mock-llm,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
    run("x509", "-req", "-in", csr, "-CA", ca, "-CAkey", caKey, "-CAcreateserial", "-days", "3650",
      "-extfile", ext, "-out", crt);
    console.log(`mock-llm: generated test CA + server cert in ${certDir} (trust ${ca})`);
    return { crt, key };
  } catch (err) {
    console.warn(`mock-llm: TLS disabled — could not create certs (${err.message.split("\n")[0]})`);
    return null;
  }
}

export function start(cfg = configFromEnv()) {
  const handler = createHandler(cfg);
  const servers = [];
  const httpServer = http.createServer(handler);
  httpServer.keepAliveTimeout = 65_000;
  httpServer.listen(cfg.port, "0.0.0.0", () => {
    if (!cfg.quiet) console.log(`mock-llm: http  on :${httpServer.address().port}`);
  });
  servers.push(httpServer);
  if (cfg.tlsPort) {
    const certs = ensureCerts(cfg.certDir);
    if (certs) {
      const httpsServer = https.createServer(
        { cert: readFileSync(certs.crt), key: readFileSync(certs.key) },
        handler,
      );
      httpsServer.listen(cfg.tlsPort, "0.0.0.0", () => {
        if (!cfg.quiet) console.log(`mock-llm: https on :${cfg.tlsPort}`);
      });
      servers.push(httpsServer);
    }
  }
  const stop = () =>
    Promise.all(
      servers.map(
        (s) =>
          new Promise((r) => {
            s.close(() => r());
            s.closeAllConnections?.();
          }),
      ),
    );
  return { servers, httpServer, stop };
}

// Run when executed directly (not when imported by the self-test).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { stop } = start();
  const shutdown = () => {
    stop().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
