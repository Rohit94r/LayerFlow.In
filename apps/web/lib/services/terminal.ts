import { z } from "zod";
import { apiFetch } from "@/lib/api/client";
import {
  applyTerminalPatchResponseSchema,
  generatePatchRequestSchema,
  generatePatchResponseSchema,
  getTerminalPatchResponseSchema,
  listDeviceFilesResponseSchema,
  listTerminalPatchesResponseSchema,
  readDeviceFilesResponseSchema,
  updateTerminalPatchResponseSchema,
  type ApplyTerminalPatchRequest,
  type ApplyTerminalPatchResponse,
  type GeneratePatchRequest,
  type GeneratePatchResponse,
  type GetTerminalPatchResponse,
  type ListDeviceFilesResponse,
  type ListTerminalPatchesResponse,
  type ReadDeviceFilesResponse,
  type UpdateTerminalPatchRequest,
  type UpdateTerminalPatchResponse,
} from "@layerflow/contracts";

export const deviceCommandSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  user_id: z.string().nullable(),
  device_id: z.string().nullable(),
  command: z.string(),
  cwd: z.string().nullable(),
  status: z.enum(["pending", "running", "succeeded", "failed", "cancelled"]),
  exit_code: z.number().nullable(),
  output: z.string(),
  error_message: z.string().nullable(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type DeviceCommand = z.infer<typeof deviceCommandSchema>;

const listCommandsSchema = z.object({
  commands: z.array(deviceCommandSchema),
});

const syncDeviceSchema = z.object({
  id: z.string(),
  device_id: z.string(),
  name: z.string().nullable(),
  last_seen_at: z.string(),
  created_at: z.string(),
});
export type SyncDevice = z.infer<typeof syncDeviceSchema>;

const listDevicesSchema = z.object({
  devices: z.array(syncDeviceSchema),
});

export const terminalService = {
  listCommands: async (opts: { limit?: number } = {}) =>
    apiFetch(
      "/api/v1/terminal/commands",
      { query: { limit: opts.limit } },
      listCommandsSchema,
    ),

  /** Poll a single command's live status + accumulated output. */
  getCommand: async (id: string) =>
    apiFetch(
      `/api/v1/terminal/commands/${id}`,
      {},
      z.object({ command: deviceCommandSchema }),
    ),

  createCommand: async (input: { command: string; device_id?: string | null; cwd?: string | null }) =>
    apiFetch(
      "/api/v1/terminal/commands",
      {
        method: "POST",
        body: {
          command: input.command,
          device_id: input.device_id ?? null,
          ...(input.cwd ? { cwd: input.cwd } : {}),
        },
      },
      z.object({ command: deviceCommandSchema }),
    ),

  cancelCommand: async (id: string) =>
    apiFetch(
      `/api/v1/terminal/commands/${id}/cancel`,
      { method: "POST" },
      z.object({ command: deviceCommandSchema }),
    ),

  /** Registered `lf` CLI devices (for the device picker + online status). */
  listDevices: async () =>
    apiFetch("/api/v1/sync/devices", {}, listDevicesSchema),

  /**
   * AI patch generation — turns an instruction into a reviewable git diff.
   *
   * The response carries `savedPatchId`: generation persists before it
   * returns, so the diff outlives the tab that asked for it. That is what makes
   * "generate on my phone, apply when I get home" possible at all.
   */
  generate: async (input: GeneratePatchRequest): Promise<GeneratePatchResponse> =>
    apiFetch<GeneratePatchResponse>(
      "/api/v1/terminal/generate",
      { method: "POST", body: generatePatchRequestSchema.parse(input) },
      generatePatchResponseSchema,
    ),

  // ── Saved patches ────────────────────────────────────────────────
  // The durable side of Generate. List responses omit the diff body; fetch the
  // single patch when you actually need to read or apply it.

  /** GET /api/v1/terminal/patches — newest first, diff bodies omitted. */
  listPatches: async (opts: { state?: string; limit?: number } = {}) =>
    apiFetch<ListTerminalPatchesResponse>(
      "/api/v1/terminal/patches",
      { query: opts },
      listTerminalPatchesResponseSchema,
    ),

  /** GET /api/v1/terminal/patches/:id — the one read that includes the diff. */
  getPatch: async (id: string) =>
    apiFetch<GetTerminalPatchResponse>(
      `/api/v1/terminal/patches/${id}`,
      {},
      getTerminalPatchResponseSchema,
    ),

  /** PATCH /api/v1/terminal/patches/:id — rename, or discard. */
  updatePatch: async (id: string, body: UpdateTerminalPatchRequest) =>
    apiFetch<UpdateTerminalPatchResponse>(
      `/api/v1/terminal/patches/${id}`,
      { method: "PATCH", body },
      updateTerminalPatchResponseSchema,
    ),

  /**
   * POST /api/v1/terminal/patches/:id/apply
   *
   * The command is built server-side, where the shell-quoting rules live, and
   * comes back as an id to poll like any other terminal command.
   *
   * `push` defaults to false: applying leaves the change on the branch for a
   * human to look at. Pushing puts it on a remote, and that should be the
   * deliberate second click, not the default.
   */
  applyPatch: async (
    id: string,
    input: Omit<ApplyTerminalPatchRequest, "push"> & { push?: boolean } = {},
  ) =>
    apiFetch<ApplyTerminalPatchResponse>(
      `/api/v1/terminal/patches/${id}/apply`,
      { method: "POST", body: { push: false, ...input } },
      applyTerminalPatchResponseSchema,
    ),

  // ── Reading the real project ─────────────────────────────────────

  /**
   * GET /api/v1/terminal/files — list repo files on a device.
   *
   * So the user picks context instead of typing paths from memory on a phone.
   * Returns a `deviceError` rather than throwing when no daemon is up: "no
   * device" is a normal state for this feature, not an exception.
   */
  listFiles: async (opts: { deviceId?: string; cwd?: string } = {}) =>
    apiFetch<ListDeviceFilesResponse>(
      "/api/v1/terminal/files",
      { query: { device_id: opts.deviceId, cwd: opts.cwd } },
      listDeviceFilesResponseSchema,
    ),

  /**
   * POST /api/v1/terminal/read-files — read files off a device.
   *
   * The wait happens server-side so this is one request. On a phone connection
   * a client-side poll loop would leave an orphaned command behind every time
   * the tab got backgrounded.
   */
  readFiles: async (input: {
    paths: string[];
    deviceId?: string;
    cwd?: string;
  }): Promise<ReadDeviceFilesResponse> =>
    apiFetch<ReadDeviceFilesResponse>(
      "/api/v1/terminal/read-files",
      { method: "POST", body: input },
      readDeviceFilesResponseSchema,
    ),
};
