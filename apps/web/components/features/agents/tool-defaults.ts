/**
 * Tools a new agent starts with when nothing better is known.
 *
 * Deliberately read-only: cloud agents have no shell and no file tools (D1),
 * and `search` (a server-filesystem grep) was removed with them. Templates
 * override this with their own list, derived server-side from their
 * permissions.
 */
export const BASE_TOOLS = ["fetch_url"];