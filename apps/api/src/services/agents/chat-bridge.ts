import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db/client";
import { aiChatSessions } from "../../db/schema/chat";
import { agentRuns, agents } from "../../db/schema/agents";
import { logger } from "../../config/logger";
import { insertChatMessage } from "../chat/store";

/**
 * Bridge an agent run's result back into the chat thread that owns its job.
 *
 * WHY THIS EXISTS
 * ---------------
 * A chat session and a job are already the same piece of work: the first user
 * message becomes the job's objective (services/chat/router.ts), and the
 * terminal claims that same job. But a finished AGENT run used to write its
 * findings nowhere a human was reading — you started work in chat, the agent
 * did it, and the result existed only in the agent panel and the run row.
 *
 * So the person who started the work had to go and look for it. That is the
 * whole gap between "an agent feature" and "a colleague you handed something
 * to".
 *
 * WHAT IT DOES
 * ------------
 * On run completion, append ONE assistant message to the chat session bound to
 * the run's job. Deliberately one message, appended after the fact:
 *
 *  - Not a stream. Agent output arrives as a completion, not token by token,
 *    and inventing partial messages would mean writing the same content twice
 *    with different fidelity.
 *  - Not into a new session. The whole point is the existing thread.
 *  - Marked with its own model/provider so the UI can style it as machine
 *    output rather than pretending a provider wrote it.
 *
 * FAILURE IS NEVER FATAL
 * ----------------------
 * A notification that cannot be delivered must not fail the run that produced
 * it. Every failure here is logged and swallowed: the run's real result is in
 * `agent_runs.output` and is already durable there.
 */

/** Marker stored on the message so the UI can tell agent output from a reply. */
export const AGENT_MESSAGE_KIND = "agent";

function firstNonEmpty(...candidates: Array<string | null | undefined>): string | null {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c;
  }
  return null;
}

/**
 * Flatten an agent run's output into something worth reading in a chat.
 *
 * Agent output is whatever the model returned, so it is usually a string but
 * can be structured. Handles the three shapes that actually occur without
 * pretending to understand arbitrary JSON.
 */
export function renderAgentOutput(
  output: unknown,
  agentName: string,
  meta: { status: string; costMicro?: number | null; runId?: string | null },
): string {
  const parts: string[] = [];

  if (meta.status === "failed") {
    parts.push(`**${agentName}** could not finish this run.`);
    return parts.join("\n");
  }

  parts.push(`**${agentName}** finished.`);

  let body: string | null = null;
  if (typeof output === "string") {
    body = output;
  } else if (output && typeof output === "object") {
    // Prefer the shapes the business agents actually return, then fall back.
    const rec = output as Record<string, unknown>;
    const summary =
      firstNonEmpty(
        typeof rec.summary === "string" ? rec.summary : null,
        typeof rec.output === "string" ? rec.output : null,
        typeof rec.result === "string" ? rec.result : null,
        typeof rec.body === "string" ? rec.body : null,
      );
    body = summary ?? JSON.stringify(output, null, 2);
  }

  if (body) {
    parts.push("", body.trim().slice(0, 8_000));
  }

  const bits: string[] = [];
  if (typeof meta.costMicro === "number" && meta.costMicro > 0) {
    bits.push(`$${(meta.costMicro / 1e6).toFixed(4)}`);
  }
  if (bits.length) parts.push("", `_${bits.join(" · ")}_`);

  return parts.join("\n");
}

/** Find the chat session that owns this job, if there is one. */
async function sessionForJob(
  workspaceId: string,
  jobId: string,
): Promise<{ id: string } | null> {
  const row = await db.query.aiChatSessions.findFirst({
    where: and(eq(aiChatSessions.workspaceId, workspaceId), eq(aiChatSessions.jobId, jobId)),
    columns: { id: true },
  });
  return row ?? null;
}

/**
 * Append a completed run to its chat thread.
 *
 * Safe to call more than once for the same run: the run id is the idempotency
 * key. `chat_posted_at` is claimed in one conditional UPDATE before the
 * message is written, so a retried or concurrent call posts nothing twice,
 * while a second run of the same agent in the same thread still posts its
 * own result. (Keying on `model = agent:<agentId>` per session used to drop
 * every run after the first.) A failed insert releases the claim.
 */
export async function postRunToChatThread(input: {
  workspaceId: string;
  runId: string;
}): Promise<{ posted: boolean; reason?: string; sessionId?: string }> {
  try {
    const run = await db.query.agentRuns.findFirst({
      where: and(eq(agentRuns.id, input.runId), eq(agentRuns.workspaceId, input.workspaceId)),
    });
    if (!run) return { posted: false, reason: "run_not_found" };

    const jobId = run.jobId;
    // A run started from the agent panel rather than from chat has no thread to
    // write into. That is normal, not an error.
    if (!jobId) return { posted: false, reason: "run_has_no_job" };

    const session = await sessionForJob(input.workspaceId, jobId);
    if (!session) return { posted: false, reason: "job_has_no_chat_session" };

    // Idempotency: one chat message per run, claimed before it is written.
    const [claimed] = await db
      .update(agentRuns)
      .set({ chatPostedAt: new Date() })
      .where(and(eq(agentRuns.id, run.id), isNull(agentRuns.chatPostedAt)))
      .returning({ id: agentRuns.id });
    if (!claimed) return { posted: false, reason: "already_posted", sessionId: session.id };

    const agent = await db.query.agents.findFirst({
      where: eq(agents.id, run.agentId),
      columns: { name: true },
    });
    const agentName = agent?.name ?? "Your agent";

    const content = renderAgentOutput(run.output, agentName, {
      status: run.status,
      costMicro: run.costMicro,
      runId: run.id,
    });

    try {
      await insertChatMessage({
        sessionId: session.id,
        role: "assistant",
        content,
        model: `agent:${run.agentId}`,
        provider: AGENT_MESSAGE_KIND,
        costMicro: run.costMicro ?? 0,
        latencyMs: run.runLatencyMs ?? undefined,
      });
    } catch (err) {
      // Release the claim so a later call can post it.
      await db.update(agentRuns).set({ chatPostedAt: null }).where(eq(agentRuns.id, run.id));
      throw err;
    }

    logger.info(
      { runId: run.id, sessionId: session.id, jobId, agentId: run.agentId },
      "agent run posted to chat thread",
    );
    return { posted: true, sessionId: session.id };
  } catch (err) {
    // Never fail a completed run because its result could not be forwarded.
    logger.warn({ err, runId: input.runId }, "could not post agent run to chat thread");
    return { posted: false, reason: "error" };
  }
}