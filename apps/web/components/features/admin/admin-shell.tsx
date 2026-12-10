"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Shield } from "@/components/ui/icons";
import { EmptyState } from "@/components/ui/empty-state";
import { SkeletonCard } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/shared/page-header";
import { useIsAdmin } from "@/lib/hooks/use-is-admin";
import { cn } from "@/lib/utils";

const TABS = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/analytics", label: "Analytics" },
  { href: "/admin/providers", label: "Providers" },
  { href: "/admin/models", label: "Models" },
  { href: "/admin/settings", label: "Settings" },
  { href: "/admin/users", label: "Users" },
  { href: "/admin/bugs", label: "Bugs" },
] as const;

/**
 * Frame for every /admin page: checks GET /api/admin/me, then renders the
 * section tabs. The API refuses every admin call for non-admins anyway; this
 * gate just avoids showing a page of errors.
 */
export function AdminShell({ children }: { children: ReactNode }) {
  const isAdmin = useIsAdmin();
  const pathname = usePathname();

  if (isAdmin === null) {
    return (
      <div className="space-y-4" aria-busy="true">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <EmptyState
        icon={<Shield className="h-5 w-5" />}
        title="Admins only"
        description="This area is for LayerFlow operators. Ask an admin if you need something changed."
      />
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Admin"
        description="Provider keys, the model catalog, spend caps and users — for everyone on this LayerFlow install."
      />
      <nav aria-label="Admin sections" className="flex flex-wrap gap-1 rounded-xl bg-surface-2 p-1">
        {TABS.map((tab) => {
          const active = tab.href === "/admin" ? pathname === "/admin" : pathname.startsWith(tab.href);
          return (
            <Link
              key={tab.href}
              href={tab.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                active ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink",
              )}
            >
              {tab.label}
            </Link>
          );
        })}
      </nav>
      {children}
    </div>
  );
}
