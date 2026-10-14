import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./helpers/integration-db";

/**
 * BUSINESS AGENTS (Phase 5) — and the security regression that gates them.
 *
 * The first block is the important one. While building the content pipeline
 * we found that a participant with an empty permission set that HAS a parent
 * resolved to UNRESTRICTED, not to "may do nothing". An empty set used to
 * mean both, and the caller picked one meaning.
 *
 * Concretely: the `competitor-audit` blueprint defines an `approver` step with no
 * tools. Under the old rule that step inherited full access — it could have
 * run a shell. The tests below pin the corrected semantics, because the
 * approval gate for customer-visible content is only real if a tool-less step
 * genuinely has no tools.
 *
 * The rest of the file covers the property that makes the SEO product
 * sellable: every number in a report was measured on a real page.
 */

const stopDb = await startTestDb();

describe("business agents (Phase 5)", () => {
  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    const { pool } = await import("../db/client");
    const { redis } = await import("../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  async function fixture(name: string) {
    const { createTestSession } = await import("./auth");
    const { createJob } = await import("../services/jobs/jobs");
    const s = await createTestSession({ name });
    const job = await createJob(s.workspaceId, s.userId, {
      origin: "agent",
      title: name,
      objective: "Improve search visibility against named competitors",
    });
    return { s, job };
  }

  // ═══════════════════════════════════════════════════════════════
  // 1. The security fix
  // ═══════════════════════════════════════════════════════════════

  it("a child step with NO permissions gets none, not everything", async () => {
    const { s, job } = await fixture("EmptyChild");
    const { addJobAgent } = await import("../services/jobs/jobs");
    const { effectivePermissions, checkToolPermission } = await import(
      "../services/jobs/permissions"
    );

    const root = await addJobAgent(s.workspaceId, job.id, {
      role: "seo_analyst",
      permissions: ["execute:fetch_url", "read:files"],
    });
    const approver = await addJobAgent(s.workspaceId, job.id, {
      role: "approver",
      parentAgentId: root.id,
      permissions: [], // "this step runs no tools"
    });

    // The bug: this returned [], which every caller read as unrestricted.
    expect(await effectivePermissions(job.id, approver.id)).toEqual([]);

    // And this returned TRUE — a tool-less step could run a shell.
    expect(await checkToolPermission(job.id, approver.id, "execute:shell")).toBe(false);
    expect(await checkToolPermission(job.id, approver.id, "execute:fetch_url")).toBe(false);
  });

  it("a PARENTLESS step with no permissions is still an unrestricted root", async () => {
    const { s, job } = await fixture("EmptyRoot");
    const { addJobAgent } = await import("../services/jobs/jobs");
    const { effectivePermissions, checkToolPermission } = await import(
      "../services/jobs/permissions"
    );

    const root = await addJobAgent(s.workspaceId, job.id, { role: "planner", permissions: [] });

    // Unrestricted must stay reachable, or interactive composition breaks:
    // "I did not think about permissions" has to keep meaning "allow".
    expect(await effectivePermissions(job.id, root.id)).toBeNull();
    expect(await checkToolPermission(job.id, root.id, "admin:anything")).toBe(true);
  });

  it("an unrestricted ROOT delegates freely, so its chain is unconstrained", async () => {
    // Rule 1 is "a child may only narrow what its parent holds" — but an
    // unrestricted root holds no ceiling to narrow against, so the whole
    // chain under it is unrestricted. This is Phase 4 semantics and is
    // pinned deliberately: it is what makes "I have not thought about
    // permissions" keep meaning "allow".
    //
    // The fix below deliberately does NOT change this. What it changes is the
    // opposite case — a child under a RESTRICTED root — and blueprints avoid
    // relying on this behaviour entirely by refusing to define an empty root.
    const { s, job } = await fixture("OpenRootChain");
    const { addJobAgent } = await import("../services/jobs/jobs");
    const { effectivePermissions, checkToolPermission } = await import(
      "../services/jobs/permissions"
    );

    const root = await addJobAgent(s.workspaceId, job.id, { role: "planner", permissions: [] });
    const writer = await addJobAgent(s.workspaceId, job.id, {
      role: "content_writer",
      parentAgentId: root.id,
      permissions: ["read:files"],
    });

    expect(await effectivePermissions(job.id, writer.id)).toBeNull();
    expect(await checkToolPermission(job.id, writer.id, "admin:anything")).toBe(true);
  });

  it("a restricted ROOT still bounds a child that lists fewer permissions", async () => {
    // The safe direction of the same rule, and the one the blueprint relies
    // on: with a real ceiling above it, a child's explicit list is honoured
    // exactly, and never widened by the intersection.
    const { s, job } = await fixture("RestrictedChildOfBoundedRoot");
    const { addJobAgent } = await import("../services/jobs/jobs");
    const { effectivePermissions, checkToolPermission } = await import(
      "../services/jobs/permissions"
    );

    const root = await addJobAgent(s.workspaceId, job.id, {
      role: "seo_analyst",
      permissions: ["read:files", "execute:fetch_url"],
    });
    const writer = await addJobAgent(s.workspaceId, job.id, {
      role: "content_writer",
      parentAgentId: root.id,
      permissions: ["read:files"],
    });

    expect(await effectivePermissions(job.id, writer.id)).toEqual(["read:files"]);
    expect(await checkToolPermission(job.id, writer.id, "read:files")).toBe(true);
    expect(await checkToolPermission(job.id, writer.id, "execute:fetch_url")).toBe(false);
  });

  it("refuses to let a blueprint widen beyond its root", async () => {
    const { assertBlueprintIsAttenuated } = await import("../services/business/blueprints");

    // The root declares a ceiling; a child that asks for more is a design
    // error, caught when the blueprint is defined rather than when a customer
    // runs it.
    expect(() =>
      assertBlueprintIsAttenuated({
        id: "bad",
        name: "bad",
        description: "",
        valueLine: "",
        steps: [
          { role: "root", permissions: ["execute:fetch_url"] },
          { role: "greedy", permissions: ["execute:fetch_url", "admin:secrets"] },
        ],
      }),
    ).toThrow(/may only narrow/i);
  });

  it("refuses a blueprint whose root is unrestricted", async () => {
    const { assertBlueprintIsAttenuated } = await import("../services/business/blueprints");

    // An empty root means every child inherits "unrestricted", which would
    // make the content approval gate decorative.
    expect(() =>
      assertBlueprintIsAttenuated({
        id: "open",
        name: "open",
        description: "",
        valueLine: "",
        steps: [
          { role: "root", permissions: [] },
          { role: "content_writer", permissions: [] },
        ],
      }),
    ).toThrow(/unrestricted root/i);
  });

  // ═══════════════════════════════════════════════════════════════
  // 2. The approval gate is structural
  // ═══════════════════════════════════════════════════════════════

  it("the competitor-audit blueprint cannot let the content writer publish", async () => {
    const { s, job } = await fixture("ApprovalGate");
    const { findBlueprint, applyBlueprint } = await import("../services/business/blueprints");
    const { authorizeToolCall } = await import("../services/jobs/orchestrator");
    const { db } = await import("../db/client");
    const { jobAgents } = await import("../db/schema/jobs");
    const { eq } = await import("drizzle-orm");

    const bp = findBlueprint("competitor-audit")!;
    expect(bp).toBeDefined();

    const { participantIds } = await applyBlueprint(s.workspaceId, job.id, bp);
    expect(participantIds).toHaveLength(4);

    const rows = await db.select().from(jobAgents).where(eq(jobAgents.jobId, job.id));
    const writer = rows.find((r) => r.role === "content_writer")!;
    const approver = rows.find((r) => r.role === "approver")!;
    const analyst = rows.find((r) => r.role === "analyst")!;

    // The gate is a missing permission, not a prompt. A writer told "you may
    // publish" still cannot, because no permission in its set allows it.
    for (const perm of ["write:files", "admin:content", "delete:pages"]) {
      const v = await authorizeToolCall({
        workspaceId: s.workspaceId,
        jobId: job.id,
        participantId: writer.id,
        permission: perm,
      });
      expect(v.allowed, `writer must not hold ${perm}`).toBe(false);
    }

    // But it can still do its actual job.
    const read = await authorizeToolCall({
      workspaceId: s.workspaceId,
      jobId: job.id,
      participantId: writer.id,
      permission: "read:files",
    });
    expect(read.allowed).toBe(true);

    // The analyst may measure, and may not shell.
    expect(
      (
        await authorizeToolCall({
          workspaceId: s.workspaceId,
          jobId: job.id,
          participantId: analyst.id,
          permission: "execute:compare_sites",
        })
      ).allowed,
    ).toBe(true);
    expect(
      (
        await authorizeToolCall({
          workspaceId: s.workspaceId,
          jobId: job.id,
          participantId: analyst.id,
          permission: "execute:shell",
        })
      ).allowed,
    ).toBe(false);

    // The approver is a judge, not an operator.
    expect(
      (
        await authorizeToolCall({
          workspaceId: s.workspaceId,
          jobId: job.id,
          participantId: approver.id,
          permission: "read:files",
        })
      ).allowed,
    ).toBe(false);
  });

  it("applies a blueprint in composition order", async () => {
    const { s, job } = await fixture("Order");
    const { findBlueprint, applyBlueprint } = await import("../services/business/blueprints");
    const { db } = await import("../db/client");
    const { jobAgents } = await import("../db/schema/jobs");
    const { eq, asc } = await import("drizzle-orm");

    const bp = findBlueprint("competitor-audit")!;
    await applyBlueprint(s.workspaceId, job.id, bp);

    const rows = await db
      .select({ role: jobAgents.role })
      .from(jobAgents)
      .where(eq(jobAgents.jobId, job.id))
      .orderBy(asc(jobAgents.position));

    // Research must come after analysis and content after research, or the
    // pipeline reads the board before anything is on it.
    expect(rows.map((r) => r.role)).toEqual([
      "analyst",
      "researcher",
      "content_writer",
      "approver",
    ]);
  });

  it("registers the business tools in the shared registry", async () => {
    const { getToolSpecs } = await import("../services/tools");
    const names = getToolSpecs().map((t) => t.name);

    // If the registry entry point is ever bypassed, these vanish and an agent
    // "decides" to call a tool it can never reach.
    expect(names).toContain("audit_page");
    expect(names).toContain("compare_sites");
    expect(names).toContain("fetch_url");
  });

  it("refuses a comparison with no competitors rather than inventing a baseline", async () => {
    const { compareSites, MAX_SITES } = await import("../services/business/site-compare");

    await expect(
      compareSites({ subject: "https://example.com", competitors: [] }),
    ).rejects.toThrow(/at least one competitor/i);

    // Refusing an oversized batch is the guard that stops one job from
    // hammering a hundred competitor sites.
    await expect(
      compareSites({
        subject: "https://example.com",
        competitors: Array.from({ length: MAX_SITES + 1 }, (_, i) => `https://s${i}.example`),
      }),
    ).rejects.toThrow(/too many/i);
  });
});