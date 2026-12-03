import { PageHeader } from "@/components/shared/page-header";
import { SectionTabs } from "@/components/shared/section-tabs";
import { USAGE_TABS } from "@/lib/config/navigation";

/**
 * Usage: spend (/costs) and plan & billing (/billing) under one header.
 * A route group, so both keep their URLs — /billing is the checkout return
 * address and is linked from emails and the pricing page.
 */
export default function UsageLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <PageHeader title="Usage" description="What your AI work costs, your limits, and your plan." />
        <SectionTabs tabs={USAGE_TABS} label="Usage sections" />
      </div>
      {children}
    </div>
  );
}
