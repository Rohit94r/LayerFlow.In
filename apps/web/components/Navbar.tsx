import Link from "next/link";
import Logo from "./Logo";
import { Menu } from "@/components/ui/icons";
import { ButtonLink } from "@/components/marketing/Button";
import { Container } from "@/components/marketing/Section";

const LINKS = [
  { href: "/docs", label: "Docs" },
  { href: "/pricing", label: "Pricing" },
  { href: "/blog", label: "Blog" },
];

const linkClass =
  "rounded-md px-3 py-2 text-sm text-muted transition-colors hover:bg-surface-2 hover:text-ink";

export default function Navbar() {
  return (
    <header className="sticky top-0 z-50 border-b border-border bg-bg/85 backdrop-blur-md">
      <Container>
        <nav aria-label="Main" className="flex h-16 items-center gap-2">
          <Link href="/" aria-label="LayerFlow home" className="mr-4 flex items-center">
            <Logo />
          </Link>

          <div className="hidden items-center gap-1 sm:flex">
            {LINKS.map((l) => (
              <Link key={l.href} href={l.href} className={linkClass}>
                {l.label}
              </Link>
            ))}
          </div>

          <div className="ml-auto flex items-center gap-2">
            <Link href="/sign-in" className={`${linkClass} hidden sm:inline-flex`}>
              Sign in
            </Link>
            <ButtonLink href="/sign-up">Get started</ButtonLink>

            {/* Mobile menu: native <details>, so it works without client JS. */}
            <details className="relative sm:hidden">
              <summary
                aria-label="Open menu"
                className="flex h-9 w-9 items-center justify-center rounded-md text-ink hover:bg-surface-2"
              >
                <Menu size={20} />
              </summary>
              <div className="absolute right-0 top-11 flex w-48 flex-col rounded-xl border border-border bg-surface p-1.5 shadow-[var(--card-shadow)]">
                {[...LINKS, { href: "/sign-in", label: "Sign in" }].map((l) => (
                  <Link key={l.href} href={l.href} className={linkClass}>
                    {l.label}
                  </Link>
                ))}
              </div>
            </details>
          </div>
        </nav>
      </Container>
    </header>
  );
}
