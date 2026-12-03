"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { LogOut, Menu, X } from "@/components/ui/icons";
import { Avatar, LogoMark, initialsFor } from "@/components/ui/avatar";
import { useSession, signOut } from "@/lib/auth-client";
import { SidebarNav } from "./sidebar-nav";

/**
 * Navigation below `lg`: a menu button in the Topbar that opens a drawer with
 * the same list the desktop sidebar shows. The desktop sidebar is not
 * rendered below `lg`, so there is only ever one navigation on screen.
 *
 * Closes on link click, backdrop click, Escape and any route change.
 */
export function MobileNav() {
  const [open, setOpen] = useState(false);
  const session = useSession();
  const user = session.data?.user;
  const pathname = usePathname();
  const closeRef = useRef<HTMLButtonElement>(null);

  // Close when the route changes (e.g. a link inside a page, or back/forward).
  const [lastPath, setLastPath] = useState(pathname);
  if (pathname !== lastPath) {
    setLastPath(pathname);
    if (open) setOpen(false);
  }

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Open navigation"
        aria-expanded={open}
        aria-controls="mobile-nav"
        className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border text-muted transition-colors hover:bg-surface-2 hover:text-ink lg:hidden"
      >
        <Menu className="h-4 w-4" />
      </button>

      {/* Portalled to <body>: the Topbar has a backdrop blur, and a
          backdrop-filter ancestor makes `position: fixed` relative to that
          56px header instead of the viewport. The drawer rendered as a clipped
          strip over the page — a second, broken layer on top of the first. */}
      {open
        ? createPortal(
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
          <div
            className="absolute inset-0 bg-black/40 backdrop-blur-sm"
            onClick={() => setOpen(false)}
            role="presentation"
          />
          <div
            id="mobile-nav"
            className="absolute inset-y-0 left-0 flex w-[280px] max-w-[85vw] flex-col border-r border-border bg-bg shadow-2xl"
          >
            <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border px-3">
              <Link
                href="/home"
                onClick={() => setOpen(false)}
                className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-1.5"
              >
                <LogoMark className="h-6 w-6 shrink-0" />
                <span className="truncate text-[13px] font-semibold text-ink">LayerFlow</span>
              </Link>
              <button
                ref={closeRef}
                type="button"
                aria-label="Close navigation"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-surface-2 hover:text-ink"
                onClick={() => setOpen(false)}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <SidebarNav expanded onNavigate={() => setOpen(false)} />

            <div className="shrink-0 border-t border-border p-3">
              <div className="flex items-center gap-2.5 rounded-xl px-2 py-2">
                <Avatar initials={initialsFor(user?.name)} color="#f97316" size="sm" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold text-ink">{user?.name ?? "Signed in"}</p>
                  <p className="truncate text-[10px] text-faint">{user?.email ?? ""}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void signOut()}
                  aria-label="Sign out"
                  title="Sign out"
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-ink"
                >
                  <LogOut className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>,
            document.body,
          )
        : null}
    </>
  );
}
