import { Section, SectionHeader, cardClass } from "@/components/marketing/Section";
import { cn } from "@/lib/utils";

const STEPS = [
  {
    name: "Plan",
    body: "Connect a project and talk through the change in chat. The plan, constraints and open questions are saved with the project.",
  },
  {
    name: "Build",
    body: "Run lf in the repo. The terminal agent starts from the same plan and project memory, then edits and runs commands with your approval.",
  },
  {
    name: "Verify",
    body: "Tests and checks run in your project. Every diff and command is shown before it happens, so you review the work, not a summary.",
  },
  {
    name: "Remember",
    body: "Decisions, results and what failed are written back to project memory, so the next session does not start from zero.",
  },
  {
    name: "Monitor",
    body: "Agent runs, sessions and usage are recorded per project. You can see what ran, what it changed and what it used.",
  },
  {
    name: "Improve",
    body: "Hand repeatable work to an agent, review its output and adjust. The project gets better context every time it is used.",
  },
];

export default function HowItWorks() {
  return (
    <Section id="how-it-works" aria-labelledby="how-title">
      <SectionHeader
        id="how-title"
        eyebrow="How it works"
        title="One loop for every change"
        lede="Plan → Build → Verify → Remember → Monitor → Improve. Each step leaves something behind for the next one."
      />

      <ol className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {STEPS.map((step, i) => (
          <li key={step.name} className={cn(cardClass, "p-6")}>
            <span className="font-mono text-sm text-faint">{String(i + 1).padStart(2, "0")}</span>
            <h3 className="mt-3 text-lg font-semibold text-ink">{step.name}</h3>
            <p className="mt-2 text-[15px] leading-relaxed text-muted">{step.body}</p>
          </li>
        ))}
      </ol>
    </Section>
  );
}
