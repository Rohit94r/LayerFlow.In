import { PageHeader } from "@/components/marketing/Section";

/** Blog index header — same PageHeader as every other inner page. */
export default function BlogHero() {
  return (
    <div className="border-b border-border">
      <PageHeader
        eyebrow="Blog"
        title="Notes on building software with AI"
        lede="Practical guides on AI-assisted development, working with models from the terminal, and keeping costs predictable."
      />
    </div>
  );
}
