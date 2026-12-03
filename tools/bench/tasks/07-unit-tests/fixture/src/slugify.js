/** URL slug: lowercase ASCII words joined by single hyphens, at most 60 chars. */
export function slugify(input) {
  return String(input)
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
}
