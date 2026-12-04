import { and, eq } from "drizzle-orm";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { agents } from "../../db/schema/agents";
import { githubIntegrations, type GithubIntegrationRow } from "../../db/schema/integrations";
import { projects } from "../../db/schema/workspace";
import { AppError } from "../../middleware/app-error";
import { safeRequest } from "../agents/ssrf";
import { decryptSecret, encryptSecret } from "../crypto";

/**
 * Read-only GitHub for cloud agents (PRODUCT-V1 §2, P1; decision D1).
 *
 * One fine-grained personal access token per workspace, saved by an owner or
 * admin, encrypted at rest with the provider-key KEK, and never returned or
 * logged. Every call goes to api.github.com only, through the SSRF guard,
 * with a timeout, a response cap and rate-limit handling.
 *
 * Agents never name a repository: a tool reads the one repository bound to
 * the agent's project (`projects.github_repo`), resolved server-side from the
 * run's workspace and agent ids.
 */

export const GITHUB_API_HOST = "api.github.com";
const GITHUB_API = `https://${GITHUB_API_HOST}`;
export const GITHUB_TIMEOUT_MS = 10_000;
/** Cap on any one GitHub API response body. */
export const GITHUB_MAX_RESPONSE_BYTES = 1_000_000;

/**
 * The fine-grained token permissions the founder creates, all read-only.
 * Shown in Settings and measured on save; nothing here can write.
 */
export const GITHUB_TOKEN_PERMISSIONS = [
  { key: "metadata", label: "Metadata: Read-only (required)" },
  { key: "contents", label: "Contents: Read-only" },
  { key: "issues", label: "Issues: Read-only" },
  { key: "pull_requests", label: "Pull requests: Read-only" },
  { key: "actions", label: "Actions: Read-only" },
  { key: "dependabot_alerts", label: "Dependabot alerts: Read-only" },
] as const;

export type GithubPermissionKey = (typeof GITHUB_TOKEN_PERMISSIONS)[number]["key"];

/** Fine-grained PATs only: they can be limited to read-only on chosen repos. */
const FINE_GRAINED_TOKEN = /^github_pat_[A-Za-z0-9_]{20,255}$/;
/** owner/name as GitHub allows them. */
const REPO_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export type GithubErrorCode =
  | "github_not_connected"
  | "github_unauthorized"
  | "github_forbidden"
  | "github_not_found"
  | "github_rate_limited"
  | "github_unavailable";

/** A GitHub call that did not succeed. The message never contains the token. */
export class GithubError extends Error {
  override name = "GithubError";
  constructor(
    readonly code: GithubErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface RepoRef {
  owner: string;
  name: string;
  fullName: string;
}

export function parseRepo(value: string): RepoRef | null {
  const trimmed = value.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!REPO_NAME.test(trimmed)) return null;
  const [owner, name] = trimmed.split("/") as [string, string];
  if (name === "." || name === "..") return null;
  return { owner, name, fullName: `${owner}/${name}` };
}

function tokenHint(token: string): string {
  return token.slice(-4);
}

/**
 * One GET (or the given path) against api.github.com. `path` is a path on the
 * API host, never a URL: a value with a scheme or host is refused, so nothing
 * an agent or a user types can send the token somewhere else.
 */
export async function githubGet<T = unknown>(
  token: string,
  path: string,
  query: Record<string, string | number | undefined> = {},
): Promise<{ data: T; headers: Headers }> {
  if (!path.startsWith("/") || path.startsWith("//") || /[\s\\]/.test(path) || path.includes("://")) {
    throw new GithubError("github_not_found", "Invalid GitHub API path.");
  }
  const url = new URL(path, GITHUB_API);
  if (url.hostname !== GITHUB_API_HOST) throw new GithubError("github_not_found", "Invalid GitHub API path.");
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
  }

  const res = await safeRequest(url.href, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "LayerFlow-Agent",
    },
    allowedHosts: [GITHUB_API_HOST],
    timeoutMs: GITHUB_TIMEOUT_MS,
    maxBytes: GITHUB_MAX_RESPONSE_BYTES,
  });

  if (!res.ok) {
    // Transport failure, timeout or cap. The message comes from the guard and
    // names the host at most, never the Authorization header.
    logger.warn({ path: url.pathname, err: res.error }, "github request failed");
    throw new GithubError("github_unavailable", `GitHub request failed: ${res.error}`, res.status);
  }

  if (res.status >= 200 && res.status < 300) {
    try {
      return { data: (res.body ? JSON.parse(res.body) : null) as T, headers: res.headers };
    } catch {
      throw new GithubError("github_unavailable", "GitHub returned a response that is not JSON.", res.status);
    }
  }

  const remaining = res.headers.get("x-ratelimit-remaining");
  const retryAfter = res.headers.get("retry-after");
  if (res.status === 429 || ((res.status === 403 || res.status === 429) && (remaining === "0" || retryAfter))) {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const when = Number.isFinite(reset) && reset > 0
      ? new Date(reset * 1000).toISOString().slice(11, 16) + " UTC"
      : retryAfter
        ? `${retryAfter}s`
        : "shortly";
    throw new GithubError("github_rate_limited", `GitHub rate limit reached; it resets at ${when}. Try again after that.`, res.status);
  }
  if (res.status === 401) {
    throw new GithubError("github_unauthorized", "GitHub rejected the token (expired or revoked). Reconnect it in Settings → GitHub.", 401);
  }
  if (res.status === 404) throw new GithubError("github_not_found", "Not found, or the token cannot see it.", 404);
  if (res.status === 403) {
    throw new GithubError("github_forbidden", "The token does not have read access to this resource.", 403);
  }
  if (res.status === 409) {
    throw new GithubError("github_not_found", "The repository is empty.", 409);
  }
  throw new GithubError("github_unavailable", `GitHub answered HTTP ${res.status}.`, res.status);
}

// ── Token storage ────────────────────────────────────────────────────────

export interface GithubStatus {
  connected: boolean;
  login: string | null;
  tokenHint: string | null;
  permissions: Record<string, boolean>;
  testedRepo: string | null;
  tokenExpiresAt: string | null;
  lastValidatedAt: string | null;
}

function toStatus(row: GithubIntegrationRow | null | undefined): GithubStatus {
  if (!row) {
    return {
      connected: false,
      login: null,
      tokenHint: null,
      permissions: {},
      testedRepo: null,
      tokenExpiresAt: null,
      lastValidatedAt: null,
    };
  }
  return {
    connected: true,
    login: row.login,
    tokenHint: row.tokenHint,
    permissions: row.permissions ?? {},
    testedRepo: row.testedRepo ?? null,
    tokenExpiresAt: row.tokenExpiresAt?.toISOString() ?? null,
    lastValidatedAt: row.lastValidatedAt.toISOString(),
  };
}

export async function getGithubStatus(workspaceId: string): Promise<GithubStatus> {
  const row = await db.query.githubIntegrations.findFirst({
    where: eq(githubIntegrations.workspaceId, workspaceId),
  });
  return toStatus(row);
}

/** 200 → true; 403/404/410 → false. Rate limits and outages still throw. */
async function canRead(token: string, path: string, query: Record<string, string | number> = {}): Promise<boolean> {
  try {
    await githubGet(token, path, query);
    return true;
  } catch (err) {
    if (err instanceof GithubError && (err.code === "github_forbidden" || err.code === "github_not_found")) {
      // 409 (empty repository) means the read was allowed.
      return err.status === 409;
    }
    throw err;
  }
}

/** Measure what the token can read on `repo`. Metadata is required. */
async function probePermissions(token: string, repo: RepoRef): Promise<Record<GithubPermissionKey, boolean>> {
  const base = `/repos/${repo.owner}/${repo.name}`;
  const [contents, issues, pullRequests, actions, dependabot] = await Promise.all([
    canRead(token, `${base}/commits`, { per_page: 1 }),
    canRead(token, `${base}/issues`, { per_page: 1 }),
    canRead(token, `${base}/pulls`, { per_page: 1 }),
    canRead(token, `${base}/actions/runs`, { per_page: 1 }),
    canRead(token, `${base}/dependabot/alerts`, { per_page: 1 }),
  ]);
  return {
    metadata: true,
    contents,
    issues,
    pull_requests: pullRequests,
    actions,
    dependabot_alerts: dependabot,
  };
}

function asAppError(err: unknown): never {
  if (err instanceof GithubError) {
    const status = err.code === "github_rate_limited" ? 429 : err.code === "github_unavailable" ? 502 : 400;
    throw new AppError(status, err.code, err.message);
  }
  throw err;
}

/**
 * Validate and store a workspace's token. GET /user proves it works and names
 * the account; a test repository (given, or the first one the token can see)
 * proves it can read a repository and measures which read permissions it has.
 * The plaintext is encrypted before it is written and is not returned.
 */
export async function saveGithubToken(
  workspaceId: string,
  userId: string | undefined,
  input: { token: string; testRepo?: string | null },
): Promise<GithubStatus> {
  const token = input.token.trim();
  if (!FINE_GRAINED_TOKEN.test(token)) {
    throw new AppError(
      400,
      "github_token_not_fine_grained",
      "Use a fine-grained personal access token (it starts with github_pat_) with read-only repository permissions.",
    );
  }
  let testRepo: RepoRef | null = null;
  if (input.testRepo) {
    testRepo = parseRepo(input.testRepo);
    if (!testRepo) throw new AppError(400, "invalid_repo", 'Repository must look like "owner/name".');
  }

  try {
    const { data: user, headers } = await githubGet<{ login?: string }>(token, "/user");
    if (!user?.login) throw new AppError(400, "github_unauthorized", "GitHub did not return an account for this token.");

    if (!testRepo) {
      const { data: repos } = await githubGet<Array<{ full_name?: string }>>(token, "/user/repos", {
        per_page: 1,
        sort: "updated",
      });
      const first = Array.isArray(repos) ? repos[0]?.full_name : undefined;
      testRepo = first ? parseRepo(first) : null;
      if (!testRepo) {
        throw new AppError(
          400,
          "github_no_repo_access",
          "The token cannot see any repository. Give it read access to at least one repository.",
        );
      }
    }

    try {
      await githubGet(token, `/repos/${testRepo.owner}/${testRepo.name}`);
    } catch (err) {
      if (err instanceof GithubError && (err.code === "github_not_found" || err.code === "github_forbidden")) {
        throw new AppError(400, "github_repo_unreachable", `The token cannot read ${testRepo.fullName}.`);
      }
      throw err;
    }
    const permissions = await probePermissions(token, testRepo);

    const expiresHeader = headers.get("github-authentication-token-expiration");
    const expires = expiresHeader ? new Date(expiresHeader) : null;
    const values = {
      tokenCiphertext: encryptSecret(token),
      tokenHint: tokenHint(token),
      login: user.login,
      permissions,
      testedRepo: testRepo.fullName,
      tokenExpiresAt: expires && !Number.isNaN(expires.getTime()) ? expires : null,
      lastValidatedAt: new Date(),
      createdByUserId: userId ?? null,
    };
    const [row] = await db
      .insert(githubIntegrations)
      .values({ workspaceId, ...values })
      .onConflictDoUpdate({ target: githubIntegrations.workspaceId, set: values })
      .returning();
    logger.info({ workspaceId, login: user.login, repo: testRepo.fullName }, "github token saved");
    return toStatus(row);
  } catch (err) {
    return asAppError(err);
  }
}

export async function deleteGithubToken(workspaceId: string): Promise<boolean> {
  const rows = await db
    .delete(githubIntegrations)
    .where(eq(githubIntegrations.workspaceId, workspaceId))
    .returning({ id: githubIntegrations.id });
  return rows.length > 0;
}

/** The decrypted token for a workspace, or null. Server-side use only. */
export async function getWorkspaceGithubToken(workspaceId: string): Promise<string | null> {
  const row = await db.query.githubIntegrations.findFirst({
    where: eq(githubIntegrations.workspaceId, workspaceId),
    columns: { tokenCiphertext: true },
  });
  if (!row) return null;
  try {
    return decryptSecret(row.tokenCiphertext);
  } catch (err) {
    logger.error({ workspaceId, err: err instanceof Error ? err.message : String(err) }, "github token could not be decrypted");
    return null;
  }
}

async function requireToken(workspaceId: string): Promise<string> {
  const token = await getWorkspaceGithubToken(workspaceId);
  if (!token) {
    throw new AppError(409, "github_not_connected", "Connect a GitHub token in Settings → GitHub first.");
  }
  return token;
}

/** Repositories the workspace token can see, for the repo picker. */
export async function listAccessibleRepos(
  workspaceId: string,
): Promise<Array<{ fullName: string; defaultBranch: string | null; private: boolean }>> {
  const token = await requireToken(workspaceId);
  try {
    const { data } = await githubGet<Array<{ full_name?: string; default_branch?: string; private?: boolean }>>(
      token,
      "/user/repos",
      { per_page: 100, sort: "updated" },
    );
    return (Array.isArray(data) ? data : [])
      .filter((r) => typeof r.full_name === "string")
      .map((r) => ({ fullName: r.full_name!, defaultBranch: r.default_branch ?? null, private: Boolean(r.private) }));
  } catch (err) {
    return asAppError(err);
  }
}

// ── Project ↔ repository binding ─────────────────────────────────────────

export async function getProjectGithubRepo(
  workspaceId: string,
  projectId: string,
): Promise<{ projectId: string; githubRepo: string | null; defaultBranch: string | null }> {
  const row = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)),
    columns: { id: true, githubRepo: true, defaultBranch: true },
  });
  if (!row) throw new AppError(404, "project_not_found", "Project not found");
  return { projectId: row.id, githubRepo: row.githubRepo ?? null, defaultBranch: row.defaultBranch ?? null };
}

/**
 * Bind a project to one repository (or unbind with null). The workspace token
 * must be able to read it; its default branch is recorded unless given.
 */
export async function setProjectGithubRepo(
  workspaceId: string,
  projectId: string,
  input: { repo: string | null; defaultBranch?: string | null },
): Promise<{ projectId: string; githubRepo: string | null; defaultBranch: string | null }> {
  await getProjectGithubRepo(workspaceId, projectId); // 404 for another workspace's project

  let githubRepo: string | null = null;
  let defaultBranch: string | null = null;
  if (input.repo) {
    const repo = parseRepo(input.repo);
    if (!repo) throw new AppError(400, "invalid_repo", 'Repository must look like "owner/name".');
    const token = await requireToken(workspaceId);
    try {
      const { data } = await githubGet<{ full_name?: string; default_branch?: string }>(
        token,
        `/repos/${repo.owner}/${repo.name}`,
      );
      githubRepo = data?.full_name ?? repo.fullName;
      defaultBranch = input.defaultBranch?.trim() || data?.default_branch || null;
    } catch (err) {
      if (err instanceof GithubError && (err.code === "github_not_found" || err.code === "github_forbidden")) {
        throw new AppError(400, "github_repo_unreachable", `The workspace token cannot read ${repo.fullName}.`);
      }
      return asAppError(err);
    }
    if (defaultBranch && !/^[A-Za-z0-9._/-]{1,200}$/.test(defaultBranch)) {
      throw new AppError(400, "invalid_branch", "That branch name is not valid.");
    }
  }

  const [row] = await db
    .update(projects)
    .set({ githubRepo, defaultBranch })
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)))
    .returning({ id: projects.id, githubRepo: projects.githubRepo, defaultBranch: projects.defaultBranch });
  return { projectId: row!.id, githubRepo: row!.githubRepo ?? null, defaultBranch: row!.defaultBranch ?? null };
}

// ── Agent scope ──────────────────────────────────────────────────────────

export interface AgentRepoScope {
  token: string;
  repo: RepoRef;
  defaultBranch: string | null;
}

/**
 * The repository a running agent may read, resolved from the run's own
 * workspace and agent ids: agent (in this workspace) → its project (in this
 * workspace) → the project's bound repository, plus that workspace's token.
 * Throws a GithubError with a message the model can relay.
 */
export async function resolveAgentRepo(ctx: { workspaceId: string; agentId: string }): Promise<AgentRepoScope> {
  const agent = await db.query.agents.findFirst({
    where: and(eq(agents.id, ctx.agentId), eq(agents.workspaceId, ctx.workspaceId)),
    columns: { projectId: true },
  });
  if (!agent) throw new GithubError("github_not_found", "Agent not found in this workspace.");
  if (!agent.projectId) {
    throw new GithubError(
      "github_not_connected",
      "This agent is not attached to a project, so it has no GitHub repository. Attach it to a project with a bound repository.",
    );
  }
  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, agent.projectId), eq(projects.workspaceId, ctx.workspaceId)),
    columns: { githubRepo: true, defaultBranch: true },
  });
  const repo = project?.githubRepo ? parseRepo(project.githubRepo) : null;
  if (!repo) {
    throw new GithubError(
      "github_not_connected",
      "This agent's project has no GitHub repository bound. Bind one on the agent or project page.",
    );
  }
  const token = await getWorkspaceGithubToken(ctx.workspaceId);
  if (!token) {
    throw new GithubError("github_not_connected", "GitHub is not connected for this workspace. Connect a token in Settings → GitHub.");
  }
  return { token, repo, defaultBranch: project?.defaultBranch ?? null };
}
