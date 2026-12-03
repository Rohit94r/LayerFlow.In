/**
 * The project context an agent run sees (brief, memories, recent results),
 * as one ready-to-inject text block. Empty when there is nothing to add.
 */
export async function getProjectContextText(workspaceId: string, projectId: string): Promise<string> {
  // TODO(merge): delegate to services/context/project-context.ts buildProjectContextText
  void workspaceId;
  void projectId;
  return "";
}
