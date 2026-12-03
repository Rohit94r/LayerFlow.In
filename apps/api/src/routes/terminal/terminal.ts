import { and, asc, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db/client";
import { deviceCommands, type DeviceCommandRow } from "../../db/schema/terminal";
import { syncDevices } from "../../db/schema/sync";
import { localExecEnabled, runCommandLocally } from "../../services/terminal/local-exec";
import {
  claimableBy,
  commandExpiresAt,
  deviceOwnerForPoll,
  enqueueDeviceCommand,
  expireStaleCommands,
  rejectApiKeys,
  requireRemoteTerminal,
} from "../../services/terminal/remote";
import { requireApiKey } from "../../middleware/api-key-auth";
import { requireAuth } from "../../middleware/auth";
import { requireRole } from "../../middleware/require-role";
import { rateLimit } from "../../middleware/rate-limit";
import { AppError } from "../../middleware/app-error";
import type { AppEnv } from "../../types";

/**
 * Remote-control protocol ("driver / car").
 *
 * Off unless REMOTE_TERMINAL_ENABLED — every route here answers 404. When on,
 * the rules in services/terminal/remote.ts apply (D3).
 *
 * Dashboard (session cookie only, never an API key) can:
 *   POST /api/v1/terminal/commands        queue a command for one of YOUR devices (admin+)
 *   GET  /api/v1/terminal/commands        list your recent commands
 *   POST /api/v1/terminal/commands/:id/cancel  cancel your pending command (admin+)
 *
 * CLI daemons (Bearer lf_live_..., never a session) can:
 *   POST /api/v1/terminal/commands/poll   claim the next command for this device
 *   POST /api/v1/terminal/commands/:id/result  stream output / final result,
 *                                         or { declined: true } when the user said no
 *
 * Every command carries `requires_confirmation: true`: the device shows it and
 * runs it only after its user confirms, locally.
 */

const createSchema = z
  .object({
    /**
     * Raised from 4,000 to 256,000 characters.
     *
     * The old cap made patches impossible. A diff travels base64-encoded
     * through this field, which inflates by 4/3, and 4,000 characters works
     * out to roughly 60 lines of code — under the threshold for any change
     * worth generating. The limit was the only thing stopping it: the column is
     * TEXT with no database constraint, and the daemon spawns the string
     * directly, so nothing downstream cares.
     *
     * 256,000 leaves room for a ~190KB diff, which is a large real change.
     * Anything past it still fails cleanly and the UI falls back to offering a
     * download rather than a push.
     */
    command: z.string().trim().min(1).max(256_000),
    /** Required: a command is for one named device, never "any device". */
    device_id: z.string().trim().min(1).max(128),
    cwd: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();

const claimSchema = z
  .object({
    device_id: z.string().trim().min(1).max(128),
  })
  .strict();

const resultSchema = z
  .object({
    output: z.string().max(2_000_000).optional(),
    finished: z.boolean().optional().default(false),
    exit_code: z.number().int().min(-128).max(255).nullable().optional(),
    error: z.string().max(2000).nullable().optional(),
    /** The device's user refused the command at the local prompt. */
    declined: z.boolean().optional(),
  })
  .strict();

function toDto(row: DeviceCommandRow) {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    user_id: row.userId,
    device_id: row.deviceId,
    command: row.command,
    cwd: row.cwd,
    status: row.status,
    exit_code: row.exitCode,
    output: row.output,
    error_message: row.errorMessage,
    started_at: row.startedAt?.toISOString() ?? null,
    completed_at: row.completedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    /** Not claimable after this. */
    expires_at: commandExpiresAt(row).toISOString(),
    /** The device must ask its user before running this (D3). */
    requires_confirmation: true as const,
  };
}

async function upsertDevice(workspaceId: string, deviceId: string) {
  await db
    .insert(syncDevices)
    .values({
      workspaceId,
      deviceId,
      name: deviceId,
      lastSeenAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [syncDevices.workspaceId, syncDevices.deviceId],
      set: { lastSeenAt: new Date() },
    })
    .catch(() => undefined);
}

export const terminalRouter = new Hono<AppEnv>();

// Middleware is attached per route, not with `use()`: this router shares the
// /api/v1/terminal prefix with the generate and patches routers, and a bare
// `use()` would run for their paths too.
const deviceRateLimit = rateLimit({
  requestsPerMinute: 1200,
  keyFn: (c) => `terminal-device:${c.get("apiKeyId") ?? ""}`,
});

// POST /api/v1/terminal/commands — queue a command for one of the caller's devices.
terminalRouter.post(
  "/commands",
  requireRemoteTerminal,
  rejectApiKeys,
  requireAuth,
  requireRole("admin"),
  async (c) => {
    const workspaceId = c.get("workspaceId");
    const userId = c.get("userId");
    const body = createSchema.parse(await c.req.json());

    // Dev-only local execution (LF_TERMINAL_EXEC=local, never in production):
    // with no `lf` daemon running, execute here so the web terminal responds.
    if (localExecEnabled()) {
      const result = await runCommandLocally(body.command, body.cwd ?? undefined);
      const [done] = await db
        .insert(deviceCommands)
        .values({
          workspaceId,
          userId,
          deviceId: "local",
          command: body.command,
          cwd: body.cwd ?? null,
          status: result.exitCode === 0 ? "succeeded" : "failed",
          output: result.output,
          exitCode: result.exitCode,
          errorMessage: result.error,
          startedAt: new Date(),
          completedAt: new Date(),
        })
        .returning();
      if (!done) throw new AppError(500, "insert_failed", "Could not record the command");
      return c.json({ command: toDto(done) }, 201);
    }

    const row = await enqueueDeviceCommand({
      workspaceId,
      userId,
      deviceId: body.device_id,
      command: body.command,
      cwd: body.cwd ?? null,
    });
    return c.json({ command: toDto(row) }, 201);
  },
);

// GET /api/v1/terminal/commands — the caller's recent commands.
terminalRouter.get("/commands", requireRemoteTerminal, rejectApiKeys, requireAuth, async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? "30"), 1), 100);

  const rows = await db
    .select()
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.workspaceId, c.get("workspaceId")),
        eq(deviceCommands.userId, c.get("userId")),
      ),
    )
    .orderBy(desc(deviceCommands.createdAt))
    .limit(limit);

  return c.json({ commands: rows.map(toDto) });
});

// GET /api/v1/terminal/commands/:id — poll a single command's live status/output.
// Used by the web Virtual Terminal to stream one command's output cheaply
// instead of re-fetching the whole list on every tick.
terminalRouter.get("/commands/:id", requireRemoteTerminal, rejectApiKeys, requireAuth, async (c) => {
  const row = await db.query.deviceCommands.findFirst({
    where: and(
      eq(deviceCommands.id, c.req.param("id")),
      eq(deviceCommands.workspaceId, c.get("workspaceId")),
      eq(deviceCommands.userId, c.get("userId")),
    ),
  });
  if (!row) throw new AppError(404, "not_found", "Command not found");

  return c.json({ command: toDto(row) });
});

// POST /api/v1/terminal/commands/poll — claim this device's next command atomically.
// Only commands queued by the device's owner, for this device, and younger
// than 10 minutes are claimable.
terminalRouter.post("/commands/poll", requireRemoteTerminal, requireApiKey, deviceRateLimit, async (c) => {
  const workspaceId = c.get("workspaceId");
  const body = claimSchema.parse(await c.req.json());
  const deviceId = c.req.header("x-lf-device") ?? body.device_id;

  const owner = await deviceOwnerForPoll(workspaceId, c.get("apiKeyId"), deviceId);
  await upsertDevice(workspaceId, deviceId);
  await expireStaleCommands(workspaceId);

  const claimed = await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select()
      .from(deviceCommands)
      .where(claimableBy(workspaceId, deviceId, owner))
      .orderBy(asc(deviceCommands.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });

    if (!candidate) return null;

    const [updated] = await tx
      .update(deviceCommands)
      .set({
        status: "running",
        startedAt: new Date(),
        errorMessage: null,
      })
      .where(and(eq(deviceCommands.id, candidate.id), eq(deviceCommands.status, "pending")))
      .returning();

    return updated ?? null;
  });

  return c.json({ command: claimed ? toDto(claimed) : null });
});

// POST /api/v1/terminal/commands/:id/result — partial output, final result, or a local refusal.
terminalRouter.post("/commands/:id/result", requireRemoteTerminal, requireApiKey, deviceRateLimit, async (c) => {
  const workspaceId = c.get("workspaceId");
  const id = c.req.param("id");
  const body = resultSchema.parse(await c.req.json());

  const existing = await db.query.deviceCommands.findFirst({
    where: and(eq(deviceCommands.id, id), eq(deviceCommands.workspaceId, workspaceId)),
    columns: { status: true, output: true, userId: true, deviceId: true },
  });
  if (!existing) throw new AppError(404, "not_found", "Command not found");
  // Only the device that claimed it, polling as the command's owner, reports on it.
  const owner = existing.deviceId
    ? await deviceOwnerForPoll(workspaceId, c.get("apiKeyId"), existing.deviceId)
    : null;
  if (!owner || owner !== existing.userId) {
    throw new AppError(404, "not_found", "Command not found");
  }
  if (existing.status !== "running") {
    throw new AppError(409, "not_running", `Command is ${existing.status}, only running commands accept results`);
  }

  if (body.declined) {
    const [row] = await db
      .update(deviceCommands)
      .set({
        status: "cancelled",
        errorMessage: body.error ? `Declined on the device: ${body.error}` : "Declined on the device",
        completedAt: new Date(),
      })
      .where(and(eq(deviceCommands.id, id), eq(deviceCommands.workspaceId, workspaceId)))
      .returning();
    if (!row) throw new AppError(404, "not_found", "Command not found");
    return c.json({ command: toDto(row) });
  }

  if (body.finished) {
    const [row] = await db
      .update(deviceCommands)
      .set({
        status: body.exit_code === 0 ? "succeeded" : "failed",
        output: body.output ?? existing.output,
        exitCode: body.exit_code ?? (body.error ? 1 : 0),
        errorMessage: body.error ?? null,
        completedAt: new Date(),
      })
      .where(and(eq(deviceCommands.id, id), eq(deviceCommands.workspaceId, workspaceId)))
      .returning();
    if (!row) throw new AppError(404, "not_found", "Command not found");
    return c.json({ command: toDto(row) });
  }

  // Streaming update — accumulate output, keep status running.
  const [row] = await db
    .update(deviceCommands)
    .set({
      output: body.output ?? existing.output,
      errorMessage: body.error ?? null,
    })
    .where(and(eq(deviceCommands.id, id), eq(deviceCommands.workspaceId, workspaceId)))
    .returning();
  if (!row) throw new AppError(404, "not_found", "Command not found");
  return c.json({ command: toDto(row) });
});

// POST /api/v1/terminal/commands/:id/cancel — cancel your pending command.
terminalRouter.post(
  "/commands/:id/cancel",
  requireRemoteTerminal,
  rejectApiKeys,
  requireAuth,
  requireRole("admin"),
  async (c) => {
    const [row] = await db
      .update(deviceCommands)
      .set({ status: "cancelled", errorMessage: "Cancelled from the dashboard", completedAt: new Date() })
      .where(
        and(
          eq(deviceCommands.id, c.req.param("id")),
          eq(deviceCommands.workspaceId, c.get("workspaceId")),
          eq(deviceCommands.userId, c.get("userId")),
          eq(deviceCommands.status, "pending"),
        ),
      )
      .returning();

    if (!row) throw new AppError(409, "cannot_cancel", "Only pending commands can be cancelled");
    return c.json({ command: toDto(row) });
  },
);
