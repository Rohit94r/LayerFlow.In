# LayerFlow — Incubation Deck v2 (Panel-Ready)

**Audience:** non-technical incubation panel. Optimize for *one repeatable sentence*, *verifiable proof*, and *specific asks*.
**Removed:** the 4-stage model-training roadmap, the agent marketplace, the 3-way platform diagram, and any traction number not screenshot-verifiable.
**Added:** named enemy, named buyer, a falsifiable 90-day bet, and an honesty slide.

---

# SLIDE 01 — COVER

## AI agents can now touch real systems and spend real money.

### LayerFlow
**The guardrail layer for AI agents.**

> LayerFlow decides **what an agent can touch**, **how much it can spend**, and **leaves a verifiable record of what it did**.

**Rohit Jadhav & Suresh Patel**
*Working system · Deployed website · Deployed CLI · Beta*

---
> **Speaker note (do not read this aloud):** Say the three-part sentence and stop. Do not add "AI workspace," do not mention chat, do not mention models. If they ask "so what is it," that means the sentence worked — let them ask.

---

# SLIDE 02 — THE PROBLEM

## It is 3:47 AM. An agent has a bug. Nobody is watching.

An autonomous agent is running a loop on someone else's server.

- It is calling a paid model, over and over, with no human in the loop.
- It has permission to reach a database, a file system, an API key.
- The only person who could stop it is asleep.

**At 6 AM the invoice arrives.**

> Real 2026 billing-shock reports from developers running AI agents:
> **$1,893** fraudulent balance after a limit was bypassed · **$563** debt on a $5 prepaid account · *"Charged while not using the API."*

These are not hypotheticals. They are recurring, documented, and growing — because agent volume is growing.

---

# SLIDE 03 — WHY NOW

## Two curves crossed in the last 24 months.

**Curve 1 — Agents got capable.**
They write code, run commands, call tools, and act on a system without asking.

**Curve 2 — AI spend became variable.**
Usage is no longer a fixed monthly line. It scales with what the agent decides to do. Prices fell 40–60%; usage grew faster.

> **When a system's cost is decided at runtime by a non-human, the budget stops being a finance problem and becomes an engineering problem.**

Nobody has built the engineering answer yet.

**Market context (for the panel, keep in the appendix if short on time):**
- Worldwide AI spend, 2026: **$2.59T, +47% YoY** — *Gartner, May 2026*
- AI infrastructure: **$487B (2026) → $1.08T (2029)** — *IDC*
- Enterprise AI gateway market: **$0.88B → $11.32B by 2035, 29% CAGR**; SME segment fastest at **33.8%** — *SNS Insider*

---

# SLIDE 04 — THE GAP

## Three categories exist. None of them control the agent.

| Category | Examples | What they are good at | **What they cannot do** |
|---|---|---|---|
| **AI gateways** | LiteLLM, Portkey, Bifrost | Routing, caching, logging, budgets for *human developers* | Can't constrain **which tools an agent may call** |
| **AI observability** | LangSmith, Helicone | See what the model said | Sees it **after** the money is spent |
| **Agent frameworks** | LangGraph, CrewAI, MCP clients | Let you *build* an agent | Hand you **no policy layer** to run it under |

**The gap**

> Every tool in the stack was built for a **person at a laptop**. The agent is not a person at a laptop. The agent has no judgement, no context, and no bill.

**What does not exist yet:** one layer where an agent's permissions, its spend, and its actions are enforced together.

---

# SLIDE 05 — THE SOLUTION

## One layer. Three controls. Every agent action passes through it.

### 01 — PERMISSION
Before an agent touches a database, a file, or a key, LayerFlow checks a policy the team wrote. Allowed, or blocked — with a reason.

### 02 — BUDGET
Hard ceilings enforced *at the request*, not reported after. Redis atomic reserve → call → settle. A cap cannot be raced, retried past, or overrun. At 50 / 80 / 100% the humans get told.

### 03 — PROOF
Every action written to an append-only log with a tamper-evident trail. Who authorised it, what it did, what it cost. The record outlives the incident.

> **An agent can now do real work without becoming an unbounded liability.**

---

# SLIDE 06 — HOW IT WORKS

## One task, end to end.

**An agent is asked to migrate a database.**

```
Agent requests: "read table users"
        │
        ▼
┌─────────────────────────────────────┐
│  LAYERFLOW GATEWAY                  │
│                                     │
│  1. WHO      agent-jobs → prod      │
│     Allowed? yes                    │
│                                     │
│  2. HOW MUCH $3.10 used of $50 cap  │
│     Allowed? yes                    │
│                                     │
│  3. WHAT      read:users            │
│     Allowed? no — writes only       │
└─────────────────────────────────────┘
        │
   BLOCKED ──→ agent receives a refusal
        │          and routes around it
        ▼
   (denied)
```

**The same call, 20 minutes later:**

```
Agent requests: "read table users"
   1. WHO    allowed                  ✓
   2. HOW MUCH  $4.10 of $50          ✓
   3. WHAT   read:users               ✓
        │
        ▼
   EXECUTED ──→ cost $1.00 attributed to job-4471
                 appended to the audit log
```

**The agent never gets to decide.** The policy does.

---

# SLIDE 07 — WHO WE SERVE

## Teams already shipping AI to paying users.

**The person we sell to:** the founder or engineering lead who is accountable when an agent misbehaves — and who currently has no way to stop it.

| | **Now** | **Next** | **Scale** |
|---|---|---|---|
| **Who** | Solo devs & small teams shipping AI features | Product companies with AI in the customer-facing product | Regulated teams — fintech, health, legal |
| **Trigger** | First billing shock, or one agent too many | Per-tenant cost attribution becomes a pricing decision | Audit, compliance, vendor risk |
| **Spend** | $400–$3,500 / month across providers | $10k+ / month | Enterprise |
| **Why they pay** | One stopped runaway pays for years of the product | Incorrect per-customer pricing is *lost margin*, not a rounding error | An agent audit is a legal requirement |

> **Deliberately not selling to:** students wanting a chatbot, hobbyists under $50/month, and enterprises without an agent in production.

**Why this buyer:** it is the only tier where a $9 product is <2% of the budget it governs. Everyone below this tier has no problem worth solving.

---

# SLIDE 08 — THE MARKET

## The spend is already enormous. The controls are not.

- Worldwide AI spend, 2026: **$2.59T**, up 47% year over year — *Gartner*
- AI infrastructure: **$487B (2026) → $1.08T (2029)** — *IDC*
- Enterprise AI gateway market: **$0.88B → $11.32B by 2035**, 29% CAGR — *SNS Insider*
- Within that, **small and mid-sized teams are the fastest-growing segment at 33.8% CAGR**

**How we enter:** bottom-up, from the SMB tier, into a market the enterprise end is already consolidating.

**And what that consolidation tells us:**

| Company | What happened |
|---|---|
| Portkey | Acquired by **Palo Alto Networks**, May 2026 |
| Helicone | Acquired by **Mintlify**, March 2026 |
| Unify | Shut down its routing product |

> The money went into the **enterprise compliance end**. Nobody bought the **small-team, agent-native control layer** — because it did not exist. That is the space, and it is not closing.

---

# SLIDE 09 — WHAT WE HAVE ACTUALLY BUILT

## This is not a prototype. This is a system.

| | Status | Proof |
|---|---|---|
| **Budget engine** — atomic reserve / settle / release | Shipped | Redis Lua single-writer; never soft-fails, returns a hard `402` at the cap |
| **Agent runtime** — approvals, scheduling, tool execution | Shipped | 604-line execution processor; 13 agent templates |
| **Audit trail** — append-only, tamper-evident | Shipped | `audit_logs` + key-rotation events, queryable by an admin |
| **BYOK key vault** | Shipped | AES-256-GCM, KEK rotation, **no-store mode where keys are never written at all** |
| **Runaway kill switch** | Shipped | Auto-pause on repeated identical calls; circuit breaker |
| **MCP server + `lf` CLI** | Shipped | Agents read spend and set caps directly; Go CLI, installable in one line |
| **Model layer** | Shipped | 9 provider adapters, 19-model live price registry |
| **Quality** | Verified | **246 backend tests**, 9 web tests, Playwright E2E, Go race tests, lint 0 |
| **Live** | Deployed | Marketing site, Google sign-in, live AI chat, working gateway, installable CLI |
| **Billing** | Wired, **not yet launched** | Dodo checkout + signature-verified webhook — product IDs pending |

> **The honest one-liner:** the system works. Two operational steps stand between it and being live for paying users — both listed on the asks slide.

---
> **Speaker note:** This is the slide that wins you the room. Say "246 automated tests" and pause. It is a concrete, unfakeable signal of execution discipline.

---

# SLIDE 10 — WHAT WE HAVE **NOT** PROVEN

## We would rather show you this than hide it.

**We have not yet proven anyone will pay us.**

Our own internal audit, run against our own code and live market data, returned this:

| Our original pitch | What the audit found |
|---|---|
| "An AI workspace for developers" | *"Anything that looks like ChatGPT with extra features will lose."* Rated **3 / 10** on problem clarity. |
| Our named ICP: freelancers | They run at **99%+ margin**. Saving a freelancer $40/month is not a purchase. **They are the wrong customer.** |
| Our differentiator | *"LiteLLM ships our pitch, verbatim, for free, with 140+ providers vs our 9."* |

**So we changed the sentence, not the code.** We stopped selling a workspace and started building the layer the workspace was missing.

**What we have instead of revenue:** a shipped system, a working demo, and one hypothesis we are about to test with 15 in-depth customer interviews.

> We would rather show a panel a wrong answer we found ourselves than a right answer we borrowed.

---
> **Speaker note:** This is the highest-risk slide and the highest-return one. Panels reward calibrated founders far more than they reward optimistic ones. Say it in your own words — do not read the table aloud.

---

# SLIDE 11 — OUR 90-DAY BET

## One hypothesis. Fifteen conversations. A number that decides it.

**Hypothesis:** Teams spending $400+/month on AI providers, and already running at least one agent, will pay for enforced limits and an audit trail.

**We will run 15 interviews in 90 days against this test:**

| Question | What a good answer looks like | What kills us |
|---|---|---|
| "What did your last surprise AI bill look like, in dollars?" | **>$200** | "Never happened" |
| "What happens when a request exceeds your limit?" | "I find out after" / "nothing" | "We have a dashboard" |
| "Show me how you'd know what one customer of yours costs to serve." | Cannot answer in 30 seconds | Spreadsheet works fine |
| "Would you enforce a hard cap if it took 2 minutes?" | "Yes, if it can't be bypassed" | "I'd be afraid of it blocking work" |

**Decision rule, agreed in advance:**

- **≥3 say yes →** we ship the customer invoice line item and keep going.
- **0–2 say yes →** we do not build more. We change the buyer, not the product.

**We are also fixing, this week, before any of the above:** the deployment of our job worker, and launching billing. Both are one command and one dashboard click. Until they are done, we cannot honestly claim revenue.

---

# SLIDE 12 — BUSINESS MODEL

## Priced so that one saved runaway pays for the year.

| | **Developer** | **Pro** | **Team** |
|---|---|---|---|
| **Price** | Free | $9 / month | Custom |
| **Hard caps + audit trail** | ✓ | ✓ | ✓ |
| **Unlimited agent runs** | 20 / day | ✓ | ✓ |
| **Agent permissions policy** | — | ✓ | ✓ |
| **Kill switch + runaway detection** | — | ✓ | ✓ |
| **MCP server access** | — | ✓ | ✓ |
| **Per-tenant cost attribution** | — | — | ✓ |
| **Bring your own keys** | ✓ (100%) | ✓ | ✓ |

**Three rules we will not break:**
1. **We never take a margin on model spend.** You pay OpenAI, Anthropic, or Google directly. We are infrastructure, not a reseller.
2. **Free means free.** No card, no trial that expires into a charge.
3. **Your keys can be configured to never touch our servers at all** — a mode we built and tested specifically because we know this is the first objection.

**Why $9 works:** at the buyer we have chosen, this is under 2% of the AI spend it governs. A single prevented runaway event — a **$563** sleepover — covers years of the product.

---
> **⚠️ Speaker note — do not skip:** Your three price sheets currently disagree. `plans.ts` says Free/$9. The website says $0/$19/$49. Your old deck said $0/$5/$14. **Say one number out loud: $9 Pro.** Do not quote the others. Fix the website before the panel clicks the link.

---

# SLIDE 13 — WHY WE WIN

## We are not competing with the gateway. We are competing with nothing.

**What we will not win on:** model count (LiteLLM has 140+), raw speed, or a bigger feature list.

**What we own:**

| Our asset | Why it is hard to copy |
|---|---|
| **The enforcement engine** — atomic caps that cannot be raced, retried past, or overrun | Most teams get concurrency wrong here. Ours is a single-writer primitive with a full test suite. It is the least glamorous thing we built and the hardest to get right. |
| **The failure record** — every denied call and every overrun, append-only | The longer we run, the more expensive it is to match. This is data that only exists because real agents failed against it. |
| **Agent-native surfaces** — MCP server plus a terminal CLI agents call directly | We are reachable by the agent, not just by the human. Distribution through the thing that needs us. |
| **Speed** | Palo Alto bought Portkey. They are not coming back for a $9 product for a three-person team. Small gaps are the only gaps a founder can win. |

> **Our moat is not the feature list. It is the failure data that only accrues to whoever is enforcing in production.**

---

# SLIDE 14 — WHERE THIS GOES

## Agent, then fleet.

**Today — one agent, one team.**
Hard caps, permissions, audit trail. A single job that cannot run away.

**Next 12 months — many agents, one policy.**
- A shared policy layer across every agent, tool, and environment
- Fleet view: every agent, every run, every rupee, one screen
- Policy-as-code, versioned, with rollback
- Auto-detect an agent running where it should not be

**The long game — the agent control plane.**
When every company runs agents the way they run services, someone owns their permissions, their budget, and their audit trail. That someone is infrastructure. We intend to be it.

> We do not need to build a better model to win. We need to be the layer every model runs inside.

---
> **Speaker note:** Stop here. Do **not** discuss training our own models. Your own audit concluded we do not need to, and a panel will correctly ask where the money comes from. Appendix A has the honest version if they push.

---

# SLIDE 15 — WHY US, AND WHAT WE NEED

## We are asking for 12 months, not funding to explore.

### What we already have
Shipped enforcement engine · live agent runtime · append-only audit trail · key vault with no-store mode · kill switch · MCP server · installable CLI · 246 backend tests · deployed site · one founder who is also the target customer

### What we need — specific, with dates

| Ask | Why it is the bottleneck | By when |
|---|---|---|
| **Compute credits** — $150–300/month of model + infra budget | We test against real models, not mocks. Every feature we have is validated this way. | Week 1 |
| **First 5 design partners** — intros to teams shipping AI features | We do not need reach. We need **five specific conversations**. | Week 2 |
| **Mentorship on GTM + pricing** | Our pricing has never been tested against a real buyer. | Week 3 |
| **Legal / IP / DPDP review** | We hold customer API keys. One leak ends the company. This is non-negotiable. | Week 4 |
| **Demo-day presence + a working demo** | Our whole pitch is 60 seconds. We need a room. | Ongoing |

### What we are committing to
- The **15 interviews** in 90 days, published internally whether the answer is yes or no
- A **written kill decision** at day 90 if fewer than 3 of 15 say yes
- No new feature before 3 users ask for it

---

### Final statement

> AI agents are about to touch every system we own, spend money we budgeted for someone else, and act while we sleep.
>
> **LayerFlow is the layer that decides what they may do.**
>
> Not in ten years. This quarter.

# **LayerFlow**
### The guardrail layer for AI agents.

**Rohit Jadhav & Suresh Patel**

---
---

# APPENDIX A — For technical questions

*Use only if the panel asks. Never present this unprompted.*

## A1. "Why not just use LiteLLM?"

Correct — and we would tell anyone to start there. LiteLLM is excellent and free, and it is genuinely the right answer for routing, caching, and logging.

**What LiteLLM does not do:** decide whether *an agent* may call `write:users`, and record why it was refused.

Our position is deliberately **not** competing on gateway features. We sit one level above: the agent's permissions and its budget are enforced together, and every decision is recorded.

We are LiteLLM-compatible by design — our gateway is OpenAI-compatible, so the migration path is a base URL change.

## A2. "Are you going to train your own model?"

No, and we wrote down why. Our own audit concluded:

> *"We don't need to build a general-purpose foundation model first."*

The intelligence we build is **narrow and above the model**: routing decisions, task classification, tool selection, agent evaluation, and cost/latency optimisation. Where we genuinely build proprietary models later, it will be narrow and only where it creates measurable product advantage.

Every model today is third-party, and that is a deliberate choice about focus and cost.

## A3. "Why should we trust you with our API keys?"

Legitimate question, so here is the engineering answer:

- **AES-256-GCM** encryption, with the key-encryption key held **separately** from the database
- **Key rotation** that re-encrypts every stored key, logged as an event
- **No-store mode** — the key is used in-flight and never written to disk or to a log, enforced by a mode specifically built and tested for this
- **Append-only audit log** of every key create / decrypt / revoke
- **Fail-closed by default** — if enforcement is unavailable, requests are rejected rather than silently let through
- We are asking for an external security review as part of the incubation ask. We would rather be reviewed than assert it.

## A4. "How is this different from just reading your logs?"

Logs are **after**. We are **before**.

A log tells you the loop ran 4,000 times. A guardrail stops call 141, at $50, before it happens — and the agent receives a refusal it can route around.

Cost reporting tools also read local CLI logs and therefore cannot block anything. **We prevent. They observe.**

## A5. "What is your technical stack?"

- **API + worker:** TypeScript on Node 22 · Hono · BullMQ/Redis · Drizzle ORM · PostgreSQL + pgvector (Neon)
- **Web:** Next.js 16 · React 19 · Tailwind
- **CLI:** Go · Bubble Tea · ~18K lines
- **Infra:** Fly.io (Docker, two process groups) · Vercel · Dodo Payments · Resend · GitHub Actions
- **Quality:** 246 backend tests · Playwright E2E · Go race detector · lint 0 · CI on every push

## A6. "What is your traction?"

Answer honestly, in this order:

1. Deployed and working: site, sign-in, live AI chat, gateway, CLI.
2. Shipped and tested: enforcement engine, agent runtime, audit trail, kill switch, MCP server.
3. **Not yet launched:** billing. Not yet proven: willingness to pay.
4. **In progress:** 15 customer interviews over 90 days, with a published kill decision at day 90.

> If asked for revenue before billing is live, the answer is: *"We have not launched billing yet, so we have zero revenue. Here is exactly why, and here is the week it flips."*

Never state a traction number that is not in front of you on a screen.

---
---

# APPENDIX B — Panel Q&A rapid-fire

| Likely question | The right answer, in one breath |
|---|---|
| "What's the TAM?" | "$2.59T of AI spend in 2026; the gateway layer alone is $0.88B growing 29% a year. We enter at the SMB tier, which is the fastest-growing segment at 33.8%." |
| "Who are your competitors?" | "For routing and logging, LiteLLM — and it's great. For observability, LangSmith. Neither can constrain an agent. That's the gap." |
| "What if OpenAI or Anthropic builds this?" | "They sell intelligence, not governance. Their incentive is to make agents do *more*, not to stop them. Also, the enterprise end has already been bought up — Palo Alto took Portkey. That leaves the small-team end." |
| "Why do you need an incubator if you have a working product?" | "Because our bottleneck is not code. It is **five specific customer conversations and a security review**. Code is not what we are missing." |
| "What if the 15 interviews fail?" | "Then we do not build more. We change the buyer, not the product — and we will have written that down before we start, so we cannot quietly redefine the bet afterwards." |
| "What's your biggest risk?" | "That this is a real infrastructure need that only becomes urgent at a scale we cannot reach yet. The 15 interviews exist to find out early, cheaply." |
| "What do you do if this fails?" | "The system is real, tested, and documented. It is a strong portfolio piece and a clean reference implementation. The downside is bounded." |
| "Why you two?" | "We are both the target customer. We built this because we needed it, and we are the ones who will decide whether it is good enough." |

---
---

# APPENDIX C — Pre-presentation checklist

## Do these before you walk in

- [ ] **Verify the traction claim.** Open Dodo → active subscriptions. **4 customers / $20 MRR is either true or it comes out of this deck.** Never present an unverified number.
- [ ] **Deploy the job worker** (`npm run deploy:api`) so agents, alerts, and runaways actually process in production.
- [ ] **Launch billing** — create the Dodo product, set the ID, run one test purchase. Until this flips you have no revenue, and you must say so.
- [ ] **Fix the website.** Three price sheets currently disagree. Set all of them to **Free / $9 Pro / Team custom**, generated from one file.
- [ ] **Remove the job-hunt agent section** from the landing page. Our own plan marked it *do not build*. A panel will click it and find a promise we do not intend to keep.
- [ ] **Remove the fake testimonials and the 15 customer logos** from the repo before anything can import them. Real company names presented as customers is a reputational detonation.
- [ ] **Write down / privacy / terms.** The footer links 404. Taking payments and storing API keys makes this a legal requirement in India, not optional.
- [ ] **Memorise the three-part sentence.** "What it can touch. How much it can spend. A record of what it did." Say it identically every time. Repetition is what makes it stick.
- [ ] **Have the demo ready offline.** One command, one screenshot, no wifi dependency.

## The only three numbers to remember

| Number | What it is |
|---|---|
| **246** | backend tests, all passing — the proof you can execute |
| **60 seconds** | how long the demo takes |
| **15** | interviews that decide the company by day 90 |

## If you only have five minutes

Slides **1 → 2 → 5 → 9 → 15**. That is: the sentence, the 3 AM problem, the three controls, what we built, and the specific asks.