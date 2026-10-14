/**
 * Blueprints — named pipelines, applied in one call.
 *
 * A blueprint is a dependency graph plus the permission ceiling it runs under.
 * It exists so the standard commercial pipeline is one request rather than
 * four, and so the permissions are defined once in reviewable code instead of
 * typed by hand into a compose screen each time.
 *
 * ── WHY THE ROOT HOLDS EXPLICIT PERMISSIONS ──
 *
 * This is the part that is easy to get catastrophically wrong.
 *
 * `effectivePermissions` treats an EMPTY permission set on any node in the
 * parent chain as "unrestricted root, allow everything". That is correct for
 * interactive composition, where an empty set means "I did not think about
 * this".
 *
 * In a blueprint it is the opposite. If the root step were left empty, every
 * child — including the content writer — would inherit "unrestricted", and
 * the approval gate below would be decorative. So every participant here,
 * ROOT INCLUDED, is given an explicit set.
 *
 * The root is the job's ceiling. Children may only narrow it (Rule 1).
 */

import { addDependency } from "../jobs/blackboard";
import { addJobAgent } from "../jobs/jobs";

export interface BlueprintStep {
  role: string;
  /** Narrowing of the root's permissions. MUST be non-empty. */
  permissions: string[];
  /**
   * Whether a human must act before the next step runs.
   *
   * Enforced by the permission ceiling, not by a prompt: the writer simply
   * has no permission that could publish, so there is nothing for it to
   * escalate into.
   */
  requiresHumanApproval?: boolean;
}

export interface Blueprint {
  id: string;
  name: string;
  description: string;
  /** What a buyer is paying for, in their words. Shown in the UI. */
  valueLine: string;
  steps: BlueprintStep[];
}

/**
 * The permission ceiling for the pipeline.
 *
 * No `write:*`, no `execute:shell`, no `admin:*`. Anything that could change
 * something a customer would see is absent by design, and a step cannot add
 * it back without tripping Rule 1.
 */
const READ_ONLY_CEILING = [
  "execute:audit_page",
  "execute:compare_sites",
  "execute:fetch_url",
  "read:files",
];

export const BLUEPRINTS: Blueprint[] = [
  {
    id: "competitor-audit",
    name: "Competitor audit → findings brief",
    description:
      "Measures your site against named competitors, researches where they beat you, drafts the findings brief, and stops for a human to approve it.",
    valueLine:
      "The competitive gap report a founder or agency would otherwise spend a week producing, plus a brief that ranks what to fix first.",
    steps: [
      {
        role: "analyst",
        // Full ceiling. The only step allowed to spend network calls.
        permissions: READ_ONLY_CEILING,
      },
      {
        role: "researcher",
        // Narrows: no measurement tools needed, only fetching what the
        // analyst found.
        permissions: ["execute:fetch_url"],
      },
      {
        role: "content_writer",
        // Reads sources and our own files. Deliberately NO write:files —
        // this is the approval gate. The writer cannot publish because no
        // permission in this set could let it, regardless of what it is told.
        permissions: ["execute:fetch_url", "read:files"],
        requiresHumanApproval: true,
      },
      {
        role: "approver",
        // Needs no tools. It judges the board and records a decision.
        permissions: [],
      },
    ],
  },
  {
    id: "single-site-audit",
    name: "Single-site measurement pass",
    description:
      "Measures one site end to end and returns a prioritised findings list. Nothing is written and nobody is contacted.",
    valueLine:
      "A full measurement pass over any site, with every number traceable to the page it came from.",
    steps: [
      {
        role: "analyst",
        permissions: READ_ONLY_CEILING,
      },
    ],
  },
];

export function findBlueprint(id: string): Blueprint | undefined {
  return BLUEPRINTS.find((b) => b.id === id);
}

/**
 * Materialise a blueprint onto a job as a dependency chain.
 *
 * Uses `chain()` so the blueprint inherits exactly the composition path that a
 * hand-built graph uses. A blueprint that took a different route would be a
 * second, less-tested way to build the same thing.
 */
export async function applyBlueprint(
  workspaceId: string,
  jobId: string,
  blueprint: Blueprint,
): Promise<{ participantIds: string[] }> {
  assertBlueprintIsAttenuated(blueprint);

  // Compose step by step rather than through `chain()`, because the approval
  // flag has to be persisted per participant. Reading it back off the
  // blueprint at run time would stop working the moment the job outlived its
  // definition — and a job that silently loses its approval gate is worse
  // than one that never had it.
  const created: string[] = [];
  for (const step of blueprint.steps) {
    const participant = await addJobAgent(workspaceId, jobId, {
      role: step.role,
      // `null`, not undefined: `chain` defaults a missing value to [], and an
      // empty root silently unlocks every child. Explicit null means "no agent
      // attached yet", which the adapter reports as a skipped step rather
      // than a permission escalation.
      agentId: null,
      // EVERY step hangs off the root, including the first — where this
      // resolves to null. The parent edge is not decoration: it is what makes
      // an empty permission set on a LATER step mean "this step may do
      // nothing" rather than "this step is an unrestricted root". Dropping it
      // silently turned the tool-less approver back into a full-access agent.
      parentAgentId: created[0] ?? null,
      permissions: step.permissions,
      requiresApproval: step.requiresHumanApproval ?? false,
    });
    if (created.length > 0) {
      await addDependency(workspaceId, jobId, participant.id, created[created.length - 1]);
    }
    created.push(participant.id);
  }

  const { db } = await import("../../db/client");
  const { eq, asc } = await import("drizzle-orm");
  const { jobAgents } = await import("../../db/schema/jobs");

  const rows = await db
    .select({ id: jobAgents.id })
    .from(jobAgents)
    .where(eq(jobAgents.jobId, jobId))
    .orderBy(asc(jobAgents.position));

  return { participantIds: rows.map((r) => r.id) };
}

/**
 * Refuse to apply a blueprint whose steps are not a valid narrowing.
 *
 * Caught at definition time rather than at run time. The alternative is a
 * blueprint that composes cleanly and then silently unlocks every tool for
 * every agent — the failure mode that would be discovered by a customer, in
 * production, on their own site.
 */
export function assertBlueprintIsAttenuated(bp: Blueprint): void {
  if (bp.steps.length === 0) {
    throw new Error(`Blueprint "${bp.id}" has no steps.`);
  }

  const [root, ...rest] = bp.steps;

  if (root.permissions.length === 0) {
    throw new Error(
      `Blueprint "${bp.id}" has an unrestricted root step ("${root.role}"). ` +
        `An empty permission set on the root means UNRESTRICTED, so every ` +
        `child would inherit full access. Give the root an explicit ceiling.`,
    );
  }

  const ceiling = new Set(root.permissions);
  for (const step of rest) {
    // An empty child set is legitimate — it means "this step runs no tools",
    // and because it is a child it narrows to nothing rather than widening.
    const extra = step.permissions.filter((p) => !ceiling.has(p));
    if (extra.length > 0) {
      throw new Error(
        `Blueprint "${bp.id}" step "${step.role}" requires permissions the root ` +
          `does not hold: ${extra.join(", ")}. A child may only narrow.`,
      );
    }
  }
}