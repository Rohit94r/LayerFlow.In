"use client";

import { useEffect } from "react";
import { ErrorState } from "@/components/ui/error-state";
import { reportBug } from "@/lib/report-bug";

export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => reportBug(error), [error]);
  return (
    <div className="py-16">
      <ErrorState
        title="This view hit an error"
        description={error.message || "Something went wrong while loading this page. Try again."}
        onRetry={reset}
      />
    </div>
  );
}
