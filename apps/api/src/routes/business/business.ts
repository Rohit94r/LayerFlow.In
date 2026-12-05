import { Hono } from "hono";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth";
import { AppError } from "../../middleware/app-error";
import { rateLimit } from "../../middleware/rate-limit";
import { auditPage } from "../../services/business/seo-audit";
import { compareSites, MAX_SITES } from "../../services/business/site-compare";
import {
  BLUEPRINTS,
  applyBlueprint,
  assertBlueprintIsAttenuated,
  findBlueprint,
} from "../../services/business/blueprints";
import { getJob } from "../../services/jobs/jobs";
import { orchestrate } from "../../services/jobs/orchestrator";
import { agentRunner } from "../../services/jobs/agent-adapter";
import type { AppEnv } from "../../types";

/**
 * BUSINESS AGENT SURFACE (Phase 5).
 *
 * Two kinds of endpoint, deliberately separate:
 *
 *   - `/api/seo/*` runs a measurement and returns the numbers. No model, no
 *     spend, deterministic. This is what an incubation panel can watch
 *     producing real output in seconds.
 *
 *   - `/api/jobs/:id/blueprint` builds a pipeline that USES those
 *     measurements, which does spend money and runs through the job budget.
 *
 * Splitting them is the point. The first answers "is it real?" and the second
 * answers "can it do work?" — and a panel does not have to take the second on
 * faith to believe the first.
 */

export const businessRouter = new Hono<AppEnv>();

/**
 * Auth is applied PER ROUTE, not with `router.use(requireAuth)`.
 *
 * This router is mounted at `/api`, and a bare `.use()` on a router applies to
 * every request that enters it. Mounting a root-authed router at the API root
 * silently put `requireAuth` in front of every other endpoint — unauthenticated
 * routes like the MCP health check started returning 401. Per-route middleware
 * keeps this router's URLs clean without leaking its guards onto its
 * neighbours.
 */

// Crawling is network work on someone else's server. Rate limit harder than a
// normal read, and never enough to look like load testing.
const seoLimit = rateLimit({ requestsPerMinute: 20, scope: "seo" });

const urlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((v) => /^https?:\/\//i.test(v), {
    message: "Must be an http:// or https:// URL",
  });

const auditRequestSchema = z.object({ url: urlSchema });

const compareRequestSchema = z.object({
  subject: urlSchema,
  competitors: z.array(urlSchema).min(1).max(MAX_SITES),
});

/**
 * Audit a single page.
 *
 * Returns measured signals and findings. Deliberately no model call: the
 * answer is the same every time for the same page, which is the property that
 * makes it evidence rather than output.
 */
businessRouter.post("/seo/audit", requireAuth, seoLimit, async (c) => {
  const body = auditRequestSchema.parse(await c.req.json());
  const audit = await auditPage(body.url);
  return c.json(audit);
});

/**
 * Compare a site against named competitors.
 *
 * Returns gaps, a priority order, and an explicit list of the questions it
 * cannot answer without a paid data provider. That last part is not
 * modesty — it is the difference between a report a customer trusts and one
 * they test once.
 */
businessRouter.post("/seo/compare", requireAuth, seoLimit, async (c) => {
  const body = compareRequestSchema.parse(await c.req.json());

  try {
    const report = await compareSites({
      subject: body.subject,
      competitors: body.competitors,
    });
    return c.json(report);
  } catch (err) {
    // A rejected batch is the caller's fault (too many sites, none given), so
    // it comes back as a 400 with the reason rather than a 500.
    throw new AppError(
      400,
      "comparison_failed",
      err instanceof Error ? err.message : "comparison failed",
    );
  }
});

/** List the pipelines on offer, so a UI never hardcodes them. */
businessRouter.get("/blueprints", requireAuth, (c) =>
  c.json({
    blueprints: BLUEPRINTS.map((b) => ({
      id: b.id,
      name: b.name,
      description: b.description,
      valueLine: b.valueLine,
      steps: b.steps.map((s) => ({
        role: s.role,
        permissions: s.permissions,
        ...(s.requiresHumanApproval ? { requiresHumanApproval: true } : {}),
      })),
    })),
  }),
);

/**
 * Apply a blueprint to a job.
 *
 * Composes the graph and STOPS. Nothing runs until the caller POSTs
 * `/start`, because running spends money and a customer should see the
 * pipeline — and what each step is permitted to do — before it spends.
 */
businessRouter.post("/jobs/:jobId/blueprint", requireAuth, async (c) => {
  const body = z.object({ blueprint: z.string().trim().min(1) }).parse(await c.req.json());
  const workspaceId = c.get("workspaceId");

  const blueprint = findBlueprint(body.blueprint);
  if (!blueprint) {
    throw new AppError(404, "blueprint_not_found", `No blueprint "${body.blueprint}"`);
  }

  // Re-validate at the edge, not only at module load. A blueprint edited in
  // source after startup should fail loudly rather than compose an
  // over-privileged graph.
  assertBlueprintIsAttenuated(blueprint);

  const job = await getJob(workspaceId, c.req.param("jobId"));

  const { participantIds } = await applyBlueprint(workspaceId, job.id, blueprint);

  return c.json(
    {
      job: { id: job.id, title: job.title },
      blueprint: { id: blueprint.id, name: blueprint.name },
      participantIds,
      // Restated in the response so the caller can render the permission
      // ceiling without a second request — and so it is visible in the
      // network tab when someone asks what an agent can reach.
      steps: blueprint.steps.map((s, i) => ({
        id: participantIds[i],
        role: s.role,
        permissions: s.permissions,
        requiresHumanApproval: s.requiresHumanApproval ?? false,
      })),
      started: false,
      next: `POST /api/jobs/${job.id}/start to run it`,
    },
    201,
  );
});

/**
 * Compose AND run in one call.
 *
 * Exists because "apply a blueprint then start it" is two round trips that
 * always come together. Still routed through the normal budget and dispatch
 * path — the only difference is that the caller asked for both at once.
 */
businessRouter.post("/jobs/:jobId/blueprint/run", requireAuth, async (c) => {
  const body = z.object({ blueprint: z.string().trim().min(1) }).parse(await c.req.json());
  const workspaceId = c.get("workspaceId");

  const blueprint = findBlueprint(body.blueprint);
  if (!blueprint) {
    throw new AppError(404, "blueprint_not_found", `No blueprint "${body.blueprint}"`);
  }
  assertBlueprintIsAttenuated(blueprint);

  const job = await getJob(workspaceId, c.req.param("jobId"));
  const { participantIds } = await applyBlueprint(workspaceId, job.id, blueprint);

  const report = await orchestrate(workspaceId, job.id, {
    run: agentRunner({ workspaceId, userId: c.get("userId") }),
  });

  return c.json({ jobId: job.id, participantIds, report }, 201);
});