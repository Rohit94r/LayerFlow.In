"use client";

import { useMemo, useState, type FormEvent } from "react";
import {
  PLAN_IDS,
  PLAN_LABELS,
  PLATFORM_PROVIDER_IDS,
  type PlanId,
  type PlatformModel,
  type PlatformProviderId,
} from "@layerflow/contracts";
import { Pencil, Plus, Search, Trash2 } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { Field, Input, Select } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { Panel } from "@/components/ui/panel";
import { SkeletonCard } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { formatMicroPrecise } from "@/lib/api/money";
import { adminService } from "@/lib/services/admin";
import { adminErrorMessage, InlineStatus, useResource } from "./shared";
import { buildModelRequest, initialModelForm, type ModelFormState as FormState } from "./model-form";

/**
 * The priced model catalog. Users only see models that are enabled here
 * (and allowed by their plan); unpriced models are refused on platform keys,
 * so the price fields are required. Ollama models are the exception: they are
 * free, limited by the daily free-token allowance, and their price is ignored.
 */
export function AdminModels() {
  const { data, error, loading, reload } = useResource(adminService.listModels);
  const [query, setQuery] = useState("");
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [editing, setEditing] = useState<PlatformModel | "new" | null>(null);
  const [deleting, setDeleting] = useState<PlatformModel | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<{ tone: "error" | "success"; text: string } | null>(null);

  const models = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.models ?? [])
      .filter((m) => !onlyEnabled || m.enabled)
      .filter((m) => !q || `${m.id} ${m.displayName} ${m.provider}`.toLowerCase().includes(q))
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.enabled) - Number(a.enabled) || a.displayName.localeCompare(b.displayName));
  }, [data, query, onlyEnabled]);

  async function patch(model: PlatformModel, change: Parameters<typeof adminService.updateModel>[1], done: string) {
    setBusyId(model.id);
    setStatus(null);
    try {
      await adminService.updateModel(model.id, change);
      setStatus({ tone: "success", text: done });
      await reload();
    } catch (err) {
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not update the model.") });
    } finally {
      setBusyId(null);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    const model = deleting;
    setBusyId(model.id);
    try {
      await adminService.deleteModel(model.id);
      setStatus({ tone: "success", text: `Deleted ${model.displayName}.` });
      setDeleting(null);
      await reload();
    } catch (err) {
      setDeleting(null);
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not delete the model.") });
    } finally {
      setBusyId(null);
    }
  }

  if (loading) return <SkeletonCard />;
  if (error || !data) {
    return <ErrorState title="Could not load models" description={error ?? undefined} onRetry={() => void reload()} />;
  }

  const enabledCount = data.models.filter((m) => m.enabled).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
          <Input
            type="search"
            aria-label="Search models"
            placeholder="Search models…"
            className="pl-9"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <label className="flex items-center gap-2 text-xs text-muted">
          <input type="checkbox" checked={onlyEnabled} onChange={(e) => setOnlyEnabled(e.target.checked)} className="accent-[var(--color-brand)]" />
          Enabled only
        </label>
        <span className="text-xs text-faint">
          {enabledCount} of {data.models.length} enabled
        </span>
        <Button size="sm" className="ml-auto" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setEditing("new")}>
          Add model
        </Button>
      </div>

      {status ? <InlineStatus tone={status.tone}>{status.text}</InlineStatus> : null}

      {models.length === 0 ? (
        <EmptyState
          title={data.models.length === 0 ? "No models yet" : "No models match"}
          description={
            data.models.length === 0
              ? "Add a model with its price per 1M tokens, then enable it so users can pick it."
              : "Try a different search."
          }
        />
      ) : (
        <Panel>
          <Table>
            <THead>
              <TR>
                <TH>Model</TH>
                <TH>Provider</TH>
                <TH className="text-right">Input / 1M</TH>
                <TH className="text-right">Output / 1M</TH>
                <TH className="text-right">Context</TH>
                <TH>Features</TH>
                <TH>Min plan</TH>
                <TH>Enabled</TH>
                <TH>Default</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {models.map((m) => (
                <TR key={m.id}>
                  <TD className="min-w-[14rem]">
                    <p className="font-medium text-ink">{m.displayName}</p>
                    <p className="flex items-center gap-1.5 font-mono text-[11px] text-faint">
                      {m.id}
                      <Badge tone={m.origin === "admin" ? "violet" : "neutral"} className="font-sans">
                        {m.origin}
                      </Badge>
                    </p>
                  </TD>
                  <TD>{m.provider}</TD>
                  {m.provider === "ollama" ? (
                    <TD className="text-right text-emerald-500" colSpan={2}>
                      free · token allowance
                    </TD>
                  ) : (
                    <>
                      <TD className="text-right tabular-nums">{formatMicroPrecise(m.inputPricePerMTokMicro)}</TD>
                      <TD className="text-right tabular-nums">{formatMicroPrecise(m.outputPricePerMTokMicro)}</TD>
                    </>
                  )}
                  <TD className="text-right tabular-nums">{formatTokens(m.contextWindow)}</TD>
                  <TD>
                    <span className="flex flex-wrap gap-1">
                      {m.toolCalling ? <Badge tone="sky">tools</Badge> : null}
                      {m.vision ? <Badge tone="sky">vision</Badge> : null}
                      {!m.toolCalling && !m.vision ? <span className="text-faint">—</span> : null}
                    </span>
                  </TD>
                  <TD>{PLAN_LABELS[m.minPlan]}</TD>
                  <TD>
                    <Switch
                      checked={m.enabled}
                      disabled={busyId === m.id}
                      label={`${m.enabled ? "Disable" : "Enable"} ${m.displayName}`}
                      onCheckedChange={(v) =>
                        void patch(m, { enabled: v }, `${m.displayName} ${v ? "enabled" : "disabled"}.`)
                      }
                    />
                  </TD>
                  <TD>
                    {m.isDefault ? (
                      <Badge tone="mint">default</Badge>
                    ) : (
                      <button
                        type="button"
                        disabled={busyId === m.id || !m.enabled}
                        title={m.enabled ? "Use when a request names no model" : "Enable it first"}
                        onClick={() => void patch(m, { isDefault: true }, `${m.displayName} is now the default model.`)}
                        className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-brand hover:underline disabled:cursor-not-allowed disabled:text-faint disabled:no-underline"
                      >
                        Make default
                      </button>
                    )}
                  </TD>
                  <TD>
                    <span className="flex items-center justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => setEditing(m)}
                        aria-label={`Edit ${m.displayName}`}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-ink"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      {m.origin === "admin" ? (
                        <button
                          type="button"
                          onClick={() => setDeleting(m)}
                          aria-label={`Delete ${m.displayName}`}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-rose-500"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      ) : null}
                    </span>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Panel>
      )}

      {editing ? (
        <ModelForm
          model={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={async (text) => {
            setEditing(null);
            setStatus({ tone: "success", text });
            await reload();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleting !== null}
        title={`Delete ${deleting?.displayName ?? "model"}?`}
        confirmLabel="Delete model"
        destructive
        busy={deleting !== null && busyId === deleting.id}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleting(null)}
      >
        Users lose access to it immediately. Chats that used it keep their history.
      </ConfirmDialog>
    </div>
  );
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

function ModelForm({
  model,
  onClose,
  onSaved,
}: {
  model: PlatformModel | null;
  onClose: () => void;
  onSaved: (message: string) => void | Promise<void>;
}) {
  const [f, setF] = useState<FormState>(() => initialModelForm(model));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setF((s) => ({ ...s, [key]: value }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    const built = buildModelRequest(f);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (model) {
        const { id: _id, ...patch } = built.value;
        await adminService.updateModel(model.id, patch);
        await onSaved(`Saved ${built.value.displayName}.`);
      } else {
        await adminService.createModel(built.value);
        await onSaved(`Added ${built.value.displayName}.`);
      }
    } catch (err) {
      setError(adminErrorMessage(err, "Could not save the model."));
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={busy ? () => undefined : onClose} title={model ? `Edit ${model.displayName}` : "Add a model"} className="max-w-2xl">
      <form onSubmit={submit} className="space-y-4" noValidate>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Model id" hint="Exactly as the provider expects it, e.g. deepseek/deepseek-v4.1-flash">
            <Input
              value={f.id}
              onChange={(e) => set("id", e.target.value)}
              disabled={Boolean(model)}
              spellCheck={false}
              className="font-mono"
              required
              autoFocus={!model}
            />
          </Field>
          <Field label="Provider">
            <Select value={f.provider} onChange={(e) => set("provider", e.target.value as PlatformProviderId)}>
              {PLATFORM_PROVIDER_IDS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Display name" hint="What users see in the model picker.">
            <Input value={f.displayName} onChange={(e) => set("displayName", e.target.value)} required />
          </Field>
          <Field label="Minimum plan">
            <Select value={f.minPlan} onChange={(e) => set("minPlan", e.target.value as PlanId)}>
              {/* Plans on sale, plus a stored legacy value so it is not silently changed. */}
              {PLAN_IDS.filter((p) => p !== "team" || f.minPlan === "team").map((p) => (
                <option key={p} value={p}>
                  {PLAN_LABELS[p]}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <fieldset className="grid gap-3 sm:grid-cols-3">
          <legend className="mb-2 text-xs font-semibold text-ink">Price in $ per 1M tokens</legend>
          <Field label="Input">
            <Input inputMode="decimal" value={f.input} onChange={(e) => set("input", e.target.value)} placeholder="0.30" required />
          </Field>
          <Field label="Output">
            <Input inputMode="decimal" value={f.output} onChange={(e) => set("output", e.target.value)} placeholder="1.20" required />
          </Field>
          <Field label="Cached input (optional)">
            <Input inputMode="decimal" value={f.cached} onChange={(e) => set("cached", e.target.value)} placeholder="0.006" />
          </Field>
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Context window (tokens)">
            <Input inputMode="numeric" value={f.contextWindow} onChange={(e) => set("contextWindow", e.target.value)} required />
          </Field>
          <Field label="Max output tokens (optional)">
            <Input inputMode="numeric" value={f.maxOutputTokens} onChange={(e) => set("maxOutputTokens", e.target.value)} />
          </Field>
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm text-ink">
          {(
            [
              ["toolCalling", "Tool calling"],
              ["vision", "Vision"],
              ["enabled", "Enabled"],
              ["isDefault", "Default model"],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={f[key]}
                onChange={(e) => set(key, e.target.checked)}
                className="h-4 w-4 accent-[var(--color-brand)]"
              />
              {label}
            </label>
          ))}
        </div>

        {error ? <InlineStatus tone="error">{error}</InlineStatus> : null}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" size="sm" loading={busy}>
            {model ? "Save changes" : "Add model"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
