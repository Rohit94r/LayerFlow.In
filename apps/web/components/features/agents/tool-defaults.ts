/**
 * Tools a new agent starts with when nothing better is known.
 *
 * Deliberately read-only. Shell is absent because it can run arbitrary
 * commands, and the template picker should not be the path that quietly hands
 * out command execution — someone should have to choose it. Templates
 * override this with their own list, derived server-side from their
 * permissions.
 */
export const BASE_TOOLS = ["search", "fetch_url"];