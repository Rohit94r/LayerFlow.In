"use client";

import { useCallback, useEffect, useState } from "react";
import type { IndexSource, IndexSourceStatus, IndexStatusResponse } from "@layerflow/contracts";
import { Github, Loader2, TerminalSquare } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { Switch } from "@/components/ui/switch";
import { timeAgo } from "@/lib/data/providers";
import { repoIndexService } from "@/lib/services/repo-index";
import { GithubRepoPicker } from "@/components/features/agents/github-repo-picker";

/** How often status is re-read while GitHub indexing or embedding is in flight. */
const POLL_MS = 3_000;

function SourceRow({
  icon,
  label,
  status,
  extra,
  action,
}: {
  icon: React.ReactNode;
  label: string;
  status: IndexSourceStatus;
  extra?: React.ReactNode;
  action?: React.ReactNode;
}) {
  const empty = status.files === 0;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border px-3 py-2.5">
      <div className="min-w-0">
        <p className="flex items-center gap-2 text-sm font-medium text-ink">
          {icon}
          {label}
          {extra}
        </p>
        <p className="mt-0.5 text-xs text-muted">
          {empty
            ? "Nothing indexed yet."
            : `${status.files.toLocaleString()} file${status.files === 1 ? "" : "s"} · ${status.chunks.toLocaleString()} chunk${status.chunks === 1 ? "" : "s"}${
                status.lastIndexedAt ? ` · indexed ${timeAgo(status.lastIndexedAt)}` : ""
              }${status.revision ? ` · ${status.revision.slice(0, 8)}` : ""}`}
        </p>
      </div>
      {action}
    </div>
  );
}

/**
 * The project's code index: what chat can search and cite. Local files come
 * from `lf index` (the CLI scans, filters and sends chunks); GitHub is indexed
 * by a worker job from the bound repository. Every number comes from the API.
 */
export function ProjectCodeIndexPanel({ projectId }: { projectId: string }) {
  const [status, setStatus] = useState<IndexStatusResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"toggle" | "github" | "clear" | null>(null);
  const [confirmClear, setConfirmClear] = useState<IndexSource | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await repoIndexService.status(projectId));
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load the code index.");
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const inFlight = status?.github.job.state === "running" || status?.embeddingPending === true;
  useEffect(() => {
    if (!inFlight) return;
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [inFlight, load]);

  async function run(kind: "toggle" | "github" | "clear", fn: () => Promise<unknown>) {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.");
    } finally {
      setBusy(null);
    }
  }

  const githubRunning = status?.github.job.state === "running";

  return (
    <Panel>
      <PanelHeader
        title="Code index"
        description="Files from your repository that this project's chats can search and cite."
      />
      <PanelBody className="space-y-3">
        {loadError ? (
          <p role="alert" className="text-xs text-rose-500">
            {loadError}
          </p>
        ) : !status ? (
          <p className="flex items-center gap-2 text-xs text-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-ink">Use code in chat</p>
                <p className="text-xs text-muted">
                  {status.codeContextEnabled
                    ? "Chat and Plan mode retrieve the most relevant chunks and cite them as path:lines."
                    : "Off: chat never reads the index. Your indexed files stay stored."}
                </p>
              </div>
              <Switch
                checked={status.codeContextEnabled}
                label="Use code in chat"
                disabled={busy !== null}
                onCheckedChange={(next) =>
                  void run("toggle", async () => {
                    await repoIndexService.setCodeContext(projectId, next);
                  })
                }
              />
            </div>

            <SourceRow
              icon={<TerminalSquare className="h-3.5 w-3.5 text-muted" />}
              label="Local files"
              status={status.local}
              action={
                status.local.files > 0 ? (
                  <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirmClear("local")}>
                    Clear
                  </Button>
                ) : null
              }
            />

            <SourceRow
              icon={<Github className="h-3.5 w-3.5 text-muted" />}
              label={status.githubRepo ? `GitHub · ${status.githubRepo}` : "GitHub"}
              status={status.github}
              extra={
                githubRunning ? (
                  <Badge tone="sky">Indexing…</Badge>
                ) : status.github.job.state === "failed" ? (
                  <Badge tone="red">Failed</Badge>
                ) : null
              }
              action={
                <div className="flex items-center gap-1">
                  {status.githubRepo ? (
                    <Button
                      size="sm"
                      variant="outline"
                      loading={busy === "github"}
                      disabled={busy !== null || githubRunning || !status.githubConnected}
                      onClick={() => void run("github", () => repoIndexService.indexGithub(projectId))}
                    >
                      Index GitHub repo
                    </Button>
                  ) : null}
                  {status.github.files > 0 ? (
                    <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirmClear("github")}>
                      Clear
                    </Button>
                  ) : null}
                </div>
              }
            />
            {status.github.job.state === "failed" && status.github.job.error ? (
              <p role="alert" className="text-xs text-rose-500">
                {status.github.job.error}
              </p>
            ) : null}
            {!status.githubRepo ? (
              <GithubRepoPicker projectId={projectId} onBound={() => void load()} />
            ) : !status.githubConnected ? (
              <p className="text-xs text-muted">Connect a GitHub token in Settings → GitHub to index the repository.</p>
            ) : null}

            {status.embeddingPending ? (
              <p className="flex items-center gap-2 text-xs text-muted">
                <Loader2 className="h-3 w-3 animate-spin" /> Embedding chunks for semantic search. Keyword search already works.
              </p>
            ) : null}

            <div className="rounded-lg bg-surface-2/60 px-3 py-2 text-xs text-muted">
              Index your local files from the project directory:{" "}
              <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11.5px] text-ink">lf index</code>. The CLI
              respects your ignore rules and size caps, skips secret files, and sends only the chunks.
            </div>
            {error ? (
              <p role="alert" className="text-xs text-rose-500">
                {error}
              </p>
            ) : null}
          </>
        )}
      </PanelBody>

      <ConfirmDialog
        open={confirmClear !== null}
        title={confirmClear === "github" ? "Clear the GitHub index?" : "Clear the local index?"}
        confirmLabel="Clear"
        destructive
        busy={busy === "clear"}
        onCancel={() => setConfirmClear(null)}
        onConfirm={() => {
          const source = confirmClear;
          if (!source) return;
          void run("clear", () => repoIndexService.clear(projectId, source)).then(() => setConfirmClear(null));
        }}
      >
        Chat stops citing these files until they are indexed again.
      </ConfirmDialog>
    </Panel>
  );
}
