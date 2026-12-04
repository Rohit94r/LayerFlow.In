import {
  createMemoryRequestSchema,
  listMemoriesResponseSchema,
  memoryResponseSchema,
  updateMemoryRequestSchema,
  type CreateMemoryRequest,
  type ListMemoriesResponse,
  type MemoryResponse,
  type UpdateMemoryRequest,
} from "@layerflow/contracts";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

/**
 * Memory service — POST /api/memory saves a permanent memory (searchable via
 * /api/memory/search). Used by Chat's "Save to memory" action and the project
 * page. A memory with a projectId is retrieved only by that project's chats;
 * one without is workspace-level.
 */
export const memoryService = {
  create: async (body: CreateMemoryRequest): Promise<MemoryResponse> =>
    apiFetch<MemoryResponse>(
      "/api/memory",
      { method: "POST", body: createMemoryRequestSchema.parse(body) },
      memoryResponseSchema,
    ),

  /** GET /api/memory — workspace memories, newest first (RSC-safe). */
  list: async (params?: { limit?: number; offset?: number; projectId?: string }): Promise<ListMemoriesResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<ListMemoriesResponse>(
      "/api/memory",
      { query: params, ...(headers.Cookie ? { headers } : {}) },
      listMemoriesResponseSchema,
    );
  },

  /** PATCH /api/memory/:id */
  update: async (id: string, body: UpdateMemoryRequest): Promise<MemoryResponse> =>
    apiFetch<MemoryResponse>(
      `/api/memory/${encodeURIComponent(id)}`,
      { method: "PATCH", body: updateMemoryRequestSchema.parse(body) },
      memoryResponseSchema,
    ),

  /** DELETE /api/memory/:id */
  remove: async (id: string): Promise<void> => {
    await apiFetch(`/api/memory/${encodeURIComponent(id)}`, { method: "DELETE", parseJson: false });
  },
};
