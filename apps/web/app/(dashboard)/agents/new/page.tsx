import { AgentForm } from "@/components/features/agents/agent-form";
import { agentsService } from "@/lib/services/agents";
import { modelService } from "@/lib/services/models";
import { BASE_TOOLS } from "@/components/features/agents/tool-defaults";
import { workspaceService } from "@/lib/services/workspace";

/**
 * The agent builder.
 *
 * A server component that loads everything the form needs and hands it to a
 * client component. It used to fetch templates from the browser on mount,
 * which meant the page rendered an empty grid with a spinner and then filled
 * in — and every field was a guess until that round trip finished. The
 * catalog is three small reads; doing them here means the form is correct on
 * first paint.
 *
 * Each read is independently caught. A missing model catalog should degrade to
 * the automatic option, not blank the page — someone can still create a working
 * agent without it.
 */
export default async function NewAgentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const goal = typeof params.goal === "string" ? params.goal : "";
  const requested =
    typeof params.template === "string" ? params.template : "common_assistant";

  const projectId = typeof params.projectId === "string" ? params.projectId : null;

  const [templateRes, toolRes, models, project, projects] = await Promise.all([
    agentsService.templatesServer().catch(() => null),
    agentsService.toolsServer().catch(() => null),
    modelService.listModels().catch(() => []),
    // ?projectId= from the project page: attach the new agent to it. An
    // unknown or foreign id resolves to null and the agent stays unattached.
    projectId ? workspaceService.getProject(projectId).catch(() => null) : Promise.resolve(null),
    workspaceService.listProjects().catch(() => []),
  ]);

  const templates = templateRes?.templates ?? [];
  const tools = toolRes?.tools ?? [];

  // An unknown ?template= must not leave the form pointing at a key that does
  // not exist — the template picker would show nothing selected and the saved
  // agent would carry a templateKey the API may not accept.
  const templateKey = templates.some((t) => t.key === requested)
    ? requested
    : "common_assistant";

  return (
    <AgentForm
      mode="create"
      defaultTemplateKey={templateKey}
      project={project ? { id: project.id, name: project.name } : null}
      projects={projects.map((p) => ({ id: p.id, name: p.name }))}
      templates={templates}
      tools={tools}
      models={models.map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        class: m.class,
      }))}
      initial={{
        goal,
        tools: BASE_TOOLS,
      }}
    />
  );
}