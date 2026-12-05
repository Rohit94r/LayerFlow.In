import {
  indexClearResponseSchema,
  indexFileResponseSchema,
  indexGithubResponseSchema,
  indexSettingsResponseSchema,
  indexStatusResponseSchema,
  type IndexFileResponse,
  type IndexGithubResponse,
  type IndexSource,
  type IndexStatusResponse,
} from "@layerflow/contracts";
import { apiFetch } from "@/lib/api/client";

/** Repository index: status, GitHub indexing, the chat toggle and the file viewer. */
export const repoIndexService = {
  status: (projectId: string): Promise<IndexStatusResponse> =>
    apiFetch(`/api/projects/${encodeURIComponent(projectId)}/index/status`, {}, indexStatusResponseSchema),

  indexGithub: (projectId: string): Promise<IndexGithubResponse> =>
    apiFetch(`/api/projects/${encodeURIComponent(projectId)}/index/github`, { method: "POST" }, indexGithubResponseSchema),

  setCodeContext: async (projectId: string, codeContextEnabled: boolean): Promise<boolean> =>
    (
      await apiFetch(
        `/api/projects/${encodeURIComponent(projectId)}/index/settings`,
        { method: "PATCH", body: { codeContextEnabled } },
        indexSettingsResponseSchema,
      )
    ).codeContextEnabled,

  clear: async (projectId: string, source: IndexSource): Promise<number> =>
    (
      await apiFetch(
        `/api/projects/${encodeURIComponent(projectId)}/index`,
        { method: "DELETE", query: { source } },
        indexClearResponseSchema,
      )
    ).deleted,

  file: (projectId: string, path: string, source?: IndexSource): Promise<IndexFileResponse> =>
    apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/index/file`,
      { query: { path, source } },
      indexFileResponseSchema,
    ),
};
