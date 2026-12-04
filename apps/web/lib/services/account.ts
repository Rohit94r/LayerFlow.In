// Account export and deletion (PRODUCT-V1 §5.1). Browser-side calls.

import { z } from "zod";
import { apiFetch } from "@/lib/api/client";

const deleteResponseSchema = z.object({ deleted: z.literal(true), deletedWorkspaces: z.number() });

export const accountService = {
  /** GET /api/account/export — the user's own data as JSON. */
  async exportData(): Promise<unknown> {
    return apiFetch<unknown>("/api/account/export");
  },

  /**
   * DELETE /api/account — `confirm` must be the account email. Fails with
   * `reauthentication_required` (sign in again), `subscription_active`
   * (cancel first) or `workspace_has_members`.
   */
  async deleteAccount(confirm: string): Promise<z.infer<typeof deleteResponseSchema>> {
    return apiFetch("/api/account", { method: "DELETE", body: { confirm } }, deleteResponseSchema);
  },
};
