import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import {
  agentClarifications,
  agentRuns,
  agents,
  type AgentClarificationRow,
} from "../../db/schema/agents";
import { AppError } from "../../middleware/app-error";

/**
 * Agents asking for what they need.
 *
 * The run is blocked until a human answers, exactly as an approval gate is.
 * That parallelism is deliberate: an operator who has watched a run stop for
 * permission understands a run stopping for information without being told the
 * difference, and one mental model for "something is waiting on me" beats two.
 */

export interface ClarificationQuestion {
  id: string;
  question: string;
  hint?: string;
  example?: string;
}

/** Stable, human-meaningful ids so an answer maps back to its question. */
function questionId(index: number, question: string): string {
  const slug = question
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return slug ? `q${index + 1}_${slug}` : `q${index + 1}`;
}

/**
 * Normalise whatever the model produced into questions we can render.
 *
 * A model asked to return JSON returns JSON most of the time and prose the rest,
 * so this accepts a bare string, an array of strings, or an array of objects —
 * and if all of that fails it keeps the raw text as a single question rather
 * than dropping it. Losing the content is much worse than rendering it without
 * the structure.
 */
export function normaliseQuestions(raw: unknown): ClarificationQuestion[] {
  const candidates: string[] = [];

  const pushFrom = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) candidates.push(value.trim());
    else if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      const text = record.question ?? record.text ?? record.label ?? record.prompt;
      if (typeof text === "string" && text.trim()) {
        const hint = typeof record.hint === "string" ? record.hint : undefined;
        const example = typeof record.example === "string" ? record.example : undefined;
        candidates.push(
          hint || example ? `${text.trim()}${hint ? ` (${hint})` : ""}` : text.trim(),
        );
      }
    }
  };

  if (Array.isArray(raw)) raw.forEach(pushFrom);
  else pushFrom(raw);

  const deduped = Array.from(new Set(candidates)).slice(0, 8);

  return deduped.map((question, index) => ({ id: questionId(index, question), question }));
}

/**
 * Record that a run is blocked waiting for input.
 *
 * Returns null when a clarification is already pending for this run. The caller
 * treats that as "already handled" rather than an error: the model may call
 * the tool more than once in a batch, and opening a second prompt for a run
 * that is already waiting just gives the operator the same question twice.
 */
export async function openClarification(input: {
  workspaceId: string;
  agentId: string;
  runId: string;
  reason: string;
  questions: unknown;
}): Promise<AgentClarificationRow | null> {
  const questions = normaliseQuestions(input.questions);
  if (questions.length === 0) return null;

  const existing = await db.query.agentClarifications.findFirst({
    where: and(
      eq(agentClarifications.runId, input.runId),
      eq(agentClarifications.status, "pending"),
    ),
  });
  if (existing) return null;

  const [row] = await db
    .insert(agentClarifications)
    .values({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      runId: input.runId,
      reason: input.reason.slice(0, 4000),
      questions,
      status: "pending",
    })
    .returning();

  return row ?? null;
}

export async function getClarificationByRun(
  workspaceId: string,
  runId: string,
): Promise<AgentClarificationRow | null> {
  const row = await db.query.agentClarifications.findFirst({
    where: and(
      eq(agentClarifications.workspaceId, workspaceId),
      eq(agentClarifications.runId, runId),
    ),
  });
  return row ?? null;
}

export async function listPendingClarifications(workspaceId: string): Promise<
  Array<AgentClarificationRow & { agentName: string }>
> {
  const rows = await db
    .select({
      clarification: agentClarifications,
      agentName: agents.name,
    })
    .from(agentClarifications)
    .innerJoin(agents, eq(agents.id, agentClarifications.agentId))
    .where(
      and(
        eq(agentClarifications.workspaceId, workspaceId),
        eq(agentClarifications.status, "pending"),
      ),
    )
    .orderBy(desc(agentClarifications.createdAt));

  return rows.map((r) => ({ ...r.clarification, agentName: r.agentName }));
}

/**
 * Store answers and hand back what the agent should read.
 *
 * Returns a formatted block rather than raw JSON because this string goes
 * straight into the model's context. A model handed `[{"id":"q1","answer":"..."}]`
 * has to work out the correspondence; the same content as "Q: ... A: ..." does
 * not.
 */
export async function answerClarification(input: {
  workspaceId: string;
  clarificationId: string;
  answers: Array<{ id: string; answer: string }>;
}): Promise<{ row: AgentClarificationRow; contextBlock: string }> {
  const existing = await db.query.agentClarifications.findFirst({
    where: and(
      eq(agentClarifications.workspaceId, input.workspaceId),
      eq(agentClarifications.id, input.clarificationId),
    ),
  });

  if (!existing) throw new AppError(404, "not_found", "Question not found");
  if (existing.status !== "pending") {
    throw new AppError(409, "already_answered", "This question was already answered");
  }

  const cleaned = input.answers
    .map((a) => ({ id: a.id, answer: a.answer.trim() }))
    .filter((a) => a.answer.length > 0);

  if (cleaned.length === 0) {
    throw new AppError(422, "no_answers", "Answer at least one question.");
  }

  const [row] = await db
    .update(agentClarifications)
    .set({ answers: cleaned, status: "answered", answeredAt: new Date() })
    .where(eq(agentClarifications.id, existing.id))
    .returning();

  const answered = row ?? existing;
  const contextBlock = renderAnswersForModel(answered);
  return { row: answered, contextBlock };
}

export function renderAnswersForModel(row: AgentClarificationRow): string {
  const byId = new Map(row.answers.map((a) => [a.id, a.answer]));
  const lines: string[] = [
    "The person you asked has answered. Continue the task with this information.",
    "",
  ];

  for (const question of row.questions) {
    const answer = byId.get(question.id);
    if (!answer) continue;
    lines.push(`Q: ${question.question}`);
    lines.push(`A: ${answer}`);
    lines.push("");
  }

  lines.push("Use these answers and finish the task. Do not ask again for the same thing.");
  return lines.join("\n");
}

export async function cancelClarification(
  workspaceId: string,
  clarificationId: string,
): Promise<void> {
  await db
    .update(agentClarifications)
    .set({ status: "cancelled", answeredAt: new Date() })
    .where(
      and(
        eq(agentClarifications.workspaceId, workspaceId),
        eq(agentClarifications.id, clarificationId),
      ),
    );
}

/**
 * A blocked run is not a failed run.
 *
 * Used by the list view so "waiting on you" does not render in red beside a
 * genuine failure — the distinction is the whole point of the feature.
 */
export function isRunBlocked(status: string | null | undefined): boolean {
  return status === "waiting_input";
}

/** Exposed for the run loader; avoids a second query shape in every caller. */
export async function findRunForClarification(
  workspaceId: string,
  runId: string,
): Promise<{ id: string; agentId: string } | null> {
  const row = await db.query.agentRuns.findFirst({
    where: and(eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.id, runId)),
    columns: { id: true, agentId: true },
  });
  return row ?? null;
}

/**
 * Continue a blocked run once a human has answered.
 *
 * A new run rather than a reset of the old one. Two reasons:
 *
 *   1. The blocked run is a record worth keeping — "I asked, you answered" is
 *      the history of how this result came about, and resetting it in place
 *      erases exactly that.
 *   2. The conversation the agent was holding when it stopped lives in the old
 *      run's steps. Starting fresh means the continuation is driven by the
 *      answers plus the agent's standing brief, which is what a person would
 *      expect, instead of replaying a half-finished reasoning trace into a
 *      model that has no memory of it.
 *
 * The old run is moved to `succeeded` with a note pointing at the continuation.
 * It is no longer blocked, and leaving it in `waiting_input` would keep it
 * pinned in every "waiting on you" list forever with nothing to do about it.
 */
export async function resumeClarifiedRun(input: {
  workspaceId: string;
  userId: string;
  clarificationId: string;
  answers: Array<{ id: string; answer: string }>;
}): Promise<{ runId: string; agentId: string; previousRunId: string }> {
  const { row, contextBlock } = await answerClarification(input);

  const { queueAgentRun } = await import("./agents");

  const next = await queueAgentRun({
    workspaceId: input.workspaceId,
    userId: input.userId,
    agentId: row.agentId,
    content: [
      "Continue the task you paused on. The person has answered your questions.",
      "",
      contextBlock,
      "",
      "Original task:",
      `Run ${row.runId} stopped because it needed more information.`,
    ].join("\n"),
  });

  await db
    .update(agentRuns)
    .set({
      status: "succeeded",
      output: `Continued in run ${next.id} after your answers.`,
      completedAt: new Date(),
    })
    .where(eq(agentRuns.id, row.runId));

  return {
    runId: next.id,
    agentId: row.agentId,
    previousRunId: row.runId,
  };
}
