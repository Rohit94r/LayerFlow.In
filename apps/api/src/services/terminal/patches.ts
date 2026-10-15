import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { deviceCommands, terminalPatches, type TerminalPatchRow } from "../../db/schema/terminal";
import { AppError } from "../../middleware/app-error";

/**
 * Stored patches from the web Virtual Terminal.
 *
 * The point of storing them is that a patch must outlive the tab that made it.
 * Everything else here is in service of one property: a patch that exists is a
 * patch you can still apply tomorrow, from another device, with the browser
 * closed.
 */

/** Matches the route's validation cap on `device_commands.command`. */
const MAX_COMMAND_CHARS = 256_000;

/** Temp file the daemon decodes the patch into. */
const PATCH_TMP_FILE = ".lf-change.patch";

/**
 * Shell single-quote a value.
 *
 * Everything interpolated into the apply command goes through this. The diff
 * itself is base64 (so no quote, backtick or newline in it can escape), but the
 * repo path and commit message are user text and are quoted directly.
 */
export function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function utf8ToBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Does this look like a unified diff `git apply` would accept? */
export function looksLikePatch(value: string): boolean {
  const hasGitHeader = /(^|\n)diff --git /.test(value);
  const hasUnifiedMarkers =
    /(^|\n)--- /.test(value) && /(^|\n)\+\+\+ /.test(value) && /(^|\n)@@ /.test(value);
  return hasGitHeader || hasUnifiedMarkers;
}

export interface ApplyPatchOptions {
  patch: string;
  repoPath?: string;
  branch?: string;
  commitMessage?: string;
  /** Commit and push, or apply and stop so a human can review the diff. */
  push?: boolean;
}

/**
 * Build the shell command a device runs to apply a patch.
 *
 * `push` defaults to false deliberately. "Apply" leaves the change sitting on
 * the branch for a human to look at; "push" puts it on a remote. These are not
 * the same risk, and making the irreversible one the single-press default is
 * the kind of thing that is fine until the day it is not.
 *
 * Returns null when the command would exceed the device-command cap. The UI
 * falls back to offering a download in that case rather than truncating a diff
 * and applying half of it — a partial apply is far worse than no apply.
 */
export function buildApplyPatchCommand(opts: ApplyPatchOptions): string | null {
  const raw = opts.patch;
  // Emptiness is judged on the trimmed value, but the value that gets encoded
  // is not the trimmed one.
  //
  // This is the bug this line used to have. `patch.trim()` was passed straight
  // to base64, which silently removed the trailing newline — and a unified
  // diff that does not end in a newline is corrupt as far as `git apply` is
  // concerned, so every patch failed with "corrupt patch at line N". The
  // failure looks like a malformed model response, so it reads as a generation
  // quality problem and nobody thinks to check the transport.
  if (!raw || !raw.trim()) return null;

  // Strip leading blank lines left by fence extraction, and guarantee exactly
  // one trailing newline.
  const patch = raw.replace(/^\n+/, "").replace(/\s*$/, "\n");

  const encoded = utf8ToBase64(patch);
  const repoPath = (opts.repoPath ?? "").trim();
  const commitMessage =
    (opts.commitMessage ?? "").trim() || "chore: apply LayerFlow-generated change";
  const branch = (opts.branch ?? "").trim();
  const push = opts.push ?? false;

  const lines: string[] = ["set -e"];
  if (repoPath) lines.push(`cd ${shSingleQuote(repoPath)}`);
  lines.push(`echo ${shSingleQuote(encoded)} | base64 -d > ${PATCH_TMP_FILE}`);

  // --check first: `git apply` reports what it would do and touches nothing,
  // so a patch that does not apply cleanly fails before the repo is modified
  // rather than halfway through being modified.
  lines.push(`git apply --check --whitespace=nowarn ${PATCH_TMP_FILE}`);
  lines.push(`git apply --whitespace=nowarn ${PATCH_TMP_FILE}`);
  lines.push(`rm -f ${PATCH_TMP_FILE}`);
  lines.push("git add -A");
  lines.push(`git commit -m ${shSingleQuote(commitMessage)}`);

  if (push) {
    lines.push(branch ? `git push origin ${shSingleQuote(branch)}` : "git push");
  }

  const command = lines.join("\n");
  return command.length <= MAX_COMMAND_CHARS ? command : null;
}

export interface SavePatchInput {
  workspaceId: string;
  userId: string;
  title: string;
  instruction: string;
  patch: string;
  summary: string;
  provider: string;
  model: string;
  costMicro: number;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
}

/**
 * Persist a generated patch.
 *
 * Called by the generate endpoint before it returns, so the caller always has
 * an id. Generation is the expensive part — a real model call — and losing its
 * output to a closed tab is the one failure this whole feature exists to
 * prevent.
 */
export async function savePatch(input: SavePatchInput): Promise<TerminalPatchRow> {
  const [row] = await db
    .insert(terminalPatches)
    .values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      title: (input.title || input.summary || "Untitled change").slice(0, 200),
      instruction: input.instruction,
      patch: input.patch,
      summary: input.summary,
      provider: input.provider,
      model: input.model,
      costMicro: input.costMicro,
      tokensIn: input.tokensIn,
      tokensOut: input.tokensOut,
      latencyMs: input.latencyMs,
      looksValid: looksLikePatch(input.patch),
      state: "ready",
    })
    .returning();

  if (!row) throw new AppError(500, "insert_failed", "Could not save the patch");
  return row;
}

export interface ListPatchesOptions {
  /** Omit to include every state, including discarded ones. */
  state?: TerminalPatchRow["state"];
  limit?: number;
  offset?: number;
}

export async function listPatches(
  workspaceId: string,
  opts: ListPatchesOptions = {},
): Promise<TerminalPatchRow[]> {
  const filters = [eq(terminalPatches.workspaceId, workspaceId)];
  if (opts.state) filters.push(eq(terminalPatches.state, opts.state));

  return db.query.terminalPatches.findMany({
    where: and(...filters),
    orderBy: [desc(terminalPatches.createdAt)],
    limit: opts.limit ?? 50,
    offset: opts.offset ?? 0,
  });
}

export async function getPatch(
  workspaceId: string,
  id: string,
): Promise<TerminalPatchRow | null> {
  const row = await db.query.terminalPatches.findFirst({
    where: and(
      eq(terminalPatches.workspaceId, workspaceId),
      eq(terminalPatches.id, id),
    ),
  });
  return row ?? null;
}

export async function renamePatch(
  workspaceId: string,
  id: string,
  patch: { title?: string; state?: "ready" | "discarded" },
): Promise<TerminalPatchRow | null> {
  const values: Partial<TerminalPatchRow> = { updatedAt: new Date() };
  if (patch.title !== undefined) values.title = patch.title;
  if (patch.state !== undefined) values.state = patch.state;

  const [row] = await db
    .update(terminalPatches)
    .set(values)
    .where(
      and(
        eq(terminalPatches.workspaceId, workspaceId),
        eq(terminalPatches.id, id),
      ),
    )
    .returning();

  return row ?? null;
}

export interface ApplyPatchInput {
  workspaceId: string;
  userId: string;
  patchId: string;
  deviceId?: string;
  repoPath?: string;
  branch?: string;
  commitMessage?: string;
  push?: boolean;
}

/**
 * Send a stored patch to a device and record that it is on its way.
 *
 * The patch is marked `applied` at enqueue time, not at completion. That is
 * intentional and is the only slightly surprising thing in this file: the
 * command is the authoritative outcome, and the patch row is a label on it. If
 * the two ever disagree, the command's `exit_code` is the truth and the UI
 * reads that, not this state. Writing `applied` later would mean polling a
 * second resource for something the caller is already polling.
 */
export async function applyPatch(
  input: ApplyPatchInput,
): Promise<{ commandId: string; patch: TerminalPatchRow }> {
  const patch = await getPatch(input.workspaceId, input.patchId);
  if (!patch) throw new AppError(404, "not_found", "Patch not found");

  if (patch.state === "discarded") {
    throw new AppError(409, "patch_discarded", "That patch was discarded");
  }

  if (!patch.looksValid) {
    // Pushing a malformed diff is not a useful failure — `git apply` would
    // reject it and the user would learn nothing about why. Say it here.
    throw new AppError(
      422,
      "not_a_diff",
      "This does not look like a unified diff, so it cannot be applied. Regenerate it, or download and apply by hand.",
    );
  }

  const command = buildApplyPatchCommand({
    patch: patch.patch,
    repoPath: input.repoPath,
    branch: input.branch,
    commitMessage: input.commitMessage,
    push: input.push,
  });

  if (!command) {
    throw new AppError(
      413,
      "patch_too_large",
      "This patch is too large to send through the device channel. Download it and run `git apply` instead.",
    );
  }

  const [row] = await db
    .insert(deviceCommands)
    .values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      deviceId: input.deviceId ?? null,
      command,
      cwd: input.repoPath ?? null,
      status: "pending",
    })
    .returning();

  if (!row) throw new AppError(500, "insert_failed", "Could not queue the apply");

  const [updated] = await db
    .update(terminalPatches)
    .set({
      state: "applied",
      deviceId: input.deviceId ?? null,
      repoPath: input.repoPath ?? null,
      branch: input.branch ?? null,
      commitMessage: input.commitMessage ?? null,
      commandId: row.id,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(terminalPatches.workspaceId, input.workspaceId),
        eq(terminalPatches.id, patch.id),
      ),
    )
    .returning();

  return { commandId: row.id, patch: updated ?? patch };
}

/** Record the outcome of an apply, once the command has settled. */
export async function recordApplyOutcome(
  workspaceId: string,
  commandId: string,
  outcome: { ok: boolean; error?: string },
): Promise<void> {
  await db
    .update(terminalPatches)
    .set({
      state: outcome.ok ? "applied" : "failed",
      errorMessage: outcome.ok ? null : (outcome.error ?? "apply failed"),
      appliedAt: outcome.ok ? new Date() : null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(terminalPatches.workspaceId, workspaceId),
        eq(terminalPatches.commandId, commandId),
      ),
    )
    .catch(() => undefined);
}
