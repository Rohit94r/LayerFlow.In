import { buildProjectContextText } from "../context/project-context";

/**
 * The project context an agent run sees (brief, memories, recent results),
 * as one ready-to-inject text block. Empty when there is nothing to add or the
 * project is missing / belongs to another workspace.
 */
export async function getProjectContextText(workspaceId: string, projectId: string): Promise<string> {
  return buildProjectContextText(workspaceId, projectId);
}
