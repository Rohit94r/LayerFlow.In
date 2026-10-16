#!/usr/bin/env node
/**
 * LayerFlow Web Terminal — local execution agent ("the car").
 *
 * The web Virtual Terminal enqueues shell commands into the LayerFlow API.
 * This agent is the counterpart that actually RUNS them on THIS machine:
 *
 *   POST /api/v1/terminal/commands/poll          → claim the next pending command
 *   run it locally with /bin/sh -c               → stream cumulative output back
 *   POST /api/v1/terminal/commands/:id/result    → partial output, then final
 *
 * It mirrors terminal/internal/remote/remote.go (the Go `lf daemon`) in plain
 * Node so you can drive your machine from the browser with zero Go tooling.
 * Run it on the machine you want to control (e.g. your home desktop), then use
 * the Web Terminal from your phone or any browser.
 *
 * Usage:
 *   LF_API_KEY=lf_live_xxx LF_API_URL=http://localhost:3000 pnpm terminal:agent
 *
 * Env:
 *   LF_API_KEY    (required) a workspace API key (lf_live_…). Create one in the
 *                 dashboard under API Keys.
 *   LF_API_URL    (default http://localhost:3000) the LayerFlow API base.
 *   LF_DEVICE_ID  (default: hostname) a stable id for this machine.
 *   LF_CWD        (default: process.cwd()) working dir for commands without one.
 *   LF_POLL_MS    (default 3000) how often to check for new work.
 */

import { spawn } from "node:child_process";
import { hostname } from "node:os";

const API_URL = (process.env.LF_API_URL || "http://localhost:3000").replace(/\/+$/, "");
const API_KEY = process.env.LF_API_KEY;
const DEVICE_ID = process.env.LF_DEVICE_ID || `agent-${hostname()}`;
const DEFAULT_CWD = process.env.LF_CWD || process.cwd();
const POLL_MS = Number(process.env.LF_POLL_MS || 3000);
const MAX_RUNTIME_MS = 15 * 60 * 1000;
const STREAM_INTERVAL_MS = 2000;

if (!API_KEY) {
  console.error(
    "[terminal-agent] LF_API_KEY is required (a workspace lf_live_… key). " +
      "Create one in the dashboard under API Keys.",
  );
  process.exit(1);
}

const log = (...args) => console.log(new Date().toISOString(), "[terminal-agent]", ...args);

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(API_URL + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
      "X-LF-Device": DEVICE_ID,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) {
    const msg = json?.error?.message || `${res.status} ${res.statusText}`;
    throw new Error(`${method} ${path} -> ${res.status}: ${msg}`);
  }
  return json;
}

async function claim() {
  const json = await api("/api/v1/terminal/commands/poll", {
    method: "POST",
    body: { device_id: DEVICE_ID },
  });
  return json?.command ?? null;
}

async function sendResult(id, output, finished, exitCode, error) {
  await api(`/api/v1/terminal/commands/${id}/result`, {
    method: "POST",
    body: { output, finished, exit_code: exitCode, error },
  });
}

/** Run a command locally, streaming cumulative output back to the API. */
function execWithStreaming(command, cwd, id) {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: cwd && cwd.trim() ? cwd : DEFAULT_CWD,
      env: process.env,
    });
    let output = "";
    const append = (chunk) => {
      output += chunk.toString("utf-8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    const streamTimer = setInterval(async () => {
      if (!output) return;
      try {
        await sendResult(id, output, false, 0, null);
      } catch (err) {
        log("stream snapshot failed", err.message);
      }
    }, STREAM_INTERVAL_MS);

    const killTimer = setTimeout(() => child.kill("SIGKILL"), MAX_RUNTIME_MS);

    const finish = (result) => {
      clearInterval(streamTimer);
      clearTimeout(killTimer);
      resolve(result);
    };

    child.on("error", (err) => finish({ output, exitCode: 1, error: err.message }));
    child.on("close", (code) => finish({ output, exitCode: code ?? 0, error: null }));
  });
}

async function execute(cmd) {
  log("claimed", cmd.id, JSON.stringify(cmd.command).slice(0, 80));
  const started = Date.now();
  const { output, exitCode, error } = await execWithStreaming(cmd.command, cmd.cwd, cmd.id);
  try {
    await sendResult(cmd.id, output, true, exitCode, error);
    log("finished", cmd.id, "exit", exitCode, `${Date.now() - started}ms`);
  } catch (err) {
    log("final result failed", cmd.id, err.message);
  }
}

async function loop() {
  for (;;) {
    try {
      const cmd = await claim();
      if (cmd) {
        await execute(cmd);
        continue; // immediately check for more work
      }
    } catch (err) {
      log("claim failed:", err.message);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

log("started", { device: DEVICE_ID, api: API_URL, cwd: DEFAULT_CWD });
log("polling for commands — leave this running while you use the Web Terminal");
loop();

