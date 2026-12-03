import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADMIN_NAV_ITEM,
  NAV_ITEMS,
  SETTINGS_TABS,
  USAGE_TABS,
  isFullBleedRoute,
  isNavItemActive,
} from "./navigation";
import { COMMANDS } from "./commands";

const DASHBOARD_DIR = path.resolve(__dirname, "../../app/(dashboard)");

/** Every URL the dashboard serves, from its page.tsx files (route groups dropped). */
function dashboardRoutes(dir = DASHBOARD_DIR, prefix = ""): string[] {
  const routes: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      const segment = /^\(.*\)$/.test(entry) ? "" : `/${entry}`;
      routes.push(...dashboardRoutes(full, `${prefix}${segment}`));
    } else if (entry === "page.tsx") {
      routes.push(prefix || "/");
    }
  }
  return routes;
}

describe("sidebar navigation", () => {
  it("is the eight spec sections, in order", () => {
    expect(NAV_ITEMS.map((i) => i.label)).toEqual([
      "Overview",
      "Projects",
      "Chat",
      "Terminal",
      "Agents",
      "Activity",
      "Usage",
      "Settings",
    ]);
  });

  it("keeps deferred and merged pages out of the sidebar", () => {
    const hrefs = NAV_ITEMS.map((i) => i.href);
    for (const gone of ["/jobs", "/keys", "/models", "/files", "/memory", "/search", "/team", "/billing"]) {
      expect(hrefs).not.toContain(gone);
    }
  });

  it("links only to pages that exist (no dead links)", () => {
    const routes = new Set(dashboardRoutes());
    const links = [
      ...NAV_ITEMS.map((i) => i.href),
      ADMIN_NAV_ITEM.href,
      ...SETTINGS_TABS.map((t) => t.href),
      ...USAGE_TABS.map((t) => t.href),
      ...COMMANDS.flatMap((c) => (c.href ? [c.href] : [])),
    ];
    for (const href of links) {
      expect(routes, `${href} has no page`).toContain(href);
    }
  });

  it("highlights a section on its sub-pages, and only on real segments", () => {
    const item = (label: string) => NAV_ITEMS.find((i) => i.label === label)!;
    expect(isNavItemActive(item("Usage"), "/billing")).toBe(true);
    expect(isNavItemActive(item("Activity"), "/jobs/abc")).toBe(true);
    expect(isNavItemActive(item("Settings"), "/settings/keys")).toBe(true);
    expect(isNavItemActive(item("Chat"), "/chat/123")).toBe(true);
    expect(isNavItemActive(item("Overview"), "/home")).toBe(true);
    // A prefix that is not a whole segment is a different page.
    expect(isNavItemActive(item("Chat"), "/chatter")).toBe(false);
    expect(isNavItemActive(item("Overview"), "/chat")).toBe(false);
  });
});

describe("full-bleed routes", () => {
  it("are chat and nothing else", () => {
    expect(isFullBleedRoute("/chat")).toBe(true);
    expect(isFullBleedRoute("/chat/abc")).toBe(true);
    expect(isFullBleedRoute("/home")).toBe(false);
    expect(isFullBleedRoute("/settings/keys")).toBe(false);
  });
});
