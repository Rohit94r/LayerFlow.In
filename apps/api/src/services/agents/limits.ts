import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { PLAN_IDS, PLAN_LABELS, scheduledAgentLimit, type PlanId } from "@layerflow/contracts";
import type { db as Db } from "../../db/client";
import { agents } from "../../db/schema/agents";
import { AppError } from "../../middleware/app-error";
import { effectivePlan } from "../platform/access";

/**
 * Scheduled cloud agents per plan (PRODUCT-V1 §5.5). The number comes from
 * the plans contract, the same one the pricing page renders; an unknown plan
 * gets the Free limit.
 */
export function scheduledAgentLimitFor(plan: string): number {
  return (PLAN_IDS as readonly string[]).includes(plan) ? scheduledAgentLimit(plan as PlanId) : scheduledAgentLimit("free");
}

/** The plan the limit is read from: the workspace's effective plan, as managed access reads it. */
export function schedulingPlan(workspaceId: string): Promise<string> {
  return effectivePlan(workspaceId);
}

export const SCHEDULED_AGENT_LIMIT_CODE = "scheduled_agent_limit";

type Tx = Parameters<Parameters<typeof Db.transaction>[0]>[0];

/** Would this row run on a schedule? Same rule as the scheduler (active, enabled, cron). */
export function countsAsScheduled(row: { schedulingEnabled?: boolean | null; status?: string | null; scheduleCron?: string | null }): boolean {
  return Boolean(row.schedulingEnabled) && (row.status ?? "active") === "active" && Boolean(row.scheduleCron);
}

/**
 * Refuse to make one more agent scheduled when the workspace is at its plan's
 * limit. Call inside the transaction that writes the agent: the advisory lock
 * serialises concurrent enables in one workspace so two requests cannot both
 * take the last slot. `plan` is read before the transaction (schedulingPlan)
 * so the check never waits on a second pool connection while holding one.
 */
export async function assertScheduledAgentSlot(
  tx: Tx,
  workspaceId: string,
  plan: string,
  exceptAgentId?: string,
): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agent-schedule-limit:${workspaceId}`}))`);
  const [{ n }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(agents)
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        eq(agents.schedulingEnabled, true),
        eq(agents.status, "active"),
        isNotNull(agents.scheduleCron),
        exceptAgentId ? ne(agents.id, exceptAgentId) : undefined,
      ),
    );
  const limit = scheduledAgentLimitFor(plan);
  if (n >= limit) {
    const label = PLAN_LABELS[plan as PlanId] ?? plan.charAt(0).toUpperCase() + plan.slice(1);
    throw new AppError(
      403,
      SCHEDULED_AGENT_LIMIT_CODE,
      `Your ${label} plan allows ${limit} scheduled agent${limit === 1 ? "" : "s"}. Turn off another agent's schedule, or upgrade, to schedule this one.`,
    );
  }
}
