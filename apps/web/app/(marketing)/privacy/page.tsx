import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy Policy — LayerFlow",
  description:
    "How LayerFlow handles your account, your API keys, and your data. Written for India's DPDP Act 2023.",
};

const SECTIONS: { heading: string; body: string[] }[] = [
  {
    heading: "1. The short version",
    body: [
      "We store the minimum needed to run a paid service. We never sell your data. We never train models on your prompts, and we never resell your model usage.",
      "Your AI provider API keys are encrypted before storage. You can run LayerFlow in a mode where your keys are never written to our servers at all.",
    ],
  },
  {
    heading: "2. Who we are",
    body: [
      "LayerFlow is operated by Rohit Jadhav and Suresh Patel, a team registered in India. For any question about this policy or your data, email rjdhav67@gmail.com.",
    ],
  },
  {
    heading: "3. What we collect",
    body: [
      "Account data — name, email address, and a hashed password if you use a password login. If you sign in with Google, we store your Google user ID and email only.",
      "Workspace data — the projects, chat sessions, prompts, agents and files you create inside your workspace.",
      "Billing data — your plan, subscription status, and transaction history. Card details are handled entirely by our payment processor (Dodo Payments) and never touch our servers.",
      "Usage data — which models you called, token counts, cost per request, and the project each request was attributed to. This is what makes budget enforcement and cost reporting possible.",
      "Technical data — IP address, request logs, and error traces, retained for security and debugging.",
    ],
  },
  {
    heading: "4. Your AI provider API keys",
    body: [
      "This is the most sensitive data we hold, so it gets the most specific treatment.",
      "Keys are encrypted at rest with AES-256-GCM. The encryption key used for your keys is held separately from the database that stores them, so a full database compromise does not decrypt any key.",
      "You can rotate your encryption key at any time. Rotation re-encrypts every stored key and records the event in an append-only audit log.",
      "Direct mode — if you enable it, your key is used in-flight to call the provider and is never written to our database or our logs. Use this mode if you would rather we never persisted your key at all.",
      "We never resell your model usage and never take a margin on it. You pay your provider directly; we bill you for LayerFlow only.",
      "Your keys are never used to train any model, ours or anyone else's.",
    ],
  },
  {
    heading: "5. What we do NOT do",
    body: [
      "We do not sell your data to anyone.",
      "We do not use your prompts or completions to train models.",
      "We do not share your API keys with third parties.",
      "We do not show advertising on LayerFlow.",
    ],
  },
  {
    heading: "6. Who we share data with",
    body: [
      "We share only what is necessary to operate the service, with the sub-processors below. They process data only on our instructions.",
      "Hosting — Hostinger, which provides the virtual private server that runs the LayerFlow web app, API, background workers and Redis cache and job queue.",
      "Database — Neon, which hosts our Postgres database. (Where the database runs on our own server instead, no third party holds it.)",
      "Sign-in — Google, only if you choose to sign in with Google.",
      "Payment processing — Dodo Payments handles checkout and all card data.",
      "Email delivery — Resend, or an SMTP email provider, sends transactional email such as verification, password reset and usage alerts.",
      "Model providers — when you use an AI feature, the prompt and the project context needed to answer it are sent to the provider that serves the model: OpenAI, Anthropic, Google (Gemini), DeepSeek, Groq, xAI, Moonshot (Kimi) or OpenRouter. If you add your own provider key, requests made with it go to that provider. Those providers have their own data policies, which we do not control.",
    ],
  },
  {
    heading: "7. Data retention",
    body: [
      "Account and workspace data — retained until you delete it or close your account.",
      "Audit logs — retained for the life of the workspace, because they are the evidence record. You can export them at any time.",
      "Request and usage logs — retained for 90 days by default, then aggregated or deleted.",
      "Technical and security logs — retained for 90 days.",
      "Deleted accounts are removed from active systems within 30 days and from backups within 90 days.",
    ],
  },
  {
    heading: "8. Your rights (DPDP Act 2023, India)",
    body: [
      "You have the right to access, correct, export, and delete your personal data, and to withdraw consent for processing.",
      "Access and export — email us and we will provide everything we hold about you, in a machine-readable format, within 30 days.",
      "Correction — you can edit most of your data directly in the app, or ask us.",
      "Deletion — email us. We will delete your account and associated data and confirm when it is done.",
      "Grievance redressal — you may complain to us first at rjdhav67@gmail.com. If unresolved, you may approach the Data Protection Board of India.",
      "We do not require you to contact us before approaching a regulator.",
    ],
  },
  {
    heading: "9. Security",
    body: [
      "Encryption — TLS in transit. AES-256-GCM at rest for stored API keys, with key separation and rotation support.",
      "Access control — workspace-scoped authorisation on every request. API keys and provider keys are shown only as a hint, never returned in full.",
      "Audit trail — append-only log of every security-relevant action, including key creation, use, and revocation.",
      "Budget enforcement — when our enforcement systems cannot be reached, we reject requests rather than letting them through unmeasured. This is deliberate: a failure to measure must not become unlimited spend.",
      "No system is perfect. If you discover a vulnerability, report it to rjdhav67@gmail.com and we will treat it as urgent.",
    ],
  },
  {
    heading: "10. Children",
    body: [
      "LayerFlow is a developer tool and is not directed at children under 18. We do not knowingly collect data from children. If you believe a child has provided us data, email us and we will delete it.",
    ],
  },
  {
    heading: "11. International transfers",
    body: [
      "Our infrastructure providers process data outside India, primarily in the United States and Europe. Where data leaves India, transfers are made under appropriate contractual safeguards.",
    ],
  },
  {
    heading: "12. Changes to this policy",
    body: [
      "If we make a material change, we will notify you by email and update the date at the top of this page. Continued use after a change means you accept the revised policy.",
    ],
  },
  {
    heading: "13. Contact",
    body: [
      "Rohit Jadhav — LayerFlow",
      "Email: rjdhav67@gmail.com",
      "Product: https://layerflow.dev",
    ],
  },
];

export default function PrivacyPage() {
  return (
    <div className="mx-auto max-w-3xl px-5 py-16 sm:px-8 sm:py-24">
      <h1 className="text-4xl font-semibold tracking-tight text-ink sm:text-5xl">
        Privacy Policy
      </h1>
      <p className="mt-3 text-sm text-muted">Last updated: 4 December 2026</p>

      <div className="mt-10 space-y-10">
        {SECTIONS.map((s) => (
          <section key={s.heading}>
            <h2 className="text-xl font-semibold tracking-tight text-ink">
              {s.heading}
            </h2>
            <div className="mt-3 space-y-3">
              {s.body.map((p, i) => (
                <p key={i} className="text-[15px] leading-relaxed text-muted">
                  {p}
                </p>
              ))}
            </div>
          </section>
        ))}
      </div>

      <div className="mt-14 border-t border-border pt-8">
        <Link href="/terms" className="text-sm font-medium text-brand hover:underline">
          Read our Terms of Service →
        </Link>
      </div>
    </div>
  );
}