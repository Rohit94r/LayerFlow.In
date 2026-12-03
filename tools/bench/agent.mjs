// A minimal coding agent for the benchmark: an OpenAI-compatible
// chat/completions loop with four tools that act on one task directory.
// Node built-ins only.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const READ_LIMIT = 100_000; // bytes per read_file call
const OUTPUT_LIMIT = 8_000; // bytes of command output returned to the model
const COMMAND_TIMEOUT_MS = 60_000;

export const SYSTEM_PROMPT = [
  "You are a coding agent working inside a small repository (the current directory).",
  "Use the tools to look at files, change them and run commands. Paths are relative to the repository root.",
  "There is no network access. Node.js is installed; run `node`, `npm test` and shell tools with run_command.",
  "When the task is finished, reply with a one-paragraph summary and no tool calls.",
].join("\n");

export const TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files under a directory (recursive, skips .git and the contents of node_modules).",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Directory, default '.'" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: `Read a text file. Returns at most ${READ_LIMIT} bytes; use offset/limit (in lines) for big files.`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer", description: "First line, 1-based" },
          limit: { type: "integer", description: "Number of lines" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file with the given content (parent directories are created).",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: `Run a shell command in the repository root (timeout ${COMMAND_TIMEOUT_MS / 1000}s). Returns exit code and output.`,
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

/** The shell for run_command: Git Bash on Windows (cmd.exe would break most commands). */
function shell() {
  if (process.env.BENCH_SHELL) return process.env.BENCH_SHELL;
  if (process.platform !== "win32") return "/bin/sh";
  const gitBash = "C:/Program Files/Git/bin/bash.exe";
  return existsSync(gitBash) ? gitBash : true;
}

/**
 * Environment for commands the model runs (and for checks). Deliberately
 * minimal: the provider API key and everything else in the runner's env stays
 * out of reach of model-chosen commands.
 */
export function sandboxEnv(dir, extra = {}) {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "ComSpec", "PATHEXT", "WINDIR", "LANG", "TERM"];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return {
    ...env,
    HOME: dir,
    USERPROFILE: dir,
    TMPDIR: path.join(dir, ".tmp"),
    TEMP: path.join(dir, ".tmp"),
    TMP: path.join(dir, ".tmp"),
    NO_COLOR: "1",
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    NODE_NO_WARNINGS: "1",
    ...extra,
  };
}

function inside(dir, rel) {
  const full = path.resolve(dir, rel ?? ".");
  const root = path.resolve(dir);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error(`path escapes the repository: ${rel}`);
  return full;
}

function listFiles(dir, rel = ".") {
  const out = [];
  const walk = (abs, prefix) => {
    for (const name of readdirSync(abs).sort()) {
      if (name === ".git" || name === ".tmp") continue;
      const p = prefix ? `${prefix}/${name}` : name;
      const full = path.join(abs, name);
      if (statSync(full).isDirectory()) {
        out.push(`${p}/`);
        if (name !== "node_modules") walk(full, p);
      } else out.push(p);
      if (out.length >= 500) return;
    }
  };
  walk(inside(dir, rel), rel === "." ? "" : rel.replace(/\/$/, ""));
  return out.join("\n") || "(empty)";
}

function readFile(dir, { path: rel, offset, limit }) {
  let text = readFileSync(inside(dir, rel), "utf8");
  if (offset || limit) {
    const lines = text.split("\n");
    const start = Math.max(1, Number(offset) || 1);
    const end = limit ? start - 1 + Number(limit) : lines.length;
    text = lines.slice(start - 1, end).join("\n");
  }
  if (text.length > READ_LIMIT) {
    const lines = text.slice(0, READ_LIMIT).split("\n").length;
    return `${text.slice(0, READ_LIMIT)}\n[truncated after about ${lines} lines: use offset/limit or a command to see the rest]`;
  }
  return text;
}

export function runShell(dir, command, extraEnv = {}) {
  mkdirSync(path.join(dir, ".tmp"), { recursive: true });
  const r = spawnSync(command, {
    cwd: dir,
    shell: shell(),
    env: sandboxEnv(dir, extraEnv),
    timeout: COMMAND_TIMEOUT_MS,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  let output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (output.length > OUTPUT_LIMIT) output = `${output.slice(0, OUTPUT_LIMIT)}\n[output truncated]`;
  const code = r.error?.code === "ETIMEDOUT" ? "timeout" : r.status;
  return `exit code: ${code}\n${output}`;
}

/** Run one tool call; always returns a string for the model. */
export function runTool(dir, name, rawArgs, extraEnv) {
  let args;
  try {
    args = rawArgs ? JSON.parse(rawArgs) : {};
  } catch {
    return `error: arguments are not valid JSON: ${String(rawArgs).slice(0, 200)}`;
  }
  try {
    switch (name) {
      case "list_files":
        return listFiles(dir, args.path || ".");
      case "read_file":
        return readFile(dir, args);
      case "write_file": {
        const full = inside(dir, args.path);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, String(args.content ?? ""));
        return `wrote ${args.path} (${Buffer.byteLength(String(args.content ?? ""))} bytes)`;
      }
      case "run_command":
        return runShell(dir, String(args.command ?? ""), extraEnv);
      default:
        return `error: unknown tool ${name}`;
    }
  } catch (err) {
    return `error: ${err.message}`;
  }
}

async function complete(target, messages) {
  const body = { model: target.model, messages, tools: TOOLS, tool_choice: "auto" };
  if (target.temperature !== undefined) body.temperature = target.temperature;
  if (target.maxTokens) body.max_tokens = target.maxTokens;
  const res = await fetch(`${target.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(target.callTimeoutMs ?? 180_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} from the model endpoint: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/**
 * Drive the model through the task's turns. After every call the usage is
 * priced with `budget.cost(usage)` and booked with `budget.charge(usage, cost)`,
 * which throws once the run's spend or token cap is passed. On any error the
 * stats and transcript so far ride along on the error (err.stats, err.messages).
 */
export async function runAgent({ dir, turns, target, maxSteps, budget, extraEnv }) {
  const messages = [{ role: "system", content: SYSTEM_PROMPT }];
  const stats = { steps: 0, toolCalls: {}, tokensIn: 0, tokensOut: 0, cachedIn: 0, costUsd: 0, finished: false };
  try {
    await loop({ dir, turns, target, maxSteps, budget, extraEnv, messages, stats });
  } catch (err) {
    err.stats = stats;
    err.messages = messages;
    throw err;
  }
  return { messages, stats };
}

async function loop({ dir, turns, target, maxSteps, budget, extraEnv, messages, stats }) {
  for (const prompt of turns) {
    messages.push({ role: "user", content: prompt });
    stats.finished = false;
    while (stats.steps < maxSteps) {
      stats.steps++;
      const res = await complete(target, messages);
      const usage = res.usage ?? {};
      stats.tokensIn += usage.prompt_tokens ?? 0;
      stats.tokensOut += usage.completion_tokens ?? 0;
      stats.cachedIn += usage.prompt_tokens_details?.cached_tokens ?? 0;
      const cost = budget.cost(usage);
      stats.costUsd += cost;
      budget.charge(usage, cost);
      const msg = res.choices?.[0]?.message ?? { role: "assistant", content: "" };
      const calls = msg.tool_calls ?? [];
      messages.push({ role: "assistant", content: msg.content ?? "", ...(calls.length ? { tool_calls: calls } : {}) });
      if (calls.length === 0) {
        stats.finished = true;
        break;
      }
      for (const call of calls) {
        const name = call.function?.name ?? "?";
        stats.toolCalls[name] = (stats.toolCalls[name] ?? 0) + 1;
        const result = runTool(dir, name, call.function?.arguments, extraEnv);
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
    }
    if (!stats.finished) break; // out of steps: skip later turns
  }
}
