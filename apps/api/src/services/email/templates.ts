/** Plain, dependency-free HTML email templates. */

function formatDollars(micro: number): string {
  return `$${(micro / 1_000_000).toFixed(2)}`;
}

/**
 * Escape a value for HTML. Anything a user or a model chose — names, model
 * output — goes through this, or it can put markup into someone's inbox.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const ALERT_FOOTER =
  "You receive these alerts as a workspace owner. Manage budgets in your LayerFlow settings.";

function layout(title: string, bodyHtml: string, footer: string = ALERT_FOOTER): string {
  return `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
    <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;border:1px solid #e5e7eb">
      <p style="margin:0 0 16px;font-size:13px;letter-spacing:0.08em;text-transform:uppercase;color:#6b7280">LayerFlow</p>
      <h1 style="margin:0 0 16px;font-size:20px">${title}</h1>
      ${bodyHtml}
      <p style="margin:24px 0 0;font-size:12px;color:#9ca3af">${footer}</p>
    </div>
  </body>
</html>`;
}

export function budgetWarningEmail(args: {
  workspaceName: string;
  percentUsed: number;
  spentMicro: number;
  limitMicro: number;
  period: string;
}): { subject: string; html: string; text: string } {
  const pct = Math.floor(args.percentUsed);
  const subject = `LayerFlow: ${args.workspaceName} is at ${pct}% of its monthly budget`;
  const line =
    `Workspace "${args.workspaceName}" has used ${formatDollars(args.spentMicro)} of its ` +
    `${formatDollars(args.limitMicro)} budget for ${args.period} (${pct}%).`;
  return {
    subject,
    html: layout(
      `Budget at ${pct}%`,
      `<p style="margin:0 0 12px;font-size:14px;line-height:1.6">${line}</p>
       <p style="margin:0;font-size:14px;line-height:1.6">Calls keep working until the limit is reached. Raise the limit or watch usage if this is unexpected.</p>`,
    ),
    text: `${line}\nCalls keep working until the limit is reached.`,
  };
}

export function budgetBlockedEmail(args: {
  workspaceName: string;
  spentMicro: number;
  limitMicro: number;
  period: string;
}): { subject: string; html: string; text: string } {
  const subject = `LayerFlow: ${args.workspaceName} hit its monthly budget — calls are blocked`;
  const line =
    `Workspace "${args.workspaceName}" has consumed its full ${formatDollars(args.limitMicro)} ` +
    `budget for ${args.period}. New model calls return 402 until the limit is raised.`;
  return {
    subject,
    html: layout(
      "Budget fully consumed",
      `<p style="margin:0 0 12px;font-size:14px;line-height:1.6">${line}</p>
       <p style="margin:0;font-size:14px;line-height:1.6">Raise the monthly limit in Budget settings to resume immediately.</p>`,
    ),
    text: line,
  };
}

export function weeklyDigestEmail(args: {
  workspaceName: string;
  weekLabel: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costMicro: number;
  topModels: Array<{ model: string; costMicro: number; requests: number }>;
}): { subject: string; html: string; text: string } {
  const subject = `LayerFlow weekly digest — ${args.workspaceName} (${args.weekLabel})`;
  const modelRows = args.topModels
    .map(
      (m) =>
        `<tr><td style="padding:6px 0;font-size:13px">${m.model}</td>` +
        `<td style="padding:6px 0;font-size:13px;text-align:right">${m.requests}</td>` +
        `<td style="padding:6px 0;font-size:13px;text-align:right">${formatDollars(m.costMicro)}</td></tr>`,
    )
    .join("");
  const html = layout(
    `Your week in review (${args.weekLabel})`,
    `<p style="margin:0 0 16px;font-size:14px;line-height:1.6">
       ${args.requests} model calls · ${args.inputTokens.toLocaleString()} input tokens ·
       ${args.outputTokens.toLocaleString()} output tokens · ${formatDollars(args.costMicro)} total spend.
     </p>
     ${
       args.topModels.length > 0
         ? `<table style="width:100%;border-collapse:collapse;border-top:1px solid #e5e7eb">
             <tr><th style="padding:8px 0;font-size:12px;text-align:left;color:#6b7280">Model</th>
                 <th style="padding:8px 0;font-size:12px;text-align:right;color:#6b7280">Calls</th>
                 <th style="padding:8px 0;font-size:12px;text-align:right;color:#6b7280">Spend</th></tr>
             ${modelRows}
           </table>`
         : `<p style="margin:0;font-size:14px;color:#6b7280">No model calls this week.</p>`
     }`,
  );
  const text =
    `${args.workspaceName} — week ${args.weekLabel}: ${args.requests} calls, ` +
    `${formatDollars(args.costMicro)} spend.`;
  return { subject, html, text };
}

export function runawayAlertEmail(args: {
  workspaceName: string;
  keyName: string;
  model: string;
  count: number;
  cooldownSeconds: number;
}): { subject: string; html: string; text: string } {
  const minutes = Math.max(1, Math.round(args.cooldownSeconds / 60));
  const subject = `LayerFlow: auto-paused an API key (${args.count} identical calls)`;
  const line =
    `The API key "${args.keyName}" sent ${args.count} identical requests to ${args.model} in a short ` +
    `window — a classic runaway-loop signature. LayerFlow paused the key for ${minutes} min.`;
  return {
    subject,
    html: layout(
      "Runaway loop auto-paused",
      `<p style="margin:0 0 12px;font-size:14px;line-height:1.6">${line}</p>
       <p style="margin:0;font-size:14px;line-height:1.6">Requests resume automatically after the cooldown. If this is a buggy loop, fix the code — and consider a monthly budget as a hard backstop.</p>`,
    ),
    text: line,
  };
}

export function inviteEmail(args: {
  workspaceName: string;
  invitedByEmail: string;
  role: "admin" | "member";
  inviteUrl: string;
  expiresAt: string;
}): { subject: string; html: string; text: string } {
  const subject = `${args.invitedByEmail} invited you to ${args.workspaceName} on LayerFlow`;
  const roleLabel = args.role === "admin" ? "an admin" : "a member";
  // The workspace name is chosen by whoever sends the invite, to any address.
  const workspace = escapeHtml(args.workspaceName);
  const html = layout(
    `You're invited to ${workspace}`,
    `<p style="margin:0 0 16px;font-size:14px;line-height:1.6">
       ${escapeHtml(args.invitedByEmail)} invited you to join <strong>${workspace}</strong> on LayerFlow as ${roleLabel}.
     </p>
     <p style="margin:0 0 24px;font-size:14px;line-height:1.6">
       Click below to accept. The invite expires on ${escapeHtml(args.expiresAt)}.
     </p>
     <a href="${escapeHtml(args.inviteUrl)}"
        style="display:inline-block;padding:12px 20px;border-radius:8px;background:#f97316;color:#fff;font-size:14px;font-weight:600;text-decoration:none">
       Accept invitation
     </a>
     <p style="margin:16px 0 0;font-size:12px;color:#6b7280">
       No account yet? Create one first, then open the link again.
     </p>`,
  );
  const text =
    `${args.invitedByEmail} invited you to join ${args.workspaceName} on LayerFlow as ${roleLabel}. ` +
    `Accept here: ${args.inviteUrl}`;
  return { subject, html, text };
}

const ACCOUNT_FOOTER = "If you did not ask for this, you can ignore this email.";

function linkEmail(title: string, intro: string, cta: string, url: string): string {
  return layout(
    title,
    `<p style="margin:0 0 24px;font-size:14px;line-height:1.6">${intro}</p>
     <a href="${escapeHtml(url)}"
        style="display:inline-block;padding:12px 20px;border-radius:8px;background:#f97316;color:#fff;font-size:14px;font-weight:600;text-decoration:none">
       ${cta}
     </a>
     <p style="margin:16px 0 0;font-size:12px;color:#6b7280;word-break:break-all">${escapeHtml(url)}</p>`,
    ACCOUNT_FOOTER,
  );
}

export function verifyEmailEmail(args: { url: string }): { subject: string; html: string; text: string } {
  return {
    subject: "Confirm your email for LayerFlow",
    html: linkEmail(
      "Confirm your email",
      "Confirm this address to finish creating your LayerFlow account.",
      "Confirm email",
      args.url,
    ),
    text: `Confirm your email for LayerFlow: ${args.url}`,
  };
}

export function resetPasswordEmail(args: { url: string }): { subject: string; html: string; text: string } {
  return {
    subject: "Reset your LayerFlow password",
    html: linkEmail(
      "Reset your password",
      "Someone asked to reset the password for this LayerFlow account. The link works once and expires in an hour.",
      "Choose a new password",
      args.url,
    ),
    text: `Reset your LayerFlow password (the link expires in an hour): ${args.url}`,
  };
}
