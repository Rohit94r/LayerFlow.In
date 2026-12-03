import { afterEach, describe, expect, it, vi } from "vitest";

// SMTP is exercised against a mocked nodemailer: no socket is ever opened.
const { sendMail, createTransport } = vi.hoisted(() => {
  const sendMail = vi.fn(async (_opts: Record<string, unknown>) => ({ messageId: "<smtp-1@test>" }));
  return { sendMail, createTransport: vi.fn((_url: string) => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ default: { createTransport }, createTransport }));

import {
  assertAuthEmailDeliverable,
  emailTransport,
  isEmailEnabled,
  resetEmailFetch,
  sendEmail,
  setEmailFetch,
} from "./resend";

afterEach(() => {
  resetEmailFetch();
  delete process.env.RESEND_API_KEY;
  delete process.env.FROM_EMAIL;
});

// getEnv() caches, so tests mutate the cached object through process.env before
// first use — instead we re-read via the cached singleton. Because setup.ts
// runs first, the cache may already exist; mutate it directly.
async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const { getEnv } = await import("../../config/env");
  const env = getEnv() as unknown as Record<string, unknown>;
  const previous: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(vars)) {
    previous[k] = env[k];
    env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) env[k] = v;
  }
}

describe("resend email service", () => {
  it("is a logged no-op without RESEND_API_KEY", async () => {
    await withEnv({ RESEND_API_KEY: undefined }, async () => {
      expect(isEmailEnabled()).toBe(false);
      const result = await sendEmail({ to: "a@b.co", subject: "s", html: "<p>x</p>" });
      expect(result).toEqual({ sent: false, skipped: true });
    });
  });

  it("posts to Resend with idempotency key when configured", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "email_123" }), { status: 200 }),
    );
    setEmailFetch(fetchMock as unknown as typeof fetch);

    await withEnv(
      { RESEND_API_KEY: "re_test_key", FROM_EMAIL: "LayerFlow <alerts@layerflow.dev>" },
      async () => {
        const result = await sendEmail({
          to: "owner@example.com",
          subject: "Budget at 80%",
          html: "<p>hi</p>",
          text: "hi",
          idempotencyKey: "budget-alert:ws_1:2026-07:warn",
        });
        expect(result.sent).toBe(true);
        expect(result.id).toBe("email_123");

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://api.resend.com/emails");
        const headers = init.headers as Record<string, string>;
        expect(headers.Authorization).toBe("Bearer re_test_key");
        expect(headers["Idempotency-Key"]).toBe("budget-alert:ws_1:2026-07:warn");
        const body = JSON.parse(init.body as string);
        expect(body.from).toBe("LayerFlow <alerts@layerflow.dev>");
        expect(body.to).toEqual(["owner@example.com"]);
      },
    );
  });

  it("reports failure without throwing when Resend rejects", async () => {
    setEmailFetch(
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ message: "invalid from" }), { status: 422 }),
        ) as unknown as typeof fetch,
    );
    await withEnv({ RESEND_API_KEY: "re_test_key" }, async () => {
      const result = await sendEmail({ to: "a@b.co", subject: "s", html: "x" });
      expect(result.sent).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.error).toContain("invalid from");
    });
  });
});

describe("email transport selection (V1 D6)", () => {
  it("prefers Resend, then SMTP, then the dev log; production has none", () => {
    expect(emailTransport({ NODE_ENV: "production", RESEND_API_KEY: "re_x", SMTP_URL: "smtp://h" })).toBe("resend");
    expect(emailTransport({ NODE_ENV: "production", RESEND_API_KEY: undefined, SMTP_URL: "smtp://h" })).toBe("smtp");
    expect(emailTransport({ NODE_ENV: "development", RESEND_API_KEY: undefined, SMTP_URL: undefined })).toBe("log");
    expect(emailTransport({ NODE_ENV: "production", RESEND_API_KEY: undefined, SMTP_URL: undefined })).toBe("none");
  });

  it("refuses to boot production with verification required and no transport", () => {
    const prod = { NODE_ENV: "production" as const, RESEND_API_KEY: undefined, SMTP_URL: undefined };
    expect(() => assertAuthEmailDeliverable({ ...prod, REQUIRE_EMAIL_VERIFICATION: true })).toThrow(
      /RESEND_API_KEY or SMTP_URL/,
    );
    expect(() => assertAuthEmailDeliverable({ ...prod, REQUIRE_EMAIL_VERIFICATION: false })).not.toThrow();
    expect(() =>
      assertAuthEmailDeliverable({ ...prod, SMTP_URL: "smtp://h", REQUIRE_EMAIL_VERIFICATION: true }),
    ).not.toThrow();
    expect(() =>
      assertAuthEmailDeliverable({ ...prod, NODE_ENV: "development", REQUIRE_EMAIL_VERIFICATION: true }),
    ).not.toThrow();
  });

  it("sends over SMTP_URL when there is no Resend key, attachments included", async () => {
    sendMail.mockClear();
    await withEnv(
      { RESEND_API_KEY: undefined, SMTP_URL: "smtp://u:p@mail.example.com:587", FROM_EMAIL: "LF <lf@example.com>" },
      async () => {
        expect(isEmailEnabled()).toBe(true);
        const result = await sendEmail({
          to: "a@b.co",
          subject: "s",
          html: "<p>x</p>",
          text: "x",
          attachments: [{ filename: "r.pdf", content: Buffer.from("pdf"), contentType: "application/pdf" }],
        });
        expect(result).toEqual({ sent: true, skipped: false, id: "<smtp-1@test>" });
        expect(createTransport).toHaveBeenCalledWith("smtp://u:p@mail.example.com:587");
        expect(sendMail.mock.calls[0]![0]).toMatchObject({
          from: "LF <lf@example.com>",
          to: ["a@b.co"],
          subject: "s",
          attachments: [{ filename: "r.pdf" }],
        });
      },
    );
  });

  it("logs the message, link included, outside production with no transport", async () => {
    const { logger } = await import("../../config/logger");
    const info = vi.spyOn(logger, "info");
    await withEnv({ RESEND_API_KEY: undefined, SMTP_URL: undefined }, async () => {
      const result = await sendEmail({ to: "a@b.co", subject: "Confirm", html: "h", text: "go to https://x/verify?t=1" });
      expect(result).toEqual({ sent: false, skipped: true });
    });
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ text: "go to https://x/verify?t=1" }), expect.any(String));
    info.mockRestore();
  });

  it("sends agent run summaries through the shared transport, escaped", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "e" }), { status: 200 }));
    setEmailFetch(fetchMock as unknown as typeof fetch);
    const { sendAgentRunSummaryEmail } = await import("./agent-summary");
    await withEnv({ RESEND_API_KEY: "re_test_key" }, async () => {
      const result = await sendAgentRunSummaryEmail({
        to: "a@b.co",
        userName: "<img src=x onerror=alert(1)>",
        agentName: "Scout",
        status: "succeeded",
        summary: "done",
        output: "<script>steal()</script>",
        attachment: { filename: "scout.pdf", content: Buffer.from("pdf") },
      });
      expect(result.success).toBe(true);
    });
    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.html).not.toContain("<script>");
    expect(body.html).not.toContain("<img src=x");
    expect(body.html).toContain("&lt;script&gt;");
    expect(body.attachments).toEqual([
      { filename: "scout.pdf", content: Buffer.from("pdf").toString("base64"), content_type: "application/pdf" },
    ]);
  });
});
