"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  KeyRound,
  Plus,
  Trash2,
  ArrowUpRight,
  AlertTriangle,
  Loader2,
  Check,
  Copy,
  Globe,
  Lock,
} from "@/components/ui/icons";
import { SectionIntro } from "@/components/shared/page-header";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field, Input } from "@/components/ui/input";
import { ErrorState } from "@/components/ui/error-state";
import { modelService } from "@/lib/services/models";
import { FreeAllowance } from "@/components/features/usage/free-allowance";
import { getGatewayBaseUrl } from "@/lib/api/config";
import { PROVIDER_LABELS, timeAgo } from "@/lib/data/providers";
import type { PlatformKey, ProviderKey } from "@/lib/types";
import { cn } from "@/lib/utils";

const PROVIDERS = Object.entries(PROVIDER_LABELS);

type Tab = "platform" | "byok";

export default function KeysPage() {
  const [tab, setTab] = useState<Tab>("platform");

  return (
    <div className="space-y-6">
      <SectionIntro
        title="API Keys"
        description="Two kinds of keys: platform keys let the CLI talk to LayerFlow's hosted gateway (like opencode), and private own keys bring your own provider accounts."
      />

      <FreeAllowance />

      <QuickStart gateway={getGatewayBaseUrl()} />

      {/* Tab switcher */}
      <div className="flex gap-1.5 rounded-xl border border-border bg-surface-2/40 p-1.5">
        <TabButton
          active={tab === "platform"}
          onClick={() => setTab("platform")}
          icon={<Globe className="h-3.5 w-3.5" />}
          label="Platform keys"
          hint="lf_live_…"
        />
        <TabButton
          active={tab === "byok"}
          onClick={() => setTab("byok")}
          icon={<Lock className="h-3.5 w-3.5" />}
          label="Private own keys"
          hint="BYOK"
        />
      </div>

      {tab === "platform" ? <PlatformKeysPanel /> : <PrivateOwnKeysPanel />}
    </div>
  );
}

function CopyCode({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard?.writeText(text).catch(() => undefined);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      }}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2.5 py-1.5 text-[11px] font-semibold text-muted transition-colors hover:text-ink"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
      {copied ? "Copied" : label}
    </button>
  );
}

function QuickStart({ gateway }: { gateway: string }) {
  const curl = [
    `curl ${gateway}/chat/completions \\`,
    `  -H "Authorization: Bearer lf_live_YOUR_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "x-lf-project: my-app" \\`,
    `  -d '{"model":"default","messages":[{"role":"user","content":"Say ready"}],"max_tokens":16}'`,
  ].join("\n");

  const python = [
    `from openai import OpenAI`,
    `client = OpenAI(base_url="${gateway}", api_key="lf_live_YOUR_KEY")`,
    `reply = client.chat.completions.create(`,
    `    model="default",  # or any id from GET /v1/models`,
    `    messages=[{"role": "user", "content": "Say ready"}],`,
    `)`,
    `print(reply.choices[0].message.content)`,
  ].join("\n");

  const cli = [
    `export OPENAI_API_KEY="sk-..."    # bring your own, no plan needed`,
    `lf run -m openai/gpt-4o-mini "say ready"   # direct mode → your provider`,
  ].join("\n");

  const snippets: { title: string; hint: string; body: string }[] = [
    {
      title: "Gateway · curl",
      hint: "Platform key as Bearer · x-lf-project tags the spend",
      body: curl,
    },
    {
      title: "Gateway · Python",
      hint: "OpenAI-compatible base_url — works with any SDK",
      body: python,
    },
    {
      title: "CLI · direct mode",
      hint: "BYOK — your own key, nothing metered by LayerFlow",
      body: cli,
    },
  ];

  return (
    <Panel>
      <PanelHeader
        title="Try it in 2 minutes"
        description="Drop your key in, hit the gateway. Every request is capped by your budget and attributed to a project automatically."
      />
      <PanelBody className="grid gap-3 lg:grid-cols-3">
        {snippets.map((s) => (
          <div
            key={s.title}
            className="flex flex-col gap-2 overflow-hidden rounded-xl border border-border bg-surface/60 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold text-ink">{s.title}</p>
              <CopyCode text={s.body} label="Copy" />
            </div>
            <p className="text-[10px] text-faint">{s.hint}</p>
            <pre className="max-h-52 min-h-[7rem] overflow-auto whitespace-pre rounded-lg bg-surface-2 px-3 py-2.5 font-mono text-[10px] leading-relaxed text-ink/90">
              {s.body}
            </pre>
          </div>
        ))}
      </PanelBody>
    </Panel>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  label,
  hint,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  hint: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex flex-1 items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-colors",
        active ? "bg-surface-2 text-ink shadow-sm" : "text-muted hover:text-ink",
      )}
    >
      {icon}
      {label}
      <span className={cn("font-mono text-[10px]", active ? "text-brand" : "text-faint")}>{hint}</span>
    </button>
  );
}

// ── Tab 1: Platform keys (lf_live_...) — LayerFlow-hosted, like opencode ──

function PlatformKeysPanel() {
  const [keys, setKeys] = useState<PlatformKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ key: PlatformKey; secret: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [confirming, setConfirming] = useState<PlatformKey | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    modelService
      .listPlatformKeys()
      .then((ks) => {
        if (!cancelled) setKeys(ks);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load platform keys.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function retry() {
    setLoading(true);
    setError(null);
    modelService
      .listPlatformKeys()
      .then(setKeys)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not load platform keys."))
      .finally(() => setLoading(false));
  }

  async function createKey() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setFormError(null);
    try {
      const res = await modelService.createPlatformKey(name.trim());
      setKeys((ks) => [res.key, ...ks]);
      setCreated(res);
      setName("");
      setCopied(false);
      setTestResult(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not create the key.");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    try {
      await modelService.revokePlatformKey(id);
      setKeys((ks) => ks.filter((k) => k.id !== id));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not revoke the key.");
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  }

  function copySecret() {
    if (!created) return;
    navigator.clipboard?.writeText(created.secret).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  async function testKey() {
    if (!created || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`${getGatewayBaseUrl()}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${created.secret}`,
        },
        body: JSON.stringify({
          // "default" is the operator's default model, so the test works on any setup.
          model: "default",
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 16,
        }),
      });
      const freeLeft = res.headers.get("x-lf-free-tokens-remaining");
      const keyMode = `${res.headers.get("x-lf-key-mode") ?? "unknown"}${freeLeft ? ` · ${Number(freeLeft).toLocaleString("en-US")} free tokens left` : ""}`;
      let detail = "";
      try {
        const body = (await res.json()) as {
          error?: { message?: string };
          choices?: Array<{ message?: { content?: string } }>;
        };
        detail = body.error?.message ?? body.choices?.[0]?.message?.content ?? "";
      } catch {
        // non-JSON response body
      }
      if (res.ok) {
        setTestResult({ ok: true, msg: `${res.status} OK · key-mode: ${keyMode}${detail ? ` · ${detail}` : ""}` });
      } else {
        setTestResult({ ok: false, msg: `${res.status} · key-mode: ${keyMode}${detail ? ` · ${detail}` : ""}` });
      }
    } catch (err) {
      setTestResult({ ok: false, msg: err instanceof Error ? err.message : "network error" });
    } finally {
      setTesting(false);
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Platform keys"
        description="LayerFlow-hosted keys (lf_live_…) for the CLI and gateway — like opencode's own key. In lf run /connect → LayerFlow and paste it, or use it as a Bearer token. No provider account needed."
        action={<Badge tone="mint">{keys.length} active</Badge>}
      />
      <PanelBody className="space-y-3">
        {/* New key — secret shown once */}
        <div className="rounded-xl border border-dashed border-border p-4">
          <p className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Plus className="h-3.5 w-3.5 text-brand" />
            Create a platform key
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto]">
            <Field label="Name">
              <Input
                ref={nameRef}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void createKey()}
                placeholder="e.g. my laptop"
                autoComplete="off"
              />
            </Field>
            <div className="flex items-end">
              <Button size="sm" disabled={!name.trim() || busy} onClick={() => void createKey()}>
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                {busy ? "Creating…" : "Create key"}
              </Button>
            </div>
          </div>
          {formError ? (
            <p className="mt-2 flex items-center gap-1.5 text-[11px] text-rose-400">
              <AlertTriangle className="h-3 w-3" /> {formError}
            </p>
          ) : (
            <p className="mt-2 text-[11px] text-faint">
              The full key is shown only once. Anyone with it can use your LayerFlow plan — treat it like a
              password.
            </p>
          )}
        </div>

        {/* Freshly created secret */}
        {created ? (
          <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-4">
            <p className="flex items-center gap-2 text-xs font-semibold text-emerald-400">
              <Check className="h-3.5 w-3.5" />
              Key created — copy it now, it won&apos;t be shown again
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="max-w-full overflow-x-auto rounded-lg border border-border bg-surface-2 px-3 py-2 font-mono text-xs text-ink">
                {created.secret}
              </code>
              <button
                type="button"
                onClick={copySecret}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[11px] font-semibold text-emerald-400 transition-colors hover:bg-emerald-500/20"
              >
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? "Copied" : "Copy key"}
              </button>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2.5">
              <Button size="sm" variant="outline" disabled={testing} onClick={() => void testKey()}>
                {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                {testing ? "Testing…" : "Test the key"}
              </Button>
              {testResult ? (
                <span
                  className={cn(
                    "max-w-md font-mono text-[11px] leading-relaxed",
                    testResult.ok ? "text-emerald-400" : "text-rose-400",
                  )}
                >
                  {testResult.msg}
                </span>
              ) : (
                <span className="text-[11px] text-faint">
                  Sends one tiny chat completion through the gateway and reports the <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px]">x-lf-key-mode</code>{" "}
                  header.
                </span>
              )}
            </div>
            <p className="mt-2 text-[11px] text-faint">
              Then authenticate the CLI:{" "}
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-ink">
                curl -fsSL https://layerflow.dev/install | bash
              </code>
              {" · Windows: "}
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-ink">
                irm https://layerflow.dev/install.ps1 | iex
              </code>
              {" · then run "}
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-ink">lf</code>
              {", type "}
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-ink">/connect</code>
              {", pick LayerFlow and paste the key."}
            </p>
          </div>
        ) : null}

        {/* Key list */}
        {loading ? (
          <div className="space-y-2.5">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-16 animate-pulse rounded-xl bg-surface-2/60" />
            ))}
          </div>
        ) : error ? (
          <ErrorState title="Could not load your keys" description={error} onRetry={retry} />
        ) : keys.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-surface-2 text-muted">
              <KeyRound className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold text-ink">No platform keys yet</p>
              <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-muted">
                Create one above, then in lf run <code className="font-mono text-[11px]">/connect</code> and
                choose LayerFlow to connect the terminal. Your usage is billed through your LayerFlow plan.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            {keys.map((k) => (
              <div
                key={k.id}
                className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface-2/40 p-4"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand">
                  <Globe className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-semibold text-ink">{k.name}</p>
                    <Badge tone="green">active</Badge>
                  </div>
                  <p className="mt-0.5 font-mono text-[11px] text-faint">
                    {k.prefix}…
                    {k.createdAt ? <span className="text-faint/70"> · created {timeAgo(k.createdAt)}</span> : null}
                  </p>
                  {k.lastUsed ? (
                    <p className="mt-0.5 text-[11px] text-faint">last used {timeAgo(k.lastUsed)}</p>
                  ) : (
                    <p className="mt-0.5 text-[11px] text-faint">never used yet</p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    aria-label={`Revoke key ${k.name}`}
                    disabled={busy}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-rose-400 focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-50"
                    onClick={() => setConfirming(k)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <p className="pt-1 text-[11px] leading-relaxed text-faint">
          Platform keys are hashed with HMAC-SHA256 at rest — LayerFlow never stores the raw key. Revoking a key
          immediately blocks new gateway requests made with it.
        </p>
        <ConfirmDialog
          open={confirming !== null}
          title={`Revoke "${confirming?.name ?? "key"}"?`}
          confirmLabel="Revoke key"
          destructive
          busy={busy}
          onConfirm={() => confirming && void revoke(confirming.id)}
          onCancel={() => setConfirming(null)}
        >
          Anything using it — the lf CLI on a machine, scripts, the gateway — stops working at once. This
          can&apos;t be undone; you would create a new key instead.
        </ConfirmDialog>
      </PanelBody>
    </Panel>
  );
}

// ── Tab 2: Private own keys (BYOK) — bring your own provider accounts ──

function PrivateOwnKeysPanel() {
  const [keys, setKeys] = useState<ProviderKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [provider, setProvider] = useState(PROVIDERS[0]?.[0] ?? "");
  const [secret, setSecret] = useState("");
  const [label, setLabel] = useState("");
  const [confirming, setConfirming] = useState<ProviderKey | null>(null);
  const secretRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    modelService
      .listProviderKeys()
      .then((ks) => {
        if (!cancelled) setKeys(ks);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load provider keys.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function retry() {
    setLoading(true);
    setError(null);
    modelService
      .listProviderKeys()
      .then(setKeys)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not load provider keys."))
      .finally(() => setLoading(false));
  }

  async function createKey() {
    if (!secret.trim() || busy) return;
    setBusy(true);
    setFormError(null);
    try {
      const created = await modelService.createProviderKey({
        provider,
        secret: secret.trim(),
        label: label.trim() || undefined,
      });
      setKeys((ks) => [created, ...ks]);
      setSecret("");
      setLabel("");
      setProvider(PROVIDERS[0]?.[0] ?? "");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not create the key.");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    try {
      await modelService.revokeProviderKey(id);
      setKeys((ks) => ks.filter((k) => k.id !== id));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not revoke the key.");
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Private own keys"
        description="Bring your own provider accounts (OpenAI, Anthropic, Gemini…) — encrypted at rest in your workspace vault, used directly by the rescue pipeline, Cost Check and Continue Packs."
        action={<Badge tone="mint">{keys.length} active</Badge>}
      />
      <PanelBody className="space-y-2.5">
        {loading ? (
          <div className="space-y-2.5">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-16 animate-pulse rounded-xl bg-surface-2/60" />
            ))}
          </div>
        ) : error ? (
          <ErrorState title="Could not load your keys" description={error} onRetry={retry} />
        ) : (
          <>
            {keys.length === 0 ? (
              <div className="flex flex-col items-center gap-3 py-10 text-center">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-surface-2 text-muted">
                  <KeyRound className="h-5 w-5" />
                </span>
                <div>
                  <p className="text-sm font-semibold text-ink">No private keys yet</p>
                  <p className="mx-auto mt-1 max-w-xs text-xs leading-relaxed text-muted">
                    Add a key for any provider to unlock Chat, Rescue and Improve. DeepSeek is the cheapest for
                    prompt improvement — add it first to keep Improve runs at a fraction of a cent.
                  </p>
                </div>
                <Button asChild variant="outline" size="sm" icon={<ArrowUpRight className="h-3.5 w-3.5" />}>
                  <Link href="/settings/models">Browse providers</Link>
                </Button>
              </div>
            ) : (
              keys.map((k) => (
                <div
                  key={k.id}
                  className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface-2/40 p-4"
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand">
                    <KeyRound className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold text-ink">{k.label}</p>
                      <Badge tone="green">connected</Badge>
                    </div>
                    <p className="mt-0.5 font-mono text-[11px] text-faint">
                      {PROVIDER_LABELS[k.provider] ?? k.provider} · …{k.keyHint}
                      {k.addedAt ? <span className="text-faint/70"> · added {timeAgo(k.addedAt)}</span> : null}
                    </p>
                    {k.lastUsed ? (
                      <p className="mt-0.5 text-[11px] text-faint">last used {timeAgo(k.lastUsed)}</p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={`Remove key ${k.label}`}
                      disabled={busy}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-rose-400 focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-50"
                      onClick={() => setConfirming(k)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))
            )}

            <div className="mt-2 grid gap-3 rounded-xl border border-dashed border-border p-4 sm:grid-cols-[1fr_1fr_1fr_auto]">
              <Field label="Provider">
                <select
                  className="workspace-input"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                >
                  {PROVIDERS.map(([slug, name]) => (
                    <option key={slug} value={slug}>
                      {name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Secret" hint="stored encrypted — shown as a 4-char hint only">
                <Input
                  ref={secretRef}
                  type="password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void createKey()}
                  placeholder="sk-…"
                  autoComplete="new-password"
                />
              </Field>
              <Field label="Label (optional)">
                <Input
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void createKey()}
                  placeholder="e.g. work account"
                />
              </Field>
              <div className="flex items-end">
                <Button size="sm" disabled={!secret.trim() || busy} onClick={() => void createKey()}>
                  {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  {busy ? "Saving…" : "Save key"}
                </Button>
              </div>
            </div>

            {formError ? (
              <p className="flex items-center gap-1.5 text-[11px] text-rose-400">
                <AlertTriangle className="h-3 w-3" /> {formError}
              </p>
            ) : (
              <p className="text-[11px] leading-relaxed text-faint">
                Secrets are encrypted at rest with your workspace KEK and validated against the registry on every
                call. The API never returns the full secret — only the last 4 characters, as the hint displayed
                above.
              </p>
            )}
          </>
        )}
        <ConfirmDialog
          open={confirming !== null}
          title={`Remove "${confirming?.label ?? "key"}"?`}
          confirmLabel="Remove key"
          destructive
          busy={busy}
          onConfirm={() => confirming && void revoke(confirming.id)}
          onCancel={() => setConfirming(null)}
        >
          LayerFlow deletes its encrypted copy and stops using it for chat and agents. The key stays valid at your
          provider; revoke it there too if it may have leaked.
        </ConfirmDialog>
      </PanelBody>
    </Panel>
  );
}
