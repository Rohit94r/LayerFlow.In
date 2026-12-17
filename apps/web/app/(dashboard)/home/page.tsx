import Link from "next/link";
import {
  ArrowRight,
  Bot,
  BookUser,
  CheckCircle2,
  DollarSign,
  Clock,
  Sparkles,
  TerminalSquare,
} from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { workspaceService } from "@/lib/services/workspace";
import { agentsService } from "@/lib/services/agents";
import { chatService } from "@/lib/services/chat";
import { projectsService } from "@/lib/services/projects";
import { memoryService } from "@/lib/services/memory";
import { syncService } from "@/lib/services/sync";
import { notificationsService } from "@/lib/services/notifications";
import { jobsService, formatUsd } from "@/lib/services/jobs";
import { apiFetch, getServerCookieHeader } from "@/lib/api/client";
import {
  listRunsResponseSchema,
  type Run,
  type JobDto,
} from "@layerflow/contracts";
import { timeAgo } from "@/lib/data/providers";
import { QuickSearch } from "@/components/features/home/quick-search";
import { TerminalActivity } from "@/components/features/home/terminal-activity";

/**
 * The home page answers one question: what needs me?
 *
 * It used to answer a different one. It fetched ten sources and led with
 * navigation — Continue Chatting, Continue Terminal, a grid of every product
 * surface — while showing neither of the two things a job actually blocks on:
 * a gate waiting for approval, or a job burning budget. It also computed four
 * stat tiles and rendered one of them, and spent a request on rescue reports
 * purely to feed the tile it did not render.
 *
 * Order here is deliberate, and it is the order of "how long has this been
 * hurting me":
 *
 *   1. Needs you   — a human gate is open. Nothing moves until you act.
 *   2. Running     — jobs in flight, with budget. This is the spending.
 *   3. Everything else — conversations, agents, notifications, memory.
 *
 * Sections render only when they have something to say. An empty panel is
 * noise on a dashboard whose job is to be short.
 */

async function listRecentRuns(limit = 5): Promise<Run[] | null> {
  try {
    const headers = await getServerCookieHeader();
    const res = await apiFetch(
      "/api/runs",
      { query: { limit }, ...(headers.Cookie ? { headers } : {}) },
      listRunsResponseSchema,
    );
    return res.runs;
  } catch {
    return null;
  }
}

/** A job is "live" while it can still change state or still spend. */
const LIVE_STATES = new Set(["open", "running", "blocked"]);

// Badges take a `tone`, not a className — see components/ui/badge.tsx.
const STATE_TONE: Record<string, "neutral" | "sky" | "amber" | "green" | "red" | "mint"> = {
  open: "neutral",
  running: "sky",
  blocked: "amber",
  completed: "green",
  failed: "red",
  cancelled: "neutral",
};

type PendingApproval = {
  jobId: string;
  jobTitle: string;
  approvalId: string;
  title: string;
  role: string | null;
};

/**
 * Pending human gates across the workspace.
 *
 * There is no "list every pending approval" endpoint — approvals hang off a
 * job. Rather than add one for a dashboard, this asks only the LIVE jobs
 * (capped), which is both bounded and exactly the set that can be waiting.
 * A terminal job's approvals are history, not work.
 */
async function pendingApprovals(jobs: JobDto[]): Promise<PendingApproval[]> {
  const live = jobs.filter((j) => LIVE_STATES.has(j.state)).slice(0, 5);
  const found: PendingApproval[] = [];

  await Promise.all(
    live.map(async (job) => {
      try {
        const res = await jobsService.listApprovals(job.id);
        if (res.pending) {
          found.push({
            jobId: job.id,
            jobTitle: job.title || "Untitled job",
            approvalId: res.pending.id,
            title: res.pending.title,
            role: null,
          });
        }
      } catch {
        // A job whose approvals cannot be read is simply not shown as waiting.
        // The dashboard must not fail because one job is unreadable.
      }
    }),
  );

  return found;
}

export default async function HomePage() {
  const [costs, agents, sessions, memories, notifications, runs, syncOps, jobList, projects, terminalSessions] =
    await Promise.all([
      workspaceService.getCostAnalytics().catch(() => null),
      agentsService.list().catch(() => null),
      chatService.listServer({ limit: 8 }).catch(() => null),
      memoryService.list({ limit: 3 }).catch(() => null),
      notificationsService.listServer({ limit: 10 }).catch(() => null),
      listRecentRuns(5),
      syncService.operationsServer({ limit: 6 }).catch(() => null),
      jobsService.list({ limit: 20 }).catch(() => null),
      projectsService.list().catch(() => null),
      chatService.listServer({ origin: "cli", limit: 3 }).catch(() => null),
    ]);

  const ops = syncOps?.operations ?? null;
  const jobs = jobList?.jobs ?? [];
  const liveJobs = jobs.filter((j) => LIVE_STATES.has(j.state));
  const waiting = await pendingApprovals(jobs);

  const agentList = agents?.agents ?? [];
  const runningAgents = agentList.filter((a) => a.status === "active");
  const chatSessions = sessions?.sessions ?? [];
  const memoryList = memories?.memories ?? [];
  const unread = (notifications?.notifications ?? []).filter((n) => !n.read);

  const monthSpend = costs?.monthlySpend ?? null;
  const monthSavings = costs?.monthlySavings ?? null;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink">
            {new Date().getHours() < 12
              ? "Good morning"
              : new Date().getHours() < 18
                ? "Good afternoon"
                : "Good evening"}
          </h1>
          <p className="mt-1 text-sm text-muted">
            {waiting.length > 0
              ? `${waiting.length} step${waiting.length === 1 ? "" : "s"} waiting on you.`
              : liveJobs.length > 0
                ? `${liveJobs.length} job${liveJobs.length === 1 ? "" : "s"} running.`
                : "Nothing running right now."}
          </p>
        </div>
        <QuickSearch />
      </header>

      {/* ── 0. First run: no project yet ─────────────────────────────── */}
      {projects !== null && projects.length === 0 ? (
        <Link
          href="/onboarding"
          className="flex items-center justify-between gap-4 rounded-2xl border border-brand/30 bg-brand/[0.06] px-5 py-4 transition hover:border-brand/60 focus-visible:outline-2 focus-visible:outline-brand"
        >
          <div className="min-w-0">
            <p className="text-sm font-semibold text-ink">Finish setting up</p>
            <p className="mt-0.5 text-xs text-muted">
              Create a project, start your first chat in it and connect the lf CLI. About two minutes.
            </p>
          </div>
          <span className="shrink-0 text-xs font-semibold text-brand">Continue setup →</span>
        </Link>
      ) : null}

      {/* ── 1. What needs you ─────────────────────────────────────────── */}
      {waiting.length > 0 ? (
        <Panel>
          <PanelHeader
            title={
              <span className="inline-flex items-center gap-2">
                <DollarSign className="h-4 w-4 text-amber-500" />
                Needs your approval
              </span>
            }
            description="Nothing moves on these until you decide."
          />
          <PanelBody className="space-y-2">
            {waiting.map((w) => (
              <Link
                key={w.approvalId}
                href={`/jobs/${w.jobId}`}
                className="flex items-center justify-between gap-4 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3 transition hover:border-amber-500/60"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink">{w.title}</p>
                  <p className="mt-0.5 truncate text-xs text-muted">{w.jobTitle}</p>
                </div>
                <span className="shrink-0 text-xs font-medium text-brand">
                  Review →
                </span>
              </Link>
            ))}
          </PanelBody>
        </Panel>
      ) : null}

      {/* ── 2. Work in flight, and what it has cost ───────────────────── */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Panel className="lg:col-span-2">
          <PanelHeader
            title={
              <span className="inline-flex items-center gap-2">
                <Clock className="h-4 w-4 text-muted" />
                Jobs
              </span>
            }
            description={
              liveJobs.length > 0
                ? "Open and running work, newest first."
                : "Nothing running. Start one from Chat or the terminal."
            }
          />
          <PanelBody className="space-y-2">
            {jobs.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted">
                No jobs yet. Describe what you want in{" "}
                <Link href="/chat" className="text-brand hover:underline">
                  Chat
                </Link>{" "}
                and it becomes one.
              </p>
            ) : (
              jobs.slice(0, 6).map((job) => {
                const spent = job.spentMicro ?? 0;
                const budget = job.budgetMicro ?? 0;
                const pct = budget > 0 ? Math.min(100, Math.round((spent / budget) * 100)) : null;
                return (
                  <Link
                    key={job.id}
                    href={`/jobs/${job.id}`}
                    className="flex items-center justify-between gap-3 rounded-xl border border-border px-4 py-3 transition hover:border-border-strong"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-ink">
                          {job.title}
                        </span>
                        <Badge tone={STATE_TONE[job.state] ?? "neutral"} className="shrink-0 text-[10px]">
                          {job.state}
                        </Badge>
                        {job.origin === "terminal" ? (
                          <span className="shrink-0 text-[10px] text-faint">terminal</span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-xs text-muted">
                        {spent > 0 || budget > 0
                          ? `${formatUsd(spent)}${budget > 0 ? ` of ${formatUsd(budget)}` : ""}`
                          : "No budget set"}
                        {job.createdAt ? ` · ${timeAgo(job.createdAt)}` : ""}
                      </p>
                    </div>
                    {pct !== null && pct > 0 ? (
                      <div
                        className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-border"
                        role="progressbar"
                        aria-valuenow={pct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className={`h-full rounded-full ${
                            pct >= 90 ? "bg-red-500" : pct >= 70 ? "bg-amber-500" : "bg-brand"
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    ) : null}
                  </Link>
                );
              })
            )}
          </PanelBody>
        </Panel>

        {/* ── 3. The money ─────────────────────────────────────────────── */}
        <div className="space-y-4">
          <Panel>
            <PanelHeader
              title={
                <span className="inline-flex items-center gap-2">
                  <DollarSign className="h-4 w-4 text-muted" />
                  This month
                </span>
              }
            />
            <PanelBody>
              <p className="text-2xl font-semibold tabular-nums text-ink">
                {monthSpend !== null ? formatUsd(Math.round(monthSpend * 1e6)) : "—"}
              </p>
              <p className="mt-1 text-xs text-muted">
                {monthSavings !== null && monthSavings > 0
                  ? `${formatUsd(Math.round(monthSavings * 1e6))} saved by routing`
                  : "No routing savings recorded yet"}
              </p>
            </PanelBody>
          </Panel>

          <TerminalActivity runs={runs ?? null} ops={ops} />

          <Panel>
            <PanelHeader
              title={
                <span className="inline-flex items-center gap-2">
                  <Bot className="h-4 w-4 text-muted" />
                  Agents
                </span>
              }
              action={
                <Link href="/agents" className="text-xs font-medium text-brand hover:underline">
                  Manage
                </Link>
              }
            />
            <PanelBody className="space-y-1">
              {agentList.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted">
                  No agents yet.{" "}
                  <Link href="/agents/new" className="text-brand hover:underline">
                    Hire one
                  </Link>
                  .
                </p>
              ) : (
                agentList.slice(0, 4).map((a) => (
                  <Link
                    key={a.id}
                    href={`/agents/${a.id}`}
                    className="flex items-center justify-between gap-2 rounded-lg px-2 py-2 transition hover:bg-bg-soft"
                  >
                    <span className="truncate text-sm text-ink">{a.name}</span>
                    <span
                      className={`shrink-0 text-[10px] ${
                        a.status === "active" ? "text-emerald-600 dark:text-emerald-400" : "text-faint"
                      }`}
                    >
                      {a.status}
                    </span>
                  </Link>
                ))
              )}
            </PanelBody>
          </Panel>
        </div>
      </div>

      {/* ── 4. Everything else ──────────────────────────────────────────── */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Panel>
          <PanelHeader
            title={
              <span className="inline-flex items-center gap-2">
                <BookUser className="h-4 w-4 text-muted" />
                Recent conversations
              </span>
            }
            action={
              <Link href="/chat" className="text-xs font-medium text-brand hover:underline">
                New
              </Link>
            }
          />
          <PanelBody className="space-y-1">
            {chatSessions.length === 0 ? (
              <p className="py-4 text-center text-sm text-muted">Nothing yet.</p>
            ) : (
              chatSessions.slice(0, 5).map((s) => (
                <Link
                  key={s.id}
                  href={`/chat/${s.id}`}
                  className="flex items-center justify-between gap-2 rounded-lg px-2 py-2 transition hover:bg-bg-soft"
                >
                  <span className="truncate text-sm text-ink">{s.title || "Untitled"}</span>
                  {s.updatedAt ? (
                    <span className="shrink-0 text-[10px] text-faint">
                      {timeAgo(s.updatedAt)}
                    </span>
                  ) : null}
                </Link>
              ))
            )}
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title={
              <span className="inline-flex items-center gap-2">
                <TerminalSquare className="h-4 w-4 text-muted" />
                Terminal
              </span>
            }
            action={
              <Link href="/terminal" className="text-xs font-medium text-brand hover:underline">
                Open
              </Link>
            }
          />
          <PanelBody className="space-y-2">
            {terminalSessions && terminalSessions.sessions.length > 0 ? (
              terminalSessions.sessions.map((s) => (
                <Link
                  key={s.id}
                  href={`/chat/${s.id}`}
                  className="flex items-start justify-between gap-2 rounded-md hover:bg-surface-2"
                >
                  <span className="min-w-0 truncate text-xs text-ink">{s.title || "Terminal session"}</span>
                  <span className="shrink-0 text-[10px] text-faint">{s.updatedAt ? timeAgo(s.updatedAt) : ""}</span>
                </Link>
              ))
            ) : runs && runs.length > 0 ? (
              runs.slice(0, 3).map((r) => (
                <div key={r.id} className="flex items-start justify-between gap-2">
                  <span className="min-w-0 truncate text-xs text-ink">
                    {r.provider} · {r.model}
                  </span>
                  <span className="shrink-0 text-[10px] text-faint">
                    {r.createdAt ? timeAgo(r.createdAt) : ""}
                  </span>
                </div>
              ))
            ) : (
              <p className="py-2 text-xs text-muted">
                No terminal sessions yet. Install{" "}
                <code className="font-mono text-[11px]">lf</code>, connect it with{" "}
                <code className="font-mono text-[11px]">/connect</code> → LayerFlow, and every session lands here.
              </p>
            )}
            {ops && ops.length > 0 ? (
              <p className="text-[10px] text-faint">
                {ops.length} sync operation{ops.length === 1 ? "" : "s"}
              </p>
            ) : null}
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title={
              <span className="inline-flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-muted" />
                Notifications
                {unread.length > 0 ? (
                  <span className="text-[10px] font-medium text-brand">
                    {unread.length} new
                  </span>
                ) : null}
              </span>
            }
          />
          <PanelBody className="space-y-1">
            {(notifications?.notifications ?? []).length === 0 ? (
              <p className="py-4 text-center text-sm text-muted">All clear.</p>
            ) : (
              (notifications?.notifications ?? []).slice(0, 5).map((n) => (
                <div key={n.id} className="flex items-start gap-2 rounded-lg px-2 py-1.5">
                  <CheckCircle2
                    className={`mt-0.5 h-3 w-3 shrink-0 ${
                      n.read ? "text-faint" : "text-brand"
                    }`}
                  />
                  <div className="min-w-0">
                    <p className="truncate text-xs text-ink">{n.title}</p>
                    {n.body ? (
                      <p className="line-clamp-2 text-[10px] text-muted">{n.body}</p>
                    ) : null}
                  </div>
                </div>
              ))
            )}
          </PanelBody>
        </Panel>
      </div>

      {/* ── 5. Long-tail value, only when there is some ─────────────────── */}
      {memoryList.length > 0 ? (
        <Panel>
          <PanelHeader
            title="Memory"
            description="What your agents have kept from previous work."
            action={
              <Link href="/memory" className="text-xs font-medium text-brand hover:underline">
                All
                <ArrowRight className="ml-0.5 inline h-3 w-3" />
              </Link>
            }
          />
          <PanelBody className="grid gap-2 sm:grid-cols-3">
            {memoryList.slice(0, 3).map((m) => (
              <Link
                key={m.id}
                href="/memory"
                className="rounded-xl border border-border px-3 py-2.5 transition hover:border-border-strong"
              >
                <p className="line-clamp-2 text-xs text-ink">{m.title || m.body}</p>
              </Link>
            ))}
          </PanelBody>
        </Panel>
      ) : null}

      {runningAgents.length === 0 && agentList.length === 0 ? (
        <Panel>
          <PanelBody className="flex flex-wrap items-center justify-between gap-4 py-8">
            <div>
              <p className="text-sm font-medium text-ink">You do not have an agent yet</p>
              <p className="mt-1 max-w-md text-sm text-muted">
                An agent is a worker you hire once: it keeps its own permissions, its
                own budget, and asks before it does anything you would not.
              </p>
            </div>
            <Link
              href="/agents/new"
              className="inline-flex items-center gap-1.5 rounded-xl bg-brand px-4 py-2.5 text-sm font-medium text-white transition hover:opacity-90"
            >
              Hire your first agent
              <ArrowRight className="h-4 w-4" />
            </Link>
          </PanelBody>
        </Panel>
      ) : null}
    </div>
  );
}
