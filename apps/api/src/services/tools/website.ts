/**
 * `website_check`: uptime, status code, response time and a content hash for
 * one of the agent's permitted URLs (`ai_agents.monitor_urls`), stored as a
 * snapshot and compared with the previous one.
 *
 * Permitted means listed on the agent by a person; a URL the model makes up,
 * or reads in a page, is refused. Every request still goes through the SSRF
 * guard, so a listed URL that resolves to a private address is refused too.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, notInArray } from "drizzle-orm";
import { db } from "../../db/client";
import { agents, agentWebsiteSnapshots } from "../../db/schema/agents";
import { normalizeMonitorUrl } from "../agents/monitor-urls";
import { safeRequest } from "../agents/ssrf";
import { registerTool } from "../agents/tools";

/** Snapshots kept per agent and URL; older ones are pruned on each check. */
export const SNAPSHOTS_KEPT = 200;
/** Checks the uptime figure is computed over. */
const UPTIME_WINDOW = 50;

/** Hash the body with whitespace collapsed, so a reflowed page is not "changed". */
export function contentHash(body: string): string {
  return createHash("sha256").update(body.replace(/\s+/g, " ").trim()).digest("hex");
}

registerTool(
  "website_check",
  'Check one of this agent\'s permitted URLs: up/down, HTTP status, response time, and whether the content changed since the previous check (snapshots are stored). Args: {"url": "https://example.com/"}.',
  async (ctx, args) => {
    const url = normalizeMonitorUrl(String(args?.url ?? ""));
    if (!url) return { ok: false, output: "", error: 'Give "url": an http(s) URL from the permitted list.' };

    const agent = await db.query.agents.findFirst({
      where: and(eq(agents.id, ctx.agentId), eq(agents.workspaceId, ctx.workspaceId)),
      columns: { monitorUrls: true },
    });
    const permitted = new Set((agent?.monitorUrls ?? []).map((u) => normalizeMonitorUrl(u)).filter(Boolean));
    if (!permitted.has(url)) {
      return {
        ok: false,
        output: "",
        error: `${url} is not one of this agent's permitted URLs. Only the URLs listed on the agent can be checked.`,
      };
    }

    const res = await safeRequest(url, { timeoutMs: 15_000, maxBytes: 2 * 1024 * 1024 });
    const up = res.ok && res.status >= 200 && res.status < 400;
    const snapshot = {
      workspaceId: ctx.workspaceId,
      agentId: ctx.agentId,
      runId: ctx.agentRunId,
      url,
      statusCode: res.ok ? res.status : (res.status ?? null),
      up,
      responseMs: res.ok ? res.elapsedMs : null,
      contentHash: res.ok && res.body ? contentHash(res.body) : null,
      bytes: res.ok ? res.bytes : null,
      error: res.ok ? (up ? null : `HTTP ${res.status}`) : res.error.slice(0, 500),
    };

    const scope = and(
      eq(agentWebsiteSnapshots.agentId, ctx.agentId),
      eq(agentWebsiteSnapshots.workspaceId, ctx.workspaceId),
      eq(agentWebsiteSnapshots.url, url),
    );
    const [previous] = await db
      .select()
      .from(agentWebsiteSnapshots)
      .where(scope)
      .orderBy(desc(agentWebsiteSnapshots.createdAt))
      .limit(1);

    await db.insert(agentWebsiteSnapshots).values(snapshot);

    const recent = await db
      .select({ id: agentWebsiteSnapshots.id, up: agentWebsiteSnapshots.up })
      .from(agentWebsiteSnapshots)
      .where(scope)
      .orderBy(desc(agentWebsiteSnapshots.createdAt))
      .limit(SNAPSHOTS_KEPT);
    if (recent.length >= SNAPSHOTS_KEPT) {
      await db.delete(agentWebsiteSnapshots).where(and(scope, notInArray(agentWebsiteSnapshots.id, recent.map((r) => r.id))));
    }
    const window = recent.slice(0, UPTIME_WINDOW);
    const upCount = window.filter((r) => r.up).length;

    const changed =
      !previous || !snapshot.contentHash || !previous.contentHash ? null : previous.contentHash !== snapshot.contentHash;
    const result = {
      url,
      up,
      status: snapshot.statusCode,
      responseMs: snapshot.responseMs,
      bytes: snapshot.bytes,
      contentHash: snapshot.contentHash?.slice(0, 16) ?? null,
      changedSincePreviousCheck: changed,
      previous: previous
        ? {
            checkedAt: previous.createdAt.toISOString(),
            up: previous.up,
            status: previous.statusCode,
            responseMs: previous.responseMs,
          }
        : null,
      uptime: `${upCount}/${window.length} checks up (${Math.round((upCount / Math.max(1, window.length)) * 100)}%)`,
      error: snapshot.error,
    };
    return { ok: true, output: JSON.stringify(result) };
  },
  "network",
);
