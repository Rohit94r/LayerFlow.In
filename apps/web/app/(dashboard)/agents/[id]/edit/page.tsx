import { notFound } from "next/navigation";
import type { AgentPermissionDefinition } from "@layerflow/contracts";
import { AgentForm } from "@/components/features/agents/agent-form";
import { agentsService } from "@/lib/services/agents";
import { modelService } from "@/lib/services/models";
import { workspaceService } from "@/lib/services/workspace";

/**
 * Edit an existing agent.
 *
 * This page did not exist. `agentsService.update` had no callers at all, so an
 * agent's name, model, tools and schedule were fixed at creation and could
 * never be changed — you could delete an agent and recreate it, losing its
 * runs, history and memory to change a single field.
 *
 * Reads onboarding defensively. `extraContext` was written by an older create
 * path as an arbitrary JSON object and nothing has ever validated its shape,
 * so it is read as `unknown` and only used when it is actually a string.
 */
function readString(record: unknown, key: string): string {
  if (!record || typeof record !== "object") return "";
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

export default async function EditAgentPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  const [agentRes, templateRes, toolRes, models, projects] = await Promise.all([
    agentsService.getServer(id).catch(() => null),
    agentsService.templatesServer().catch(() => null),
    agentsService.toolsServer().catch(() => null),
    modelService.listModels().catch(() => []),
    workspaceService.listProjects().catch(() => []),
  ]);

  const agent = agentRes?.agent;
  if (!agent) notFound();

  const permissions = Array.isArray(agent.onboarding?.permissions)
    ? (agent.onboarding.permissions as AgentPermissionDefinition[])
    : undefined;

  return (
    <AgentForm
      mode="edit"
      agentId={agent.id}
      projects={projects.map((p) => ({ id: p.id, name: p.name }))}
      templates={templateRes?.templates ?? []}
      tools={toolRes?.tools ?? []}
      models={models.map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        class: m.class,
      }))}
      initial={{
        name: agent.name,
        templateKey: agent.templateKey ?? "common_assistant",
        goal: agent.goal ?? "",
        context: readString(agent.onboarding, "extraContext"),
        modelId: agent.modelId ?? "",
        tools: agent.tools ?? [],
        cron: agent.scheduleCron ?? "0 9 * * *",
        timezone: agent.scheduleTz ?? "UTC",
        schedulingEnabled: agent.schedulingEnabled ?? false,
        projectId: agent.projectId ?? "",
        monitorUrls: agent.monitorUrls ?? [],
        permissions,
      }}
    />
  );
}