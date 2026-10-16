import { describe, expect, it } from "vitest";
import type { ChatSession } from "@layerflow/contracts";
import {
  filterSessions,
  groupSessionsByDate,
  isPlaceholderTitle,
  normaliseForSearch,
  sessionDisplayTitle,
  sessionTimestamp,
} from "./session-grouping";

function session(
  when: Date,
  overrides: Partial<ChatSession> = {},
): ChatSession {
  return {
    id: `s_${when.getTime()}_${Math.random().toString(36).slice(2, 7)}`,
    title: "Chat",
    messageCount: 2,
    cost: 0,
    createdAt: when.toISOString(),
    lastMessageAt: when.toISOString(),
    ...overrides,
  } as ChatSession;
}

/** A session N days back, at a given hour, in local time. */
function daysAgo(now: Date, days: number, hours = 12): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() - days);
  d.setHours(hours, 0, 0, 0);
  return d;
}

/** Midday today — a "now" that is never near a bucket boundary. */
const NOW = new Date(2026, 4, 20, 12, 0, 0);

describe("groupSessionsByDate", () => {
  it("files a session from earlier today under Today", () => {
    const groups = groupSessionsByDate([session(daysAgo(NOW, 0, 9))], NOW);
    expect(groups[0].label).toBe("Today");
  });

  it("files 23:50 last night under Yesterday, not Today", () => {
    // The case that breaks a "less than 24 hours ago" check: this chat is
    // twelve hours old, but it belongs to yesterday and people look for it
    // under yesterday.
    const groups = groupSessionsByDate([session(daysAgo(NOW, 1, 23))], NOW);
    expect(groups[0].label).toBe("Yesterday");
  });

  it("files 00:10 today under Today, not Yesterday", () => {
    // The mirror image: ten minutes before the boundary.
    const groups = groupSessionsByDate([session(daysAgo(NOW, 0, 0))], NOW);
    expect(groups[0].label).toBe("Today");
  });

  it("puts four days ago in Previous 7 days", () => {
    const groups = groupSessionsByDate([session(daysAgo(NOW, 4))], NOW);
    expect(groups[0].label).toBe("Previous 7 days");
  });

  it("puts eight days ago in Previous 30 days, not Previous 7", () => {
    const groups = groupSessionsByDate([session(daysAgo(NOW, 8))], NOW);
    expect(groups[0].label).toBe("Previous 30 days");
  });

  it("puts a session older than a month under Earlier", () => {
    const groups = groupSessionsByDate([session(daysAgo(NOW, 200))], NOW);
    expect(groups[0].label).toBe("Earlier");
  });

  it("treats a brand-new session with no messages as Today", () => {
    // No lastMessageAt. Filing it by createdAt is right; filing it as Earlier
    // would look like the sort is broken rather than that the chat is new.
    const fresh = session(daysAgo(NOW, 0, 11), { lastMessageAt: undefined });
    const groups = groupSessionsByDate([fresh], NOW);
    expect(groups[0].label).toBe("Today");
  });

  it("orders buckets newest-first and omits empty ones", () => {
    const groups = groupSessionsByDate(
      [
        session(daysAgo(NOW, 200)),
        session(daysAgo(NOW, 0, 9)),
        session(daysAgo(NOW, 4)),
        session(daysAgo(NOW, 1, 10)),
      ],
      NOW,
    );
    expect(groups.map((g) => g.label)).toEqual([
      "Today",
      "Yesterday",
      "Previous 7 days",
      "Earlier",
    ]);
    // "Previous 30 days" was empty and must not appear as an empty header.
    expect(groups.some((g) => g.label === "Previous 30 days")).toBe(false);
  });

  it("keeps every session — nothing is silently dropped", () => {
    const input = [
      session(daysAgo(NOW, 0, 9)),
      session(daysAgo(NOW, 1, 22)),
      session(daysAgo(NOW, 45)),
      session(daysAgo(NOW, 400), { lastMessageAt: "not-a-date" }),
    ];
    const groups = groupSessionsByDate(input, NOW);
    expect(groups.flatMap((g) => g.sessions)).toHaveLength(input.length);
  });

  it("returns nothing for an empty list rather than empty headers", () => {
    expect(groupSessionsByDate([], NOW)).toEqual([]);
  });
});

describe("normaliseForSearch", () => {
  it("strips accents so resume finds Résumé", () => {
    expect(normaliseForSearch("Résumé")).toContain("resume");
  });

  it("is case-insensitive", () => {
    expect(normaliseForSearch("Deploy NOTES")).toBe("deploy notes");
  });
});

describe("filterSessions", () => {
  const list = [
    session(NOW, { title: "Fix the login bug" }),
    session(NOW, { title: "Add rate limiting" }),
    session(NOW, { title: "Résumé rewrite" }),
    session(NOW, { title: "" }),
  ];

  it("returns everything for an empty query", () => {
    expect(filterSessions(list, "")).toHaveLength(4);
    expect(filterSessions(list, "   ")).toHaveLength(4);
  });

  it("matches on a substring, case-insensitively", () => {
    expect(filterSessions(list, "LOGIN")).toHaveLength(1);
    expect(filterSessions(list, "the")).toHaveLength(1);
  });

  it("ignores accents on both sides", () => {
    expect(filterSessions(list, "resume")).toHaveLength(1);
  });

  it("returns nothing rather than everything when there is no match", () => {
    // The failure this guards: an empty result set falling through to "no
    // filter applied", which shows the full list under a search box that looks
    // like it found something.
    expect(filterSessions(list, "zzzz")).toHaveLength(0);
  });

  it("matches the visible label, so an untitled chat is findable", () => {
    const list2 = [
      session(NOW, { title: "New chat", messageCount: 0 }),
      session(NOW, { title: "New chat", messageCount: 6 }),
      session(NOW, { title: "Real title" }),
    ];
    // Searching "empty" must find the thread that *reads* as empty, or the
    // search box is lying about what it matches.
    expect(filterSessions(list2, "empty")).toHaveLength(1);
    expect(filterSessions(list2, "untitled")).toHaveLength(1);
  });
});

describe("isPlaceholderTitle", () => {
  it("treats the API default as no title at all", () => {
    // apps/api/src/db/schema/chat.ts defaults the column to "New chat".
    expect(isPlaceholderTitle("New chat")).toBe(true);
    expect(isPlaceholderTitle("new chat")).toBe(true);
    expect(isPlaceholderTitle("  NEW CHAT  ")).toBe(true);
  });

  it("treats empty and nullish titles as placeholders", () => {
    expect(isPlaceholderTitle("")).toBe(true);
    expect(isPlaceholderTitle("   ")).toBe(true);
    expect(isPlaceholderTitle(null)).toBe(true);
    expect(isPlaceholderTitle(undefined)).toBe(true);
  });

  it("does not swallow a real title that happens to contain the word", () => {
    expect(isPlaceholderTitle("Fix the new chat bug")).toBe(false);
    expect(isPlaceholderTitle("Chat")).toBe(true);
  });
});

describe("sessionDisplayTitle", () => {
  it("always prefers a real title", () => {
    expect(sessionDisplayTitle(session(NOW, { title: "Fix the login bug" }))).toBe(
      "Fix the login bug",
    );
  });

  it("labels an untouched thread as empty rather than printing 'New chat'", () => {
    // This is the regression: N rows all reading "New chat" with nothing to
    // tell them apart.
    const fresh = session(NOW, { title: "New chat", messageCount: 0 });
    expect(sessionDisplayTitle(fresh)).toBe("Empty chat");
  });

  it("distinguishes a started-but-unnamed thread from an empty one", () => {
    const started = session(NOW, { title: "New chat", messageCount: 6 });
    expect(sessionDisplayTitle(started)).toBe("Untitled chat");
    expect(sessionDisplayTitle(started)).not.toBe(
      sessionDisplayTitle(session(NOW, { title: "New chat", messageCount: 0 })),
    );
  });

  it("never returns the raw API placeholder", () => {
    const rows = [
      session(NOW, { title: "New chat", messageCount: 0 }),
      session(NOW, { title: "New chat", messageCount: 3 }),
      session(NOW, { title: "", messageCount: 0 }),
      session(NOW, { title: "untitled", messageCount: 0 }),
    ];
    expect(rows.map(sessionDisplayTitle)).toEqual([
      "Empty chat",
      "Untitled chat",
      "Empty chat",
      "Empty chat",
    ]);
  });
});

describe("sessionTimestamp", () => {
  it("prefers lastMessageAt", () => {
    const s = session(NOW, { lastMessageAt: NOW.toISOString() });
    expect(sessionTimestamp(s)).toBe(NOW.toISOString());
  });

  it("falls back to createdAt so an empty thread still reads as recent", () => {
    const created = daysAgo(NOW, 0, 11);
    const s = session(created, { lastMessageAt: undefined });
    expect(sessionTimestamp(s)).toBe(created.toISOString());
  });
});
