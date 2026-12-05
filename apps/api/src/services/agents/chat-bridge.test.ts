import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "../../test/helpers/integration-db";

// The bridge imports the DB client, so it is loaded after the test DB is up.
const stopDb = await startTestDb();
const { renderAgentOutput, AGENT_MESSAGE_KIND, postRunToChatThread } = await import("./chat-bridge");

/**
 * The chat bridge is what makes an agent a colleague rather than a feature:
 * a run's result has to arrive somewhere the person who asked for it is
 * already reading.
 *
 * These cover the rendering, because the bridge's failure mode is subtle — it
 * posts an empty or misleading message and looks fine. The posting path is
 * covered at the bottom against a real (PGlite) database.
 */
describe("renderAgentOutput", () => {
  const meta = { status: "succeeded", costMicro: 4200 };

  it("names the agent and includes its output", () => {
    const out = renderAgentOutput("Found 3 gaps.", "Competitor Audit", meta);
    expect(out).toContain("Competitor Audit");
    expect(out).toContain("Found 3 gaps.");
  });

  it("handles structured output without printing [object Object]", () => {
    const out = renderAgentOutput({ summary: "Structured findings" }, "A", meta);
    expect(out).toContain("Structured findings");
    expect(out).not.toContain("[object Object]");
  });

  it("falls back to JSON for a shape it does not recognise", () => {
    const out = renderAgentOutput({ weird: { nested: 1 } }, "A", meta);
    expect(out).toContain("nested");
  });

  it("reports cost in dollars, not micro-dollars", () => {
    const out = renderAgentOutput("x", "A", { status: "succeeded", costMicro: 4_200_000 });
    expect(out).toContain("$4.20");
    expect(out).not.toContain("4200000");
  });

  it("says a failure plainly rather than implying success", () => {
    const out = renderAgentOutput(null, "A", { status: "failed" });
    expect(out.toLowerCase()).toContain("could not finish");
    expect(out).not.toContain("**A** finished.");
  });

  it("survives empty output instead of posting a blank message", () => {
    const out = renderAgentOutput("", "A", meta);
    expect(out.trim().length).toBeGreaterThan(0);
  });

  it("truncates an enormous output rather than flooding the thread", () => {
    const out = renderAgentOutput("x".repeat(50_000), "A", meta);
    expect(out.length).toBeLessThan(9_000);
  });

  it("marks its messages with a distinct provider so the UI can style them", () => {
    expect(AGENT_MESSAGE_KIND).toBe("agent");
  });
});

describe("postRunToChatThread", () => {
  beforeAll(async () => {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const { db } = await import("../../db/client");
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    const { pool } = await import("../../db/client");
    const { redis } = await import("../../redis/client");
    await pool.end();
    redis.disconnect();
    await stopDb.stop();
  });

  it("posts each run of the same agent in the same thread once, keyed on the run", async () => {
    const { createTestSession } = await import("../../test/auth");
    const { createChatSession } = await import("../chat/store");
    const { createAgent } = await import("./agents");
    const { db } = await import("../../db/client");
    const { agentRuns } = await import("../../db/schema/agents");
    const { aiChatMessages } = await import("../../db/schema/chat");
    const { eq } = await import("drizzle-orm");

    const s = await createTestSession({ name: "Bridge" });
    const chat = await createChatSession({ workspaceId: s.workspaceId, userId: s.userId, title: "Thread", source: "new" });
    const agent = await createAgent(s.workspaceId, {
      userId: s.userId,
      name: "Repo Monitor",
      role: "custom",
      systemPrompt: "You are a test agent.",
    });
    const finishedRun = async (output: string) => {
      const [run] = await db
        .insert(agentRuns)
        .values({
          agentId: agent.id,
          workspaceId: s.workspaceId,
          jobId: chat.jobId,
          input: "check the repo",
          output,
          status: "succeeded",
        })
        .returning();
      return run;
    };
    const messages = async () =>
      (await db.select().from(aiChatMessages).where(eq(aiChatMessages.sessionId, chat.id))).map((m) => m.content);

    const first = await finishedRun("Monday: CI is green.");
    expect(await postRunToChatThread({ workspaceId: s.workspaceId, runId: first.id })).toMatchObject({ posted: true });
    // Retried or concurrent calls for the same run post nothing more.
    const repeats = await Promise.all([
      postRunToChatThread({ workspaceId: s.workspaceId, runId: first.id }),
      postRunToChatThread({ workspaceId: s.workspaceId, runId: first.id }),
    ]);
    expect(repeats.every((r) => !r.posted && r.reason === "already_posted")).toBe(true);

    // The second run of the same agent in the same thread is posted too.
    const second = await finishedRun("Tuesday: two PRs await review.");
    expect(await postRunToChatThread({ workspaceId: s.workspaceId, runId: second.id })).toMatchObject({ posted: true });

    const posted = await messages();
    expect(posted).toHaveLength(2);
    expect(posted.some((m) => m.includes("Monday: CI is green."))).toBe(true);
    expect(posted.some((m) => m.includes("Tuesday: two PRs await review."))).toBe(true);
  });

  it("does nothing for a run with no chat thread", async () => {
    expect(await postRunToChatThread({ workspaceId: "ws_none", runId: "agr_missing" })).toMatchObject({
      posted: false,
      reason: "run_not_found",
    });
  });
});
