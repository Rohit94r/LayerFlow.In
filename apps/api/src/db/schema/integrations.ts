import { jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { idColumn, timestamps } from "./_helpers";
import { workspaces } from "./tenancy";

/**
 * Read-only GitHub access for cloud agents (PRODUCT-V1 §2 "GitHub
 * integration", P1): one fine-grained personal access token per workspace.
 *
 * The token is AES-256-GCM encrypted with the provider-key KEK
 * (services/crypto.ts) and never leaves the server: the API returns the
 * login, a 4-character hint and the permissions measured when it was saved.
 */
export const githubIntegrations = pgTable(
  "github_integrations",
  {
    id: idColumn("ghi"),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    tokenCiphertext: text("token_ciphertext").notNull(),
    /** Last 4 characters, for display only. */
    tokenHint: text("token_hint").notNull(),
    /** GitHub login the token authenticates as (GET /user). */
    login: text("login").notNull(),
    /**
     * What the token could read when it was saved, measured against the test
     * repository: { metadata, contents, issues, pull_requests, actions,
     * dependabot_alerts } → true/false. Fine-grained tokens report no scopes
     * header, so this is the only honest answer to "what can it see".
     */
    permissions: jsonb("permissions").$type<Record<string, boolean>>().notNull().default({}),
    /** owner/name the token was tested against. */
    testedRepo: text("tested_repo"),
    /** From GitHub's `github-authentication-token-expiration` header, when sent. */
    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }).notNull().defaultNow(),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("github_integrations_workspace_uq").on(t.workspaceId)],
);

export type GithubIntegrationRow = typeof githubIntegrations.$inferSelect;
