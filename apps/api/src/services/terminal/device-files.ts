import { and, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { deviceCommands } from "../../db/schema/terminal";
import { createId } from "../../db/schema/_helpers";
import { AppError } from "../../middleware/app-error";
import { localExecEnabled, runCommandLocally } from "./local-exec";
import { shSingleQuote } from "./patches";

/**
 * Reading the user's own project files, over the existing command channel.
 *
 * The terminal can only generate a correct change if it knows what the code
 * actually looks like. Handing it that knowledge means reading files off the
 * machine where they live — which is exactly what the `lf` daemon already
 * does for shell commands. So this adds no new agent, no new protocol and no
 * repository on the server: it enqueues a read, waits for the daemon to answer,
 * and returns the text.
 *
 * The alternative — cloning the project onto the server — was rejected on
 * purpose. It is a bigger capability but it puts the user's source code and
 * git credentials on shared infrastructure, and it would mean the terminal
 * works differently at home than it does on a train, which is the opposite of
 * the point.
 */

/** How long to wait for a daemon to claim and finish a read. */
const READ_TIMEOUT_MS = 45_000;

/** Poll cadence while waiting. Matches the daemon's own 3s poll interval. */
const POLL_INTERVAL_MS = 700;

/** Per-file read ceiling, so one enormous file cannot eat the whole budget. */
const MAX_FILE_CHARS = 20_000;

/** Total budget across all files in one request. */
const TOTAL_CONTEXT_CHARS = 90_000;

const ACTIVE_STATUSES = new Set(["pending", "running"]);

/** Reject paths that try to escape the repo. */
function assertSafePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) throw new AppError(400, "bad_path", "Empty path");
  if (trimmed.includes("\0")) throw new AppError(400, "bad_path", "Invalid path");
  // An absolute path or a `..` escape would let the terminal read outside the
  // repository the user pointed it at — including ~/.ssh and .env files.
  // Paths here are repo-relative by contract; anything else is a mistake or an
  // attempt, and neither should silently succeed.
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) {
    throw new AppError(400, "bad_path", `Path must be repo-relative: ${path}`);
  }
  const parts = trimmed.split("/");
  if (parts.includes("..")) {
    throw new AppError(400, "bad_path", `Path must stay inside the repo: ${path}`);
  }
  return parts.join("/");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Enqueue one command and wait for it to settle, returning its output.
 *
 * The wait lives server-side so the browser makes a single request. That
 * matters more than it looks: on a phone the connection drops, the tab gets
 * backgrounded, and a client-side poll-and-retry loop would leave an orphaned
 * command with nobody watching it. One request, one answer.
 */
async function runOnDevice(input: {
  workspaceId: string;
  userId: string;
  command: string;
  cwd?: string;
  deviceId?: string;
  timeoutMs?: number;
}): Promise<{ output: string; exitCode: number; error: string | null; ok: boolean }> {
  // Dev convenience, and the same path local dev already uses for shell mode:
  // with no daemon around, run it here so the feature is testable at a desk.
  if (localExecEnabled()) {
    const result = await runCommandLocally(input.command, input.cwd);
    return {
      output: result.output,
      exitCode: result.exitCode,
      error: result.error,
      ok: result.exitCode === 0,
    };
  }

  const id = createId("cmd");
  await db.insert(deviceCommands).values({
    id,
    workspaceId: input.workspaceId,
    userId: input.userId,
    deviceId: input.deviceId ?? null,
    command: input.command,
    cwd: input.cwd ?? null,
    status: "pending",
  });

  const deadline = Date.now() + (input.timeoutMs ?? READ_TIMEOUT_MS);

  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);

    const row = await db.query.deviceCommands.findFirst({
      where: and(
        eq(deviceCommands.workspaceId, input.workspaceId),
        eq(deviceCommands.id, id),
      ),
    });

    if (!row) {
      return {
        output: "",
        exitCode: 1,
        error: "The command disappeared before it finished.",
        ok: false,
      };
    }

    if (ACTIVE_STATUSES.has(row.status)) continue;

    const ok = row.status === "succeeded" && row.exitCode === 0;
    return {
      output: row.output ?? "",
      exitCode: row.exitCode ?? (ok ? 0 : 1),
      error: row.errorMessage ?? null,
      ok,
    };
  }

  // Leave the row alone — the daemon may still be working and the output is
  // visible in the terminal's command history. Just stop waiting on it.
  return {
    output: "",
    exitCode: 124,
    error:
      "No device picked this up in time. Is the `lf` daemon running on that machine?",
    ok: false,
  };
}

export interface DeviceReadResult {
  path: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  error?: string;
}

/**
 * Read a set of repo-relative files off a device.
 *
 * Files are read one at a time rather than batched into one shell command, so
 * one unreadable path — a file that moved, a typo — cannot take the whole
 * request down with it. The user gets the files that worked and a per-file
 * error for the ones that did not, which is far more useful on a phone than a
 * single opaque failure.
 */
export async function readDeviceFiles(input: {
  workspaceId: string;
  userId: string;
  paths: string[];
  cwd?: string;
  deviceId?: string;
}): Promise<{ files: DeviceReadResult[]; deviceError?: string }> {
  const safePaths = input.paths.map(assertSafePath);
  const files: DeviceReadResult[] = [];
  let budget = TOTAL_CONTEXT_CHARS;
  let deviceError: string | undefined;

  for (const path of safePaths) {
    if (budget <= 0) {
      files.push({
        path,
        content: "",
        sizeBytes: 0,
        truncated: true,
        error: "Context budget exhausted — remove a file and try again.",
      });
      continue;
    }

    // `head -c` bounds what crosses the wire. The path is shell single-quoted,
    // never JSON-quoted: inside double quotes the shell still expands `$` and
    // backticks, so a path like `$(whoami)` or `` `id` `` would execute. Single
    // quotes are inert, and `--` ends option parsing so a filename starting
    // with `-` is not read as a flag.
    const limit = Math.min(MAX_FILE_CHARS, budget);
    const result = await runOnDevice({
      workspaceId: input.workspaceId,
      userId: input.userId,
      command: `head -c ${limit} -- ${shSingleQuote(path)}`,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });

    if (result.error && !result.ok) {
      // A device-level failure applies to every subsequent read, so stop
      // rather than queueing twenty commands nothing will claim.
      deviceError = result.error;
      for (const remaining of safePaths.slice(safePaths.indexOf(path))) {
        files.push({
          path: remaining,
          content: "",
          sizeBytes: 0,
          truncated: false,
          error: result.error,
        });
      }
      break;
    }

    const truncated = result.output.length >= limit;
    const content = truncated
      ? `${result.output}\n… [truncated at ${limit} characters]`
      : result.output;

    budget -= content.length;
    files.push({
      path,
      content,
      sizeBytes: content.length,
      truncated,
    });
  }

  return { files, deviceError };
}

/**
 * List repo files so the user can pick context instead of typing paths from
 * memory.
 *
 * `git ls-files` is the right source when the daemon's cwd is a repo: it is
 * already exactly the tracked file list, respects .gitignore, and needs no
 * find/grep plumbing. The `find` branch is for when it is not.
 */
export async function listDeviceFiles(input: {
  workspaceId: string;
  userId: string;
  cwd?: string;
  deviceId?: string;
}): Promise<{ files: string[]; deviceError?: string }> {
  const result = await runOnDevice({
    workspaceId: input.workspaceId,
    userId: input.userId,
    command:
      "git ls-files 2>/dev/null || find . -type f -not -path '*/.git/*' -not -path '*/node_modules/*' | head -500",
    cwd: input.cwd,
    deviceId: input.deviceId,
  });

  if (!result.ok) {
    return {
      files: [],
      deviceError:
        result.error ??
        "Could not list files. Is the `lf` daemon running and pointing at a project directory?",
    };
  }

  const files = Array.from(
    new Set(
      result.output
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => (line.startsWith("./") ? line.slice(2) : line)),
    ),
  )
    .sort()
    .slice(0, 500);

  return { files };
}

/**
 * Assemble generate context from read files.
 *
 * Each file is wrapped in a header the model can rely on, and paths are
 * included because a diff is only correct if it names the same paths the
 * repository does.
 */
export function buildContextFromFiles(files: DeviceReadResult[]): string {
  return files
    .filter((file) => !file.error)
    .map((file) => `--- ${file.path} ---\n${file.content}`)
    .join("\n\n");
}
