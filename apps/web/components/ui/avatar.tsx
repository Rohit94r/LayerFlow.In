import Image from "next/image";
import { cn } from "@/lib/utils";

/**
 * Derives up to two capital letters from a display name.
 *
 * Avatars used to be generated faces (DiceBear) hashed from the person's name.
 * A hash cannot know what anyone looks like, so it regularly produced a portrait
 * that did not match the person — "Rohit Jadhav" hashed to the `lorelei` style,
 * which is drawn as a woman. A monogram is always correct, needs no network
 * round trip, and is what the marketing testimonials already use.
 *
 * "Rohit Jadhav" -> "RJ", "Rohit" -> "RO", "" -> fallback.
 */
export function initialsFor(
  name: string | null | undefined,
  fallback = "LF",
): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return fallback;
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0].charAt(0)}${parts[parts.length - 1].charAt(0)}`.toUpperCase();
}

export function Avatar({
  src,
  initials,
  color = "#f59e0b",
  size = "md",
  className,
}: {
  src?: string;
  initials: string;
  color?: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const sizes = { sm: "h-7 w-7", md: "h-9 w-9", lg: "h-12 w-12" };
  if (src) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full ring-1 ring-black/10 dark:ring-white/10",
          sizes[size],
          className,
        )}
        aria-hidden
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt="" className="h-full w-full object-cover" />
      </span>
    );
  }
  const textSizes = { sm: "text-[10px]", md: "text-xs", lg: "text-sm" };
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full font-bold text-[#0e1416]",
        sizes[size],
        textSizes[size],
        className,
      )}
      style={{ background: `linear-gradient(135deg, ${color}, ${color}cc)` }}
      aria-hidden
    >
      {initials}
    </span>
  );
}

/**
 * The LayerFlow mark, used as the workspace switcher avatar in the sidebar.
 *
 * This used to be a gradient tile with a bare "L" in it, which read as an
 * unfinished placeholder. It now renders the real brand logo.
 */
export function LogoMark({ className }: { className?: string }) {
  return (
    <Image
      src="/logo.png"
      alt=""
      aria-hidden
      width={32}
      height={32}
      className={cn("shrink-0 rounded-md object-contain", className)}
    />
  );
}
