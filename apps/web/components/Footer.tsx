import Link from "next/link";

export default function Footer() {
  return (
    <footer className="relative overflow-hidden bg-[#18181b] px-6 pb-10 pt-32">
      {/* Short seam between the page background and the footer — a plain
          transition, not a tall shadow band. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-28"
        style={{
          background:
            "linear-gradient(180deg, var(--bg) 0%, rgba(246,244,238,0.9) 24%, rgba(246,244,238,0.52) 52%, rgba(24,24,27,0) 100%)",
        }}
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
              WebkitMaskImage: "linear-gradient(180deg, #0000 0%, #000 13%)",
              maskImage: "linear-gradient(180deg, #0000 0%, #000 13%)",
            }}
            loading="lazy"
          />
        </picture>
        <div
          className="absolute inset-0"
          style={{
            background:
              "linear-gradient(180deg, rgba(24,24,27,0.5) 0%, rgba(24,24,27,0.7) 38%, rgba(24,24,27,0.86) 100%)",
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
            <span className="foot-heading">
              Product
            </span>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/sign-in"
            >
              Web Workspace
            </Link>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/#terminal"
            >
              Terminal CLI
            </Link>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/#features"
            >
              Chat Rescue
            </Link>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/#how"
            >
              How it works
            </Link>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/#pricing"
            >
              Pricing
            </Link>
          </nav>

          {/* Column 2: Resources */}
          <nav className="flex flex-col gap-2.5">
            <span className="foot-heading">
              Resources
            </span>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/docs"
            >
              Documentation
            </Link>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/keys"
            >
              API Keys
            </Link>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/blog"
            >
              Blog
            </Link>
            <a
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="https://x.com/layerflow"
              target="_blank"
              rel="noopener noreferrer"
            >
              Twitter / X
            </a>
          </nav>

          {/* Column 3: Trust & Legal */}
          <nav className="flex flex-col gap-2.5">
            <span className="foot-heading">
              Security
            </span>
            <a
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="https://layerflow.dev/privacy"
            >
              Privacy Policy
            </a>
            <a
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="https://layerflow.dev/terms"
            >
              Terms of Service
            </a>
            <Link
              className="foot-link transition-colors duration-200 hover:text-orange-400 motion-reduce:transition-none"
              href="/docs"
            >
              BYOK Security Model
            </Link>
          </nav>
        </div>

        <div className="foot-meta mt-12 flex flex-col items-center gap-2 border-t border-white/10 pt-6 sm:flex-row sm:justify-between">
          <span>© 2026 LayerFlow. All rights reserved.</span>
          <span>Engineered for developers &amp; AI teams</span>
        </div>
      </div>
    </footer>
  );
}
