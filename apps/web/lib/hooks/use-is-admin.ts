"use client";

import { useEffect, useState } from "react";
import { adminService } from "@/lib/services/admin";

/** One request per page load, shared by the sidebar, mobile nav and /admin. */
let cached: boolean | null = null;
let inflight: Promise<boolean> | null = null;

function loadIsAdmin(): Promise<boolean> {
  inflight ??= adminService
    .me()
    .then((r) => {
      cached = r.isAdmin;
      return r.isAdmin;
    })
    .catch(() => {
      // Not cached: a transient failure must not hide the admin nav for the
      // rest of the session.
      inflight = null;
      return false;
    });
  return inflight;
}

/**
 * Whether the signed-in user is a platform admin (`GET /api/admin/me`).
 * `null` while unknown. The server enforces admin on every admin route;
 * this only decides what to show.
 */
export function useIsAdmin(): boolean | null {
  const [isAdmin, setIsAdmin] = useState<boolean | null>(cached);

  useEffect(() => {
    if (cached !== null) return;
    let alive = true;
    void loadIsAdmin().then((v) => {
      if (alive) setIsAdmin(v);
    });
    return () => {
      alive = false;
    };
  }, []);

  return isAdmin;
}
