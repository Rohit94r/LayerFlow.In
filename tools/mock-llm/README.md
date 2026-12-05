# mock-llm

A deterministic, OpenAI-compatible chat server. It is the LLM for the local E2E
stack and the k6 load tests. It never calls a real model and never costs money.

Node built-ins only: no `npm install`.

```bash
node tools/mock-llm/server.mjs                  # http://localhost:4010
node tools/mock-llm/selftest.mjs                # 12 checks against an in-process server
node tools/mock-llm/selftest.mjs http://localhost:4010 sk-mock   # against a running one
```

In Docker (this is what `infra/compose.local-e2e.yml` runs):

```bash
docker build -t layerflow/mock-llm tools/mock-llm
docker run --rm -p 4010:4010 -e MOCK_API_KEY=sk-mock layerflow/mock-llm
```

## Endpoints

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | `{"status":"ok"}`, no auth |
| GET | `/v1/models` | ids from `MOCK_MODELS` |
| POST | `/v1/chat/completions` | non-stream, or SSE with `"stream": true` |
| POST | `/v1/embeddings` | deterministic vectors, `MOCK_EMBED_DIM` wide |
| GET / DELETE | `/_requests?limit=N` | the last 200 chat requests the mock received (`messages`, `tools`, `model`), no auth; DELETE clears. For E2E assertions on what the app really sent (system prompt, injected context) |

The `/v1` prefix is optional. Any model id is accepted.

Streams use the OpenAI chunk format. Tool calls stream with `index`: a first
delta carries `id` and `function.name`, and the arguments follow in pieces.
The last chunk before `[DONE]` has `"choices": []` and the `usage` object.

## Scripting a conversation: markers

The reply is decided by markers in the **last user message**. The same input
always gives the same output.

| Marker | Effect |
|---|---|
| `[[tool:read_file {"path":"README.md"}]]` | ask the client to call `read_file` with these arguments |
| `[[tool:write_file {"path":"hello.txt","content":"hi\n"}]]` | same, `write_file` |
| `[[tool:run_command {"command":"echo ok"}]]` | same, `run_command` |
| `[[parallel]]` | emit all `[[tool:...]]` calls in one turn (default: one per turn) |
| `[[reply:any text]]` | reply with exactly this text on the first turn. Once the assistant has already spoken after that user message (an agent loop), the next turn is a plain answer, so a text `TOOL_CALL: name({...})` reply runs the tool once and then finishes |
| `[[echo:system]]` | reply with the system prompt (check that project context was injected) |
| `[[echo:user]]` | reply with the last user message |
| `[[tokens:200]]` | reply with exactly 200 words (one stream chunk each) |
| `[[slow:3000]]` | wait 3 s before answering (watchdog tests) |
| `[[error:429]]` | fail with that HTTP status and an OpenAI-style error body |
| *(none)* | `Mock reply to: <your message>. w0 w1 … w23` |

**Tool flow.** With N tool markers, turn *k* emits marker *k*, where *k* is the
number of assistant tool-call messages after the last user message. When all N
have run and their results are in the conversation, the reply is a final answer:

```
Mock agent finished after 3 tool call(s): read_file, write_file, run_command. Last tool result: …
```

A full CLI agent script, for example:

```
Fix the greeting [[tool:read_file {"path":"README.md"}]] [[tool:write_file {"path":"hello.txt","content":"hello\n"}]] [[tool:run_command {"command":"cat hello.txt"}]]
```

## Configuration

| Variable | Default | |
|---|---|---|
| `PORT` | `4010` | HTTP port |
| `MOCK_TLS_PORT` | unset | also serve HTTPS on this port |
| `MOCK_CERT_DIR` | `/certs` | where the generated `ca.crt`, `server.crt`, `server.key` live |
| `MOCK_API_KEY` | unset | when set, require `Authorization: Bearer <key>` |
| `MOCK_MODELS` | `mock-chat,mock-coder` | what `/v1/models` lists |
| `MOCK_CHUNK_DELAY_MS` | `10` | delay between stream chunks |
| `MOCK_EMBED_DIM` | `1536` | embedding width |
| `MOCK_QUIET` | unset | `1` turns off request logging |

## Why HTTPS

The admin panel only accepts `https://` provider base URLs. With
`MOCK_TLS_PORT` set, the server creates a throwaway CA and a certificate for
`mock-llm` and `localhost` (via `openssl`, present in the image) on first start.
The app containers trust it with `NODE_EXTRA_CA_CERTS=/certs/ca.crt`, so the
admin can register `https://mock-llm:4443/v1` as an OpenAI-compatible provider
in the E2E stack. The CA is test-only and is generated fresh per volume; it is
never committed.
