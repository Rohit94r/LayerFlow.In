"use client";

import Link from "next/link";
import { useCallback, useSyncExternalStore } from "react";
import { ChevronLeft, ChevronRight, LogOut } from "@/components/ui/icons";
import { Avatar, LogoMark, initialsFor } from "@/components/ui/avatar";
import { useSession, signOut } from "@/lib/auth-client";
import { cn } from "@/lib/utils";
import { SidebarNav } from "./sidebar-nav";

const STORAGE_KEY = "layerflow.sidebar";
const CHANGE_EVENT = "layerflow:sidebar";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "compact";
  } catch {
    // private mode / storage blocked
    return false;
  }
}

/**
 * Persisted "collapsed to icons" preference. useSyncExternalStore keeps it in
 * step across tabs (storage event) and within this tab (CHANGE_EVENT), with a
 * deterministic expanded default during SSR and hydration.
 */
function useCollapsed(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener("storage", onChange);
      window.addEventListener(CHANGE_EVENT, onChange);
      return () => {
        window.removeEventListener("storage", onChange);
        window.removeEventListener(CHANGE_EVENT, onChange);
      };
    },
    readCollapsed,
    () => false,
  );
}

/**
 * The desktop sidebar (lg and up). Below `lg` it is not rendered at all —
 * navigation there is the drawer behind the Topbar's menu button. Showing
 * both (an icon rail plus a drawer of the same links) was one of the ways the
 * dashboard ended up with two navigation layers on screen.
 */
export function Sidebar() {
  const session = useSession();
  const user = session.data?.user;
  const collapsed = useCollapsed();
  const expanded = !collapsed;

  const toggle = useCallback(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, expanded ? "compact" : "wide");
    } catch {
      // storage blocked — the choice still applies until reload
    }
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, [expanded]);

  return (
    <aside
      aria-label="Sidebar"
      className={cn(
        "hidden h-full shrink-0 flex-col border-r border-border bg-surface/40 lg:flex",
        expanded ? "w-60" : "w-16",
      )}
    >
      <div className="flex h-14 shrink-0 items-center border-b border-border px-3">
        <Link
          href="/home"
          className="flex min-w-0 items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-surface-2"
        >
          <LogoMark className="h-6 w-6 shrink-0" />
          <span className={cn("truncate text-[13px] font-semibold text-ink", expanded ? "block" : "sr-only")}>
            LayerFlow
          </span>
        </Link>
      </div>

      <SidebarNav expanded={expanded} />

      <div className="shrink-0 border-t border-border p-2">
        <div className={cn("flex items-center gap-2.5 rounded-xl px-2 py-2", !expanded && "justify-center")}>
          <Avatar initials={initialsFor(user?.name)} color="#f97316" size="sm" />
          {expanded ? (
            <>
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
            </>
          ) : null}
        </div>
        <button
          type="button"
          onClick={toggle}
          aria-label={expanded ? "Collapse sidebar" : "Expand sidebar"}
          title={expanded ? "Collapse sidebar" : "Expand sidebar"}
          className={cn(
            "mt-1 flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-[12px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-ink",
            !expanded && "justify-center",
          )}
        >
          {expanded ? <ChevronLeft className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
          {expanded ? <span className="truncate">Collapse</span> : null}
        </button>
      </div>
    </aside>
  );
}
