"use client";

import { useState } from "react";
import { Copy, Check } from "@/components/ui/icons";

export function CodeBlock({ code, prompt = "$" }: { code: string; prompt?: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="flex items-center justify-between gap-3 bg-[#0a0e10] px-4 py-3">
      <code className="min-w-0 flex-1 truncate font-mono text-[13px] text-white/90">
        <span className="mr-2 select-none text-brand">{prompt}</span>
        {code}
      </code>
      <button
        type="button"
        onClick={copy}
        aria-label="Copy command"
        // The block is always dark, so this button opts out of the page palette
        // (text-faint/border-border are cream tokens and vanished against it).
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/15 text-white/55 transition-colors hover:border-white/30 hover:text-white"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}
