import { defaultRepeatStrategy } from "bullmq";
import { and, eq, isNotNull } from "drizzle-orm";
import { logger } from "../config/logger";
import { db } from "../db/client";
import { agents, type AgentRow } from "../db/schema/agents";
import { getQueue, JOB_RETENTION } from "./queues";

/**
 * Per-agent repeatable schedules (D8).
 *
 * Postgres is the source of truth: `schedule_cron`, `schedule_tz`,
 * `scheduling_enabled` and `status` on the agent row. The BullMQ scheduler
 * `agent:<id>` is a projection of that row, kept in sync on every write and
 * rebuilt from Postgres when the worker starts, so losing Redis loses no
 * schedule and a deleted agent never keeps firing.
 */

/** A scheduled agent fires at most once every 15 minutes. */
export const MIN_SCHEDULE_INTERVAL_MS = 15 * 60_000;

const SCHEDULER_PREFIX = "agent:";

export function agentSchedulerId(agentId: string): string {
  return `${SCHEDULER_PREFIX}${agentId}`;
}

export interface ScheduleProblem {
  code: "invalid_cron" | "cron_too_frequent" | "invalid_timezone";
  message: string;
}

/** IANA zone names only ("UTC", "Europe/Berlin"), not offsets like "+05:30". */
function isIanaTimeZone(tz: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a cron + timezone the way the scheduler will run it: parsed by the
 * same cron parser BullMQ uses, then walked forward to check that no two
 * consecutive fire times are closer than 15 minutes. Returns null when valid.
 */
export function checkAgentSchedule(cron: string, tz?: string | null): ScheduleProblem | null {
  const zone = tz || "UTC";
  if (!isIanaTimeZone(zone)) {
    return {
      code: "invalid_timezone",
      message: `"${zone}" is not an IANA time zone (for example "UTC" or "Europe/Berlin").`,
    };
  }
  const invalid: ScheduleProblem = {
    code: "invalid_cron",
    message: "schedule cron must be a valid 5- or 6-field cron expression.",
  };
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return invalid;

  try {
    const opts = { pattern: cron.trim(), tz: zone };
    let previous = defaultRepeatStrategy(Date.now(), opts);
    if (previous === undefined) return invalid;
    for (let i = 0; i < 100; i++) {
      const next = defaultRepeatStrategy(previous, opts);
      if (next === undefined) break;
      if (next - previous < MIN_SCHEDULE_INTERVAL_MS) {
        return {
          code: "cron_too_frequent",
          message: "Agent schedules must be at least 15 minutes apart.",
        };
      }
      previous = next;
    }
  } catch {
    return invalid;
  }
  return null;
}

type ScheduleFields = Pick<
  AgentRow,
  "id" | "workspaceId" | "scheduleCron" | "scheduleTz" | "schedulingEnabled" | "status"
>;

function wantsSchedule(agent: ScheduleFields): agent is ScheduleFields & { scheduleCron: string } {
  return (
    agent.schedulingEnabled &&
    agent.status === "active" &&
    !!agent.scheduleCron &&
    checkAgentSchedule(agent.scheduleCron, agent.scheduleTz) === null
  );
}

/**
 * Make the BullMQ scheduler match the agent row: upsert it when the agent is
 * active, enabled and has a valid cron; remove it otherwise (paused, disabled,
 * unscheduled).
 */
export async function syncAgentSchedule(agent: ScheduleFields): Promise<void> {
  const q = getQueue();
  if (wantsSchedule(agent)) {
    await q.upsertJobScheduler(
      agentSchedulerId(agent.id),
      { pattern: agent.scheduleCron, tz: agent.scheduleTz || "UTC" },
      {
        name: "agent-scheduled",
        data: { agentId: agent.id, workspaceId: agent.workspaceId },
        opts: JOB_RETENTION,
      },
    );
  } else {
    await q.removeJobScheduler(agentSchedulerId(agent.id));
  }
}

/**
 * Remove everything Redis still holds for a deleted agent: its scheduler and
 * any agent / agent-scheduled job still waiting to run.
 */
export async function removeAgentFromQueue(agentId: string): Promise<void> {
  const q = getQueue();
  await q.removeJobScheduler(agentSchedulerId(agentId));
  const pending = await q.getJobs(["waiting", "delayed", "prioritized", "paused"]);
  for (const job of pending) {
    const data = job.data as { agentId?: unknown } | undefined;
    if ((job.name === "agent" || job.name === "agent-scheduled") && data?.agentId === agentId) {
      await job.remove().catch(() => undefined);
    }
  }
}

/**
 * Rebuild every agent scheduler from Postgres (worker start): upsert one per
 * active, enabled, valid agent and remove any `agent:*` scheduler that no
 * longer matches one. A stored schedule this release refuses (faster than
 * every 15 minutes, or a bad zone) is switched off on the row, so the agent
 * does not claim a schedule it will never run.
 */
export async function rebuildAgentSchedules(): Promise<{ upserted: number; removed: number; disabled: number }> {
  const rows = await db
    .select()
    .from(agents)
    .where(and(eq(agents.schedulingEnabled, true), isNotNull(agents.scheduleCron)));

  const keep = new Set<string>();
  let disabled = 0;
  for (const agent of rows) {
    if (agent.status !== "active" || !agent.scheduleCron) continue;
    const problem = checkAgentSchedule(agent.scheduleCron, agent.scheduleTz);
    if (problem) {
      await db.update(agents).set({ schedulingEnabled: false }).where(eq(agents.id, agent.id));
      logger.warn(
        { agentId: agent.id, cron: agent.scheduleCron, tz: agent.scheduleTz, problem: problem.code },
        "agent schedule refused on rebuild; scheduling disabled",
      );
      disabled++;
      continue;
    }
    await syncAgentSchedule(agent);
    keep.add(agentSchedulerId(agent.id));
  }

  const q = getQueue();
  let removed = 0;
  for (const scheduler of await q.getJobSchedulers(0, -1)) {
    if (scheduler.key.startsWith(SCHEDULER_PREFIX) && !keep.has(scheduler.key)) {
      await q.removeJobScheduler(scheduler.key);
      removed++;
    }
  }
  return { upserted: keep.size, removed, disabled };
}
