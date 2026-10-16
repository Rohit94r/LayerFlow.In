import { describe, expect, it } from "vitest";
import { normaliseQuestions, renderAnswersForModel } from "./clarification";
import type { AgentClarificationRow } from "../../db/schema/agents";

/**
 * The two ends of the clarification loop.
 *
 * `normaliseQuestions` is defensive because a model asked for JSON returns
 * JSON most of the time and prose the rest. `renderAnswersForModel` shapes
 * what the agent reads back. Both are places where losing the content is worse
 * than rendering it imperfectly — a blocked run with no visible question can
 * never be answered, and a run answered with the wrong text is worse than not
 * answered at all.
 */

describe("normaliseQuestions", () => {
  it("accepts an array of plain strings", () => {
    const q = normaliseQuestions(["What are your rates?", "Where can you work?"]);
    expect(q).toHaveLength(2);
    expect(q[0].question).toBe("What are your rates?");
  });

  it("accepts an array of objects with question/hint/example", () => {
    const q = normaliseQuestions([
      { question: "What are your rates?", hint: "e.g. $30/hr", example: "30" },
    ]);
    expect(q[0].question).toContain("What are your rates?");
    expect(q[0].question).toContain("e.g. $30/hr");
  });

  it("accepts a bare string", () => {
    // Models forget the array constantly. Dropping the content here would block
    // a run the operator can plainly see is asking something.
    expect(normaliseQuestions("What is your hourly rate?")).toHaveLength(1);
  });

  it("accepts a single object", () => {
    expect(normaliseQuestions({ question: "What timezone?" })).toHaveLength(1);
  });

  it("reads `text` and `prompt` as aliases for `question`", () => {
    expect(normaliseQuestions({ text: "Which stack?" })[0].question).toBe("Which stack?");
    expect(normaliseQuestions({ prompt: "Which clients?" })[0].question).toBe("Which clients?");
  });

  it("gives every question a stable, distinct id", () => {
    const q = normaliseQuestions(["What are your rates?", "Where can you work?"]);
    expect(q[0].id).not.toBe(q[1].id);
    // The id has to survive a round trip through the DB and back, so no
    // characters that need escaping.
    expect(q[0].id).toMatch(/^[\w-]+$/);
  });

  it("is deterministic, so a re-render cannot reshuffle the ids", () => {
    const a = normaliseQuestions(["First question?", "Second question?"]);
    const b = normaliseQuestions(["First question?", "Second question?"]);
    expect(a.map((x) => x.id)).toEqual(b.map((x) => x.id));
  });

  it("deduplicates identical questions", () => {
    expect(normaliseQuestions(["What are your rates?", "What are your rates?"])).toHaveLength(1);
  });

  it("caps the count — eight is already more than a person will answer", () => {
    const many = Array.from({ length: 30 }, (_, i) => `Question number ${i}?`);
    expect(normaliseQuestions(many)).toHaveLength(8);
  });

  it("returns nothing for junk rather than throwing", () => {
    expect(normaliseQuestions(null)).toEqual([]);
    expect(normaliseQuestions(undefined)).toEqual([]);
    expect(normaliseQuestions([])).toEqual([]);
    expect(normaliseQuestions(42)).toEqual([]);
    expect(normaliseQuestions([null, 7, {}])).toEqual([]);
  });
});

function row(overrides: Partial<AgentClarificationRow> = {}): AgentClarificationRow {
  return {
    id: "aclar_1",
    workspaceId: "ws_1",
    agentId: "ag_1",
    runId: "agr_1",
    reason: "I need your rates.",
    questions: [
      { id: "q1_rates", question: "What are your hourly rates?" },
      { id: "q2_stack", question: "Which stack do you use?" },
    ],
    status: "answered",
    answers: [{ id: "q1_rates", answer: "$30/hr" }],
    createdAt: new Date(),
    answeredAt: new Date(),
    ...overrides,
  };
}

describe("renderAnswersForModel", () => {
  it("pairs each answer with its question", () => {
    // The correspondence is the whole job. A model handed a JSON blob of
    // {id, answer} pairs has to infer it; Q:/A: pairs need no inference.
    const block = renderAnswersForModel(row());
    expect(block).toContain("Q: What are your hourly rates?");
    expect(block).toContain("A: $30/hr");
  });

  it("omits questions that were not answered", () => {
    // Including "A:" with nothing after it invites the model to invent one.
    const block = renderAnswersForModel(row());
    expect(block).not.toContain("Which stack do you use?");
  });

  it("tells the agent not to ask again for the same thing", () => {
    // Without this the agent re-asks on the continuation run and the operator
    // answers the same question twice.
    expect(renderAnswersForModel(row())).toMatch(/do not ask again/i);
  });

  it("is empty-but-safe when nothing was answered", () => {
    const block = renderAnswersForModel(row({ answers: [] }));
    expect(block).toContain("answered");
    expect(block).not.toContain("A:");
  });
});
