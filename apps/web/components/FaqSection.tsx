import { Plus } from "@/components/ui/icons";
import { Section, SectionHeader } from "@/components/marketing/Section";
import { appConfig } from "@/lib/config/site";

export const FAQ: { q: string; a: string }[] = [
  {
    q: "What is LayerFlow?",
    a: "A persistent AI development workspace. You plan in the browser chat, build with the lf terminal CLI, and delegate recurring work to agents. All three read and write the same project context, so you can start in one place and continue in another.",
  },
  {
    q: "Who is it for?",
    a: "Independent developers, indie hackers, freelancers and small agencies who want one place for their AI-assisted work instead of re-explaining every project to a new chat.",
  },
  {
    q: "Do I need my own model API keys?",
    a: "No. LayerFlow gives you access to models through its managed gateway, with usage limits set by your plan. Bringing your own provider keys is optional.",
  },
  {
    q: "How does the terminal connect to my project?",
    a: "Install lf, run lf login, then lf link inside your repository. Sessions sync to that project, and each new session starts with its brief and memory. The agent asks before every edit and every command.",
  },
  {
    q: "What do agents do?",
    a: "Agents run developer tasks against a project, on demand or on a schedule. Steps that change code wait for your approval, which you can give in the browser or with lf approve.",
  },
  {
    q: "Is AI usage unlimited?",
    a: "No. Every plan has clear limits and you can see your usage at any time. When you reach a limit, requests stop instead of running up a bill.",
  },
  {
    q: "Is my code used to train models?",
    a: "No. We do not use your prompts, completions or code to train models, and we do not sell your data. See the privacy policy for details.",
  },
  {
    q: "Can I cancel at any time?",
    a: "Yes. Cancellation takes effect at the end of the current billing period and you keep access until then.",
  },
];

export default function FaqSection() {
  return (
    <Section id="faq" aria-labelledby="faq-title">
      <div className="grid gap-10 lg:grid-cols-[1fr_2fr] lg:gap-16">
        <SectionHeader
          id="faq-title"
          eyebrow="FAQ"
          title="Questions, answered"
          lede={
            <>
              Something missing? Email{" "}
              <a href={`mailto:${appConfig.supportEmail}`} className="text-brand hover:underline">
                {appConfig.supportEmail}
              </a>
              .
            </>
          }
        />
        <div className="divide-y divide-border border-y border-border">
          {FAQ.map((item) => (
            <details key={item.q} className="group">
              <summary className="flex items-center justify-between gap-6 py-5 text-left text-base font-medium text-ink">
                {item.q}
                <Plus
                  size={18}
                  aria-hidden="true"
                  className="faq-icon shrink-0 text-faint transition-transform"
                />
              </summary>
              <p className="pb-6 pr-10 text-[15px] leading-relaxed text-muted">{item.a}</p>
            </details>
          ))}
        </div>
      </div>
    </Section>
  );
}
