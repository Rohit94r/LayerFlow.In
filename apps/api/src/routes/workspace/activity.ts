import { and, desc, eq, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  listActivityQuerySchema,
  type ActivityEvent,
  type ListActivityResponse,
} from "@layerflow/contracts";
import { db } from "../../db/client";
import { activityEvents } from "../../db/schema/workspace";
import { requireAuth } from "../../middleware/auth";
import type { AppEnv } from "../../types";

export const activityRouter = new Hono<AppEnv>();

activityRouter.use(requireAuth);

function toActivityDto(row: typeof activityEvents.$inferSelect): ActivityEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    projectId: row.projectId ?? null,
    type: row.type,
    title: row.title,
    description: row.description,
    meta: (row.meta as Record<string, unknown> | null) ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

// GET /api/activity?projectId= — newest first. With projectId, the events of
// that project: the project_id column, or meta.projectId on rows written
// before the column existed (or by writers that only set meta).
activityRouter.get("/", async (c) => {
  const workspaceId = c.get("workspaceId");
  const query = listActivityQuerySchema.parse(c.req.query());

  const rows = await db
    .select()
    .from(activityEvents)
    .where(
      and(
        eq(activityEvents.workspaceId, workspaceId),
        query.projectId
          ? or(
              eq(activityEvents.projectId, query.projectId),
              sql`${activityEvents.meta}->>'projectId' = ${query.projectId}`,
            )
          : undefined,
      ),
    )
    .orderBy(desc(activityEvents.createdAt))
    .limit(query.limit)
    .offset(query.offset);

  const response: ListActivityResponse = { events: rows.map(toActivityDto) };
  return c.json(response);
});
