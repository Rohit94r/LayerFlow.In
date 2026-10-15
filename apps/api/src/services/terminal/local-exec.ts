import { spawn } from "node:child_process";

/**
 * Dev-only local command execution for the Web Virtual Terminal.
 *
 * Normally the browser enqueues a command and an `lf` daemon (the "car")
 * claims it and runs it on the user's machine. In local development there is
 * often no daemon running, so a command would sit `pending` forever and the
 * terminal would show no response. When `LF_TERMINAL_EXEC=local` is set — and
 * we are NOT in production — the API executes the command right here in the
 * Node process instead, so the web terminal responds immediately.
 *
 * SECURITY: this is strictly gated. It is disabled in production no matter what
 * and requires an explicit opt-in env var in development. It runs arbitrary
 * shell inside the API process, so only ever enable it on a machine you trust
 * (your own dev box). The real, production path stays driver/car: a remote
 * `lf` daemon executes on the user's machine, never on shared infra.
 */

const MAX_RUNTIME_MS = 60_000;
const MAX_OUTPUT_CHARS = 2_000_000;

export function localExecEnabled(): boolean {
  // Hard production guard first — local exec can never run in prod, full stop.
  if (process.env.NODE_ENV === "production") return false;
  return process.env.LF_TERMINAL_EXEC === "local";
}

export interface LocalExecResult {
  output: string;
  exitCode: number;
  error: string | null;
  timedOut: boolean;
}

/** Run a shell command locally and resolve with its combined output + exit code. */
export function runCommandLocally(command: string, cwd?: string): Promise<LocalExecResult> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: cwd && cwd.trim() ? cwd : process.cwd(),
      env: process.env,
    });

    let output = "";
    let timedOut = false;

    const append = (chunk: Buffer) => {
      output += chunk.toString("utf-8");
      if (output.length > MAX_OUTPUT_CHARS) {
        output = output.slice(0, MAX_OUTPUT_CHARS) + "\n… [output truncated]";
      }
    };

    child.stdout.on("data", append);
    child.stderr.on("data", append);

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, MAX_RUNTIME_MS);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ output, exitCode: 1, error: err.message, timedOut });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        output,
        exitCode: timedOut ? 124 : (code ?? 0),
        error: timedOut ? `command timed out after ${MAX_RUNTIME_MS}ms` : null,
        timedOut,
      });
    });
  });
}
