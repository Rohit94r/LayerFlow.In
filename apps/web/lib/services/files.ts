import {
  completeUploadResponseSchema,
  createUploadUrlResponseSchema,
  listFilesResponseSchema,
  reindexFileResponseSchema,
  type CompleteUploadResponse,
  type CreateUploadUrlResponse,
  type ListFilesResponse,
  type ReindexFileResponse,
} from "@layerflow/contracts";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";

/**
 * Files service — workspace file list + RAG re-index + delete + upload.
 */
export const filesService = {
  /** GET /api/files — files with RAG status and chunk counts (RSC-safe). */
  list: async (): Promise<ListFilesResponse> => {
    const headers = await getServerCookieHeader();
    return apiFetch<ListFilesResponse>(
      "/api/files",
      { ...(headers.Cookie ? { headers } : {}) },
      listFilesResponseSchema,
    );
  },

  /** POST /api/files/:id/reindex — rebuild RAG chunks from current bytes. */
  reindex: async (fileId: string): Promise<ReindexFileResponse> =>
    apiFetch<ReindexFileResponse>(
      `/api/files/${fileId}/reindex`,
      { method: "POST" },
      reindexFileResponseSchema,
    ),

  /** DELETE /api/files/:id — remove the file, its bytes and RAG chunks. */
  delete: async (fileId: string): Promise<{ ok: true }> =>
    apiFetch<{ ok: true }>(`/api/files/${fileId}`, { method: "DELETE" }),

  /**
   * Upload bytes and return the stored file.
   *
   * Three calls, not one: reserve a row, PUT the bytes at whatever URL comes
   * back (an R2 presigned URL in production, the API's own content route in
   * local dev — the client never needs to know which), then mark it complete.
   * Collapsing this into a helper matters because every caller that skips the
   * middle step ends up with a `files` row pointing at nothing: the file
   * exists in the database, is listed in the UI, and has no content.
   */
  upload: async (file: File): Promise<{ fileId: string; fileName: string }> => {
    const reserved: CreateUploadUrlResponse = await apiFetch<CreateUploadUrlResponse>(
      "/api/files/upload-url",
      {
        method: "POST",
        body: {
          fileName: file.name,
          mimeType: file.type || "application/octet-stream",
          sizeBytes: file.size,
        },
      },
      createUploadUrlResponseSchema,
    );

    const put = await fetch(reserved.uploadUrl, {
      method: reserved.method,
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
    });
    if (!put.ok) {
      throw new Error(`Could not upload ${file.name} (${put.status})`);
    }

    const completed: CompleteUploadResponse = await apiFetch<CompleteUploadResponse>(
      "/api/files/complete",
      { method: "POST", body: { fileId: reserved.file.id } },
      completeUploadResponseSchema,
    );

    return { fileId: completed.file.id, fileName: completed.file.fileName ?? file.name };
  },
};