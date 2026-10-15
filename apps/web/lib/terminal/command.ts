/**
 * Pure helpers for parsing a generated patch, in the browser.
 *
 * Everything that *builds* a command moved to the API
 * (apps/api/src/services/terminal/patches.ts). The apply command used to be
 * assembled here and shipped to the device as a device-command — which meant
 * the shell-quoting rules, the part that stops a diff's backticks and quotes
 * from escaping into a shell, lived in the client. The server is what executes
 * it, so that is where they live now, with their tests.
 *
 * What remains is parsing: pulling a diff out of a model response and deciding
 * whether it is one. Neither touches the network, so both stay trivially
 * testable here.
 */

/** Strip a leading ```diff fence and trailing ``` the model may leave behind. */
function stripFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:diff|patch)?[ \t]*\r?\n/i, "")
    .replace(/```[\s]*$/i, "")
    .trim();
}

/**
 * Pull a unified diff out of a model response.
 *
 * Models wrap the diff in a fence most of the time and occasionally do not, so
 * both shapes have to be handled — a fence means take only its body, no fence
 * means the whole response is the diff.
 */
export function extractPatch(raw: string): string {
  const trimmed = raw.trim();
  const fence = trimmed.match(/```(?:diff|patch)?[ \t]*\r?\n([\s\S]*?)```/i);
  return fence ? fence[1].trim() : stripFences(trimmed);
}

/**
 * Heuristic: does this look like a unified diff `git apply` would accept?
 *
 * Advisory only. It exists so a bad generation is visibly bad before someone
 * tries to apply it — the authoritative check is `git apply --check` on the
 * device, which the apply command runs before it touches anything.
 */
export function looksLikePatch(value: string): boolean {
  const hasGitHeader = /(^|\n)diff --git /.test(value);
  const hasUnifiedMarkers =
    /(^|\n)--- /.test(value) && /(^|\n)\+\+\+ /.test(value) && /(^|\n)@@ /.test(value);
  return hasGitHeader || hasUnifiedMarkers;
}
