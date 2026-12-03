"use client";

import { useRef } from "react";
import { ArrowUp, ChevronDown, Loader2, Save, Sparkles, Stop, Zap } from "@/components/ui/icons";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { PICKER_MODELS } from "./chat-models";

/**
 * The message box.
 *
 * Two things were wrong with the previous one, both visible on a phone:
 * a control row of six labelled items (`Auto (best available)`, `Auto-switch`
 * plus a switch, `Save`, `Improve`, send) that overflowed 390px and pushed the
 * send button off the edge, and full text labels on actions that are used a
 * handful of times per account. The row is now: model on the left, then send —
 * with the rest as icons that reveal their label once there is room for it.
 *
 * The textarea keeps `aria-label="Message"`; the placeholder disappears as soon
 * as anything is typed, and an input with no accessible name is an input a
 * screen reader cannot describe.
 */
export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  streaming,
  onOpenModel,
  onImprove,
  onSaveMemory,
  currentModel,
  disabled,
  improveBusy,
  saveBusy,
  autoSwitch,
  onToggleAutoSwitch,
}: {
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  /** Abort the reply being streamed; shown in place of Send while streaming. */
  onStop?: () => void;
  streaming?: boolean;
  onOpenModel: () => void;
  onImprove: () => void;
  onSaveMemory: () => void;
  currentModel: string | null;
  disabled?: boolean;
  improveBusy?: boolean;
  saveBusy?: boolean;
  autoSwitch: boolean;
  onToggleAutoSwitch: (v: boolean) => void;
}) {
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const current = PICKER_MODELS.find((m) => m.id === (currentModel ?? "auto"));
  const canSend = value.trim().length > 0 && !disabled;
  const canImprove = value.trim().length >= 10 && !disabled && !improveBusy;

  const submit = () => {
    if (!canSend) return;
    onSend();
  };

  return (
    <div
      className={cn(
        "rounded-2xl border border-border bg-surface transition-colors",
        "focus-within:border-border-strong",
        disabled && "opacity-90",
      )}
    >
      <textarea
        ref={areaRef}
        rows={1}
        value={value}
        disabled={disabled}
        aria-label="Message"
        onChange={(e) => {
          onChange(e.target.value);
          const el = areaRef.current;
          if (el) {
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "i") {
            e.preventDefault();
            if (canImprove) onImprove();
          }
        }}
        placeholder="Ask anything…"
        className="max-h-[200px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-[14.5px] leading-relaxed text-ink placeholder:text-faint focus:outline-none disabled:cursor-not-allowed"
      />

      <div className="flex items-center gap-1 px-2 pb-2 pt-1">
        <button
          type="button"
          onClick={onOpenModel}
          title="Choose the model for this chat"
          className="flex h-7 min-w-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-ink"
        >
          <span className="truncate">{current?.label ?? "Auto"}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-faint" />
        </button>

        {/* Auto-switch is a standing preference, not a per-message choice, so it
            reads as a status light rather than a fourth button competing with
            send. The switch stays: the setting is on the critical path when a
            key runs out mid-session. */}
        <span
          className="hidden h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium text-faint sm:flex"
          title="When a key runs out, continue on the next working model"
        >
          <Zap className={cn("h-3 w-3", autoSwitch && "text-brand")} />
          <span className="hidden md:inline">Auto-switch</span>
          <Switch
            checked={autoSwitch}
            onCheckedChange={onToggleAutoSwitch}
            label="Auto-switch models"
            className="scale-[0.7]"
          />
        </span>

        <span className="min-w-2 flex-1" />

        <button
          type="button"
          onClick={onSaveMemory}
          disabled={disabled || saveBusy}
          aria-label="Save to memory"
          title="Save the last reply as a permanent memory"
          className={cn(
            "flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium transition-colors",
            disabled
              ? "cursor-not-allowed text-faint/60"
              : "text-muted hover:bg-surface-2 hover:text-brand-2",
          )}
        >
          {saveBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          <span className="hidden md:inline">Save</span>
        </button>

        <button
          type="button"
          onClick={onImprove}
          disabled={!canImprove}
          aria-label="Improve prompt"
          title="Improve this prompt with AI (⌘I)"
          className={cn(
            "flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium transition-colors",
            canImprove ? "text-brand hover:bg-brand/10" : "cursor-not-allowed text-faint/60",
          )}
        >
          {improveBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Sparkles className="h-3.5 w-3.5" />
          )}
          <span className="hidden md:inline">Improve</span>
        </button>

        {streaming && onStop ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="Stop generating"
            title="Stop generating (keeps what has arrived)"
            className="ml-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-ink text-bg transition-all hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand active:scale-95"
          >
            <Stop className="h-4 w-4" />
          </button>
        ) : (
          <button
            type="button"
            onClick={submit}
            disabled={!canSend}
            aria-label="Send"
            className={cn(
              "ml-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition-all",
              canSend
                ? "bg-brand text-white hover:brightness-110 active:scale-95"
                : "bg-surface-2 text-faint",
            )}
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
}
