import { cn } from "@/lib/utils";

/**
 * Layout primitives for every public page. One container width, one
 * horizontal gutter, one vertical rhythm, one heading scale — so sections
 * line up and space out the same way everywhere. Change spacing here, not in
 * individual sections.
 */

/** Max width + horizontal padding. */
export function Container({
  className,
  narrow = false,
  children,
}: {
  className?: string;
  /** Reading width for prose pages (docs, legal). */
  narrow?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "mx-auto w-full px-5 sm:px-8",
        narrow ? "max-w-3xl" : "max-w-6xl",
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * A page section: container + the shared vertical padding. Sections are
 * separated by a hairline rule instead of alternating background bands.
 */
export function Section({
  id,
  className,
  narrow,
  divider = true,
  children,
  "aria-labelledby": labelledBy,
}: {
  id?: string;
  className?: string;
  narrow?: boolean;
  /** Draw the hairline above the section. Off for the first section. */
  divider?: boolean;
  children: React.ReactNode;
  "aria-labelledby"?: string;
}) {
  return (
    <section
      id={id}
      aria-labelledby={labelledBy}
      className={cn("py-16 sm:py-24", divider && "border-t border-border", className)}
    >
      <Container narrow={narrow}>{children}</Container>
    </section>
  );
}

/** Small label above a heading. The only place the accent colour is text. */
export function Eyebrow({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn("text-sm font-medium text-brand", className)}>{children}</p>;
}

/** Section heading: eyebrow, h2 and a short lede. */
export function SectionHeader({
  id,
  eyebrow,
  title,
  lede,
  align = "left",
  className,
}: {
  /** Set on the h2 so the section can be aria-labelledby it. */
  id?: string;
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  lede?: React.ReactNode;
  align?: "left" | "center";
  className?: string;
}) {
  return (
    <div
      className={cn(
        "max-w-2xl",
        align === "center" && "mx-auto text-center",
        className,
      )}
    >
      {eyebrow ? <Eyebrow>{eyebrow}</Eyebrow> : null}
      <h2
        id={id}
        className={cn(
          "text-3xl font-semibold tracking-tight text-ink sm:text-4xl",
          eyebrow ? "mt-3" : undefined,
        )}
      >
        {title}
      </h2>
      {lede ? <p className="mt-4 text-lg leading-relaxed text-muted">{lede}</p> : null}
    </div>
  );
}

/** Top of every inner page (pricing, docs, about, blog, legal). */
export function PageHeader({
  eyebrow,
  title,
  lede,
  align = "center",
  children,
}: {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  lede?: React.ReactNode;
  align?: "left" | "center";
  /** Optional actions under the lede. */
  children?: React.ReactNode;
}) {
  return (
    <section className="pb-12 pt-16 sm:pb-16 sm:pt-24">
      <Container>
        <div className={cn("max-w-3xl", align === "center" && "mx-auto text-center")}>
          {eyebrow ? <Eyebrow>{eyebrow}</Eyebrow> : null}
          <h1
            className={cn(
              "text-4xl font-semibold tracking-tight text-ink sm:text-5xl",
              eyebrow ? "mt-3" : undefined,
            )}
          >
            {title}
          </h1>
          {lede ? (
            <p
              className={cn(
                "mt-5 text-lg leading-relaxed text-muted",
                align === "center" && "mx-auto max-w-2xl",
              )}
            >
              {lede}
            </p>
          ) : null}
          {children ? (
            <div
              className={cn(
                "mt-8 flex flex-wrap items-center gap-3",
                align === "center" && "justify-center",
              )}
            >
              {children}
            </div>
          ) : null}
        </div>
      </Container>
    </section>
  );
}

/** The one card style: white, hairline border, rounded-xl. */
export const cardClass = "rounded-xl border border-border bg-surface";
/** Same card on the soft neutral fill, for secondary blocks. */
export const softCardClass = "rounded-xl border border-border bg-bg-soft";
/** Same card, emphasised (the recommended plan). */
export const strongCardClass = "rounded-xl border border-ink bg-surface shadow-[var(--card-shadow)]";
