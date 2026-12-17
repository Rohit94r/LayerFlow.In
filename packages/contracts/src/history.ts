import { z } from "zod";

/**
 * GET /api/history — one time-ordered list of everything the workspace did
 * with AI, from one database: web chats, terminal (lf) sessions recorded by
 * the gateway, and agent runs.
 */
export const historyKindSchema = z.enum(["chat", "terminal", "agent"]);
export type HistoryKind = z.infer<typeof historyKindSchema>;

export const historyItemSchema = z.object({
  kind: historyKindSchema,
  /** Chat session id (chat, terminal) or agent run id (agent). */
  id: z.string(),
  title: z.string(),
  /** Agent name for runs; null otherwise. */
  agentName: z.string().nullable(),
  model: z.string().nullable(),
  /** Agent run status; "active" for threads. */
  status: z.string(),
  messageCount: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  costMicro: z.number().int().nonnegative(),
  projectId: z.string().nullable(),
  jobId: z.string().nullable(),
  /** Dashboard path that opens it. */
  href: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HistoryItem = z.infer<typeof historyItemSchema>;

export const listHistoryQuerySchema = z.object({
  kind: z.enum(["all", "chat", "terminal", "agent"]).default("all"),
  q: z.string().max(200).optional(),
  projectId: z.string().optional(),
  /** ISO time: items updated strictly before it (the previous page's nextCursor). */
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type ListHistoryQuery = z.infer<typeof listHistoryQuerySchema>;

export const listHistoryResponseSchema = z.object({
  items: z.array(historyItemSchema),
  counts: z.object({ chat: z.number().int(), terminal: z.number().int(), agent: z.number().int() }),
  nextCursor: z.string().nullable(),
});
export type ListHistoryResponse = z.infer<typeof listHistoryResponseSchema>;
