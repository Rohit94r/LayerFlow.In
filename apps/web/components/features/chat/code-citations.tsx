"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IndexFileResponse } from "@layerflow/contracts";
import { FileCode2, Loader2 } from "@/components/ui/icons";
import { Modal } from "@/components/ui/modal";
import { repoIndexService } from "@/lib/services/repo-index";
import { cn } from "@/lib/utils";
import { citationLabel, mergeChunkLines, type Citation } from "./citations";

const OpenCitation = createContext<((c: Citation) => void) | null>(null);

/**
 * Makes `path:start-end` citations in a project chat clickable: they open a
 * read-only viewer of the file's stored chunks. Outside a project chat there
 * is no provider and citations stay plain text.
 */
export function CodeCitationProvider({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  const [open, setOpen] = useState<Citation | null>(null);
  if (!projectId) return <>{children}</>;
  return (
    <OpenCitation.Provider value={setOpen}>
      {children}
      <CodeFileViewer projectId={projectId} citation={open} onClose={() => setOpen(null)} />
    </OpenCitation.Provider>
  );
}

/** A cited path as a chip. Plain text when no viewer is available. */
export function CitationChip({ citation, fallback }: { citation: Citation; fallback: ReactNode }) {
  const open = useContext(OpenCitation);
  if (!open) return <>{fallback}</>;
  return (
    <button
      type="button"
      onClick={() => open(citation)}
      title="Open the cited lines"
      className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-brand/25 bg-brand/10 px-1.5 py-0.5 align-baseline font-mono text-[0.85em] text-brand transition hover:bg-brand/20"
    >
      <FileCode2 className="h-3 w-3" aria-hidden />
      {citationLabel(citation)}
    </button>
  );
}

function CodeFileViewer({
  projectId,
  citation,
  onClose,
}: {
  projectId: string;
  citation: Citation | null;
  onClose: () => void;
}) {
  const [file, setFile] = useState<IndexFileResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const firstHit = useRef<HTMLDivElement | null>(null);
  const path = citation?.path ?? null;

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    setFile(null);
    setError(null);
    setLoading(true);
    repoIndexService
      .file(projectId, path)
      .then((f) => {
        if (!cancelled) setFile(f);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load the file.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, path]);

  const lines = useMemo(() => (file ? mergeChunkLines(file.chunks) : []), [file]);
  useEffect(() => {
    firstHit.current?.scrollIntoView?.({ block: "center" });
  }, [lines]);

  return (
    <Modal
      open={citation !== null}
      onClose={onClose}
      title={citation ? citationLabel(citation) : "File"}
      description={
        file
          ? `Read-only copy as indexed (${file.source === "github" ? "GitHub" : "local"}${file.revision ? `, ${file.revision.slice(0, 8)}` : ""}). It may differ from your working tree.`
          : undefined
      }
      className="max-w-3xl"
    >
      {loading ? (
        <p className="flex items-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </p>
      ) : error ? (
        <p className="text-sm text-rose-500">
          {error.toLowerCase().includes("not indexed") ? "This file is not in the project's code index." : error}
        </p>
      ) : citation && file ? (
        <div className="max-h-[60vh] overflow-auto rounded-lg border border-border bg-[#0d1117] py-2 font-mono text-[12.5px] leading-relaxed">
          {lines.map((l) => {
            const hit = l.n >= citation.startLine && l.n <= citation.endLine;
            return (
              <div
                key={l.n}
                ref={hit && l.n === citation.startLine ? firstHit : undefined}
                className={cn("flex gap-3 px-3", hit ? "bg-brand/15 text-emerald-100" : "text-emerald-100/70")}
              >
                <span className="w-10 shrink-0 select-none text-right text-faint">{l.n}</span>
                <span className="whitespace-pre">{l.text}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </Modal>
  );
}
