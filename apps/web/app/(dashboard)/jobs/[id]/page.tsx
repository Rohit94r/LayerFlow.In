import { notFound } from "next/navigation";
import { jobsService } from "@/lib/services/jobs";
import { JobLiveView } from "@/components/features/jobs/job-live-view";

export const metadata = { title: "Job — LayerFlow" };

/**
 * One job, live.
 *
 * The server component fetches the first frame so the page is useful with
 * JavaScript disabled and fast to paint; the client view takes over and polls
 * only while the job is actually doing something.
 */
export default async function JobDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  let timeline;
  try {
    timeline = await jobsService.timeline(id);
  } catch {
    notFound();
  }

  return <JobLiveView jobId={id} initialState={timeline.job.state} />;
}