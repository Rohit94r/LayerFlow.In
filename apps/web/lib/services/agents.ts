import { z } from "zod";
import {
  cancelAgentRunResponseSchema,
  type CancelAgentRunResponse,
  agentToolCatalogResponseSchema,
  agentApprovalDecisionResponseSchema,
  agentLogsResponseSchema,
  agentProgressResponseSchema,
  createAgentResponseSchema,
  createAgentRunResponseSchema,
  deleteAgentResponseSchema,
  getAgentResponseSchema,
  getAgentRunResponseSchema,
  getAgentScheduleResponseSchema,
  githubIntegrationStatusSchema,
  githubRepoListResponseSchema,
  projectGithubRepoSchema,
  listAgentRunsResponseSchema,
  listAgentsResponseSchema,
  listAgentTemplatesResponseSchema,
  setAgentScheduleResponseSchema,
  startAgentResponseSchema,
  updateAgentResponseSchema,
  uploadAgentResumeResponseSchema,
  type AgentToolCatalogResponse,
  type AgentApprovalDecisionRequest,
  type AgentApprovalDecisionResponse,
  type AgentLogsResponse,
  type AgentProgressResponse,
  type CreateAgentRequest,
  type CreateAgentResponse,
  type CreateAgentRunRequest,
  type CreateAgentRunResponse,
  type DeleteAgentResponse,
  type GetAgentResponse,
  type GetAgentRunResponse,
  type GetAgentScheduleResponse,
  type GithubIntegrationStatus,
  type GithubRepoListResponse,
  type ProjectGithubRepo,
  type SaveGithubTokenRequest,
  type SetProjectGithubRepoRequest,
  type ListAgentRunsResponse,
  type ListAgentsResponse,
  type ListAgentTemplatesResponse,
  type SetAgentScheduleRequest,
  type SetAgentScheduleResponse,
  type StartAgentResponse,
  type UpdateAgentRequest,
  type UpdateAgentResponse,
  type UploadAgentResumeRequest,
  type UploadAgentResumeResponse,
} from "@layerflow/contracts";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

/**
 * Build-your-own agents — frontend service.
 * Agents are created/edited via JSON; runs are queued and executed by the
 * worker, so the client polls the run row until it settles.
 */
export const agentsService = {
  /**
   * The tool catalog, from the registry that actually executes them.
   *
   * Never hardcode this list in the UI. It drifted once already — the client
   * offered six tools while nine existed — and the failure is invisible until
   * an agent picks a tool it was never granted and the run fails.
   */
  tools: async (): Promise<AgentToolCatalogResponse> =>
    apiFetch<AgentToolCatalogResponse>(
      "/api/agents/tools",
      {},
      agentToolCatalogResponseSchema,
    ),

  /** Server-component variant of `tools` — forwards the session cookie. */
  toolsServer: async (): Promise<AgentToolCatalogResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<AgentToolCatalogResponse>(
      "/api/agents/tools",
      { ...(headers.Cookie ? { headers } : {}) },
      agentToolCatalogResponseSchema,
    );
  },

  templates: async (): Promise<ListAgentTemplatesResponse> =>
    apiFetch<ListAgentTemplatesResponse>(
      "/api/agents/templates",
      {},
      listAgentTemplatesResponseSchema,
    ),

  /** Server-component variant of `templates` — forwards the session cookie. */
  templatesServer: async (): Promise<ListAgentTemplatesResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<ListAgentTemplatesResponse>(
      "/api/agents/templates",
      { ...(headers.Cookie ? { headers } : {}) },
      listAgentTemplatesResponseSchema,
    );
  },

  /** Server-component variant of `get` — forwards the session cookie. */
  getServer: async (id: string): Promise<GetAgentResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<GetAgentResponse>(
      `/api/agents/${id}`,
      { ...(headers.Cookie ? { headers } : {}) },
      getAgentResponseSchema,
    );
  },

  list: async (): Promise<ListAgentsResponse> =>
    apiFetch<ListAgentsResponse>("/api/agents", {}, listAgentsResponseSchema),

  /** Server-component variant — forwards the session cookie (same-origin API). */
  listServer: async (): Promise<ListAgentsResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<ListAgentsResponse>(
      "/api/agents",
      { ...(headers.Cookie ? { headers } : {}) },
      listAgentsResponseSchema,
    );
  },

  /**
   * `projectId` attaches the agent to a project so its runs appear in the
   * project context. It is not in the contract's create schema yet; an API
   * that does not know it strips it (zod objects are non-strict).
   */
  create: async (body: CreateAgentRequest & { projectId?: string }): Promise<CreateAgentResponse> =>
    apiFetch<CreateAgentResponse>(
      "/api/agents",
      { method: "POST", body },
      createAgentResponseSchema,
    ),

  get: async (id: string): Promise<GetAgentResponse> =>
    apiFetch<GetAgentResponse>(`/api/agents/${id}`, {}, getAgentResponseSchema),

  update: async (
    id: string,
    body: UpdateAgentRequest,
  ): Promise<UpdateAgentResponse> =>
    apiFetch<UpdateAgentResponse>(
      `/api/agents/${id}`,
      { method: "PATCH", body },
      updateAgentResponseSchema,
    ),

  start: async (id: string): Promise<StartAgentResponse> =>
    apiFetch<StartAgentResponse>(
      `/api/agents/${id}/start`,
      { method: "POST" },
      startAgentResponseSchema,
    ),

  pause: async (id: string): Promise<UpdateAgentResponse> =>
    apiFetch<UpdateAgentResponse>(
      `/api/agents/${id}/pause`,
      { method: "POST" },
      updateAgentResponseSchema,
    ),

  resume: async (id: string): Promise<UpdateAgentResponse> =>
    apiFetch<UpdateAgentResponse>(
      `/api/agents/${id}/resume`,
      { method: "POST" },
      updateAgentResponseSchema,
    ),

  progress: async (id: string): Promise<AgentProgressResponse> =>
    apiFetch<AgentProgressResponse>(
      `/api/agents/${id}/progress`,
      {},
      agentProgressResponseSchema,
    ),

  logs: async (id: string): Promise<AgentLogsResponse> =>
    apiFetch<AgentLogsResponse>(`/api/agents/${id}/logs`, {}, agentLogsResponseSchema),

  decideApproval: async (
    id: string,
    body: AgentApprovalDecisionRequest,
  ): Promise<AgentApprovalDecisionResponse> =>
    apiFetch<AgentApprovalDecisionResponse>(
      `/api/agents/${id}/approve`,
      { method: "POST", body },
      agentApprovalDecisionResponseSchema,
    ),

  uploadResume: async (
    id: string,
    body: UploadAgentResumeRequest,
  ): Promise<UploadAgentResumeResponse> =>
    apiFetch<UploadAgentResumeResponse>(
      `/api/agents/${id}/upload-resume`,
      { method: "POST", body },
      uploadAgentResumeResponseSchema,
    ),

  remove: async (id: string): Promise<DeleteAgentResponse> =>
    apiFetch<DeleteAgentResponse>(
      `/api/agents/${id}`,
      { method: "DELETE" },
      deleteAgentResponseSchema,
    ),

  queueRun: async (id: string, body: CreateAgentRunRequest): Promise<CreateAgentRunResponse> =>
    apiFetch<CreateAgentRunResponse>(
      `/api/agents/${id}/runs`,
      { method: "POST", body },
      createAgentRunResponseSchema,
    ),

  listRuns: async (
    id: string,
    params?: { limit?: number; offset?: number },
  ): Promise<ListAgentRunsResponse> => {
    const qs = new URLSearchParams();
    if (params?.limit != null) qs.set("limit", String(params.limit));
    if (params?.offset != null) qs.set("offset", String(params.offset));
    const q = qs.toString();
    return apiFetch<ListAgentRunsResponse>(
      `/api/agents/${id}/runs${q ? `?${q}` : ""}`,
      {},
      listAgentRunsResponseSchema,
    );
  },

  /** Stop a queued or running run: a queued one ends now, a running one at its next step. */
  cancelRun: async (agentId: string, runId: string): Promise<CancelAgentRunResponse> =>
    apiFetch<CancelAgentRunResponse>(
      `/api/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/cancel`,
      { method: "POST" },
      cancelAgentRunResponseSchema,
    ),

  getRun: async (runId: string): Promise<GetAgentRunResponse> =>
    apiFetch<GetAgentRunResponse>(`/api/agents/runs/${runId}`, {}, getAgentRunResponseSchema),

  /** Agents stopped on a question, workspace-wide. */
  listPendingClarifications: async () =>
    apiFetch(
      "/api/agents/clarifications/pending",
      {},
      z.object({
        clarifications: z.array(
          z.object({
            id: z.string(),
            agentId: z.string(),
            agentName: z.string(),
            runId: z.string(),
            reason: z.string(),
            createdAt: z.string(),
            questions: z.array(
              z.object({
                id: z.string(),
                question: z.string(),
                hint: z.string().optional(),
                example: z.string().optional(),
              }),
            ),
          }),
        ),
      }),
    ),

  /** Answering starts a continuation run and returns its id. */
  answerClarification: async (
    runId: string,
    clarificationId: string,
    answers: Array<{ id: string; answer: string }>,
  ) =>
    apiFetch<{ resumed: { runId: string; previousRunId: string }; status: string }>(
      `/api/agents/runs/${runId}/clarifications/${clarificationId}/answer`,
      { method: "POST", body: { answers } },
    ),

  /** Dismissing finishes the run as cancelled rather than leaving it blocked. */
  dismissClarification: async (runId: string, clarificationId: string) =>
    apiFetch<{ ok: boolean }>(
      `/api/agents/runs/${runId}/clarifications/${clarificationId}`,
      { method: "DELETE" },
    ),

  getSchedule: async (id: string): Promise<GetAgentScheduleResponse> =>
    apiFetch<GetAgentScheduleResponse>(
      `/api/agents/${id}/schedule`,
      {},
      getAgentScheduleResponseSchema,
    ),

  setSchedule: async (
    id: string,
    body: SetAgentScheduleRequest,
  ): Promise<SetAgentScheduleResponse> =>
    apiFetch<SetAgentScheduleResponse>(
      `/api/agents/${id}/schedule`,
      { method: "POST", body },
      setAgentScheduleResponseSchema,
    ),

  // ── Read-only GitHub (V1) ──────────────────────────────────────────────
  // The token goes up once and never comes back: every response is a status.

  githubStatus: async (): Promise<GithubIntegrationStatus> =>
    apiFetch<GithubIntegrationStatus>("/api/integrations/github", {}, githubIntegrationStatusSchema),

  saveGithubToken: async (body: SaveGithubTokenRequest): Promise<GithubIntegrationStatus> =>
    apiFetch<GithubIntegrationStatus>(
      "/api/integrations/github",
      { method: "PUT", body },
      githubIntegrationStatusSchema,
    ),

  disconnectGithub: async (): Promise<GithubIntegrationStatus> =>
    apiFetch<GithubIntegrationStatus>(
      "/api/integrations/github",
      { method: "DELETE" },
      githubIntegrationStatusSchema,
    ),

  githubRepos: async (): Promise<GithubRepoListResponse> =>
    apiFetch<GithubRepoListResponse>("/api/integrations/github/repos", {}, githubRepoListResponseSchema),

  projectGithubRepo: async (projectId: string): Promise<ProjectGithubRepo> =>
    apiFetch<ProjectGithubRepo>(`/api/projects/${projectId}/github-repo`, {}, projectGithubRepoSchema),

  setProjectGithubRepo: async (
    projectId: string,
    body: SetProjectGithubRepoRequest,
  ): Promise<ProjectGithubRepo> =>
    apiFetch<ProjectGithubRepo>(
      `/api/projects/${projectId}/github-repo`,
      { method: "PUT", body },
      projectGithubRepoSchema,
    ),
};
