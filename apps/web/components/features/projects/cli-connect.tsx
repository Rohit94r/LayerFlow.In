"use client";

import { useState } from "react";
import { Check, Copy, KeyRound } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { useCopy } from "@/lib/hooks";
import { modelService } from "@/lib/services/models";
import { cn } from "@/lib/utils";

/** One shell command with a copy button. */
export function CommandLine({ command, label }: { command: string; label?: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className="flex items-center gap-2 rounded-xl border border-border bg-surface-2/60 py-1.5 pl-3 pr-1.5">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[12px] text-ink">
        <span aria-hidden className="select-none text-faint">$ </span>
        {command}
      </code>
      <button
        type="button"
        onClick={() => void copy(command).catch(() => undefined)}
        aria-label={label ? `Copy: ${label}` : `Copy command: ${command}`}
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-muted transition-colors hover:bg-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
      >
        {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-surface-2 text-[11px] font-semibold text-muted"
      >
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-sm font-medium text-ink">{title}</p>
        {children}
      </div>
    </li>
  );
}

/**
 * "Connect the CLI": install, create an API key, `lf login`, `lf link`.
 * Used in onboarding, on the project page and on /terminal. The key is
 * created here (POST /api/keys) and shown once.
 */
export function CliConnect({ projectId, className }: { projectId?: string | null; className?: string }) {
  const [name, setName] = useState("my laptop");
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { copied, copy } = useCopy();

  async function createKey() {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await modelService.createPlatformKey(name.trim());
      setSecret(res.secret);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the key.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ol className={cn("space-y-5", className)}>
      <Step n={1} title="Install the lf CLI">
        <CommandLine command="curl -fsSL https://layerflow.dev/install | bash" label="install on macOS or Linux" />
        <CommandLine command="irm https://layerflow.dev/install.ps1 | iex" label="install on Windows PowerShell" />
      </Step>

      <Step n={2} title="Create an API key for this machine">
        {secret ? (
          <div className="space-y-2 rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-3">
            <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
              Copy it now — it won&apos;t be shown again.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="max-w-full overflow-x-auto rounded-lg border border-border bg-surface-2 px-3 py-1.5 font-mono text-xs text-ink">
                {secret}
              </code>
              <Button size="sm" variant="outline" onClick={() => void copy(secret).catch(() => undefined)}>
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? "Copied" : "Copy key"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[12rem] flex-1">
              <Field label="Key name">
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="my laptop" />
              </Field>
            </div>
            <Button size="sm" onClick={() => void createKey()} loading={busy} icon={<KeyRound className="h-3.5 w-3.5" />}>
              Create key
            </Button>
          </div>
        )}
        {error ? (
          <p role="alert" className="text-xs text-rose-500">
            {error}
          </p>
        ) : null}
      </Step>

      <Step n={3} title="Sign the CLI in (paste the key when asked)">
        <CommandLine command="lf login" />
      </Step>

      <Step n={4} title={projectId ? "Link your repo to this project" : "Link your repo to a project"}>
        <CommandLine command={`lf link ${projectId ?? "<projectId>"}`} label="link this folder to the project" />
        <p className="text-xs text-muted">
          Run it in your repo folder. It writes <code className="font-mono">.layerflow/project.json</code>, so{" "}
          <code className="font-mono">lf</code> reads this project&apos;s brief and its sessions show up here.
        </p>
      </Step>

      <Step n={5} title="Start coding">
        <CommandLine command="lf" />
      </Step>
    </ol>
  );
}
