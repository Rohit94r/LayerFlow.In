"use client";

import { useState, type FormEvent } from "react";
import {
  PLAN_IDS,
  PLAN_LABELS,
  PLAN_PRICES,
  formatPlanPrice,
  type PlanId,
  type PlatformSettings,
  type UpdatePlatformSettingsRequest,
} from "@layerflow/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ErrorState } from "@/components/ui/error-state";
import { Field, Input } from "@/components/ui/input";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { SkeletonCard } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { microToUsdInput, parseUsdToMicro } from "@/lib/api/money";
import { adminService } from "@/lib/services/admin";
import { adminErrorMessage, InlineStatus, useResource } from "./shared";

type MoneyKey = "daily" | "monthly" | PlanId | "trial";

function toForm(s: PlatformSettings): Record<MoneyKey, string> {
  return {
    daily: microToUsdInput(s.globalDailyCapMicro),
    monthly: microToUsdInput(s.globalMonthlyCapMicro),
    free: microToUsdInput(s.planMonthlyCapMicro.free),
    pro: microToUsdInput(s.planMonthlyCapMicro.pro),
    max: microToUsdInput(s.planMonthlyCapMicro.max),
    team: microToUsdInput(s.planMonthlyCapMicro.team),
    trial: microToUsdInput(s.trialCreditMicro),
  };
}

/** Spend caps in dollars (stored as micro-dollars) and the two kill switches. */
export function AdminSettings() {
  const { data, error, loading, reload } = useResource(adminService.getSettings);

  if (loading) return <SkeletonCard />;
  if (error || !data) {
    return <ErrorState title="Could not load settings" description={error ?? undefined} onRetry={() => void reload()} />;
  }
  // Keyed on the loaded values so a reload resets the form.
  return <SettingsForm key={JSON.stringify(data)} settings={data} onSaved={() => void reload()} />;
}

function SettingsForm({ settings, onSaved }: { settings: PlatformSettings; onSaved: () => void }) {
  const [form, setForm] = useState(() => toForm(settings));
  const [freeTokens, setFreeTokens] = useState(() => String(settings.freeTokensPerDay));
  const [busy, setBusy] = useState<"caps" | "switch" | null>(null);
  const [status, setStatus] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const [pending, setPending] = useState<{ key: "aiPaused" | "agentsPaused"; value: boolean } | null>(null);

  const set = (k: MoneyKey) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function saveCaps(e: FormEvent) {
    e.preventDefault();
    const parsed = Object.fromEntries(
      (Object.keys(form) as MoneyKey[]).map((k) => [k, parseUsdToMicro(form[k])]),
    ) as Record<MoneyKey, number | null>;
    const bad = (Object.keys(parsed) as MoneyKey[]).filter((k) => parsed[k] === null);
    if (bad.length > 0) {
      setStatus({ tone: "error", text: "Every cap must be a dollar amount of 0 or more." });
      return;
    }
    const v = parsed as Record<MoneyKey, number>;
    const freeTokensPerDay = Number(freeTokens.replace(/[,_\s]/g, ""));
    if (!Number.isInteger(freeTokensPerDay) || freeTokensPerDay < 0) {
      setStatus({ tone: "error", text: "Free tokens per day must be a whole number of 0 or more." });
      return;
    }
    if (v.daily > v.monthly) {
      setStatus({ tone: "error", text: "The daily cap cannot be higher than the monthly cap." });
      return;
    }
    const patch: UpdatePlatformSettingsRequest = {
      globalDailyCapMicro: v.daily,
      globalMonthlyCapMicro: v.monthly,
      planMonthlyCapMicro: { free: v.free, pro: v.pro, max: v.max, team: v.team },
      trialCreditMicro: v.trial,
      freeTokensPerDay,
    };
    setBusy("caps");
    setStatus(null);
    try {
      await adminService.updateSettings(patch);
      setStatus({ tone: "success", text: "Caps saved." });
      onSaved();
    } catch (err) {
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not save the caps.") });
    } finally {
      setBusy(null);
    }
  }

  async function applySwitch() {
    if (!pending) return;
    setBusy("switch");
    setStatus(null);
    try {
      await adminService.updateSettings({ [pending.key]: pending.value });
      setPending(null);
      onSaved();
    } catch (err) {
      setPending(null);
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not change the switch.") });
    } finally {
      setBusy(null);
    }
  }

  const switchCopy = {
    aiPaused: {
      on: { title: "Pause all platform AI?", body: "Every chat, agent and CLI call that uses LayerFlow's provider keys is refused until you resume. Users' own keys (BYOK) keep working.", cta: "Pause AI" },
      off: { title: "Resume platform AI?", body: "Managed calls start flowing again, within the spend caps.", cta: "Resume AI" },
    },
    agentsPaused: {
      on: { title: "Pause all agents?", body: "The worker skips every agent run and schedule until you resume. Runs already in progress finish.", cta: "Pause agents" },
      off: { title: "Resume agents?", body: "Scheduled agents start running again on their next tick.", cta: "Resume agents" },
    },
  } as const;
  const dialog = pending ? switchCopy[pending.key][pending.value ? "on" : "off"] : null;

  return (
    <div className="space-y-4">
      <Panel>
        <PanelHeader title="Kill switches" description="Stop spend in one click. Each change asks for confirmation." />
        <PanelBody className="divide-y divide-border p-0">
          {(
            [
              ["aiPaused", "Pause platform AI", "Refuse every call that uses platform keys."],
              ["agentsPaused", "Pause agents", "The worker skips all agent runs and schedules."],
            ] as const
          ).map(([key, label, hint]) => (
            <div key={key} className="flex items-center justify-between gap-4 px-5 py-4">
              <div>
                <p className="flex items-center gap-2 text-sm font-medium text-ink">
                  {label}
                  {settings[key] ? <Badge tone="red">paused</Badge> : <Badge tone="green">running</Badge>}
                </p>
                <p className="mt-0.5 text-xs text-muted">{hint}</p>
              </div>
              <Switch
                checked={settings[key]}
                disabled={busy !== null}
                label={label}
                onCheckedChange={(value) => setPending({ key, value })}
              />
            </div>
          ))}
          <div className="flex items-center justify-between gap-4 px-5 py-4">
            <div>
              <p className="text-sm font-medium text-ink">Require email verification</p>
              <p className="mt-0.5 text-xs text-muted">Read-only here — set in the server configuration.</p>
            </div>
            <Badge tone={settings.requireEmailVerification ? "green" : "amber"}>
              {settings.requireEmailVerification ? "on" : "off"}
            </Badge>
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader
          title="Spend caps"
          description="Dollars of managed (platform-key) spend. Users can lower their own budget but never raise it above their plan's cap."
        />
        <PanelBody>
          <form onSubmit={saveCaps} className="space-y-5" noValidate>
            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="mb-2 text-xs font-semibold uppercase tracking-widest text-faint">Global</legend>
              <Field label="Daily cap ($ per UTC day)" hint="All users together. 0 turns platform AI off.">
                <Input inputMode="decimal" value={form.daily} onChange={set("daily")} />
              </Field>
              <Field label="Monthly cap ($ per UTC month)" hint="All users together.">
                <Input inputMode="decimal" value={form.monthly} onChange={set("monthly")} />
              </Field>
            </fieldset>
            <fieldset className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <legend className="mb-2 text-xs font-semibold uppercase tracking-widest text-faint">Per workspace, per month</legend>
              {PLAN_IDS.map((plan) => (
                <Field
                  key={plan}
                  label={`${PLAN_LABELS[plan]} plan ($)`}
                  hint={PLAN_PRICES[plan] > 0 ? `Keep below the ${formatPlanPrice(plan)}/month price.` : undefined}
                >
                  <Input inputMode="decimal" value={form[plan]} onChange={set(plan)} />
                </Field>
              ))}
            </fieldset>
            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="mb-2 text-xs font-semibold uppercase tracking-widest text-faint">New accounts</legend>
              <Field label="Trial credit ($)" hint="One-time managed credit for a new verified account on the free plan.">
                <Input inputMode="decimal" value={form.trial} onChange={set("trial")} />
              </Field>
            </fieldset>
            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="mb-2 text-xs font-semibold uppercase tracking-widest text-faint">Free models (Ollama)</legend>
              <Field
                label="Free tokens per account, per day"
                hint="Input + output tokens on free (self-hosted Ollama) models. No dollar charge, any plan. 0 turns free models off."
              >
                <Input inputMode="numeric" value={freeTokens} onChange={(e) => setFreeTokens(e.target.value)} />
              </Field>
            </fieldset>
            <div className="flex items-center gap-3">
              <Button type="submit" size="sm" loading={busy === "caps"}>
                Save caps
              </Button>
              {status ? <InlineStatus tone={status.tone}>{status.text}</InlineStatus> : null}
            </div>
          </form>
        </PanelBody>
      </Panel>

      <ConfirmDialog
        open={pending !== null}
        title={dialog?.title ?? ""}
        confirmLabel={dialog?.cta}
        destructive={pending?.value === true}
        busy={busy === "switch"}
        onConfirm={() => void applySwitch()}
        onCancel={() => setPending(null)}
      >
        {dialog?.body}
      </ConfirmDialog>
    </div>
  );
}
