/**
 * Decorative spot illustrations, used as fallback cover art for blog posts.
 *
 * The DiceBear person-avatar generators used to live here too. They were removed
 * on purpose: hashing a name into a random face cannot reflect the real person,
 * and it produced mismatched portraits — "Rohit Jadhav" hashed to the `lorelei`
 * style, which is drawn as a woman. People are now rendered as monograms via
 * `initialsFor` in `components/ui/avatar.tsx`.
 */

function hashCode(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash;
}

const SLUG_DOODLES = [
  "ballet", "bikini", "chilling", "clumsy", "coffee", "dancing",
  "dog-jump", "float", "groovy", "ice-cream", "jumping", "laying",
  "loving", "meditating", "moshing", "petting", "plant", "reading-side",
  "reading", "roller-skating", "rolling", "running", "selfie",
  "sitting-reading", "sitting", "sleek", "strolling", "swinging",
  "unboxing", "zombieing",
] as const;

export function doodleForSlug(slug: string): string {
  const name = SLUG_DOODLES[hashCode(slug) % SLUG_DOODLES.length];
  return `/images/doodles/${name}.svg`;
}
