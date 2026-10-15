import { z } from "zod";

/**
 * Web Virtual Terminal — AI patch generation.
 *
 * The "generate" surface turns a plain-English instruction into a git unified
 * diff the user can review, then either push to git or download to apply
 * locally. It reuses the same executeRun pipeline as chat/improve, so budgets,
 * BYOK keys, caching and job attribution all apply unchanged.
 */

/**
 * POST /api/v1/terminal/generate
 *
 * `context` may be supplied by hand, or assembled by the terminal from files
 * read off the user's own device via the command channel — which is the only
 * version of this that actually knows what their project looks like.
 */
export const generatePatchRequestSchema = z
  .object({
    /** What the change should do, in plain English. */
    instruction: z.string().trim().min(1).max(8000),
    /** Optional file/repo context the model should reason about. */
    context: z.string().max(24_000).optional(),
    /** Optional explicit target model; defaults to the cheapest usable one. */
    targetModel: z.string().max(100).optional(),
    /** Label for the saved patch; defaults to the model's summary. */
    title: z.string().trim().max(200).optional(),
  })
  .strict();
export type GeneratePatchRequest = z.infer<typeof generatePatchRequestSchema>;

export const generatePatchResponseSchema = z.object({
  /** The unified diff, ready for `git apply`. */
  patch: z.string(),
  /** Short human summary of what the patch does. */
  summary: z.string(),
  /** Model that produced the patch (cost attribution). */
  model: z.string(),
  provider: z.string(),
  costMicro: z.number().int().nonnegative(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  /**
   * Id of the saved patch row. Named `savedPatchId` rather than `patch_id`
   * because the adjacent `patch` field is the diff itself; two fields called
   * patch, one of them an id, is a mistake waiting to be made.
   *
   * Generation persists before this returns, so a lost tab costs nothing —
   * that is the whole reason the endpoint writes to the database at all.
   */
  savedPatchId: z.string(),
});
export type GeneratePatchResponse = z.infer<typeof generatePatchResponseSchema>;

/**
 * A saved patch.
 *
 * `patch` is only included on the single-patch read. Lists omit it: a hundred
 * stored diffs is megabytes of text the list view would download and throw
 * away, which on a phone connection is the difference between the inbox
 * opening and the inbox timing out.
 */
export const terminalPatchSchema = z.object({
  id: z.string(),
  title: z.string(),
  instruction: z.string(),
  summary: z.string(),
  patch: z.string().optional(),
  provider: z.string(),
  model: z.string(),
  costMicro: z.number().int().nonnegative(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  looksValid: z.boolean(),
  state: z.enum(["ready", "applied", "failed", "discarded"]),
  deviceId: z.string().nullable().optional(),
  repoPath: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  commitMessage: z.string().nullable().optional(),
  commandId: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  appliedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TerminalPatch = z.infer<typeof terminalPatchSchema>;

/** GET /api/v1/terminal/patches */
export const listTerminalPatchesResponseSchema = z.object({
  patches: z.array(terminalPatchSchema),
});
export type ListTerminalPatchesResponse = z.infer<
  typeof listTerminalPatchesResponseSchema
>;

/** GET /api/v1/terminal/patches/:id */
export const getTerminalPatchResponseSchema = z.object({
  patch: terminalPatchSchema,
});
export type GetTerminalPatchResponse = z.infer<typeof getTerminalPatchResponseSchema>;

/** PATCH /api/v1/terminal/patches/:id — rename, annotate, or discard. */
export const updateTerminalPatchRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    state: z.enum(["ready", "discarded"]).optional(),
  })
  .strict();
export type UpdateTerminalPatchRequest = z.infer<
  typeof updateTerminalPatchRequestSchema
>;

export const updateTerminalPatchResponseSchema = z.object({
  patch: terminalPatchSchema,
});
export type UpdateTerminalPatchResponse = z.infer<
  typeof updateTerminalPatchResponseSchema
>;

/**
 * POST /api/v1/terminal/patches/:id/apply
 *
 * Sends the stored diff to a device to be committed. The command is built here
 * rather than in the browser so the shell-quoting rules live in one place, on
 * the server that is actually going to execute them.
 */
export const applyTerminalPatchRequestSchema = z
  .object({
    /** Target device; omit for "any available device". */
    deviceId: z.string().max(120).optional(),
    /** Absolute repo path on the device; omit to use the daemon cwd. */
    repoPath: z.string().max(400).optional(),
    /** Branch to push to; omit to use the repo's current branch. */
    branch: z.string().max(200).optional(),
    commitMessage: z.string().max(300).optional(),
    /**
     * Commit and push, or apply only.
     *
     * Separate because they are not the same risk. "Apply" leaves the change on
     * the branch to be inspected and committed by a human; "push" puts it on a
     * remote. Defaulting this to true would mean the destructive option is the
     * one you get by pressing the button once.
     */
    push: z.boolean().optional(),
  })
  .strict();
export type ApplyTerminalPatchRequest = z.infer<
  typeof applyTerminalPatchRequestSchema
>;

export const applyTerminalPatchResponseSchema = z.object({
  /** The device command carrying the apply, for the caller to poll. */
  commandId: z.string(),
  patch: terminalPatchSchema,
});
export type ApplyTerminalPatchResponse = z.infer<
  typeof applyTerminalPatchResponseSchema
>;

/**
 * POST /api/v1/terminal/read-files
 *
 * Reads files off the user's own device through the existing command channel
 * and returns their contents, so Generate can reason about the real project
 * instead of whatever was pasted by hand.
 *
 * This is deliberately the *only* new filesystem capability added. It reuses
 * the driver/car protocol that already executes commands on the user's
 * machine — no new agent, no new protocol, no repository on the server.
 */
export const readDeviceFilesRequestSchema = z
  .object({
    deviceId: z.string().max(120).optional(),
    /** Working directory on the device; omit to use the daemon cwd. */
    cwd: z.string().max(400).optional(),
    /** Repo-relative paths to read. */
    paths: z.array(z.string().min(1).max(400)).min(1).max(20),
  })
  .strict();
export type ReadDeviceFilesRequest = z.infer<typeof readDeviceFilesRequestSchema>;

export const readDeviceFileSchema = z.object({
  path: z.string(),
  content: z.string(),
  /** Bytes on disk. Larger than `content` when the file was truncated. */
  sizeBytes: z.number().int().nonnegative(),
  /** True when the read was cut off to fit the context budget. */
  truncated: z.boolean(),
  /** Set when the file could not be read; `content` is then empty. */
  error: z.string().optional(),
});
export type ReadDeviceFile = z.infer<typeof readDeviceFileSchema>;

export const readDeviceFilesResponseSchema = z.object({
  files: z.array(readDeviceFileSchema),
  /** Any files that could not be read at all, e.g. no device was online. */
  deviceError: z.string().optional(),
});
export type ReadDeviceFilesResponse = z.infer<
  typeof readDeviceFilesResponseSchema
>;

/**
 * GET /api/v1/terminal/files?path=&deviceId=&cwd=
 *
 * Lists files in the device's repo so the user can pick context instead of
 * typing paths from memory on a phone.
 */
export const listDeviceFilesResponseSchema = z.object({
  /** Repo-relative paths, sorted. */
  files: z.array(z.string()),
  /** Set when no device could be reached. */
  deviceError: z.string().optional(),
});
export type ListDeviceFilesResponse = z.infer<typeof listDeviceFilesResponseSchema>;
