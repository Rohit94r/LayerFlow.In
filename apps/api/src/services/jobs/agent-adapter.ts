import { and, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { agents } from "../../db/schema/agents";
import { executeRun } from "../runs/execute";
import { executeTool, getToolSpecs, type ToolInput } from "../tools";
import { pickAgentModel, parseToolCallsFromOutput } from "../../jobs/processors/agent";
import { isServerAgentTool } from "../agents/spec";
import { authorizeToolCall, type RunContext, type RunOutcome, type Participant } from "./orchestrator";

/**
 * REAL AGENT ADAPTER for the orchestrator.
 *
 * Turns a graph participant into an actual model call with actual tools, and
 * enforces Rule 1 on every tool invocation.
 *
 * What makes this safe rather than merely functional:
 *
 *   - Tools are not handed to the model blindly. Each call goes through
 *     authorizeToolCall, which checks the participant's attenuated permission
 *     set AND the agent's own tool policy. A model that decides to call a tool
 *     it was never granted is refused, and the refusal is fed back so it can
 *     route around the block rather than retry it forever.
 *
 *   - The model does not get to declare its own role. The system prompt is
 *     built from the PARTICIPANT role, so a coder cannot convince itself it
 *     is the planner and inherit the planner's permissions.
 *
 *   - Cost flows through the job budget because executeRun is called with the
 *     job id — the same chokepoint every other surface pays through.
 */

const MAX_TOOL_ROUNDS = 6;
const MAX_OUTPUT_CHARS = 8_000;

/** Role → what this participant is expected to produce, and under what key. */
const ROLE_CONTRACT: Record<
  string,
  { writes: string; type: "plan" | "research" | "artifact" | "result" | "decision"; focus: string }
> = {
  planner: {
    writes: "plan.v1",
    type: "plan",
    focus: "Break the objective into ordered steps. Name constraints explicitly.",
  },
  researcher: {
    writes: "research.v1",
    type: "research",
    focus: "Answer the open questions in the plan with concrete findings and sources.",
  },
  coder: {
    writes: "result.code.v1",
    type: "artifact",
    focus: "Implement using the plan and research. Read files before editing them.",
  },
  tester: {
    writes: "result.tests.v1",
    type: "artifact",
    focus: "Verify the implementation. Report what fails, not what should have worked.",
  },
  reviewer: {
    writes: "result.review.v1",
    type: "decision",
    focus: "Judge the work against the original objective. Approve or reject with reasons.",
  },

  // ── business roles (Phase 5) ──
  //
  // The engineering roles above produce code that someone reviews in a pull
  // request. The roles below produce a deliverable a CUSTOMER sees, often on a
  // page that goes live under their own domain. Their contracts are therefore
  // stricter about evidence, because "it sounded right" is not acceptable in
  // a report someone pays for.
  seo_analyst: {
    writes: "seo.gaps.v1",
    type: "research",
    focus:
      "Report on-page gaps using ONLY the numbers returned by audit_page / compare_sites. " +
      "Never estimate traffic, rankings, search volume or backlinks — those need a data provider " +
      "and are listed under needsProviderData. If a number was not measured, say it was not measured.",
  },
  content_writer: {
    writes: "content.draft.v1",
    type: "artifact",
    focus:
      "Write a draft from the research on the board. Cover the subtopics competitors miss. " +
      "Mark every factual claim needing a citation with [CITATION]. Do not publish, and do not " +
      "claim anything you did not read a source for.",
  },
  approver: {
    writes: "decision.approval.v1",
    type: "decision",
    focus:
      "Decide whether the draft is fit to publish. Approve only if every citation resolves and " +
      "no claim exceeds its source. Reject with specific, fixable reasons.",
  },
};

function contractFor(role: string) {
  const key = role.toLowerCase();
  return (
    ROLE_CONTRACT[key] ?? {
      writes: `result.${key}.v1`,
      type: "result" as const,
      focus: "Complete your part of the job using the shared context.",
    }
  );
}

export interface AgentAdapterOptions {
  workspaceId: string;
  userId?: string;
  /** Working directory tools are confined to. */
  cwd?: string;
  /** Set false in tests to avoid real provider calls. */
  live?: boolean;
}

/**
 * Build the `run` callback the orchestrator expects, backed by real agents.
 */
export function agentRunner(opts: AgentAdapterOptions) {
  return async function run(
    participant: Participant,
    ctx: RunContext,
  ): Promise<RunOutcome> {
    // A participant with no agent attached is a placeholder for a human. It is
    // not a failure — the job continues with its context intact.
    if (!participant.agentId) {
      return { status: "skipped", reason: "no agent attached" };
    }

    const agent = await db.query.agents.findFirst({
      where: and(
        eq(agents.id, participant.agentId),
        eq(agents.workspaceId, opts.workspaceId),
      ),
    });
    if (!agent) return { status: "skipped", reason: "agent not found" };
    if (agent.status === "paused") {
      return { status: "blocked", reason: `agent "${agent.name}" is paused` };
    }

    const contract = contractFor(participant.role);
    const model = await pickAgentModel(opts.workspaceId, agent.modelId);

    if (!model) {
      return {
        status: "blocked",
        reason: "no model available — add a provider key first",
      };
    }

    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = buildMessages({ agent, participant, ctx, contract });

    if (opts.live === false) {
      return {
        status: "completed",
        summary: `stub:${participant.role}`,
        wrote: [{ key: contract.writes, type: contract.type, payload: { stub: true } }],
      };
    }

    let transcript = "";

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const { run: executed } = await executeRun({
        workspaceId: opts.workspaceId,
        userId: opts.userId ?? "orchestrator",
        model,
        source: "agent",
        messages,
        allowRouting: false,
        // A scheduled or repeated step must do the work again, not replay an
        // hour-old answer from the exact-match cache.
        skipCache: true,
        jobId: ctx.jobId,
        jobAgentId: participant.id,
      });

      // Thrown, not returned: the orchestrator records a thrown participant
      // as failed. RunOutcome has no "failed", so returning one used to fall
      // through to the success path and mark a dead model call completed.
      if (executed.status !== "succeeded") {
        throw new Error(executed.errorMessage ?? "model call failed");
      }

      transcript += executed.output ?? "";
      const calls = parseToolCallsFromOutput(executed.output ?? "");

      if (calls.length === 0 || round === MAX_TOOL_ROUNDS) break;

      // Rule 1 — enforced per call, at the moment of use, not only when
      // permissions were assigned.
      const observations = await gateToolCalls(calls, {
        participant,
        jobId: ctx.jobId,
        workspaceId: opts.workspaceId,
        agentId: agent.id,
        cwd: opts.cwd,
      });

      messages.push({ role: "assistant", content: executed.output ?? "" });
      messages.push({
        role: "user",
        content: `Tool results:\n\n${observations.join("\n\n")}\n\nContinue.`,
      });
    }

    const final = transcript.trim().slice(0, MAX_OUTPUT_CHARS);
    if (!final) {
      return { status: "skipped", reason: "participant produced no output" };
    }

    return {
      status: "completed",
      summary: final.slice(0, 240),
      wrote: [
        {
          key: contract.writes,
          type: contract.type,
          payload: { role: participant.role, agentId: agent.id, output: final },
        },
      ],
    };
  };
}

// ── prompt construction ────────────────────────────────────────────

function buildMessages({
  agent,
  participant,
  ctx,
  contract,
}: {
  agent: { systemPrompt: string; goal: string | null; name: string };
  participant: Participant;
  ctx: RunContext;
  contract: { writes: string; type: string; focus: string };
}): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  // The system prompt states the participant's ROLE and its permission set.
  // It never states what it might get away with — permissions are enforced in
  // the gateway, not by asking the model nicely.
  const system = [
    agent.systemPrompt,
    "",
    `You are the "${participant.role}" step in a multi-agent job.`,
    `Your focus: ${contract.focus}`,
    `Other steps have already written to the shared board. Read it before acting.`,
    participant.permissions.length > 0
      ? `Your permitted actions: ${participant.permissions.join(", ")}. Anything else will be refused.`
      : "You hold no tool restrictions for this step.",
    `Write your output under the key "${contract.writes}".`,
  ]
    .filter(Boolean)
    .join("\n");

  const shared = Object.entries(ctx.context)
    .map(([k, v]) => `### ${k}\n${JSON.stringify(v, null, 2).slice(0, 4_000)}`)
    .join("\n\n");

  const budget =
    ctx.budgetRemainingMicro === null
      ? ""
      : `\n\nShared budget remaining: $${(ctx.budgetRemainingMicro / 1_000_000).toFixed(4)}.`;

  const user = [
    shared ? `## What previous steps established\n\n${shared}` : "## No prior context yet — you are first.",
    `\n\n## Your task (role: ${participant.role})\n\n${ctx.jobObjective ?? "Continue the job."}${budget}`,
  ].join("");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

// ── tool gating ───────────────────────────────────────────────────

/**
 * Run each requested tool behind Rule 1.
 *
 * Every call is authorised at the moment of use. A refusal is reported back to
 * the model WITH its reason, so the agent routes around the block instead of
 * retrying the same denied call until the budget is gone.
 */
async function gateToolCalls(
  calls: ToolInput[],
  args: {
    participant: Participant;
    jobId: string;
    workspaceId: string;
    agentId: string;
    cwd?: string;
  },
): Promise<string[]> {
  const observations: string[] = [];

  for (const call of calls) {
    // D1: cloud agents never get shell, file writes or server filesystem
    // reads, whatever the participant's permission set says.
    if (!isServerAgentTool(call.name)) {
      observations.push(
        `${call.name}: REFUSED (not available to cloud agents). Do not retry it. Take a different approach, or finish without it.`,
      );
      continue;
    }

    const verdict = await authorizeToolCall({
      workspaceId: args.workspaceId,
      jobId: args.jobId,
      participantId: args.participant.id,
      permission: permissionFor(call.name),
      toolName: call.name,
      agentId: args.agentId,
    });

    if (!verdict.allowed) {
      observations.push(
        `${call.name}: REFUSED (${verdict.reason}). Do not retry it. Take a different approach, or finish without it.`,
      );
      continue;
    }

    // Tools are only offered when at least one is permitted — handing a model
    // a menu of tools it will always be refused is how a loop starts.
    const result = await executeTool(
      {
        workspaceId: args.workspaceId,
        agentId: args.agentId,
        // No agentRunId: orchestrator participants are not standalone runs,
        // and tool handlers that log steps should not create orphan rows.
        agentRunId: `orchestrator:${args.jobId}:${args.participant.id}`,
        ...(args.cwd ? { cwd: args.cwd } : {}),
      },
      { name: call.name, args: call.args ?? {} },
    );

    observations.push(
      result.ok
        ? `${call.name}: ${result.output.slice(0, 4_000)}`
        : `${call.name}: FAILED — ${result.error ?? "unknown error"}`,
    );
  }

  return observations;
}

/**
 * Tool name → the permission it needs: `execute:<tool>`. Only server agent
 * tools reach this (the D1 check above), so file and shell scopes never apply,
 * and a new tool is DENIED by default until someone grants it.
 */
function permissionFor(toolName: string): string {
  return `execute:${toolName}`;
}

/** Names of every registered tool — used to warn when a participant holds
 *  permissions that no registered tool can exercise. */
export function knownToolNames(): string[] {
  return getToolSpecs().map((t) => t.name);
}
