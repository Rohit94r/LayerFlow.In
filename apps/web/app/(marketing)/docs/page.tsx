import type { Metadata } from "next";
import { ArrowRight } from "@/components/ui/icons";
import { ButtonLink } from "@/components/marketing/Button";
import { InstallCommand } from "@/components/marketing/InstallCommand";
import { PageHeader, Section, SectionHeader, cardClass } from "@/components/marketing/Section";
import { appConfig } from "@/lib/config/site";
import { cn } from "@/lib/utils";

export const metadata: Metadata = {
  title: "Docs",
  description:
    "Install the lf CLI, link a folder to a LayerFlow project, and work across chat, terminal and agents with shared project context.",
  alternates: { canonical: "/docs" },
  openGraph: { url: "/docs" },
};

const INSTALL = [
  { label: "macOS / Linux", command: appConfig.installCommand },
  { label: "macOS (Homebrew)", command: "brew install Rohit94r/tap/lf" },
  {
    label: "Windows (PowerShell)",
    command: 'powershell -ExecutionPolicy Bypass -c "irm https://layerflow.dev/install.ps1 | iex"',
  },
];

const QUICK_START = [
  {
    command: "lf login",
    what: "Sign in with a platform key from the dashboard (API Keys). Use lf login --browser for the device-code flow.",
  },
  {
    command: "lf link",
    what: "Link the current folder to a LayerFlow project. Or run lf init --brief \"…\" to create one and link it.",
  },
  {
    command: "lf",
    what: "Start the coding agent in the project folder. Each session loads the project brief and memory.",
  },
  {
    command: 'lf chat "add a --verbose flag to the CLI"',
    what: "Run a single request. Every edit shows its diff and every command asks for approval first.",
  },
  {
    command: 'lf chat -n "summarize the failing tests"',
    what: "Headless mode for scripts and CI. Writes and commands are refused unless you pass --yes.",
  },
];

const REFERENCE = [
  { command: "lf jobs", what: "Show the open agent job: state, budget and what is waiting on you." },
  { command: "lf approve", what: "Approve a step that is waiting on you and continue the run." },
  { command: 'lf reject --note "…"', what: "Reject a step. A note is required." },
  { command: "lf sync", what: "Force a push and pull of sessions for the linked project." },
  { command: "lf cost", what: "Show token and cost usage." },
  { command: "lf doctor", what: "Run local diagnostics." },
  { command: "lf logout", what: "Revoke the key on the server and delete it locally." },
];

export default function DocsPage() {
  return (
    <>
      <PageHeader
        eyebrow="Docs"
        title="Get started with LayerFlow"
        lede="Install the lf CLI, link a folder to a project, and the same context follows you between the browser, the terminal and agents."
      />

      <Section id="install" aria-labelledby="install-title">
        <SectionHeader
          id="install-title"
          title="Install the CLI"
          lede="Each installer downloads the prebuilt, checksum-verified lf binary for your OS and architecture."
        />
        <div className="mt-10 grid max-w-3xl gap-4">
          {INSTALL.map((i) => (
            <div key={i.label} className={cn(cardClass, "min-w-0 p-5")}>
              <p className="text-sm font-medium text-ink">{i.label}</p>
              <InstallCommand command={i.command} className="mt-3" />
            </div>
          ))}
        </div>
      </Section>

      <Section id="quick-start" aria-labelledby="quick-start-title">
        <SectionHeader
          id="quick-start-title"
          title="Quick start"
          lede="From a fresh install to the coding agent in your repository."
        />
        <ol className="mt-10 space-y-4">
          {QUICK_START.map((step, i) => (
            <li key={step.command} className={cn(cardClass, "grid gap-3 p-5 md:grid-cols-[2.5rem_minmax(0,1fr)_minmax(0,1fr)] md:items-center")}>
              <span className="font-mono text-sm text-faint">{String(i + 1).padStart(2, "0")}</span>
              <InstallCommand command={step.command} />
              <p className="text-[15px] leading-relaxed text-muted">{step.what}</p>
            </li>
          ))}
        </ol>
      </Section>

      <Section id="keys" aria-labelledby="keys-title">
        <SectionHeader
          id="keys-title"
          title="Keys and models"
          lede="Manage both kinds of key in the dashboard under API Keys."
        />
        <div className="mt-10 grid gap-6 md:grid-cols-2">
          <div className={cn(cardClass, "p-6")}>
            <h3 className="text-lg font-semibold text-ink">Platform keys</h3>
            <p className="mt-2 text-[15px] leading-relaxed text-muted">
              Keys that start with <code className="font-mono text-ink">lf_live_</code> are billed
              through your plan and are what the CLI signs in with. No provider account is needed;
              LayerFlow routes requests through its managed gateway.
            </p>
          </div>
          <div className={cn(cardClass, "p-6")}>
            <h3 className="text-lg font-semibold text-ink">Your own provider keys (optional)</h3>
            <p className="mt-2 text-[15px] leading-relaxed text-muted">
              Add OpenAI, Anthropic, Gemini or other provider keys to your workspace vault. They
              are encrypted at rest and preferred when configured, so you use your own quota.
            </p>
          </div>
        </div>
      </Section>

      <Section id="reference" aria-labelledby="reference-title">
        <SectionHeader id="reference-title" title="Command reference" />
        <div className="mt-10 overflow-x-auto rounded-xl border border-border">
          <table className="w-full text-left text-[15px]">
            <thead className="bg-bg-soft text-sm text-muted">
              <tr>
                <th scope="col" className="px-5 py-3 font-medium">Command</th>
                <th scope="col" className="px-5 py-3 font-medium">What it does</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {REFERENCE.map((r) => (
                <tr key={r.command}>
                  <td className="whitespace-nowrap px-5 py-3 align-top font-mono text-[13px] text-ink">
                    {r.command}
                  </td>
                  <td className="px-5 py-3 text-muted">{r.what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-12 flex flex-wrap gap-3">
          <ButtonLink href="/sign-up" size="lg">
            Get started <ArrowRight size={16} />
          </ButtonLink>
          <ButtonLink href="/pricing" variant="secondary" size="lg">
            See pricing
          </ButtonLink>
        </div>
      </Section>
    </>
  );
}
