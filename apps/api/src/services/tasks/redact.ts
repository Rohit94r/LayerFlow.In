/**
 * Redaction for task-event text that crosses from a developer's machine into
 * the cloud (summaries, command lines, test output). Credential-shaped values
 * are replaced, whatever field they sit in; structure and numbers are kept.
 */

const REDACTED = "[redacted]";

const VALUE_PATTERNS: RegExp[] = [
  // Provider and LayerFlow keys, bearer tokens.
  /\b(sk-[A-Za-z0-9_-]{8,}|sk_(live|test)_[A-Za-z0-9]{8,}|gsk_[A-Za-z0-9_-]{8,}|lf_live_[A-Za-z0-9_-]{8,}|re_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,})/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // GitHub, GitLab, Slack, AWS access key ids, npm tokens.
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{30,})\b/g,
  // JWTs.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // PEM private keys.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // Credentials in URLs: scheme://user:pass@host
  /(?<=[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/gi,
];

/** NAME=value / "name": "value" assignments whose name says secret. */
const ASSIGNMENT = /\b([A-Za-z0-9_]*(?:SECRET|PASSWORD|PASSWD|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*)(\s*[=:]\s*)("?)([^\s"']{4,})\3/gi;

export function redactText(text: string): string {
  let out = text.replace(/\u0000/g, "");
  for (const pattern of VALUE_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out.replace(ASSIGNMENT, (_m, name: string, sep: string, quote: string) => `${name}${sep}${quote}${REDACTED}${quote}`);
  return out;
}

/** Redact every string in a JSON value (keys are kept; numbers untouched). */
export function redactData(value: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((v) => redactData(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactData(v, depth + 1);
    return out;
  }
  return value;
}
