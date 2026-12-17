import { z } from "zod";
import {
  adminMeResponseSchema,
  adminOverviewResponseSchema,
  listAdminUsersResponseSchema,
  listPlatformModelsResponseSchema,
  listPlatformProvidersResponseSchema,
  patchPlatformModelRequestSchema,
  platformSettingsSchema,
  testPlatformProviderResponseSchema,
  updateAdminUserRequestSchema,
  updatePlatformSettingsRequestSchema,
  upsertPlatformModelRequestSchema,
  upsertPlatformProviderRequestSchema,
  type AdminMeResponse,
  type AdminOverviewResponse,
  type ListAdminUsersResponse,
  type ListPlatformModelsResponse,
  type ListPlatformProvidersResponse,
  type PatchPlatformModelRequest,
  type PlatformProviderId,
  type PlatformSettings,
  type TestPlatformProviderResponse,
  type UpdateAdminUserRequest,
  type UpdatePlatformSettingsRequest,
  type UpsertPlatformModelRequest,
  type UpsertPlatformProviderRequest,
} from "@layerflow/contracts";
import { apiFetch } from "@/lib/api/client";

/**
 * Admin platform service — /api/admin/* (see packages/contracts/src/admin-platform.ts).
 *
 * Reads are parsed with the contract schemas. Writes validate the request
 * with the contract schema before it leaves the browser; their response
 * bodies are not part of the contract, so callers re-read the list after a
 * write instead of trusting a shape nobody agreed on.
 */

/** Settings may come back bare (the contract) or wrapped as `{ settings }`. */
const settingsResponseSchema = z.union([
  platformSettingsSchema,
  z.object({ settings: platformSettingsSchema }).transform((r) => r.settings),
]);

const enc = encodeURIComponent;

const dayCountSchema = z.array(z.object({ day: z.string(), count: z.number() }));
const keyCountSchema = z.array(z.object({ key: z.string(), count: z.number() }));

/** GET /api/admin/telemetry */
export const adminTelemetrySchema = z.object({
  installs: z.object({
    total: z.number(),
    byOs: keyCountSchema,
    byVersion: keyCountSchema,
    perDay: dayCountSchema,
  }),
  logins: z.object({ activeToday: z.number(), perDay: dayCountSchema }),
  signups: z.object({ perDay: dayCountSchema }),
  usage: z.object({ requests30d: z.number(), costMicro30d: z.number() }),
  bugs: z.object({ open: z.number(), total: z.number() }),
  generatedAt: z.string(),
});
export type AdminTelemetry = z.infer<typeof adminTelemetrySchema>;

export const adminBugSchema = z.object({
  id: z.string(),
  source: z.string(),
  message: z.string(),
  stack: z.string().nullable(),
  url: z.string().nullable(),
  version: z.string().nullable(),
  userAgent: z.string().nullable(),
  status: z.string(),
  occurrences: z.number(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});
export type AdminBug = z.infer<typeof adminBugSchema>;
const bugsResponseSchema = z.object({ bugs: z.array(adminBugSchema) });

export const adminService = {
  me: (): Promise<AdminMeResponse> => apiFetch("/api/admin/me", {}, adminMeResponseSchema),

  overview: (): Promise<AdminOverviewResponse> =>
    apiFetch("/api/admin/overview", {}, adminOverviewResponseSchema),

  telemetry: (): Promise<AdminTelemetry> => apiFetch("/api/admin/telemetry", {}, adminTelemetrySchema),

  listBugs: (status: "open" | "resolved" | "all"): Promise<AdminBug[]> =>
    apiFetch("/api/admin/bugs", { query: { status } }, bugsResponseSchema).then((r) => r.bugs),

  setBugStatus: async (id: string, status: "open" | "resolved"): Promise<void> => {
    await apiFetch(`/api/admin/bugs/${enc(id)}`, { method: "PATCH", body: { status }, parseJson: false });
  },

  // ── providers ──────────────────────────────────────────────
  listProviders: (): Promise<ListPlatformProvidersResponse> =>
    apiFetch("/api/admin/platform/providers", {}, listPlatformProvidersResponseSchema),

  /** Omit `apiKey` to keep the stored key. The key is never sent back. */
  upsertProvider: async (provider: PlatformProviderId, body: UpsertPlatformProviderRequest): Promise<void> => {
    // Keys travel to hosted providers, so they need TLS; only self-hosted
    // Ollama may use plain http (the server enforces the same rule).
    if (body.baseUrl && provider !== "ollama" && !body.baseUrl.startsWith("https://")) {
      throw new Error("The base URL must start with https://");
    }
    await apiFetch(`/api/admin/platform/providers/${enc(provider)}`, {
      method: "PUT",
      body: upsertPlatformProviderRequestSchema.parse(body),
      parseJson: false,
    });
  },

  deleteProvider: async (provider: PlatformProviderId): Promise<void> => {
    await apiFetch(`/api/admin/platform/providers/${enc(provider)}`, { method: "DELETE", parseJson: false });
  },

  testProvider: (provider: PlatformProviderId): Promise<TestPlatformProviderResponse> =>
    apiFetch(
      `/api/admin/platform/providers/${enc(provider)}/test`,
      { method: "POST" },
      testPlatformProviderResponseSchema,
    ),

  /** Ollama only: add every model the server reports as a free model. */
  importOllamaModels: (): Promise<{ added: string[]; total: number }> =>
    apiFetch("/api/admin/platform/providers/ollama/import", { method: "POST" }),

  // ── models ─────────────────────────────────────────────────
  listModels: (): Promise<ListPlatformModelsResponse> =>
    apiFetch("/api/admin/platform/models", {}, listPlatformModelsResponseSchema),

  createModel: async (body: UpsertPlatformModelRequest): Promise<void> => {
    await apiFetch("/api/admin/platform/models", {
      method: "POST",
      body: upsertPlatformModelRequestSchema.parse(body),
      parseJson: false,
    });
  },

  /** Model ids contain slashes ("deepseek/deepseek-v4.1-flash"), so the id is URL-encoded. */
  updateModel: async (id: string, patch: PatchPlatformModelRequest): Promise<void> => {
    await apiFetch(`/api/admin/platform/models/${enc(id)}`, {
      method: "PATCH",
      body: patchPlatformModelRequestSchema.parse(patch),
      parseJson: false,
    });
  },

  deleteModel: async (id: string): Promise<void> => {
    await apiFetch(`/api/admin/platform/models/${enc(id)}`, { method: "DELETE", parseJson: false });
  },

  // ── settings ───────────────────────────────────────────────
  getSettings: (): Promise<PlatformSettings> =>
    apiFetch("/api/admin/platform/settings", {}, settingsResponseSchema),

  updateSettings: async (patch: UpdatePlatformSettingsRequest): Promise<void> => {
    await apiFetch("/api/admin/platform/settings", {
      method: "PUT",
      body: updatePlatformSettingsRequestSchema.parse(patch),
      parseJson: false,
    });
  },

  // ── users ──────────────────────────────────────────────────
  listUsers: (params: { q?: string; cursor?: string | null } = {}): Promise<ListAdminUsersResponse> =>
    apiFetch(
      "/api/admin/users",
      { query: { q: params.q?.trim() || undefined, cursor: params.cursor ?? undefined } },
      listAdminUsersResponseSchema,
    ),

  updateUser: async (id: string, body: UpdateAdminUserRequest): Promise<void> => {
    await apiFetch(`/api/admin/users/${enc(id)}`, {
      method: "PATCH",
      body: updateAdminUserRequestSchema.parse(body),
      parseJson: false,
    });
  },
};
