import { AiChat, Bot, Brain, Layers, TerminalSquare } from "@/components/ui/icons";
import type { LucideIcon } from "@/components/ui/icons";
import { Section, SectionHeader, cardClass, softCardClass } from "@/components/marketing/Section";
import { cn } from "@/lib/utils";

const SURFACES: { icon: LucideIcon; name: string; summary: string; points: string[] }[] = [
  {
    icon: AiChat,
    name: "Chat",
    summary: "Plan, reason and understand your codebase in the browser.",
    points: [
      "Sessions belong to a project, not a loose thread",
      "Decisions and tasks are saved to project memory",
      "Hand a plan to the terminal when you are ready to build",
    ],
  },
  {
    icon: TerminalSquare,
    name: "Terminal",
    summary: "Write, run, test and fix code with the lf CLI.",
    points: [
      "A coding agent that works inside your project folder",
      "Every edit shows a diff and every command asks first",
      "Sessions sync back to the project you linked",
    ],
  },
  {
    icon: Bot,
    name: "Agents",
    summary: "Delegate recurring developer work and review the results.",
    points: [
      "Run on demand or on a schedule against a project",
      "Steps that change code wait for your approval",
      "Approve from the browser or with lf approve",
    ],
  },
];

const FOUNDATION: { icon: LucideIcon; name: string; items: string }[] = [
  {
    icon: Brain,
    name: "Context engine",
    items: "Project memory · Repository knowledge · Sessions · Tasks · Decisions",
  },
  {
    icon: Layers,
    name: "Managed AI gateway",
    items: "Multiple models · One subscription · Usage limits · Secure access",
  },
];

export default function SurfacesSection() {
  return (
    <Section id="surfaces" aria-labelledby="surfaces-title">
      <SectionHeader
        id="surfaces-title"
        eyebrow="One workspace, three surfaces"
        title="Chat, Terminal and Agents on the same project"
        lede="Each surface does one job well. Because they read and write the same project context, work started in one continues in the next."
      />

      <div className="mt-12 grid gap-6 md:grid-cols-3">
        {SURFACES.map((s) => (
          <article key={s.name} className={cn(cardClass, "flex flex-col p-6")}>
            <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-surface-2 text-ink">
              <s.icon size={20} />
            </span>
            <h3 className="mt-5 text-lg font-semibold text-ink">{s.name}</h3>
            <p className="mt-2 text-[15px] leading-relaxed text-muted">{s.summary}</p>
            <ul className="mt-5 space-y-2.5 border-t border-border pt-5">
              {s.points.map((p) => (
                <li key={p} className="flex gap-2.5 text-sm leading-relaxed text-muted">
                  <span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-brand" />
                  {p}
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>

      <div className="mt-6 grid gap-6 md:grid-cols-2">
        {FOUNDATION.map((f) => (
          <div key={f.name} className={cn(softCardClass, "flex items-start gap-4 p-6")}>
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-ink">
              <f.icon size={20} />
            </span>
            <div>
              <h3 className="text-lg font-semibold text-ink">{f.name}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-muted">{f.items}</p>
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}
