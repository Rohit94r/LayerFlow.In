import { PageHeader } from "@/components/shared/page-header";
import { SectionTabs } from "@/components/shared/section-tabs";
import { SETTINGS_TABS } from "@/lib/config/navigation";

/**
 * Settings owns its header and tabs; the tab pages render content only, so
 * there is exactly one page title on screen.
 */
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <PageHeader title="Settings" description="Your account, keys, models, integrations and connected devices." />
        <SectionTabs tabs={SETTINGS_TABS} label="Settings sections" />
      </div>
      {children}
    </div>
  );
}
