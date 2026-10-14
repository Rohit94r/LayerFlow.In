import { describe, expect, it } from "vitest";
import { renderAgentOutput, AGENT_MESSAGE_KIND } from "./chat-bridge";

/**
 * The chat bridge is what makes an agent a colleague rather than a feature:
 * a run's result has to arrive somewhere the person who asked for it is
 * already reading.
 *
 * These cover the rendering, because the bridge's failure mode is subtle — it
 * posts an empty or misleading message and looks fine. The insert path is
 * covered by the live check in scripts/, which creates a real job, a real
 * chat session and a real run row.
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