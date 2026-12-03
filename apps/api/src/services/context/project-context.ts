import { and, desc, eq, gte, inArray, isNotNull, ne, notInArray, or, sql } from "drizzle-orm";
import type {
  ProjectAgentRunSummary,
  ProjectChatSummary,
  ProjectContextResponse,
} from "@layerflow/contracts";
import { db } from "../../db/client";
import { agentRuns, agents } from "../../db/schema/agents";
import { aiChatMessages, aiChatSessions } from "../../db/schema/chat";
import { usageLedger } from "../../db/schema/cost";
import { memories } from "../../db/schema/memory";
import { AppError } from "../../middleware/app-error";
import { sessionExtras } from "../chat/store";
import { findWorkspaceProject, projectCounts, toProjectWithBriefDto } from "../workspace/projects";

/**
 * Shared project context: the one object web chat, the `lf` CLI and cloud
 * agents all read (GET /api/projects/:id/context). Every query is scoped by
 * workspace first, so a project id from another workspace is a 404, never a
 * partial read.
 */

/** Hard cap on `contextText` (~6k tokens), so every surface sends the same block. */
export const CONTEXT_TEXT_MAX_CHARS = 24_000;
const BRIEF_MAX_CHARS = 12_000;
const MEMORY_LIMIT = 12;
const MEMORY_ITEM_CHARS = 400;
const CHAT_LIMIT = 20;
const CHAT_TEXT_LIMIT = 8;
const CHAT_EXCERPT_CHARS = 200;
const RUN_LIMIT = 10;
const RUN_SUMMARY_CHARS = 500;
const AGENT_LIMIT = 50;

type ProjectMemory = ProjectContextResponse["memories"][number];

/**
 * Project memories first: memories tagged `meta.projectId`, plus memories the
 * extractor wrote from this project's chats (source_type 'chat'). Remaining
 * slots go to the newest workspace-wide memories that belong to no other
 * project (file chunks excluded: they are RAG material, not facts).
 */
async function loadMemories(workspaceId: string, projectId: string): Promise<ProjectMemory[]> {
  const projectChats = db
    .select({ id: aiChatSessions.id })
    .from(aiChatSessions)
    .where(and(eq(aiChatSessions.workspaceId, workspaceId), eq(aiChatSessions.projectId, projectId)));

  const scoped = await db
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.workspaceId, workspaceId),
        or(
          sql`${memories.meta}->>'projectId' = ${projectId}`,
          and(eq(memories.sourceType, "chat"), inArray(memories.sourceId, projectChats)),
        ),
      ),
    )
    .orderBy(desc(memories.updatedAt))
    .limit(MEMORY_LIMIT);

  let rows = scoped;
  if (rows.length < MEMORY_LIMIT) {
    const otherProjectChats = db
      .select({ id: aiChatSessions.id })
      .from(aiChatSessions)
      .where(
        and(
          eq(aiChatSessions.workspaceId, workspaceId),
          isNotNull(aiChatSessions.projectId),
          ne(aiChatSessions.projectId, projectId),
        ),
      );
    const topUp = await db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.workspaceId, workspaceId),
          sql`${memories.meta}->>'projectId' IS NULL`,
          ne(memories.sourceType, "file"),
          or(
            ne(memories.sourceType, "chat"),
            sql`${memories.sourceId} IS NULL`,
            notInArray(memories.sourceId, otherProjectChats),
          ),
          scoped.length > 0 ? notInArray(memories.id, scoped.map((m) => m.id)) : undefined,
        ),
      )
      .orderBy(desc(memories.updatedAt))
      .limit(MEMORY_LIMIT - scoped.length);
    rows = [...scoped, ...topUp];
  }

  return rows.map((m) => ({
    id: m.id,
    content: m.title ? `${m.title}: ${m.body}` : m.body,
    createdAt: m.createdAt.toISOString(),
  }));
}

async function loadChats(
  workspaceId: string,
  projectId: string,
): Promise<Array<ProjectChatSummary & { lastAsk: string | null }>> {
  const rows = await db
    .select({
      id: aiChatSessions.id,
      title: aiChatSessions.title,
      origin: aiChatSessions.origin,
      updatedAt: aiChatSessions.updatedAt,
    })
    .from(aiChatSessions)
    .where(
      and(
        eq(aiChatSessions.workspaceId, workspaceId),
        eq(aiChatSessions.projectId, projectId),
        eq(aiChatSessions.status, "active"),
      ),
    )
    .orderBy(desc(aiChatSessions.updatedAt))
    .limit(CHAT_LIMIT);
  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.id);
  const [extras, lastAsks] = await Promise.all([
    sessionExtras(workspaceId, ids),
    // Newest user message per chat, for the "what was being worked on" line.
    db
      .selectDistinctOn([aiChatMessages.sessionId], {
        sessionId: aiChatMessages.sessionId,
        content: aiChatMessages.content,
      })
      .from(aiChatMessages)
      .where(
        and(
          inArray(aiChatMessages.sessionId, ids.slice(0, CHAT_TEXT_LIMIT)),
          eq(aiChatMessages.role, "user"),
        ),
      )
      .orderBy(aiChatMessages.sessionId, desc(aiChatMessages.createdAt)),
  ]);
  const askBySession = new Map(lastAsks.map((r) => [r.sessionId, r.content]));

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    source: r.origin === "cli" ? "cli" : "web",
    messageCount: extras.get(r.id)?.messageCount ?? 0,
    updatedAt: r.updatedAt.toISOString(),
    lastAsk: askBySession.get(r.id) ?? null,
  }));
}

async function loadAgentRuns(workspaceId: string, projectId: string): Promise<ProjectAgentRunSummary[]> {
  const rows = await db
    .select({
      id: agentRuns.id,
      agentId: agentRuns.agentId,
      agentName: agents.name,
      status: agentRuns.status,
      output: agentRuns.output,
      errorMessage: agentRuns.errorMessage,
      costMicro: agentRuns.costMicro,
      completedAt: agentRuns.completedAt,
    })
    .from(agentRuns)
    .innerJoin(agents, and(eq(agents.id, agentRuns.agentId), eq(agents.workspaceId, workspaceId)))
    .where(and(eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.projectId, projectId)))
    .orderBy(desc(agentRuns.createdAt))
    .limit(RUN_LIMIT);

  return rows.map((r) => {
    const result = r.output ?? r.errorMessage;
    return {
      id: r.id,
      agentId: r.agentId,
      agentName: r.agentName,
      status: r.status,
      summary: result ? truncate(result, RUN_SUMMARY_CHARS) : null,
      costMicro: Math.max(0, Number(r.costMicro ?? 0)),
      finishedAt: r.completedAt ? r.completedAt.toISOString() : null,
    };
  });
}

async function loadAgents(workspaceId: string, projectId: string) {
  return db
    .select({
      id: agents.id,
      name: agents.name,
      status: agents.status,
      scheduleCron: agents.scheduleCron,
    })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.projectId, projectId)))
    .orderBy(desc(agents.updatedAt))
    .limit(AGENT_LIMIT);
}

/**
 * Spend attributable to the project since the start of the current UTC month.
 *
 * Source of truth is the immutable `usage_ledger` (every metered model call
 * settles there: chat, agents, gateway/CLI). A ledger row counts toward the
 * project when EITHER
 *   - it carries this project's id (gateway calls sent with `x-lf-project` /
 *     `project_id`, or made with a project-bound API key), OR
 *   - it belongs to the job of one of this project's chat sessions (every web
 *     chat has a job; its messages settle with that job id), OR
 *   - it belongs to the job of one of this project's agent runs.
 * One query with OR, so a row matching several rules is counted once.
 */
export async function projectMonthSpendMicro(
  workspaceId: string,
  projectId: string,
  now = new Date(),
): Promise<number> {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const chatJobs = db
    .select({ id: aiChatSessions.jobId })
    .from(aiChatSessions)
    .where(
      and(
        eq(aiChatSessions.workspaceId, workspaceId),
        eq(aiChatSessions.projectId, projectId),
        isNotNull(aiChatSessions.jobId),
      ),
    );
  const runJobs = db
    .select({ id: agentRuns.jobId })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.workspaceId, workspaceId),
        eq(agentRuns.projectId, projectId),
        isNotNull(agentRuns.jobId),
      ),
    );

  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${usageLedger.costMicro}), 0)` })
    .from(usageLedger)
    .where(
      and(
        eq(usageLedger.workspaceId, workspaceId),
        gte(usageLedger.createdAt, monthStart),
        or(
          eq(usageLedger.projectId, projectId),
          inArray(usageLedger.jobId, chatJobs),
          inArray(usageLedger.jobId, runJobs),
        ),
      ),
    );
  return Math.max(0, Number(row?.total ?? 0));
}

/** Full context for one project, or 404 if it is not in the workspace. */
export async function buildProjectContext(
  workspaceId: string,
  projectId: string,
): Promise<ProjectContextResponse> {
  const project = await findWorkspaceProject(workspaceId, projectId);
  if (!project) throw new AppError(404, "not_found", "Project not found");

  const [counts, projectMemories, chats, runs, projectAgents, monthSpendMicro] = await Promise.all([
    projectCounts(project.id),
    loadMemories(workspaceId, project.id),
    loadChats(workspaceId, project.id),
    loadAgentRuns(workspaceId, project.id),
    loadAgents(workspaceId, project.id),
    projectMonthSpendMicro(workspaceId, project.id),
  ]);

  const contextText = renderContextText({
    name: project.name,
    description: project.description,
    brief: project.brief,
    memories: projectMemories,
    runs,
    chats,
  });

  return {
    project: toProjectWithBriefDto(project, counts),
    memories: projectMemories,
    chats: chats.map(({ lastAsk: _lastAsk, ...chat }) => chat),
    agentRuns: runs,
    agents: projectAgents,
    usage: { monthSpendMicro },
    contextText,
  };
}

/**
 * Just the ready-to-inject text. Returns "" when the project does not exist in
 * the workspace, so callers (chat injection, agent runs) can inject it
 * unconditionally.
 */
export async function buildProjectContextText(workspaceId: string, projectId: string): Promise<string> {
  try {
    return (await buildProjectContext(workspaceId, projectId)).contextText;
  } catch (err) {
    if (err instanceof AppError && err.status === 404) return "";
    throw err;
  }
}

// ── Text rendering ──────────────────────────────────────────────

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** One-line, length-capped rendering for list items. */
function oneLine(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}

function day(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "unknown date";
}

/**
 * Brief first (it is what the user wrote on purpose), then memory, then the
 * latest agent results, then recent conversations. Each item is truncated on
 * its own and the whole block is capped at CONTEXT_TEXT_MAX_CHARS, so a long
 * brief can push later sections out but never the other way round.
 */
export function renderContextText(input: {
  name: string;
  description: string | null;
  brief: string | null;
  memories: ProjectMemory[];
  runs: ProjectAgentRunSummary[];
  chats: Array<ProjectChatSummary & { lastAsk?: string | null }>;
}): string {
  const parts: string[] = [`# Project: ${oneLine(input.name, 120)}`];
  if (input.description?.trim()) parts.push(oneLine(input.description, 500));

  const brief = input.brief?.trim();
  parts.push("", "## Brief", brief ? truncate(brief, BRIEF_MAX_CHARS) : "(no brief yet)");

  if (input.memories.length > 0) {
    parts.push("", "## Memory");
    for (const m of input.memories) parts.push(`- ${oneLine(m.content, MEMORY_ITEM_CHARS)}`);
  }

  if (input.runs.length > 0) {
    parts.push("", "## Latest agent results");
    for (const r of input.runs) {
      const head = `- ${oneLine(r.agentName, 80)} (${r.status}, ${day(r.finishedAt)})`;
      parts.push(r.summary ? `${head}: ${oneLine(r.summary, RUN_SUMMARY_CHARS)}` : head);
    }
  }

  if (input.chats.length > 0) {
    parts.push("", "## Recent conversations");
    for (const c of input.chats.slice(0, CHAT_TEXT_LIMIT)) {
      const head = `- "${oneLine(c.title, 100)}" (${c.source}, ${c.messageCount} messages, ${day(c.updatedAt)})`;
      parts.push(c.lastAsk ? `${head}: last ask: ${oneLine(c.lastAsk, CHAT_EXCERPT_CHARS)}` : head);
    }
  }

  const text = parts.join("\n");
  if (text.length <= CONTEXT_TEXT_MAX_CHARS) return text;
  const marker = "\n…[project context truncated]";
  return text.slice(0, CONTEXT_TEXT_MAX_CHARS - marker.length).trimEnd() + marker;
}
