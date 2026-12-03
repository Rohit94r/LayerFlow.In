"use client";

import { usePathname } from "next/navigation";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { CommandMenu } from "@/components/layout/command-menu";
import { AuthGuard } from "@/components/auth/AuthGuard";
import { AuthProvider } from "@/lib/providers/auth-provider";
import { useCommandMenu } from "@/lib/hooks";
import { isFullBleedRoute } from "@/lib/config/navigation";
import { cn } from "@/lib/utils";

/**
 * The one dashboard frame: sidebar (lg+), topbar, and a single content area.
 *
 * Pages never render a frame of their own. Ordinary pages get the standard
 * padding and the content area scrolls; full-bleed routes (chat) get the whole
 * area at a fixed height and manage their own scrolling, so the page does not
 * have to guess the topbar height with `calc(100dvh - …)`.
 */
export default function AppShell({ children }: { children: React.ReactNode }) {
  const command = useCommandMenu();
  const pathname = usePathname() ?? "";
  const fullBleed = isFullBleedRoute(pathname);

  return (
    <AuthProvider>
      <AuthGuard>
        <div className="flex h-dvh overflow-hidden bg-bg text-ink">
          <Sidebar />
          <div className="flex min-w-0 flex-1 flex-col">
            <Topbar onOpenCommand={() => command.setOpen(true)} />
            <main
              id="main"
              className={cn("flex min-h-0 flex-1 flex-col", fullBleed ? "overflow-hidden" : "overflow-y-auto")}
            >
              {fullBleed ? (
                children
              ) : (
                <div className="mx-auto w-full max-w-6xl px-4 py-6 md:px-6 md:py-8 lg:px-8">{children}</div>
              )}
            </main>
          </div>
        </div>
        <CommandMenu open={command.open} onClose={() => command.setOpen(false)} />
      </AuthGuard>
    </AuthProvider>
  );
}
