"use client";

import { useCallback, useLayoutEffect, useRef, type Ref } from "react";
import { ArrowUp, ChevronDown, ClipboardList, Loader2, Save, Sparkles, Stop, Zap } from "@/components/ui/icons";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { PICKER_MODELS } from "./chat-models";

/** Tallest the message box grows before it scrolls inside itself. */
const MAX_TEXTAREA_PX = 200;

/**
 * The message box, pinned under the message list.
 *
 * Its height depends only on its own text: it grows with what is typed (up
 * to 200px) and shrinks back the moment the text is cleared — including when
 * a message is sent, which used to leave it at its tall size until the next
 * keystroke. The textarea stays editable while a reply streams, so the next
 * message can be written; only Send is swapped for Stop.
 */
export function Composer({
  ref,
  value,
  onChange,
  onSend,
  onStop,
  streaming,
  sending,
  onOpenModel,
  onImprove,
  onSaveMemory,
  canSaveMemory,
  currentModel,
  disabled,
  improveBusy,
  saveBusy,
  autoSwitch,
  onToggleAutoSwitch,
  planMode = false,
  onTogglePlan,
}: {
  ref?: Ref<HTMLTextAreaElement>;
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  /** Abort the reply being streamed; shown in place of Send while streaming. */
  onStop: () => void;
  streaming: boolean;
  /** The chat is being created for its first message. */
  sending?: boolean;
  onOpenModel: () => void;
  onImprove: () => void;
  onSaveMemory: () => void;
  canSaveMemory: boolean;
  currentModel: string | null;
  /** Nothing can be typed or sent (the thread is loading or failed to load). */
  disabled?: boolean;
  improveBusy?: boolean;
  saveBusy?: boolean;
  autoSwitch: boolean;
  onToggleAutoSwitch: (v: boolean) => void;
  /** Plan mode: replies are structured plans that can become a task. */
  planMode?: boolean;
  /** Shown only for project chats (a task belongs to a project). */
  onTogglePlan?: (v: boolean) => void;
}) {
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const setRefs = useCallback(
    (el: HTMLTextAreaElement | null) => {
      areaRef.current = el;
      if (typeof ref === "function") ref(el);
      else if (ref) ref.current = el;
    },
    [ref],
  );

  // Size to content on every value change, before paint.
  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_PX)}px`;
  }, [value]);

  const current = PICKER_MODELS.find((m) => m.id === (currentModel ?? "auto"));
  const canSend = value.trim().length > 0 && !disabled && !streaming && !sending;
  const canImprove = value.trim().length >= 10 && !disabled && !improveBusy;
  const canSave = canSaveMemory && !disabled && !saveBusy;

  const submit = () => {
    if (canSend) onSend();
  };

  return (
    <div
      className={cn(
        "rounded-2xl border border-border bg-surface transition-colors focus-within:border-border-strong",
        disabled && "opacity-70",
      )}
    >
      <textarea
        ref={setRefs}
        rows={1}
        value={value}
        disabled={disabled}
        aria-label="Message"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "i") {
            e.preventDefault();
            if (canImprove) onImprove();
          }
        }}
        placeholder={streaming ? "Write your next message…" : planMode ? "Describe the change to plan…" : "Ask anything…"}
        className="block max-h-[200px] min-h-[44px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-[14.5px] leading-relaxed text-ink placeholder:text-faint focus:outline-none disabled:cursor-not-allowed"
      />

      <div className="flex h-11 items-center gap-1 px-2 pb-1">
        <button
          type="button"
          onClick={onOpenModel}
          title="Choose the model for this chat"
          className="flex h-7 min-w-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-ink"
        >
          <span className="truncate">{current?.label ?? "Auto"}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-faint" />
        </button>

        <span
          className="hidden h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium text-faint sm:flex"
          title="When a model is unavailable, continue on the next working one"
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

        {onTogglePlan ? (
          <button
            type="button"
            onClick={() => onTogglePlan(!planMode)}
            aria-pressed={planMode}
            title="Plan mode: get a structured plan you can turn into a task for the lf CLI"
            className={cn(
              "flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium transition-colors",
              planMode ? "bg-brand/10 text-brand" : "text-muted hover:bg-surface-2 hover:text-ink",
            )}
          >
            <ClipboardList className="h-3.5 w-3.5" />
            <span>Plan</span>
          </button>
        ) : null}

        <span className="min-w-2 flex-1" />

        <button
          type="button"
          onClick={onSaveMemory}
          disabled={!canSave}
          aria-label="Save to memory"
          title="Save the last reply as a memory"
          className={cn(
            "flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium transition-colors",
            canSave ? "text-muted hover:bg-surface-2 hover:text-brand-2" : "cursor-not-allowed text-faint/60",
          )}
        >
          {saveBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          <span className="hidden md:inline">Save</span>
        </button>

        <button
          type="button"
          onClick={onImprove}
          disabled={!canImprove}
          aria-label="Improve prompt"
          title="Improve this prompt (⌘I)"
          className={cn(
            "flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium transition-colors",
            canImprove ? "text-brand hover:bg-brand/10" : "cursor-not-allowed text-faint/60",
          )}
        >
          {improveBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          <span className="hidden md:inline">Improve</span>
        </button>

        {/* Send and Stop share one 32px slot, so swapping them moves nothing. */}
        {streaming ? (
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
              canSend ? "bg-brand text-white hover:brightness-110 active:scale-95" : "bg-surface-2 text-faint",
            )}
          >
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
          </button>
        )}
      </div>
    </div>
  );
}
