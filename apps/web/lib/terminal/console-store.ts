/**
 * Console history persistence.
 *
 * The terminal is used away from a desk — that is the whole premise. A phone
 * locks its screen, the browser is killed to reclaim memory, the user switches
 * apps and comes back, and everything typed since the last reload is gone.
 * That is not an edge case for this feature; it is the normal case.
 *
 * So the console is written to localStorage as it grows. Bounded on purpose:
 * localStorage is a shared ~5MB quota with the rest of the origin, and an
 * unbounded transcript of a long `tail -f` would evict other keys and then
 * throw on write, which is worse than forgetting.
 */

const KEY = "lf:terminal:console";
const MAX_LINES = 500;
const MAX_BYTES = 200_000;

export interface PersistedLine {
  kind: "prompt" | "output" | "system" | "error" | "success";
  text: string;
  at: number;
}

function available(): Storage | null {
  try {
    // Private browsing throws on access, not just on write.
    const store = window.localStorage;
    const probe = "__lf_probe__";
    store.setItem(probe, "1");
    store.removeItem(probe);
    return store;
  } catch {
    return null;
  }
}

export function loadConsole(): PersistedLine[] {
  const store = available();
  if (!store) return [];
  try {
    const raw = store.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Shape-check rather than trust: a stale key from an older build should
    // degrade to an empty console, not crash the page on render.
    return parsed.filter(
      (line): line is PersistedLine =>
        !!line &&
        typeof line === "object" &&
        typeof (line as PersistedLine).text === "string" &&
        typeof (line as PersistedLine).at === "number",
    );
  } catch {
    return [];
  }
}

export function saveConsole(lines: PersistedLine[]): void {
  const store = available();
  if (!store) return;

  // Trim oldest first: the recent end is what someone came back to read.
  let trimmed = lines.slice(-MAX_LINES);
  let payload = JSON.stringify(trimmed);

  while (payload.length > MAX_BYTES && trimmed.length > 1) {
    trimmed = trimmed.slice(Math.ceil(trimmed.length / 2));
    payload = JSON.stringify(trimmed);
  }

  try {
    store.setItem(KEY, payload);
  } catch {
    // Quota exceeded despite our own bound — almost always another key on the
    // origin. Drop ours and move on; losing scrollback beats a broken page.
    try {
      store.removeItem(KEY);
    } catch {
      /* nothing left to try */
    }
  }
}

export function clearConsoleStorage(): void {
  try {
    available()?.removeItem(KEY);
  } catch {
    /* best effort */
  }
}
