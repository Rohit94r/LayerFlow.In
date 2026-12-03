import { redirect } from "next/navigation";

type SearchParams = Record<string, string | string[] | undefined>;

/** Build `path?query` from a page's search params, keeping repeated keys. */
export function withSearchParams(path: string, params: SearchParams): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) value.forEach((v) => query.append(key, v));
    else if (value !== undefined) query.append(key, value);
  }
  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * A page that moved. Old links (bookmarks, emails, docs) land on the new home
 * with their query string intact instead of a 404.
 */
export function movedRoute(to: string) {
  return async function MovedRoute({ searchParams }: { searchParams: Promise<SearchParams> }) {
    redirect(withSearchParams(to, await searchParams));
  };
}
