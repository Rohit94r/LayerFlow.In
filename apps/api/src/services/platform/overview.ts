import type { AdminOverviewResponse } from "@layerflow/contracts";
import { and, count, eq, gte, isNotNull, sql } from "drizzle-orm";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { agentRuns, agents } from "../../db/schema/agents";
import { users } from "../../db/schema/auth";
import { usageLedger } from "../../db/schema/cost";
import { subscriptions } from "../../db/schema/tenancy";
import { getQueue } from "../../jobs/queues";
import { isPayingSubscription } from "../billing/dodo";
import { getLiveGlobalManagedSpent } from "../budgets/enforce";
import { listPlatformProviders } from "./providers";
import { getPlatformSettings } from "./settings";

const QUEUE_TIMEOUT_MS = 2_000;

/** Settled platform-key spend since `from`, from the ledger. */
async function ledgerManagedSpend(from: Date): Promise<number> {
  const [row] = await db
    .select({ spent: sql<string>`coalesce(sum(${usageLedger.costMicro}), 0)` })
    .from(usageLedger)
    .where(and(eq(usageLedger.keySource, "platform"), gte(usageLedger.createdAt, from)));
  return Number(row?.spent ?? 0);
}

/** BullMQ job counts; zeros when Redis does not answer in time. */
async function queueCounts(): Promise<AdminOverviewResponse["queue"]> {
  try {
    const counts = await Promise.race([
      getQueue().getJobCounts("waiting", "active", "failed", "delayed"),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("queue counts timed out")), QUEUE_TIMEOUT_MS).unref(),
      ),
    ]);
    return {
      waiting: counts.waiting ?? 0,
      active: counts.active ?? 0,
      failed: counts.failed ?? 0,
      delayed: counts.delayed ?? 0,
    };
  } catch (err) {
    logger.warn({ err }, "admin overview: queue counts unavailable");
    return { waiting: 0, active: 0, failed: 0, delayed: 0 };
  }
}

/** GET /api/admin/overview */
export async function getAdminOverview(): Promise<AdminOverviewResponse> {
  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  const [
    settings,
    [userCounts],
    paidRows,
    live,
    ledgerToday,
    ledgerMonth,
    queue,
    [agentCounts],
    [running],
    providers,
  ] = await Promise.all([
    getPlatformSettings(),
    db
      .select({
        total: count(),
        verified: sql<number>`count(*) filter (where ${users.emailVerified})`,
        suspended: sql<number>`count(*) filter (where ${users.suspendedAt} is not null)`,
      })
      .from(users),
    db.select().from(subscriptions).where(isNotNull(subscriptions.dodoSubscriptionId)),
    getLiveGlobalManagedSpent(),
    ledgerManagedSpend(dayStart),
    ledgerManagedSpend(monthStart),
    queueCounts(),
    db
      .select({
        total: count(),
        scheduled: sql<number>`count(*) filter (where ${agents.schedulingEnabled})`,
      })
      .from(agents),
    db.select({ n: count() }).from(agentRuns).where(eq(agentRuns.status, "running")),
    listPlatformProviders(),
  ]);

  return {
    users: {
      total: Number(userCounts?.total ?? 0),
      verified: Number(userCounts?.verified ?? 0),
      suspended: Number(userCounts?.suspended ?? 0),
    },
    paying: paidRows.filter((s) => isPayingSubscription(s, now.getTime())).length,
    spend: {
      // Live counters include in-flight reservations; the ledger survives a
      // Redis flush. Show whichever is higher.
      todayMicro: Math.max(live?.todayMicro ?? 0, ledgerToday),
      monthMicro: Math.max(live?.monthMicro ?? 0, ledgerMonth),
      globalDailyCapMicro: settings.globalDailyCapMicro,
      globalMonthlyCapMicro: settings.globalMonthlyCapMicro,
    },
    queue,
    agents: {
      total: Number(agentCounts?.total ?? 0),
      scheduled: Number(agentCounts?.scheduled ?? 0),
      runningNow: Number(running?.n ?? 0),
    },
    providers: providers.map((p) => ({
      provider: p.provider,
      configured: p.source !== "none",
      enabled: p.enabled,
    })),
    aiPaused: settings.aiPaused,
    agentsPaused: settings.agentsPaused,
  };
}
