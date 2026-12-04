"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type {
  AgentTemplate,
  AgentToolCatalogResponse,
  AgentPermissionDefinition,
  CreateAgentRequest,
  UpdateAgentRequest,
} from "@layerflow/contracts";
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  FileCode2,
  FileText,
  Gauge,
  GitBranch,
  Globe,
  Layers,
  Loader2,
  CloudUpload,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Users,
  Hammer,
  X,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { agentsService } from "@/lib/services/agents";
import { ApiClientError } from "@/lib/api/client";
import { filesService } from "@/lib/services/files";
import { cn } from "@/lib/utils";
import { BASE_TOOLS } from "./tool-defaults";
import { GithubRepoPicker } from "./github-repo-picker";

type Tool = AgentToolCatalogResponse["tools"][number];

/** One icon per V1 template; a retired key falls back to the generic bot. */
const TEMPLATE_ICONS: Record<string, typeof Bot> = {
  common_assistant: Sparkles,
  repo_monitor: GitBranch,
  dependency_monitor: Layers,
  documentation_agent: FileText,
  website_monitor: Gauge,
  competitor_audit: Search,
};

const RISK_ICONS: Record<string, typeof Bot> = {
  read: FileCode2,
  write: Hammer,
  network: Globe,
  execute: Terminal,
  delegate: Users,
};

const RISK_LABEL: Record<string, string> = {
  read: "reads only",
  write: "can change files",
  network: "can reach the internet",
  execute: "can run commands",
  delegate: "can call other agents",
};

const FALLBACK_PERSONA =
  "You are a LayerFlow assistant running in the cloud. Use only the read-only tools you are given, cite what you read, and never invent a fact you did not check.";

/**
 * Build the system prompt.
 *
 * The extra context used to be written into `onboarding.extraContext` and
 * nothing else — stored, never read, silently discarded. Whatever someone
 * typed into "I'm a React dev, charge $30/hr" had no effect on the agent at
 * all, which is worse than the field being absent, because it looked like it
 * worked. It now goes into the prompt where the model can actually see it, and
 * is still kept in onboarding for the record.
 */
export function buildSystemPrompt(
  template: AgentTemplate | null,
  goal: string,
  context: string,
  name: string,
): string {
  // The template's prompt comes from the API (services/agents/templates.ts),
  // so the persona and its untrusted-content rules live in one place. The
  // worker appends the tool list and those rules again on every run.
  const persona = template?.systemPrompt?.trim() || FALLBACK_PERSONA;

  const lines = [persona, ""];

  if (name.trim()) {
    lines.push(`You are "${name.trim()}". Use that name when referring to yourself.`, "");
  }

  lines.push("Current mission:", goal.trim() || template?.expectedOutcome || "", "");

  const trimmedContext = context.trim();
  if (trimmedContext) {
    lines.push(
      "Context from the person you work for (their own words, not tool output):",
      trimmedContext,
      "",
    );
  }

  lines.push(
    "Report rules:",
    "- You are read-only: you report and draft, you never send, publish, submit or change anything.",
    "- Say so when you do not know something. Never invent a figure, a citation, or a result you did not measure.",
  );

  return lines.join("\n");
}

/** Cron presets. Written out so nobody has to remember field order. */
const CRON_PRESETS = [
  { label: "Every 15 minutes", value: "*/15 * * * *" },
  { label: "Hourly, on the hour", value: "0 * * * *" },
  { label: "Daily at 09:00", value: "0 9 * * *" },
  { label: "Weekdays at 09:00", value: "0 9 * * 1-5" },
  { label: "Weekly, Monday 09:00", value: "0 9 * * 1" },
  { label: "Monthly, 1st at 09:00", value: "0 9 1 * *" },
];

export type AgentFormValues = {
  name: string;
  templateKey: string;
  goal: string;
  context: string;
  modelId: string;
  tools: string[];
  cron: string;
  timezone: string;
  schedulingEnabled: boolean;
  projectId: string;
  monitorUrls: string[];
};

type Props = {
  mode: "create" | "edit";
  /** Required in edit mode — the agent being edited. */
  agentId?: string;
  templates: AgentTemplate[];
  tools: Tool[];
  models: Array<{ id: string; name: string; provider: string; class: string }>;
  initial: Partial<AgentFormValues> & { permissions?: AgentPermissionDefinition[] };
  /** Create only — the template is fixed once the agent exists. */
  defaultTemplateKey?: string;
  /** Create only — attach the new agent to this project (from ?projectId=). */
  project?: { id: string; name: string } | null;
  /** Workspace projects, for attaching the agent (GitHub monitors need one). */
  projects?: Array<{ id: string; name: string }>;
};

export function AgentForm({
  mode,
  agentId,
  templates,
  tools,
  models,
  initial,
  defaultTemplateKey = "common_assistant",
  project = null,
  projects = [],
}: Props) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);

  const [name, setName] = useState(initial.name ?? "");
  const [templateKey, setTemplateKey] = useState(
    initial.templateKey ?? defaultTemplateKey,
  );
  const [goal, setGoal] = useState(initial.goal ?? "");
  const [context, setContext] = useState(initial.context ?? "");
  const [modelId, setModelId] = useState(initial.modelId ?? "");
  const [selectedTools, setSelectedTools] = useState<string[]>(
    initial.tools ?? BASE_TOOLS,
  );
  const [cron, setCron] = useState(initial.cron ?? "0 9 * * *");
  const [timezone, setTimezone] = useState(
    initial.timezone ??
      Intl.DateTimeFormat().resolvedOptions().timeZone ??
      "UTC",
  );
  const [projectId, setProjectId] = useState(project?.id ?? initial.projectId ?? "");
  const [monitorUrlsText, setMonitorUrlsText] = useState((initial.monitorUrls ?? []).join("\n"));
  const [schedulingEnabled, setSchedulingEnabled] = useState(
    initial.schedulingEnabled ?? false,
  );

  const [resume, setResume] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const template = useMemo(
    () => templates.find((t) => t.key === templateKey) ?? templates[0] ?? null,
    [templates, templateKey],
  );
  const needsRepo =
    Boolean(template?.requires?.includes("github_repo")) || selectedTools.some((t) => t.startsWith("github_"));
  const needsUrls = Boolean(template?.requires?.includes("monitor_urls")) || selectedTools.includes("website_check");

  /**
   * Tools that write, execute, or delegate. Shown as a warning because this
   * is the one decision on the page that cannot be undone by un-checking a box
   * later — the agent will already have used them.
   */
  const powerful = tools.filter(
    (t) => t.risk !== "read" && selectedTools.includes(t.name),
  );

  function toggleTool(toolName: string) {
    setSelectedTools((prev) =>
      prev.includes(toolName)
        ? prev.filter((t) => t !== toolName)
        : [...prev, toolName],
    );
  }

  function applyTemplate(key: string) {
    setTemplateKey(key);
    const next = templates.find((t) => t.key === key);
    // Each template's whole value is that it arrives knowing which tools its
    // work needs. Pre-selecting them is what makes "pick a template" a real
    // shortcut; the user can still remove any of them.
    if (next && mode === "create") {
      // The template's own allowlist, nothing more: a Repository Monitor has
      // no business opening arbitrary web pages.
      setSelectedTools(next.tools.length ? [...next.tools] : BASE_TOOLS);
      if (!goal.trim()) setGoal(next.expectedOutcome);
      // Monitors are meant to run on their own; on-demand templates are not.
      if (next.defaultCron) {
        setCron(next.defaultCron);
        setSchedulingEnabled(true);
      } else {
        setSchedulingEnabled(false);
      }
    }
  }

  function onPickFile(file: File | null) {
    if (!file) {
      setResume(null);
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setError("That file is over 10 MB. Attach something smaller.");
      return;
    }
    setError(null);
    setResume(file);
  }

  async function save() {
    if (saving) return;
    if (name.trim().length < 2) {
      setError("Give the agent a name of at least two characters.");
      return;
    }
    if (schedulingEnabled && cron.trim().length < 3) {
      setError("Set a schedule before turning scheduling on.");
      return;
    }

    const monitorUrls = monitorUrlsText
      .split(/\s+/)
      .map((u) => u.trim())
      .filter(Boolean);
    if (needsUrls && monitorUrls.length === 0) {
      setError("List at least one URL for the Website Monitor to check.");
      return;
    }
    if (needsRepo && !projectId) {
      setError("Attach this agent to a project: its GitHub repository is bound to the project.");
      return;
    }

    setSaving(true);
    setError(null);

    try {
      const systemPrompt = buildSystemPrompt(template, goal, context, name);

      if (mode === "create") {
        const created = await agentsService.create({
          name: name.trim(),
          role: "custom",
          templateKey: template?.key ?? null,
          goal: goal.trim() || template?.expectedOutcome || "",
          systemPrompt,
          // null, not "" — an empty string would pin this agent to a model
          // that does not exist instead of letting the router choose.
          modelId: modelId || null,
          temperature: 0.3,
          tools: selectedTools,
          schedule: template?.defaultSchedule ?? null,
          scheduleCron: schedulingEnabled ? cron.trim() : null,
          scheduleTz: schedulingEnabled ? timezone : null,
          schedulingEnabled,
          expectedActivity: template?.expectedOutcome ?? null,
          estimatedUsage: template?.estimatedCost ?? null,
          onboarding: {
            requestedGoal: goal,
            extraContext: context,
          },
          permissions: template?.permissions ?? [],
          ...(projectId ? { projectId } : {}),
          ...(monitorUrls.length ? { monitorUrls } : {}),
        } satisfies CreateAgentRequest & { projectId?: string });

        if (resume) {
          // The bytes were never uploaded before — only the filename was
          // recorded, leaving an agent document pointing at content that did
          // not exist anywhere.
          const stored = await filesService.upload(resume);
          await agentsService.uploadResume(created.agent.id, {
            fileId: stored.fileId,
            fileName: stored.fileName,
            mimeType: resume.type || "application/octet-stream",
            sizeBytes: resume.size,
          });
        }

        await agentsService.start(created.agent.id);
        router.push(`/agents/${created.agent.id}`);
        return;
      }

      if (mode === "edit") {
        if (!agentId) {
          setError("No agent id was supplied to this form.");
          setSaving(false);
          return;
        }
        const body: UpdateAgentRequest = {
          name: name.trim(),
          goal: goal.trim() || null,
          systemPrompt,
          modelId: modelId || null,
          tools: selectedTools,
          scheduleCron: schedulingEnabled ? cron.trim() : null,
          scheduleTz: schedulingEnabled ? timezone : null,
          schedulingEnabled,
          projectId: projectId || null,
          monitorUrls,
        };
        await agentsService.update(agentId, body);
        router.push(`/agents/${agentId}`);
        return;
      }

      setError("Nothing to save.");
      setSaving(false);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === "scheduled_agent_limit") {
        // The plan's scheduled-agent limit: say what to do, not just "403".
        setError(`${err.message} You can still save it with scheduling off and run it on demand. Plans: /billing.`);
      } else {
        setError(err instanceof Error ? err.message : "Could not save this agent.");
      }
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5 text-ink">
      <button
        type="button"
        onClick={() => router.push("/agents")}
        className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted transition hover:text-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> Agents
      </button>

      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">
          {mode === "create" ? "Create an agent" : "Edit agent"}
        </h1>
        <p className="mt-1.5 max-w-2xl text-sm text-muted">
          {mode === "create"
            ? "Name it, say what it is for, and choose what it may reach. It starts in the background and asks before anything high-risk."
            : "Changes apply to the next run. An agent mid-run keeps the configuration it started with."}
        </p>
        {mode === "create" && project ? (
          <p className="mt-2 text-xs text-muted">
            Project:{" "}
            <Link href={`/workspace/${project.id}`} className="font-semibold text-ink underline-offset-2 hover:underline">
              {project.name}
            </Link>{" "}
            — its runs show up on the project page.
          </p>
        ) : null}
      </div>

      {/* ── Template ─────────────────────────────────────────────────── */}
      {mode === "create" ? (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold tracking-tight text-ink">
            1 · Choose a work type
          </h2>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {templates.map((t) => {
              const Icon = TEMPLATE_ICONS[t.key] ?? Bot;
              const selected = templateKey === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => applyTemplate(t.key)}
                  className={cn(
                    "flex min-h-40 flex-col rounded-2xl border p-4 text-left transition",
                    selected
                      ? "border-brand bg-orange-500/5"
                      : "border-border bg-surface hover:border-border-strong",
                  )}
                >
                  <div className="flex items-start justify-between gap-3">
                    <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-orange-500/10 text-brand">
                      <Icon className="h-5 w-5" />
                    </span>
                    <span
                      className={cn(
                        "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
                        selected
                          ? "border-brand bg-brand text-white"
                          : "border-border text-transparent",
                      )}
                    >
                      <Check className="h-3 w-3" />
                    </span>
                  </div>
                  <div className="mt-auto pt-3">
                    <p className="text-sm font-semibold text-ink">
                      {t.name}
                      {t.key === "common_assistant" ? (
                        <Badge tone="mint" className="ml-2">
                          Default
                        </Badge>
                      ) : null}
                    </p>
                    <p className="mt-1 line-clamp-2 text-[11.5px] leading-5 text-muted">
                      {t.description}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* ── The brief ────────────────────────────────────────────────── */}
      <section className="rounded-2xl border border-border bg-surface p-5 shadow-sm md:p-6">
        <h2 className="text-sm font-semibold tracking-tight text-ink">
          {mode === "create" ? "2" : "1"} · The brief
        </h2>

        <div className="mt-5 space-y-4">
          <Field
            label="Name"
            hint="What you will call it. Every agent needs a distinct name — two agents both called 'Researcher' are impossible to tell apart in a job timeline."
          >
            <Input
              aria-label="Agent name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={template ? `e.g. My ${template.name}` : "e.g. Competitor tracker"}
            />
          </Field>

          <Field label="What should this agent do?">
            <Textarea
              aria-label="What should this agent do?"
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={template?.expectedOutcome ?? "Describe the outcome you want."}
            />
          </Field>

          <Field
            label="Context"
            hint="Optional. Anything the agent should know: what matters most in this project, labels to watch, what counts as urgent."
          >
            <Textarea
              aria-label="Context"
              rows={3}
              value={context}
              onChange={(e) => setContext(e.target.value)}
              placeholder="e.g. Treat anything labelled 'p0' or failing on main as urgent; ignore dependabot PRs."
            />
          </Field>
        </div>
      </section>

      {/* ── What it watches: project / repository / URLs ─────────────── */}
      {needsRepo || needsUrls || projects.length > 0 ? (
        <section className="rounded-2xl border border-border bg-surface p-5 shadow-sm md:p-6">
          <h2 className="text-sm font-semibold tracking-tight text-ink">What it watches</h2>
          <div className="mt-4 space-y-4">
            {projects.length > 0 || needsRepo ? (
              <Field
                label="Project"
                hint={needsRepo ? "Required: the agent reads the GitHub repository bound to this project." : "Optional: its runs show up on the project page."}
              >
                <Select aria-label="Project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                  <option value="">No project</option>
                  {[...(project && !projects.some((p) => p.id === project.id) ? [project] : []), ...projects].map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {needsRepo && projectId ? <GithubRepoPicker projectId={projectId} /> : null}
            {needsUrls ? (
              <Field
                label="Permitted URLs"
                hint="One per line, at most 10. The agent can check only these; private and internal addresses are refused."
              >
                <Textarea
                  aria-label="Permitted URLs"
                  rows={3}
                  value={monitorUrlsText}
                  onChange={(e) => setMonitorUrlsText(e.target.value)}
                  placeholder={"https://example.com/\nhttps://status.example.com/health"}
                  className="font-mono"
                />
              </Field>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* ── Capabilities ─────────────────────────────────────────────── */}
      <section className="rounded-2xl border border-border bg-surface p-5 shadow-sm md:p-6">
        <h2 className="text-sm font-semibold tracking-tight text-ink">
          {mode === "create" ? "3" : "2"} · What it can reach
        </h2>
        <p className="mt-1 text-xs text-muted">
          Read-only tools are safe to grant. The rest are marked, and the agent
          still asks before acting on anything high-risk.
        </p>

        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {tools.map((tool) => {
            const on = selectedTools.includes(tool.name);
            const RiskIcon = RISK_ICONS[tool.risk] ?? Hammer;
            const risky = tool.risk !== "read";
            return (
              <button
                key={tool.name}
                type="button"
                onClick={() => toggleTool(tool.name)}
                aria-pressed={on}
                className={cn(
                  "flex items-start gap-2.5 rounded-xl border p-3 text-left transition",
                  on
                    ? risky
                      ? "border-amber-500/40 bg-amber-500/5"
                      : "border-brand/40 bg-brand/5"
                    : "border-border opacity-60 hover:opacity-100",
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                    on ? "border-brand bg-brand text-white" : "border-border",
                  )}
                >
                  {on ? <Check className="h-3 w-3" /> : null}
                </span>
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate font-mono text-[11.5px] text-ink">
                      {tool.name}
                    </span>
                    {risky ? (
                      <RiskIcon className="h-3 w-3 shrink-0 text-amber-500" />
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-4 text-muted">
                    {tool.description}
                  </span>
                </span>
              </button>
            );
          })}
          {tools.length === 0 ? (
            <p className="text-xs text-muted sm:col-span-2">
              No tools are registered on the API.
            </p>
          ) : null}
        </div>

        {powerful.length > 0 ? (
          <div className="mt-4 flex items-start gap-2 rounded-xl border border-amber-500/20 bg-amber-500/5 px-3.5 py-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            <p className="text-[11.5px] leading-5 text-amber-600 dark:text-amber-400">
              Granted:{" "}
              {powerful.map((t) => `${t.name} (${RISK_LABEL[t.risk]})`).join(", ")}.
              These act on the world rather than on a document. Remove any you
              do not actually need.
            </p>
          </div>
        ) : null}
      </section>

      {/* ── Model + schedule ─────────────────────────────────────────── */}
      <section className="rounded-2xl border border-border bg-surface p-5 shadow-sm md:p-6">
        <h2 className="text-sm font-semibold tracking-tight text-ink">
          {mode === "create" ? "4" : "3"} · Model and rhythm
        </h2>

        <div className="mt-5 space-y-4">
          <Field
            label="Model"
            hint="Leave on automatic to let the router pick per task. Pinning is for when you have measured that one model is better for this specific work."
          >
            <Select
              aria-label="Model"
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
            >
              <option value="">Automatic — route per task (recommended)</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} · {m.provider} · {m.class}
                </option>
              ))}
            </Select>
          </Field>

          <div className="flex items-start justify-between gap-4 rounded-xl border border-border bg-surface-2/50 p-3.5">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-ink">Run on a schedule</p>
              <p className="mt-0.5 text-[11px] leading-4 text-muted">
                {schedulingEnabled
                  ? "It will start a run of its own at these times."
                  : "Off — it runs only when you ask it to, or when a job hands it work."}
              </p>
            </div>
            {/* `label`, not aria-label — Switch takes a `label` prop that
                becomes the accessible name, and anything else was being
                dropped on the floor. */}
            <Switch
              checked={schedulingEnabled}
              onCheckedChange={setSchedulingEnabled}
              label="Run on a schedule"
            />
          </div>

          {schedulingEnabled ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="How often">
                <Select
                  aria-label="Schedule preset"
                  value={CRON_PRESETS.some((p) => p.value === cron) ? cron : "custom"}
                  onChange={(e) => {
                    const preset = CRON_PRESETS.find((p) => p.value === e.target.value);
                    if (preset) setCron(preset.value);
                  }}
                >
                  {CRON_PRESETS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                  {CRON_PRESETS.some((p) => p.value === cron) ? null : (
                    <option value="custom">Custom — {cron}</option>
                  )}
                </Select>
              </Field>
              <Field label="Timezone" hint="Cron fields are evaluated in this zone.">
                <Input
                  aria-label="Schedule timezone"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  placeholder="UTC"
                />
              </Field>
              <Field
                label="Cron expression"
                hint={`Five fields, in ${timezone}. Currently: ${cron}`}
              >
                <Input
                  aria-label="Cron expression"
                  value={cron}
                  onChange={(e) => setCron(e.target.value)}
                  className="font-mono"
                />
              </Field>
            </div>
          ) : null}
        </div>
      </section>

      {/* ── Attachments ──────────────────────────────────────────────── */}
      <section className="rounded-2xl border border-border bg-surface p-5 shadow-sm md:p-6">
        <h2 className="text-sm font-semibold tracking-tight text-ink">
          {mode === "create" ? "5" : "4"} · Attachments
        </h2>
        <p className="mt-1 text-xs text-muted">
          A resume, portfolio, or brief the agent should read before starting.
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <input
            ref={fileInput}
            type="file"
            className="hidden"
            accept=".pdf,.doc,.docx,.txt,.md"
            onChange={(e) => onPickFile(e.target.files?.[0] ?? null)}
          />
          <Button
            variant="secondary"
            onClick={() => fileInput.current?.click()}
            icon={<CloudUpload className="h-4 w-4" />}
          >
            Choose file
          </Button>
          {resume ? (
            <span className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface-2 px-3 py-2 text-xs text-ink">
              <CloudUpload className="h-3.5 w-3.5 text-muted" />
              {resume.name}
              <span className="text-faint">
                {(resume.size / 1024).toFixed(0)} KB
              </span>
              <button
                type="button"
                onClick={() => {
                  setResume(null);
                  if (fileInput.current) fileInput.current.value = "";
                }}
                aria-label="Remove attachment"
                className="text-muted transition hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ) : null}
        </div>
        {resume ? (
          <p className="mt-2 text-[11px] text-faint">
            The file is uploaded when you save, so nothing is stored if you
            change your mind.
          </p>
        ) : null}
      </section>

      {/* ── Permissions ──────────────────────────────────────────────── */}
      {template?.permissions?.length || initial.permissions?.length ? (
        <div className="rounded-2xl border border-border bg-surface p-5 md:p-6">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <ShieldCheck className="h-4 w-4 text-emerald-400" /> Safe by default
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {(initial.permissions ?? template?.permissions ?? []).map((permission) => (
              <span
                key={permission.key}
                className={cn(
                  "rounded-full px-2.5 py-1 text-[10.5px] font-semibold",
                  permission.mode === "deny"
                    ? "border border-rose-500/20 bg-rose-500/10 text-rose-400"
                    : "border border-emerald-500/20 bg-emerald-500/10 text-emerald-400",
                )}
              >
                {permission.label}: {permission.mode.replace(/_/g, " ")}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {error ? (
        <p className="rounded-xl border border-rose-500/20 bg-rose-500/10 px-4 py-3 text-xs font-medium text-rose-400">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[11px] text-faint">
          {mode === "create" && template
            ? `${template.estimatedCost} · ${template.defaultSchedule}`
            : null}
        </p>
        <Button
          onClick={save}
          disabled={saving || !name.trim() || name.trim().length < 2}
          icon={
            saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Sparkles className="h-4 w-4" />
            )
          }
        >
          {saving
            ? "Saving…"
            : mode === "create"
              ? "Create & start agent"
              : "Save changes"}
        </Button>
      </div>
    </div>
  );
}