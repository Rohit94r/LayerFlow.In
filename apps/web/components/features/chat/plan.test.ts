import { describe, expect, it } from "vitest";
import { lfTaskCommands, parsePlan } from "./plan";

const reply = `## Goal
Add per-IP rate limiting to the login endpoint.

## Requirements
- Limit POST /api/login to 5 requests per minute per IP
- Return 429 with a Retry-After header

## Affected files
- \`apps/api/src/middleware/rate-limit.ts\` — new limiter
- \`apps/api/src/routes/auth.ts\` — mount it
- apps/api/src/middleware/rate-limit.test.ts: tests

## Steps
1. Write the limiter
2. Mount it

## Acceptance tests
- \`pnpm --filter @layerflow/api test rate-limit\`
- Six quick logins from one IP: the sixth gets 429
`;

describe("parsePlan", () => {
  it("turns a structured plan into a task draft", () => {
    const plan = parsePlan(reply);
    expect(plan.title).toBe("Add per-IP rate limiting to the login endpoint");
    expect(plan.proposedFiles).toEqual([
      { path: "apps/api/src/middleware/rate-limit.ts", reason: "new limiter" },
      { path: "apps/api/src/routes/auth.ts", reason: "mount it" },
      { path: "apps/api/src/middleware/rate-limit.test.ts", reason: "tests" },
    ]);
    expect(plan.acceptanceTests).toEqual([
      "pnpm --filter @layerflow/api test rate-limit",
      "Six quick logins from one IP: the sixth gets 429",
    ]);
    expect(plan.requirements).toContain("Limit POST /api/login to 5 requests per minute per IP");
    expect(plan.requirements).toContain("1. Write the limiter");
  });

  it("falls back to the first line and the whole text for a free-form reply", () => {
    const plan = parsePlan("Just refactor the auth module.\nIt is messy.");
    expect(plan.title).toBe("Just refactor the auth module");
    expect(plan.requirements).toContain("It is messy.");
    expect(plan.proposedFiles).toEqual([]);
    expect(plan.acceptanceTests).toEqual([]);
  });

  it("lists the lf commands to continue in the terminal", () => {
    expect(lfTaskCommands("task_1")).toEqual(["lf tasks", "lf task accept task_1"]);
  });
});
