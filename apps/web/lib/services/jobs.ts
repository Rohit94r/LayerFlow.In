import {
  createJobRequestSchema,
  decideApprovalRequestSchema,
  decideApprovalResponseSchema,
  listApprovalsResponseSchema,
  type DecideApprovalRequest,
  type DecideApprovalResponse,
  type ListApprovalsResponse,
  jobResponseSchema,
  jobTimelineResponseSchema,
  listJobsResponseSchema,
  type CreateJobRequest,
  type JobResponse,
  type JobTimelineResponse,
  type ListJobsResponse,
} from "@layerflow/contracts";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

/**
 * Jobs service — the unified container behind chat, terminal and agents.
 *
 * A job is one piece of work regardless of which surface it ran on, which is
 * why this is the screen that answers "what did this cost and who did it".
 */
export const jobsService = {
  /** GET /api/jobs — newest first. RSC-safe: forwards the session cookie. */
  list: async (params?: {
    state?: string;
    limit?: number;
    offset?: number;
  }): Promise<ListJobsResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<ListJobsResponse>(
      "/api/jobs",
      {
        query: params,
        ...(headers.Cookie ? { headers } : {}),
      },
      listJobsResponseSchema,
    );
  },

  /**
   * GET /api/jobs/:id — the job plus its participants and every state change.
   * One request renders the whole timeline.
   */
  timeline: async (jobId: string): Promise<JobTimelineResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<JobTimelineResponse>(
      `/api/jobs/${jobId}`,
      { ...(headers.Cookie ? { headers } : {}) },
      jobTimelineResponseSchema,
    );
  },

  /** POST /api/jobs — open a job from chat, terminal, agents or the API. */
  create: async (body: CreateJobRequest): Promise<JobResponse> =>
    apiFetch<JobResponse>(
      "/api/jobs",
      { method: "POST", body: createJobRequestSchema.parse(body) },
      jobResponseSchema,
    ),

  /**
   * POST /api/jobs/:id/start — dispatch the graph.
   *
   * Costs money, so the UI keeps composing and starting as separate actions:
   * you see what is about to run, and what each step is allowed to do, before
   * anything spends. Also the resume path after an approval.
   */
  start: async (jobId: string): Promise<{ queued?: boolean; report?: unknown }> =>
    apiFetch(`/api/jobs/${jobId}/start`, { method: "POST", body: {} }),

  /** POST /api/jobs/:id/transition — the guarded state machine. */
  transition: async (jobId: string, toState: string, reason?: string): Promise<JobResponse> =>
    apiFetch<JobResponse>(
      `/api/jobs/${jobId}/transition`,
      { method: "POST", body: { toState, ...(reason ? { reason } : {}) } },
      jobResponseSchema,
    ),

  /** GET /api/jobs/:id/approvals — the decision history, pending one first. */
  listApprovals: async (jobId: string): Promise<ListApprovalsResponse> =>
    apiFetch<ListApprovalsResponse>(
      `/api/jobs/${jobId}/approvals`,
      {},
      listApprovalsResponseSchema,
    ),

  /**
   * POST /api/jobs/:id/approvals/:approvalId/decide
   *
   * Approving resumes the job by default. `resume: false` exists so someone
   * can clear several drafts and run the pipeline once rather than paying for
   * a model pass per click.
   */
  decideApproval: async (
    jobId: string,
    approvalId: string,
    body: DecideApprovalRequest,
  ): Promise<DecideApprovalResponse> =>
    apiFetch<DecideApprovalResponse>(
      `/api/jobs/${jobId}/approvals/${approvalId}/decide`,
      { method: "POST", body: decideApprovalRequestSchema.parse(body) },
      decideApprovalResponseSchema,
    ),
};

/** Micro-dollars → USD. Kept here so every screen formats money identically. */
export function microToUsd(micro: number | null | undefined): number {
  return (micro ?? 0) / 1_000_000;
}

/** "$0.42" for anything under a dollar, "$1.20" above. Never "$0.0012". */
export function formatUsd(micro: number | null | undefined): string {
  const usd = microToUsd(micro);
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return usd < 10 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(0)}`;
}