import Link from "next/link";
import type { ReactNode } from "react";
import { Wordmark } from "@/components/ui/logo";
import { ThemeToggle } from "@/components/ui/theme-toggle";

/**
 * Frame for the small auth pages (check email, verify, forgot / reset
 * password): logo, one centred card, a way back. Sign-in itself keeps its
 * larger two-column layout.
 */
export function AuthShell({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="relative flex min-h-screen flex-col bg-bg">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(68,237,188,0.06),_transparent_55%)]"
      />
      <header className="relative z-10 flex items-center justify-between px-6 py-5 lg:px-10">
        <Link href="/" aria-label="LayerFlow home">
          <Wordmark />
        </Link>
        <ThemeToggle />
      </header>
      <main className="relative z-10 flex flex-1 items-start justify-center px-6 pb-16 pt-[8vh]">
        <div className="w-full max-w-sm">
          <div className="rounded-2xl border border-border bg-surface p-8 shadow-[var(--card-shadow)]">
            <h1 className="text-center text-xl font-semibold tracking-tight text-ink">{title}</h1>
            {description ? (
              <div className="mt-2 text-center text-sm leading-relaxed text-muted">{description}</div>
            ) : null}
            <div className="mt-6">{children}</div>
          </div>
          <p className="mt-5 text-center text-sm text-muted">
            <Link href="/sign-in" className="text-brand hover:underline">
              Back to sign in
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}

/** Inline status line used by the auth pages. */
export function AuthMessage({ tone, children }: { tone: "error" | "info" | "success"; children: ReactNode }) {
  const styles = {
    error: "border-red-500/30 bg-red-500/10 text-red-500",
    info: "border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400",
    success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  }[tone];
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={`rounded-lg border px-3 py-2 text-sm ${styles}`}
    >
      {children}
    </p>
  );
}

/** Text input styled like the sign-in form's fields, with a visible label. */
export function AuthField({
  id,
  label,
  ...props
}: { id: string; label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted">
        {label}
      </label>
      <input
        id={id}
        {...props}
        className="w-full rounded-xl border border-border bg-bg/50 px-3 py-2.5 text-sm text-ink placeholder:text-faint transition focus:border-brand focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/30"
      />
    </div>
  );
}
