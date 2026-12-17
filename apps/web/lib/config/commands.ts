// ─────────────────────────────────────────────────────────────
// Command palette registry — pages and actions for Cmd+K.
// ─────────────────────────────────────────────────────────────

import { REMOTE_TERMINAL_ENABLED } from "./flags";

export interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  keywords?: string[];
  href?: string;
  action?: "toggle-theme" | "copy-install" | "new-rescue";
}

export const COMMANDS: CommandItem[] = [
  { id: "home", label: "Overview", hint: "What needs you now", keywords: ["home", "dashboard"], href: "/home" },
  { id: "projects", label: "Projects", hint: "Brief, chats, agents and CLI", keywords: ["workspace", "project"], href: "/workspace" },
  { id: "chat", label: "Chat", hint: "Plan with any model", keywords: ["thread", "ask", "conversation"], href: "/chat" },
  {
    id: "terminal",
    label: "Terminal",
    hint: REMOTE_TERMINAL_ENABLED ? "Terminal and connected devices" : "Connect the lf CLI",
    keywords: ["cli", "lf", "device", "command"],
    href: "/terminal",
  },
  { id: "agents", label: "Agents", hint: "Scheduled developer agents", keywords: ["runs", "monitor", "automation"], href: "/agents" },
  { id: "activity", label: "History", hint: "Chat, terminal and agent history", keywords: ["jobs", "timeline", "history", "ledger", "prompts"], href: "/history" },
  { id: "usage", label: "Usage", hint: "Spend, budgets and limits", keywords: ["costs", "spend", "budget"], href: "/costs" },
  { id: "billing", label: "Plan & billing", hint: "Plan and invoices", keywords: ["plan", "invoice", "pay", "subscription"], href: "/billing" },
  { id: "settings", label: "Settings", hint: "Profile and preferences", keywords: ["profile", "preferences", "account"], href: "/settings" },
  { id: "keys", label: "Keys", hint: "Settings · gateway and provider keys", keywords: ["api", "gateway", "byok", "secret"], href: "/settings/keys" },
  { id: "models", label: "Models", hint: "Settings · models and BYOK", keywords: ["llm", "provider"], href: "/settings/models" },
  { id: "integrations", label: "Integrations", hint: "Settings · MCP servers", keywords: ["mcp", "tools"], href: "/settings/integrations" },
  { id: "devices", label: "Devices", hint: "Settings · approve a CLI sign-in", keywords: ["cli", "login", "device"], href: "/settings/devices" },
  { id: "search", label: "Search", hint: "Search chats, prompts and memory", keywords: ["find", "context"], href: "/search" },
  {
    id: "new-rescue",
    label: "Rescue a past chat",
    hint: "Paste a dead chat, continue here",
    keywords: ["rescue", "chat", "limit", "continue"],
    action: "new-rescue",
  },
  { id: "toggle-theme", label: "Toggle theme", hint: "Switch dark / light", action: "toggle-theme" },
  {
    id: "copy-install",
    label: "Copy install command",
    hint: "curl -fsSL https://layerflow.dev/install | bash",
    keywords: ["cli", "install"],
    action: "copy-install",
  },
];
