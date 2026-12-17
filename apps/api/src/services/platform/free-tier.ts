import type { PlatformModel } from "@layerflow/contracts";
import { and, eq, gte, sql } from "drizzle-orm";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { usageLedger } from "../../db/schema/cost";
import { workspaces } from "../../db/schema/tenancy";
import { AppError } from "../../middleware/app-error";
import { redis } from "../../redis/client";
import { getPlatformSettings } from "./settings";

/**
 * Free hosted models: LayerFlow's self-hosted Ollama.
 *
 * They cost the operator hardware, not per-token provider bills, so they are
 * not charged in dollars and do not need a plan allowance or trial credit.
 * Instead every account gets a daily token allowance (input + output tokens,
 * admin -> Settings -> freeTokensPerDay), like other coding tools' free tiers.
 *
 *   - The allowance is per account (the workspace owner), so making more
 *     workspaces does not multiply it.
 *   - The counter is in Redis per UTC day. A missing counter (new day, lost
 *     Redis) is seeded from the ledger, where free calls settle with
 *     key_source = 'free' and cost 0, so a Redis restart does not reset it.
 *   - The check happens before a call; the real token count is added after
 *     it (settleBudget). One call can overshoot the allowance by its own
 *     size, never more.
 */

/** True for a model served free: anything on the self-hosted Ollama slot. */
export function isFreeModel(model: Pick<PlatformModel, "provider"> | undefined | null): boolean {
  return model?.provider === "ollama";
}

export interface FreeTierStatus {
  /** Tokens per UTC day; 0 means free models are off. */
  limitTokens: number;
  usedTokens: number;
  remainingTokens: number;
  /** ISO time the allowance resets (next 00:00 UTC). */
  resetsAt: string;
}

const DAY_TTL_SECONDS = 2 * 24 * 60 * 60;

function dayLabel(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function nextUtcMidnight(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

function counterKey(userId: string, day: string): string {
  return `lf:free:tokens:${userId}:${day}`;
}

async function ownerOf(workspaceId: string): Promise<string> {
  const [row] = await db
    .select({ id: workspaces.ownerUserId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return row?.id ?? workspaceId;
}

/** Free tokens this account used today, from the ledger (all its workspaces). */
async function usedFromLedger(userId: string, day: string): Promise<number> {
  const [row] = await db
    .select({
      v: sql<string>`coalesce(sum(${usageLedger.inputTokens} + ${usageLedger.outputTokens}), 0)`,
    })
    .from(usageLedger)
    .innerJoin(workspaces, eq(workspaces.id, usageLedger.workspaceId))
    .where(
      and(
        eq(workspaces.ownerUserId, userId),
        eq(usageLedger.keySource, "free"),
        gte(usageLedger.createdAt, new Date(`${day}T00:00:00.000Z`)),
      ),
    );
  return Number(row?.v ?? 0);
}

async function usedToday(userId: string, day: string): Promise<number> {
  const key = counterKey(userId, day);
  try {
    const raw = await redis.get(key);
    if (raw !== null) return Number(raw);
    const seeded = await usedFromLedger(userId, day);
    await redis.set(key, String(seeded), "EX", DAY_TTL_SECONDS, "NX");
    return Number((await redis.get(key)) ?? seeded);
  } catch (err) {
    logger.warn({ err }, "free-tier counter unavailable, reading the ledger");
    return usedFromLedger(userId, day);
  }
}

/** Today's free allowance for the account that owns this workspace. */
export async function getFreeTierStatus(workspaceId: string): Promise<FreeTierStatus> {
  const now = new Date();
  const [settings, userId] = await Promise.all([getPlatformSettings(), ownerOf(workspaceId)]);
  const limitTokens = settings.freeTokensPerDay;
  const usedTokens = limitTokens > 0 ? await usedToday(userId, dayLabel(now)) : 0;
  return {
    limitTokens,
    usedTokens,
    remainingTokens: Math.max(0, limitTokens - usedTokens),
    resetsAt: nextUtcMidnight(now).toISOString(),
  };
}

/** Throws unless this workspace may make one more free-model call today. */
export async function assertFreeTokens(workspaceId: string): Promise<FreeTierStatus> {
  const status = await getFreeTierStatus(workspaceId);
  if (status.limitTokens <= 0) {
    throw new AppError(403, "free_models_off", "Free models are switched off right now.");
  }
  if (status.remainingTokens <= 0) {
    throw new AppError(
      429,
      "free_tokens_exhausted",
      `You have used today's ${status.limitTokens.toLocaleString("en-US")} free tokens. ` +
        `They reset at 00:00 UTC. Upgrade, or add your own provider key, to keep going now.`,
    );
  }
  return status;
}

/** Add a settled free call's tokens to today's counter (best effort). */
export async function recordFreeTokens(workspaceId: string, tokens: number): Promise<void> {
  if (tokens <= 0) return;
  try {
    const userId = await ownerOf(workspaceId);
    const day = dayLabel();
    const key = counterKey(userId, day);
    // Seed first so a missing counter does not start from this call alone.
    if ((await redis.exists(key)) === 0) {
      await redis.set(key, String(await usedFromLedger(userId, day)), "EX", DAY_TTL_SECONDS, "NX");
      // The ledger row for this call is already written, so it is counted.
      return;
    }
    await redis.incrby(key, Math.ceil(tokens));
  } catch (err) {
    logger.warn({ err }, "free-tier counter update failed; the ledger still has the call");
  }
}
