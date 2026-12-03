import { logger } from "../../config/logger";
import { resolveBackgroundKey } from "../ai/metered";
import { estimateTokens } from "../intelligence/analyze";
import { budgetRelease, budgetReserve, budgetSettle } from "../runs/budget-hook";

/**
 * Text → vector embedding, with two interchangeable backends:
 *
 * 1. **OpenAI** (`text-embedding-3-small`, 1536 dims) — used with the
 *    workspace's own (BYOK) OpenAI key, else the platform OpenAI key when
 *    managed access allows it. Every call is metered (reserve → settle), so
 *    platform spend counts against the plan and global caps.
 * 2. **Local hash embedding** (`local-hash-v1`, 1536 dims) — a deterministic,
 *    dependency-free fallback so search works offline. See README.md in this
 *    folder for how it works and its limitations.
 *
 * IMPORTANT: vectors from different models live in different "spaces" and
 * must never be compared with each other. Every stored embedding records its
 * model, and similarity queries always filter on the same model that produced
 * the query vector.
 */

/** Must match the vector(1536) column on memory_embeddings. */
export const EMBEDDING_DIMENSIONS = 1536;

export const LOCAL_EMBEDDING_MODEL = "local-hash-v1";
export const OPENAI_EMBEDDING_MODEL = "text-embedding-3-small";
/** text-embedding-3-small list price: $0.02 per 1M input tokens. */
export const OPENAI_EMBEDDING_PRICE_PER_MTOK_MICRO = 20_000;

const embeddingCostMicro = (tokens: number) =>
  Math.ceil((tokens * OPENAI_EMBEDDING_PRICE_PER_MTOK_MICRO) / 1_000_000);

export interface EmbeddingResult {
  vector: number[];
  /** Model that actually produced the vector, e.g. "local-hash-v1". */
  model: string;
}

export interface Embedder {
  embed(text: string): Promise<EmbeddingResult>;
}

// ── Local fallback: deterministic hash-ngram embedding ───────────────────────

/** FNV-1a 32-bit hash — fast, deterministic, no dependencies. */
function fnv1a(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic "bag of hashed features" embedding:
 * each word and each character-trigram is hashed to a dimension (and a sign),
 * accumulated, then L2-normalized. Same text always gives the same vector;
 * texts sharing words/trigrams end up with higher cosine similarity.
 */
export function localEmbed(text: string): number[] {
  const vector = new Float64Array(EMBEDDING_DIMENSIONS);
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

  const addFeature = (feature: string, weight: number) => {
    const hash = fnv1a(feature);
    const dim = hash % EMBEDDING_DIMENSIONS;
    // Use one hash bit as the sign so unrelated features cancel out instead
    // of all piling up positively (a cheap random projection).
    const sign = (hash >>> 16) & 1 ? 1 : -1;
    vector[dim] += sign * weight;
  };

  for (const token of tokens) {
    addFeature(`word:${token}`, 1);
    for (let i = 0; i + 3 <= token.length; i++) {
      addFeature(`tri:${token.slice(i, i + 3)}`, 0.5);
    }
  }

  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return Array.from(vector, (value) => value / norm);
}

// ── OpenAI backend ────────────────────────────────────────────────────────────

const OPENAI_BASE_URL = "https://api.openai.com/v1";

async function openaiEmbed(
  text: string,
  key: { apiKey: string; baseUrl?: string },
): Promise<{ vector: number[]; tokens: number }> {
  const res = await fetch(`${(key.baseUrl ?? OPENAI_BASE_URL).replace(/\/$/, "")}/embeddings`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: OPENAI_EMBEDDING_MODEL,
      input: text,
      dimensions: EMBEDDING_DIMENSIONS,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`OpenAI embeddings failed: ${res.status} ${await res.text()}`);
  }
  const json = (await res.json()) as {
    data: { embedding: number[] }[];
    usage?: { prompt_tokens?: number };
  };
  return { vector: json.data[0].embedding, tokens: json.usage?.prompt_tokens ?? 0 };
}

const localResult = (text: string): EmbeddingResult => ({
  vector: localEmbed(text),
  model: LOCAL_EMBEDDING_MODEL,
});

/**
 * Pick the best available embedder for a workspace. If the OpenAI call is
 * refused by the budget or fails at runtime (offline, bad key), we fall back
 * to the local embedding so the API never hard-fails on embeddings.
 */
export async function resolveEmbedder(workspaceId: string): Promise<Embedder> {
  const key = await resolveBackgroundKey(workspaceId, "openai");
  if (!key) return { embed: async (text) => localResult(text) };

  return {
    embed: async (text) => {
      const input = text.slice(0, 8_000); // stay well under the token limit
      const estTokens = estimateTokens(input);
      const reservation = await budgetReserve({
        workspaceId,
        estimatedCostMicro: embeddingCostMicro(estTokens),
        source: "embedding",
        keySource: key.source,
      });
      if (reservation.blocked) return localResult(text);
      try {
        const { vector, tokens } = await openaiEmbed(input, key);
        await budgetSettle({
          workspaceId,
          reservationId: reservation.reservationId,
          actualCostMicro: embeddingCostMicro(tokens || estTokens),
          runId: `embedding:${Date.now()}`,
          provider: "openai",
          model: OPENAI_EMBEDDING_MODEL,
          source: "embedding",
          inputTokens: tokens || estTokens,
          outputTokens: 0,
        }).catch((err) => logger.warn({ err, workspaceId }, "embedding settle failed"));
        return { vector, model: OPENAI_EMBEDDING_MODEL };
      } catch (err) {
        await budgetRelease({ workspaceId, reservationId: reservation.reservationId }).catch(
          () => undefined,
        );
        logger.warn({ err, workspaceId }, "OpenAI embedding failed; falling back to local");
        return localResult(text);
      }
    },
  };
}

/** One-shot helper: embed a single text for a workspace. */
export async function embedText(workspaceId: string, text: string): Promise<EmbeddingResult> {
  const embedder = await resolveEmbedder(workspaceId);
  return embedder.embed(text);
}
