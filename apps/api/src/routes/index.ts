import type { Hono } from "hono";
import { gatewayRouter } from "../gateway/router";
import type { AppEnv } from "../types";
import { mcpRouter } from "../mcp/server";
import { mcpClientRouter } from "./mcp/servers";
import { agentResultsRouter } from "./agents/results";
import { rateLimit } from "../middleware/rate-limit";
import { clientIp } from "../middleware/client-ip";
import { budgetsRouter } from "./budgets/budgets";
import { historyRouter } from "./history/history";
import { savingsRouter, usageRouter } from "./budgets/usage";
import { promptCloneRouter } from "./prompts/clone";
import { reportsRouter } from "./report/report";
import { profilesRouter } from "./profiles";
import { filesRouter } from "./files/files";
import { intelligenceRouter } from "./intelligence/intelligence";
import { routingRulesRouter } from "./intelligence/routing-rules";
import { settingsRouter } from "./intelligence/settings";
import { apiKeysRouter } from "./keys/api-keys";
import { providerKeysRouter } from "./keys/provider-keys";
import { memoryRouter } from "./memory/memories";
import { notificationsRouter } from "./notifications/notifications";
import { promptsRouter } from "./prompts/prompts";
import { rescueRouter } from "./rescue/rescue";
import { improveRouter } from "./improve/improve";
import { agentsRouter } from "./agents/agents";
import { builderRouter } from "./agents/builder";
import { chatRouter } from "./chat/chat";
import { modelsRouter } from "./models/models";
import { runsRouter } from "./runs/runs";
import { searchRouter, similarRouter } from "./search/search";
import { sessionsRouter } from "./sessions/sessions";
import { billingRouter } from "./billing/billing";
import { accountRouter } from "./account/account";
import { activityRouter } from "./workspace/activity";
import { domainsRouter } from "./workspace/domains";
import { foldersRouter } from "./workspace/folders";
import { projectsRouter } from "./workspace/projects";
import { githubIntegrationRouter, projectGithubRepoRouter } from "./integrations/github";
import { workspacesRouter } from "./workspace/workspaces";
import { syncRouter } from "./sync/sync";
import { projectTasksRouter, tasksRouter } from "./tasks/tasks";
import { projectIndexRouter } from "./repo-index/repo-index";
import { terminalRouter } from "./terminal/terminal";
import { terminalGenerateRouter } from "./terminal/generate";
import { terminalPatchesRouter } from "./terminal/patches";
import { teamRouter } from "./team/team";
import { adminRouter } from "./admin/analytics";
import { adminSecurityRouter } from "./admin/security";
import { adminPlatformRouter } from "./admin/platform";
import { adminMeRouter, adminUsersRouter } from "./admin/users";
import { refuseSuspended } from "../middleware/suspended";
import { requireFeature } from "../middleware/feature-flag";
import { wsRouter } from "./ws/ws";
import { deviceAuthRouter } from "./auth/device";
import { waitlistRouter } from "./waitlist/waitlist";
import { telemetryRouter } from "./telemetry/telemetry";
import { adminTelemetryRouter } from "./admin/telemetry";
import { jobsRouter } from "./jobs/jobs";
import { orchestrationRouter } from "./jobs/orchestration";
import { businessRouter } from "./business/business";
import { approvalsRouter } from "./jobs/approvals";
// V1 CTX
import { jobsReadRouter } from "./jobs/jobs";

/**
 * Route registration. Add new feature routers here:
 */
export function registerRoutes(app: Hono<AppEnv>): void {
  // V1 GW: suspended accounts get 403 on every route below (Better Auth's
  // /api/auth/* is answered earlier, so sign-in/out still work).
  app.use("/api/*", refuseSuspended);
  // Flood guard in front of key checks: one client IP cannot hammer the
  // gateway (or guess keys) faster than this, whatever keys it holds. Skipped
  // when the proxy did not say who the client is, so users are never lumped
  // into one shared bucket.
  app.use(
    "/v1/*",
    rateLimit({
      requestsPerMinute: 300,
      scope: "gateway-ip",
      keyFn: (c) => {
        const ip = clientIp(c);
        return ip === "unknown" ? "" : ip;
      },
    }),
  );
  app.use("/v1/*", refuseSuspended);
  // Deferred features (PRODUCT-V1 §2): 404 unless FEATURE_TEAM /
  // FEATURE_PROMPT_LIBRARY is on. Data stays; a pending invitation can still
  // be accepted so existing invitees keep their way in.
  const teamGate = requireFeature("FEATURE_TEAM", {
    keepOpen: [{ method: "POST", path: "/api/team/invitations/accept" }],
  });
  app.use("/api/team", teamGate);
  app.use("/api/team/*", teamGate);
  const promptsGate = requireFeature("FEATURE_PROMPT_LIBRARY");
  app.use("/api/prompts", promptsGate);
  app.use("/api/prompts/*", promptsGate);
  // /api/admin/me is session-only: mounted before the admin-guarded routers.
  app.route("/api/admin", adminMeRouter);
  app.route("/api/admin", adminRouter);
  app.route("/api/admin", adminSecurityRouter);
  app.route("/api/admin", adminUsersRouter);
  app.route("/api/admin", adminTelemetryRouter);
  app.route("/api/telemetry", telemetryRouter);
  app.route("/api/admin/platform", adminPlatformRouter);
  app.route("/api/waitlist", waitlistRouter);
  // V1 CTX: job reads accept `lf_live_` keys. Must come before every other
  // /api/jobs router, whose bare session guard would refuse the key first.
  app.route("/api/jobs", jobsReadRouter);
  // Registered BEFORE jobsRouter, and before its siblings, so the literal
  // "/active" and "/approvals" segments are matched before ":jobId" can
  // swallow them. Hono matches in registration order.
  app.route("/api/jobs", orchestrationRouter);
  app.route("/api/jobs", approvalsRouter);
  app.route("/api/jobs", jobsRouter);
  // Business agents. Mounted on /api so the routes carry their own full path
  // (/api/seo/*, /api/blueprints) — a bare "/api/business" prefix would force
  // every caller to know the internal folder layout.
  app.route("/api", businessRouter);
  app.route("/api/report", reportsRouter);
  app.route("/api/mcp", mcpRouter);
  app.route("/api/v1/mcp", mcpClientRouter);
  app.route("/api/agents", agentResultsRouter);
  app.route("/api/workspaces", workspacesRouter);
  app.route("/api/domains", domainsRouter);
  // V1 tasks: /api/projects/:id/tasks lives beside the projects router.
  app.route("/api/projects", projectTasksRouter);
  // V1 repo index: /api/projects/:id/index/*.
  app.route("/api/projects", projectIndexRouter);
  app.route("/api/projects", projectsRouter);
  app.route("/api/tasks", tasksRouter);
  // V1 read-only GitHub: /api/integrations/github and /api/projects/:id/github-repo.
  app.route("/api/projects", projectGithubRepoRouter);
  app.route("/api/integrations/github", githubIntegrationRouter);
  app.route("/api/folders", foldersRouter);
  app.route("/api/activity", activityRouter);
  app.route("/api/history", historyRouter);
  app.route("/api/prompts", promptsRouter);
  app.route("/api/prompts", promptCloneRouter);
  app.route("/api/sessions", sessionsRouter);
  app.route("/api/files", filesRouter);
  app.route("/api/runs", runsRouter);
  app.route("/api/billing", billingRouter);
  app.route("/api/account", accountRouter);
  app.route("/api/intelligence", intelligenceRouter);
  app.route("/api/workspace/settings", settingsRouter);
  app.route("/api/routing-rules", routingRulesRouter);
  app.route("/api/budgets", budgetsRouter);
  app.route("/api/usage", usageRouter);
  app.route("/api/savings", savingsRouter);
  app.route("/api/keys", apiKeysRouter);
  app.route("/api/provider-keys", providerKeysRouter);
  app.route("/v1", gatewayRouter);
  app.route("/api/v1/sync", syncRouter);
  app.route("/api/v1/terminal", terminalRouter);
  app.route("/api/v1/terminal", terminalGenerateRouter);
  app.route("/api/v1/terminal", terminalPatchesRouter);
  app.route("/api/v1/auth", deviceAuthRouter);
  app.route("/api/memory", memoryRouter);
  app.route("/api/search", searchRouter);
  app.route("/api/similar", similarRouter);
  app.route("/api/rescue", rescueRouter);
  app.route("/api/improve", improveRouter);
  app.route("/api/agents", agentsRouter);
  app.route("/api/agents/builder", builderRouter);
  app.route("/api/models", modelsRouter);
  app.route("/api/chat", chatRouter);
  app.route("/api/profiles", profilesRouter);
  app.route("/api/notifications", notificationsRouter);
  app.route("/api/team", teamRouter);
  app.route("/api/ws", wsRouter);
}
