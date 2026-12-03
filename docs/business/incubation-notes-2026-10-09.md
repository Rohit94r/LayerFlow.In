# LayerFlow — Incubation Working Document
### 9 October 2026 · Post-review notes and build order

**Purpose:** capture what was discussed on 9 Oct, what the incubator asked for, and the exact order we build in. Nothing here is a new idea. Everything traces to something already built or already agreed.

---

## 1. What The Incubator Asked For

Sir's direction, in his own terms, and what it means for us.

| # | What he asked | What it actually means |
|---|---|---|
| 1 | **Finish the existing product properly first** | Stop adding. Make what exists work flawlessly before starting agents properly |
| 2 | **Connect Chat + Terminal + Agents into one flow** | Right now they are three separate surfaces. They need to be one product |
| 3 | **Build agents properly — agents that work like workers** | Agents must run unattended, reliably, and be sellable as a unit of work |
| 4 | **Multi-agent — one agent connects to another** | Shared state, handoffs, permissions that only narrow |
| 5 | **UI is very bad — needs a full change** | The dashboard does not look like a product worth paying for |
| 6 | **Fix the folder structure** | `legacy/` folders, duplicated services, unclear boundaries |
| 7 | **Show business value, not just code** | Lead with outcomes and customers, not features |
| 8 | **Build business agents** — SEO, content, competitor research | Agents that do real commercial work, not demos |

---

## 2. The Build Order — Non-Negotiable Sequence

Sir was clear: **existing product first, agents second.**

```
PHASE 1  —  Make what exists flawless
              ↓
PHASE 2  —  One flow: Chat + Terminal + Agents
              ↓
PHASE 3  —  Agents that work like workers
              ↓
PHASE 4  —  Multi-agent collaboration
              ↓
PHASE 5  —  Business agents (SEO, content, research)
```

**We do not start Phase 3 until Phase 1 is done.**
This is the exact opposite of how we have worked so far. That is the point.

---

## 3. PHASE 1 — Polish What Already Exists

*Priority: highest. Everything else waits.*

### 3.1 Deploy the background worker — **THE blocker**

**Current state:** jobs enqueue to Redis. Nothing processes them in production.

**What breaks for a user right now:**

| Feature | What the user sees |
|---|---|
| Agents | Click run → spinner forever |
| Budget alerts | Never arrive |
| Runaway detection | Never fires |
| Memory extraction | Never runs |
| Usage rollups | Cost dashboard stays stale |

**Fix:** one deploy. `npm run deploy:api`

**Done when:** an agent runs end to end in production, and a budget alert arrives by email.

**This is one day of work and it unblocks five features. Nothing else matters until this is done.**

### 3.2 Launch billing

**Current state:** Dodo checkout and webhook are wired. Product IDs configured. **No live purchase has ever completed.**

**Fix:** run one real test purchase end to end.

**Done when:** money moves, the webhook fires, the plan updates, the caps change.

**Why it cannot wait:** we have 2 paying customers and cannot reliably take money. Every conversation about revenue depends on this.

### 3.3 Connect Chat + Terminal + Agents into ONE flow

This is sir's request #2 and the most important product change in this phase.

**Current state — three disconnected surfaces:**

| Surface | Works | Gap |
|---|---|---|
| **Chat** | Real models, streaming, failover | Feeds nothing else |
| **Terminal `lf`** | Chat, sync, cost | Agent runs are single-shot. Tools disabled |
| **Agents** | 990-line processor, templates, approvals | Reachable only from the web dashboard |

**The flow we are building:**

```
        ┌──────────────────────────┐
        │      ONE WORKSPACE       │
        │                          │
        │   Chat  ⇄  Terminal  ⇄  Agents
        │      shared memory       │
        │      shared budgets      │
        │      shared audit trail  │
        └──────────────────────────┘
```

**What "connected" means concretely:**

- Start a job in Chat → continue it in Terminal
- Start in Terminal → see the diff and approve in the browser
- An agent writes code → it appears in Chat as context, instantly
- One budget covers all three. One audit log records all three
- Same memory everywhere. Nothing is re-explained

**Work items:**

| # | Item | Status |
|---|---|---|
| 1 | Terminal agent loop — multi-step, tools enabled | Diff viewer **already written**, not wired |
| 2 | Browser ↔ Terminal handoff | Both surfaces exist, no link between them |
| 3 | Unified job identity across all three | Does not exist |
| 4 | Budget enforcement on terminal agent runs | Not enforced |
| 5 | Audit trail covers terminal actions | Partial |

**Done when:** a job started in Chat can be finished in Terminal, and its cost appears once in the dashboard.

### 3.4 UI overhaul

Sir's words: *"the UI is very bad, very very bad."*

**Current state — why it feels bad:**

- Navigation says "Hire a digital worker" on an Agents page that never finishes loading
- Three separate mental models: web dashboard, terminal, agent page
- No single screen where you can see what your agents are doing right now
- Cost, audit and agent state are on different pages with no connection
- Frozen features are still mounted, so clicking them leads to dead ends

**What we rebuild:**

| Screen | Purpose |
|---|---|
| **Command centre** | One screen: agents running, budget consumed, recent actions, anything blocked |
| **Agent detail** | What it does, what it can touch, what it spent, what it did |
| **Job view** | One job across Chat, Terminal and Agents, in one timeline |
| **Chat** | Clean, model-agnostic, with the budget visible |
| **Terminal** | Same layout, same state as the browser |

**Design principle:** a user should never wonder which surface they are on, or where their money went.

**Done when:** a first-time user understands what the product does without reading documentation.

### 3.5 Folder structure cleanup

**Current state — verified problems:**

```
apps/api/src/routes/legacy/
  agents/  audio/  autosubmit/  community/
  compare/ learning/  memory/  rescue/  runs/

apps/api/src/services/legacy/
  agents/  community/
```

**Problems this causes:**

| Problem | Impact |
|---|---|
| Live features live in `legacy/` | Reads as abandoned. Future hires avoid it |
| `routes/legacy` and `services/legacy` disagree | Agent logic is split across both |
| Duplicate agent modules | `routes/legacy/agents/agents.ts` and `services/legacy/agents/agents.ts` |
| Frozen features still mounted | Users click them, get nothing |
| 86 tables for frozen features | Migration cost for things we will not build |

**The fix — a clean rule:**

> **If it is in the product, it is not in `legacy/`. If it is not in the product, it is not in the repo.**

**Actions:**

1. Promote agents out of `legacy/` — they are a headline feature
2. Move genuinely frozen features (audio, learning, autosubmit, community) to a `frozen/` git branch and **delete the route mounts**
3. Merge duplicate agent modules into one service
4. Nothing dead stays mounted in navigation
5. Document the boundary so it stays clean

**Done when:** no `legacy/` folder exists, and every navigation item opens a working screen.

### 3.6 Honesty cleanup

Non-negotiable before anyone else sees this.

- [ ] Remove the frozen job-hunt agent section from the landing page — our own plan says do not build it
- [ ] Delete mock testimonials from the repo
- [ ] Delete the 15 real-company logos before anything can render them
- [ ] Remove unverifiable stats (`<0.8s`, `0 lost chats`)
- [ ] Unify pricing across site, code and docs — one source of truth
- [ ] Remove `PDF` from paid features until it exists
- [ ] Write privacy policy and terms — footer links currently 404, and DPDP makes it mandatory in India
- [ ] Fix the waitlist form — it currently shows "subscribed" and stores nothing

---

## 4. PHASE 3 — Agents That Work Like Workers

*Only after Phase 1 is complete.*

The shift: from **agents you chat with** to **workers you assign work to.**

### 4.1 What makes an agent a worker

| Today | What a worker needs |
|---|---|
| Runs when you are watching | Runs unattended, on a schedule |
| One prompt in, one result out | Takes a goal, breaks it down, retries, reports |
| Tools are theoretical | Tools actually execute, with real approval gates |
| Stops on any error | Recovers, retries, escalates to a human |
| Cost is invisible | Every run has a cost and a budget |
| You watch it | You get a report at the end |

### 4.2 Worker capabilities to build

| # | Capability | Why it matters |
|---|---|---|
| 1 | **Goal → plan → steps** | A worker takes an objective, not a prompt |
| 2 | **Real tool execution** | Read files, run commands, call APIs — with approval gates |
| 3 | **Scheduled runs** | Daily, hourly, on trigger |
| 4 | **Failure recovery** | Retry with backoff. Escalate when it cannot proceed |
| 5 | **Approval gates** | Human approves anything irreversible |
| 6 | **Per-worker budget** | Each worker has its own cap |
| 7 | **Output reports** | What it did, what it cost, what it changed |
| 8 | **Versioning** | Change a worker without breaking running jobs |

### 4.3 Existing foundation

Not starting from zero. Already built:

| Asset | Lines | Reuse |
|---|---|---|
| Agent execution processor | 990 | Core loop |
| Scheduled agents | existing | Scheduling foundation |
| Maintenance processor | existing | Recurring jobs |
| Agent schema — 11 tables | built | Data model |
| Approval logic | built | `decideAgentApproval` |
| 13 agent templates | built | Starting library |
| Kill switch | 185 | Runaway protection |
| MCP server | 315 | Tool interface |

**What is genuinely new:** tool execution wiring, goal decomposition, retry logic, reporting.

---

## 5. PHASE 4 — Multi-Agent Collaboration

*This is the differentiator. One agent connects to another.*

### 5.1 The problem today

Agents run **in isolation.** Each one gets its own prompt.

- Every agent re-explains the same context
- No agent can build on another's work
- No shared budget
- No shared audit trail

### 5.2 What we build

```
        JOB CONTROLLER  —  state · budget · permissions
                  |
     PLANNER → RESEARCHER → CODER → TESTER
                  |
            BLACKBOARD  —  shared job state
```

One agent finishes. Its decisions land on a shared board.
The next agent reads them and continues.

**No re-explaining. No lost reasoning.**

### 5.3 Tables to add

| Table | Purpose |
|---|---|
| `jobs` | Root container, state machine |
| `job_agents` | Role, parent, permission scope |
| `job_dependencies` | Who waits for whom |
| `job_blackboard` | Typed shared state, versioned |
| `job_handoffs` | Intent, artifacts, constraints, budget remaining |
| `job_transitions` | Append-only history |

### 5.4 The two rules that make this a product

**Rule 1 — Permissions attenuate. Never escalate.**

A child agent can only narrow what its parent had.
A read-only agent can never grant itself write.
**No agent can grant another more than it holds.**

**Rule 2 — One budget across the whole fleet.**

All agents in a job draw from one shared pool.
Cost tracked per agent and per job.

So a team can answer: *which agent is expensive?*
**No current platform answers that.**

---

## 6. PHASE 5 — Business Agents

*What sir meant by "lack of business."*

Agents that do actual commercial work, not demos.

### 6.1 Agents we build first

#### Agent A — SEO Competitor Agent

**What sir described:** go to every competitor website and Google, and report back.

**What it does:**

1. Takes a list of competitor domains
2. Crawls each one — titles, meta, headings, structure, schema, internal links
3. Queries Google for their ranking keywords
4. Compares them against our site
5. Produces a prioritised action list

**Output we would pay for:**

| Section | Content |
|---|---|
| Gap analysis | Keywords they rank for, we do not |
| On-page issues | Missing meta, slow pages, thin content, broken structure |
| Technical | Schema gaps, index issues, Core Web Vitals |
| Backlink gap | Who links to them and not to us |
| Priority list | Ranked by effort vs. expected gain |

**Why it is sellable:** a business owner cannot do this. It takes a week of manual work. We deliver it in minutes.

**Our advantage:** we already have the price-comparison SEO infrastructure and a provider model registry. Real cost per crawl is known.

#### Agent B — Content Agent

**What sir described:** build content.

**What it does:**

1. Takes a target keyword and our positioning
2. Researches the SERP — who ranks, what they cover, what is missing
3. Drafts the outline from real gaps, not guesswork
4. Writes the draft in our brand voice
5. Generates internal links from our own content
6. Flags every factual claim needing a citation

**Critical design rule:** a human approves before anything publishes.

**Why it is sellable:** content is the first thing every business outsources. Making it cheap and fast is the entire value.

#### Agent C — Research Agent

**What sir described:** research.

**What it does:** crawls sources, extracts facts, cross-checks them, produces a cited brief. Uses our hybrid search and vector store so it remembers what we already know.

### 6.2 Why these three, first

| Agent | Reason |
|---|---|
| **SEO** | Highest perceived value. Clear deliverable. Easy to sell at a fixed price |
| **Content** | Every business needs it. Directly ties to the SEO agent |
| **Research** | Proves the multi-agent system. Research feeds content |

**These three chain naturally:**

```
SEO agent  →  finds keywords
                ↓
Research agent  →  gathers facts
                ↓
Content agent  →  writes the draft
                ↓
Human approves
```

**That chain is the multi-agent system, doing real commercial work.**
It is also the demo, the case study, and the product — at the same time.

---

## 7. What We Are Building vs. What Already Exists

So nobody rebuilds what is already shipped.

| Requested | Already exists | Genuinely new |
|---|---|---|
| Chat + Terminal + Agents connected | Three surfaces, no link | Job identity across all three |
| Agents as workers | 990-line processor, approvals, scheduling | Goal decomposition, tool execution, retry, reporting |
| Multi-agent | 11 agent tables | `job_blackboard`, `job_handoffs`, `job_dependencies` |
| UI overhaul | Working components, design system | Command centre, agent detail, unified job view |
| Folder structure | 21 schema files, 23 migrations | Promote agents, delete frozen routes |
| SEO agent | Price-comparison pages, model registry | Crawler, SERP fetch, gap analysis |
| Content agent | Nothing | Full pipeline with approval gate |
| Research agent | Hybrid search, pgvector | Source crawling, fact extraction, citations |

---

## 8. Sequencing — Why This Order

| Phase | Why here |
|---|---|
| **1. Polish** | Users click things that never finish. This is why we have 2 paying customers, not 20 |
| **2. Connect** | Three disconnected surfaces is the reason the product is hard to explain |
| **3. Workers** | Agents must earn the word "worker" before we sell them |
| **4. Multi-agent** | The differentiator. Only valuable once single agents are reliable |
| **5. Business agents** | Only sell what works. Business agents are how we prove value commercially |

**Reversing this order is how we got here.**
We built business agents before the product worked. Then we had nothing to sell them through.

---

## 9. Current Blockers

Ranked by damage.

| # | Blocker | Impact | Fix |
|---|---|---|---|
| 1 | **Worker not deployed in production** | Agents, alerts, runaway detection all dead in prod | One deploy |
| 2 | **No completed live payment** | Cannot reliably take money | One test purchase |
| 3 | **Three surfaces disconnected** | Product is hard to explain and use | Phase 1.3 |
| 4 | **Frozen features mounted** | Dead ends on click | Remove route mounts |
| 5 | **UI does not communicate value** | Looks like a prototype | Phase 1.4 |
| 6 | **Contradictory pricing** | Undermines every conversation | One source of truth |
| 7 | **Privacy and terms 404** | DPDP requirement, blocks payments | Write both |
| 8 | **Waitlist form stores nothing** | Losing every lead while showing "subscribed" | Real endpoint |

---

## 10. Definition Of Done — Phase 1

Phase 1 is complete when **all** of these are true:

- [ ] Background worker running in production
- [ ] A real payment completes end to end
- [ ] A job started in Chat finishes in Terminal
- [ ] Its cost appears exactly once in the dashboard
- [ ] A budget alert arrives by email
- [ ] Every navigation item opens a working screen
- [ ] No `legacy/` folder remains
- [ ] A new user understands the product without documentation
- [ ] Mock testimonials, fake logos, and frozen sections are gone
- [ ] Pricing matches across site, code and docs
- [ ] Privacy policy and terms are live
- [ ] Waitlist form stores real emails

---

**Next step:** start with blocker #1. Deploy the worker. Everything else waits behind it.