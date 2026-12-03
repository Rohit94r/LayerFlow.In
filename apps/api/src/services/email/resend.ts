import nodemailer, { type Transporter } from "nodemailer";
import { getEnv, type Env } from "../../config/env";
import { logger } from "../../config/logger";

/**
 * Outgoing email. One entry point, `sendEmail`, and one transport chosen from
 * the environment:
 *
 *   RESEND_API_KEY set  → Resend's HTTP API (https://resend.com/docs/api-reference)
 *   else SMTP_URL set   → SMTP via nodemailer (e.g. smtp://user:pass@host:587)
 *   else, not production → log the message, links included, so local sign-up
 *                          and password reset work without a provider
 *   else (production)   → not sent; logged as a warning
 *
 * Production refuses to boot when email verification is required and there is
 * no transport (see assertAuthEmailDeliverable). Sends never throw.
 */

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

export interface SendEmailInput {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  /** Forwarded as Resend's Idempotency-Key header (dedupe on retries). */
  idempotencyKey?: string;
  attachments?: EmailAttachment[];
}

export interface SendEmailResult {
  sent: boolean;
  skipped: boolean;
  id?: string;
  error?: string;
}

export type EmailTransport = "resend" | "smtp" | "log" | "none";

type TransportEnv = Pick<Env, "NODE_ENV" | "RESEND_API_KEY" | "SMTP_URL">;

export function emailTransport(env: TransportEnv = getEnv()): EmailTransport {
  if (env.RESEND_API_KEY) return "resend";
  if (env.SMTP_URL) return "smtp";
  return env.NODE_ENV === "production" ? "none" : "log";
}

/**
 * Boot check: with verification required, an account that cannot receive the
 * verification email can never sign in. Fail at startup, not at sign-up.
 */
export function assertAuthEmailDeliverable(
  env: TransportEnv & Pick<Env, "REQUIRE_EMAIL_VERIFICATION">,
): void {
  if (env.NODE_ENV === "production" && env.REQUIRE_EMAIL_VERIFICATION && emailTransport(env) === "none") {
    throw new Error(
      "REQUIRE_EMAIL_VERIFICATION is on but no email transport is configured. " +
        "Set RESEND_API_KEY or SMTP_URL so verification and password-reset emails can be sent " +
        "(or set REQUIRE_EMAIL_VERIFICATION=false to accept unverified sign-ups).",
    );
  }
}

const RESEND_API_URL = "https://api.resend.com/emails";
const DEFAULT_FROM = "LayerFlow <alerts@layerflow.dev>";

let fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args);

/** Test seam: swap the HTTP transport. */
export function setEmailFetch(fn: typeof fetch): void {
  fetchImpl = fn;
}

export function resetEmailFetch(): void {
  fetchImpl = (...args) => globalThis.fetch(...args);
}

/** True when a real transport (Resend or SMTP) is configured. */
export function isEmailEnabled(): boolean {
  const transport = emailTransport();
  return transport === "resend" || transport === "smtp";
}

let smtp: { url: string; transporter: Transporter } | null = null;

function smtpTransporter(url: string): Transporter {
  if (smtp?.url !== url) smtp = { url, transporter: nodemailer.createTransport(url) };
  return smtp.transporter;
}

export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const env = getEnv();
  const to = Array.isArray(input.to) ? input.to : [input.to];
  const transport = emailTransport(env);

  if (transport === "log") {
    // Dev only: the text body carries any verification or reset link.
    logger.info(
      { to, subject: input.subject, text: input.text, idempotencyKey: input.idempotencyKey },
      "email not sent (no RESEND_API_KEY or SMTP_URL) — logged instead",
    );
    return { sent: false, skipped: true };
  }
  if (transport === "none") {
    logger.warn({ to, subject: input.subject }, "email not sent: no RESEND_API_KEY or SMTP_URL configured");
    return { sent: false, skipped: true };
  }
  if (transport === "smtp") return sendViaSmtp(env.SMTP_URL!, env.FROM_EMAIL ?? DEFAULT_FROM, to, input);

  try {
    const res = await fetchImpl(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: env.FROM_EMAIL ?? DEFAULT_FROM,
        to,
        subject: input.subject,
        html: input.html,
        ...(input.text ? { text: input.text } : {}),
        ...(input.attachments?.length
          ? {
              attachments: input.attachments.map((a) => ({
                filename: a.filename,
                content: a.content.toString("base64"),
                ...(a.contentType ? { content_type: a.contentType } : {}),
              })),
            }
          : {}),
      }),
    });

    const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok) {
      logger.error(
        { to, subject: input.subject, status: res.status, message: body.message },
        "email send failed",
      );
      return { sent: false, skipped: false, error: body.message ?? `resend returned ${res.status}` };
    }

    logger.info({ to, subject: input.subject, id: body.id }, "email sent");
    return { sent: true, skipped: false, id: body.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : "network error";
    logger.error({ to, subject: input.subject, err }, "email send errored");
    return { sent: false, skipped: false, error: message };
  }
}

async function sendViaSmtp(
  url: string,
  from: string,
  to: string[],
  input: SendEmailInput,
): Promise<SendEmailResult> {
  try {
    const info = await smtpTransporter(url).sendMail({
      from,
      to,
      subject: input.subject,
      html: input.html,
      ...(input.text ? { text: input.text } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    });
    logger.info({ to, subject: input.subject, id: info.messageId }, "email sent (smtp)");
    return { sent: true, skipped: false, id: info.messageId };
  } catch (err) {
    const message = err instanceof Error ? err.message : "smtp error";
    logger.error({ to, subject: input.subject, err: message }, "email send errored (smtp)");
    return { sent: false, skipped: false, error: message };
  }
}
