# LayerFlow — Incubation Proposal

**Rohit Jadhav & Suresh Patel** · October 2026

---

## 1. The Product

**LayerFlow is the guardrail layer for AI agents.**

Every request an agent makes goes through **one gateway** before it reaches anything.
Nothing bypasses it.
That one chokepoint is what makes permissions, budgets and audit possible.

**The problem.**

AI agents now write code, run commands, call tools.
Nobody is watching.
The cost of an agent gets decided at runtime by something with no judgement and no bill.

Real reported failures:

- `$1,893` balance after a spending limit was bypassed
- `$563` debt on a `$5` prepaid account
- Loops burning budget overnight

**Why existing tools miss it:**

| Category | Good at | Misses |
|---|---|---|
| Gateways (LiteLLM, Portkey) | Routing, logging, budgets for humans | Can't limit *which tools* an agent calls |
| Observability (LangSmith) | Sees what the model said | Sees it **after** the money goes |
| Frameworks (LangGraph, CrewAI) | Building an agent | No policy layer to run it under |

> Every tool here was built for a person at a laptop. An agent is not.

**Three controls:**

- **Permission** — policy check before every tool call
- **Budget** — hard cap, enforced at the request
- **Proof** — append-only record of every action

---

## 2. The Working Workspace

This is not a landing page with a waitlist. It is live and in use today.

**Web app** — sign in, chat with real models, create agents, set budgets, view cost, manage keys. Runs on Vercel.

**Terminal client `lf`** — one-line install. Chat, run agents, see live cost, sync with the browser. Single Go binary, starts instantly. On macOS, Linux, Windows.

**Both surfaces, one account.** Start a job in the browser, finish it in the terminal. Same memory, same budgets, same audit trail.

**Inside it:**

- 9 model providers, 19 models with live pricing
- Multi-model chat with automatic failover
- Agent builder — goal, tools, permissions, memory
- Budget dashboard with hard caps
- Cost reports per project
- Key vault, encrypted
- Kill switch
- MCP server, so agents can query their own spend

**Everything passes through the gateway.** Chat, agents and terminal alike.

---

## 3. Multi-Agent Orchestration — what we build next

Today our agents run **in isolation**. One agent cannot see what a sibling agent decided.

We are building shared state and handoffs.

**Shape:**

```
        JOB CONTROLLER  —  state · budget · permissions
                  |
     PLANNER → RESEARCHER → CODER → TESTER
                  |
            BLACKBOARD  —  shared job state
```

**Tables we add:**

- `jobs` — state machine
- `job_agents` — role, parent, permission scope
- `job_dependencies` — execution graph
- `job_blackboard` — typed shared key-value, versioned
- `job_handoffs` — intent, artifacts, constraints, budget left
- `job_transitions` — append-only history

**Two rules make this a product, not a feature:**

**1. Permissions attenuate. Never escalate.**
A child agent can only narrow what its parent had.
A read-only agent can never grant itself write.
No agent can give another more than it holds.

**2. One budget across the whole fleet.**
All agents in a job draw from one pool.
Cost tracked per agent and per job.
So the team can answer: *which agent is expensive?*

No platform answers that today.

---

## 4. The tech that actually matters

Everyone builds budget checks wrong.

A normal check reads `used + cost > cap`, then deducts.
Two separate steps.
Ten simultaneous agent requests all read `used = $49`. All ten pass. All ten run.
Cap blown ten times over.

**Our fix:** `reserve → call → settle / release`
Runs as **one indivisible operation inside Redis Lua.**
Redis is single-threaded. Check and deduction physically cannot interleave.

| Decision | Why |
|---|---|
| Redis, not Postgres | No connection locks. Built for atomic single-writer |
| Lua inside Redis | Logic runs *inside* the engine |
| Never soft-fail | Hard `402`. No "maybe allow and log a warning" |
| Release on failure | Failed requests refund instead of eating budget |
| Fail-closed | Enforcement down → reject. Outage must never mean unlimited spend |
| Concurrency-tested | Tests fire parallel requests at the cap on purpose |

Same primitive later handles model routing, per-tool budgets, fleet quotas.
**One mechanism, three problems.**

**Already shipped:** 467-line budget engine · 990-line agent runtime · 185-line runaway kill switch · 315-line MCP server · AES-256-GCM key vault with no-store mode · append-only audit trail · 246 backend tests · race detector · lint 0.

---

## 5. Business Model

**Free** — 20 agent runs/day
**Pro** — $9/month
**Team** — custom

**The structural advantage: BYOK.**
Customers bring their own keys. They pay OpenAI, Anthropic, Google directly.
**We take zero margin on model spend.**

Anyone reselling tokens carries 40–80% cost of revenue.
We carry almost none. Our margin is safe from the cost that kills most AI companies.

---

## 6. Why the Margin Holds — Even Though We Buy Every Service

We pay for everything.
Neon, Upstash, Vercel, Fly, Resend, Dodo, plus engineers.
Nothing self-hosted, nothing free to exploit.

That is still not a margin problem. Because of one rule:

> **We never resell model inference.**

Two different cost shapes sit on top of each other:

| Cost | Type | Behaviour as customers grow |
|---|---|---|
| Model inference | **None** | Customer pays the provider. Stays at ₹0 |
| Neon, Upstash, Vercel, Fly | **Fixed** | Same bill serves 10 customers or 10,000 |
| Payment processing | Variable | ~8% of revenue |
| Support | Founder time | Free at this stage |

**Fixed costs get thinner every month.**
Infra cost per customer keeps falling.

**Variable costs are already near zero**, because inference is not ours to pay.

So the real question is not *"is a high margin possible"* — a solo founder with zero inference cost is always going to clear 75%+.

The real question is: **does the fixed base get filled?**

That is a customer-acquisition problem.
It is not a margin problem.

### The honest numbers

**Contribution margin, per Pro customer — variable costs only:**

| Item | Per month |
|---|---|
| Revenue | $9.00 |
| Infra (compute, storage, Redis, bandwidth) | −$0.25 |
| Payment processing | −$0.68 |
| **Contribution** | **$8.07** |
| **Contribution margin** | **90%** |

**Company operating margin** — after fixed infrastructure **and** the free tier:

| Stage | Paying | Free | MRR | All costs | Net | Margin |
|---|---|---|---|---|---|---|
| Today | 0 | 0 | $0 | $45 | −$45 | — |
| Month 3 | 15 | 100 | $135 | $59 | $76 | 56% |
| Month 6 | 100 | 600 | $900 | $188 | $712 | 79% |
| Month 12 | 600 | 6,000 | $5,850 | $1,473 | $4,377 | **75%** |

**Read the last row honestly.**

Month 12 is not 90%. It is **75%** — because 6,000 free users still cost real compute, and engineers have to be paid.

We are showing you 75%, not the 90% headline, because the 90% figure ignores the free tier and ignores salaries.
The 90% number is real. It is just a per-customer number, not a company number.

---

## 7. ROI

Because we resell nothing, margin is structural.
Every dollar of revenue keeps **roughly 75–79 cents** at company level once every cost is counted.

At 600 paying customers that is about **$4,400/month net**, before any team revenue.

**Three things make the return worth taking:**

**1. The cost base is already built.**
The expensive engineering is done.
Enforcement engine, audit trail, agent runtime, key vault, CLI — all shipped and tested.
The next six months are finishing and selling, not rebuilding.

**2. The fixed base is small.**
About $45/month carries the first 100 customers.
The same infra holds well past 1,000.
Margin improves automatically as we fill it.

**3. The resources we need are worth far more than they cost.**
Two engineers, a marketing hand, mentors, legal review — at market rates this is a large number against a small one.

---

## 8. What We Need

### Cash, over 6 months

| Investment | Where it goes |
|---|---|
| Compute + infrastructure | Real-model testing, demo workloads, managed trial pool, production infra |
| Marketing support | Content, community management, launch campaigns, demo video |
| Design + launch assets | Landing page, onboarding, product screenshots, case studies |
| Legal, IP, DPDP | Privacy policy, terms, IP assignment, data-handling review |
| Contingency | Incidents, refunds, surprises |

No line here is speculative.
Every one maps to something already identified in the codebase or the plan.

### Engineers

This is the resource we cannot buy ourselves.
Two engineers, six months.

- One for multi-agent orchestration
- One for production hardening, security review, terminal agent loop

**Equity works for us — we are comfortable with it.**
Our proposal:

- 12-month vest, 1-year cliff
- 5–10% each, scaled to scope
- Market salary benchmark once funded

If incubation prefers to hire and place them with us, that structure works too.

### Connections

- Intro to teams already shipping AI features. We need 15 conversations, not reach
- Monthly mentor check-ins
- Demo-day slot
- Legal and IP counsel

### Equipment

An i7 workstation covers our workload. It is I/O bound, not CPU bound.
We do not train models, so no GPU is involved. We will manage the machine ourselves.

---

## 9. Current Progress

### Live and hosted

Running today on our own servers and a VPS.

- **Web workspace** — deployed and serving
- **Terminal client `lf`** — one-line install, live
- **API + background worker** — live on our own VPS
- Google sign-in, live AI chat, gateway, budgets, audit trail — all operational

### Real usage so far

| Stage | Number |
|---|---|
| Web impressions | **5,000+** |
| Unique visitors | **100+** |
| Free users | **10–15** |
| **Paying customers** | **2** |

**What the funnel says:**

| Step | Rate | Read |
|---|---|---|
| Impressions → visitors | ~2% | Normal |
| Visitors → free signup | ~12% | Strong |
| Free → paid | ~17% | Excellent for a free tier |

Nobody gets 17% free-to-paid by accident.
It means the users who sign up are the users who need it.

### Product maturity

**The core product is functionally complete.**
Chat, agents, terminal, budgets, permissions, audit, key vault, cost reports — all working and tested.

What is not done is the multi-agent collaboration layer, and production billing polish.
That is the scope of what we are asking incubation for.

### Technical backing

The core product has been technically reviewed and pressure-tested by working engineers at:

- **An Amazon software engineer**, Bangalore Amazon office
- **A full-stack developer**, based in Bangkok, working in Mumbai

Both have reviewed the architecture and the enforcement engine.
Neither is funded by this proposal — they are our technical reference, not our ask.

---

## 10. Month 6 Target

| Metric | Target |
|---|---|
| Multi-agent orchestration | Live and tested |
| Paying customers | 15–25 |
| MRR | $150–$400 |
| Company margin | 75%+ |
| Customer interviews | 15+ |
| Security review | Complete |
| Product-market fit | A documented yes or no, with data |

We are not projecting a large number.
We are committing to real evidence in six months, reported honestly either way.

---

## Closing

AI agents are about to touch every system we own.
Spend money we budgeted for someone else.
And act while we sleep.

**LayerFlow is the layer that decides what they may do.**

The enforcement engine, audit trail and agent runtime are already built and tested.
What remains is multi-agent collaboration, production hardening and the first real customers.

---

**Rohit Jadhav** · Founder
**Suresh Patel** · Co-founder

**Email:** rjdhav67@gmail.com
**Phone:** +91 84592 62203
**Live product:** https://layerflow.dev
**Terminal:** `curl -fsSL https://layerflow.dev/install | bash`