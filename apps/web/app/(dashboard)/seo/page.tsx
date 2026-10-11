import { CompareForm } from "@/components/features/seo/compare-report";

export const metadata = { title: "Competitor audit — LayerFlow" };

/**
 * Competitor audit.
 *
 * A server component on purpose: the page has nothing to fetch on load, and
 * the interesting work happens on submit. Keeping it server-rendered means it
 * paints immediately and the form still works without waiting on a bundle.
 *
 * The framing matters more than the layout. This screen exists to answer one
 * question honestly — "is the analysis real?" — so the copy leads with what
 * was measured and what could not be.
 */
export default function SeoAuditPage() {
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink">Competitor audit</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          Point this at your site and the sites you compete with. It fetches each page, measures
          the same set of on-page signals, and shows you only the differences.
        </p>
        <p className="mt-2 max-w-2xl text-xs text-dim">
          Every number below was read off the live page. Nothing here is estimated, and the
          report says which questions it cannot answer without a data provider.
        </p>
      </header>

      <CompareForm />

      <section className="rounded-xl border border-hairline p-4">
        <h2 className="text-sm font-semibold text-ink">What happens next</h2>
        <ol className="mt-2 space-y-2 text-xs text-muted">
          <li>
            <span className="font-medium text-ink">1. Measure</span> — this page. No model, no
            cost, deterministic.
          </li>
          <li>
            <span className="font-medium text-ink">2. Research</span> — an agent reads the
            competitors&apos; pages and pulls out facts with sources.
          </li>
          <li>
            <span className="font-medium text-ink">3. Draft</span> — an agent writes against the
            top gap. It can read and fetch. It cannot write or publish.
          </li>
          <li>
            <span className="font-medium text-ink">4. A human approves</span> — the publishing
            step holds no permission that could publish, so this is enforced rather than
            requested.
          </li>
        </ol>
      </section>
    </div>
  );
}