"use client";

/**
 * Top-up dialog — raise your workspace budget cap.
 *
 * This is the "top up" half of the two options shown when a usage limit is
 * reached (the other is "Upgrade plan"). It does NOT charge money: it lifts the
 * monthly budget cap you already control, so managed-model usage can continue
 * on your current plan. When paid credit packs are live (Dodo), this same
 * surface can offer a paid top-up; until then it is an honest, instant
 * self-service cap raise.
 */

import { useCallback, useEffect, useState } from "react";
import { Check, Loader2, Wallet } from "@/components/ui/icons";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { workspaceService } from "@/lib/services/workspace";
import { usdToMicro, microToUsd } from "@/lib/api/money";
import { cn } from "@/lib/utils";

/** Preset top-up amounts, in USD, added on top of the current monthly cap. */
const PRESETS = [5, 10, 25, 50];

export function TopUpDialog({
  open,
  onClose,
  currentLimitMicro,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  /** Current monthly budget cap in micro-dollars. */
  currentLimitMicro: number;
  onDone?: () => void;
}) {
  const [selected, setSelected] = useState<number>(PRESETS[1]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (open) {
      setError(null);
      setDone(false);
      setSelected(PRESETS[1]);
    }
  }, [open]);

  const currentUsd = microToUsd(currentLimitMicro);
  const newUsd = currentUsd + selected;

  const apply = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      await workspaceService.updateBudget({ monthlyLimitMicro: usdToMicro(newUsd) });
      setDone(true);
      onDone?.();
      setTimeout(onClose, 900);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not raise your budget.");
    } finally {
      setSaving(false);
    }
  }, [newUsd, onClose, onDone]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Top up your budget"
      description="Raise your monthly cap to keep using models on your current plan. No charge — you set the limit."
      className="max-w-md"
    >
      <div className="flex items-center justify-between rounded-xl border border-border bg-surface-2/40 px-3.5 py-2.5 text-xs">
        <span className="text-muted">Current monthly cap</span>
        <span className="font-semibold text-ink">${currentUsd.toFixed(2)}</span>
      </div>

      <div className="mt-4 grid grid-cols-4 gap-2">
        {PRESETS.map((amt) => (
          <button
            key={amt}
            type="button"
            onClick={() => setSelected(amt)}
            className={cn(
              "rounded-xl border px-2 py-3 text-sm font-semibold transition-colors",
              selected === amt
                ? "border-brand/40 bg-brand/10 text-brand"
                : "border-border bg-surface text-ink hover:border-border-strong",
            )}
          >
            +${amt}
          </button>
        ))}
      </div>

      <div className="mt-4 flex items-center justify-between rounded-xl border border-dashed border-border px-3.5 py-2.5 text-xs">
        <span className="text-muted">New monthly cap</span>
        <span className="font-semibold text-brand">${newUsd.toFixed(2)}</span>
      </div>

      {error ? <p className="mt-3 text-xs text-rose-400">{error}</p> : null}

      <div className="mt-5 flex justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" onClick={() => void apply()} disabled={saving || done} icon={done ? <Check className="h-3.5 w-3.5" /> : <Wallet className="h-3.5 w-3.5" />}>
          {done ? "Topped up" : saving ? "Saving…" : `Add $${selected}`}
        </Button>
      </div>

      {saving ? <Loader2 className="sr-only h-4 w-4 animate-spin" /> : null}
    </Modal>
  );
}
