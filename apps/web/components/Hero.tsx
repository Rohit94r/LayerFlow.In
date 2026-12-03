import { ArrowRight } from "@/components/ui/icons";
import { ButtonLink } from "@/components/marketing/Button";
import { Container, Eyebrow } from "@/components/marketing/Section";
import { InstallCommand } from "@/components/marketing/InstallCommand";

/** Illustrative session: the plan made in chat continues in the terminal. */
const SESSION: { kind: "cmd" | "out" | "ok" | "dim"; text: string }[] = [
  { kind: "cmd", text: "lf link" },
  { kind: "ok", text: "Linked ~/code/invoice-api to project “invoice-api”" },
  { kind: "cmd", text: "lf chat \"implement the retry plan from this morning\"" },
  { kind: "dim", text: "Loaded project brief, 4 memories and the chat session “Webhook retries”" },
  { kind: "out", text: "Plan: add backoff to the webhook sender, then cover it with tests" },
  { kind: "out", text: "Edit src/webhooks/send.ts  (+38 −6)  — allow? [a/s/d]" },
  { kind: "cmd", text: "a" },
  { kind: "out", text: "Run pnpm test webhooks — allow? [a/s/d]" },
];

const tone = {
  cmd: "text-ink",
  out: "text-muted",
  ok: "text-mint",
  dim: "text-faint",
} as const;

export default function Hero() {
  return (
    <section className="pb-16 pt-16 sm:pb-24 sm:pt-24">
      <Container>
        <div className="mx-auto max-w-3xl text-center">
          <Eyebrow>Think. Build. Automate.</Eyebrow>
          <h1 className="mt-4 text-4xl font-semibold tracking-tight text-ink sm:text-5xl lg:text-6xl">
            A persistent AI development workspace
          </h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-muted">
            Plan in chat, build from your terminal, and hand recurring work to agents. All three
            share one project context, so you never re-explain your code. Start anywhere.
            Continue anywhere.
          </p>

          <div className="mt-10 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center">
            <ButtonLink href="/sign-up" size="lg">
              Get started <ArrowRight size={16} />
            </ButtonLink>
            <ButtonLink href="/docs#install" variant="secondary" size="lg">
              Install the CLI
            </ButtonLink>
          </div>
          <div className="mx-auto mt-6 flex max-w-md flex-col items-stretch gap-2">
            <InstallCommand />
            <p className="text-sm text-faint">macOS and Linux. Windows instructions are in the docs.</p>
          </div>
        </div>

        {/* Product illustration — a terminal session, not live data. */}
        <figure className="mx-auto mt-16 max-w-4xl overflow-hidden rounded-xl border border-border bg-bg-soft shadow-[var(--card-shadow)]">
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <span className="h-2.5 w-2.5 rounded-full bg-border-strong" />
            <span className="h-2.5 w-2.5 rounded-full bg-border-strong" />
            <span className="h-2.5 w-2.5 rounded-full bg-border-strong" />
            <span className="ml-2 font-mono text-xs text-faint">~/code/invoice-api</span>
          </div>
          <pre className="whitespace-pre-wrap p-5 font-mono text-[13px] leading-6 [overflow-wrap:anywhere] sm:p-6 sm:leading-7">
            {SESSION.map((line, i) => (
              <div key={i} className={tone[line.kind]}>
                {line.kind === "cmd" ? <span className="select-none text-brand">$ </span> : null}
                {line.kind === "ok" ? <span className="select-none">✓ </span> : null}
                {line.text}
              </div>
            ))}
          </pre>
          <figcaption className="sr-only">
            Example: the lf CLI picks up a plan made in LayerFlow chat and asks before every edit
            and command.
          </figcaption>
        </figure>
      </Container>
    </section>
  );
}
