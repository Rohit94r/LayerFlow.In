import { Skeleton } from "@/components/ui/skeleton";

/**
 * Route-level fallback, rendered inside the dashboard frame (never instead of
 * it). Deliberately shapeless — a header and one block — so it does not look
 * like a different page flashing before the real one.
 */
export default function DashboardLoading() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading">
      <div className="space-y-2">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-3 w-80 max-w-full" />
      </div>
      <Skeleton className="h-64 rounded-2xl" />
    </div>
  );
}
