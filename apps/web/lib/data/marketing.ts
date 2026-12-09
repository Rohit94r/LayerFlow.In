import type { Plan, PlanId, Testimonial, FaqItem, RoadmapPhase, UseCase } from "@/lib/types";
import {
  PUBLIC_PLAN_IDS,
  PLAN_LABELS,
  PLAN_PRICES,
  PLAN_DESCRIPTIONS,
  PLAN_FEATURES,
  formatPlanPrice,
  type PublicPlanId,
} from "@layerflow/contracts";

export const site = {
  name: "LayerFlow",
  tagline: "The AI Coding Platform",
  url: "https://layerflow.dev",
  workspaceHref: "/home",
  signupHref: "/sign-up",
};

// ── Pricing ──────────────────────────────────────────────────
// Prices, labels and features come from @layerflow/contracts — the same
// module the API enforces plan gates with. Do not hand-write a price here;
// that is how the site and the server ended up quoting different numbers.

const PRICING_META: Record<
  PublicPlanId,
  { cta: string; href: string; highlighted: boolean; badge?: string }
> = {
  free: { cta: "Start free", href: "/sign-up", highlighted: false },
  pro: {
    cta: "Go Pro",
    href: "/sign-up?next=%2Fbilling",
    highlighted: true,
    badge: "Most popular",
  },
  max: { cta: "Go Max", href: "/sign-up?next=%2Fbilling", highlighted: false },
};

/** The plans on sale (legacy Team is never listed), in display order. */
export const PLANS: Plan[] = PUBLIC_PLAN_IDS.map((id) => ({
  id: id as PlanId,
  name: PLAN_LABELS[id],
  price: formatPlanPrice(id),
  period: PLAN_PRICES[id] > 0 ? "/month" : "",
  description: PLAN_DESCRIPTIONS[id],
  features: [...PLAN_FEATURES[id]],
  ...PRICING_META[id],
}));

// ── Testimonials ─────────────────────────────────────────────
// NOTE (2026-10-10): the six entries below were FABRICATED — named people
// with invented quotes. They are deleted, not hidden. Do not re-add them.
// Real testimonials must come from a real user with permission to be named.
//
// export const TESTIMONIALS: Testimonial[] = [];
//
// Original fake entries removed: Alfonso Roa Redondo, Hadil Affes, and 4 others.
//
// ── Customer logos ───────────────────────────────────────────
// NOTE (2026-10-10): 15 real company logos (Framer, Budbee, Voi, Instabox,
// Juni, Alloy, Hairburst, Voyado, Philadelphia, Monta, Veo, Bounce,
// OnceUpon, Goals, Bydbee) sat in public/landing/images/customers/logos/.
// They are real companies but were never customers. Assets removed from
// public/. Do not re-add real brand marks as customer logos.
//
// ── END removed block ────────────────────────────────────────

// All six were fabricated. Deleted rather than commented out, so there is
// zero chance a stray import ships them again. See note above.
export const TESTIMONIALS: Testimonial[] = [];

// ── FAQ ──────────────────────────────────────────────────────

export const FAQS: FaqItem[] = [
  {
    question: "What exactly is an AI conversation summary?",
    answer:
      "It's the extracted memory of one rescued AI task. LayerFlow distills your chat into goal, current state, key decisions, constraints, what worked, what failed, and the next action — so any AI model can continue your work without you re-explaining everything.",
  },
  {
    question: "Do I have to paste my whole chat history?",
    answer:
      "No. Paste whatever you have — even a partial thread. LayerFlow's Smart Compress finds the useful context, shows you what it removed (Context Diff), and only keeps what matters for continuing the work.",
  },
  {
    question: "Which AI tools does LayerFlow work with?",
    answer:
      "Any conversation you can copy-paste: ChatGPT, Claude, Gemini, DeepSeek, Kimi, Groq, OpenRouter, Perplexity — or plain text. Source detection is automatic, and Continue Packs are model-agnostic.",
  },
  {
    question: "Is my conversation stored?",
    answer:
      "Only what you save. Unsaved analysis is discarded when you leave the page. Saved summaries are private to your workspace, and a private/no-storage mode is on the roadmap. Raw chat is never sent to third-party analytics.",
  },
  {
    question: "What does BYOK mean?",
    answer:
      "Bring Your Own Key. Connect your own OpenAI, Anthropic, Google, DeepSeek, Kimi, or Groq API keys and LayerFlow uses them directly — you pay your provider's prices and we never resell tokens. Your keys are encrypted.",
  },
  {
    question: "How does Cost Check work?",
    answer:
      "LayerFlow estimates the tokens in your compressed context, applies real provider price sheets, and shows you the dollar cost per model — plus a recommendation of the cheapest model that's 'good enough' for the task.",
  },
  {
    question: "Can I really continue in another AI after a limit?",
    answer:
      "Yes — that's the whole point. Generate a Continue Pack, copy it, paste it into ChatGPT, Claude, Gemini, DeepSeek, or Kimi. The pack contains everything that model needs to continue exactly where you stopped.",
  },
  {
    question: "Is there a free plan forever?",
    answer:
      "Yes. Free includes 3 Rescue Reports a month with no card. Upgrade when the workflow is saving you real time — the plan is priced on workflow value, never on unlimited AI credits.",
  },
];

// ── Roadmap ──────────────────────────────────────────────────

export const ROADMAP: RoadmapPhase[] = [
  {
    phase: "Phase 1",
    title: "Gateway & Keys",
    description: "One OpenAI-compatible endpoint in front of every major provider, with your own keys and zero markup.",
    status: "live",
    items: ["OpenAI-compatible gateway", "BYOK provider keys", "Platform keys", "Demo mode with daily caps"],
  },
  {
    phase: "Phase 2",
    title: "Spend Control",
    description: "See and control every dollar: budgets, alerts, and per-project attribution.",
    status: "live",
    items: ["Hard budget caps", "Alerts at 50/80/100%", "Per-project spend", "Usage history"],
  },
  {
    phase: "Phase 3",
    title: "CLI & Direct Mode",
    description: "Use lf from any shell — through the gateway for budgets, or direct to your provider.",
    status: "live",
    items: ["lf run direct mode", "/connect any provider", "Custom base URLs", "Provider env keys"],
  },
  {
    phase: "Phase 4",
    title: "Developer layer",
    description: "Repo-scale context and spend controls that work with Cursor, Claude Code, and friends.",
    status: "building",
    items: ["Gateway SDK + docs", "LAYERFLOW.md", "Repo AI Summaries", "Git change story", "Export to any coding agent"],
  },
];

// ── Use cases ────────────────────────────────────────────────

export const USE_CASES: UseCase[] = [
  {
    title: "Code without coding",
    description: "Build features using natural language without losing context.",
    example: "\"build me a landing page\" → improved prompt (92/100) → 3 agents → committed in one session.",
    icon: "code",
  },
  {
    title: "Limit Rescue",
    description: "Continue after ChatGPT or Claude usage limits.",
    example: "Rescued a 6,400-word outreach sequence after the GPT-5 limit at email 3.",
    icon: "lifebuoy",
  },
  {
    title: "Switch tools freely",
    description: "Move between GPT, Claude and Gemini with zero context loss.",
    example: "7 AI summaries for the webhook API; each model picks up the same decisions.",
    icon: "shuffle",
  },
  {
    title: "Reduce AI costs",
    description: "Automatically choose the cheapest model for the same task.",
    example: "$0.08 → $0.007 per webhook design run with DeepSeek.",
    icon: "piggy-bank",
  },
  {
    title: "Keep client work alive",
    description: "Never rewrite project context again.",
    example: "A 9,000-word brand brief fits in one AI summary that any model can continue.",
    icon: "briefcase",
  },
  {
    title: "Study & research",
    description: "Turn conversations into searchable knowledge.",
    example: "Essay rescue after the cap — finished in DeepSeek with all citations intact.",
    icon: "graduation-cap",
  },
  
];

// ── Problem section copy ─────────────────────────────────────

export const PROBLEM_POINTS = [
  {
    title: "You re-explain everything",
    description:
      "Every model switch starts with a blank chat. By the time the new model understands your project, you've burned 20 minutes and a chunk of your limit.",
  },
  {
    title: "Limits kill momentum",
    description:
      "The cap always lands mid-task — on a deadline, at 11pm, right before the good answer. The work sits in a chat you can't even reopen.",
  },
  {
    title: "Decisions get lost",
    description:
      "The 'why' behind choices lives in scrollback. A week later, even you don't know why the idempotency table exists — and the AI definitely doesn't.",
  },
  {
    title: "You pay for repeated context",
    description:
      "Re-pasting the same 8,000-word context into every model isn't just slow — it's dollars. Most users burn 60–90% of their spend on context they've already shown another AI.",
  },
];

// ── Comparison table ─────────────────────────────────────────

export const COMPARISON_ROWS: { label: string; layerflow: boolean; rawChat: boolean; extension: string }[] = [
  { label: "Continue work after a limit", layerflow: true, rawChat: false, extension: "Partial" },
  { label: "Portable memory package", layerflow: true, rawChat: false, extension: "Basic" },
  { label: "Tells you what context it removed", layerflow: true, rawChat: false, extension: "No" },
  { label: "Improves your next prompt", layerflow: true, rawChat: false, extension: "Rarely" },
  { label: "Shows dollar cost per model", layerflow: true, rawChat: false, extension: "No" },
  { label: "Recommends a model + explains why", layerflow: true, rawChat: false, extension: "No" },
  { label: "Searchable project memory", layerflow: true, rawChat: false, extension: "Limited" },
  { label: "Learning memory that compounds", layerflow: true, rawChat: false, extension: "No" },
  { label: "Works with every AI tool", layerflow: true, rawChat: true, extension: "Depends" },
  { label: "No extension install required", layerflow: true, rawChat: true, extension: "No" },
];

// ── Supported AI models (Free / Paid) ─────────────────────────

export const SUPPORTED_MODELS: {
  group: "Free" | "Paid";
  note: string;
  items: { name: string; provider: string }[];
}[] = [
  {
    group: "Free",
    note: "Zero-cost models for everyday runs — chat, summarization, compression, prompts, quick fixes.",
    items: [
      { name: "DeepSeek V3", provider: "DeepSeek" },
      { name: "Gemini Flash", provider: "Google" },
      { name: "GPT-4o mini", provider: "OpenAI" },
      { name: "Claude 3.5 Haiku", provider: "Anthropic" },
      { name: "Kimi K2", provider: "Moonshot" },
      { name: "Llama 3.3 70B", provider: "Groq" },
      { name: "Grok 3 Mini", provider: "xAI" },
    ],
  },
  {
    group: "Paid",
    note: "Frontier models for deep reasoning, writing, review and final output — you pay providers directly with BYOK.",
    items: [
      { name: "Claude Sonnet 4", provider: "Anthropic" },
      { name: "Claude Opus 4", provider: "Anthropic" },
      { name: "GPT-4o", provider: "OpenAI" },
      { name: "GPT-4.1", provider: "OpenAI" },
      { name: "o3-mini", provider: "OpenAI" },
      { name: "Gemini 2.5 Pro", provider: "Google" },
      { name: "DeepSeek R1", provider: "DeepSeek" },
      { name: "Grok 3", provider: "xAI" },
      { name: "Kimi K2 Thinking", provider: "Moonshot" },
    ],
  },
];
