import { BLOG_TZ } from "@/content/blog/publish-schedule";

/**
 * "Dec 9, 2026 · 3:45 PM IST" for full timestamps (automation posts),
 * "Dec 9, 2026" for date-only values (hand-written posts).
 */
export function formatPublished(iso: string, month: "short" | "long" = "short"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hasTime = /T\d{2}:\d{2}/.test(iso);
  const date = d.toLocaleDateString("en-US", {
    month,
    day: "numeric",
    year: "numeric",
    ...(hasTime ? { timeZone: BLOG_TZ } : { timeZone: "UTC" }),
  });
  if (!hasTime) return date;
  const time = d.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: BLOG_TZ,
    timeZoneName: "short",
  });
  return `${date} · ${time.replace("GMT+5:30", "IST")}`;
}
