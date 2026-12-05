import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import {
  applyTerminalPatchRequestSchema,
  applyTerminalPatchResponseSchema,
  getTerminalPatchResponseSchema,
  listTerminalPatchesResponseSchema,
  readDeviceFilesRequestSchema,
  updateTerminalPatchRequestSchema,
  updateTerminalPatchResponseSchema,
  type ListTerminalPatchesResponse,
  type TerminalPatch,
} from "@layerflow/contracts";
import { db } from "../../db/client";
import { deviceCommands, type TerminalPatchRow } from "../../db/schema/terminal";
import {
  applyPatch,
  getPatch,
  listPatches,
  recordApplyOutcome,
  renamePatch,
} from "../../services/terminal/patches";
import {
  listDeviceFiles as listDeviceFilesOnDevice,
  readDeviceFiles,
} from "../../services/terminal/device-files";
import { localExecEnabled } from "../../services/terminal/local-exec";
import { rejectApiKeys, requireRemoteTerminal } from "../../services/terminal/remote";
import { requireAuth } from "../../middleware/auth";
import { requireRole } from "../../middleware/require-role";
import { rateLimit } from "../../middleware/rate-limit";
import { AppError } from "../../middleware/app-error";
import type { AppEnv } from "../../types";

/**
 * Saved patches and device file reads.
 *
 * Separate from the driver/car router in routes/terminal/terminal.ts, which
 * is mounted for daemon auth and shared with the CLI. Everything here is
 * session-authenticated and dashboard-only.
 *
 * The list deliberately omits the diff body. A hundred stored patches is
 * megabytes of text the list view downloads and discards, which on a phone is
 * the difference between the inbox opening and the inbox timing out. The single
 * read is where you get the diff.
 */

const listQuerySchema = z.object({
  state: z.enum(["ready", "applied", "failed", "discarded"]).optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
});

const listFilesQuerySchema = z.object({
  device_id: z.string().max(128).optional(),
  cwd: z.string().max(400).optional(),
});

/** Shape a row for the wire. `withBody` controls whether the diff is included. */
function toDto(row: TerminalPatchRow, withBody: boolean): TerminalPatch {
  return {
    id: row.id,
    title: row.title,
    instruction: row.instruction,
    summary: row.summary,
    ...(withBody ? { patch: row.patch } : {}),
    provider: row.provider,
    model: row.model,
    costMicro: row.costMicro,
    tokensIn: row.tokensIn,
    tokensOut: row.tokensOut,
    latencyMs: row.latencyMs,
    looksValid: row.looksValid,
    state: row.state,
    deviceId: row.deviceId,
    repoPath: row.repoPath,
    branch: row.branch,
    commitMessage: row.commitMessage,
    commandId: row.commandId,
    errorMessage: row.errorMessage,
    appliedAt: row.appliedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const terminalPatchesRouter = new Hono<AppEnv>();

terminalPatchesRouter.use(requireAuth);

/**
 * Device file reads go through the command channel, which means each one
 * queues work on a user's machine. Capped tighter than most endpoints so a
 * stuck retry loop cannot queue hundreds of reads.
 */
terminalPatchesRouter.use(
  "/files",
  rateLimit({ requestsPerMinute: 20, scope: "patches-files", keyFn: (c) => String(c.get("userId")) }),
);
terminalPatchesRouter.use(
  "/read-files",
  rateLimit({ requestsPerMinute: 20, scope: "patches-read", keyFn: (c) => String(c.get("userId")) }),
);

// GET /api/v1/terminal/patches — newest first, diff bodies omitted.
terminalPatchesRouter.get("/patches", async (c) => {
  const workspaceId = c.get("workspaceId");
  const query = listQuerySchema.parse(c.req.query());

  const rows = await listPatches(workspaceId, query);
  const response: ListTerminalPatchesResponse = {
    patches: rows.map((row) => toDto(row, false)),
  };
  return c.json(response);
});

// GET /api/v1/terminal/patches/:id — the one read that includes the diff.
terminalPatchesRouter.get("/patches/:id", async (c) => {
  const row = await getPatch(c.get("workspaceId"), c.req.param("id"));
  if (!row) throw new AppError(404, "not_found", "Patch not found");
  return c.json(getTerminalPatchResponseSchema.parse({ patch: toDto(row, true) }));
});

// PATCH /api/v1/terminal/patches/:id — rename, or discard.
terminalPatchesRouter.patch("/patches/:id", requireRole("admin"), async (c) => {
  const body = updateTerminalPatchRequestSchema.parse(await c.req.json());
  const row = await renamePatch(c.get("workspaceId"), c.req.param("id"), body);
  if (!row) throw new AppError(404, "not_found", "Patch not found");
  return c.json(updateTerminalPatchResponseSchema.parse({ patch: toDto(row, false) }));
});

/**
 * POST /api/v1/terminal/patches/:id/apply
 *
 * Queues the apply on one of the caller's devices and returns the command id
 * so the caller can watch it like any other terminal command. Remote-terminal
 * rules apply (services/terminal/remote.ts).
 */
terminalPatchesRouter.post(
  "/patches/:id/apply",
  requireRemoteTerminal,
  rejectApiKeys,
  requireRole("admin"),
  async (c) => {
    const workspaceId = c.get("workspaceId");
    const body = applyTerminalPatchRequestSchema.parse(await c.req.json());

    const { commandId, patch } = await applyPatch({
      workspaceId,
      userId: c.get("userId"),
      patchId: c.req.param("id"),
      deviceId: body.deviceId,
      repoPath: body.repoPath,
      branch: body.branch,
      commitMessage: body.commitMessage,
      push: body.push,
    });

    // Local dev executes on the spot; there is no daemon to settle the command
    // later, so settle it here or the patch would sit `applied` with no outcome.
    if (localExecEnabled()) {
      const fresh = await db.query.deviceCommands.findFirst({
        where: and(
          eq(deviceCommands.workspaceId, workspaceId),
          eq(deviceCommands.id, commandId),
        ),
      });
      if (fresh && !["pending", "running"].includes(fresh.status)) {
        await recordApplyOutcome(workspaceId, commandId, {
          ok: fresh.status === "succeeded" && fresh.exitCode === 0,
          error: fresh.errorMessage ?? (fresh.exitCode ? `exit ${fresh.exitCode}` : undefined),
        });
      }
    }

    const latest = (await getPatch(workspaceId, patch.id)) ?? patch;
    return c.json(
      applyTerminalPatchResponseSchema.parse({ commandId, patch: toDto(latest, false) }),
    );
  },
);

// GET /api/v1/terminal/files — list repo files on a device.
terminalPatchesRouter.get("/files", requireRemoteTerminal, rejectApiKeys, async (c) => {
  const query = listFilesQuerySchema.parse(c.req.query());
  const result = await listDeviceFilesOnDevice({
    workspaceId: c.get("workspaceId"),
    userId: c.get("userId"),
    cwd: query.cwd,
    deviceId: query.device_id,
  });
  return c.json(result);
});

// POST /api/v1/terminal/read-files — read repo files off a device.
terminalPatchesRouter.post("/read-files", requireRemoteTerminal, rejectApiKeys, async (c) => {
  const body = readDeviceFilesRequestSchema.parse(await c.req.json());

  const result = await readDeviceFiles({
    workspaceId: c.get("workspaceId"),
    userId: c.get("userId"),
    paths: body.paths,
    cwd: body.cwd,
    deviceId: body.deviceId,
  });

  return c.json(result);
});
