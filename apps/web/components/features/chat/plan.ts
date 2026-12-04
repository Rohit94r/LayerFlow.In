/**
 * Parse a Plan-mode reply into a task draft. The assistant is asked for these
 * Markdown sections (apps/api/src/services/chat/plan.ts):
 *   ## Goal / ## Requirements / ## Affected files / ## Steps / ## Acceptance tests
 * Parsing is forgiving (heading level, case, "Files" / "Tests" aliases); the
 * user edits the result before it is saved.
 */

export interface PlanDraft {
  title: string;
  requirements: string;
  proposedFiles: Array<{ path: string; reason?: string }>;
  acceptanceTests: string[];
}

type Section = "goal" | "requirements" | "files" | "steps" | "tests";

function sectionOf(heading: string): Section | null {
  const h = heading.toLowerCase();
  if (/\bgoal\b|objective/.test(h)) return "goal";
  if (/requirement/.test(h)) return "requirements";
  if (/file/.test(h)) return "files";
  if (/acceptance|test|verif/.test(h)) return "tests";
  if (/step|plan/.test(h)) return "steps";
  return null;
}

function bullet(line: string): string | null {
  const m = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
  return m ? m[1]!.trim() : null;
}

function stripTicks(s: string): string {
  return s.replace(/^`+|`+$/g, "").trim();
}

export function parsePlan(markdown: string): PlanDraft {
  const sections: Record<Section, string[]> = { goal: [], requirements: [], files: [], steps: [], tests: [] };
  let current: Section | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line) ?? /^\s*\*\*(.+?)\*\*:?\s*$/.exec(line);
    if (heading) {
      current = sectionOf(heading[1]!);
      continue;
    }
    if (current && line.trim()) sections[current].push(line);
  }

  const goal = sections.goal.map((l) => bullet(l) ?? l.trim()).join(" ").trim();
  const firstLine = markdown.split(/\r?\n/).find((l) => l.trim() && !/^\s*#/.test(l))?.trim() ?? "";
  const title = (goal || firstLine || "New task").replace(/^[-*]\s+/, "").replace(/\.$/, "").slice(0, 200);

  const proposedFiles: PlanDraft["proposedFiles"] = [];
  for (const line of sections.files) {
    const item = bullet(line);
    if (!item) continue;
    const m = /^`([^`]+)`\s*(?:[—–:-]+\s*(.*))?$/.exec(item) ?? /^(\S+)\s*(?:[—–:-]+\s*(.*))?$/.exec(item);
    if (!m) continue;
    const path = stripTicks(m[1]!);
    if (!path || proposedFiles.some((f) => f.path === path)) continue;
    proposedFiles.push({ path: path.slice(0, 500), ...(m[2]?.trim() ? { reason: m[2].trim().slice(0, 500) } : {}) });
  }

  const acceptanceTests = sections.tests
    .map((l) => bullet(l))
    .filter((t): t is string => Boolean(t))
    .map((t) => (/^`[^`]+`$/.test(t) ? stripTicks(t) : t))
    .slice(0, 100);

  const reqLines = sections.requirements.map((l) => l.trimEnd());
  const stepLines = sections.steps.map((l) => l.trimEnd());
  const requirements = [
    goal ? `Goal: ${goal}` : "",
    reqLines.length ? `Requirements:\n${reqLines.join("\n")}` : "",
    stepLines.length ? `Steps:\n${stepLines.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 20_000);

  return { title, requirements: requirements || markdown.slice(0, 20_000), proposedFiles, acceptanceTests };
}

/** Commands the terminal side offers (the lf CLI adds them). */
export function lfTaskCommands(taskId: string): string[] {
  return ["lf tasks", `lf task accept ${taskId}`];
}

/** A reply that has the Plan-mode shape (for threads reloaded from the server). */
export function looksLikePlan(markdown: string): boolean {
  return /^\s*#{1,6}\s+.*files?/im.test(markdown) && /^\s*#{1,6}\s+.*(acceptance|tests?)/im.test(markdown);
}
