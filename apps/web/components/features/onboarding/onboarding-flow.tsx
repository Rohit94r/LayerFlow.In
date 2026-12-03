"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import type { Project } from "@layerflow/contracts";
import { AiChat, ArrowRight, Check, FolderKanban, Plus, TerminalSquare } from "@/components/ui/icons";
import { Button, buttonClassName } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { CliConnect } from "@/components/features/projects/cli-connect";
import { ApiClientError } from "@/lib/api/client";
import { chatService } from "@/lib/services/chat";
import { projectsService } from "@/lib/services/projects";
import { cn } from "@/lib/utils";

export type OnboardingStep = "project" | "chat" | "cli";

const STEPS: Array<{ key: OnboardingStep; label: string; icon: typeof FolderKanban }> = [
  { key: "project", label: "Project", icon: FolderKanban },
  { key: "chat", label: "First chat", icon: AiChat },
  { key: "cli", label: "Connect the CLI", icon: TerminalSquare },
];

function stepHref(step: OnboardingStep, projectId?: string | null) {
  const q = new URLSearchParams({ step });
  if (projectId) q.set("project", projectId);
  return `/onboarding?${q.toString()}`;
}

function errorText(err: unknown, fallback: string) {
  return err instanceof ApiClientError ? err.message : fallback;
}

/**
 * First-run setup: pick or create a project, open the first chat in it, then
 * connect the `lf` CLI to the same project. The step lives in the URL so the
 * chat can send the user back to step 3 (`?step=cli&project=…`).
 */
export function OnboardingFlow({ step, projectId }: { step: OnboardingStep; projectId: string | null }) {
  const current = STEPS.findIndex((s) => s.key === step);

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight text-ink">Set up LayerFlow</h1>
        <p className="text-sm text-muted">
          A project holds the brief your chats, the lf CLI and agents all share. Three short steps.
        </p>
      </header>

      <ol className="flex flex-wrap items-center gap-2" aria-label="Setup steps">
        {STEPS.map((s, i) => {
          const done = i < current;
          const active = i === current;
          return (
            <li key={s.key} className="flex items-center gap-2" aria-current={active ? "step" : undefined}>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium",
                  active
                    ? "border-brand/40 bg-brand/10 text-ink"
                    : done
                      ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-600 dark:text-emerald-400"
                      : "border-border text-muted",
                )}
              >
                {done ? <Check className="h-3 w-3" aria-hidden /> : <s.icon className="h-3 w-3" aria-hidden />}
                <span>
                  <span className="sr-only">Step {i + 1}: </span>
                  {s.label}
                  {done ? <span className="sr-only"> (done)</span> : null}
                </span>
              </span>
              {i < STEPS.length - 1 ? <span aria-hidden className="h-px w-4 bg-border" /> : null}
            </li>
          );
        })}
      </ol>

      {step === "project" ? <ProjectStep /> : null}
      {step === "chat" ? <ChatStep projectId={projectId} /> : null}
      {step === "cli" ? <CliStep projectId={projectId} /> : null}

      <p className="text-center text-xs text-faint">
        <Link href="/home" className="underline-offset-2 hover:text-ink hover:underline">
          Skip setup for now
        </Link>
      </p>
    </div>
  );
}

function ProjectStep() {
  const router = useRouter();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [choice, setChoice] = useState<string>("new");
  const [name, setName] = useState("");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    projectsService
      .list()
      .then((list) => {
        if (cancelled) return;
        setProjects(list);
        if (list.length > 0) setChoice(list[0].id);
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (choice !== "new") {
      router.push(stepHref("chat", choice));
      return;
    }
    if (!name.trim()) {
      setError("Give the project a name.");
      return;
    }
    setBusy(true);
    try {
      const project = await projectsService.quickCreate({
        name: name.trim(),
        ...(brief.trim() ? { brief: brief.trim() } : {}),
      });
      router.push(stepHref("chat", project.id));
    } catch (err) {
      setError(errorText(err, "Could not create the project. Try again."));
      setBusy(false);
    }
  }

  return (
    <Panel>
      <PanelHeader title="1 · Pick a project" description="What are you working on? You can add more projects later." />
      <PanelBody>
        <form onSubmit={submit} className="space-y-4">
          {projects === null ? (
            <p className="text-sm text-muted" role="status">
              Loading your projects…
            </p>
          ) : projects.length > 0 ? (
            <fieldset className="space-y-2">
              <legend className="mb-1.5 text-xs font-semibold text-ink">Your projects</legend>
              {projects.map((p) => (
                <label
                  key={p.id}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-sm transition-colors focus-within:outline-2 focus-within:outline-brand",
                    choice === p.id ? "border-brand/40 bg-brand/5" : "border-border hover:bg-surface-2",
                  )}
                >
                  <input
                    type="radio"
                    name="project"
                    value={p.id}
                    checked={choice === p.id}
                    onChange={() => setChoice(p.id)}
                    className="accent-[var(--color-brand)]"
                  />
                  <span className="min-w-0 flex-1 truncate font-medium text-ink">{p.name}</span>
                </label>
              ))}
              <label
                className={cn(
                  "flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-sm transition-colors focus-within:outline-2 focus-within:outline-brand",
                  choice === "new" ? "border-brand/40 bg-brand/5" : "border-border hover:bg-surface-2",
                )}
              >
                <input
                  type="radio"
                  name="project"
                  value="new"
                  checked={choice === "new"}
                  onChange={() => setChoice("new")}
                  className="accent-[var(--color-brand)]"
                />
                <Plus className="h-3.5 w-3.5 text-muted" aria-hidden />
                <span className="font-medium text-ink">Create a new project</span>
              </label>
            </fieldset>
          ) : null}

          {projects !== null && choice === "new" ? (
            <div className="space-y-4">
              <Field label="Project name" hint="e.g. Checkout redesign, my-saas-api">
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={120}
                  autoFocus={projects.length === 0}
                  required
                />
              </Field>
              <Field
                label="Brief (optional)"
                hint="What you're building, the stack, constraints. Every chat, CLI session and agent in this project reads it."
              >
                <Textarea value={brief} onChange={(e) => setBrief(e.target.value)} rows={4} maxLength={20_000} />
              </Field>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-xs font-medium text-rose-500">
              {error}
            </p>
          ) : null}

          <div className="flex justify-end">
            <Button type="submit" size="sm" loading={busy} disabled={projects === null} icon={<ArrowRight className="h-3.5 w-3.5" />}>
              Continue
            </Button>
          </div>
        </form>
      </PanelBody>
    </Panel>
  );
}

function MissingProject() {
  return (
    <Panel>
      <PanelBody className="space-y-3">
        <p className="text-sm text-muted">Pick a project first.</p>
        <Link href={stepHref("project")} className={buttonClassName("outline", "sm")}>
          Back to step 1
        </Link>
      </PanelBody>
    </Panel>
  );
}

function ChatStep({ projectId }: { projectId: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!projectId) return <MissingProject />;

  async function start() {
    if (!projectId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await chatService.create({ projectId });
      router.push(`/chat/${created.session.id}?welcome=1`);
    } catch (err) {
      setError(errorText(err, "Could not start the chat. Try again."));
      setBusy(false);
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="2 · Start your first chat"
        description="The chat opens inside your project, so the model already knows the brief."
      />
      <PanelBody className="space-y-4">
        <ul className="space-y-1.5 text-sm text-muted">
          <li>Ask a question about your code, plan a feature, or paste an error.</li>
          <li>Pick any model per message; LayerFlow switches if a key runs out.</li>
        </ul>
        {error ? (
          <p role="alert" className="text-xs font-medium text-rose-500">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link href={stepHref("cli", projectId)} className="text-xs text-muted underline-offset-2 hover:text-ink hover:underline">
            Skip to the CLI
          </Link>
          <Button size="sm" onClick={() => void start()} loading={busy} icon={<AiChat className="h-3.5 w-3.5" />}>
            Start the chat
          </Button>
        </div>
      </PanelBody>
    </Panel>
  );
}

function CliStep({ projectId }: { projectId: string | null }) {
  if (!projectId) return <MissingProject />;
  return (
    <Panel>
      <PanelHeader
        title="3 · Connect the CLI"
        description="Code from your terminal with the same project context. Its sessions show up on the project page."
      />
      <PanelBody className="space-y-5">
        <CliConnect projectId={projectId} />
        <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
          <Link href="/home" className={buttonClassName("ghost", "sm")}>
            I&apos;ll do this later
          </Link>
          <Link href={`/workspace/${projectId}`} className={buttonClassName("primary", "sm")}>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden />
            Go to the project
          </Link>
        </div>
      </PanelBody>
    </Panel>
  );
}
