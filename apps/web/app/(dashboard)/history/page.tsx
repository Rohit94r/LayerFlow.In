import { PageHeader } from "@/components/shared/page-header";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { EmptyState } from "@/components/ui/empty-state";
import { History, Layers } from "@/components/ui/icons";
import { Timeline } from "@/components/features/history/timeline";
import { UnifiedHistory } from "@/components/features/history/unified-history";
import { historyService } from "@/lib/services/history";
import { SavedPromptsPanel } from "@/components/features/history/saved-prompts";
import { JobsTable } from "@/components/features/jobs/jobs-table";
import { workspaceService } from "@/lib/services/workspace";
import { promptService } from "@/lib/services/prompts";
import { jobsService } from "@/lib/services/jobs";
import { promptLibraryEnabled } from "@/lib/config/server-flags";

export const metadata = { title: "History" };

/**
 * Activity: what happened, in one place. Jobs (every unit of work from chat,
 * terminal or an agent), the session timeline, what LayerFlow learned, and
 * saved prompts. Jobs used to have their own page at /jobs, which now
 * redirects here; a single job still opens at /jobs/[id].
 */
export default async function ActivityPage() {
  // The standalone prompt library is deferred (FEATURE_PROMPT_LIBRARY, off by default).
  const showPrompts = promptLibraryEnabled();
  const [history, jobs, events, learnings, prompts] = await Promise.all([
    historyService.list({ limit: 30 }).catch(() => null),
    jobsService
      .list({ limit: 50 })
      .then((r) => r.jobs)
      .catch(() => null),
    workspaceService.listTimeline(),
    workspaceService.listLearnings(),
    showPrompts ? promptService.listPrompts().catch(() => []) : Promise.resolve([]),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="History"
        description={
          showPrompts
            ? "Every job, session, learning and saved prompt — one time-ordered record of your AI work."
            : "Every job, session and learning — one time-ordered record of your AI work."
        }
      />

      <Panel>
        <PanelHeader
          title="History"
          description="Every chat, terminal session (lf) and agent run, newest first, from one place"
        />
        <PanelBody>
          <UnifiedHistory initial={history} />
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader title="Jobs" description="Each chat, terminal task and agent run, with its budget" />
        {jobs === null ? (
          <PanelBody>
            <p className="text-sm text-muted">Jobs could not be loaded right now. Reload the page to try again.</p>
          </PanelBody>
        ) : jobs.length === 0 ? (
          <PanelBody>
            <EmptyState
              icon={<Layers className="h-5 w-5" />}
              title="No jobs yet"
              description="A job is created when you chat, run a task from the CLI, or an agent runs."
            />
          </PanelBody>
        ) : (
          <JobsTable jobs={jobs} />
        )}
      </Panel>

      <div className="grid gap-5 lg:grid-cols-3">
        <Panel className="lg:col-span-2">
          <PanelHeader title="Recent activity" description="Most recent first" />
          <PanelBody>
            {events.length ? (
              <Timeline events={events} />
            ) : (
              <EmptyState
                icon={<History className="h-5 w-5" />}
                title="No activity yet"
                description="Start a chat or run a prompt and it will show up here."
              />
            )}
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader title="Learnings" description="What LayerFlow remembered" />
          <PanelBody className="space-y-3">
            {learnings.length ? (
              learnings.map((l) => (
                <div key={l.id} className="rounded-xl border border-border bg-surface-2/40 p-3.5">
                  <p className="text-xs leading-relaxed text-ink/90">{l.content}</p>
                  <p className="mt-2 text-[10px] text-faint">{l.source}</p>
                </div>
              ))
            ) : (
              <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-faint">
                Nothing learned yet.
              </p>
            )}
          </PanelBody>
        </Panel>
      </div>

      {showPrompts ? (
        <Panel>
          <PanelHeader title="Saved prompts" description="Prompts you kept for reuse" />
          <PanelBody>
            <SavedPromptsPanel initial={prompts} />
          </PanelBody>
        </Panel>
      ) : null}
    </div>
  );
}
