import { z } from "zod";
import { idSchema, microDollarsSchema } from "./common";
import { projectSchema } from "./project";

/**
 * Shared project context — the one object chat, the `lf` CLI and cloud agents
 * all point at. A project belongs to exactly one workspace; every read below
 * is scoped by the caller's workspace (session cookie or `lf_live_` key).
 *
 * Flow:
 *   web chat  → creates/links a project, writes the brief, chats with it attached
 *   lf CLI    → `lf link <projectId>` writes .layerflow/project.json, then reads
 *               GET /api/projects/:id/context at session start and pushes its
 *               sessions (tagged with projectId) through /api/v1/sync/push
 *   agents    → carry projectId; their runs show up in the same context
 */

/** POST /api/projects/quick — create a project without choosing a domain (a default one is used). */
export const quickCreateProjectRequestSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional(),
  brief: z.string().max(20_000).optional(),
});
export type QuickCreateProjectRequest = z.infer<typeof quickCreateProjectRequestSchema>;

/** PUT /api/projects/:id/brief — requirements / notes every surface injects as context. */
export const updateProjectBriefRequestSchema = z.object({
  brief: z.string().max(20_000),
});
export type UpdateProjectBriefRequest = z.infer<typeof updateProjectBriefRequestSchema>;

export const projectChatSummarySchema = z.object({
  id: idSchema,
  title: z.string(),
  /** Where the conversation happened. CLI sessions are materialized from sync ops. */
  source: z.enum(["web", "cli"]),
  messageCount: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type ProjectChatSummary = z.infer<typeof projectChatSummarySchema>;

export const projectAgentRunSummarySchema = z.object({
  id: idSchema,
  agentId: idSchema,
  agentName: z.string(),
  status: z.string(),
  /** First ~500 chars of the run's result. */
  summary: z.string().nullable(),
  costMicro: microDollarsSchema,
  finishedAt: z.string().nullable(),
});
export type ProjectAgentRunSummary = z.infer<typeof projectAgentRunSummarySchema>;

export const projectMemorySchema = z.object({
  id: idSchema,
  content: z.string(),
  createdAt: z.string(),
});

/** GET /api/projects/:id/context */
export const projectContextResponseSchema = z.object({
  project: projectSchema.extend({ brief: z.string().nullable() }),
  memories: z.array(projectMemorySchema),
  chats: z.array(projectChatSummarySchema),
  agentRuns: z.array(projectAgentRunSummarySchema),
  agents: z.array(z.object({ id: idSchema, name: z.string(), status: z.string(), scheduleCron: z.string().nullable() })),
  usage: z.object({ monthSpendMicro: microDollarsSchema }),
  /**
   * Ready-to-inject text block (brief + memories + latest results), capped
   * server-side (~6k tokens) so every surface sends the same context.
   */
  contextText: z.string(),
});
export type ProjectContextResponse = z.infer<typeof projectContextResponseSchema>;

/** Contents of `.layerflow/project.json` written by `lf link`. Never contains secrets. */
export const projectLinkFileSchema = z.object({
  projectId: idSchema,
  workspaceId: idSchema,
  name: z.string(),
  linkedAt: z.string(),
});
export type ProjectLinkFile = z.infer<typeof projectLinkFileSchema>;
