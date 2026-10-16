import type { ChatSession } from "@layerflow/contracts";

/**
 * Date bucketing for the chat list.
 *
 * Split out of the component and given an explicit `now` for two reasons:
 * a "use client" module cannot be imported into a unit test, and a function
 * that reads the clock cannot be tested at the boundaries that matter — which
 * here are exactly the ones, since they are midnight crossings.
 *
 * The rules that matter are the awkward ones. A chat from 23:50 last night is
 * "Yesterday" even though it is twenty minutes old; a chat from four days ago
 * is "Previous 7 days" and not "Yesterday"; and a session created a minute ago
 * with no messages must not fall into "Earlier", because that reads as a
 * broken sort rather than a new conversation.
 */

const BUCKETS = [
  { label: "Today", withinDays: 1 },
  { label: "Yesterday", withinDays: 2 },
  { label: "Previous 7 days", withinDays: 7 },
  { label: "Previous 30 days", withinDays: 30 },
] as const;

export interface SessionGroup {
  label: string;
  sessions: ChatSession[];
}

const DAY_MS = 86_400_000;

/** Midnight today, in the viewer's local time. */
function startOfToday(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/** Local midnight of the given date. */
function midnightOf(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Which bucket a session belongs to. */
function bucketFor(session: ChatSession, midnight: number): string {
  // A session with no activity yet is dated by its creation, not filed as
  // ancient — it was just made.
  const raw = session.lastMessageAt ?? session.createdAt;
  const stamp = new Date(raw);
  if (!Number.isFinite(stamp.getTime())) return "Earlier";

  // Count *calendar* days between midnights, not elapsed hours.
  //
  // Elapsed time is the obvious thing to write and it is wrong: a chat from
  // 23:50 last night is ten minutes old, so an elapsed-day count puts it in
  // "Today" — and then it is nowhere to be found, because everyone looking for
  // last night's work looks under Yesterday.
  const ageDays = Math.round((midnight - midnightOf(stamp)) / DAY_MS);

  for (const bucket of BUCKETS) {
    if (ageDays < bucket.withinDays) return bucket.label;
  }
  return "Earlier";
}

/**
 * Group newest-bucket-first, omitting buckets with nothing in them.
 *
 * Empty headers are not free: a stack of "Today / Yesterday / Previous 7
 * days" where two are empty makes the list feel emptier than it is and pushes
 * the content you want further down.
 */
export function groupSessionsByDate(
  sessions: ChatSession[],
  now: Date = new Date(),
): SessionGroup[] {
  const midnight = startOfToday(now);
  const buckets = new Map<string, ChatSession[]>();

  for (const session of sessions) {
    const label = bucketFor(session, midnight);
    const list = buckets.get(label);
    if (list) list.push(session);
    else buckets.set(label, [session]);
  }

  const out: SessionGroup[] = [];
  // BUCKETS is newest-first, so iterating it preserves the wanted order.
  for (const bucket of BUCKETS) {
    const items = buckets.get(bucket.label);
    if (items && items.length > 0) out.push({ label: bucket.label, sessions: items });
  }
  const earlier = buckets.get("Earlier");
  if (earlier && earlier.length > 0) out.push({ label: "Earlier", sessions: earlier });

  return out;
}

/** Case- and accent-insensitive, so "resume" finds "Résumé". */
export function normaliseForSearch(value: string): string {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/**
 * The titles the backend hands out when nobody supplied one.
 *
 * `chatSessions.title` defaults to "New chat" at the column and the create route
 * falls back to the same literal, so every thread that has not been renamed
 * arrives carrying that exact string. Rendering it verbatim is what made the
 * rail read as a wall of identical rows — several "New chat" entries with no way
 * to tell them apart.
 *
 * Treated as "no title", not as a title.
 */
const PLACEHOLDER_TITLES = new Set([
  "new chat",
  "new thread",
  "untitled",
  "untitled chat",
  "chat",
]);

export function isPlaceholderTitle(title: string | null | undefined): boolean {
  const trimmed = (title ?? "").trim().toLowerCase();
  return trimmed === "" || PLACEHOLDER_TITLES.has(trimmed);
}

/**
 * What the list should actually print.
 *
 * A real title always wins. Otherwise the label says what the thread actually
 * is — an untouched empty one, or a conversation that has real messages but was
 * never named — so two such rows are at least distinguishable and neither
 * pretends to be something it is not. Nothing here invents a title: there is no
 * summary field on the session to derive one from.
 */
export function sessionDisplayTitle(session: ChatSession): string {
  if (!isPlaceholderTitle(session.title)) return session.title.trim();
  return session.messageCount > 0 ? "Untitled chat" : "Empty chat";
}

/**
 * When the thread was last touched.
 *
 * An empty session has no `lastMessageAt`, so falling back to `createdAt` keeps
 * its timestamp meaningful instead of leaving the row without one.
 */
export function sessionTimestamp(session: ChatSession): string {
  return session.lastMessageAt ?? session.createdAt;
}

/**
 * Filter by title.
 *
 * Title only. Matching message bodies would mean loading every thread in the
 * workspace on each keystroke, and a search that returns a match you cannot
 * reproduce is worse than no search at all.
 *
 * Matches the label the user can see, not the stored string — searching "empty"
 * has to find the empty chats, or the search box is lying about what it matches.
 */
export function filterSessions(sessions: ChatSession[], query: string): ChatSession[] {
  const q = normaliseForSearch(query.trim());
  if (!q) return sessions;
  return sessions.filter((s) =>
    normaliseForSearch(sessionDisplayTitle(s)).includes(q),
  );
}
