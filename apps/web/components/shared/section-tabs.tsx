"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

/**
 * Route tabs under a section header (Settings, Usage). Each tab is a real
 * page, so the active one follows the URL and survives a reload.
 *
 * A tab whose href is the section root (e.g. `/settings`) is active only on
 * that exact path; the others also match their sub-paths.
 */
export function SectionTabs({
  tabs,
  label,
  className,
}: {
  tabs: ReadonlyArray<{ href: string; label: string }>;
  label: string;
  className?: string;
}) {
  const pathname = usePathname() ?? "";
  const root = tabs[0]?.href;

  return (
    <nav aria-label={label} className={cn("-mx-1 overflow-x-auto", className)}>
      <ul className="flex min-w-max gap-1 border-b border-border px-1">
        {tabs.map((tab) => {
          const active =
            tab.href === root ? pathname === tab.href : pathname === tab.href || pathname.startsWith(`${tab.href}/`);
          return (
            <li key={tab.href}>
              <Link
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "-mb-px inline-flex h-9 items-center border-b-2 px-3 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                  active ? "border-brand text-ink" : "border-transparent text-muted hover:text-ink",
                )}
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
