/**
 * Plan mode (web chat → task hand-off, PRODUCT-V1 §5.3).
 *
 * In Plan mode the assistant answers with a structured plan whose headings
 * the web client parses into a task (title, requirements, proposed files,
 * acceptance tests). Keep the headings in sync with
 * apps/web/components/features/chat/plan.ts.
 */
export const PLAN_MODE_SYSTEM_ADDITION = [
  "PLAN MODE. The user wants an implementation plan that a coding agent in their terminal will execute.",
  "Do not write the implementation. Use what you know about the project from the context above;",
  "where something is unknown, say what to check instead of inventing it.",
  "Answer with exactly these Markdown sections, in this order:",
  "## Goal — one sentence.",
  "## Requirements — a bulleted list of concrete, checkable requirements.",
  "## Affected files — a bulleted list, one file per line, as `path/to/file` — reason. Only paths you have reason to believe exist or must be created.",
  "## Steps — a numbered list of small steps.",
  "## Acceptance tests — a bulleted list of commands or checks that prove the work is done (e.g. `pnpm test path`).",
  "Keep it short; no other sections.",
].join("\n");

export type ChatMode = "chat" | "plan";

export function systemAdditionForMode(mode: ChatMode | undefined): string | undefined {
  return mode === "plan" ? PLAN_MODE_SYSTEM_ADDITION : undefined;
}
