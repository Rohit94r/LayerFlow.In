import {
  listActivityResponseSchema,
  listProjectsResponseSchema,
  projectContextResponseSchema,
  projectResponseSchema,
  quickCreateProjectRequestSchema,
  updateProjectBriefRequestSchema,
  type Project,
  type ActivityEvent,
  type ProjectContextResponse,
  type QuickCreateProjectRequest,
} from "@layerflow/contracts";
import { apiFetch } from "@/lib/api/client";

/**
 * Projects as the shared context of chat, the `lf` CLI and agents
 * (packages/contracts/src/project-context.ts).
 */
export const projectsService = {
  /** Active projects, newest activity first as the API returns them. */
  list: async (): Promise<Project[]> => {
    const res = await apiFetch("/api/projects", { query: { status: "active" } }, listProjectsResponseSchema);
    return res.projects;
  },

  /** POST /api/projects/quick — no domain to choose; a brief is optional. */
  quickCreate: async (body: QuickCreateProjectRequest): Promise<Project> => {
    const res = await apiFetch(
      "/api/projects/quick",
      { method: "POST", body: quickCreateProjectRequestSchema.parse(body) },
      projectResponseSchema,
    );
    return res.project;
  },

  /** PUT /api/projects/:id/brief — the text every surface injects as context. */
  updateBrief: async (id: string, brief: string): Promise<void> => {
    await apiFetch(`/api/projects/${encodeURIComponent(id)}/brief`, {
      method: "PUT",
      body: updateProjectBriefRequestSchema.parse({ brief }),
      parseJson: false,
    });
  },

  /** GET /api/projects/:id/context — brief, chats (web + CLI), agents, runs, usage. */
  context: (id: string): Promise<ProjectContextResponse> =>
    apiFetch(`/api/projects/${encodeURIComponent(id)}/context`, {}, projectContextResponseSchema),

  /** GET /api/activity?projectId= — the project's feed, newest first. */
  activity: async (id: string, limit = 30): Promise<ActivityEvent[]> => {
    const res = await apiFetch("/api/activity", { query: { projectId: id, limit } }, listActivityResponseSchema);
    return res.events;
  },
};
