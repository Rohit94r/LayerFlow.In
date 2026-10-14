import Link from "next/link";

export default function Footer() {
  return (
    <footer className="relative overflow-hidden bg-[#18181b] px-6 pb-10 pt-32">
      {/* Short seam between the page background and the footer — a plain
          transition, not a tall shadow band. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-20"
        style={{ background: "linear-gradient(180deg, var(--bg) 0%, rgba(24,24,27,0) 100%)" }}
      />

      {/* Dusk painting, anchored to the bottom at its own aspect ratio so it is
          never cropped or squashed. Only a light scrim over it for text contrast. */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0">
        <picture>
          <source
            type="image/webp"
            srcSet="/art/footer-480.webp 480w, /art/footer-768.webp 768w, /art/footer-1024.webp 1024w, /art/footer-1440.webp 1440w, /art/footer-1916.webp 1916w"
            sizes="100vw"
          />
          <img
            src="/art/footer.jpg"
            alt=""
            width={1916}
            height={821}
            className="block w-full h-auto"
            style={{
              WebkitMaskImage: "linear-gradient(180deg, #0000 0%, #000 30%)",
              maskImage: "linear-gradient(180deg, #0000 0%, #000 30%)",
            }}
            loading="lazy"
          />
        </picture>
        <div
          className="absolute inset-0"
          style={{
            background:
              "linear-gradient(180deg, rgba(24,24,27,0) 0%, rgba(24,24,27,0.72) 42%, rgba(24,24,27,0.88) 100%)",
          }}
        ></div>
      </div>

      <div className="relative z-[2] mx-auto w-full max-w-[960px]">
        <div
          aria-hidden="true"
          className="select-none text-center text-[clamp(52px,10vw,140px)] leading-none text-white"
          style={{
            fontFamily: "var(--font-display)",
            fontWeight: 900,
            letterSpacing: "-0.04em",
          }}
        >
          Layer<span className="text-orange-500">Flow</span>
        </div>

        <div className="mx-auto mt-12 grid max-w-[720px] grid-cols-2 gap-x-12 gap-y-10 text-center sm:grid-cols-3 sm:text-left">
          {/* Column 1: Product */}
          <nav className="flex flex-col gap-2.5">
            <span className="text-[11px] uppercase tracking-[0.09em] text-orange-400 font-semibold">
              Product
            </span>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/sign-in"
            >
              Web Workspace
            </a>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="#terminal"
            >
              Terminal CLI
            </a>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="#features"
            >
              Chat Rescue
            </a>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="#how"
            >
              How it works
            </a>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="#pricing"
            >
              Pricing
            </a>
          </nav>

          {/* Column 2: Resources */}
          <nav className="flex flex-col gap-2.5">
            <span className="text-[11px] uppercase tracking-[0.09em] text-orange-400 font-semibold">
              Resources
            </span>
            <Link
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/docs"
            >
              Documentation
            </Link>
            <Link
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/keys"
            >
              API Keys
            </Link>
            <Link
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/blog"
            >
              Blog
            </Link>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="https://x.com/layerflow"
              target="_blank"
              rel="noopener noreferrer"
            >
              Twitter / X
            </a>
          </nav>

          {/* Column 3: Trust & Legal */}
          <nav className="flex flex-col gap-2.5">
            <span className="text-[11px] uppercase tracking-[0.09em] text-orange-400 font-semibold">
              Security
            </span>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="https://layerflow.dev/privacy"
            >
              Privacy Policy
            </a>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="https://layerflow.dev/terms"
            >
              Terms of Service
            </a>
            <a
              className="text-[13px] text-white/85 no-underline transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/docs"
            >
              BYOK Security Model
            </a>
          </nav>
        </div>

        <div className="mt-12 flex flex-col items-center gap-2 border-t border-white/10 pt-6 text-[12px] text-white/60 sm:flex-row sm:justify-between">
          <span>© 2026 LayerFlow. All rights reserved.</span>
          <span>Engineered for developers &amp; AI teams</span>
        </div>
      </div>
    </footer>
  );
}
