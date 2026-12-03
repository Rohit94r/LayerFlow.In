import { and, eq, gt, lt } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { getEnv } from "../../config/env";
import { db } from "../../db/client";
import { apiKeys } from "../../db/schema/gateway";
import { deviceCommands, terminalDevices, type DeviceCommandRow } from "../../db/schema/terminal";
import { AppError } from "../../middleware/app-error";
import type { AppEnv } from "../../types";

/**
 * Remote terminal policy (V1 decision D3) — the one place that decides
 * whether a command may be queued for a device and which device may run it.
 *
 *   - Off unless REMOTE_TERMINAL_ENABLED: every dashboard → device route 404s.
 *   - Driven from a browser session only, never an API key.
 *   - A command names its device explicitly; there is no "any device".
 *   - A device belongs to the user whose API key it polls with, and only that
 *     user's commands are queued for it or handed to it.
 *   - A command not claimed within 10 minutes expires.
 *   - Every command carries requires_confirmation: the device asks its user
 *     before running anything.
 */

export const COMMAND_TTL_MS = 10 * 60_000;

export function remoteTerminalEnabled(): boolean {
  return getEnv().REMOTE_TERMINAL_ENABLED;
}

/** Answer 404 — as if the routes did not exist — while the feature is off. */
export const requireRemoteTerminal: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!remoteTerminalEnabled()) {
    throw new AppError(404, "not_found", `No route for ${c.req.method} ${c.req.path}`);
  }
  await next();
};

/** Dashboard routes refuse API keys outright, even alongside a cookie. */
export const rejectApiKeys: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (/^Bearer\s+lf_live_/i.test(c.req.header("authorization") ?? "")) {
    throw new AppError(
      403,
      "session_required",
      "The remote terminal can only be driven from a signed-in browser session, not an API key.",
    );
  }
  await next();
};

export function commandExpiresAt(row: Pick<DeviceCommandRow, "createdAt">): Date {
  return new Date(row.createdAt.getTime() + COMMAND_TTL_MS);
}

/** Queue a command for one of the caller's own devices. */
export async function enqueueDeviceCommand(input: {
  workspaceId: string;
  userId: string;
  deviceId?: string | null;
  command: string;
  cwd?: string | null;
}): Promise<DeviceCommandRow> {
  if (!remoteTerminalEnabled()) throw new AppError(404, "not_found", "Remote terminal is disabled");
  if (!input.userId) {
    throw new AppError(403, "session_required", "Commands can only be sent from a signed-in session.");
  }
  const deviceId = input.deviceId?.trim();
  if (!deviceId) {
    throw new AppError(400, "device_required", "Choose the device this command is for.");
  }

  const device = await db.query.terminalDevices.findFirst({
    where: and(eq(terminalDevices.workspaceId, input.workspaceId), eq(terminalDevices.deviceId, deviceId)),
  });
  if (!device || device.ownerUserId !== input.userId) {
    // One answer for "unknown" and "someone else's": do not confirm that a
    // teammate's device exists.
    throw new AppError(
      404,
      "device_not_found",
      `No device "${deviceId}" of yours is connected. Run lf on that machine, signed in as you.`,
    );
  }

  const [row] = await db
    .insert(deviceCommands)
    .values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      deviceId,
      command: input.command,
      cwd: input.cwd ?? null,
      status: "pending",
    })
    .returning();
  if (!row) throw new AppError(500, "insert_failed", "Could not queue the command");
  return row;
}

/**
 * Identify the user behind a polling device: the creator of its API key.
 * Registers the device on first sight and refuses a device id that another
 * user in the workspace already owns.
 */
export async function deviceOwnerForPoll(
  workspaceId: string,
  apiKeyId: string | undefined,
  deviceId: string,
): Promise<string> {
  const key = apiKeyId
    ? await db.query.apiKeys.findFirst({
        where: eq(apiKeys.id, apiKeyId),
        columns: { createdByUserId: true },
      })
    : undefined;
  const owner = key?.createdByUserId;
  if (!owner) {
    throw new AppError(
      403,
      "key_has_no_owner",
      "This API key was created before device ownership existed. Sign this device in again with `lf login`.",
    );
  }

  await db
    .insert(terminalDevices)
    .values({ workspaceId, deviceId, ownerUserId: owner })
    .onConflictDoNothing({ target: [terminalDevices.workspaceId, terminalDevices.deviceId] });
  const [mine] = await db
    .update(terminalDevices)
    .set({ lastSeenAt: new Date() })
    .where(
      and(
        eq(terminalDevices.workspaceId, workspaceId),
        eq(terminalDevices.deviceId, deviceId),
        eq(terminalDevices.ownerUserId, owner),
      ),
    )
    .returning({ id: terminalDevices.id });
  if (!mine) {
    throw new AppError(
      403,
      "device_not_yours",
      `Device "${deviceId}" belongs to another user in this workspace. Use a different device id.`,
    );
  }
  return owner;
}

/** Retire pending commands nobody claimed in time. */
export async function expireStaleCommands(workspaceId: string): Promise<void> {
  await db
    .update(deviceCommands)
    .set({
      status: "cancelled",
      errorMessage: "Expired: no device picked this up within 10 minutes",
      completedAt: new Date(),
    })
    .where(
      and(
        eq(deviceCommands.workspaceId, workspaceId),
        eq(deviceCommands.status, "pending"),
        lt(deviceCommands.createdAt, new Date(Date.now() - COMMAND_TTL_MS)),
      ),
    );
}

/** The claimable-command filter: this device, its owner's commands, not expired. */
export function claimableBy(workspaceId: string, deviceId: string, ownerUserId: string) {
  return and(
    eq(deviceCommands.workspaceId, workspaceId),
    eq(deviceCommands.status, "pending"),
    eq(deviceCommands.deviceId, deviceId),
    eq(deviceCommands.userId, ownerUserId),
    gt(deviceCommands.createdAt, new Date(Date.now() - COMMAND_TTL_MS)),
  );
}
