"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import type { PlatformProvider, TestPlatformProviderResponse } from "@layerflow/contracts";
import { AlertTriangle, Check, KeyRound, Loader2, Trash2, X } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ErrorState } from "@/components/ui/error-state";
import { Field, Input } from "@/components/ui/input";
import { Panel, PanelBody } from "@/components/ui/panel";
import { SkeletonCard } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { timeAgo } from "@/lib/data/providers";
import { adminService } from "@/lib/services/admin";
import { adminErrorMessage, InlineStatus, useResource } from "./shared";

const SOURCE_LABEL: Record<PlatformProvider["source"], string> = {
  db: "key in database",
  env: "key from environment",
  none: "no key",
};

/**
 * The 9 provider slots. This is where the operator pastes a DeepSeek or
 * OpenRouter key so paying users can chat without their own keys.
 * Keys go in, never come back out — only the last 4 characters are shown.
 */
export function AdminProviders() {
  const { data, error, loading, reload } = useResource(adminService.listProviders);

  if (loading) {
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    );
  }
  if (error || !data) {
    return <ErrorState title="Could not load providers" description={error ?? undefined} onRetry={() => void reload()} />;
  }

  return (
    <div className="space-y-4">
      <p className="max-w-3xl text-sm text-muted">
        A key stored here wins over the same provider&apos;s environment variable. A provider serves traffic
        only when it has a key <em>and</em> is switched on. Then turn on its models under{" "}
        <Link href="/admin/models" className="text-brand hover:underline">
          Models
        </Link>
        .
      </p>
      <div className="grid gap-4 xl:grid-cols-2">
        {data.providers.map((p) => (
          <ProviderCard key={p.provider} provider={p} onChanged={() => void reload()} />
        ))}
      </div>
    </div>
  );
}

function ProviderCard({ provider: p, onChanged }: { provider: PlatformProvider; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(p.baseUrl ?? "");
  const [busy, setBusy] = useState<"save" | "toggle" | "test" | "delete" | "import" | null>(null);
  const [status, setStatus] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const [test, setTest] = useState<TestPlatformProviderResponse | null>(null);
  const [confirm, setConfirm] = useState<"enable" | "delete" | null>(null);

  const formId = `provider-${p.provider}`;

  function openEditor() {
    setApiKey("");
    setBaseUrl(p.baseUrl ?? "");
    setStatus(null);
    setEditing(true);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    const key = apiKey.trim();
    const url = baseUrl.trim();
    if (key && key.length < 8) {
      setStatus({ tone: "error", text: "That key looks too short." });
      return;
    }
    const ollama = p.provider === "ollama";
    if (!key && p.source === "none" && !(ollama && url)) {
      setStatus({ tone: "error", text: ollama ? "Set the Ollama base URL, e.g. http://host.docker.internal:11434/v1" : "Paste the provider's API key." });
      return;
    }
    if (url && !(ollama ? /^https?:\/\/[^\s/]+/i : /^https:\/\/[^\s/]+/i).test(url)) {
      setStatus({ tone: "error", text: ollama ? "The base URL must start with http:// or https://" : "The base URL must start with https://" });
      return;
    }
    setBusy("save");
    setStatus(null);
    try {
      await adminService.upsertProvider(p.provider, {
        ...(key ? { apiKey: key } : {}),
        baseUrl: url || null,
      });
      setApiKey("");
      setEditing(false);
      setStatus({
        tone: "success",
        text: p.enabled ? "Saved." : "Saved. Switch the provider on to start serving traffic.",
      });
      onChanged();
    } catch (err) {
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not save the key.") });
    } finally {
      setBusy(null);
    }
  }

  async function setEnabled(enabled: boolean) {
    setConfirm(null);
    setBusy("toggle");
    setStatus(null);
    try {
      await adminService.upsertProvider(p.provider, { enabled });
      onChanged();
    } catch (err) {
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not change the provider.") });
    } finally {
      setBusy(null);
    }
  }

  async function importModels() {
    setBusy("import");
    setStatus(null);
    try {
      const res = await adminService.importOllamaModels();
      setStatus({
        tone: "success",
        text:
          res.added.length > 0
            ? `Added ${res.added.length} free model${res.added.length === 1 ? "" : "s"}: ${res.added.join(", ")}. Edit them in Models.`
            : `No new models (${res.total} already listed).`,
      });
    } catch (err) {
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not import the models.") });
    } finally {
      setBusy(null);
    }
  }

  async function runTest() {
    setBusy("test");
    setTest(null);
    setStatus(null);
    try {
      setTest(await adminService.testProvider(p.provider));
    } catch (err) {
      setTest({ ok: false, latencyMs: null, error: adminErrorMessage(err, "Test failed."), models: [] });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("delete");
    setStatus(null);
    try {
      await adminService.deleteProvider(p.provider);
      setConfirm(null);
      setTest(null);
      onChanged();
    } catch (err) {
      setConfirm(null);
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not delete the key.") });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-label={`${p.label} provider`} className="flex flex-col">
      <Panel className="flex h-full flex-col">
        <PanelBody className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="flex items-center gap-2 text-[15px] font-semibold text-ink">
                {p.label}
                <span className="font-mono text-[11px] font-normal text-faint">{p.provider}</span>
              </h3>
              <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
                <Badge tone={p.source === "none" ? "neutral" : p.source === "db" ? "mint" : "sky"}>{p.source}</Badge>
                <span>{SOURCE_LABEL[p.source]}</span>
                {p.keyHint ? <span className="font-mono text-faint">••••{p.keyHint}</span> : null}
              </p>
              <p className="mt-1 truncate text-[11px] text-faint">
                {p.baseUrl ? (
                  <>
                    Base URL <span className="font-mono">{p.baseUrl}</span>
                  </>
                ) : (
                  "Default base URL"
                )}
                {p.updatedAt ? ` · updated ${timeAgo(p.updatedAt)}` : ""}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-[11px] text-muted" id={`${formId}-enabled-label`}>
                {p.enabled ? "On" : "Off"}
              </span>
              <Switch
                checked={p.enabled}
                disabled={busy !== null || (!p.enabled && p.source === "none")}
                label={`${p.enabled ? "Disable" : "Enable"} ${p.label}`}
                title={!p.enabled && p.source === "none" ? "Add a key first" : undefined}
                onCheckedChange={(next) => {
                  if (next && p.notice) setConfirm("enable");
                  else void setEnabled(next);
                }}
              />
            </div>
          </div>

          {p.notice ? (
            <div
              role="note"
              className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:text-amber-200"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{p.notice}</span>
            </div>
          ) : null}

          {editing ? (
            <form onSubmit={save} className="space-y-3 rounded-xl border border-dashed border-border p-3" aria-label={`${p.label} key`}>
              <Field
                label={p.provider === "ollama" ? "API key (optional)" : p.source === "none" ? "API key" : "New API key"}
                hint={
                  p.provider === "ollama"
                    ? "Ollama needs none. Only for a proxy in front of it that wants a bearer token."
                    : p.source === "none"
                      ? "Stored encrypted. Never shown again."
                      : "Leave blank to keep the current key."
                }
              >
                <Input
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={p.keyHint ? `••••${p.keyHint}` : "sk-…"}
                  autoFocus
                />
              </Field>
              <Field
                label={p.provider === "ollama" ? "Base URL" : "Base URL (optional)"}
                hint={
                  p.provider === "ollama"
                    ? "Ollama's OpenAI-compatible endpoint, ending in /v1. http is fine on the VPS or a private network."
                    : "OpenAI-compatible endpoint, https only. Blank uses the provider default."
                }
              >
                <Input
                  type="url"
                  inputMode="url"
                  spellCheck={false}
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={p.provider === "ollama" ? "http://host.docker.internal:11434/v1" : "https://"}
                />
              </Field>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={busy === "save"}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" loading={busy === "save"}>
                  Save
                </Button>
              </div>
            </form>
          ) : null}

          {test ? (
            <div
              role="status"
              className={
                test.ok
                  ? "rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-xs text-ink"
                  : "rounded-xl border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs text-ink"
              }
            >
              <p className="flex items-center gap-1.5 font-medium">
                {test.ok ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <X className="h-3.5 w-3.5 text-rose-500" />}
                {test.ok ? "Connected" : "Test failed"}
                {test.latencyMs !== null ? <span className="font-normal text-muted">· {test.latencyMs} ms</span> : null}
              </p>
              {test.error ? <p className="mt-1 text-rose-500">{test.error}</p> : null}
              {test.models && test.models.length > 0 ? (
                <details className="mt-1">
                  <summary className="cursor-pointer text-muted">{test.models.length} models reported</summary>
                  <p className="mt-1 max-h-32 overflow-y-auto break-words font-mono text-[10.5px] leading-relaxed text-muted">
                    {test.models.join(", ")}
                  </p>
                </details>
              ) : null}
            </div>
          ) : null}

          {status ? <InlineStatus tone={status.tone}>{status.text}</InlineStatus> : null}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {!editing ? (
              <Button size="sm" variant={p.source === "none" ? "primary" : "outline"} icon={<KeyRound className="h-3.5 w-3.5" />} onClick={openEditor}>
                {p.provider === "ollama"
                  ? "Set up"
                  : p.source === "none"
                    ? "Add key"
                    : p.source === "env"
                      ? "Override key"
                      : "Replace key"}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              onClick={() => void runTest()}
              disabled={busy !== null || p.source === "none"}
              icon={busy === "test" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : undefined}
            >
              Test
            </Button>
            {p.provider === "ollama" ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void importModels()}
                disabled={busy !== null || p.source === "none"}
                icon={busy === "import" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : undefined}
                title="Add every model this Ollama server has as a free model"
              >
                Import models
              </Button>
            ) : null}
            {p.source === "db" ? (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-rose-500 hover:text-rose-500"
                onClick={() => setConfirm("delete")}
                disabled={busy !== null}
                icon={<Trash2 className="h-3.5 w-3.5" />}
              >
                Delete key
              </Button>
            ) : null}
          </div>
        </PanelBody>

        <ConfirmDialog
          open={confirm === "enable"}
          title={`Enable ${p.label}?`}
          confirmLabel="I understand, enable"
          onConfirm={() => void setEnabled(true)}
          onCancel={() => setConfirm(null)}
        >
          <p className="text-amber-700 dark:text-amber-300">{p.notice}</p>
        </ConfirmDialog>

        <ConfirmDialog
          open={confirm === "delete"}
          title={`Delete the stored ${p.label} key?`}
          confirmLabel="Delete key"
          destructive
          busy={busy === "delete"}
          onConfirm={() => void remove()}
          onCancel={() => setConfirm(null)}
        >
          If an environment key is set for {p.label}, it takes over. Otherwise this provider stops serving
          requests immediately.
        </ConfirmDialog>
      </Panel>
    </section>
  );
}
