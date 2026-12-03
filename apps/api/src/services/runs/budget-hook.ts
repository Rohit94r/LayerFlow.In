/**
 * Budget reservation seam for playground / compare runs.
 * Delegates to the budgets agent's Redis reserve/settle helpers.
 *
 * Import surface (owned by budgets agent):
 *   apps/api/src/budgets/enforce.ts — reserveBudget / settleBudget / releaseBudget
 */

import { getRedisDownMode } from "../../config/env";
import { AppError } from "../../middleware/app-error";
import {
  releaseBudget,
  reserveBudget,
  settleBudget,
  type BudgetKeySource,
} from "../budgets/enforce";
import { releaseJobBudget, reserveJobBudget } from "../jobs/jobs";

export interface BudgetReserveArgs {
  workspaceId: string;
  /** Estimated max cost in micro-dollars. */
  estimatedCostMicro: number;
  runId?: string;
  source?: string;
  projectId?: string | null;
  apiKeyId?: string | null;
  /**
   * Unified job this call serves. When set, an additional claim is made
   * against the job's shared pool before the call proceeds.
   */
  jobId?: string | null;
  /** Who pays. Platform-key calls are hard-capped and never fail open. */
  keySource?: BudgetKeySource;
}

export interface BudgetReserveResult {
  /** Opaque reservation token for settle/release. */
  reservationId: string | null;
  /** When true, the call must not proceed (hard block). */
  blocked: boolean;
  reason?: string;
  /** When blocked: the HTTP status and error code to surface. */
  status?: number;
  code?: string;
  /**
   * Micro-dollars claimed from the job pool. Must be passed back to settle or
   * release, otherwise the job's budget stays permanently reduced.
   */
  jobReservedMicro?: number;
}

export interface BudgetSettleArgs {
  workspaceId: string;
  reservationId: string | null;
  actualCostMicro: number;
  runId: string;
  provider: string;
  model: string;
  source: string;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Unified job this call serves (Phase 2). Threaded through from whichever
   * surface initiated it so cost lands on the job, not just the workspace.
   */
  jobId?: string | null;
  /** Job participant, when the caller is an agent. */
  jobAgentId?: string | null;
}

/**
 * BUDGET_HOOK: reserve via apps/api/src/budgets/enforce.reserveBudget.
 */
export async function budgetReserve(args: BudgetReserveArgs): Promise<BudgetReserveResult> {
  // RULE 2: claim from the job's shared pool BEFORE the request-level reserve.
  // Order matters — if the request reserve fails we release the job claim
  // rather than leaving the job short.
  let jobReservedMicro = 0;
  if (args.jobId) {
    const claim = await reserveJobBudget(args.jobId, args.estimatedCostMicro);
    if (!claim.allowed) {
      return {
        reservationId: null,
        blocked: true,
        reason: `Job budget exhausted: ${claim.reason ?? "budget_exceeded"}`,
        status: 402,
        code: "job_budget_exceeded",
      };
    }
    jobReservedMicro = args.estimatedCostMicro;
  }

  try {
    const reservation = await reserveBudget({
      workspaceId: args.workspaceId,
      projectId: args.projectId,
      apiKeyId: args.apiKeyId,
      estimateMicro: Math.max(1, args.estimatedCostMicro),
      ...(args.keySource ? { keySource: args.keySource } : {}),
    });
    return { reservationId: reservation.reservationId, blocked: false, jobReservedMicro };
  } catch (err) {
    // The request-level reserve failed, so nothing will spend. Give the job
    // its claim back before returning, or the job shrinks on every failure.
    if (jobReservedMicro > 0 && args.jobId) {
      await releaseJobBudget(args.jobId, jobReservedMicro);
    }

    if (!(err instanceof AppError)) throw err;
    // In "deny" mode (production default): hard-budget reservations block when
    // Redis is unavailable — this prevents unlimited spend during an outage.
    // In "allow" mode (dev/test): soft fallback so local CI without Redis still
    // exercises the provider path. Platform-key spend never fails open.
    if (
      err.code === "budget_unavailable" &&
      args.keySource !== "platform" &&
      getRedisDownMode() !== "deny"
    ) {
      return { reservationId: null, blocked: false, reason: err.message };
    }
    // Every other reserve failure is a refusal: a workspace budget, the plan
    // cap, a global platform cap, a paused platform, or enforcement down.
    return {
      reservationId: null,
      blocked: true,
      reason: err.code === "budget_unavailable" ? `Budget unavailable: ${err.message}` : err.message,
      status: err.status,
      code: err.code,
    };
  }
}

/**
 * BUDGET_HOOK: settle via apps/api/src/budgets/enforce.settleBudget.
 */
export async function budgetSettle(args: BudgetSettleArgs): Promise<void> {
  if (!args.reservationId) return;
  await settleBudget({
    reservationId: args.reservationId,
    actualMicro: args.actualCostMicro,
    provider: args.provider,
    model: args.model,
    source: args.source,
    inputTokens: args.inputTokens,
    outputTokens: args.outputTokens,
    runId: args.runId,
    jobId: args.jobId ?? null,
    jobAgentId: args.jobAgentId ?? null,
  });
}

/**
 * BUDGET_HOOK: release via apps/api/src/budgets/enforce.releaseBudget.
 */
export async function budgetRelease(args: {
  workspaceId: string;
  reservationId: string | null;
  runId?: string;
  /** Job whose pool should get its claim back on failure. */
  jobId?: string | null;
  jobReservedMicro?: number;
}): Promise<void> {
  // Release the job claim even when there is no request-level reservation —
  // a failed run that never reserved must still not starve the job.
  if (args.jobId && args.jobReservedMicro) {
    await releaseJobBudget(args.jobId, args.jobReservedMicro);
  }
  if (!args.reservationId) return;
  await releaseBudget({
    reservationId: args.reservationId,
    jobId: args.jobId ?? null,
    jobReservedMicro: args.jobReservedMicro ?? 0,
  });
}
