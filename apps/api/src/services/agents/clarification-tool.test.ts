import { describe, expect, it } from "vitest";
import { getToolSpecs } from "./tools";
import "./clarification-tool";

/**
 * The tool has to exist, and it has to be offered.
 *
 * Registration is an import side effect, so a missing import produces no error
 * anywhere — the agent simply carries on guessing, which is the failure this
 * was built to stop. A test that only checks behaviour would never notice; this
 * one checks the registry directly.
 */
describe("request_clarification", () => {
  it("is registered", () => {
    expect(getToolSpecs().map((t) => t.name)).toContain("request_clarification");
  });

  it("is described so a model will actually reach for it", () => {
    // A tool whose description does not say "when you are missing something,
    // ask" will never be called at the moment it is needed.
    const tool = getToolSpecs().find((t) => t.name === "request_clarification");
    expect(tool?.description.toLowerCase()).toContain("missing");
    expect(tool?.description.toLowerCase()).toContain("wait");
  });
});
