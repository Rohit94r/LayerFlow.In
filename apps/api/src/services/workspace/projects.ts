import { and, eq, isNull, sql } from "drizzle-orm";
import type { Project } from "@layerflow/contracts";
import { db } from "../../db/client";
import { prompts } from "../../db/schema/prompts";
import { domains, projects } from "../../db/schema/workspace";

export type ProjectRow = typeof projects.$inferSelect;

export async function projectCounts(projectId: string) {
  const [promptRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(prompts)
    .where(and(eq(prompts.projectId, projectId), isNull(prompts.archivedAt)));
  return {
    promptCount: Number(promptRow?.count ?? 0),
    learningCount: 0,
  };
}

export function toProjectDto(
  row: ProjectRow,
  counts?: { promptCount: number; learningCount: number },
): Project {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    domainId: row.domainId,
    name: row.name,
    description: row.description,
    status: row.status,
    promptCount: counts?.promptCount ?? 0,
    learningCount: counts?.learningCount ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The project DTO plus its brief (quick-create, brief update, context). */
export function toProjectWithBriefDto(
  row: ProjectRow,
  counts?: { promptCount: number; learningCount: number },
): Project & { brief: string | null } {
  return { ...toProjectDto(row, counts), brief: row.brief ?? null };
}

/** A project, only if it belongs to the workspace. */
export async function findWorkspaceProject(
  workspaceId: string,
  projectId: string,
): Promise<ProjectRow | null> {
  const row = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)),
  });
  return row ?? null;
}

const GENERAL_DOMAIN = {
  name: "General",
  slug: "general",
  description: "Projects created without picking a domain",
  icon: "Folder",
  color: "#94a3b8",
};

/**
 * The workspace's "General" domain, created on first use. Quick-create puts
 * projects here so nobody has to pick a domain before they can start. Safe
 * under concurrency: the (workspace_id, slug) unique index makes the insert a
 * no-op for the loser, who then reads the winner's row.
 */
export async function ensureGeneralDomain(workspaceId: string): Promise<string> {
  const find = () =>
    db.query.domains.findFirst({
      where: and(eq(domains.workspaceId, workspaceId), eq(domains.slug, GENERAL_DOMAIN.slug)),
      columns: { id: true },
    });

  const existing = await find();
  if (existing) return existing.id;

  await db
    .insert(domains)
    .values({ workspaceId, ...GENERAL_DOMAIN, sortOrder: 999 })
    .onConflictDoNothing({ target: [domains.workspaceId, domains.slug] });

  const created = await find();
  if (!created) throw new Error("could not create the General domain");
  return created.id;
}
