#!/usr/bin/env node
// Self-test for mock-llm. Node built-ins only.
//
//   node tools/mock-llm/selftest.mjs                     # starts its own server
//   node tools/mock-llm/selftest.mjs http://localhost:4010 [api-key]   # test a running one
//
// Exits 0 when every check passes, 1 otherwise.
import assert from "node:assert/strict";
import { configFromEnv, start } from "./server.mjs";

let base = process.argv[2];
let key = process.argv[3] ?? "";
let stopServer = async () => {};

if (!base) {
  key = "sk-selftest";
  const cfg = { ...configFromEnv({}), port: 0, apiKey: key, delayMs: 0, quiet: true };
  const { httpServer, stop } = start(cfg);
  await new Promise((r) => httpServer.once("listening", r));
  base = `http://127.0.0.1:${httpServer.address().port}`;
  stopServer = stop;
}
base = base.replace(/\/+$/, "");

const headers = { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
const post = (path, body, h = headers) => fetch(`${base}${path}`, { method: "POST", headers: h, body: JSON.stringify(body) });

/** Read an SSE response into the list of JSON chunks (the [DONE] marker is checked separately). */
async function readStream(res) {
  const text = await res.text();
  const lines = text.split("\n").filter((l) => l.startsWith("data: "));
  assert.equal(lines.at(-1), "data: [DONE]", "stream must end with [DONE]");
  return lines.slice(0, -1).map((l) => JSON.parse(l.slice(6)));
}

/** Accumulate streamed tool calls by index, the way a real client must. */
function accumulateToolCalls(chunks) {
  const calls = [];
  for (const c of chunks) {
    for (const tc of c.choices?.[0]?.delta?.tool_calls ?? []) {
      assert.equal(typeof tc.index, "number", "every streamed tool_call delta carries an index");
      const acc = (calls[tc.index] ??= { id: "", name: "", arguments: "" });
      if (tc.id) acc.id = tc.id;
      if (tc.function?.name) acc.name += tc.function.name;
      if (tc.function?.arguments) acc.arguments += tc.function.arguments;
    }
  }
  return calls;
}

const checks = [];
const check = (name, fn) => checks.push({ name, fn });

check("GET /health", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, "ok");
});

check("GET /v1/models", async () => {
  const res = await fetch(`${base}/v1/models`, { headers });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, "list");
  assert.ok(body.data.length > 0 && body.data[0].id);
});

if (key) {
  check("bearer key is enforced", async () => {
    const res = await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer wrong" } });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, "invalid_api_key");
  });
}

check("non-stream reply with usage", async () => {
  const res = await post("/v1/chat/completions", {
    model: "mock-chat",
    messages: [{ role: "user", content: "[[reply:hello world]]" }],
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].message.content, "hello world");
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.ok(body.usage.prompt_tokens > 0 && body.usage.completion_tokens > 0);
});

check("a [[reply:..]] answers the first turn only (agent loops end)", async () => {
  const mk = (extra) =>
    post("/v1/chat/completions", { model: "mock-chat", messages: [{ role: "user", content: "[[reply:TOOL_CALL: x({})]]" }, ...extra] });
  const first = await (await mk([])).json();
  assert.equal(first.choices[0].message.content, "TOOL_CALL: x({})");
  const second = await (await mk([{ role: "assistant", content: "TOOL_CALL: x({})" }, { role: "tool", content: "ok" }])).json();
  assert.ok(!second.choices[0].message.content.includes("TOOL_CALL"));
});
check("stream reply; usage in the final chunk", async () => {
  const res = await post("/v1/chat/completions", {
    model: "mock-chat",
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: "[[tokens:12]]" }],
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const chunks = await readStream(res);
  const text = chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("");
  assert.equal(text.trim().split(/\s+/).length, 12);
  const last = chunks.at(-1);
  assert.deepEqual(last.choices, []);
  assert.equal(last.usage.completion_tokens, 12);
});

check("streamed tool call (index + split arguments), then final answer", async () => {
  const user = { role: "user", content: 'Read it [[tool:read_file {"path":"README.md"}]] then [[tool:run_command {"command":"echo ok"}]]' };
  // Turn 1 → read_file
  let chunks = await readStream(await post("/v1/chat/completions", { model: "mock-coder", stream: true, messages: [user] }));
  let calls = accumulateToolCalls(chunks);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file");
  assert.deepEqual(JSON.parse(calls[0].arguments), { path: "README.md" });
  assert.equal(chunks.at(-2).choices[0].finish_reason, "tool_calls");
  const a1 = { role: "assistant", content: null, tool_calls: [{ id: calls[0].id, type: "function", function: { name: calls[0].name, arguments: calls[0].arguments } }] };
  const t1 = { role: "tool", tool_call_id: calls[0].id, content: "# README\nhello" };
  // Turn 2 → run_command
  chunks = await readStream(await post("/v1/chat/completions", { model: "mock-coder", stream: true, messages: [user, a1, t1] }));
  calls = accumulateToolCalls(chunks);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "run_command");
  const a2 = { role: "assistant", content: null, tool_calls: [{ id: calls[0].id, type: "function", function: { name: calls[0].name, arguments: calls[0].arguments } }] };
  const t2 = { role: "tool", tool_call_id: calls[0].id, content: "ok" };
  // Turn 3 → final text
  chunks = await readStream(await post("/v1/chat/completions", { model: "mock-coder", stream: true, messages: [user, a1, t1, a2, t2] }));
  const text = chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("");
  assert.match(text, /finished after 2 tool call\(s\): read_file, run_command/);
  assert.match(text, /Last tool result: ok/);
});

check("[[parallel]] emits several tool calls with distinct indexes", async () => {
  const user = { role: "user", content: '[[parallel]] [[tool:read_file {"path":"a"}]] [[tool:read_file {"path":"b"}]]' };
  const calls = accumulateToolCalls(await readStream(await post("/v1/chat/completions", { stream: true, messages: [user] })));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => JSON.parse(c.arguments).path), ["a", "b"]);
  assert.notEqual(calls[0].id, calls[1].id);
});

check("non-stream tool call", async () => {
  const res = await post("/v1/chat/completions", { messages: [{ role: "user", content: '[[tool:write_file {"path":"x.txt","content":"hi\\n"}]]' }] });
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "tool_calls");
  assert.equal(body.choices[0].message.tool_calls[0].function.name, "write_file");
  assert.deepEqual(JSON.parse(body.choices[0].message.tool_calls[0].function.arguments), { path: "x.txt", content: "hi\n" });
});

check("[[echo:system]] returns the system prompt", async () => {
  const res = await post("/v1/chat/completions", {
    messages: [
      { role: "system", content: "Project brief: Demo builds a todo app." },
      { role: "user", content: "[[echo:system]]" },
    ],
  });
  assert.equal((await res.json()).choices[0].message.content, "Project brief: Demo builds a todo app.");
});

check("[[error:429]] returns a scripted error", async () => {
  const res = await post("/v1/chat/completions", { messages: [{ role: "user", content: "[[error:429]]" }] });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error.type, "rate_limit_exceeded");
});

check("deterministic: same input, same output", async () => {
  const body = { messages: [{ role: "user", content: "what is 2+2?" }] };
  const a = await (await post("/v1/chat/completions", body)).json();
  const b = await (await post("/v1/chat/completions", body)).json();
  assert.equal(a.choices[0].message.content, b.choices[0].message.content);
  assert.equal(a.id, b.id);
});

check("/_requests records what the app sent, and DELETE clears it", async () => {
  await fetch(`${base}/_requests`, { method: "DELETE" });
  await post("/v1/chat/completions", {
    model: "m1",
    messages: [
      { role: "system", content: "SYS-MARKER" },
      { role: "user", content: "hello inspect" },
    ],
  });
  const seen = (await (await fetch(`${base}/_requests?limit=5`)).json()).requests;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].model, "m1");
  assert.equal(seen[0].messages[0].content, "SYS-MARKER");
  await fetch(`${base}/_requests`, { method: "DELETE" });
  assert.equal((await (await fetch(`${base}/_requests`)).json()).requests.length, 0);
});

check("POST /v1/embeddings", async () => {
  const res = await post("/v1/embeddings", { model: "x", input: ["a", "b"] });
  const body = await res.json();
  assert.equal(body.data.length, 2);
  assert.equal(body.data[0].embedding.length, 1536);
});

let failed = 0;
for (const { name, fn } of checks) {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message.split("\n").join("\n        ")}`);
  }
}
await stopServer();
console.log(failed ? `\n${failed} of ${checks.length} checks failed` : `\nall ${checks.length} checks passed`);
// exitCode, not process.exit(): exiting while sockets are still closing trips
// a libuv assertion on Windows.
process.exitCode = failed ? 1 : 0;
