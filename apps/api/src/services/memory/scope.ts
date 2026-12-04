import { and, eq, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client";
import { aiChatSessions } from "../../db/schema/chat";
import { memories } from "../../db/schema/memory";

/**
 * Which memories a chat may retrieve.
 *
 * A memory belongs to a project when `project_id` says so. Rows written before
 * that column existed (or by writers that do not set it yet) are recognised by
 * the older conventions: `meta.projectId`, or a chat/session memory whose
 * source chat belongs to a project.
 *
 * Inside a project, retrieval sees that project's memories plus workspace-level
 * ones (no project by any of the rules above), never another project's.
 */

/** Chat memories: source_id is the chat session id. */
const CHAT_SOURCES = ["chat", "session"] as const;

function projectChats(workspaceId: string, projectId: string) {
  return db
    .select({ id: aiChatSessions.id })
    .from(aiChatSessions)
    .where(and(eq(aiChatSessions.workspaceId, workspaceId), eq(aiChatSessions.projectId, projectId)));
}

function anyProjectChats(workspaceId: string) {
  return db
    .select({ id: aiChatSessions.id })
    .from(aiChatSessions)
    .where(and(eq(aiChatSessions.workspaceId, workspaceId), isNotNull(aiChatSessions.projectId)));
}

/** Memories that belong to `projectId` (by column or legacy convention). */
export function projectMemoryCondition(workspaceId: string, projectId: string): SQL {
  return or(
    eq(memories.projectId, projectId),
    and(
      isNull(memories.projectId),
      or(
        sql`${memories.meta}->>'projectId' = ${projectId}`,
        and(inArray(memories.sourceType, [...CHAT_SOURCES]), inArray(memories.sourceId, projectChats(workspaceId, projectId))),
      ),
    ),
  )!;
}

/** Memories that belong to no project at all. */
export function workspaceLevelMemoryCondition(workspaceId: string): SQL {
  return and(
    isNull(memories.projectId),
    sql`${memories.meta}->>'projectId' IS NULL`,
    or(
      notInArray(memories.sourceType, [...CHAT_SOURCES]),
      isNull(memories.sourceId),
      notInArray(memories.sourceId, anyProjectChats(workspaceId)),
    ),
  )!;
}

/**
 * The retrieval scope for a chat: `projectId` null/undefined → the whole
 * workspace (unchanged behaviour); a project → its memories + workspace-level.
 */
export function memoryScopeCondition(workspaceId: string, projectId?: string | null): SQL | undefined {
  if (!projectId) return undefined;
  return or(projectMemoryCondition(workspaceId, projectId), workspaceLevelMemoryCondition(workspaceId));
}
