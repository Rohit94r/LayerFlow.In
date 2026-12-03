import { ProjectContextView } from "@/components/features/projects/project-context";

/** A project: brief, chats (web + CLI), agents, runs and month usage. */
export default async function ProjectDetailPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  return <ProjectContextView projectId={projectId} />;
}
