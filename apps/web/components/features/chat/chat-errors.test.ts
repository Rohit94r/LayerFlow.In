import { describe, expect, it } from "vitest";
import { chatBlockFor } from "./chat-errors";

describe("chatBlockFor", () => {
  it("treats any 402 as the plan limit and keeps the server's wording", () => {
    expect(chatBlockFor(402, "budget_exceeded", "Monthly AI cap reached")).toEqual({
      kind: "limit",
      message: "Monthly AI cap reached",
    });
    expect(chatBlockFor(402, "http_402", "Payment Required")?.kind).toBe("limit");
    expect(chatBlockFor(402, "http_402", "Payment Required")?.message).toMatch(/allowance/);
  });

  it("recognises limit codes sent inside the stream", () => {
    expect(chatBlockFor(0, "budget_exceeded", "Budget exceeded")?.kind).toBe("limit");
  });

  it("tells a suspended account apart from paused AI", () => {
    expect(chatBlockFor(403, "account_suspended", "Account suspended")?.kind).toBe("suspended");
    expect(chatBlockFor(403, "forbidden", "This account is suspended")?.kind).toBe("suspended");
    expect(chatBlockFor(403, "ai_paused", "AI is paused")?.kind).toBe("paused");
    expect(chatBlockFor(503, "unavailable", "AI is paused by the operator")?.kind).toBe("paused");
  });

  it("leaves other errors to the normal error bubble", () => {
    expect(chatBlockFor(403, "forbidden", "You do not have access to this workspace")).toBeNull();
    expect(chatBlockFor(500, "internal", "boom")).toBeNull();
    expect(chatBlockFor(0, "provider_error", "upstream failed")).toBeNull();
  });
});
