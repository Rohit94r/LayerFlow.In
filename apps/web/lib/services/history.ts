import {
  listHistoryResponseSchema,
  type ListHistoryQuery,
  type ListHistoryResponse,
} from "@layerflow/contracts";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

/**
 * Unified history: web chats, terminal (lf) sessions and agent runs, newest
 * first, from one database (GET /api/history).
 */
export const historyService = {
  list: async (params: Partial<ListHistoryQuery> = {}): Promise<ListHistoryResponse> => {
    const headers = await getServerCookieHeader();
    const query: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") query[k] = v as string | number;
    return apiFetch<ListHistoryResponse>(
      "/api/history",
      { query, ...(headers.Cookie ? { headers } : {}) },
      listHistoryResponseSchema,
    );
  },
};
