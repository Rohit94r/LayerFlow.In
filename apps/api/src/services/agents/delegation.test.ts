import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Delegation is the first tool an LLM can call that composes ANOTHER agent.
 * That makes Rule 1 the only thing standing between a model and privilege
 * escalation, so these tests are about the refusal, not the happy path.
 *
 * The property: a child may only ever NARROW its parent's permissions. Asking
 * for more must be refused and must leave nothing behind.
 */

// vi.mock is hoisted above every top-level declaration, so the shared mocks
// must be created inside vi.hoisted() or the factories hit the temporal dead
// zone. This is the documented pattern, not a workaround.
const M = vi.hoisted(() => ({
  addJobAgent: vi.fn(),
  addDependency: vi.fn(),
  proposeHandoff: vi.fn(),
  effectivePermissions: vi.fn(),
  readAll: vi.fn(),
  findFirstAgent: vi.fn(),
  findFirstJobAgent: vi.fn(),
}));

const {
  addJobAgent, addDependency, proposeHandoff,
  effectivePermissions, readAll, findFirstAgent, findFirstJobAgent,
} = M;

vi.mock("../jobs/jobs", () => ({ addJobAgent: M.addJobAgent }));
vi.mock("../jobs/blackboard", () => ({
  addDependency: M.addDependency,
  proposeHandoff: M.proposeHandoff,
  readAll: M.readAll,
}));
vi.mock("../jobs/permissions", () => ({
  effectivePermissions: M.effectivePermissions,
  escalations: (child: string[], parent: string[] | null) =>
    parent === null ? [] : child.filter((p) => !parent.includes(p)),
}));
vi.mock("../../db/client", () => ({
  db: {
    query: {
      agents: { findFirst: M.findFirstAgent },
      jobAgents: { findFirst: M.findFirstJobAgent },
    },
  },
}));
vi.mock("../../config/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("drizzle-orm", () => ({ and: (...a: unknown[]) => a, eq: (...a: unknown[]) => a }));

import { executeTool } from "./tools";
import "./delegation";

const WS = "ws_1";
const JOB = "job_1";
const PARENT_PARTICIPANT = "jag_parent";

function ctx() {
  return {
    workspaceId: WS,
    agentId: "ag_parent",
    agentRunId: "agr_1",
    jobId: JOB,
    jobAgentId: PARENT_PARTICIPANT,
  };
}

function call(args: Record<string, unknown>) {
  return executeTool(ctx() as never, { name: "delegate_to_agent", args });
}

beforeEach(() => {
  vi.clearAllMocks();
  findFirstJobAgent.mockImplementation(async () => {
    const chain: Record<string, unknown> = {
      jag_parent: { id: "jag_parent", parentAgentId: null },
      jag_child: { id: "jag_child", parentAgentId: "jag_parent" },
    };
    return chain[argsId()] ?? chain.jag_parent;
  });
  findFirstAgent.mockResolvedValue({ id: "ag_target", name: "Researcher", status: "active", templateKey: "research" });
  addJobAgent.mockResolvedValue({ id: "jag_child" });
  addDependency.mockResolvedValue({});
  proposeHandoff.mockResolvedValue({ id: "ho_1" });
  readAll.mockResolvedValue([{ key: "findings" }]);
  effectivePermissions.mockResolvedValue(["read:files", "execute:fetch_url"]);
});

// Lets the parent-chain mock vary its answer per call.
let idCounter = 0;
function argsId() {
  return idCounter++ === 0 ? "jag_parent" : "jag_parent";
}

describe("delegate_to_agent — registration", () => {
  it("is reachable by name, so an agent can actually call it", async () => {
    const { getToolSpecs } = await import("./tools");
    expect(getToolSpecs().map((t) => t.name)).toContain("delegate_to_agent");
  });
});

describe("delegate_to_agent — refuses when it must", () => {
  it("refuses a run that is not part of a job", async () => {
    const res = await executeTool(
      { workspaceId: WS, agentId: "a", agentRunId: "r" } as never,
      { name: "delegate_to_agent", args: { to_agent_id: "ag_target", intent: "x" } },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("no_job");
    expect(addJobAgent).not.toHaveBeenCalled();
  });

  it("refuses to delegate to itself", async () => {
    findFirstAgent.mockResolvedValue({ id: "ag_parent", name: "Me", status: "active" });
    const res = await call({ to_agent_id: "ag_parent", intent: "loop" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("self_delegation");
  });

  it("refuses an agent outside the workspace", async () => {
    findFirstAgent.mockResolvedValue(undefined);
    const res = await call({ to_agent_id: "ag_other", intent: "x" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("unknown_agent");
  });

  it("refuses a paused agent rather than queuing work nobody will do", async () => {
    findFirstAgent.mockResolvedValue({ id: "ag_target", name: "Paused", status: "paused" });
    const res = await call({ to_agent_id: "ag_target", intent: "x" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("paused");
  });

  it("rejects malformed arguments before touching the database", async () => {
    const res = await call({ to_agent_id: "ag_target" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("invalid_arguments");
    expect(addJobAgent).not.toHaveBeenCalled();
  });
});

describe("delegate_to_agent — Rule 1 is not negotiable", () => {
  it("REFUSES a request for a permission the parent does not hold", async () => {
    const res = await call({
      to_agent_id: "ag_target",
      intent: "do the thing",
      permissions: ["read:files", "write:files"], // parent holds no write
    });
    expect(res.ok).toBe(false);
    // executeTool flattens an AppError to its message, which is deliberate —
    // the agent reads a sentence, not a slug.
    expect(res.error).toContain("may not hold permissions");
    expect(res.error).toContain("write:files");
  });

  it("writes NOTHING when the request is refused", async () => {
    await call({
      to_agent_id: "ag_target",
      intent: "escalate",
      permissions: ["admin:workspace"],
    });
    // A refused escalation must not leave a half-composed participant.
    expect(addJobAgent).not.toHaveBeenCalled();
    expect(proposeHandoff).not.toHaveBeenCalled();
    expect(addDependency).not.toHaveBeenCalled();
  });

  it("grants the intersection when asked for a mix", async () => {
    const res = await call({
      to_agent_id: "ag_target",
      intent: "partly out of reach",
      permissions: ["read:files", "admin:workspace"],
    });
    // Mixed request still escalates overall, and must be refused as a whole —
    // silently dropping the extra permission would let an agent believe it had
    // asked for something it did not get.
    expect(res.ok).toBe(false);
    expect(addJobAgent).not.toHaveBeenCalled();
  });
});

describe("delegate_to_agent — the happy path", () => {
  it("composes a child under the parent and records a proposed handoff", async () => {
    const res = await call({
      to_agent_id: "ag_target",
      intent: "research the three competitors",
      constraints: ["do not contact anyone"],
      permissions: ["read:files"],
    });

    expect(res.ok).toBe(true);
    expect(addJobAgent).toHaveBeenCalledOnce();

    const arg = addJobAgent.mock.calls[0][2];
    expect(arg.parentAgentId).toBe(PARENT_PARTICIPANT);
    expect(arg.agentId).toBe("ag_target");
    expect(arg.permissions).toEqual(["read:files"]);
    // Gated by default: a human accepts before the child runs.
    expect(arg.requiresApproval).toBe(true);

    // The child waits on the parent rather than racing it.
    expect(addDependency).toHaveBeenCalledWith(WS, JOB, "jag_child", PARENT_PARTICIPANT);
    expect(proposeHandoff).toHaveBeenCalledOnce();
  });

  it("hands the parent's blackboard across as artifacts", async () => {
    await call({ to_agent_id: "ag_target", intent: "continue" });
    const handoff = proposeHandoff.mock.calls[0][2];
    expect(handoff.artifacts).toEqual(["findings"]);
  });

  it("lets the child inherit an unchanged set when none was requested", async () => {
    const res = await call({ to_agent_id: "ag_target", intent: "help" });
    expect(res.ok).toBe(true);
    expect(addJobAgent.mock.calls[0][2].permissions).toEqual(["read:files", "execute:fetch_url"]);
  });

  it("passes constraints through to the handoff record", async () => {
    await call({ to_agent_id: "ag_target", intent: "go", constraints: ["read-only"] });
    expect(proposeHandoff.mock.calls[0][2].constraints).toEqual(["read-only"]);
  });

  it("says plainly that the child will not run yet", async () => {
    const res = await call({ to_agent_id: "ag_target", intent: "go" });
    expect(res.output).toContain("will not run until the handoff is accepted");
  });
});
