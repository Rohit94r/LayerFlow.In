import type { HistoryItem, ListHistoryQuery, ListHistoryResponse } from "@layerflow/contracts";
import { and, desc, eq, ilike, inArray, lt, ne, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { agentRuns, agents } from "../../db/schema/agents";
import { aiChatMessages, aiChatSessions } from "../../db/schema/chat";

/**
 * Unified history: web chats, terminal sessions (origin 'cli', written by the
 * gateway for lf, or by the old sync) and agent runs, newest first, from one
 * database. Each source is read with the same filters and page size, merged,
 * and cut to the page; the cursor is the last item's updatedAt.
 */
export async function listHistory(workspaceId: string, query: ListHistoryQuery): Promise<ListHistoryResponse> {
  const before = query.before ? new Date(query.before) : null;
  const limit = query.limit;
  const wantChat = query.kind === "all" || query.kind === "chat";
  const wantTerminal = query.kind === "all" || query.kind === "terminal";
  const wantAgent = query.kind === "all" || query.kind === "agent";
  const like = query.q ? `%${query.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;

  const threadWhere = (origin: "web" | "cli") =>
    and(
      eq(aiChatSessions.workspaceId, workspaceId),
      eq(aiChatSessions.status, "active"),
      origin === "cli" ? eq(aiChatSessions.origin, "cli") : ne(aiChatSessions.origin, "cli"),
      query.projectId ? eq(aiChatSessions.projectId, query.projectId) : undefined,
      like ? ilike(aiChatSessions.title, like) : undefined,
      before ? lt(aiChatSessions.updatedAt, before) : undefined,
    );

  const threads = (origin: "web" | "cli") =>
    db
      .select()
      .from(aiChatSessions)
      .where(threadWhere(origin))
      .orderBy(desc(aiChatSessions.updatedAt))
      .limit(limit);

  const runWhere = and(
    eq(agentRuns.workspaceId, workspaceId),
    query.projectId ? eq(agentRuns.projectId, query.projectId) : undefined,
    like ? sql`(${agents.name} ILIKE ${like} OR ${agentRuns.input} ILIKE ${like})` : undefined,
    before ? lt(agentRuns.updatedAt, before) : undefined,
  );

  const [chats, terminals, runs] = await Promise.all([
    wantChat ? threads("web") : Promise.resolve([]),
    wantTerminal ? threads("cli") : Promise.resolve([]),
    wantAgent
      ? db
          .select({ run: agentRuns, agentName: agents.name })
          .from(agentRuns)
          .innerJoin(agents, eq(agents.id, agentRuns.agentId))
          .where(runWhere)
          .orderBy(desc(agentRuns.updatedAt))
          .limit(limit)
      : Promise.resolve([]),
  ]);

  // Message count, tokens and cost per thread in one grouped query.
  const threadIds = [...chats, ...terminals].map((t) => t.id);
  const extras = new Map<string, { messageCount: number; tokens: number; costMicro: number }>();
  if (threadIds.length > 0) {
    const rows = await db
      .select({
        sessionId: aiChatMessages.sessionId,
        messageCount: sql<number>`count(*)`,
        tokens: sql<number>`coalesce(sum(${aiChatMessages.tokensIn} + ${aiChatMessages.tokensOut}), 0)`,
        costMicro: sql<number>`coalesce(sum(${aiChatMessages.costMicro}), 0)`,
      })
      .from(aiChatMessages)
      .where(inArray(aiChatMessages.sessionId, threadIds))
      .groupBy(aiChatMessages.sessionId);
    for (const r of rows) {
      extras.set(r.sessionId, {
        messageCount: Number(r.messageCount),
        tokens: Number(r.tokens),
        costMicro: Number(r.costMicro),
      });
    }
  }

  const threadItem = (kind: "chat" | "terminal") => (t: typeof aiChatSessions.$inferSelect): HistoryItem => {
    const x = extras.get(t.id) ?? { messageCount: 0, tokens: 0, costMicro: 0 };
    return {
      kind,
      id: t.id,
      title: t.title,
      agentName: null,
      model: t.defaultModel,
      status: t.status,
      messageCount: x.messageCount,
      tokens: x.tokens,
      costMicro: x.costMicro,
      projectId: t.projectId,
      jobId: t.jobId,
      href: `/chat/${t.id}`,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
    };
  };

  const items: HistoryItem[] = [
    ...chats.map(threadItem("chat")),
    ...terminals.map(threadItem("terminal")),
    ...runs.map(({ run, agentName }) => ({
      kind: "agent" as const,
      id: run.id,
      title: run.input.split("\n")[0]?.slice(0, 120) || agentName,
      agentName,
      model: run.model,
      status: run.status,
      messageCount: 0,
      tokens: run.inputTokens + run.outputTokens,
      costMicro: run.costMicro,
      projectId: run.projectId,
      jobId: run.jobId,
      href: `/agents/${run.agentId}?run=${run.id}`,
      createdAt: run.createdAt.toISOString(),
      updatedAt: run.updatedAt.toISOString(),
    })),
  ]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);

  // Totals per kind (ignoring the cursor) for the filter tabs.
  const [chatCount, terminalCount, agentCount] = await Promise.all([
    countThreads(workspaceId, "web", query.projectId),
    countThreads(workspaceId, "cli", query.projectId),
    db
      .select({ n: sql<number>`count(*)` })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.workspaceId, workspaceId),
          query.projectId ? eq(agentRuns.projectId, query.projectId) : undefined,
        ),
      )
      .then((r) => Number(r[0]?.n ?? 0)),
  ]);

  const full = chats.length === limit || terminals.length === limit || runs.length === limit;
  return {
    items,
    counts: { chat: chatCount, terminal: terminalCount, agent: agentCount },
    nextCursor: items.length === limit || (full && items.length > 0) ? (items.at(-1)?.updatedAt ?? null) : null,
  };
}

async function countThreads(workspaceId: string, origin: "web" | "cli", projectId?: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(aiChatSessions)
    .where(
      and(
        eq(aiChatSessions.workspaceId, workspaceId),
        eq(aiChatSessions.status, "active"),
        origin === "cli" ? eq(aiChatSessions.origin, "cli") : ne(aiChatSessions.origin, "cli"),
        projectId ? eq(aiChatSessions.projectId, projectId) : undefined,
      ),
    );
  return Number(row?.n ?? 0);
}
