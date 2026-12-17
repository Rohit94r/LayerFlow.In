// ─────────────────────────────────────────────────────────────
// Sidebar navigation — the eight places in the product spec
// (finalproduct.md §5.5): Overview, Projects, Chat, Terminal,
// Agents, Activity, Usage, Settings. Admin is added for operators.
//
// Everything else lives inside one of these: keys, models, MCP and
// devices are Settings tabs; billing is a Usage tab; jobs are part of
// Activity. Deferred surfaces (memory, files, search, team) keep their
// routes for existing links but are not in the navigation.
// ─────────────────────────────────────────────────────────────

import {
  LayoutGrid,
  FolderKanban,
  AiChat,
  TerminalSquare,
  Bot,
  History,
  BarChart3,
  Settings,
  Shield,
} from "@/components/ui/icons";
import type { LucideIcon } from "@/components/ui/icons";

export interface NavItem {
  href: string;
  label: string;
  description: string;
  icon: LucideIcon;
  /**
   * Other route prefixes that belong to this item, so the item stays
   * highlighted on its sub-pages (e.g. /billing is part of Usage).
   */
  match?: string[];
}

export const NAV_ITEMS: NavItem[] = [
  { href: "/home", label: "Overview", description: "What needs you now", icon: LayoutGrid },
  {
    href: "/workspace",
    label: "Projects",
    description: "Brief, chats, agents and CLI per project",
    icon: FolderKanban,
    match: ["/onboarding"],
  },
  { href: "/chat", label: "Chat", description: "Plan with any model", icon: AiChat },
  { href: "/terminal", label: "Terminal", description: "Connect the lf CLI", icon: TerminalSquare },
  { href: "/agents", label: "Agents", description: "Scheduled developer agents", icon: Bot },
  {
    href: "/history",
    label: "History",
    description: "Chat, terminal and agent history",
    icon: History,
    match: ["/jobs"],
  },
  {
    href: "/costs",
    label: "Usage",
    description: "Spend, limits and plan",
    icon: BarChart3,
    match: ["/billing"],
  },
  {
    href: "/settings",
    label: "Settings",
    description: "Profile, keys, models, integrations, devices",
    icon: Settings,
  },
];

/** Shown only when GET /api/admin/me says so. */
export const ADMIN_NAV_ITEM: NavItem = {
  href: "/admin",
  label: "Admin",
  description: "Providers, models, caps, users",
  icon: Shield,
};

function startsWithSegment(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** Whether a nav item is the current section for `pathname`. */
export function isNavItemActive(item: NavItem, pathname: string): boolean {
  return [item.href, ...(item.match ?? [])].some((p) => startsWithSegment(pathname, p));
}

/**
 * Routes whose page owns the whole content area: no shell padding and no
 * shell scroll. The page lays itself out at full height and scrolls inside.
 * Chat needs this so only its message list scrolls and the composer stays put.
 */
const FULL_BLEED_PREFIXES = ["/chat"];

export function isFullBleedRoute(pathname: string): boolean {
  return FULL_BLEED_PREFIXES.some((p) => startsWithSegment(pathname, p));
}

/** Tabs inside Settings. Each is a real route. */
export const SETTINGS_TABS = [
  { href: "/settings", label: "General" },
  { href: "/settings/keys", label: "Keys" },
  { href: "/settings/models", label: "Models" },
  { href: "/settings/integrations", label: "Integrations" },
  { href: "/settings/github", label: "GitHub" },
  { href: "/settings/devices", label: "Devices" },
] as const;

/** Tabs inside Usage. */
export const USAGE_TABS = [
  { href: "/costs", label: "Usage" },
  { href: "/billing", label: "Plan & billing" },
] as const;
