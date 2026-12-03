"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ProjectContextResponse } from "@layerflow/contracts";
import { AiChat, ArrowLeft, Bot, Brain, Plus, TerminalSquare } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { Textarea } from "@/components/ui/input";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { SkeletonCard } from "@/components/ui/skeleton";
import { ApiClientError } from "@/lib/api/client";
import { formatMicroAsUsd, formatMicroPrecise } from "@/lib/api/money";
import { timeAgo } from "@/lib/data/providers";
import { chatService } from "@/lib/services/chat";
import { projectsService } from "@/lib/services/projects";
import { CliConnect } from "./cli-connect";

const BRIEF_MAX = 20_000;

const RUN_TONE: Record<string, "green" | "red" | "sky" | "amber" | "neutral"> = {
  completed: "green",
  succeeded: "green",
  success: "green",
  failed: "red",
  error: "red",
  running: "sky",
  queued: "neutral",
  pending: "neutral",
  cancelled: "amber",
};

/**
 * The project page: everything chat, the CLI and agents share
 * (GET /api/projects/:id/context), with the brief editable in place.
 */
export function ProjectContextView({ projectId }: { projectId: string }) {
  const [ctx, setCtx] = useState<ProjectContextResponse | null>(null);
  const [error, setError] = useState<{ notFound: boolean; message: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setCtx(await projectsService.context(projectId));
      setError(null);
    } catch (err) {
      const notFound = err instanceof ApiClientError && err.status === 404;
      setError({ notFound, message: err instanceof Error ? err.message : "Could not load the project." });
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
    return error.notFound ? (
      <EmptyState
        title="Project not found"
        description="It may have been archived, or it belongs to another workspace."
        action={
          <Link href="/workspace" className="text-sm font-medium text-brand hover:underline">
            All projects
          </Link>
        }
      />
    ) : (
      <ErrorState title="Could not load this project" description={error.message} onRetry={() => void load()} />
    );
  }

  if (!ctx) {
    return (
      <div className="space-y-4" aria-busy="true">
        <SkeletonCard />
        <div className="grid gap-4 lg:grid-cols-3">
          <SkeletonCard className="lg:col-span-2" />
          <SkeletonCard />
        </div>
      </div>
    );
  }

  return <ProjectContextBody ctx={ctx} onReload={() => void load()} />;
}

function ProjectContextBody({ ctx, onReload }: { ctx: ProjectContextResponse; onReload: () => void }) {
  const router = useRouter();
  const { project } = ctx;
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [showCli, setShowCli] = useState(false);

  async function newChat() {
    if (starting) return;
    setStarting(true);
    setStartError(null);
    try {
      const created = await chatService.create({ projectId: project.id });
      router.push(`/chat/${created.session.id}`);
    } catch (err) {
      setStartError(err instanceof Error ? err.message : "Could not start a chat.");
      setStarting(false);
    }
  }

  return (
    <div className="space-y-6">
      <Link
        href="/workspace"
        className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted transition-colors hover:text-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> Projects
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">{project.name}</h1>
          {project.description ? <p className="mt-1 max-w-2xl text-sm text-muted">{project.description}</p> : null}
          <p className="mt-1 font-mono text-[11px] text-faint">{project.id}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => void newChat()} loading={starting} icon={<Plus className="h-3.5 w-3.5" />}>
            New chat
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setShowCli((v) => !v)}
            aria-expanded={showCli}
            aria-controls="project-cli"
            icon={<TerminalSquare className="h-3.5 w-3.5" />}
          >
            Use from the CLI
          </Button>
        </div>
      </div>
      {startError ? (
        <p role="alert" className="text-sm text-rose-500">
          {startError}
        </p>
      ) : null}

      {showCli ? (
        <section id="project-cli" aria-label="Use this project from the lf CLI">
          <Panel>
            <PanelHeader title="Use this project from the lf CLI" />
            <PanelBody>
              <CliConnect projectId={project.id} />
            </PanelBody>
          </Panel>
        </section>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <BriefEditor projectId={project.id} initial={project.brief ?? ""} onSaved={onReload} />

          <Panel>
            <PanelHeader
              title={
                <span className="inline-flex items-center gap-2">
                  <AiChat className="h-4 w-4 text-muted" /> Chats
                </span>
              }
              description="Web chats and lf CLI sessions in this project."
            />
            <PanelBody className="space-y-1">
              {ctx.chats.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted">
                  No chats yet.{" "}
                  <button type="button" onClick={() => void newChat()} className="font-medium text-brand hover:underline">
                    Start one
                  </button>
                  .
                </p>
              ) : (
                ctx.chats.map((c) => (
                  <Link
                    key={c.id}
                    href={`/chat/${c.id}`}
                    className="flex items-center justify-between gap-3 rounded-lg px-2 py-2 transition hover:bg-surface-2/60 focus-visible:outline-2 focus-visible:outline-brand"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {c.source === "cli" ? <Badge tone="violet">CLI</Badge> : null}
                      <span className="truncate text-sm text-ink">{c.title || "Untitled"}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-faint">
                      {c.messageCount} msg · {timeAgo(c.updatedAt)}
                    </span>
                  </Link>
                ))
              )}
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader
              title={
                <span className="inline-flex items-center gap-2">
                  <Bot className="h-4 w-4 text-muted" /> Recent agent runs
                </span>
              }
            />
            <PanelBody className="space-y-2">
              {ctx.agentRuns.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted">No agent runs in this project yet.</p>
              ) : (
                ctx.agentRuns.map((r) => (
                  <Link
                    key={r.id}
                    href={`/agents/${r.agentId}`}
                    className="block rounded-xl border border-border px-3.5 py-3 transition hover:border-border-strong focus-visible:outline-2 focus-visible:outline-brand"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-medium text-ink">{r.agentName}</span>
                        <Badge tone={RUN_TONE[r.status] ?? "neutral"}>{r.status}</Badge>
                      </span>
                      <span className="text-[11px] tabular-nums text-faint">
                        {formatMicroPrecise(r.costMicro)} · {r.finishedAt ? timeAgo(r.finishedAt) : "in progress"}
                      </span>
                    </div>
                    {r.summary ? <p className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-muted">{r.summary}</p> : null}
                  </Link>
                ))
              )}
            </PanelBody>
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel>
            <PanelHeader title="This month" />
            <PanelBody>
              <p className="text-2xl font-semibold tabular-nums text-ink">{formatMicroAsUsd(ctx.usage.monthSpendMicro)}</p>
              <p className="mt-1 text-xs text-muted">Chat, CLI and agent spend in this project.</p>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader
              title="Agents"
              action={
                <Link
                  href={`/agents/new?projectId=${encodeURIComponent(project.id)}`}
                  className="text-xs font-medium text-brand hover:underline"
                >
                  New agent
                </Link>
              }
            />
            <PanelBody className="space-y-1">
              {ctx.agents.length === 0 ? (
                <p className="py-3 text-center text-sm text-muted">No agents yet.</p>
              ) : (
                ctx.agents.map((a) => (
                  <Link
                    key={a.id}
                    href={`/agents/${a.id}`}
                    className="flex items-center justify-between gap-2 rounded-lg px-2 py-2 transition hover:bg-surface-2/60"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-ink">{a.name}</span>
                      {a.scheduleCron ? (
                        <span className="block font-mono text-[10.5px] text-faint">{a.scheduleCron}</span>
                      ) : null}
                    </span>
                    <span className="shrink-0 text-[11px] text-faint">{a.status}</span>
                  </Link>
                ))
              )}
            </PanelBody>
          </Panel>

          {ctx.memories.length > 0 ? (
            <Panel>
              <PanelHeader
                title={
                  <span className="inline-flex items-center gap-2">
                    <Brain className="h-4 w-4 text-muted" /> Memory
                  </span>
                }
              />
              <PanelBody className="space-y-2">
                {ctx.memories.slice(0, 6).map((m) => (
                  <p key={m.id} className="line-clamp-3 rounded-lg bg-surface-2/50 px-3 py-2 text-xs leading-relaxed text-ink/90">
                    {m.content}
                  </p>
                ))}
              </PanelBody>
            </Panel>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function BriefEditor({ projectId, initial, onSaved }: { projectId: string; initial: string; onSaved: () => void }) {
  const [brief, setBrief] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const dirty = brief !== saved;

  async function save() {
    if (!dirty || busy) return;
    if (brief.length > BRIEF_MAX) {
      setStatus({ tone: "error", text: `The brief is limited to ${BRIEF_MAX.toLocaleString()} characters.` });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      await projectsService.updateBrief(projectId, brief);
      setSaved(brief);
      setStatus({ tone: "success", text: "Brief saved. New chats, CLI sessions and agent runs will use it." });
      onSaved();
    } catch (err) {
      setStatus({ tone: "error", text: err instanceof Error ? err.message : "Could not save the brief." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Brief"
        description="Requirements and notes. Every chat, lf session and agent in this project reads it."
      />
      <PanelBody className="space-y-3">
        <label htmlFor="project-brief" className="sr-only">
          Project brief
        </label>
        <Textarea
          id="project-brief"
          value={brief}
          onChange={(e) => {
            setBrief(e.target.value);
            setStatus(null);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
              e.preventDefault();
              void save();
            }
          }}
          rows={9}
          placeholder="What are we building? Stack, constraints, conventions, links…"
          className="font-mono text-[13px] leading-relaxed"
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" onClick={() => void save()} disabled={!dirty} loading={busy}>
            Save brief
          </Button>
          {dirty && !busy ? (
            <Button size="sm" variant="ghost" onClick={() => setBrief(saved)}>
              Discard
            </Button>
          ) : null}
          <span className={brief.length > BRIEF_MAX ? "text-xs text-rose-500" : "text-xs text-faint"}>
            {brief.length.toLocaleString()} / {BRIEF_MAX.toLocaleString()}
          </span>
          {status ? (
            <span role={status.tone === "error" ? "alert" : "status"} className={status.tone === "error" ? "text-xs text-rose-500" : "text-xs text-emerald-600 dark:text-emerald-400"}>
              {status.text}
            </span>
          ) : null}
        </div>
      </PanelBody>
    </Panel>
  );
}
