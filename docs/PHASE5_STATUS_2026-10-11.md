# Phase 5 — Business Agents

**Date:** 11 Oct 2026
**Agents that do commercial work, not demos.**

---

## Verification

| Check | Result |
|---|---|
| Live smoke test (real outbound fetches) | **28/28 passed** |
| API tests | **362 passing** (49 files) |
| Monorepo typecheck | exit 0 |
| `npx eslint .` | 0 problems |
| API + web build | success |
| Go build / vet / test | clean |

---

## Two security bugs found and fixed before anything else

### 1. A tool-less agent step could run a shell

Building the content pipeline surfaced this. A participant with
`permissions: []` **that has a parent** resolved to **unrestricted**.

```
CHILD effectivePermissions => []
CHILD can run shell?       => true
```

`effectivePermissions` treated an empty set on *any* node as "this is an
unrestricted root, allow everything". But a node with a parent is not a root —
an empty set there means "this step runs no tools".

The Phase 4 fix had addressed the opposite case (a restricted child of an
unrestricted root). This was the remaining direction, and it was live.

`[]` was carrying two opposite meanings and every caller picked one. The fix
makes the type carry the distinction:

| Result | Meaning |
|---|---|
| `null` | Unrestricted — a parentless root that delegates freely |
| `[]` | Restricted — this step may use no tools |

Both consumers were reading `length === 0` as "unrestricted", so both were
fixed: `checkToolPermission` and the orchestrator's `authorizeToolCall`.

Phase 4 semantics are preserved deliberately. An unrestricted root still means
the chain below it is unconstrained — that is what makes "I haven't thought
about permissions" keep meaning "allow". The blueprint layer does not rely on
that behaviour: `assertBlueprintIsAttenuated` refuses to define a blueprint
with an empty root.

### 2. The SSRF tests tested a dead copy

```
apps/api/src/services/security/ssrf.ts     22 tests pointed here — nothing imports it
apps/api/src/services/security/ssrf.tsts   typo'd filename — vitest never collected it
apps/api/src/services/agents/ssrf.ts        the one that actually runs — zero tests
```

The dead copy checked IP ranges by **string prefix on the hostname**. The live
one resolves DNS and rejects a public hostname pointing at a private address —
the DNS-rebinding defence. So the test suite was green on a file that could not
have passed an attack the production code actually faced.

Rewrote `ssrf.test.ts` against `services/agents/ssrf` and added the cases only
it can have: DNS rebinding, a hostname where **one** of several resolved
addresses is private, fail-closed on NXDOMAIN, per-hop redirect revalidation,
byte caps, and timeouts. Both dead files deleted.

---

## The design rule everything else follows

**The model does not produce the numbers. It describes numbers that were
measured.**

If a language model reads a page and reports "word count: 1,247", it guessed
that. A customer who checks one number loses trust in the other forty, and the
product is worth nothing.

So the split is:

```
fetch  →  extract  →  derive findings        deterministic, no model
                                            ↓
                        model reads the RESULT and explains it
```

Three layers, kept separate on purpose:

| File | Does | Model? |
|---|---|---|
| `html-extract.ts` | HTML → signals | No. Pure functions. |
| `seo-audit.ts` | signals → findings | No. Pure functions. |
| `site-compare.ts` | N audits → gaps, ranked | No. |
| `agent-adapter.ts` | findings → a written report | Yes. Describes only. |

The role contract for `seo_analyst` states this in the system prompt, but it is
belt-and-braces: the model never sees the raw pages at all unless it calls the
tool, and when it does it gets JSON, not prose.

---

## What it does

### `/api/seo/audit` — one page

Measures title, meta description, canonical, lang, viewport, robots, Open
Graph, headings, approximate word count, internal/external link counts, image
alt coverage and JSON-LD schema types. Then derives findings with thresholds
declared once at the top of the file.

An unreachable page is a **result, not an exception** — three dead sites out of
ten must not lose the other seven.

### `/api/seo/compare` — a site against competitors

Fetches each, measures the same signals on each, and returns **only the
differences**. Gaps are inverted on purpose: it reports what competitors have
that the subject lacks, never the reverse. A report listing things you already
do gets ignored on the one screen a customer actually reads.

### `/api/blueprints` + `/api/jobs/:id/blueprint`

Two pipelines, applied in one request:

| Blueprint | Steps |
|---|---|
| `seo-content` | seo_analyst → researcher → content_writer → **approver** |
| `site-audit` | seo_analyst |

Composing does **not** start the run. Running costs money, and a customer should
see the graph and its permission ceiling first.

---

## The approval gate is structural

Sir's spec said "a human approves before anything publishes". Done as a prompt,
that is a suggestion. Done as a permission, it is a fact:

```
seo_analyst      execute:audit_page, compare_sites, fetch_url, read:files
researcher       execute:fetch_url
content_writer   execute:fetch_url, read:files          ← no write:*, no admin:*
approver         (nothing)
```

The content writer has no permission that could publish. Told "you may publish",
it still cannot — there is nothing to escalate into. Verified live:

```
content writer cannot write — execute:fetch_url, read:files
approver is a judge, not an operator — (no tools)
analyst may measure but not shell
```

Every blueprint is checked at definition time by `assertBlueprintIsAttenuated`:
it refuses an unrestricted root, and refuses a child that asks for more than the
root holds. A blueprint that would over-privilege the chain fails to compose
rather than composing and silently unlocking every tool.

---

## What the report refuses to answer

Stated in the output, not omitted:

- Search volume and ranking positions — needs a SERP provider
- Backlink profiles — needs a link index
- Competitor traffic estimates — needs a traffic provider
- Crawl depth beyond the URLs supplied

**Silent omission reads as "we checked and it's fine"** — the most expensive
kind of wrong. The smoke test asserts this field is present and non-empty.

---

## Honest limits, stated in the code

The extractor is a targeted parser, not a spec-compliant one. It handles what
real marketing pages emit — unquoted attributes, mixed case, single quotes,
unclosed tags — and ignores the rest. It **does not run JavaScript**, so a
client-rendered page reports as thin with no headings. That is a false negative
a reviewer should see, not a number to hide.

Word counts are approximate and labelled "approx" everywhere they surface.

---

## Bugs I introduced and caught

**`businessRouter.use(requireAuth)` mounted at `/api`** put `requireAuth` in
front of *every* API route. MCP health went from 200 to 401, 10 tests failed
across two files. A bare `.use()` on a router applies to every request entering
it, and this router is mounted at the API root. Fixed by applying auth per
route.

**`parseLinks` dropped every link when the page URL was unparseable.**
`new URL(href, base)` throws when the base is bad, so relative *and* absolute
links were skipped — a paid report would have claimed "0 internal links".
Absolute hrefs now resolve without a base; only genuinely relative ones are
skipped.

---

## Tests — 96 across four files

`ssrf.test.ts` (22, rewritten) · `seo-extract.test.ts` (31) · `seo-audit.test.ts`
(27) · `business-agents.test.ts` (16, includes the escalation regression).

The recurring assertion: **a finding must be reproducible from the same page.**
The same HTML must yield identical findings on every run, or the report is
fiction.

---

## UI — `/seo`

Enter your site plus competitors, get the measured report. Three things the
screen is built to do:

1. Show the measured evidence beside every finding.
2. **Name** the competitors that could not be reached.
3. Lead with the panel of what the report does not know.

Nav entry added under Agents.

---

## Still open

| Item | Status |
|---|---|
| Real-model run through `seo-content` | **Not triggered.** Would spend money. Your call |
| SERP / backlink / traffic data | Not connected. Reported as `needsProviderData` |
| Site crawl beyond supplied URLs | Not built |
| Compose UI (build a pipeline by hand) | Still API-only |
| Content approval UI | Gate is enforced in the backend; no approval screen yet |

**What is real now:** the measurement layer runs against live websites with
real outbound fetches, the pipeline composes with a permission ceiling that
genuinely prevents publishing, and the report tells you what it doesn't know.
The part not exercised is a live model run through the graph — that costs money
and I don't spend yours without asking.