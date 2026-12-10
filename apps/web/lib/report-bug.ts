/** Fire-and-forget crash report to the admin bug log. Never throws. */
export function reportBug(error: Error & { digest?: string }): void {
  try {
    const base = process.env.NEXT_PUBLIC_API_URL?.trim() ?? "";
    void fetch(`${base}/api/telemetry/bug`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({
        source: "web",
        message: error.message || "web error",
        stack: error.stack,
        url: typeof window !== "undefined" ? window.location.pathname : undefined,
      }),
    }).catch(() => undefined);
  } catch {
    // reporting must never cause another error
  }
}
