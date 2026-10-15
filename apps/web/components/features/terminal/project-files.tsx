"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  FileDown,
  Folder,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { terminalService } from "@/lib/services/terminal";
import { cn } from "@/lib/utils";

export interface AttachedFile {
  path: string;
  /**
   * The file's text, kept here rather than re-read at generate time.
   *
   * Re-reading would mean a second round trip to a phone's device daemon
   * between picking the files and pressing Generate — and the content has
   * already crossed the wire once. Holding it is cheaper and means the context
   * that was previewed is exactly the context that gets sent.
   */
  content: string;
  truncated: boolean;
}

/** Keeps the URL short; a phone request through a proxy is not infinite. */
const MAX_ATTACH = 12;

type Props = {
  deviceId?: string;
  cwd?: string;
  files: AttachedFile[];
  onChange: (files: AttachedFile[]) => void;
};

/**
 * Pick real files off your own machine and feed them to Generate.
 *
 * This is the component that decides whether the terminal knows your project
 * or is guessing. Without it, "generate a patch" means copying files into a
 * textarea by hand — which is exactly the step that makes the whole feature
 * unusable away from a desk, and the step people give up at.
 *
 * Deliberately a file *list*, not a tree. A phone screen fits twenty rows; a
 * recursive tree widget would fit four and need horizontal scrolling. Search
 * plus a flat list is the right shape for the device this runs on.
 */
export function ProjectFiles({ deviceId, cwd, files, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [available, setAvailable] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [reading, setReading] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const chosen = useMemo(() => new Set(files.map((f) => f.path)), [files]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await terminalService.listFiles({ deviceId, cwd });
      if (res.deviceError) {
        setAvailable([]);
        setError(res.deviceError);
      } else {
        setAvailable(res.files);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not list files.");
    } finally {
      setLoading(false);
    }
  }, [cwd, deviceId]);

  useEffect(() => {
    if (!open || available.length > 0) return;
    void load();
  }, [open, available.length, load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return available.slice(0, 200);
    return available
      .filter((path) => path.toLowerCase().includes(q))
      .slice(0, 200);
  }, [available, query]);

  const toggle = useCallback(
    async (path: string) => {
      if (chosen.has(path)) {
        onChange(files.filter((f) => f.path !== path));
        return;
      }
      if (files.length >= MAX_ATTACH) {
        setError(`Up to ${MAX_ATTACH} files at a time — remove one first.`);
        return;
      }

      setError(null);
      setReading((prev) => [...prev, path]);
      try {
        const res = await terminalService.readFiles({ paths: [path], deviceId, cwd });
        const read = res.files[0];
        if (res.deviceError) {
          setError(res.deviceError);
          return;
        }
        if (read?.error) {
          // Say which file failed. "Something went wrong" is useless when the
          // real answer is that this one path does not exist.
          setError(`${path}: ${read.error}`);
          return;
        }
        onChange([
          ...files,
          { path, content: read?.content ?? "", truncated: !!read?.truncated },
        ]);
      } catch (err) {
        setError(err instanceof Error ? err.message : `Could not read ${path}.`);
      } finally {
        setReading((prev) => prev.filter((p) => p !== path));
      }
    },
    [chosen, cwd, deviceId, files, onChange],
  );

  const totalChars = files.reduce((sum, f) => sum + f.content.length, 0);

  if (!open) {
    return (
      <div>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs font-medium text-ink transition hover:border-brand/50 hover:bg-brand/5"
        >
          <Folder className="h-3.5 w-3.5 text-brand" />
          Attach files from your project
          {files.length > 0 ? (
            <span className="rounded-full bg-brand/15 px-1.5 py-0.5 text-[10px] font-semibold text-brand">
              {files.length}
            </span>
          ) : null}
        </button>

        {files.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {files.map((f) => (
              <span
                key={f.path}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2.5 py-1 text-[11px] text-ink"
              >
                <span className="max-w-40 truncate font-mono">{f.path}</span>
                {f.truncated ? (
                  <span className="text-[10px] text-amber-500">truncated</span>
                ) : null}
                <button
                  type="button"
                  onClick={() => onChange(files.filter((x) => x.path !== f.path))}
                  aria-label={`Remove ${f.path}`}
                  className="text-muted transition hover:text-ink"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-border bg-surface-2/40">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-ink">
          <Folder className="h-3.5 w-3.5 text-brand" />
          Project files
          <span className="text-[10px] font-normal text-faint">
            read from your machine
          </span>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            aria-label="Reload file list"
            icon={<RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />}
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setOpen(false)}
            aria-label="Close file picker"
            icon={<X className="h-3.5 w-3.5" />}
          />
        </div>
      </div>

      <div className="border-b border-border p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
          <Input
            aria-label="Filter files"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter files…"
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>

      <div className="max-h-64 overflow-y-auto">
        {loading && available.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Listing files on your device…
          </div>
        ) : error && available.length === 0 ? (
          <div className="px-3 py-6 text-center">
            <AlertTriangle className="mx-auto h-5 w-5 text-amber-500" />
            <p className="mt-2 text-[11.5px] leading-5 text-muted">{error}</p>
            <p className="mt-1 text-[11px] leading-5 text-faint">
              Run{" "}
              <code className="font-mono text-brand">lf terminal:agent</code> on that
              machine with{" "}
              <code className="font-mono text-brand">LF_CWD</code> pointing at your
              project.
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-muted">
            {query ? `Nothing matches "${query}".` : "No files found."}
          </p>
        ) : (
          <ul className="divide-y divide-border/60">
            {filtered.map((path) => {
              const on = chosen.has(path);
              const isReading = reading.includes(path);
              return (
                <li key={path}>
                  <button
                    type="button"
                    onClick={() => void toggle(path)}
                    disabled={isReading}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-2 text-left transition hover:bg-bg-soft",
                      on && "bg-brand/5",
                    )}
                  >
                    <span
                      className={cn(
                        "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                        on ? "border-brand bg-brand text-white" : "border-border",
                      )}
                    >
                      {isReading ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin text-white" />
                      ) : on ? (
                        <Check className="h-2.5 w-2.5" />
                      ) : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">
                      {path}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2">
        <span className="text-[10.5px] text-faint">
          {files.length}/{MAX_ATTACH} attached
          {totalChars > 0 ? ` · ${(totalChars / 1000).toFixed(1)}k chars` : ""}
        </span>
        {files.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange([])}
            icon={<FileDown className="h-3.5 w-3.5" />}
          >
            Clear
          </Button>
        ) : null}
      </div>

      {error && available.length > 0 ? (
        <p className="border-t border-border px-3 py-2 text-[11px] text-amber-600 dark:text-amber-400">
          {error}
        </p>
      ) : null}
    </div>
  );
}
