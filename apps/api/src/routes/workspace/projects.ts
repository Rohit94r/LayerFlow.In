import { and, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  createProjectRequestSchema,
  listProjectsQuerySchema,
  quickCreateProjectRequestSchema,
  updateProjectBriefRequestSchema,
  updateProjectRequestSchema,
  type ListProjectsResponse,
  type ProjectContextResponse,
  type ProjectResponse,
  type ProjectWithBriefResponse,
} from "@layerflow/contracts";
import { db } from "../../db/client";
import { projects } from "../../db/schema/workspace";
import { requireAuth } from "../../middleware/auth";
import { AppError } from "../../middleware/app-error";
import { requireSessionOrApiKey } from "../../services/context/auth";
import { buildProjectContext } from "../../services/context/project-context";
import { recordActivity } from "../../services/workspace/activity";
import {
  ensureGeneralDomain,
  projectCounts,
  toProjectDto,
  toProjectWithBriefDto,
} from "../../services/workspace/projects";
import type { AppEnv } from "../../types";

export const projectsRouter = new Hono<AppEnv>();

// Auth is per route: the `lf` CLI uses an `lf_live_` key for listing (`lf
// link`), quick-create, the brief and the context. Everything else stays
// session-only.
const sessionOrKey = requireSessionOrApiKey;
const sessionOnly = requireAuth;

/**
 * A project-bound key (`lf link`) reaches its own project only. Another
 * project in the same workspace answers 404, exactly like a missing one.
 */
function assertKeyProject(c: Context<AppEnv>, projectId: string | undefined) {
  const bound = c.get("apiKeyProjectId") ?? null;
  if (bound && bound !== projectId) throw new AppError(404, "not_found", "Project not found");
}

// GET /api/projects?domainId=&status=
projectsRouter.get("/", sessionOrKey, async (c) => {
  const workspaceId = c.get("workspaceId");
  const query = listProjectsQuerySchema.parse(c.req.query());

  const rows = await db.query.projects.findMany({
    where: (p, { and, eq }) =>
      and(
        eq(p.workspaceId, workspaceId),
        c.get("apiKeyProjectId") ? eq(p.id, c.get("apiKeyProjectId") as string) : undefined,
        query.domainId ? eq(p.domainId, query.domainId) : undefined,
        query.status ? eq(p.status, query.status) : undefined,
      ),
    orderBy: (p, { desc }) => [desc(p.updatedAt)],
    limit: query.limit,
    offset: query.offset,
  });

  const projectsWithCounts = await Promise.all(
    rows.map(async (row) => {
      const counts = await projectCounts(row.id);
      return toProjectDto(row, counts);
    }),
  );

  const response: ListProjectsResponse = { projects: projectsWithCounts };
  return c.json(response);
});

// POST /api/projects/quick — create without choosing a domain ("General" is
// created on demand). Registered before "/:id" routes so "quick" is literal.
projectsRouter.post("/quick", sessionOrKey, async (c) => {
  if (c.get("apiKeyProjectId")) {
    throw new AppError(403, "forbidden", "A project-bound key cannot create projects");
  }
  const workspaceId = c.get("workspaceId");
  const userId = c.get("userId");
  const body = quickCreateProjectRequestSchema.parse(await c.req.json());

  const domainId = await ensureGeneralDomain(workspaceId);
  const brief = body.brief?.trim() ? body.brief : null;
  const [created] = await db
    .insert(projects)
    .values({ workspaceId, domainId, name: body.name, description: body.description, brief })
    .returning();

  await recordActivity({
    workspaceId,
    // API-key callers have no user; the activity row then has no author.
    userId: userId || undefined,
    type: "project.created",
    title: `Created project "${created.name}"`,
    meta: { projectId: created.id, domainId: created.domainId, quick: true },
  });

  const response: ProjectWithBriefResponse = { project: toProjectWithBriefDto(created) };
  return c.json(response, 201);
});

// GET /api/projects/:id/context — brief, memories, chats (web + CLI), agent
// runs, agents, month spend and a ready-to-inject text block.
projectsRouter.get("/:id/context", sessionOrKey, async (c) => {
  assertKeyProject(c, c.req.param("id"));
  const response: ProjectContextResponse = await buildProjectContext(
    c.get("workspaceId"),
    c.req.param("id"),
  );
  return c.json(response);
});

// PUT /api/projects/:id/brief
projectsRouter.put("/:id/brief", sessionOrKey, async (c) => {
  assertKeyProject(c, c.req.param("id"));
  const workspaceId = c.get("workspaceId");
  const userId = c.get("userId");
  const id = c.req.param("id");
  const body = updateProjectBriefRequestSchema.parse(await c.req.json());

  const [updated] = await db
    .update(projects)
    .set({ brief: body.brief.trim() ? body.brief : null })
    .where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId)))
    .returning();
  if (!updated) throw new AppError(404, "not_found", "Project not found");

  await recordActivity({
    workspaceId,
    userId: userId || undefined,
    type: "project.updated",
    title: `Updated the brief of "${updated.name}"`,
    meta: { projectId: updated.id, field: "brief" },
  });

  const counts = await projectCounts(updated.id);
  const response: ProjectWithBriefResponse = { project: toProjectWithBriefDto(updated, counts) };
  return c.json(response);
});

// GET /api/projects/:id
projectsRouter.get("/:id", sessionOrKey, async (c) => {
  assertKeyProject(c, c.req.param("id"));
  const workspaceId = c.get("workspaceId");
  const id = c.req.param("id");

  const project = await db.query.projects.findFirst({
    where: (p, { and, eq }) => and(eq(p.id, id), eq(p.workspaceId, workspaceId)),
  });
  if (!project) throw new AppError(404, "not_found", "Project not found");

  const counts = await projectCounts(project.id);
  const response: ProjectResponse = { project: toProjectDto(project, counts) };
  return c.json(response);
});

// POST /api/projects
projectsRouter.post("/", sessionOnly, async (c) => {
  const workspaceId = c.get("workspaceId");
  const userId = c.get("userId");
  const body = createProjectRequestSchema.parse(await c.req.json());

  // The target domain must belong to this workspace.
  const domain = await db.query.domains.findFirst({
    where: (d, { and, eq }) => and(eq(d.id, body.domainId), eq(d.workspaceId, workspaceId)),
  });
  if (!domain) throw new AppError(404, "not_found", "Domain not found");

  const [created] = await db
    .insert(projects)
    .values({
      workspaceId,
      domainId: body.domainId,
      name: body.name,
      description: body.description,
    })
    .returning();

  await recordActivity({
    workspaceId,
    userId,
    type: "project.created",
    title: `Created project "${created.name}"`,
    meta: { projectId: created.id, domainId: created.domainId },
  });

  const response: ProjectResponse = { project: toProjectDto(created) };
  return c.json(response, 201);
});

// PATCH /api/projects/:id — rename, edit description, archive/restore.
projectsRouter.patch("/:id", sessionOnly, async (c) => {
  const workspaceId = c.get("workspaceId");
  const userId = c.get("userId");
  const id = c.req.param("id");
  const body = updateProjectRequestSchema.parse(await c.req.json());

  const [updated] = await db
    .update(projects)
    .set({
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
    })
    .where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId)))
    .returning();
  if (!updated) throw new AppError(404, "not_found", "Project not found");

  await recordActivity({
    workspaceId,
    userId,
    type: "project.updated",
    title: `Updated project "${updated.name}"`,
    meta: { projectId: updated.id, status: updated.status },
  });

  const response: ProjectResponse = { project: toProjectDto(updated) };
  return c.json(response);
});

// DELETE /api/projects/:id — hard delete. Folders cascade away; prompts
// survive with projectId set to null (see FK definitions in the schema).
// Prefer PATCH { status: "archived" } when the work should be recoverable.
projectsRouter.delete("/:id", sessionOnly, async (c) => {
  const workspaceId = c.get("workspaceId");
  const id = c.req.param("id");

  const [deleted] = await db
    .delete(projects)
    .where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId)))
    .returning();
  if (!deleted) throw new AppError(404, "not_found", "Project not found");

  return c.json({ deleted: true });
});
