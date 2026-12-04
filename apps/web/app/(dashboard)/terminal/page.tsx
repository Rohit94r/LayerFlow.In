import Link from "next/link";
import { Suspense } from "react";
import { WebTerminal } from "@/components/features/terminal/web-terminal";
import { RemoteControlPanel } from "@/components/features/terminal/remote-control-panel";
import { AlertTriangle } from "@/components/ui/icons";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { PageHeader } from "@/components/shared/page-header";
import { CliConnect } from "@/components/features/projects/cli-connect";
import { REMOTE_TERMINAL_ENABLED } from "@/lib/config/flags";
import { CliStatus } from "./cli-status";

/**
 * The terminal page.
 *
 * It used to stack six sections: a Web Terminal, a second chat-style REPL, a
 * remote-control panel, a four-tile stats strip, a sync-activity list and a
 * run-history list. Nothing about that ordering said what the page was for,
 * and the duplicate chat box actively contradicted the workflow — the
 * intended sequence is research in Chat, then write the change in Terminal,
 * and having chat reachable from both made it ambiguous which one you were in.
 *
 * What is here now, in the order the task gets done:
 *
 *   1. The terminal — Shell, Generate, Patches.
 *   2. Device setup, collapsed. Needed to connect a machine, not to work.
 *   3. Activity, for when something did not work and you need to see why.
 *
 * The stats strip is gone on purpose. Two of its four tiles were "Chat
 * sessions" and "Providers ready", which are not facts about a terminal; the
 * other two were counts of lists that are already on screen.
 *
 * `useSearchParams` requires a Suspense boundary during static rendering, so
 * the terminal is wrapped rather than the page being forced dynamic.
 */
export default function TerminalPage() {
  if (!REMOTE_TERMINAL_ENABLED) return <CliPage />;
  return (
    <div className="space-y-5">
      <section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-4 p-5 md:p-6">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-orange-500/10 text-brand">
              <span className="text-lg font-mono leading-none">›_</span>
            </span>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-ink">
                Terminal
              </h1>
              <p className="mt-0.5 text-xs text-muted">
                Run commands, generate changes from your real code, and apply
                them — from any browser, on any device you have connected.
              </p>
            </div>
          </div>
          <nav className="flex items-center gap-1.5 text-xs">
            <Link
              href="/chat"
              className="rounded-lg border border-border px-3 py-1.5 font-medium text-ink transition hover:border-brand/50 hover:text-brand"
            >
              ← Back to chat
            </Link>
            <Link
              href="/settings/keys"
              className="rounded-lg border border-border px-3 py-1.5 text-muted transition hover:border-brand/50 hover:text-brand"
            >
              API keys
            </Link>
          </nav>
        </div>
      </section>

      <Suspense
        fallback={
          <div className="flex items-center justify-center rounded-2xl border border-border bg-surface py-16 text-xs text-muted">
            Loading terminal…
          </div>
        }
      >
        <WebTerminal />
      </Suspense>

      {/* Device setup. Necessary once per machine, noise every time after. */}
      <details className="group rounded-2xl border border-border bg-surface">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-4 md:p-5">
          <span className="text-sm font-semibold text-ink">
            Connect a machine
          </span>
          <span className="text-[11px] text-muted transition group-open:hidden">
            Run commands on your own laptop or server
          </span>
          <span className="hidden text-[11px] text-brand group-open:inline">
            Hide
          </span>
        </summary>
        <div className="border-t border-border p-4 md:p-5">
          <RemoteControlPanel />
        </div>
      </details>

      <details className="group rounded-2xl border border-border bg-surface">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-4 md:p-5">
          <span className="inline-flex items-center gap-2 text-sm font-semibold text-ink">
            <AlertTriangle className="h-3.5 w-3.5 text-faint" />
            Something not working?
          </span>
          <span className="text-[11px] text-muted transition group-open:hidden">
            Sync activity and recent runs
          </span>
          <span className="hidden text-[11px] text-brand group-open:inline">
            Hide
          </span>
        </summary>
        <TerminalActivity />
      </details>
    </div>
  );
}

/** Lazy — only rendered when the troubleshooting section is opened. */
async function TerminalActivity() {
  const { TerminalRunLog } = await import(
    "@/components/features/terminal/terminal-run-log"
  );
  return <TerminalRunLog />;
}

/**
 * With the remote terminal off (NEXT_PUBLIC_REMOTE_TERMINAL_ENABLED is not
 * "true"), this route is where the lf CLI is set up instead, plus what the CLI
 * has really done: linked devices (last seen, never "connected"), recent CLI
 * sessions and the tasks offered to or running in a terminal.
 */
function CliPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        title="Terminal"
        description="Code from your own terminal with the lf CLI, LayerFlow models and your project's brief. CLI sessions show up on the project page next to your chats."
      />
      <CliStatus />
      <Panel className="max-w-3xl">
        <PanelHeader
          title="Connect the CLI"
          description={
            <>
              To link a repo to a project, open it from{" "}
              <Link href="/workspace" className="text-brand underline-offset-2 hover:underline">
                Projects
              </Link>{" "}
              and use its project id.
            </>
          }
        />
        <PanelBody>
          <CliConnect />
        </PanelBody>
      </Panel>
    </div>
  );
}
