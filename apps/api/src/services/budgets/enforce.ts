import { and, eq, gte, sql } from "drizzle-orm";
import type Redis from "ioredis";
import { db } from "../../db/client";
import { createId } from "../../db/schema/_helpers";
import { budgets, usageLedger } from "../../db/schema/cost";
import { AppError } from "../../middleware/app-error";
import { redis as defaultRedis } from "../../redis/client";
import { aiPausedError, getManagedAllowance } from "../platform/access";
import { getPlatformSettings } from "../platform/settings";
import { ADJUST_LUA, RESERVE_LUA } from "./lua";
import {
  apiKeyMonthlyKey,
  currentDay,
  currentPeriod,
  dailyKey,
  globalManagedDailyKey,
  globalManagedMonthlyKey,
  managedMonthlyKey,
  monthlyKey,
  projectMonthlyKey,
  reservationKey,
} from "./redis-keys";

/** Which key pays for a call. Platform calls are capped per plan and globally. */
/** "free" = a free hosted model: never charged, counted in free tokens. */
export type BudgetKeySource = "platform" | "byok" | "direct" | "free";

export interface ReserveBudgetInput {
  workspaceId: string;
  projectId?: string | null;
  apiKeyId?: string | null;
  /** Estimated maximum cost in micro-dollars. */
  estimateMicro: number;
  /**
   * Unified job to also charge against (Phase 2). When set, the same estimate
   * is claimed from the job's shared pool and the reservation carries the
   * amount so a failed call can give it back.
   */
  jobId?: string | null;
  /**
   * Who pays. "platform" (LayerFlow's managed keys) adds the per-workspace
   * plan cap and the global daily/monthly caps to the same atomic reserve,
   * forces hard blocking, and fails closed when Redis is down.
   */
  keySource?: BudgetKeySource;
  /** Override Redis client (tests). */
  redis?: Redis;
}

export interface BudgetReservation {
  reservationId: string;
  workspaceId: string;
  projectId: string | null;
  apiKeyId: string | null;
  estimateMicro: number;
  period: string;
  day: string;
  keys: string[];
  /**
   * Micro-dollars additionally claimed from a job's shared pool (Phase 2).
   * Set by callers that also reserve against a job; returned on release so a
   * failed attempt does not permanently shrink the job's budget.
   */
  jobReservedMicro?: number;
  /** Job that claim belongs to. */
  jobId?: string | null;
  /** Who pays; recorded on the ledger row at settle. */
  keySource?: BudgetKeySource | null;
}

/** Fallback when Redis is down and hardBlock=false (soft budgets). */
const softReservations = new Map<string, BudgetReservation>();

export interface SettleBudgetInput {
  reservationId: string;
  actualMicro: number;
  /** Ledger attribution. */
  provider: string;
  model: string;
  source: string;
  inputTokens?: number;
  outputTokens?: number;
  runId?: string | null;
  /**
   * Unified job this cost belongs to (Phase 2). Null for a bare gateway call
   * made outside any job. Set by the caller that knows which job it is
   * serving — chat, terminal or an agent run.
   */
  jobId?: string | null;
  /** Job participant to charge, when one. Answers "which agent is expensive?". */
  jobAgentId?: string | null;
  /**
   * Release this reservation back to the job pool instead of settling it.
   *
   * The job-level reservation is claimed before work starts and released if
   * the work never spends. Leaving it claimed would starve the rest of the
   * job through no fault of its own.
   */
  releaseJobReservation?: boolean;
  redis?: Redis;
}

export interface ReleaseBudgetInput {
  reservationId: string;
  /** Job whose shared pool should get its claim back. */
  jobId?: string | null;
  /** The amount claimed from that pool, to return. */
  jobReservedMicro?: number;
  redis?: Redis;
}

interface LimitSpec {
  key: string;
  limitMicro: number; // -1 = unlimited
  /** Error raised when this limit refuses a reservation. */
  error?: { status: 402 | 503; code: string; message: string };
}

const WORKSPACE_LIMIT_ERROR = {
  status: 402 as const,
  code: "budget_exceeded",
  message: "Hard budget exceeded — this call would push spend past the configured limit",
};

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

async function ensureRedis(client: Redis): Promise<void> {
  try {
    if (client.status !== "ready") {
      await withTimeout(client.connect().catch(() => undefined), 800, "redis connect");
    }
    const pong = await withTimeout(client.ping(), 800, "redis ping");
    if (pong !== "PONG") throw new Error("redis ping failed");
  } catch (err) {
    throw new AppError(
      503,
      "budget_unavailable",
      `Budget enforcement unavailable (Redis down): ${err instanceof Error ? err.message : "unknown"}`,
    );
  }
}

async function loadBudgetRow(workspaceId: string, period: string) {
  let row = await db.query.budgets.findFirst({
    where: (b, { and, eq }) => and(eq(b.workspaceId, workspaceId), eq(b.period, period)),
  });
  if (!row) {
    // Carry forward limits from the most recent prior period when possible.
    const prior = await db.query.budgets.findFirst({
      where: (b, { eq }) => eq(b.workspaceId, workspaceId),
      orderBy: (b, { desc }) => [desc(b.period)],
    });
    const [created] = await db
      .insert(budgets)
      .values({
        workspaceId,
        period,
        monthlyLimitMicro: prior?.monthlyLimitMicro ?? 10_000_000,
        dailyLimitMicro: prior?.dailyLimitMicro ?? null,
        alertAtPct: prior?.alertAtPct ?? 80,
        hardBlock: prior?.hardBlock ?? true,
      })
      .onConflictDoNothing()
      .returning();
    row =
      created ??
      (await db.query.budgets.findFirst({
        where: (b, { and, eq }) => and(eq(b.workspaceId, workspaceId), eq(b.period, period)),
      }));
  }
  if (!row) {
    throw new AppError(500, "budget_missing", "Could not load or create workspace budget");
  }
  return row;
}

async function buildLimitSpecs(
  workspaceId: string,
  projectId: string | null | undefined,
  apiKeyId: string | null | undefined,
  period: string,
  day: string,
): Promise<{ specs: LimitSpec[]; hardBlock: boolean; budgetId: string }> {
  const budget = await loadBudgetRow(workspaceId, period);
  const specs: LimitSpec[] = [
    { key: monthlyKey(workspaceId, period), limitMicro: budget.monthlyLimitMicro },
  ];
  if (budget.dailyLimitMicro != null) {
    specs.push({ key: dailyKey(workspaceId, day), limitMicro: budget.dailyLimitMicro });
  }

  const scopes = await db.query.budgetScopes.findMany({
    where: (s, { and, eq }) => and(eq(s.workspaceId, workspaceId), eq(s.budgetId, budget.id)),
  });

  if (projectId) {
    const scope = scopes.find((s) => s.scopeType === "project" && s.projectId === projectId);
    if (scope) {
      specs.push({
        key: projectMonthlyKey(workspaceId, projectId, period),
        limitMicro: scope.limitMicro,
      });
    }
  }
  if (apiKeyId) {
    const scope = scopes.find((s) => s.scopeType === "api_key" && s.apiKeyId === apiKeyId);
    if (scope) {
      specs.push({
        key: apiKeyMonthlyKey(workspaceId, apiKeyId, period),
        limitMicro: scope.limitMicro,
      });
    }
  }

  return { specs, hardBlock: budget.hardBlock, budgetId: budget.id };
}

/**
 * The plan cap and the global caps for a platform-key call (D4). Same Lua
 * pass as the workspace budget, so concurrent calls can never overshoot.
 */
async function managedLimitSpecs(workspaceId: string, period: string, day: string): Promise<LimitSpec[]> {
  const settings = await getPlatformSettings();
  if (settings.aiPaused) throw aiPausedError();
  const allowance = await getManagedAllowance(workspaceId);
  return [
    {
      key: managedMonthlyKey(workspaceId, period),
      limitMicro: allowance.allowanceMicro,
      error: {
        status: 402,
        code: "plan_cap_exceeded",
        message:
          allowance.allowanceMicro > 0
            ? `This workspace has used its managed AI allowance for this month ($${(allowance.allowanceMicro / 1_000_000).toFixed(2)}). Upgrade, or use your own provider key.`
            : `Your ${allowance.plan} plan does not include managed AI. Upgrade, or use your own provider key.`,
      },
    },
    {
      key: globalManagedDailyKey(day),
      limitMicro: settings.globalDailyCapMicro,
      error: {
        status: 503,
        code: "platform_cap_reached",
        message: "Managed AI has reached today's platform limit. Try again tomorrow or use your own provider key.",
      },
    },
    {
      key: globalManagedMonthlyKey(period),
      limitMicro: settings.globalMonthlyCapMicro,
      error: {
        status: 503,
        code: "platform_cap_reached",
        message: "Managed AI has reached this month's platform limit. Use your own provider key.",
      },
    },
  ];
}

/**
 * Managed counters live in Redis like the workspace ones, but a lost Redis
 * volume must not reset the platform's ceilings: a missing counter is seeded
 * from the ledger (settled platform spend) before the first reserve.
 */
async function seedManagedCounters(
  client: Redis,
  workspaceId: string,
  period: string,
  day: string,
): Promise<void> {
  const keys = [managedMonthlyKey(workspaceId, period), globalManagedDailyKey(day), globalManagedMonthlyKey(period)];
  const current = await client.mget(...keys);
  if (current.every((v) => v !== null)) return;

  const monthStart = new Date(`${period}-01T00:00:00.000Z`);
  const dayStart = new Date(`${day}T00:00:00.000Z`);
  const sum = async (since: Date, ws?: string) => {
    const [row] = await db
      .select({ v: sql<string>`coalesce(sum(${usageLedger.costMicro}), 0)` })
      .from(usageLedger)
      .where(
        and(
          eq(usageLedger.keySource, "platform"),
          gte(usageLedger.createdAt, since),
          ws ? eq(usageLedger.workspaceId, ws) : undefined,
        ),
      );
    return Number(row?.v ?? 0);
  };
  const MONTH_TTL = 40 * 24 * 60 * 60;
  const DAY_TTL = 2 * 24 * 60 * 60;
  const seeds: Array<[number, () => Promise<number>, number]> = [
    [0, () => sum(monthStart, workspaceId), MONTH_TTL],
    [1, () => sum(dayStart), DAY_TTL],
    [2, () => sum(monthStart), MONTH_TTL],
  ];
  for (const [i, value, ttl] of seeds) {
    if (current[i] !== null) continue;
    await client.set(keys[i]!, String(await value()), "EX", ttl, "NX");
  }
}

/** After the Lua refused, find which limit did it (for the error code only). */
async function refusingLimit(client: Redis, specs: LimitSpec[], estimateMicro: number): Promise<LimitSpec | undefined> {
  const values = await client.mget(...specs.map((s) => s.key)).catch(() => [] as (string | null)[]);
  return specs.find(
    (s, i) => s.limitMicro >= 0 && Number(values[i] ?? 0) + estimateMicro > s.limitMicro,
  );
}

async function storeReservation(client: Redis, reservation: BudgetReservation): Promise<void> {
  const key = reservationKey(reservation.reservationId);
  await client
    .multi()
    .hset(key, {
      workspaceId: reservation.workspaceId,
      projectId: reservation.projectId ?? "",
      apiKeyId: reservation.apiKeyId ?? "",
      estimateMicro: String(reservation.estimateMicro),
      period: reservation.period,
      day: reservation.day,
      keys: JSON.stringify(reservation.keys),
      keySource: reservation.keySource ?? "",
    })
    .expire(key, 60 * 60) // 1h safety TTL
    .exec();
}

async function loadReservation(
  client: Redis,
  reservationId: string,
): Promise<BudgetReservation | null> {
  const raw = await client.hgetall(reservationKey(reservationId));
  if (!raw || !raw.workspaceId) return null;
  return {
    reservationId,
    workspaceId: raw.workspaceId,
    projectId: raw.projectId || null,
    apiKeyId: raw.apiKeyId || null,
    estimateMicro: Number(raw.estimateMicro),
    period: raw.period,
    day: raw.day,
    keys: JSON.parse(raw.keys) as string[],
    keySource: (raw.keySource || null) as BudgetKeySource | null,
  };
}

/**
 * Atomically reserve estimated spend against workspace (+ optional scope) limits.
 * Fail-closed when Redis is down and the budget has hardBlock=true.
 */
export async function reserveBudget(input: ReserveBudgetInput): Promise<BudgetReservation> {
  const managed = input.keySource === "platform";
  // A platform call always reserves something, so a $0 cap refuses it.
  const estimateMicro = Math.max(managed ? 1 : 0, Math.floor(input.estimateMicro));
  const client = input.redis ?? defaultRedis;
  const period = currentPeriod();
  const day = currentDay();

  const built = await buildLimitSpecs(
    input.workspaceId,
    input.projectId,
    input.apiKeyId,
    period,
    day,
  );
  const specs = built.specs;
  // Hard block is always on for platform keys, whatever the workspace chose.
  const hardBlock = managed || built.hardBlock;
  if (managed) specs.push(...(await managedLimitSpecs(input.workspaceId, period, day)));

  try {
    await ensureRedis(client);
    if (managed) await seedManagedCounters(client, input.workspaceId, period, day);
  } catch (err) {
    if (hardBlock) {
      throw err instanceof AppError
        ? err
        : new AppError(503, "budget_unavailable", "Budget enforcement unavailable (Redis error)");
    }
    // Soft budgets: allow the call; keep reservation in-process so settle still works.
    const reservation: BudgetReservation = {
      reservationId: createId("rsv"),
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null,
      apiKeyId: input.apiKeyId ?? null,
      estimateMicro,
      period,
      day,
      keys: [],
      keySource: input.keySource ?? null,
    };
    softReservations.set(reservation.reservationId, reservation);
    return reservation;
  }

  const keys = specs.map((s) => s.key);
  const argv = [
    String(estimateMicro),
    hardBlock ? "1" : "0",
    ...specs.map((s) => String(s.limitMicro)),
  ];

  let result: number;
  try {
    result = (await client.eval(RESERVE_LUA, keys.length, ...keys, ...argv)) as number;
  } catch (err) {
    if (hardBlock) {
      throw new AppError(
        503,
        "budget_unavailable",
        `Budget enforcement unavailable (Redis error): ${err instanceof Error ? err.message : "unknown"}`,
      );
    }
    result = 1;
  }

  if (result === 0) {
    const refused = (await refusingLimit(client, specs, estimateMicro))?.error ?? WORKSPACE_LIMIT_ERROR;
    throw new AppError(refused.status, refused.code, refused.message);
  }

  const reservation: BudgetReservation = {
    reservationId: createId("rsv"),
    workspaceId: input.workspaceId,
    projectId: input.projectId ?? null,
    apiKeyId: input.apiKeyId ?? null,
    estimateMicro,
    period,
    day,
    keys,
    keySource: input.keySource ?? null,
  };

  // Rule 2: optionally claim the same amount from a job's shared pool, in the
  // same pass. The job claim lives in Postgres (not Redis) because job
  // budgets are per-job totals rather than per-period counters.
  if (input.jobId) {
    const { reserveJobBudget } = await import("../jobs/jobs");
    const claim = await reserveJobBudget(input.jobId, estimateMicro);
    if (!claim.allowed) {
      // Roll the Redis reservation back before failing, or the workspace cap
      // pays for a call the job pool refused.
      try {
        await client.eval(ADJUST_LUA, keys.length, ...keys, String(-estimateMicro));
      } catch {
        // Best effort — the reservation TTL will expire it.
      }
      throw new AppError(
        402,
        "job_budget_exceeded",
        `This job has exhausted its budget (${claim.reason ?? "no room left"}).`,
      );
    }
    reservation.jobReservedMicro = estimateMicro;
    reservation.jobId = input.jobId;
  }

  await storeReservation(client, reservation);
  return reservation;
}

/** Adjust counters from estimate → actual and append an immutable ledger row. */
export async function settleBudget(input: SettleBudgetInput): Promise<{ ledgerId: string }> {
  const client = input.redis ?? defaultRedis;
  const reservation =
    softReservations.get(input.reservationId) ??
    (await loadReservation(client, input.reservationId).catch(() => null));
  if (!reservation) {
    throw new AppError(404, "reservation_not_found", "Budget reservation not found or expired");
  }
  softReservations.delete(input.reservationId);
  // A free hosted model is never charged, whatever the caller computed.
  const actualMicro = reservation.keySource === "free" ? 0 : Math.max(0, Math.floor(input.actualMicro));

  const delta = actualMicro - reservation.estimateMicro;
  if (reservation.keys.length > 0) {
    try {
      await ensureRedis(client);
      if (delta !== 0) {
        await client.eval(ADJUST_LUA, reservation.keys.length, ...reservation.keys, String(delta));
      }
      await client.del(reservationKey(input.reservationId));
    } catch {
      // Ledger write still proceeds — reconciliation can heal Redis later.
    }
  }

  const [ledger] = await db
    .insert(usageLedger)
    .values({
      workspaceId: reservation.workspaceId,
      runId: input.runId ?? null,
      apiKeyId: reservation.apiKeyId,
      projectId: reservation.projectId,
      jobId: input.jobId ?? null,
      provider: input.provider,
      model: input.model,
      source: input.source,
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      costMicro: actualMicro,
      keySource: reservation.keySource ?? null,
    })
    .returning();

  // Free hosted models: the dollar cost is 0 and the tokens count against the
  // account's daily free allowance instead.
  if (reservation.keySource === "free") {
    const { recordFreeTokens } = await import("../platform/free-tier");
    await recordFreeTokens(reservation.workspaceId, (input.inputTokens ?? 0) + (input.outputTokens ?? 0));
  }

  // Roll the settled cost up onto the job and, when we know which participant
  // spent it, onto that participant. This is the only place cost needs to
  // touch jobs, because every model call in the product funnels through
  // settle — chat, terminal, agents and direct API calls alike.
  if (input.jobId) {
    const { chargeJob, chargeJobAgent } = await import("../jobs/jobs");
    await chargeJob(input.jobId, actualMicro);
    if (input.jobAgentId) {
      await chargeJobAgent(input.jobId, input.jobAgentId, actualMicro);
    }
  }

  await upsertRollup({
    workspaceId: reservation.workspaceId,
    day: reservation.day,
    projectId: reservation.projectId,
    model: input.model,
    apiKeyId: reservation.apiKeyId,
    inputTokens: input.inputTokens ?? 0,
    outputTokens: input.outputTokens ?? 0,
    costMicro: actualMicro,
  });

  await db
    .update(budgets)
    .set({ spentMicro: sql`${budgets.spentMicro} + ${actualMicro}` })
    .where(
      and(eq(budgets.workspaceId, reservation.workspaceId), eq(budgets.period, reservation.period)),
    )
    .catch(() => undefined);

  return { ledgerId: ledger.id };
}

/** Release a reservation without charging (provider failure / early abort). */
export async function releaseBudget(input: ReleaseBudgetInput): Promise<void> {
  const client = input.redis ?? defaultRedis;

  // A job-level claim is held in Postgres, not Redis. Returning it is one
  // statement, and it must happen even when the request-level reservation was
  // already cleaned up — otherwise a failed attempt permanently shrinks the
  // job's budget.
  if (input.jobId && input.jobReservedMicro) {
    const { releaseJobBudget } = await import("../jobs/jobs");
    await releaseJobBudget(input.jobId, input.jobReservedMicro);
  }

  const soft = softReservations.get(input.reservationId);
  if (soft) {
    softReservations.delete(input.reservationId);
    return;
  }

  let reservation: BudgetReservation | null = null;
  try {
    reservation = await loadReservation(client, input.reservationId);
  } catch {
    return;
  }
  if (!reservation) return;

  if (reservation.keys.length > 0 && reservation.estimateMicro > 0) {
    try {
      await ensureRedis(client);
      await client.eval(
        ADJUST_LUA,
        reservation.keys.length,
        ...reservation.keys,
        String(-reservation.estimateMicro),
      );
      await client.del(reservationKey(input.reservationId));
    } catch {
      // best-effort
    }
  } else {
    await client.del(reservationKey(input.reservationId)).catch(() => undefined);
  }
}

async function upsertRollup(args: {
  workspaceId: string;
  day: string;
  projectId: string | null;
  model: string;
  apiKeyId: string | null;
  inputTokens: number;
  outputTokens: number;
  costMicro: number;
}): Promise<void> {
  // One atomic statement on the dimension index (0016): concurrent calls on
  // the same key/model/day used to race between the read and the insert, and
  // the loser's unique violation surfaced to the client as a 502 even though
  // the provider had answered (and lost increments under load).
  await db.execute(sql`
    INSERT INTO usage_rollups
      (id, workspace_id, day, project_id, model, api_key_id, requests, input_tokens, output_tokens, cost_micro)
    VALUES
      (${createId("ur")}, ${args.workspaceId}, ${args.day}, ${args.projectId}, ${args.model}, ${args.apiKeyId},
       1, ${args.inputTokens}, ${args.outputTokens}, ${args.costMicro})
    ON CONFLICT (workspace_id, day, COALESCE(project_id, ''), COALESCE(model, ''), COALESCE(api_key_id, ''))
    DO UPDATE SET
      requests = usage_rollups.requests + 1,
      input_tokens = usage_rollups.input_tokens + EXCLUDED.input_tokens,
      output_tokens = usage_rollups.output_tokens + EXCLUDED.output_tokens,
      cost_micro = usage_rollups.cost_micro + EXCLUDED.cost_micro,
      updated_at = NOW()
  `);
}

/** Best-effort read of a Redis counter; returns null quickly when Redis is down. */
async function tryGetCounter(client: Redis, key: string): Promise<number | null> {
  try {
    if (client.status !== "ready") {
      await withTimeout(client.connect().catch(() => undefined), 200, "redis connect");
    }
    const v = await withTimeout(client.get(key), 200, "redis get");
    return v != null ? Number(v) : 0;
  } catch {
    return null;
  }
}

/** Read live Redis spent for a workspace monthly counter (0 if missing, null if Redis down). */
export async function getLiveMonthlySpent(
  workspaceId: string,
  period = currentPeriod(),
  client: Redis = defaultRedis,
): Promise<number | null> {
  return tryGetCounter(client, monthlyKey(workspaceId, period));
}

export async function getLiveDailySpent(
  workspaceId: string,
  day = currentDay(),
  client: Redis = defaultRedis,
): Promise<number | null> {
  return tryGetCounter(client, dailyKey(workspaceId, day));
}

/** Test helper: seed a Redis counter without going through reserve. */
export async function seedBudgetCounter(
  key: string,
  spentMicro: number,
  client: Redis = defaultRedis,
): Promise<void> {
  await ensureRedis(client);
  await client.set(key, String(spentMicro));
}

/**
 * Live platform-key spend (Redis counters, which include in-flight
 * reservations); null when Redis is unreachable.
 */
export async function getLiveGlobalManagedSpent(
  client: Redis = defaultRedis,
): Promise<{ todayMicro: number; monthMicro: number } | null> {
  const [today, month] = await Promise.all([
    tryGetCounter(client, globalManagedDailyKey(currentDay())),
    tryGetCounter(client, globalManagedMonthlyKey(currentPeriod())),
  ]);
  if (today == null || month == null) return null;
  return { todayMicro: today, monthMicro: month };
}

export {
  monthlyKey,
  dailyKey,
  managedMonthlyKey,
  globalManagedDailyKey,
  globalManagedMonthlyKey,
  currentPeriod,
  currentDay,
};
