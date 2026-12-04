import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db/client";
import { syncDevices, syncOperations } from "../../db/schema/sync";
import { requireSyncAuth } from "../../middleware/auth-sync";
import { AppError } from "../../middleware/app-error";
import type { AppEnv } from "../../types";
import { materializeOp, syncRowOwner, type MaterializeContext } from "./materialize";

/**
 * CLI sync protocol (mirrors terminal/internal/sync).
 *
 *   POST /api/v1/sync/handshake  { device_id, last_watermark }
 *        → { server_watermark, ops, has_more }
 *   POST /api/v1/sync/push       { ops: [...] } → { accepted, rejected, server_watermark }
 *   POST /api/v1/sync/pull       { since }      → { ops, server_watermark, watermark, has_more }
 *
 * Watermarks are the server-assigned `sequence` of an op (each op DTO carries
 * it). The handshake returns the backlog AFTER the client's last_watermark, and
 * pull returns ops AFTER the client's `since` — never "since the server head".
 * Pages hold at most MAX_PULL ops; when `has_more` is true the client stores
 * the returned watermark and asks again.
 *
 * Push stores each op once (op_id is the idempotency key; a replay is a no-op)
 * and, in the same transaction, mirrors CLI session/message ops into the chat
 * tables with origin = 'cli' and memory ops into `memories` (see ./materialize.ts).
 *
 * Plus dashboard endpoints (session-authenticated):
 *   GET  /api/v1/sync/operations → recent synced operations
 *   GET  /api/v1/sync/devices    → registered CLI devices
 */

const ENTITIES = ["session", "message", "memory", "project"] as const;
const MAX_PAYLOAD_BYTES = 100_000;
const MAX_BATCH = 200;
const MAX_PULL = 500;

const payloadSchema = z
  .record(z.string(), z.unknown())
  .refine((p) => JSON.stringify(p).length <= MAX_PAYLOAD_BYTES, "payload exceeds 100KB limit");

const opSchema = z
  .object({
    op_id: z.string().min(1).max(128),
    entity: z.enum(ENTITIES),
    entity_id: z.string().min(1).max(128),
    payload: payloadSchema,
    device_id: z.string().min(1).max(128),
    op_tick: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
    state: z.enum(["synced", "queued", "conflict"]).default("synced"),
    attempts: z.number().int().nonnegative().max(1000).default(0),
  })
  .strict();

const handshakeSchema = z
  .object({
    device_id: z.string().min(1).max(128),
    last_watermark: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
  })
  .strict();

const pushSchema = z
  .object({
    ops: z.array(opSchema).min(1).max(MAX_BATCH),
  })
  .strict();

const pullSchema = z
  .object({
    since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
  })
  .strict();

function toOpDto(row: typeof syncOperations.$inferSelect) {
  return {
    op_id: row.id,
    entity: row.entity,
    entity_id: row.entityId,
    payload: row.payload,
    device_id: row.deviceId,
    op_tick: row.opTick,
    state: row.state,
    attempts: row.attempts,
    /** Server watermark of this op; store the highest one you have applied. */
    sequence: row.sequence,
    created_at: row.createdAt.toISOString(),
  };
}

type OpRow = typeof syncOperations.$inferSelect;

/** At most MAX_PULL ops after `since`, plus whether more are waiting. */
async function opsAfter(workspaceId: string, since: number): Promise<{ ops: OpRow[]; hasMore: boolean }> {
  const rows = await db
    .select()
    .from(syncOperations)
    .where(and(eq(syncOperations.workspaceId, workspaceId), gt(syncOperations.sequence, since)))
    .orderBy(asc(syncOperations.sequence))
    .limit(MAX_PULL + 1);
  return { ops: rows.slice(0, MAX_PULL), hasMore: rows.length > MAX_PULL };
}

async function currentWatermark(workspaceId: string): Promise<number> {
  const result = await db.execute<{ max: number }>(
    sql`SELECT COALESCE(MAX(sequence), 0)::int AS max FROM sync_operations WHERE workspace_id = ${workspaceId}`,
  );
  return result.rows[0]?.max ?? 0;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Next sync sequence for a workspace, from its counter row (created on first
 * use, seeded from the current max). The UPDATE takes the row lock.
 */
async function nextSequence(tx: Tx, workspaceId: string): Promise<number> {
  const result = await tx.execute<{ value: string | number }>(sql`
    INSERT INTO sync_sequence_counters (workspace_id, value)
    VALUES (
      ${workspaceId},
      (SELECT COALESCE(MAX(sequence), 0) FROM sync_operations WHERE workspace_id = ${workspaceId}) + 1
    )
    ON CONFLICT (workspace_id) DO UPDATE
      SET value = sync_sequence_counters.value + 1, updated_at = now()
    RETURNING value
  `);
  const value = Number(result.rows[0]?.value);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("could not allocate a sync sequence");
  return value;
}

async function upsertDevice(workspaceId: string, deviceId: string, name?: string) {
  await db
    .insert(syncDevices)
    .values({
      workspaceId,
      deviceId,
      name: name || deviceId,
      lastSeenAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [syncDevices.workspaceId, syncDevices.deviceId],
      set: { lastSeenAt: new Date(), name: name || syncDevices.deviceId },
    });
}

type PushOp = z.infer<typeof opSchema>;

/**
 * Store one pushed op and materialize it, in one transaction. Exported for the
 * ordering test, which drives it concurrently.
 */
export async function storeOp(
  workspaceId: string,
  deviceId: string,
  op: PushOp,
  ctx: MaterializeContext | null,
): Promise<"stored" | "replay" | "foreign"> {
  return db.transaction(async (tx) => {
    // op_id is globally unique: only a replay from this workspace is fine.
    const existing = await tx.query.syncOperations.findFirst({
      where: eq(syncOperations.id, op.op_id),
      columns: { workspaceId: true },
    });
    if (existing) return existing.workspaceId === workspaceId ? "replay" : "foreign";

    // Take the next sequence from the workspace counter. The row lock is
    // held until this transaction commits, so a later sequence can never
    // become visible before an earlier one and a pull cannot skip an op.
    const sequence = await nextSequence(tx, workspaceId);
    const [row] = await tx
      .insert(syncOperations)
      .values({
        id: op.op_id,
        workspaceId,
        deviceId,
        entity: op.entity,
        entityId: op.entity_id,
        payload: op.payload,
        opTick: op.op_tick,
        state: op.state,
        attempts: op.attempts,
        sequence,
      })
      .onConflictDoNothing({ target: syncOperations.id })
      .returning({ id: syncOperations.id });
    if (!row) {
      // Lost a race with the same op_id pushed concurrently.
      const winner = await tx.query.syncOperations.findFirst({
        where: eq(syncOperations.id, op.op_id),
        columns: { workspaceId: true },
      });
      return winner?.workspaceId === workspaceId ? "replay" : "foreign";
    }
    if (ctx) await materializeOp(tx, ctx, op);
    return "stored";
  });
}

export const syncRouter = new Hono<AppEnv>();

syncRouter.use(requireSyncAuth);

// POST /api/v1/sync/handshake — register device, return watermark + backlog.
syncRouter.post("/handshake", async (c) => {
  const workspaceId = c.get("workspaceId");
  const body = handshakeSchema.parse(await c.req.json());
  const deviceId = c.req.header("x-lf-device") ?? body.device_id;

  await upsertDevice(workspaceId, deviceId);

  const head = await currentWatermark(workspaceId);
  const { ops, hasMore } = await opsAfter(workspaceId, body.last_watermark);
  const last = ops.at(-1)?.sequence ?? body.last_watermark;

  return c.json({
    // When the backlog is truncated this is the last op returned, so pulling
    // from it continues exactly where the backlog stopped.
    server_watermark: hasMore ? last : Math.max(head, last),
    ops: ops.map(toOpDto),
    has_more: hasMore,
  });
});

// POST /api/v1/sync/push — accept client operations, idempotent on op_id.
syncRouter.post("/push", async (c) => {
  const workspaceId = c.get("workspaceId");
  const body = pushSchema.parse(await c.req.json());

  const deviceId = c.req.header("x-lf-device") ?? body.ops[0]?.device_id ?? "";
  if (deviceId) await upsertDevice(workspaceId, deviceId);

  const owner = await syncRowOwner(workspaceId, c.get("userId"));
  const ctx: MaterializeContext | null = owner
    ? { workspaceId, userId: owner, projectCache: new Map(), afterCommit: [], seenSessions: new Set<string>() }
    : null;

  const accepted: string[] = [];
  const rejected: { op_id: string; reason: string }[] = [];

  for (const op of body.ops) {
    try {
      // Op row + chat mirror commit together: a failed mirror rejects the op
      // so the client retries it, and a replay (op_id already here) is a no-op.
      const outcome = await storeOp(workspaceId, deviceId, op, ctx);
      if (outcome === "foreign") {
        rejected.push({ op_id: op.op_id, reason: "op_id already in use" });
      } else {
        accepted.push(op.op_id);
      }
      // Post-commit work (memory embeddings) is best-effort: the reconcile
      // sweep re-embeds anything this misses.
      for (const task of ctx?.afterCommit?.splice(0) ?? []) {
        await task().catch(() => undefined);
      }
    } catch (err) {
      // Rolled back: nothing to do after it.
      ctx?.afterCommit?.splice(0);
      rejected.push({ op_id: op.op_id, reason: err instanceof Error ? err.message : "insert failed" });
    }
  }

  const watermark = await currentWatermark(workspaceId);
  return c.json({ accepted, rejected, server_watermark: watermark });
});

// POST /api/v1/sync/pull — fetch operations newer than the client's watermark.
syncRouter.post("/pull", async (c) => {
  const workspaceId = c.get("workspaceId");
  const body = pullSchema.parse(await c.req.json());

  const { ops, hasMore } = await opsAfter(workspaceId, body.since);
  return c.json({
    ops: ops.map(toOpDto),
    // Head of the workspace log (informational).
    server_watermark: await currentWatermark(workspaceId),
    // What the client should store: the last op returned (or its own `since`).
    watermark: ops.at(-1)?.sequence ?? body.since,
    has_more: hasMore,
  });
});

// GET /api/v1/sync/operations — recent synced operations (dashboard).
syncRouter.get("/operations", async (c) => {
  const workspaceId = c.get("workspaceId");
  const limit = Number(c.req.query("limit") ?? "50");
  const page = Math.min(Math.max(Number.isFinite(limit) ? limit : 50, 1), 200);

  const ops = await db
    .select()
    .from(syncOperations)
    .where(eq(syncOperations.workspaceId, workspaceId))
    .orderBy(desc(syncOperations.sequence))
    .limit(page);

  return c.json({ operations: ops.map(toOpDto), server_watermark: await currentWatermark(workspaceId) });
});

// GET /api/v1/sync/devices — registered CLI devices (dashboard).
syncRouter.get("/devices", async (c) => {
  const workspaceId = c.get("workspaceId");

  const devices = await db
    .select()
    .from(syncDevices)
    .where(eq(syncDevices.workspaceId, workspaceId))
    .orderBy(desc(syncDevices.lastSeenAt))
    .limit(100);

  return c.json({
    devices: devices.map((d) => ({
      id: d.id,
      device_id: d.deviceId,
      name: d.name,
      last_seen_at: d.lastSeenAt.toISOString(),
      created_at: d.createdAt.toISOString(),
    })),
  });
});

// DELETE /api/v1/sync/operations/:opId — remove a synced operation (dashboard).
syncRouter.delete("/operations/:opId", async (c) => {
  const workspaceId = c.get("workspaceId");
  const opId = c.req.param("opId");
  const [deleted] = await db
    .delete(syncOperations)
    .where(and(eq(syncOperations.workspaceId, workspaceId), eq(syncOperations.id, opId)))
    .returning({ id: syncOperations.id });
  if (!deleted) throw new AppError(404, "not_found", "Operation not found");
  return c.json({ id: opId, deleted: true });
});
