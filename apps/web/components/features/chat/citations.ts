/**
 * Code citations in chat replies: `path:startLine-endLine` (or `path:line`).
 * Retrieval injects snippets labelled this way and tells the model to cite
 * them in the same form (apps/api/src/services/repo-index/search.ts).
 */

export interface Citation {
  path: string;
  startLine: number;
  endLine: number;
}

const EXT =
  "ts|tsx|js|jsx|mjs|cjs|go|py|rs|java|kt|rb|php|c|h|cpp|cc|hpp|cs|swift|sql|sh|md|json|yaml|yml|toml|css|html|vue|svelte|tf|proto|txt";
const BODY = `((?:[\\w@+.-]+/)*[\\w@+.-]+\\.(?:${EXT})):(\\d+)(?:-(\\d+))?`;

function toCitation(path: string, a: string, b: string | undefined): Citation | null {
  const start = Number(a);
  const end = b ? Number(b) : start;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null;
  if (path.split("/").includes("..")) return null;
  return { path, startLine: start, endLine: end };
}

/** The citation when `text` is exactly one (an inline-code span), else null. */
export function parseCitation(text: string): Citation | null {
  const m = new RegExp(`^${BODY}$`).exec(text.trim());
  return m ? toCitation(m[1]!, m[2]!, m[3]) : null;
}

export type CitationPart = string | { citation: Citation; raw: string };

/** Split plain text into text and citation parts. */
export function splitCitations(text: string): CitationPart[] {
  const re = new RegExp(`(?<![\\w./@+-])${BODY}(?!\\w)`, "g");
  const parts: CitationPart[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const citation = toCitation(m[1]!, m[2]!, m[3]);
    if (!citation) continue;
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push({ citation, raw: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function citationLabel(c: Citation): string {
  return c.startLine === c.endLine ? `${c.path}:${c.startLine}` : `${c.path}:${c.startLine}-${c.endLine}`;
}

/**
 * Stored chunks overlap by ~10 lines; rebuild the file as numbered lines,
 * showing each line once.
 */
export function mergeChunkLines(
  chunks: Array<{ idx: number; startLine: number; content: string }>,
): Array<{ n: number; text: string }> {
  const out: Array<{ n: number; text: string }> = [];
  let last = 0;
  for (const chunk of [...chunks].sort((a, b) => a.idx - b.idx)) {
    chunk.content.split("\n").forEach((text, i) => {
      const n = chunk.startLine + i;
      if (n > last) {
        out.push({ n, text });
        last = n;
      }
    });
  }
  return out;
}
