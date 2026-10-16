import { z } from "zod";
import { registerTool, type ToolContext, type ToolResult } from "./tools";
import { openClarification } from "./clarification";

/**
 * `request_clarification` — the tool an agent uses to ask.
 *
 * Without it, an agent that is missing information has exactly one move
 * available: write a paragraph about what it is missing and return it as its
 * output. That is what happened — a freelance agent with no skills, rates or
 * location in its brief produced three plausible roles, wrote "insufficient
 * information about the freelancer's skills, experience, and target
 * locations" into its output, and the run was recorded as `succeeded`. The
 * operator got an email saying "Completed".
 *
 * Nothing was technically broken. That is what made it worth fixing: the
 * failure mode is a confident result plus a caveat buried in prose, which is
 * exactly what an operator has no reason to distrust.
 *
 * Calling this tool stops the run. The processor breaks its tool loop, the run
 * moves to `waiting_input`, and it resumes when a human answers.
 */

const REQUEST_SCHEMA = z.object({
  reason: z
    .string()
    .min(8)
    .max(2000)
    .describe(
      "What you were trying to do, and what is stopping you. Shown to the person answering, so write it for them.",
    ),
  questions: z
    .array(
      z.union([
        z.string().min(4).max(400),
        z.object({
          question: z.string().min(4).max(400),
          hint: z.string().max(200).optional(),
          example: z.string().max(200).optional(),
        }),
      ]),
    )
    .min(1)
    .max(8)
    .describe(
      "The specific things you need. Be concrete: 'your hourly rate' beats 'more details about you'.",
    ),
});

registerTool(
  "request_clarification",
  "Ask the person for information you cannot proceed without, and wait for their answer. Use this the moment you realise you are missing something needed for a good result — do not guess, and do not produce a weak result with a caveat attached. The run pauses until they reply.",
  async (ctx: ToolContext, rawArgs: Record<string, unknown>): Promise<ToolResult> => {
    const parsed = REQUEST_SCHEMA.safeParse(rawArgs);
    if (!parsed.success) {
      return {
        ok: false,
        output: "",
        error: `invalid_arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`,
      };
    }

    // Clarification composes inside a run. A tool call with no run cannot
    // block anything, so there is nowhere for the answer to go.
    if (!ctx.agentRunId) {
      return {
        ok: false,
        output: "",
        error:
          "no_run: clarification needs an active run to pause. Start the agent from the Agents section so it has one.",
      };
    }

    const { reason, questions } = parsed.data;

    const row = await openClarification({
      workspaceId: ctx.workspaceId,
      agentId: ctx.agentId,
      runId: ctx.agentRunId,
      reason,
      questions,
    });

    if (!row) {
      return {
        ok: false,
        output: "",
        error:
          "already_asked: this run is already waiting on an answer. Do not ask again.",
      };
    }

    return {
      ok: true,
      // Tells the processor to stop the loop and park the run.
      output: JSON.stringify({
        clarification_id: row.id,
        status: "waiting_for_user",
        questions: row.questions.map((q) => q.question),
      }),
    };
  },
  "read",
);
