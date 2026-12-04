import { Hono, type Context } from "hono";
import {
  acceptTaskRequestSchema,
  appendTaskEventRequestSchema,
  listTaskEventsQuerySchema,
  listTaskOffersQuerySchema,
  listTasksQuerySchema,
  taskVersionedRequestSchema,
  type AppendTaskEventResponse,
  type ListTaskEventsResponse,
  type ListTasksResponse,
  type TaskDetailResponse,
  type TaskResponse,
} from "@layerflow/contracts";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth";
import { AppError } from "../../middleware/app-error";
import { requireSessionOrApiKey } from "../../services/context/auth";
import {
  acceptTask,
  appendTaskEvent,
  cancelTask,
  createTask,
  getTask,
  listProjectTasks,
  listTaskEvents,
  listTaskOffers,
  listWorkspaceTasks,
  offerTask,
  type TaskCaller,
  type TaskScope,
} from "../../services/tasks/tasks";
import type { AppEnv } from "../../types";

/**
 * Task API (contract: packages/contracts/src/task.ts).
 *
 * Auth: a session cookie, or `Authorization: Bearer lf_live_…` for the `lf`
 * CLI. A key acts for its workspace only (another workspace's task or project
 * is a 404) and, when bound to a project, for that project only. Creating and
 * offering are session-only; accepting needs a key and an enrolled device.
 */

function scopeOf(c: Context<AppEnv>): TaskScope {
  return { workspaceId: c.get("workspaceId"), apiKeyProjectId: c.get("apiKeyProjectId") ?? null };
}

function callerOf(c: Context<AppEnv>): TaskCaller {
  const apiKeyId = c.get("apiKeyId");
  if (apiKeyId) return { kind: "key", apiKeyId, deviceId: c.req.header("x-lf-device") ?? null };
  return { kind: "user", userId: c.get("userId") };
}

async function jsonBody(c: Context<AppEnv>): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(400, "validation_error", "Body must be JSON");
  }
}

// ── /api/projects/:id/tasks ────────────────────────────────────────────

export const projectTasksRouter = new Hono<AppEnv>();

// POST /api/projects/:id/tasks — create from chat (session only).
projectTasksRouter.post("/:id/tasks", requireAuth, async (c) => {
  const task = await createTask(scopeOf(c), c.get("userId"), c.req.param("id"), (await jsonBody(c)) as never);
  const response: TaskResponse = { task };
  return c.json(response, 201);
});

// GET /api/projects/:id/tasks?status=&limit=
projectTasksRouter.get("/:id/tasks", requireSessionOrApiKey, async (c) => {
  const query = listTasksQuerySchema.parse(c.req.query());
  const tasks = await listProjectTasks(scopeOf(c), c.req.param("id"), query);
  const response: ListTasksResponse = { tasks };
  return c.json(response);
});

// ── /api/tasks ─────────────────────────────────────────────────────────

export const tasksRouter = new Hono<AppEnv>();
tasksRouter.use(requireSessionOrApiKey);

// GET /api/tasks/offers?projectId= — the CLI's inbox (registered before /:id).
tasksRouter.get("/offers", async (c) => {
  const query = listTaskOffersQuerySchema.parse(c.req.query());
  const tasks = await listTaskOffers(scopeOf(c), query.projectId);
  const response: ListTasksResponse = { tasks };
  return c.json(response);
});

const recentQuerySchema = z.object({
  status: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// GET /api/tasks?status=offered,in_progress — recent workspace tasks (terminal page).
tasksRouter.get("/", async (c) => {
  const query = recentQuerySchema.parse(c.req.query());
  const statuses = query.status
    ? z
        .array(listTasksQuerySchema.shape.status.unwrap())
        .parse(query.status.split(",").map((s) => s.trim()).filter(Boolean))
    : undefined;
  const tasks = await listWorkspaceTasks(scopeOf(c), { statuses, limit: query.limit });
  const response: ListTasksResponse = { tasks };
  return c.json(response);
});

// GET /api/tasks/:id — task + its events (oldest first).
tasksRouter.get("/:id", async (c) => {
  const response: TaskDetailResponse = await getTask(scopeOf(c), c.req.param("id"));
  return c.json(response);
});

// POST /api/tasks/:id/offer — draft → offered (session only).
tasksRouter.post("/:id/offer", async (c) => {
  const caller = callerOf(c);
  if (caller.kind !== "user") throw new AppError(401, "unauthorized", "Offering a task needs a signed-in user");
  const body = taskVersionedRequestSchema.parse(await jsonBody(c));
  const task = await offerTask(scopeOf(c), c.req.param("id"), caller.userId, body);
  const response: TaskResponse = { task };
  return c.json(response);
});

// POST /api/tasks/:id/accept — offered → accepted (lf_live_ key + enrolled device).
tasksRouter.post("/:id/accept", async (c) => {
  if (!c.get("apiKeyId")) {
    throw new AppError(403, "device_required", "Tasks are accepted from the lf CLI with a device");
  }
  const raw = (await jsonBody(c)) as Record<string, unknown>;
  const body = acceptTaskRequestSchema.parse({ ...raw, deviceId: raw.deviceId ?? c.req.header("x-lf-device") });
  const task = await acceptTask(scopeOf(c), c.req.param("id"), body);
  const response: TaskResponse = { task };
  return c.json(response);
});

// POST /api/tasks/:id/events — idempotent on idempotencyKey (201 new, 200 replay).
tasksRouter.post("/:id/events", async (c) => {
  const body = appendTaskEventRequestSchema.parse(await jsonBody(c));
  const result = await appendTaskEvent(scopeOf(c), c.req.param("id"), callerOf(c), body);
  const response: AppendTaskEventResponse = result;
  return c.json(response, result.duplicate ? 200 : 201);
});

// GET /api/tasks/:id/events?after=<cursor>&limit=
tasksRouter.get("/:id/events", async (c) => {
  const query = listTaskEventsQuerySchema.parse(c.req.query());
  const response: ListTaskEventsResponse = await listTaskEvents(scopeOf(c), c.req.param("id"), query);
  return c.json(response);
});

// POST /api/tasks/:id/cancel
tasksRouter.post("/:id/cancel", async (c) => {
  const raw = (await jsonBody(c)) as Record<string, unknown>;
  const body = taskVersionedRequestSchema.extend({ deviceId: z.string().max(128).optional() }).parse(raw);
  const task = await cancelTask(scopeOf(c), c.req.param("id"), callerOf(c), body);
  const response: TaskResponse = { task };
  return c.json(response);
});
