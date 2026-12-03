import Link from "next/link";

const TOPICS = [
  { label: "Cost control", href: "/blog/category/cost-control" },
  { label: "AI gateway", href: "/blog/category/ai-gateway" },
  { label: "Model comparison", href: "/blog/category/model-comparison" },
  { label: "Getting started", href: "/blog/category/getting-started" },
  { label: "Productivity", href: "/blog/category/productivity" },
  { label: "Prompt engineering", href: "/blog/category/prompt-engineering" },
];

/**
 * Matches the hero pattern used by /docs, /about and /pricing: centred kicker,
 * display headline with a single orange accent, lede, then the actions. The old
 * version was a wide left-aligned block with a doodle and dark-mode buttons, so
 * it read as a different site entirely.
 */
export default function BlogHero() {
  return (
    <section className="border-b border-border">
      <div className="mx-auto max-w-5xl px-5 pb-14 pt-28 sm:px-8 sm:pb-16 sm:pt-32">
        <div className="mx-auto max-w-2xl text-center">
          <span className="glass-pill inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-semibold uppercase tracking-wide text-brand">
            LayerFlow Blog
          </span>
          <h1 className="mt-6 text-4xl font-semibold tracking-tight text-ink sm:text-5xl">
            Budget caps, model routing, and{" "}
            <span className="text-brand">cost control.</span>
          </h1>
          <p className="mt-4 text-lg leading-relaxed text-muted">
            Practical guides on hard budget caps, per-project attribution, BYOK
            gateways, and routing models on price instead of guesswork.
          </p>

          <nav
            aria-label="Blog topics"
            className="mt-7 flex flex-wrap justify-center gap-2"
          >
            {TOPICS.map((topic) => (
              <Link
                key={topic.href}
                href={topic.href}
                className="rounded-full border border-border-strong bg-surface px-3.5 py-1.5 text-sm font-medium text-muted transition-colors hover:border-brand/60 hover:text-ink"
              >
                {topic.label}
              </Link>
            ))}
          </nav>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link href="/sign-up" className="cta-pill">
              Start Free <span className="arrow">→</span>
            </Link>
            <Link
              href="/docs"
              className="inline-flex items-center rounded-[var(--radius-pill)] border border-hairline bg-white px-5 py-3 text-sm font-medium text-ink transition-colors hover:border-orange-500/40"
            >
              Read the docs
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}