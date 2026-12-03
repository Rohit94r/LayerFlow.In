/**
 * Why a chat reply was refused, in the terms the user can act on.
 *
 *   limit     — 402: the plan's AI spend cap for this period is used up.
 *               The way forward is a bigger plan or the user's own key.
 *   suspended — 403: an operator suspended the account.
 *   paused    — 403/503: an operator paused AI for everyone (kill switch).
 *
 * Codes are matched loosely on purpose: the gateway names them, and a new
 * spelling (`ai_paused`, `platform_ai_paused`, `account_suspended`, …) should
 * still land on the right notice rather than a raw error string.
 */
export type ChatBlockKind = "limit" | "suspended" | "paused";

export type ChatBlock = { kind: ChatBlockKind; message: string };

const LIMIT_CODES = new Set([
  "budget_exceeded",
  "demo_daily_limit_reached",
  "plan_required",
  "spend_cap_reached",
  "cap_reached",
  "cap_exceeded",
  "trial_exhausted",
  "quota_exceeded",
  "usage_limit_reached",
]);

/**
 * Classify a refused chat request. `status` is the HTTP status (0 when the
 * error came from an `error` frame inside the stream).
 */
export function chatBlockFor(status: number, code: string, message: string): ChatBlock | null {
  const c = code.toLowerCase();
  const text = `${c} ${message.toLowerCase()}`;

  if (/suspend/.test(text) && (status === 403 || status === 0 || /suspend/.test(c))) {
    return {
      kind: "suspended",
      message: "Your account is suspended, so AI requests are turned off. Contact support if you think this is a mistake.",
    };
  }

  if (
    /(ai|agents?)_?(paused|disabled|off)|kill_?switch/.test(c) ||
    ((status === 403 || status === 503) && /paused|kill switch/.test(text))
  ) {
    return {
      kind: "paused",
      message: "AI responses are paused on LayerFlow right now. Your chats are safe; try again a little later.",
    };
  }

  if (status === 402 || LIMIT_CODES.has(c)) {
    return {
      kind: "limit",
      message: message && !/^request failed|^payment required$/i.test(message)
        ? message
        : "You've used this period's AI allowance on your plan.",
    };
  }

  return null;
}
