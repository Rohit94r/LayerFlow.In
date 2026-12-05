import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { agentRuns, agents } from "../../db/schema/agents";
import { requireAuth } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rate-limit";
import { AppError } from "../../middleware/app-error";
import {
  cancelClarification,
  getClarificationByRun,
  listPendingClarifications,
  resumeClarifiedRun,
} from "../../services/agents/clarification";
import { renderResultPdf, renderResultText } from "../../services/agents/render";
import type { AppEnv } from "../../types";

/**
 * Results, exports, and the question an agent is waiting on.
 *
 * The run's actual work product lived in `run.output`, visible only inside a
 * collapsed <details> on the agent page, and the email carried a summary of it
 * rather than the thing itself. These routes make the result a first-class
 * object: fetchable, exportable, and sendable.
 */

export const agentResultsRouter = new Hono<AppEnv>();

agentResultsRouter.use(requireAuth);

/**
 * PDF and text are CPU-bound (a chromium launch), so they get their own
 * ceiling rather than sharing the default.
 */
agentResultsRouter.use(
  "/runs/:runId/export.*",
  rateLimit({ requestsPerMinute: 10, scope: "agent-export", keyFn: (c) => String(c.get("userId")) }),
);

const answerSchema = z
  .object({
    answers: z
      .array(z.object({ id: z.string().min(1), answer: z.string().max(4000) }))
      .min(1)
      .max(20),
  })
  .strict();

/** GET /api/agents/clarifications/pending — what is blocked, workspace-wide. */
agentResultsRouter.get("/clarifications/pending", async (c) => {
  const rows = await listPendingClarifications(c.get("workspaceId"));
  return c.json({
    clarifications: rows.map((row) => ({
      id: row.id,
      agentId: row.agentId,
      agentName: row.agentName,
      runId: row.runId,
      reason: row.reason,
      questions: row.questions,
      createdAt: row.createdAt.toISOString(),
    })),
  });
});

/** POST /api/agents/runs/:runId/clarifications/:id/answer — unblock and continue. */
agentResultsRouter.post(
  "/runs/:runId/clarifications/:id/answer",
  async (c) => {
    const workspaceId = c.get("workspaceId");
    const body = answerSchema.parse(await c.req.json());

    const clarification = await getClarificationByRun(workspaceId, c.req.param("runId"));
    if (!clarification || clarification.id !== c.req.param("id")) {
      throw new AppError(404, "not_found", "Question not found");
    }

    const resumed = await resumeClarifiedRun({
      workspaceId,
      userId: c.get("userId"),
      clarificationId: clarification.id,
      answers: body.answers,
    });

    return c.json({ resumed, status: "answered" });
  },
);

/** DELETE /api/agents/runs/:runId/clarifications/:id — dismiss without answering. */
agentResultsRouter.delete("/runs/:runId/clarifications/:id", async (c) => {
  const workspaceId = c.get("workspaceId");
  const clarification = await getClarificationByRun(workspaceId, c.req.param("runId"));
  if (!clarification || clarification.id !== c.req.param("id")) {
    throw new AppError(404, "not_found", "Question not found");
  }
  await cancelClarification(workspaceId, clarification.id);

  // Dismissed is not left hanging: the run is finished, one way or another.
  await db
    .update(agentRuns)
    .set({
      status: "failed",
      output: "Cancelled — the agent's questions were dismissed.",
      errorMessage: "Clarification dismissed",
      completedAt: new Date(),
    })
    .where(eq(agentRuns.id, clarification.runId));

  return c.json({ ok: true });
});

/** Load a run plus its agent name, for the export routes. */
async function loadRunForExport(workspaceId: string, runId: string) {
  const row = await db
    .select({
      run: agentRuns,
      agentName: agents.name,
    })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(eq(agentRuns.id, runId))
    .limit(1);

  const found = row[0];
  if (!found || found.run.workspaceId !== workspaceId) {
    throw new AppError(404, "not_found", "Run not found");
  }
  if (!found.run.output?.trim()) {
    throw new AppError(
      422,
      "no_result",
      "This run has no output to export.",
    );
  }
  return found;
}

function exportTitle(agentName: string, createdAt: Date): string {
  return `${agentName} — ${createdAt.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  })}`;
}

/** Filesystem-safe slug for a download filename. */
function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "agent-result"
  );
}

/** GET /api/agents/runs/:runId/export.pdf */
agentResultsRouter.get("/runs/:runId/export.pdf", async (c) => {
  const workspaceId = c.get("workspaceId");
  const { run, agentName } = await loadRunForExport(workspaceId, c.req.param("runId"));

  const pdf = await renderResultPdf({
    agentName,
    title: exportTitle(agentName, run.createdAt),
    body: run.output ?? "",
    model: run.model,
    costUsd: (run.costMicro ?? 0) / 1_000_000,
    generatedAt: run.completedAt ?? run.createdAt,
  });

  const filename = `${slugify(agentName)}-${slugify(exportTitle(agentName, run.createdAt))}.pdf`;
  return c.body(new Uint8Array(pdf), 200, {
    "content-type": "application/pdf",
    "content-disposition": `attachment; filename="${filename}"`,
    "content-length": String(pdf.length),
  });
});

/** GET /api/agents/runs/:runId/export.txt */
agentResultsRouter.get("/runs/:runId/export.txt", async (c) => {
  const workspaceId = c.get("workspaceId");
  const { run, agentName } = await loadRunForExport(workspaceId, c.req.param("runId"));

  const text = renderResultText({
    agentName,
    title: exportTitle(agentName, run.createdAt),
    body: run.output ?? "",
    model: run.model,
    costUsd: (run.costMicro ?? 0) / 1_000_000,
    generatedAt: run.completedAt ?? run.createdAt,
  });

  const filename = `${slugify(agentName)}-${slugify(exportTitle(agentName, run.createdAt))}.txt`;
  return c.body(text, 200, {
    "content-type": "text/plain; charset=utf-8",
    "content-disposition": `attachment; filename="${filename}"`,
  });
});
