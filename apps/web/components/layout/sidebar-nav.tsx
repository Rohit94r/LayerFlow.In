"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ADMIN_NAV_ITEM, NAV_ITEMS, isNavItemActive } from "@/lib/config/navigation";
import { useIsAdmin } from "@/lib/hooks/use-is-admin";
import { cn } from "@/lib/utils";

/**
 * The navigation list. Rendered once on desktop (the sidebar) and once in the
 * mobile drawer — never both at the same time, because the sidebar is hidden
 * below `lg` and the drawer only exists below `lg`.
 *
 * `expanded` controls whether labels are visible (the desktop sidebar can be
 * collapsed to an icon rail); `onNavigate` lets the drawer close itself.
 */
export function SidebarNav({ expanded, onNavigate }: { expanded: boolean; onNavigate?: () => void }) {
  const pathname = usePathname() ?? "";
  const isAdmin = useIsAdmin();
  const items = isAdmin ? [...NAV_ITEMS, ADMIN_NAV_ITEM] : NAV_ITEMS;

  return (
    <nav className={cn("flex-1 overflow-y-auto py-3", expanded ? "px-3" : "px-2")} aria-label="Main">
      <ul className="space-y-0.5">
        {items.map((item) => {
          const active = isNavItemActive(item, pathname);
          return (
            <li key={item.href} className={cn(item === ADMIN_NAV_ITEM && "mt-3 border-t border-border pt-3")}>
              <Link
                href={item.href}
                title={expanded ? undefined : item.label}
                aria-current={active ? "page" : undefined}
                onClick={() => onNavigate?.()}
                className={cn(
                  "group relative flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium transition-colors duration-100",
                  active ? "bg-surface-2 text-ink" : "text-muted hover:bg-surface-2/60 hover:text-ink",
                )}
              >
                <item.icon
                  className={cn(
                    "h-[18px] w-[18px] shrink-0",
                    active ? "text-brand" : "text-muted group-hover:text-ink",
                  )}
                />
                <span className={cn("min-w-0 truncate", expanded ? "block" : "sr-only")}>{item.label}</span>
                {active ? (
                  <span className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-brand" />
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
