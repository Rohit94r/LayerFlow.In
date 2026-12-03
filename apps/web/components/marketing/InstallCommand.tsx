"use client";

import { useState } from "react";
import { Check, Copy } from "@/components/ui/icons";
import { appConfig } from "@/lib/config/site";
import { cn } from "@/lib/utils";

/**
 * The CLI install one-liner with a copy button. The command comes from
 * appConfig so the site, the dashboard and the command palette agree.
 */
export function InstallCommand({
  command = appConfig.installCommand,
  onSurface = false,
  className,
}: {
  command?: string;
  /** White fill, for use on a soft (grey) background. */
  onSurface?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard can be blocked (insecure context, permissions); the command
      // is still selectable text.
    }
  };

  return (
    <div
      className={cn(
        "flex min-h-11 w-full min-w-0 items-center gap-2 rounded-lg border border-border py-1.5 pl-3.5 pr-1.5 text-left",
        onSurface ? "bg-surface" : "bg-bg-soft",
        className,
      )}
    >
      <code className="min-w-0 flex-1 font-mono text-[13px] leading-6 text-ink [overflow-wrap:anywhere]">
        <span className="mr-2 select-none text-faint">$</span>
        {command}
      </code>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? "Copied" : "Copy install command"}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-ink"
      >
        {copied ? <Check size={16} className="text-mint" /> : <Copy size={16} />}
      </button>
    </div>
  );
}
