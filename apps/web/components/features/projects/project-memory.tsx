"use client";

import { useCallback, useEffect, useState } from "react";
import type { Memory } from "@layerflow/contracts";
import { Brain, Pencil, Plus, Trash2 } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { timeAgo } from "@/lib/data/providers";
import { memoryService } from "@/lib/services/memory";

const TITLE_MAX = 200;
const BODY_MAX = 20_000;

type Draft = { id: string | null; title: string; body: string };

/**
 * The project's own memories (GET /api/memory?projectId=). Only chats in this
 * project retrieve them; workspace-level memories stay on the Memory page.
 */
export function ProjectMemoryPanel({ projectId, onChanged }: { projectId: string; onChanged?: () => void }) {
  const [items, setItems] = useState<Memory[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await memoryService.list({ projectId, limit: 50 });
      setItems(res.memories);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load memories.");
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!draft || busy) return;
    const title = draft.title.trim();
    const body = draft.body.trim();
    if (!title || !body) {
      setError("A memory needs a title and a body.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (draft.id) await memoryService.update(draft.id, { title, body });
      else await memoryService.create({ title, body, projectId, sourceType: "manual" });
      setDraft(null);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the memory.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(memory: Memory) {
    if (deleting) return;
    if (!window.confirm(`Delete the memory "${memory.title}"?`)) return;
    setDeleting(memory.id);
    setError(null);
    try {
      await memoryService.remove(memory.id);
      setItems((prev) => prev?.filter((m) => m.id !== memory.id) ?? prev);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete the memory.");
    } finally {
      setDeleting(null);
    }
  }

  return (
    <Panel>
      <PanelHeader
        title={
          <span className="inline-flex items-center gap-2">
            <Brain className="h-4 w-4 text-muted" /> Memory
          </span>
        }
        description="Facts only this project's chats retrieve."
        action={
          draft ? null : (
            <button
              type="button"
              onClick={() => {
                setDraft({ id: null, title: "", body: "" });
                setError(null);
              }}
              className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline"
            >
              <Plus className="h-3 w-3" /> Add
            </button>
          )
        }
      />
      <PanelBody className="space-y-2">
        {draft ? (
          <form
            className="space-y-2 rounded-xl border border-border p-3"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label htmlFor="project-memory-title" className="sr-only">
              Memory title
            </label>
            <Input
              id="project-memory-title"
              value={draft.title}
              maxLength={TITLE_MAX}
              placeholder="Title, e.g. Test command"
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            />
            <label htmlFor="project-memory-body" className="sr-only">
              Memory body
            </label>
            <Textarea
              id="project-memory-body"
              value={draft.body}
              maxLength={BODY_MAX}
              rows={4}
              placeholder="What should chats in this project remember?"
              onChange={(e) => setDraft({ ...draft, body: e.target.value })}
            />
            <div className="flex items-center gap-2">
              <Button size="sm" type="submit" loading={busy}>
                {draft.id ? "Save" : "Add memory"}
              </Button>
              <Button size="sm" variant="ghost" type="button" onClick={() => setDraft(null)} disabled={busy}>
                Cancel
              </Button>
            </div>
          </form>
        ) : null}

        {error ? (
          <p role="alert" className="text-xs text-rose-500">
            {error}
          </p>
        ) : null}

        {loadError ? (
          <p role="alert" className="py-3 text-center text-sm text-muted">
            {loadError}{" "}
            <button type="button" onClick={() => void load()} className="font-medium text-brand hover:underline">
              Retry
            </button>
          </p>
        ) : items === null ? (
          <div aria-busy="true" className="space-y-2">
            <div className="h-10 animate-pulse rounded-lg bg-surface-2/60" />
            <div className="h-10 animate-pulse rounded-lg bg-surface-2/60" />
          </div>
        ) : items.length === 0 && !draft ? (
          <p className="py-3 text-center text-sm text-muted">No project memories yet.</p>
        ) : (
          <ul className="space-y-2">
            {items.map((m) => (
              <li key={m.id} className="group rounded-lg bg-surface-2/50 px-3 py-2">
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 text-xs font-medium text-ink">{m.title}</p>
                  <span className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      aria-label={`Edit memory ${m.title}`}
                      onClick={() => {
                        setDraft({ id: m.id, title: m.title, body: m.body });
                        setError(null);
                      }}
                      className="rounded p-1 text-faint hover:bg-surface-2 hover:text-ink"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete memory ${m.title}`}
                      onClick={() => void remove(m)}
                      disabled={deleting === m.id}
                      className="rounded p-1 text-faint hover:bg-surface-2 hover:text-rose-500 disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-3 text-xs leading-relaxed text-ink/80">{m.body}</p>
                <p className="mt-1 text-[10.5px] text-faint">
                  {m.sourceType === "cli" ? "from lf · " : ""}
                  {timeAgo(m.updatedAt)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </PanelBody>
    </Panel>
  );
}
