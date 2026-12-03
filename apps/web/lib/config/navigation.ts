// ─────────────────────────────────────────────────────────────
// Sidebar navigation. Every page a user can reach should be here
// (or in an obvious place on a page linked from here); /files,
// /memory, /search, /workspace and /team used to be orphaned.
// ─────────────────────────────────────────────────────────────

import {
  LayoutGrid,
  AiChat,
  Bot,
  TerminalSquare,
  Cpu,
  History,
  BarChart3,
  KeyRound,
  CreditCard,
  Settings,
  Zap,
  Layers,
  FolderKanban,
  Brain,
  FileText,
  Search,
  Users,
  Shield,
} from "@/components/ui/icons";
import type { LucideIcon } from "@/components/ui/icons";
import { REMOTE_TERMINAL_ENABLED } from "@/lib/config/flags";

export interface NavItem {
  href: string;
  label: string;
  description: string;
  icon: LucideIcon;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    label: "Start",
    items: [
      { href: "/home", label: "Home", description: "Your work hub", icon: LayoutGrid },
      { href: "/chat", label: "Chat", description: "One thread, any model", icon: AiChat },
      { href: "/workspace", label: "Projects", description: "Brief, chats, agents and CLI in one place", icon: FolderKanban },
      { href: "/agents", label: "Agents", description: "Scheduled research and monitoring", icon: Bot },
      {
        href: "/terminal",
        label: REMOTE_TERMINAL_ENABLED ? "Terminal" : "CLI",
        description: REMOTE_TERMINAL_ENABLED ? "AI terminal + remote commands" : "Connect the lf CLI",
        icon: TerminalSquare,
      },
    ],
  },
  {
    label: "Library",
    items: [
      { href: "/memory", label: "Memory", description: "What your work has kept", icon: Brain },
      { href: "/files", label: "Files", description: "Uploaded context", icon: FileText },
      { href: "/search", label: "Search", description: "Search everything", icon: Search },
    ],
  },
  {
    label: "Connect",
    items: [
      { href: "/models", label: "Models", description: "Gateway models + BYOK", icon: Cpu },
      { href: "/keys", label: "Keys", description: "Gateway keys + provider keys", icon: KeyRound },
      { href: "/integrations/mcp", label: "MCP", description: "Tools for agents", icon: Zap },
    ],
  },
  {
    label: "Spend",
    items: [
      { href: "/jobs", label: "Jobs", description: "Every job, one timeline", icon: Layers },
      { href: "/costs", label: "Costs", description: "Spend, budgets and alerts", icon: BarChart3 },
      { href: "/history", label: "Usage History", description: "Request and usage history", icon: History },
    ],
  },
  {
    label: "Manage",
    items: [
      { href: "/team", label: "Team", description: "Members and invitations", icon: Users },
      { href: "/billing", label: "Billing", description: "Plan and invoices", icon: CreditCard },
      { href: "/settings", label: "Settings", description: "Workspace and profile", icon: Settings },
    ],
  },
];

/** Shown only when GET /api/admin/me says so. */
export const ADMIN_NAV_GROUP: NavGroup = {
  label: "Operator",
  items: [{ href: "/admin", label: "Admin", description: "Providers, models, caps, users", icon: Shield }],
};

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);
