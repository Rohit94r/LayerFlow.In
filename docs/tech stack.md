# LayerFlow — Product & Technical Overview

**Rohit Jadhav & Suresh Patel**

---

## 1. What LayerFlow Is

**LayerFlow is the guardrail layer for AI agents.**

AI agents now write code, run commands, call tools and touch live systems.
They do this fast, cheaply, and without anyone watching.

LayerFlow is the single layer every agent request passes through before it reaches anything.

> **What an agent can touch. How much it can spend. A verifiable record of what it did.**

Three controls, one gateway:

| Control | What it does |
|---|---|
| **Permission** | Checks policy before every tool call. Allowed, or blocked with a reason |
| **Budget** | Hard ceiling enforced at the moment of the request |
| **Proof** | Append-only, tamper-evident log of every action with cost |

Nothing bypasses the gateway. Not chat. Not agents. Not the terminal.
That single chokepoint is what makes enforcement possible.

---

## 2. Why We Are Building This

### The problem

An agent's cost is decided **at runtime**, by something with no judgement and no bill.

Reported failures from real teams:

- `$1,893` balance after a spending limit was bypassed
- `$563` debt on a `$5` prepaid account
- Loops running overnight with nobody awake

### Why current tools do not solve it

| Category | Good at | **Misses** |
|---|---|---|
| AI gateways — LiteLLM, Portkey | Routing, caching, logging, budgets for humans | Cannot limit *which tools* an agent may call |
| Observability — LangSmith, Helicone | Shows what the model said | Shows it **after** the money is gone |
| Frameworks — LangGraph, CrewAI | Help you *build* an agent | Ship no policy layer to run it under |

> Every tool in this stack was built for a **person at a laptop**.
> An agent is not a person at a laptop.

The gap is a layer where an agent's **permissions, spend and actions** are enforced together.

Nobody has built it.

---

## 3. What We Are Building

### The workspace

One account. Three surfaces. Live today.

| Surface | What it is |
|---|---|
| **Web app** | Chat with real models, build agents, set budgets, view cost, manage keys |
| **Terminal `lf`** | One-line install. Chat, run agents, watch live cost. Single Go binary |
| **Gateway** | Every request passes through it. Budget, permission, audit |

Start a job in the browser. Finish it in the terminal. Same memory, same budgets, same audit trail.

### Inside it

- 9 model providers, 19 models with live pricing
- Multi-model chat with automatic failover
- Agent builder — goal, tools, permissions, memory
- Budget dashboard with hard caps
- Cost reports per project
- Key vault, encrypted
- Runaway kill switch
- MCP server, so agents can query their own spend

---

## 4. Multi-Agent Orchestration

**This is what we are building next.**

Today our agents run **in isolation**.
One agent cannot see what a sibling agent decided.
That means every agent re-explains the same context, and no agent can build on another's work.

### What we are building

Agents that **collaborate on one job**, sharing state.

```
        JOB CONTROLLER  —  state · budget · permissions
                  |
     PLANNER → RESEARCHER → CODER → TESTER
                  |
            BLACKBOARD  —  shared job state
```

One agent finishes. Its decisions are written to a shared board.
The next agent reads them and continues from there.
No re-explaining. No lost reasoning.

### What we add

| Table | Purpose |
|---|---|
| `jobs` | Root container, state machine |
| `job_agents` | Role, parent agent, permission scope |
| `job_dependencies` | Who waits for whom |
| `job_blackboard` | Typed shared state, versioned |
| `job_handoffs` | Intent, artifacts, constraints, budget remaining |
| `job_transitions` | Append-only history |

### Two rules that make it a product

**1. Permissions attenuate. Never escalate.**

A child agent can only narrow what its parent had.
A read-only agent can never grant itself write access.
**No agent can give another more than it holds.**

We are not aware of any platform that enforces this.

**2. One budget across the whole fleet.**

All agents in a job draw from one shared pool.
Cost is tracked **per agent and per job**.

So a team can answer: *which agent is expensive?*
No current platform answers that.

---

## 5. How We Solve Problems

This is the part we are proudest of. It is not a feature. It is how we build.

### We fix concurrency, because everyone gets it wrong

A normal budget check reads `used + cost > cap`, then deducts.
**Two separate steps.**

Ten agent requests arrive at the same instant.
All ten read `used = $49`. All ten pass. All ten run.
**The cap is blown ten times over.**

**Our fix:** `reserve → call → settle / release`
Runs as **one indivisible operation inside Redis Lua.**
Redis is single-threaded, so the check and the deduction physically cannot interleave.

| Decision | Reason |
|---|---|
| Redis, not Postgres | No connection locks. Built for atomic single-writer work |
| Lua inside Redis | Logic runs *inside* the engine, not around it |
| Never soft-fail | Hard `402`. No "maybe allow it and log a warning" |
| Release on failure | A failed request refunds instead of silently eating budget |
| Fail-closed by default | Enforcement down → reject. An outage must never mean unlimited spend |
| Concurrency-tested | Tests fire parallel requests at the cap on purpose |

The same primitive later handles model routing, per-tool budgets, and fleet quotas.
**One mechanism, three problems.**

### Other principles we build by

- **Fail closed, not open.** If we cannot enforce, we stop the request.
- **Refund on failure.** A timeout should not cost the customer.
- **One source of truth.** Prices come from one registry. Never typed twice.
- **Test the failure path.** Not "does it work" but "does it hold under load."
- **Standard tools, used well.** Boring and verifiable beats clever and unproven.

---

## 6. Tech Stack

| Layer | Technology | Why |
|---|---|---|
| **Web** | Next.js 16, React 19, TypeScript, Tailwind CSS | Largest ecosystem. Design consistency enforced at build time |
| **API + Worker** | Node 22, TypeScript, Hono, BullMQ, Redis, PostgreSQL + pgvector | One language across web and API. Single-threaded Redis gives us atomic operations |
| **Terminal CLI** | Go 1.25, Bubble Tea, ~18K lines | Single static binary. Sub-10ms startup. Cross-compiled for Mac, Linux, Windows |
| **Database** | PostgreSQL (Neon) with pgvector | Vector search over usage logs and conversations. Hybrid keyword + semantic retrieval |
| **Cache + Queue** | Redis (Upstash) via BullMQ | Fast atomic ops, background jobs with automatic retry |
| **Payments** | Dodo Payments | India-first. Signature-verified webhooks |
| **Email** | Resend | Transactional alerts and digests |
| **Infra** | Docker on Fly.io, Vercel | One image boots as API or worker. They can never disagree on version |

**Codebase:** ~127,000 lines
**Quality:** 246 backend tests · Playwright E2E · Go race detector · zero lint errors · CI on every commit

### Why this stack

We picked **boring, standard, heavily used** technology.

For a product holding other people's API keys and enforcing their budgets, **verifiable beats clever**.

The one piece we built ourselves is the enforcement engine. That is where the real engineering is, and it is the reason this product is defensible.

---

## 7. Cost Discipline

We are actively cutting cost. This is engineering, not afterthought.

| Principle | Effect |
|---|---|
| **BYOK default** — customers bring their own keys | We never pay model inference. Our compute does not scale with user count |
| **Buy, don't self-host** | Neon, Upstash, Vercel, Fly. Managed. We pay money to not be on call at 3 AM |
| **Volume testing on cheap tiers** | Routine integration tests cost almost nothing. Expensive models only for quality checks |
| **Smart routing, already built** | Each task goes to the cheapest model that can do it. The router that saves customers money saves us money |
| **Exact-match response cache** | Repeat requests served at zero inference cost |
| **Hard global demo cap** | 1,000 requests/day. A traffic spike cannot create an unbounded bill |
| **Scale-to-zero worker** | Background processing costs nothing when idle |
| **Free tier capped** | Free users cost real compute, so free runs are hard-capped at 20/day |

**The result:** infrastructure cost stays near-flat as customers grow.
About $45/month carries the first 100 customers. The same infra holds well past 1,000.

---

## 8. Pricing

The structure is fixed. **The price point is ours to choose**, and we will set it from the customer interviews.

| | **Free** | **Pro** | **Team** |
|---|---|---|---|
| Hard caps + audit trail | ✓ | ✓ | ✓ |
| Agent runs | Capped/day | Unlimited | Unlimited |
| Multi-agent orchestration | — | ✓ | ✓ |
| Permission policies | — | ✓ | ✓ |
| Kill switch | — | ✓ | ✓ |
| MCP server | — | ✓ | ✓ |
| Per-tenant cost attribution | — | — | ✓ |
| Bring your own keys | ✓ | ✓ | ✓ |
| **Price** | Free | **TBD** | Custom |

**Two rules we will not break:**

1. **We never take a margin on model spend.** You pay the model provider directly.
2. **Free means free.** No card, no trial that expires into a charge.

### How we will set the price

Not by guessing. From the buyer who already has the problem:

- Teams spending **$400–$3,500/month** on AI providers
- Already running at least one agent
- Have had a billing shock, or need per-tenant cost attribution

At that spend level, a low monthly price is **under 2% of the budget it governs.**
One prevented runaway covers a long time of subscription.

Below that tier the pain does not cost the customer enough to buy.
**We deliberately do not sell there.**

---

## 9. Summary

**What:** One gateway every AI agent request passes through.

**Why:** Agents decide their own cost at runtime, and nothing currently stops them.

**How:** Permission + Budget + Proof, enforced together, logged permanently.

**Next:** Multi-agent orchestration — agents that share state, with permissions that only narrow and one shared budget.

**Stack:** Standard, boring, heavily used. One piece built from scratch, and that piece is the product.

---

**Contact**
Rohit Jadhav · Founder
Suresh Patel · Co-founder

**Email:** rjdhav67@gmail.com
**Phone:** +91 84592 62203
**Live:** https://layerflow.dev