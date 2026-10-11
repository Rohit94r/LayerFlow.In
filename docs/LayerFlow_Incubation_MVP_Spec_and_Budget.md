# LayerFlow — Technical Specification, MVP Plan & Budget Request

**To:** Incubation Program
**From:** Rohit Jadhav & Suresh Patel
**Period:** 30-day MVP build cycle
**Prepared:** October 2026
**Status:** Working beta deployed · Seeking incubation support for MVP hardening and multi-agent orchestration

---

# 1. PRODUCT SUMMARY

## What LayerFlow Is

**LayerFlow is the guardrail layer for AI agents.** It decides what an agent can touch, how much it can spend, and leaves a verifiable record of what it did.

Every request an agent makes — to a model, a database, a file, an API — passes through **one gateway** before it reaches anything. Nothing bypasses it. That single chokepoint is what makes permissions, budgets, and audit possible.

## The Problem We Solve

AI agents now write code, run commands, and call tools without a human present. The cost of an agent is decided at runtime by something with no judgement and no bill. The documented failure modes are real:

- `$1,893` fraudulent balance after a spending limit was bypassed
- `$563` debt accrued on a `$5` prepaid account
- Runaway loops burning budget overnight with no one watching

Three categories of tooling exist today, and **none of them control the agent:**

| Category | Examples | Strength | **Blind spot** |
|---|---|---|---|
| AI gateways | LiteLLM, Portkey, Bifrost | Routing, caching, logging, budgets for **human developers** | Cannot constrain **which tools an agent may call** |
| AI observability | LangSmith, Helicone | See what the model said | Observes **after** the money is spent |
| Agent frameworks | LangGraph, CrewAI | Let you **build** an agent | Ship **no policy layer** to run it under |

> Every tool in the stack was built for a **person at a laptop**. The agent is not a person at a laptop.

## The Three Controls

| Control | Mechanism | Status |
|---|---|---|
| **Permission** | Policy check before every tool call — allowed or blocked, with a recorded reason | Shipped |
| **Budget** | Hard ceilings enforced at the request via atomic reserve → call → settle | Shipped |
| **Proof** | Append-only, tamper-evident log of every action with cost attribution | Shipped |

---

# 2. TECHNICAL ARCHITECTURE

## 2.1 Stack

| Layer | Technology | Rationale |
|---|---|---|
| **Web** | Next.js 16, React 19, TypeScript, Tailwind CSS | Largest ecosystem; design consistency enforced at build time |
| **API + Worker** | Node 22, TypeScript, Hono, BullMQ, Redis, PostgreSQL + pgvector | One language across web and API; single-threaded Redis gives us atomic operations |
| **Terminal CLI (`lf`)** | Go 1.25, Bubble Tea, ~18K lines | Single static binary, sub-10ms startup, cross-compiled for macOS/Linux/Windows |
| **Infrastructure** | Docker on Fly.io (two process groups from one image), Vercel, Neon, Upstash, Dodo Payments, Resend, GitHub Actions | One image boots as API or worker by env var — API and worker can never disagree on version |

**Total codebase:** ~127,000 lines · **246 backend tests** · Playwright E2E · Go race detector · zero lint errors · CI on every push.

## 2.2 The Enforcement Engine *(our defensible core)*

This is the piece we built ourselves, and the reason the product is defensible.

**The problem it solves.** A naive budget check reads `used + cost > cap`, then deducts. Those are two separate steps. If ten agent requests arrive simultaneously, all ten read `used = $49`, all ten pass, all ten execute — and the $50 cap is exceeded by ten times. **This is a race condition, and every company that builds this gets it wrong.**

**Our solution — atomic reserve/settle/release in Redis Lua:**

```
reserve()   →  inside ONE Redis execution: does the cap exist? is there room? deduct
call API    →  only if reserve succeeded
settle()    →  on success, commit the actual cost
release()   →  on failure or timeout, return the reservation
```

Redis is single-threaded, so the comparison and the subtraction **physically cannot be interleaved**.

**Engineering decisions behind it:**

| Decision | Reason |
|---|---|
| Redis, not Postgres | Postgres locks hold connections and are heavy; Redis is built for atomic single-writer operations |
| Lua inside Redis, not a transaction wrapper | Actual logic runs *inside* the engine — nothing can interleave between check and deduct |
| Never soft-fail | Cap hit returns a hard `402 budget_exceeded`. No "maybe allow it and log a warning" |
| Release on provider failure | A timed-out request refunds its reservation instead of silently eating budget |
| Fail-closed by default | If enforcement is unreachable, requests are **rejected**. An outage must never equal unlimited spend |
| Concurrency-tested | Tests deliberately fire concurrent requests at the cap to prove it holds under load |

**Why it matters commercially:** this same primitive scales to model routing, per-tool budgets, and fleet-wide quotas in future phases. *One mechanism, three problems* — that economy is the architecture.

## 2.3 Request Lifecycle

```
Agent requests: "write table users"
        │
        ▼
┌──────────────────────────────────────┐
│  LAYERFLOW GATEWAY                   │
│  1. WHO      agent-jobs → prod       │
│  2. HOW MUCH $3.10 used of $50 cap   │
│  3. WHAT      write:users            │
└──────────────────────────────────────┘
        │
   BLOCKED ──→ agent receives a refusal and can route around it
   EXECUTED ──→ cost attributed to job-4471, appended to audit log
```

**The agent never decides. The policy does.**

## 2.4 Security Posture

We hold customer API keys, so this is built to a standard, not to a demo.

| Control | Implementation |
|---|---|
| **Envelope encryption** | AES-256-GCM; the key-encryption key is held **separately from the database** — a full DB dump decrypts nothing |
| **No-store mode** | Keys used in-flight, never written to disk or logs (394-line test proves it) |
| **KEK rotation** | Re-encrypts all stored keys with an audit event, no downtime |
| **Append-only audit log** | Every key create / decrypt / revoke is recorded and queryable |
| **Log redaction** | Authorization headers, cookies, and API keys stripped automatically at the logger |
| **Fail-closed default** | Enforcement outage → requests rejected, not silently passed |

---

# 3. THE BUILD: MULTI-AGENT ORCHESTRATION

*This is the primary MVP deliverable, per incubation feedback.*

## 3.1 The Requirement

Multiple agents collaborating on one job, where:

1. Each agent knows **what the other agents are doing**
2. Agents share **context and state** through a common job
3. A later agent inherits the earlier agent's **decisions and constraints**
4. **Permissions and budgets flow correctly** between them

## 3.2 Current Limitation

Today, agents are **isolated**. Each run receives its own prompt and produces its own output. There is no shared blackboard, no handoff, no dependency graph. An agent cannot read a decision made by a sibling agent in the same job.

## 3.3 Target Architecture

```
                    ┌─────────────────────┐
                    │    JOB CONTROLLER    │
                    │  state · budget ·    │
                    │  permissions · trace │
                    └──────────┬──────────┘
                               │
              ┌────────────────┼────────────────┐
              ▼                ▼                ▼
      ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
      │   PLANNER    │→│   RESEARCHER │→│   CODER      │
      │              │ │              │ │              │
      │ writes:      │ │ reads:       │ │ reads:       │
      │  plan.v3     │ │  plan.v3     │ │  plan.v3     │
      │  constraints │ │              │ │  findings.md │
      └──────┬───────┘ └──────┬───────┘ └──────┬───────┘
             │                │                │
             └────────────────┴────────────────┘
                              ▼
                   ┌─────────────────────┐
                   │   SHARED BLACKBOARD  │
                   │  typed key-value      │
                   │  scoped to job-4471  │
                   └─────────────────────┘
```

## 3.4 Data Model

**Job state machine**

```
pending ──→ running ──→ blocked ──→ running ──→ completed
                │                        │
                └────────────────────────┴──→ failed
```

| Table | Purpose |
|---|---|
| `jobs` | Root container: state, total budget consumed, deadline, initiator |
| `job_agents` | One row per participating agent: role, status, parent agent, permission scope |
| `job_dependencies` | Directed graph: agent B depends on agent A |
| `job_blackboard` | Typed key-value store scoped to a job — the shared state layer |
| `job_handoffs` | Structured handoff records: from, to, intent, artifacts, constraints, budget remaining |
| `job_transitions` | Every state change, append-only — feeds the audit trail |

**Blackboard record:**

```json
{
  "job_id": "job-4471",
  "key": "plan.v3",
  "type": "plan",
  "written_by": "planner",
  "version": 3,
  "ttl_seconds": 3600,
  "payload": {
    "objective": "Migrate users table to new schema",
    "constraints": ["zero downtime", "no data loss"],
    "steps": ["add nullable column", "backfill", "dual-write", "drop old"]
  }
}
```

**Handoff record:**

```json
{
  "job_id": "job-4471",
  "from": "planner",
  "to": "coder",
  "intent": "Implement steps 1 and 2 only",
  "artifacts": ["plan.v3"],
  "constraints": ["zero downtime", "no data loss"],
  "budget_remaining_usd": 46.90,
  "accepted": true,
  "rejection_reason": null
}
```

## 3.5 The Two Rules That Make This Defensible

Everything above is orchestration. These two rules are the product.

### Rule 1 — Permissions attenuate, never escalate

> A child agent inherits its parent's permissions and may **only ever narrow them**. A coder agent with read-only access can never grant itself write access. **No agent can grant another agent more than it holds itself.**

This means a compromised or misbehaving agent cannot escalate its own reach. **We are not aware of any agent platform that enforces this**, and it is exactly the guarantee a security-conscious team needs.

### Rule 2 — One budget, attributed across the fleet

> All agents in a job draw from **one shared budget**, enforced by the same atomic primitive as a single agent. A planner that spends 80% of a job's budget leaves the coder a real, visible constraint — not a surprise failure three steps later.

Budget attribution is recorded **per agent and per job**, so a team can answer "which agent is expensive?" — a question no current platform answers.

## 3.6 Implementation Phases — 30 Days

### Phase 1 — Shared Blackboard *(Week 1)*
- `job_blackboard` table with typed records, versioning, TTL
- Read/write API scoped to a job
- **Done when:** any agent in a job can read a sibling's decision

### Phase 2 — Handoff Protocol *(Weeks 2–3)*
- Structured handoff message schema + validation
- Agent capability registry (what each role may do)
- Routing rules: task type → agent role
- Explicit rejection path with a machine-readable reason
- **Done when:** the planner hands a typed task to the coder and the coder can refuse

### Phase 3 — Job Orchestration *(Weeks 3–4)*
- Job state machine with durable transitions
- Dependency graph execution: parallel where independent, blocking where required
- Timeout, cancellation, and escalation
- Deadlock detection — an agent waiting on an agent that will never run
- **Done when:** a 5-agent job runs to completion, or fails cleanly with a reason

### Phase 4 — Permission & Budget Propagation *(Week 4)*
- **Permission attenuation** — child cannot exceed parent, enforced in the gateway
- **Shared job budget** — one atomic pool across all agents
- Per-agent cost attribution in the audit trail
- **Done when:** a read-only agent's write request is blocked, and the block appears in the log

### Phase 5 — Observability & Tests *(Week 4)*
- Full trace graph: agent → tool → result → cost
- Job replay from the transition log
- Concurrency tests on shared budget under parallel agents
- **Done when:** a failed job can be explained without reading source code

**Target:** all five phases complete and tested within 30 days.

---

# 4. CURRENT STATE & MVP HARDENING

*Per incubation feedback: everything works but not perfectly. This is the honest position.*

## 4.1 Shipped and Verified

| Area | Status |
|---|---|
| Marketing site + docs + blog + pricing (Vercel) | Live |
| Google sign-in, real sessions | Live |
| Chat with real AI models, streaming, auto model failover | Live |
| OpenAI-compatible gateway + usage + cache + savings headers | Live |
| `lf` terminal CLI, installable via one-line install | Live |
| Terminal ↔ cloud sync with conflict merge | Live |
| **Budget engine** — 467-line enforce module, atomic Lua reserve/settle/release | Shipped + tested |
| **Agent runtime** — 990-line execution processor, approvals, scheduling | Shipped + tested |
| **Audit trail** — append-only log + key-rotation events | Shipped + tested |
| **BYOK key vault** — AES-256-GCM, KEK rotation, no-store mode | Shipped + tested |
| **Runaway kill switch** — 185-line circuit breaker | Shipped + tested |
| **MCP server** — 315 lines, 4 live tools for agent-native spend queries | Shipped + tested |
| **9 provider adapters + 19-model live price registry** | Shipped |
| Quality gate | 246 tests, E2E, race detector, lint 0 |

## 4.2 Working But Not Perfect — the 30-Day Hardening List

| # | Item | Current behaviour | Target in 30 days |
|---|---|---|---|
| 1 | **Background worker in production** | Jobs enqueue but are not processed live | Worker deployed and running; agents, alerts, runaway detection all live |
| 2 | **Billing launch** | Dodo checkout + signed webhook wired, product ID not configured, no live purchase | Product created, one end-to-end test purchase completed, revenue enabled |
| 3 | **Multi-agent collaboration** | Agents are isolated; no shared state or handoff | Full orchestration per Section 3 |
| 4 | **Terminal agent loop** | `lf run` is a single-shot call; tools disabled | Multi-step loop with tool execution, approval gates, inline diff viewer (code already written, not yet wired) |
| 5 | **Files in chat** | Upload exists, not connected to the composer | End-to-end |
| 6 | **Price sheet unification** | Three conflicting prices across site, code, and docs | One source of truth, generated everywhere |
| 7 | **Marketing page honesty** | Landing page contains sections frozen by our own product plan; mock testimonials and third-party logos exist in the repo | Removed before anything can publish them |
| 8 | **Legal pages** | Privacy and terms links 404 | Both written — DPDP compliance is mandatory in India |
| 9 | **Analytics** | Not wired | PostHog on signup, first request, cap-hit, and upgrade |
| 10 | **Security review** | Built to a high standard, not externally audited | External review scheduled — we hold customer keys |

## 4.3 What We Will Not Build in This Cycle

Discipline matters more than surface area. Explicitly out of scope:

- Agent marketplace and revenue sharing
- Multi-region deployment and read replicas
- Our own foundation models
- Team collaboration features beyond shared budgets
- Anything not requested by a customer or required for the multi-agent system

---

# 5. BUSINESS MODEL & UNIT ECONOMICS

## 5.1 The Structural Advantage: BYOK

**We never take a margin on model spend.** Customers bring their own keys and pay OpenAI, Anthropic, or Google directly.

This is the single most important line in our model. Every competitor that resells model tokens carries **40–80% cost of revenue**. We carry approximately **zero**, because inference is never our expense.

Consequence: our gross margin is structurally protected against the one cost that destroys most AI businesses.

## 5.2 Plans

| | **Developer** | **Pro** | **Team** |
|---|---|---|---|
| **Price** | Free | **$9 / month** | Custom |
| Hard caps + audit trail | ✓ | ✓ | ✓ |
| Agent runs | 20 / day | Unlimited | Unlimited |
| Multi-agent orchestration | — | ✓ | ✓ |
| Agent permission policies | — | ✓ | ✓ |
| Kill switch + runaway detection | — | ✓ | ✓ |
| MCP server access | — | ✓ | ✓ |
| Per-tenant cost attribution | — | — | ✓ |
| Bring your own keys | ✓ | ✓ | ✓ |

## 5.3 Cost Per Customer — Pro Plan at $9/month

| Cost item | Per customer / month | Note |
|---|---|---|
| **Model inference** | **$0.00** | Customer pays the provider directly (BYOK) |
| Compute (gateway requests) | $0.08 | Shared infrastructure, marginal cost |
| Storage (usage ledger, audit log) | $0.07 | Growth is sublinear — compressed audit retention |
| Redis (sessions, cache, budget keys) | $0.05 | Keys expire at 1 hour |
| Bandwidth / egress | $0.05 | Response proxying |
| **Total COGS** | **$0.25** | |
| Payment processing (~2% + $0.50) | $0.68 | Dodo Payments |
| **Total cost** | **$0.93** | |
| **Net per customer** | **$8.07** | |
| **Net margin** | **~90%** | |

**At the Starter tier ($5/month):** COGS $0.25 + payment $0.60 = $0.85 → **net $4.15, ~83% margin.** Still strongly positive, so the free tier is affordable.

## 5.4 How the Money Is Split

| Stage | Volume | MRR | Costs | Net | Margin |
|---|---|---|---|---|---|
| **Today** | 0 paying | $0 | ~$45 fixed | −$45 | — |
| **Month 3** | 15 Pro | $135 | ~$45 | $90 | 67% |
| **Month 6** | 100 Pro | $900 | ~$95 | $805 | 89% |
| **Month 12** | 600 Pro + 3 Team | ~$6,000 | ~$420 | $5,580 | 93% |

Fixed infrastructure cost rises **sublinearly** — the same $45/month baseline supports roughly the first 100 customers. Margin improves as volume grows because our largest cost is fixed, not variable.

## 5.5 Where Every Rupee Goes

At $9/month, from a customer's payment:

| Share | Goes to |
|---|---|
| **~2%** | Payment processing to Dodo |
| **~7%** | Infrastructure at scale (compute, storage, bandwidth, Redis) |
| **~90%** | Gross margin — funds development, support, and the incubation runway |

There is no model resale, no token markup, and no hidden fee. We are infrastructure, and we are paid like infrastructure.

## 5.6 Growth Model

**Phase 1 — Free tier establishes the habit.** No card required, 20 agent runs a day. The developer sees their first agent hit a cap and get blocked.

**Phase 2 — Pro monetises enforcement.** The user who already depends on the free tier upgrades when a project genuinely needs unlimited runs, multi-agent jobs, or audit history.

**Phase 3 — Team monetises accountability.** The team plan sells per-tenant cost attribution and shared budgets — the trigger is a pricing decision, not a preference.

**Retention engine:** once a team's agent activity lives in our audit log, switching means losing the history. **Retention is structural, not a feature we have to build.**

## 5.7 Why $9 Is the Right Price

We validated this against spend tiers before fixing it. The tier where this product creates real value is a team spending **$400–$3,500/month** across AI providers:

- $9 is **under 2%** of the budget it governs
- One prevented runaway event covers **years** of the product

Below that tier — hobbyists, students, low-spend freelancers — the problem does not cost the customer enough to be a purchase. **We deliberately do not sell to them.** Serving a tier that cannot pay costs more than it earns.

---

# 6. BUDGET REQUEST

## 6.1 What We Are Asking For — 6 Months

| Category | Amount (₹) | Amount (USD) | Purpose |
|---|---|---|---|
| **Compute & infrastructure credits** | ₹72,000 | ~$865 | Real-model testing, demo workloads, managed trial pool, production infra |
| **Marketing support** (team, 6 months) | ₹60,000 | ~$720 | Part-time content, community, launch campaigns, demo video |
| **Design & launch assets** (one-time) | ₹40,000 | ~$480 | Landing page, onboarding, product screenshots, case studies |
| **Legal / IP / DPDP review** (one-time) | ₹15,000 | ~$180 | Privacy policy, terms, IP assignment, DPDP data-handling review |
| **Contingency** | ₹20,000 | ~$240 | Refunds, incidents, surprises |
| **TOTAL REQUESTED** | **₹2,07,000** | **~$2,485** | |

**We are funding ourselves:** all personal development time, existing free-tier infrastructure, our own hardware, and ongoing personal expenses. We are not asking incubation to fund our lifestyle — only to buy the resources that unblock the MVP and the first customers.

## 6.2 Compute Cost Discipline

Compute is our largest ask, so we treat it as an engineering problem, not a line item.

| Principle | Effect |
|---|---|
| **BYOK by default** | Customers' inference cost is theirs, not ours. Our compute spend does not scale with user growth |
| **Volume testing on free/cheap tiers** (Groq, Gemini) | Routine integration testing costs ~0. Expensive models used only for quality validation |
| **Smart routing already built** | The gateway routes each task to the cheapest model that can do it — the same router that saves our customers money saves us money |
| **Exact-match response cache** | Repeated requests are served from cache at zero inference cost |
| **Strict global demo cap** | Managed trial usage capped at 1,000 requests/day globally, so a traffic spike cannot produce an unbounded bill |
| **Scale-to-zero worker** | Background processing costs nothing when idle |

At the 100-customer stage our total infrastructure is ~$95/month. **Compute is a testing cost for us, not a production cost.**

## 6.3 What We Explicitly Do Not Need

Stating this is as important as stating what we need.

| Not needed | Reason |
|---|---|
| **GPU** | We do not train models. Every model we use is third-party and customer-supplied. A GPU would contradict our own architecture |
| **i9 / high-end workstation** | An **i7 is entirely sufficient.** Our workload is a containerised API, a background worker, and a 246-test suite. Development is network- and I/O-bound, not CPU-bound |
| **Paid advertising** | We will prove organic conversion first. Paying for traffic before we know a signup converts is the fastest way to waste this budget |
| **Additional engineering hires** | Two founders can build this MVP. More engineers would add coordination cost, not speed |
| **Office space or equipment** | Fully remote |
| **Founders' salaries** | We are funding our own time |

**On the workstation:** we accept the i7. If a later phase requires on-device inference for the local intelligence layer (task classification, routing models), we will re-evaluate a GPU with a specific, justified workload attached.

## 6.4 What We Commit to in Return

| Commitment | Deadline |
|---|---|
| Complete all 5 phases of multi-agent orchestration | **Day 30** |
| Deploy the background worker; agents, alerts, and kill switch live in production | **Day 7** |
| Complete an end-to-end test purchase; revenue enabled | **Day 10** |
| External security review of the key vault and webhooks | **Day 30** |
| Run **15 customer interviews** against the target buyer | **Day 90** |
| Publish a written **kill-or-continue decision** at day 90 | **Day 90** |
| Report the five operating numbers weekly — signups, active users, agent runs, paying customers, MRR | Weekly |
| No new feature until three users have requested it | Ongoing |

## 6.5 Expected Outcome at Month 6

| Metric | Target |
|---|---|
| Multi-agent orchestration | **Live and tested** |
| Paying customers | **15–25** |
| Monthly recurring revenue | **$150–$400** |
| Customer interviews completed | **15+** |
| Security review | **Complete** |
| Product-market fit evidence | **A documented yes or no, with the data to support it** |

We are not projecting a large number. We are committing to producing **real evidence** within 6 months — and to reporting it honestly whether it is positive or negative.

---

# 7. CLOSING

AI agents are about to touch every system we own, spend money we budgeted for someone else, and act while we sleep.

**LayerFlow is the layer that decides what they may do.**

The enforcement engine, the audit trail, and the agent runtime are built and tested. What remains is the multi-agent collaboration layer, production hardening, and the first real customers.

We are asking for **₹2,07,000 over six months** and **30 days of focused build time** to turn a working system into a defensible product.

---

**Rohit Jadhav** · Founder
**Suresh Patel** · Co-founder

*Contact: [email] · [phone] · https://layerflow.dev*