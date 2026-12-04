import { redirect } from "next/navigation";
import { PageHeader } from "@/components/shared/page-header";
import { TeamManager } from "@/components/features/team/team-manager";
import { AcceptInvite } from "@/components/features/team/accept-invite";
import { teamService } from "@/lib/services/team";
import { teamFeatureEnabled } from "@/lib/config/server-flags";

/**
 * Team workspaces are deferred (PRODUCT-V1 §2). With FEATURE_TEAM off the
 * page redirects to Settings; an invite link (`/team?invite=…`) still
 * accepts the invitation so people already invited are not locked out.
 */
export default async function TeamPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!teamFeatureEnabled()) {
    const { invite } = await searchParams;
    if (typeof invite === "string" && invite) {
      return (
        <div className="space-y-6">
          <PageHeader title="Workspace invitation" description="Joining the workspace you were invited to." />
          <AcceptInvite token={invite} />
        </div>
      );
    }
    redirect("/settings");
  }

  const team = await teamService.get();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Team"
        description="Members, roles and invitations for your workspace."
      />
      <TeamManager role={team.role} members={team.members} invitations={team.invitations} />
    </div>
  );
}
