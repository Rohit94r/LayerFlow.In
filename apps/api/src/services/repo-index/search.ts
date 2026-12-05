import { sql } from "drizzle-orm";
import { logger } from "../../config/logger";
import { db } from "../../db/client";
import { estimateTokens } from "../intelligence/analyze";
import { embedText } from "../search/embeddings";

/** Chunks injected into a chat turn. */
export const CODE_TOP_K = 8;
const CANDIDATES = 30;
/** Vector hits below this cosine similarity are noise, not matches. */
const MIN_SIMILARITY = 0.12;
const RRF_K = 60;
const MAX_CHUNKS_PER_FILE = 2;

export interface CodeHit {
  path: string;
  source: "local" | "github";
  startLine: number;
  endLine: number;
  content: string;
  score: number;
}

const STOPWORDS = new Set(
  "the a an and or of to in on for with is are was were be been how what why when where which who does do did can could should would this that these those it its into from by as at not no yes please about i me my we our you your there here".split(
    " ",
  ),
);

/** OR-joined, tsquery-safe terms from a natural-language message. */
export function lexicalTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const raw of query.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
    if (STOPWORDS.has(raw)) continue;
    if (raw.length < 3 && !/^\d+$/.test(raw)) continue;
    terms.add(raw);
    if (terms.size >= 16) break;
  }
  return [...terms];
}

interface Row {
  id: string;
  path: string;
  source: "local" | "github";
  start_line: number;
  end_line: number;
  content: string;
}

async function lexicalRows(workspaceId: string, projectId: string, terms: string[]): Promise<Row[]> {
  if (terms.length === 0) return [];
  const tsq = terms.map((t) => `${t}:*`).join(" | ");
  const res = await db.execute(sql`
    SELECT c.id, f.path, f.source, c.start_line, c.end_line, c.content
    FROM project_file_chunks c
    JOIN project_files f ON f.id = c.file_id
    CROSS JOIN to_tsquery('simple', ${tsq}) q
    WHERE c.project_id = ${projectId} AND c.workspace_id = ${workspaceId} AND c.tsv @@ q
    ORDER BY ts_rank_cd(c.tsv, q) DESC, c.id
    LIMIT ${CANDIDATES}`);
  return res.rows as unknown as Row[];
}

async function vectorRows(workspaceId: string, projectId: string, query: string): Promise<Row[]> {
  try {
    const { vector, model } = await embedText(workspaceId, query);
    const literal = `[${vector.join(",")}]`;
    const res = await db.execute(sql`
      SELECT c.id, f.path, f.source, c.start_line, c.end_line, c.content,
             1 - (c.embedding <=> ${literal}::vector) AS similarity
      FROM project_file_chunks c
      JOIN project_files f ON f.id = c.file_id
      WHERE c.project_id = ${projectId} AND c.workspace_id = ${workspaceId}
        AND c.embedding IS NOT NULL AND c.embedding_model = ${model}
      ORDER BY c.embedding <=> ${literal}::vector
      LIMIT ${CANDIDATES}`);
    return (res.rows as unknown as Array<Row & { similarity: number }>).filter((r) => Number(r.similarity) >= MIN_SIMILARITY);
  } catch (err) {
    logger.warn({ err, projectId }, "code vector search failed; lexical only");
    return [];
  }
}

/**
 * Hybrid retrieval over one project's chunks: tsvector rank and vector cosine
 * are merged by reciprocal rank, then de-duplicated per file (at most two
 * non-overlapping chunks of a file) and cut at `limit` chunks / `maxTokens`.
 * Scoped by workspace AND project in SQL; nothing here reads another project.
 */
export async function searchProjectCode(input: {
  workspaceId: string;
  projectId: string;
  query: string;
  limit?: number;
  maxTokens?: number;
}): Promise<CodeHit[]> {
  const { workspaceId, projectId } = input;
  const query = input.query.trim().slice(0, 2_000);
  if (!query) return [];
  const [lex, vec] = await Promise.all([
    lexicalRows(workspaceId, projectId, lexicalTerms(query)),
    vectorRows(workspaceId, projectId, query),
  ]);

  const merged = new Map<string, { row: Row; score: number }>();
  for (const list of [lex, vec]) {
    list.forEach((row, rank) => {
      const entry = merged.get(row.id) ?? { row, score: 0 };
      entry.score += 1 / (RRF_K + rank + 1);
      merged.set(row.id, entry);
    });
  }
  const ranked = [...merged.values()].sort((a, b) => b.score - a.score);

  const hits: CodeHit[] = [];
  const perFile = new Map<string, CodeHit[]>();
  let tokens = 0;
  const limit = input.limit ?? CODE_TOP_K;
  for (const { row, score } of ranked) {
    if (hits.length >= limit) break;
    const key = `${row.source}:${row.path}`;
    const taken = perFile.get(key) ?? [];
    if (taken.length >= MAX_CHUNKS_PER_FILE) continue;
    const start = Number(row.start_line);
    const end = Number(row.end_line);
    if (taken.some((h) => start <= h.endLine && end >= h.startLine)) continue;
    const cost = estimateTokens(row.content);
    if (input.maxTokens && tokens + cost > input.maxTokens) {
      if (hits.length > 0) continue;
    }
    const hit: CodeHit = { path: row.path, source: row.source, startLine: start, endLine: end, content: row.content, score };
    taken.push(hit);
    perFile.set(key, taken);
    hits.push(hit);
    tokens += cost;
  }
  return hits;
}

export function citationOf(hit: Pick<CodeHit, "path" | "startLine" | "endLine">): string {
  return `${hit.path}:${hit.startLine}-${hit.endLine}`;
}

export const CODE_BLOCK_PREFIX = "Relevant code from this project's repository";

/** The "Relevant code" system block, with the citation instruction. */
export function formatCodeContext(hits: CodeHit[]): string {
  const blocks = hits.map((h) => `[${citationOf(h)}]\n${h.content}`);
  return [
    `${CODE_BLOCK_PREFIX} (retrieved for the user's latest message):`,
    "When your answer relies on one of these snippets, cite it exactly as `path:startLine-endLine` (for example `src/app.ts:10-40`), in backticks. Only cite files and line ranges shown here; if the snippets do not answer the question, say so instead of guessing.",
    ...blocks,
  ].join("\n\n");
}
