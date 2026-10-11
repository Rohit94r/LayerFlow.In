// ─────────────────────────────────────────────────────────────
// Sidebar navigation — the AI spend firewall surface. Every
// entry here sits on top of the gateway: models, keys, costs,
// usage history, and billing.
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
  Search,
} from "@/components/ui/icons";
import type { LucideIcon } from "@/components/ui/icons";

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
    ],
  },
  {
    label: "Connect",
    items: [
      { href: "/models", label: "Models", description: "Gateway models + BYOK", icon: Cpu },
      { href: "/keys", label: "Keys", description: "Gateway keys + provider keys", icon: KeyRound },
      { href: "/integrations/mcp", label: "MCP", description: "Spend tools for agents", icon: Zap },
    ],
  },
  {
    label: "Build",
    items: [
      { href: "/agents", label: "Agents", description: "Hire a digital worker", icon: Bot },
      { href: "/seo", label: "Competitor audit", description: "Measured SEO gap report", icon: Search },
      { href: "/pipelines", label: "Pipelines", description: "Run an agent pipeline", icon: Zap },
      { href: "/terminal", label: "Terminal", description: "AI terminal + remote commands", icon: TerminalSquare },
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
      { href: "/billing", label: "Billing", description: "Plan and invoices", icon: CreditCard },
      { href: "/settings", label: "Settings", description: "Workspace and profile", icon: Settings },
    ],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);
