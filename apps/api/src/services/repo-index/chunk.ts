import { INDEX_CHUNK_LINES, INDEX_CHUNK_OVERLAP_LINES, INDEX_MAX_CHUNK_CHARS } from "@layerflow/contracts";

export interface TextChunk {
  idx: number;
  startLine: number;
  endLine: number;
  content: string;
}

/**
 * Split text into chunks of about `INDEX_CHUNK_LINES` lines with an
 * `INDEX_CHUNK_OVERLAP_LINES`-line overlap, always on line boundaries. A
 * chunk also ends early when the next line would push it past
 * `INDEX_MAX_CHUNK_CHARS`; a single longer line is cut into pieces.
 */
export function chunkText(text: string): TextChunk[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const pieces: Array<{ line: number; text: string }> = [];
  lines.forEach((l, i) => {
    if (l.length <= INDEX_MAX_CHUNK_CHARS) pieces.push({ line: i + 1, text: l });
    else for (let o = 0; o < l.length; o += INDEX_MAX_CHUNK_CHARS) pieces.push({ line: i + 1, text: l.slice(o, o + INDEX_MAX_CHUNK_CHARS) });
  });

  const chunks: TextChunk[] = [];
  let start = 0;
  while (start < pieces.length) {
    let end = start;
    let chars = 0;
    while (end < pieces.length && end - start < INDEX_CHUNK_LINES) {
      const add = pieces[end]!.text.length + 1;
      if (end > start && chars + add > INDEX_MAX_CHUNK_CHARS) break;
      chars += add;
      end += 1;
    }
    const slice = pieces.slice(start, end);
    const content = slice.map((p) => p.text).join("\n");
    if (content.trim().length > 0) {
      chunks.push({ idx: chunks.length, startLine: slice[0]!.line, endLine: slice[slice.length - 1]!.line, content });
    }
    if (end >= pieces.length) break;
    start = Math.max(start + 1, end - INDEX_CHUNK_OVERLAP_LINES);
  }
  return chunks;
}
