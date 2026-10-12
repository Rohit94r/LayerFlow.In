# 06 — Vectors and search

**Read this when:** you are wondering why semantic search exists, what
`vector(1536)` and `<=>` actually mean, why the index is HNSW rather than a
B-tree, and what breaks if you change the embedding model.

Every example is lifted from this repository or marked *teaching example*.

---

## What an embedding is

### Intuitive first

An embedding takes a piece of text and turns it into **a fixed-length list of
numbers that encodes what the text is about** — not what it says.

If you plotted those numbers as a point in high-dimensional space, then texts
that *mean* similar things land near each other, and texts that mean different
things land far apart. Not because anyone designed the layout, but because the
model learned to place them that way during training.

```
   "how do I cancel my subscription"  ─┐
   "I want to end my monthly plan"     ├─→ close together, even though
   "terminate the billing cycle"      ─┘   they share almost no words

   "deploy the api to production"     ────→ far away
```

That is the whole idea. The rest of this chapter is the engineering.

### Precise

An embedding is a vector `v ∈ ℝ^d`. Here **d = 1536**, always, in this repo.

Two properties that matter and are easy to get wrong:

**1. The geometry is only meaningful within one model.** Vectors from
`text-embedding-3-small` and from `local-hash-v1` live in completely unrelated
spaces. Cosine distance between them is a number with no interpretation. The
code says so:

```ts
// apps/api/src/services/search/embeddings.ts:16
 * IMPORTANT: vectors from different models live in different "spaces" and
 * must never be compared with each other. Every stored embedding records its
 * model, and similarity queries always filter on the same model that produced
 * the query vector.
```

And the query honours it — `model` is a `WHERE` clause, not a comment:

```ts
// apps/api/src/services/memory/embed.ts:111
.where(
  and(
    eq(memoryEmbeddings.workspaceId, opts.workspaceId),
    eq(memoryEmbeddings.model, opts.model),
    opts.excludeMemoryId ? ne(memoryEmbeddings.memoryId, opts.excludeMemoryId) : undefined,
  ),
)
```

**2. Similarity in the vector space is not similarity in meaning.** Embeddings
capture distributional patterns, not truth. They are confidently wrong about
plurals, negations, and anything the training data lacked. That is why search is
hybrid here, and why keyword results are never discarded.

---

## Why embeddings exist

Keyword search matches **strings**. It is exact, fast, free, and it fails in one
specific way:

```
  user types:  "how do I stop being charged"
  the row says: "Cancel your monthly subscription at any time"
                ──────────────  ─────────────────  ────────  ──────
                zero shared tokens. Zero results.
```

Three separate failures:

| Failure | Example |
|---|---|
| **Synonyms** | "end" vs "cancel" vs "terminate" |
| **Paraphrase** | "stop being charged" vs "monthly subscription" |
| **Different granularity** | the row is a 500-word document, the query is 4 words |

Everything embeddings are *not* good at is what keyword search is good at, and
vice versa. That is the entire argument for keeping both.

### What this repository actually searches

`searchMemories` runs both halves and merges them:

```ts
// apps/api/src/services/memory/memory.ts:120
/**
 * Hybrid search: keyword ILIKE + semantic cosine similarity.
 * Semantic half is best-effort — if pgvector fails we still return keyword hits.
 */
export async function searchMemories(
  workspaceId: string,
  query: string,
  limit = 20,
): Promise<{ results: MemorySearchHit[]; semanticUsed: boolean; embeddingModel: string | null }>
```

It returns a `semanticUsed` boolean so the UI can be honest about which half
ran. That flag is the shape of the feature's promise: **semantic search
degrades, it does not fail.**

---

## Similarity measures

Two vectors, three ways to ask "how close are these".

### Cosine similarity — the angle between them

```
              b
              ↗
             / θ
            / ·········
           /  ·
      a → /
         ·
```

```
cos_sim(a, b) = (a · b) / (‖a‖ · ‖b‖)
```

Range −1 … 1. **1 means identical direction**, 0 means orthogonal, −1 means
opposite. The lengths of the vectors are discarded entirely — only direction
matters.

**Why it is the default for text.** Vector *magnitude* in an embedding carries
little meaning (it mostly tracks document length); *direction* carries the
semantics. Cosine throws away the noisy part.

**This is what this repository uses**, in the schema:

```ts
// apps/api/src/db/schema/memory.ts:53
index("memory_embeddings_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
```

and in the query:

```ts
// apps/api/src/services/memory/embed.ts:104
// cosineDistance returns 0 for identical vectors; convert to a 0..1 score.
const distance = cosineDistance(memoryEmbeddings.embedding, opts.vector);
```

**Watch the sign flip.** pgvector's `<=>` operator returns a **distance**
(0 = identical, 1 = orthogonal, 2 = opposite). Cosine *similarity* is 1 − that.
So `1 - distance` gives a 0…1 score where 1 is best:

```ts
// apps/api/src/services/memory/embed.ts:127
score: 1 - Number(r.distance),
```

And ordering is ascending, because distance sorts correctly, not similarity:

```ts
.orderBy(asc(distance))
```

**Get these two backwards and your search returns the *least* similar results,
with confident-looking scores.** It is the single easiest bug in vector search.

### Inner product (dot product)

```
dot(a, b) = Σ aᵢ · bᵢ
```

Range −∞ … ∞. The angle **and** the lengths. If your embeddings are L2-normalised
(which the local embedder below is), inner product and cosine are the same thing
up to a constant — which is why they share an operator class.

Use it when magnitude matters, e.g. in a recommendation system where a vector's
length encodes popularity. For text it usually does not.

### Euclidean distance (L2)

```
l2(a, b) = ‖a − b‖ = √( Σ (aᵢ − bᵢ)² )
```

Range 0 … ∞. **0 = identical.** The straight-line distance between the two
points.

Intuitive, but it is sensitive to length: two texts with the same meaning but
different lengths sit further apart in L2 than in cosine. Use it when the
vectors are normalised anyway, or when you genuinely care about absolute
proximity in the space.

### Choosing

| Measure | Use when | In this repo |
|---|---|---|
| **Cosine** | Text embeddings of unknown/unnormalised length | **yes** — `vector_cosine_ops`, `cosineDistance()` |
| **Inner product** | Normalised vectors, or magnitude encodes weight | no |
| **L2 / `<->`** | Vectors you normalised yourself, or a cluster metric | no |

**The rule: the operator class in the index and the operator in the query must
match.** An HNSW index built with `vector_cosine_ops` cannot answer a `<->`
query efficiently — Postgres will fall back to a sequential scan, silently. No
error, just a slow query. `EXPLAIN` it.

---

## pgvector

An extension that adds a `vector(n)` column type, distance operators, and index
access methods.

```sql
-- apps/api/drizzle/0000_naive_lady_vermin.sql, line 2 — the FIRST statement
-- Enable pgvector before any table uses the vector type.
CREATE EXTENSION IF NOT EXISTS vector;
```

It is in migration `0000`, before anything can reference the type. `IF NOT
EXISTS` makes it re-runnable.

### The two vector columns in this schema

```ts
// apps/api/src/db/schema/memory.ts:35
export const memoryEmbeddings = pgTable(
  "memory_embeddings",
  {
    id: idColumn("memb"),
    memoryId: text("memory_id")
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    embedding: vector("embedding", { dimensions: 1536 }).notNull(),
    /** Embedding model used, e.g. "text-embedding-3-small". */
    model: text("model").notNull(),
    ...createdAtOnly,
  },
  (t) => [
    index("memory_embeddings_workspace_id_idx").on(t.workspaceId),
    index("memory_embeddings_memory_id_idx").on(t.memoryId),
    index("memory_embeddings_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);
```

and, on the response cache:

```ts
// apps/api/src/db/schema/gateway.ts:143
/** Embedding for semantic lookups (null for exact entries). */
embedding: vector("embedding", { dimensions: 1536 }),
```

```sql
-- apps/api/drizzle/0000_naive_lady_vermin.sql:819
CREATE INDEX "cache_entries_embedding_idx" ON "cache_entries" USING hnsw ("embedding" vector_cosine_ops);
```

Two HNSW indexes exist. Neither was created with explicit tuning parameters —
they use pgvector's defaults (`m = 16`, `ef_construction = 64`). That is the
right starting point; tune it with real data, not guesses.

### The operators

| Operator | Name | Returns | Index opclass |
|---|---|---|---|
| `<->` | L2 / Euclidean distance | 0 = identical | `vector_l2_ops` |
| `<#>` | **Negative** inner product | −1 (opposite) … 1 (identical) | `vector_ip_ops` |
| `<=>` | **Cosine distance** | 0 = identical, 1 = orthogonal | `vector_cosine_ops` |
| `<+>` | L1 distance | Manhattan | `vector_l1_ops` |
| `<~>` | Hamming | binary vectors | `vector_hamming_ops` |
| `<%>` | Jaccard | binary vectors | `vector_jaccard_ops` |

Only `<=>` is used here, via the Drizzle helper:

```ts
// apps/api/src/services/memory/embed.ts:2
import { cosineDistance } from "drizzle-orm/sql/functions/vector";
```

The `<#>` sign convention catches people: it returns **negative** inner product
so that "bigger is closer", matching the other operators. If you ever switch to
it, `1 - (<#>)` is not a valid score.

---

## The query, end to end

```ts
// apps/api/src/services/memory/embed.ts:94
export async function findSimilarMemories(opts: {
  workspaceId: string;
  vector: number[];
  model: string;
  limit: number;
  /** Exclude a specific memory (e.g. the source of a "similar to this" query). */
  excludeMemoryId?: string;
}): Promise<SimilarLookup> {
  try {
    // cosineDistance returns 0 for identical vectors; convert to a 0..1 score.
    const distance = cosineDistance(memoryEmbeddings.embedding, opts.vector);
    const rows = await db
      .select({
        memoryId: memoryEmbeddings.memoryId,
        distance,
      })
      .from(memoryEmbeddings)
      .where(
        and(
          eq(memoryEmbeddings.workspaceId, opts.workspaceId),
          eq(memoryEmbeddings.model, opts.model),
          opts.excludeMemoryId ? ne(memoryEmbeddings.memoryId, opts.excludeMemoryId) : undefined,
        ),
      )
      .orderBy(asc(distance))
      .limit(opts.limit);

    return {
      ok: true,
      hits: rows.map((r) => ({ memoryId: r.memoryId, score: 1 - Number(r.distance) })),
    };
  } catch (err) {
    logger.warn({ err }, "pgvector similarity query failed; skipping semantic results");
    return { hits: [], ok: false };
  }
}
```

emitting roughly:

```sql
SELECT memory_id, embedding <=> $1 AS distance
FROM memory_embeddings
WHERE workspace_id = $2 AND model = $3
ORDER BY embedding <=> $1 ASC
LIMIT $4;
```

**The `ORDER BY` expression and the `SELECT` expression are the same
expression.** That is not redundancy — it is how Postgres recognises that the
ordering can be answered by an HNSW index walk instead of a sort of every row.
If you had written `.orderBy(sql`embedding <=> ${vec}`.asc())` by hand instead
of referencing the `distance` alias, some planner versions would miss the match
and fall back to a sequential scan. No error, just a slow query.

**The `catch` is the most important line in the function.** It returns
`{ hits: [], ok: false }` rather than throwing, and `searchMemories` uses
`lookup.ok` to set `semanticUsed: false`. So: if the `vector` extension is
missing, if the HNSW index is broken, if PGlite is being used without the
pgvector build — the user still gets keyword results and a working search box.
**An optional feature should degrade to "off", not to an error page.**

---

## HNSW vs IVFFlat

A B-tree cannot help here. It sorts by a key; "cosine similarity" is not a sort
order. Both alternative index types build a different structure.

### IVFFlat — clusters first

`k-means` partitions the vectors into *lists* (default 100), then each list is
searched exhaustively. The query probes the `lists` nearest centroids.

```
     ┌────────┐   ┌────────┐   ┌────────┐   ┌────────┐
     │ list 1 │   │ list 2 │   │ list 3 │   │ list 4 │
     └────────┘   └────────┘   └────────┘   └────────┘

  query → find the `probes` nearest centroids (default 1) → scan only those
```

| | IVFFlat |
|---|---|
| **Speed comes from** | scanning fewer vectors |
| **Memory** | low — just the centroids and the list assignments |
| **Build** | needs a full pass over the data; the lists are frozen after |
| **Weakness** | **recall collapses on a small table** and drifts as data changes. A vector whose centroid is in an unprobed list is unreachable, no matter how similar it is |

IVFFlat is a good choice for millions of vectors that change rarely.

### HNSW — a graph

Hierarchical Navigable Small World. Each vector is a node; each node links to a
few nearby neighbours (controlled by `m`, default 16) and to nodes in coarser
layers above it. A search starts at the top layer, greedily hops to the
neighbour closest to the query, and drops a layer, repeating.

```
  layer 2:        A ──────────────►  F            (long jumps, few nodes)
                   ╲              ╱
  layer 1:      A ────► B ────► E ────► F          (medium jumps)
                   ╲     ╱   ╲     ╱
  layer 0:   A ─ B ─ C ─ D ─ E ─ F ─ G ─ H      (short jumps, every node)
```

The small-world property means most nodes are reachable in a few hops, so a
greedy walk finds the neighbourhood fast without visiting most of the graph.

| | HNSW |
|---|---|
| **Speed comes from** | following links |
| **Memory** | **high** — the graph is roughly `m × layers` edges per node on top of the vectors |
| **Build** | incremental; `INSERT` maintains the graph |
| **Weakness** | memory, and `ef_construction` makes `CREATE INDEX` slow |
| **Weakness** | recall is tuned at query time by `hnsw.ef_search` (default 40), trading speed for recall |

### Why HNSW here

| | Decision |
|---|---|
| **Small table** | `memory_embeddings` grows with memories — hundreds to low thousands in the current scale. **IVFFlat's recall collapse on small data would bite immediately** |
| **Inserts** | Every memory write inserts an embedding. IVFFlat needs a re-cluster; HNSW absorbs the insert |
| **Query-time tuning** | `ef_search` can be lowered to make the search box feel fast without a rebuild |
| **Recalls** | Missing a memory from a search result is a visible, annoying product bug |

**HNSW trades memory for speed and accuracy, and it was chosen because this
table is small enough that the memory is affordable.** On a table with tens of
millions of vectors, IVFFlat — or a dedicated vector database — becomes the
better trade. At this scale it is not close.

Verify the index is actually being used:

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT memory_id FROM memory_embeddings
WHERE workspace_id = 'ws_abc' AND model = 'local-hash-v1'
ORDER BY embedding <=> '[0.1,0.2,…]' LIMIT 10;
```

You want `Index Scan using memory_embeddings_embedding_idx on memory_embeddings`
with `Order By: (embedding <=> …)`. **A `Seq Scan` here means the operator class
and the operator disagree** — the single most common vector-index bug.

---

## k-NN search, approximate vs exact

**k-nearest-neighbours** is the operation: given a query vector, find the `k`
closest rows. Every search above is k-NN with `k = limit`.

**Exact** k-NN computes the distance to every row and sorts. Always correct,
`O(n)`, no index. `LIMIT 10` still costs you 10,000 comparisons.

**Approximate** (ANN) uses the index to visit only the promising neighbourhood.
You get a small, configurable probability of missing a true nearest neighbour
in exchange for a large speedup.

```
  exact:    10,000 comparisons, always right        ~40 ms
  HNSW:     ~200 comparisons, right 95%+ of the time ~2 ms
```

**"Approximate" is a real trade, and it is the right one here** — but you should
know you are making it. For a search box over personal notes, missing the
11th-best result is invisible. For "find the legally identical clause in a
10,000-document corpus", you would use exact search, or a two-stage approach
(ANN for 500 candidates, exact re-rank on those 500).

`hnsw.ef_search` is the dial: higher = more accurate, slower.

---

## Hybrid search — what this repo does and does not use

### Hybrid = keyword ∪ semantic

Two retrievers, two different failure modes, merged. The classic form is
**Reciprocal Rank Fusion** or a weighted score blend:

```
  score = w₁ · normalised(keyword_rank) + w₂ · normalised(vector_score)
```

This repository does something simpler and easier to explain — a three-bucket
ranking:

```ts
// apps/api/src/services/memory/memory.ts:162
const byId = new Map<string, MemorySearchHit>();

for (const row of keywordRows) {
  byId.set(row.id, {
    memory: toMemoryDto(row),
    score: null,                      // ← keyword hits carry no score
    matchedBy: "keyword",
  });
}

if (semanticHits.length > 0) {
  const missing = semanticHits
    .map((h) => h.memoryId)
    .filter((id) => !byId.has(id));
  const fetched = await memoriesByIds(missing);
  const fetchedMap = new Map(fetched.map((r) => [r.id, r]));

  for (const hit of semanticHits) {
    const existing = byId.get(hit.memoryId);
    if (existing) {
      existing.score = hit.score;
      existing.matchedBy = "both";
    } else {
      const row = fetchedMap.get(hit.memoryId);
      if (!row || row.workspaceId !== opts.workspaceId) continue;   // ← tenant guard
      byId.set(hit.memoryId, { memory: toMemoryDto(row), score: hit.score, matchedBy: "semantic" });
    }
  }
}
```

```ts
// apps/api/src/services/memory/memory.ts:196
// Rank: both > semantic (by score) > keyword.
const results = Array.from(byId.values())
  .sort((a, b) => {
    const rank = (h: MemorySearchHit) =>
      h.matchedBy === "both" ? 2 : h.matchedBy === "semantic" ? 1 : 0;
    const rankDiff = rank(b) - rank(a);
    if (rankDiff !== 0) return rankDiff;
    return (b.score ?? 0) - (a.score ?? 0);
  })
  .slice(0, limit);
```

**A document found by both retrievers wins.** That is a genuinely good signal:
the keyword hit proves the words are there, the vector hit proves the meaning
is there. Keyword-only results are the fallback bucket and get no score — there
is nothing comparable to rank them by, so they go last.

Four details worth copying:

1. **`memoriesByIds(missing)`** — the semantic search returned *ids*, not rows.
   One `IN` query fetches them, in the caller's order. Not N+1.
2. **`if (!row || row.workspaceId !== opts.workspaceId) continue;`** — a
   re-check of the tenant boundary on data that came from a similarity search.
   `findSimilarMemories` already filters by workspace; this is defence in depth
   on the one path where a bug returns other people's ids to the user.
3. **`matchedBy` is returned to the client**, so the UI can label results.
4. **`score: null` for keyword hits** is honest. There is no score; the type
   admits it.

### Does this repo use Postgres full-text search?

**No.** Verified: there is **no `to_tsvector`, `tsquery`, `plainto_tsquery`,
`websearch_to_tsquery`, or `ts_rank`** anywhere in `apps/api`.

The keyword half is `ILIKE`:

```ts
// apps/api/src/services/memory/memory.ts:133
const pattern = `%${query.replace(/[%_]/g, "")}%`;

const keywordRows = await db
  .select()
  .from(memories)
  .where(
    and(
      eq(memories.workspaceId, workspaceId),
      or(ilike(memories.title, pattern), ilike(memories.body, pattern)),
    ),
  )
  .orderBy(desc(memories.updatedAt))
  .limit(limit);
```

Same across `services/search/keyword.ts`, which states the trade in its own
header:

```ts
// apps/api/src/services/search/keyword.ts:10
/**
 * Keyword search over prompts, sessions, memories, files, and agent runs
 * using Postgres ILIKE.
 * No special indexes required — works on Docker Postgres and the PGlite
 * test database. See src/search/README.md for the embedding/semantic half.
 */
```

`ILIKE '%x%'` cannot use a B-tree index on any version of Postgres. That is
stated plainly rather than discovered in production, and it is the right trade at
this scale: correctness and portability (it works on PGlite in CI) over speed.
`pg_trgm` and `tsvector` are the two upgrades if it ever becomes a problem, and
neither is installed.

---

## The embedding lifecycle

### The two job names

```ts
// apps/api/src/jobs/queues.ts:15
export type JobName =
  | "example"
  | "compare"
  | "embeddings"
  | "memory-extract"
  | "usage-rollup"
  | "budget-alerts"
  | "weekly-digest"
  | "rescue"
  | "agent"
  | "agent-maintenance"
  | "agent-scheduled"
  | "embeddings-backfill"
  // Multi-agent orchestration. Runs on the worker because a graph can take
  // minutes; the HTTP route only enqueues.
  | "orchestrate";
```

Both are registered:

```ts
// apps/api/src/jobs/processors/index.ts:20
export const processors: Partial<Record<JobName, JobProcessor>> = {
  …
  embeddings: processEmbeddings,
  …
  "embeddings-backfill": processEmbeddingsBackfill,
  …
};
```

### `embeddings` — the per-memory job

```ts
// apps/api/src/jobs/processors/embed.ts
/**
 * BullMQ processor for the `embeddings` job.
 * Payload: { memoryId, workspaceId }.
 * Writes (or replaces) a row in memory_embeddings for that memory.
 */
export async function processEmbeddings(job: Job<EmbedMemoryPayload>): Promise<void> {
  const { memoryId, workspaceId } = job.data;
  if (!memoryId || !workspaceId) {
    throw new Error("embeddings job requires memoryId and workspaceId");
  }
  await embedMemory(memoryId, workspaceId);
  logger.info({ jobId: job.id, memoryId, workspaceId }, "memory embedded");
}
```

The work itself:

```ts
// apps/api/src/services/memory/embed.ts:18
export async function embedMemory(memoryId: string, workspaceId: string): Promise<void> {
  const memory = await db.query.memories.findFirst({
    where: (m, { and, eq }) => and(eq(m.id, memoryId), eq(m.workspaceId, workspaceId)),
  });
  if (!memory) {
    logger.warn({ memoryId, workspaceId }, "embed skipped — memory not found");
    return;                                    // ← not an error; the memory was deleted
  }

  const text = `${memory.title}\n\n${memory.body}`;
  const { vector, model } = await embedText(workspaceId, text);

  // Drop previous vectors for this model so re-embeds don't pile up.
  await db
    .delete(memoryEmbeddings)
    .where(
      and(
        eq(memoryEmbeddings.memoryId, memoryId),
        eq(memoryEmbeddings.workspaceId, workspaceId),
        eq(memoryEmbeddings.model, model),
      ),
    );

  // pgvector expects the literal form "[0.1,0.2,...]" via drizzle's vector type.
  await db.insert(memoryEmbeddings).values({
    memoryId,
    workspaceId,
    embedding: vector,
    model,
  });
}
```

**Three design decisions here.**

**Delete-then-insert, not update.** A vector is a unit: you cannot partially
update 1536 floats. Delete + insert is the only correct shape, and scoping the
delete to `(memoryId, workspaceId, model)` means a re-embed with a *different*
model leaves the old model's vector in place. That is deliberate — it is what
makes rolling to a new model possible, and what `findSimilarMemories`'s
`model` filter relies on.

**Title + body concatenated.** The retrieval unit is the whole memory, not the
title. Newlines so the model sees them as separate.

**Delete is not wrapped in a transaction with the insert.** If the process dies
between them, the memory has *no* embedding — which is exactly the state the
backfill job is built to detect. Wrapping them in a transaction would make the
intermediate state unobservable and therefore unrepairable. **The gap is a
feature here.**

### Scheduling, with two escape hatches

```ts
// apps/api/src/services/memory/embed.ts:50
/**
 * Schedule embedding for a memory. Prefers the BullMQ `embeddings` job so the
 * request path stays fast; if Redis is unreachable (common in bare tests /
 * first-boot), embeds inline so the memory is still searchable.
 *
 * In `NODE_ENV=test` we always embed inline — BullMQ/ioredis will otherwise
 * hang retrying a missing Redis and blow the vitest timeout.
 */
export async function scheduleMemoryEmbedding(
  memoryId: string,
  workspaceId: string,
): Promise<"queued" | "inline"> {
  if (process.env.NODE_ENV === "test") {
    await embedMemory(memoryId, workspaceId);
    return "inline";
  }

  try {
    // Race a short timeout so a down Redis doesn't hang the HTTP request.
    await Promise.race([
      enqueue<EmbedMemoryPayload>("embeddings", { memoryId, workspaceId }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("enqueue timed out after 1s")), 1_000),
      ),
    ]);
    return "queued";
  } catch (err) {
    logger.warn({ err, memoryId }, "queue unavailable; embedding memory inline");
    await embedMemory(memoryId, workspaceId);
    return "inline";
  }
}
```

**A memory that is not embedded is not searchable.** That is the product rule,
and every fallback here preserves it. Two escape hatches and both are commented
with *why*:

- `NODE_ENV === "test"` → inline. Otherwise ioredis retries a missing Redis for
  up to ~25 minutes (see [05 — Redis](05-redis.md)) and blows the vitest timeout.
- The **1-second race** → inline. `Promise.race` does not cancel the losing
  promise, so a slow `enqueue` may still land after the inline embed — and that
  is harmless, because `embedMemory` is idempotent. The race is about latency,
  not correctness.

Re-embedding is triggered on content change, not on a timer:

```ts
// apps/api/src/services/memory/memory.ts:105
// Re-embed when the searchable text changes.
if (input.title !== undefined || input.body !== undefined) {
  await scheduleMemoryEmbedding(row.id, workspaceId);
}
```

### `embeddings-backfill` — the sweep

```ts
// apps/api/src/jobs/processors/embed-backfill.ts
/**
 * `embeddings-backfill` job: DB-side retry sweep for the embedding queue.
 *
 * BullMQ retries a failed `embeddings` job 3× with backoff; this job covers
 * the case where no embedding row ever got created (enqueue when Redis was
 * down, purged after final failure, etc.). Runs on a schedule — safe to
 * overlap because each memory's embed is idempotent.
 */
export async function processEmbeddingsBackfill(job: Job): Promise<void> {
  const requeued = await requeueUnembeddedMemories();
  logger.info({ jobId: job.id, requeued }, "embeddings backfill sweep done");
}
```

It is not a retry queue. It is **a question asked of Postgres**, and that
distinction is the point:

```ts
// apps/api/src/services/memory/embed.ts:146
/**
 * Reconciliation for the embedding retry-queue:
 *
 * BullMQ already retries a failed `embeddings` job (`attempts: 3`, exponential
 * backoff). This is the *second* half of the retry story — a DB-side sweep for
 * memories that have no embedding row at all (e.g. enqueue never ran because
 * Redis was down, or a job was purged after final failure). It's entirely
 * Postgres-verifiable, so it works identically with or without Redis.
 *
 * Returns memory rows (id + workspaceId) that have zero memory_embeddings rows.
 */
export async function findUnembeddedMemories(limit = 500): Promise<Array<{ id: string; workspaceId: string }>> {
  const rows = await db
    .select({ id: memories.id, workspaceId: memories.workspaceId })
    .from(memories)
    .leftJoin(memoryEmbeddings, eq(memoryEmbeddings.memoryId, memories.id))
    .where(isNull(memoryEmbeddings.memoryId))
    .limit(limit);
  return rows;
}
```

The **anti-join**: `LEFT JOIN` keeps every memory and fills the embedding
columns with `NULL` when there is no match; `IS NULL` keeps only the non-matches.
That is the standard SQL idiom for "rows that should have a child but don't". It
is three lines, and it is the same pattern described in
[01 — SQL fundamentals](01-sql-fundamentals.md).

```ts
// apps/api/src/services/memory/embed.ts:167
/**
 * Re-schedule embeddings for every memory currently missing one. Returns the
 * number of memories requeued. Safe to call any time — idempotent per memory
 * (embedMemory replaces the vector rather than stacking rows).
 */
export async function requeueUnembeddedMemories(limit = 500): Promise<number> {
  const unembedded = await findUnembeddedMemories(limit);
  let requeued = 0;
  for (const memory of unembedded) {
    await scheduleMemoryEmbedding(memory.id, memory.workspaceId);
    requeued += 1;
  }
  if (requeued > 0) {
    logger.info({ requeued, limit }, "requeued embeddings for unembedded memories");
  }
  return requeued;
}
```

**It works with Redis entirely gone**, because the source of truth for "is this
memory embedded?" is Postgres, not the queue. That is the authoritative/derived
split from [Chapter 4 README](README.md) appearing in a completely different
feature.

**It is one loop, not a batch enqueue.** For a backfill sweep over hundreds of
rows, a loop that schedules each one (and each falls back to inline if Redis is
down) is slower than `q.addBulk` but far more robust. At this scale it is the
right call.

### One thing to know: the backfill is not currently scheduled

```ts
// apps/api/src/jobs/queues.ts:56
/**
 * Register repeatable jobs (idempotent — upsert by scheduler id). Called by
 * the worker on startup so exactly one schedule exists per job regardless of
 * how many workers run.
 *
 * The AI-spend-firewall wedge only runs the core spend jobs:
 *
 *   usage-rollup   hourly at :15  — recompute rollups + reconcile Redis
 *   budget-alerts  every 15 min   — 50/80/100% owner emails (DB-deduped)
 *   weekly-digest  Mondays 09:00Z — per-workspace usage summary (DB-deduped)
 *
 * Legacy agent/embeddings schedulers are explicitly removed (not just unset)
 * so leftover repeatables from prior deploys stop firing.
 */
export async function registerScheduledJobs(): Promise<void> {
  const q = getQueue();
  await q.upsertJobScheduler("usage-rollup-hourly", { pattern: "15 * * * *" }, { name: "usage-rollup", data: {} });
  await q.upsertJobScheduler("budget-alerts-15min", { pattern: "*/15 * * * *" }, { name: "budget-alerts", data: {} });
  await q.upsertJobScheduler("weekly-digest-monday", { pattern: "0 9 * * 1" }, { name: "weekly-digest", data: {} });
  // Wedge: no agent-maintenance / embeddings-backfill schedulers.
  await q.removeJobScheduler("agent-maintenance-hourly").catch(() => undefined);
  await q.removeJobScheduler("embeddings-backfill-daily").catch(() => undefined);
}
```

`registerScheduledJobs` runs on worker startup and it **actively removes**
`embeddings-backfill-daily`. The comment attributes this to a deliberate product
wedge — spend features only. The processor and the job name are still there and
still work; **you have to enqueue `embeddings-backfill` by hand**:

```bash
# or from anywhere with a queue handle
enqueue("embeddings-backfill", {});
```

So today, the first line of defence (the inline fallback in
`scheduleMemoryEmbedding`) is the only one running. That is a real operational
detail, not a documentation nit: if embeddings go missing in production, nothing
is currently sweeping for them.

---

## 1536 dimensions is a schema decision

```ts
// apps/api/src/services/search/embeddings.ts:21
/** Must match the vector(1536) column on memory_embeddings. */
export const EMBEDDING_DIMENSIONS = 1536;

export const LOCAL_EMBEDDING_MODEL = "local-hash-v1";
export const OPENAI_EMBEDDING_MODEL = "text-embedding-3-small";
```

`text-embedding-3-small` natively produces 1536 dimensions, and OpenAI supports
requesting a shorter output via a `dimensions` parameter — which the code does,
so both backends agree on one number:

```ts
// apps/api/src/services/search/embeddings.ts:83
async function openaiEmbed(text: string, apiKey: string): Promise<number[]> {
  const res = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: OPENAI_EMBEDDING_MODEL,
      input: text.slice(0, 8_000), // stay well under the token limit
      dimensions: EMBEDDING_DIMENSIONS,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  …
}
```

### The local fallback, and why it is not a toy

```ts
// apps/api/src/services/search/embeddings.ts:39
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
```

This is the classic **hashing trick**, decades before embeddings: hash each
token into a bucket, accumulate, normalise. The trigrams give a little fuzzy
matching; the **signed hash** is the important detail — without a sign, every
feature piles up positively in its bucket and unrelated documents share the same
"positive" direction, which inflates every similarity. The signed variant is a
cheap random projection, and it is what makes the cosine distances mean
something.

And the L2 normalisation means `localEmbed` output has **cosine similarity ==
inner product**, which is why the cosine operator class is safe for it.

**Its limits are honest**: it is a bag of words, so it matches spelling, not
meaning. "cancel" and "terminate" land in different buckets. That is precisely
why the `model` column and the `model` filter exist — when an OpenAI key is
present, the semantic half becomes genuinely semantic, and it does not silently
compare against local-hash vectors:

```ts
// apps/api/src/services/search/embeddings.ts:122
/**
 * Pick the best available embedder for a workspace. If the OpenAI call fails
 * at runtime (offline, bad key), we fall back to the local embedding so the
 * API never hard-fails on embeddings.
 */
export async function resolveEmbedder(workspaceId: string): Promise<Embedder> {
  const apiKey = await findOpenAiKey(workspaceId);
  if (!apiKey) {
    return { embed: async (text) => ({ vector: localEmbed(text), model: LOCAL_EMBEDDING_MODEL }) };
  }
  return {
    embed: async (text) => {
      try {
        return { vector: await openaiEmbed(text, apiKey), model: OPENAI_EMBEDDING_MODEL };
      } catch (err) {
        logger.warn({ err, workspaceId }, "OpenAI embedding failed; falling back to local");
        return { vector: localEmbed(text), model: LOCAL_EMBEDDING_MODEL };
      }
    },
  };
}
```

**There is a real consequence of that fallback.** A workspace whose OpenAI key
starts failing suddenly has its query embedded with `local-hash-v1`, while its
stored rows are `text-embedding-3-small`. The `model` filter then matches
**zero rows**, and semantic search returns nothing for that query. Not an error —
`semanticUsed` will be `true` with an empty hit list. Worth knowing when you are
debugging "why did semantic search stop working for this customer".

### Changing the model means re-embedding everything

This is the schema decision, stated as a consequence:

```
  Change EMBEDDING_DIMENSIONS from 1536 to 3072
    → ALTER TYPE vector(1536) → vector(3072)   (or add a column, backfill, drop)
    → every existing row's bytes are the wrong length or the wrong space
    → every row must be re-embedded with the new model
    → HNSW index must be rebuilt (the graph is built on the old vectors)
    → cost: one API call per row (or a local re-embed, if local)
```

The order that works, and it is the expand/contract from
[04 — Migrations](04-migrations.md):

1. Add `embedding_v2 vector(3072)`, nullable, plus a `model_v2` column.
2. Backfill in batches, writing both columns so the old search keeps working.
3. Switch reads to `embedding_v2`.
4. Drop the old column and rebuild the index.

**The `model` column is the thing that makes this possible at all.** Because
every row records which model produced it, both generations can coexist in one
table and both can be searched, each with its own filter. A schema with only
`vector(1536)` and no `model` would force a downtime migration.

---

## Storage cost

pgvector stores `vector(n)` as **n float32 values**, 4 bytes each.

```
  1536 dimensions × 4 bytes = 6,144 bytes = 6.0 KiB per row
```

Per row that is the raw vector, plus the row overhead: id, `memory_id`,
`workspace_id`, `model`, `created_at`, and the HNSW graph's links.

| Rows | Raw vectors | With ~1.5× for the graph and row overhead |
|---:|---:|---:|
| 1,000 | ~6 MB | ~9 MB |
| 10,000 | ~60 MB | ~90 MB |
| 100,000 | ~600 MB | ~900 MB |

**And `cache_entries` has the same column**, so the response cache costs the
same per row — that is the real reason to cap it with `expiresAt` rather than
letting it grow.

This is the cost that makes vector search "not free" at scale, and the reason
it is paired with `noeviction` on the Redis side and a `maxmemory` ceiling
everywhere else: **1536 dimensions × every row is a number you should be able
to justify out loud.** See [05 — Redis](05-redis.md) for the memory budget on
the box.

### The connection to the free local embedder

The local hash embedder exists for more than "no API key". It costs **zero API
calls**, is **deterministic**, and has **no network dependency** — so a backfill
over 100,000 rows can be re-run for free, and the tests in
`apps/api/src/test/` exercise the real `<=>` operator with no network at all:

```ts
// apps/api/scripts/verify-migrations.ts
const client = new PGlite({ extensions: { vector } });
```

`@electric-sql/pglite` + `pglite-pgvector` is a real Postgres compiled to WASM
with pgvector inside it. The vector path is therefore **not dead code in CI** —
it runs on every `pnpm test`.

---

## A summary to remember

| Thing | The one thing |
|---|---|
| An embedding | Fixed-length floats where proximity means semantic similarity |
| Why they exist | Keyword search cannot do synonyms or paraphrase |
| When they fail | Negation, plurals, anything absent from training data. Hence hybrid |
| Cosine | Angle only; length discarded. The right default for text |
| Inner product | Angle **and** length. Equal to cosine when vectors are normalised |
| L2 | Straight-line distance. Sensitive to length |
| The sign flip | pgvector `<=>` is a **distance** (0 = identical). `1 - distance` is the score |
| The ordering trap | `.orderBy(asc(distance))`, **not** `desc(score)`. Getting it backwards returns the least similar |
| `operator class` must match the operator | `vector_cosine_ops` + `<=>`. Mismatch = silent seq scan, no error |
| pgvector enabled | `CREATE EXTENSION IF NOT EXISTS vector` in `0000`, before anything uses it |
| Two vector columns | `memory_embeddings.embedding` and `cache_entries.embedding`, both `vector(1536)` |
| HNSW | A graph. Fast and accurate; **trades memory** for both |
| IVFFlat | Clusters. Low memory; **recall collapses on small data** and after writes |
| Why HNSW here | Small table + frequent inserts + visible product bug if you miss a result |
| Check the plan | `EXPLAIN` should show an Index Scan using `…_embedding_idx` |
| `ef_search` | Query-time accuracy dial (default 40). Higher = slower, better recall |
| Approximate is a real trade | k-NN visits ~200 of 10,000 vectors and is right ~95% of the time |
| **Full-text search: NOT used** | Zero `to_tsvector`/`tsquery`. The keyword half is `ILIKE`, deliberately, per `keyword.ts` |
| Hybrid ranking here | `both` > `semantic` > `keyword`. Simple, explainable, no weights to tune |
| Tenant re-check | `if (!row || row.workspaceId !== workspaceId) continue;` on every semantic hit |
| `embeddings` job | `{ memoryId, workspaceId }` → embed, delete-then-insert. Idempotent |
| Why delete-then-insert | A vector is a unit. And the gap is *observable*, so the backfill can repair it |
| Inline fallbacks | `NODE_ENV=test`, and a 1 s race on `enqueue`. Harmless — the embed is idempotent |
| `embeddings-backfill` | Not a retry queue. A `LEFT JOIN … IS NULL` question asked of Postgres |
| It works without Redis | The source of truth for "is it embedded?" is Postgres |
| **Not currently scheduled** | `registerScheduledJobs` calls `removeJobScheduler("embeddings-backfill-daily")`. Enqueue it by hand |
| `model` column | Every row records its model, and queries filter on it. Two models can coexist |
| Same-model rule | Vectors from different models are not comparable. The filter is the guarantee |
| `local-hash-v1` | Hashed word + trigram features, **signed**, L2-normalised. Bag of words, free, deterministic |
| The signed hash | Without a sign, unrelated docs share the "positive" direction and every similarity inflates |
| 1536 is a schema decision | Changing it means re-embedding every row **and** rebuilding the HNSW graph |
| Rolling to a new model | Add a column, backfill, switch reads, drop. `model` is what makes it possible |
| Storage | 1536 × 4 B ≈ **6 KiB per row**, plus graph and row overhead |
| Why the local embedder matters | Free re-embeds, and PGlite + `pglite-pgvector` run the real operator in CI |
| Degrade, do not fail | `catch` → `{ hits: [], ok: false }` → `semanticUsed: false`. Never a 500 |

---

**Back to:** [Chapter 4 index](README.md)

**Or:** [00 — Start here](../00-start-here.md) for the three invariants these
search results exist to serve.
