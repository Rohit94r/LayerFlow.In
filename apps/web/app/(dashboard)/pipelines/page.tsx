import { businessService } from "@/lib/services/business";
import { PipelineLauncher } from "@/components/features/seo/pipeline-launcher";
import type { Blueprint } from "@layerflow/contracts";

export const metadata = { title: "Pipelines — LayerFlow" };

/**
 * Pipelines.
 *
 * The page where "multi-agent" stops being a diagram. Each card is a pipeline
 * that runs real work, and each one prints its own permission ceiling so the
 * thing being bought is inspectable rather than described.
 *
 * Server-rendered shell: the blueprint list comes from the API, and the
 * interactive part is the launcher itself. Nothing here should need a
 * JavaScript bundle to read.
 */
export default async function PipelinesPage() {
  let blueprints: Blueprint[] = [];
  try {
    blueprints = await businessService.listBlueprints();
  } catch {
    // Signed out, or the API is down. The page still renders with its
    // explanation rather than a stack trace.
  }

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-ink">Pipelines</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          A pipeline is a set of agents with a dependency order, a shared budget, and a
          permission ceiling. One runs it; you watch it on a single timeline.
        </p>
      </header>

      {blueprints.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">
          Sign in to see the available pipelines.
        </div>
      ) : (
        <PipelineLauncher blueprints={blueprints} />
      )}

      <section className="rounded-xl border border-hairline p-4">
        <h2 className="text-sm font-semibold text-ink">What actually happens when one runs</h2>
        <ol className="mt-2 space-y-2 text-xs text-muted">
          <li>
            Each step reads what the ones before it wrote. Nobody re-derives the same context,
            which is most of what makes multi-agent cheaper than one big prompt.
          </li>
          <li>
            Every model call is authorised at the moment of use against that step&apos;s
            permissions — not when they were assigned.
          </li>
          <li>
            All steps share one budget. A step that would exceed it is refused before it runs,
            not after it bills.
          </li>
          <li>
            A step marked &ldquo;needs your approval&rdquo; stops the whole pipeline until you
            answer. The next step does not run in the meantime.
          </li>
        </ol>
      </section>
    </div>
  );
}