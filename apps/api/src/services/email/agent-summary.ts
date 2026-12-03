import { logger } from "../../config/logger";
import { sendEmail } from "./resend";
import { escapeHtml as esc } from "./templates";

/**
 * The "your agent finished" email. Sent through the shared email transport
 * (Resend, SMTP, or the dev log) — never a personal mailbox.
 */

export interface AgentRunSummaryEmailPayload {
  to: string;
  userName: string;
  agentName: string;
  status: "succeeded" | "failed" | "waiting_input";
  summary: string;
  model?: string | null;
  costUsd?: number | null;
  detailsUrl?: string;
  /**
   * The run's actual output, not a description of it.
   *
   * The email used to carry only `summary`, so "Found 3 matching roles; Nexus
   * is the top match" arrived as a caption with nothing to act on — the three
   * roles were in `run.output` and stayed on the server. The summary is the
   * email's subject line; the output is its content.
   */
  output?: string | null;
  /** Rendered PDF of `output`, attached when available. */
  attachment?: { filename: string; content: Buffer } | null;
}

/** How much of the result to inline before deferring to the attachment. */
const INLINE_RESULT_CHARS = 4000;

function subjectFor(payload: AgentRunSummaryEmailPayload): string {
  return payload.status === "succeeded"
    ? `Agent result: ${payload.agentName}`
    : payload.status === "waiting_input"
      ? `Agent needs your input: ${payload.agentName}`
      : `Agent run failed: ${payload.agentName}`;
}

/**
 * Best-effort run summary email. Never throws: a failed summary (no
 * transport, network error) must not fail the underlying job.
 */
export async function sendAgentRunSummaryEmail(
  payload: AgentRunSummaryEmailPayload,
): Promise<{ success: boolean; error?: string }> {
  const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #1f2937; border-radius: 16px; background-color: #090d16; color: #f3f4f6;">
          <div style="text-align: center; margin-bottom: 24px;">
            <h1 style="color: #f97316; margin: 0; font-size: 24px;">LayerFlow Agent Summary</h1>
            <p style="color: #9ca3af; font-size: 14px; margin-top: 4px;">${
                payload.status === "succeeded"
                  ? "Your agent finished a run"
                  : payload.status === "waiting_input"
                    ? "Your agent stopped — it needs something from you"
                    : "One of your agents needs attention"
              }</p>
          </div>

          <p style="font-size: 16px; color: #e5e7eb;">Hi <strong>${esc(payload.userName)}</strong>,</p>

          <div style="background-color: #111827; border: 1px solid #374151; border-radius: 12px; padding: 16px; margin: 20px 0;">
            <p style="margin: 0; font-size: 13px; color: #9ca3af;">Agent</p>
            <p style="margin: 4px 0 0 0; font-size: 16px; color: #f3f4f6; font-weight: 600;">${esc(payload.agentName)}</p>

            <div style="margin-top: 12px; padding-top: 12px; border-top: 1px solid #1f2937;">
              <p style="margin: 0 0 8px 0; font-size: 13px; color: #9ca3af;"><strong>Status:</strong></p>
              <span style="display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; ${
                payload.status === "succeeded"
                  ? "background-color: rgba(16,185,129,0.15); color: #34d399;"
                  : payload.status === "waiting_input"
                    ? "background-color: rgba(245,158,11,0.15); color: #fbbf24;"
                    : "background-color: rgba(244,63,94,0.15); color: #fb7185;"
              }">${payload.status === "succeeded" ? "Completed" : payload.status === "waiting_input" ? "Waiting on you" : "Failed"}</span>
            </div>

            <div style="margin-top: 12px; padding-top: 12px; border-top: 1px solid #1f2937;">
              <p style="margin: 0 0 8px 0; font-size: 13px; color: #9ca3af;"><strong>Summary:</strong></p>
              <p style="margin: 0; font-size: 14px; color: #d1d5db; white-space: pre-wrap; line-height: 1.6;">${esc(payload.summary)}</p>
            </div>

            ${
              payload.output && payload.status === "succeeded"
                ? `
              <div style="margin-top: 12px; padding-top: 12px; border-top: 1px solid #1f2937;">
                <p style="margin: 0 0 8px 0; font-size: 13px; color: #9ca3af;"><strong>Result:</strong></p>
                <pre style="margin: 0; padding: 12px; background-color: #0b1220; border: 1px solid #1f2937; border-radius: 8px; font-family: -apple-system, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.6; color: #e5e7eb; white-space: pre-wrap; word-break: break-word; max-height: 520px; overflow: hidden;">${esc(payload.output.slice(0, INLINE_RESULT_CHARS))}${payload.output.length > INLINE_RESULT_CHARS ? "\n\n… truncated — the full result is attached or linked below" : ""}</pre>
              </div>`
                : ""
            }

            ${payload.attachment ? `
              <div style="margin-top: 12px; padding-top: 12px; border-top: 1px solid #1f2937;">
                <p style="margin: 0; font-size: 12px; color: #9ca3af;">
                  Full result attached: <strong style="color: #d1d5db;">${esc(payload.attachment.filename)}</strong>
                </p>
              </div>` : ""}

            ${(payload.model ?? payload.costUsd) ? `
              <div style="margin-top: 12px; padding-top: 12px; border-top: 1px solid #1f2937; display: flex; gap: 16px; flex-wrap: wrap;">
                ${payload.model ? `<p style="margin: 0; font-size: 12px; color: #9ca3af;">Model: <strong style="color: #d1d5db;">${esc(payload.model)}</strong></p>` : ""}
                ${typeof payload.costUsd === "number" ? `<p style="margin: 0; font-size: 12px; color: #9ca3af;">Cost: <strong style="color: #d1d5db;">$${payload.costUsd.toFixed(4)}</strong></p>` : ""}
              </div>
            ` : ""}
          </div>

          ${payload.detailsUrl ? `
            <div style="text-align: center; margin: 24px 0;">
              <a href="${esc(payload.detailsUrl)}" style="display: inline-block; background-color: #f97316; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 12px; font-size: 14px; font-weight: 600;">Open agent in LayerFlow</a>
            </div>
          ` : ""}

          <p style="font-size: 13px; color: #6b7280; text-align: center; margin-top: 32px;">
            Sent automatically by LayerFlow · Manage approval-gated agents at app.layerflow.dev/agents
          </p>
        </div>
      `;

  // Attach only when there is something worth attaching. A 0-byte or
  // missing-content attachment is worse than none: mail clients render it
  // as a broken paperclip and people report the email as corrupt.
  const attachments = payload.attachment?.content
    ? [
        {
          filename: payload.attachment.filename,
          content: payload.attachment.content,
          contentType: "application/pdf",
        },
      ]
    : undefined;

  const result = await sendEmail({
    to: payload.to,
    subject: subjectFor(payload),
    html,
    text: `${subjectFor(payload)}\n\n${payload.summary}${payload.detailsUrl ? `\n\n${payload.detailsUrl}` : ""}`,
    ...(attachments ? { attachments } : {}),
  });
  if (!result.sent && !result.skipped) {
    logger.error({ to: payload.to, err: result.error }, "Failed to send agent run summary email");
  }
  return result.sent ? { success: true } : { success: false, error: result.error ?? "email not sent" };
}
