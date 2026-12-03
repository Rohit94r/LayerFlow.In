"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Project } from "@layerflow/contracts";
import { FolderKanban } from "@/components/ui/icons";
import { projectsService } from "@/lib/services/projects";
import { cn } from "@/lib/utils";

const STORAGE_KEY = "layerflow.chat.projectId";

function readStored(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * The project new chats are created in, remembered per browser. Only an id
 * that is still one of the user's active projects is honoured, so an archived
 * or foreign project never gets attached silently.
 */
export function useChatProject() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectIdState] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    projectsService
      .list()
      .then((list) => {
        if (cancelled) return;
        setProjects(list);
        const stored = readStored();
        if (stored && list.some((p) => p.id === stored)) setProjectIdState(stored);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const setProjectId = useCallback((id: string | null) => {
    setProjectIdState(id);
    try {
      if (id) window.localStorage.setItem(STORAGE_KEY, id);
      else window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* storage blocked — the choice lasts for this page only */
    }
  }, []);

  return { projects, projectId, setProjectId };
}

/** "New chats go in: [project]" — hidden until the user has a project. */
export function ChatProjectSelect({
  id,
  projects,
  value,
  onChange,
  className,
}: {
  id: string;
  projects: Project[];
  value: string | null;
  onChange: (id: string | null) => void;
  className?: string;
}) {
  if (projects.length === 0) return null;
  return (
    <div className={cn("flex items-center gap-2", className)}>
      <label htmlFor={id} className="flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-muted">
        <FolderKanban className="h-3.5 w-3.5 text-faint" aria-hidden />
        New chats in
      </label>
      <select
        id={id}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
        className="h-7 min-w-0 flex-1 truncate rounded-lg border border-border bg-surface px-2 text-[12px] text-ink focus-visible:outline-2 focus-visible:outline-brand"
      >
        <option value="">No project</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Header chip for a chat that belongs to a project; links to its context. */
export function ChatProjectChip({ projectId, projects }: { projectId: string; projects: Project[] }) {
  const name = projects.find((p) => p.id === projectId)?.name ?? "Project";
  return (
    <Link
      href={`/workspace/${projectId}`}
      title="Open the project: brief, chats, agents"
      className="inline-flex max-w-[12rem] shrink-0 items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[10.5px] font-semibold text-muted transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
    >
      <FolderKanban className="h-3 w-3 shrink-0" aria-hidden />
      <span className="truncate">{name}</span>
    </Link>
  );
}
