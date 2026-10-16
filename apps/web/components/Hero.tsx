"use client";

import { useState } from "react";

export default function Hero() {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText("curl -fsSL https://layerflow.dev/install | bash");
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <header className="hero-v2" id="top">
      <div className="hero-inner">
        <h1>
          Stop surprise AI bills. Cap spend per project in{" "}
          <span className="back">2 minutes.</span>
        </h1>

        <p className="hero-sub rv-now rv-d2">
          The AI spend firewall. Route every model call through one OpenAI-compatible gateway —
          your keys, hard budget caps, alerts at 50/80/100%, and usage history you can trust.
        </p>

        <div className="flex flex-col sm:flex-row items-center justify-center gap-3 mt-8 rv-now rv-d3">
          <a
            className="cta-pill cta-lg"
            href="/sign-in"
            style={{
              background: "var(--accent)",
              boxShadow: "0 4px 18px rgba(249, 115, 22, 0.4)",
            }}
          >
            Start Free <span className="arrow">→</span>
          </a>

          <button
            onClick={handleCopy}
            className="flex w-full max-w-full flex-wrap items-center justify-center gap-2 rounded-[var(--radius-pill)] border border-black/10 bg-white/80 px-4 py-3 text-stone-700 shadow-sm backdrop-blur transition-all hover:bg-white hover:shadow hover:border-orange-500/40 sm:w-auto sm:flex-nowrap sm:gap-2.5 sm:text-[13px]"
          >
            <span className="text-orange-500 font-bold">$</span>
            <span className="whitespace-nowrap font-mono text-[10px] sm:text-[13px]">
              curl -fsSL https://layerflow.dev/install | bash
            </span>
            <span className="rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold text-orange-700">
              {copied ? "Copied! ✓" : "Copy"}
            </span>
          </button>
        </div>
      </div>

      {/* Painting sits under the copy at its own aspect ratio, so it is never
          cropped or squashed — it looks the same at any width or zoom level. */}
      <div className="hero-art" aria-hidden="true">
        <picture>
          <source
            type="image/webp"
            srcSet="/art/hero-480.webp 480w, /art/hero-768.webp 768w, /art/hero-1024.webp 1024w, /art/hero-1440.webp 1440w, /art/hero-1916.webp 1916w"
            sizes="100vw"
          />
          <img
            src="/art/hero.jpg"
            alt=""
            width={1916}
            height={821}
            fetchPriority="high"
            decoding="async"
          />
        </picture>
      </div>
    </header>
  );
}