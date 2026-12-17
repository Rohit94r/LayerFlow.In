import type { Metadata } from "next";
import { ArrowRight } from "@/components/ui/icons";
import { ButtonLink } from "@/components/marketing/Button";
import { InstallCommand } from "@/components/marketing/InstallCommand";
import { PageHeader, Section, SectionHeader, cardClass } from "@/components/marketing/Section";
import { appConfig } from "@/lib/config/site";
import { cn } from "@/lib/utils";

const DOCS_TITLE = "Docs: Install and Use the lf CLI";
const DOCS_DESCRIPTION =
  "Install the lf CLI on macOS, Linux or Windows, link a folder to a LayerFlow project, and work across chat, terminal and agents with shared project context.";

export const metadata: Metadata = {
  title: DOCS_TITLE,
  description: DOCS_DESCRIPTION,
  alternates: { canonical: "/docs" },
  openGraph: { url: "/docs" },
};

const INSTALL = [
  { label: "macOS / Linux", command: appConfig.installCommand },
  {
    label: "Windows (PowerShell)",
    command: 'powershell -ExecutionPolicy Bypass -c "irm https://layerflow.dev/install.ps1 | iex"',
  },
];

const QUICK_START = [
  {
    command: "lf",
    what: "Start the terminal agent in your project folder. It reads code, edits files and runs commands, asking before anything risky.",
  },
  {
    command: "/connect → LayerFlow",
    what: "Inside lf, connect your workspace: paste a platform key (lf_live_…) from Settings → API keys. Or run lf auth login layerflow.",
  },
  {
    command: "/models",
    what: "Pick a model. lf lists the models your LayerFlow workspace offers and starts on your workspace default.",
  },
  {
    command: 'lf run "add a --verbose flag to the CLI"',
    what: "Run a single request without the full-screen UI, for scripts and CI. Add --auto to approve tool use automatically.",
  },
  {
    command: "lf --continue",
    what: "Pick up your last session where you left off.",
  },
];

const REFERENCE = [
  { command: "lf models", what: "List the models available to you." },
  { command: "lf session", what: "List and manage sessions." },
  { command: "lf auth list", what: "Show connected accounts and keys." },
  { command: "lf auth logout", what: "Remove a saved key from this machine." },
  { command: "lf mcp", what: "Add and manage MCP servers." },
  { command: "lf stats", what: "Show token and cost usage." },
  { command: "lf upgrade", what: "Update lf (re-runs the installer)." },
  { command: "LAYERFLOW_API_KEY", what: "Environment variable alternative to /connect, for CI." },
];

const jsonLd = [
  {
    "@context": "https://schema.org",
    "@type": "Organization",
    "@id": "https://layerflow.dev/#org",
    name: "LayerFlow",
    url: "https://layerflow.dev",
    logo: "https://layerflow.dev/logo.png",
  },
  {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: DOCS_TITLE,
    description: DOCS_DESCRIPTION,
    url: "https://layerflow.dev/docs",
    mainEntityOfPage: "https://layerflow.dev/docs",
    image: "https://layerflow.dev/og.png",
    inLanguage: "en",
    author: { "@id": "https://layerflow.dev/#org" },
    publisher: { "@id": "https://layerflow.dev/#org" },
    // TODO: add datePublished and dateModified (ISO 8601) once the real dates for this page are known.
  },
];

export default function DocsPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <PageHeader
        eyebrow="Docs"
        title="Get started with LayerFlow"
        lede="Install lf, the LayerFlow terminal agent, connect your workspace, and use your workspace\u2019s models from any project folder."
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
