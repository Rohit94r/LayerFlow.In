"use client";

import { useState } from "react";
import { Check, Copy } from "@/components/ui/icons";
import { lfTaskCommands } from "@/components/features/chat/plan";

/** The terminal commands that pick up a task (shown, never run from the web). */
export function LfCommands({ taskId }: { taskId: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <div className="space-y-1.5">
      <p className="text-xs text-muted">Continue in your terminal, inside the project:</p>
      {lfTaskCommands(taskId).map((cmd) => (
        <div
          key={cmd}
          className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-2/60 px-3 py-1.5 font-mono text-[12.5px] text-ink"
        >
          <code className="truncate">{cmd}</code>
          <button
            type="button"
            aria-label={`Copy ${cmd}`}
            onClick={() => {
              void navigator.clipboard?.writeText(cmd).then(() => setCopied(cmd)).catch(() => undefined);
            }}
            className="shrink-0 rounded p-1 text-faint hover:text-ink"
          >
            {copied === cmd ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
        </div>
      ))}
    </div>
  );
}
