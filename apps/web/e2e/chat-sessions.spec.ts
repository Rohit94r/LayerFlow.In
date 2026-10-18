import { expect, test } from "@playwright/test";
import { signUpViaUi } from "./support/helpers";

/**
 * Finding a previous chat.
 *
 * The sessions rail existed but carried `hidden lg:flex`, so below 1024px there
 * was no way to reach a previous thread at all — on the screen whose entire
 * job is picking one back up. It was also unsearchable, ungrouped, and had no
 * way to archive without opening the chat and finding the trash icon.
 *
 * No test here waits for an assistant reply. The e2e environment has no usable
 * provider key, so a reply never arrives — but the *session* is created the
 * moment the first message is sent, which is all this screen is about. Waiting
 * on a reply would make every one of these tests depend on a live provider.
 */

/** Send one message and return the resulting session id. */
async function createChat(page: import("@playwright/test").Page, text: string): Promise<string> {
  // Two "New chat" buttons exist — the rail's header and the landing's — and
  // below `lg` the rail is a drawer translated off-screen, so `.first()` can
  // resolve to a button that can never be clicked. The landing's is the last
  // one in the DOM, and this helper is only ever called from the landing.
  await page.getByRole("button", { name: "New chat", exact: true }).last().click();
  await page.getByLabel("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  // The session exists as soon as the first message lands.
  await page.waitForURL(/\/chat\/[^/]+$/, { timeout: 30_000 });
  const id = page.url().split("/chat/")[1].split("?")[0];
  await page.goto("/chat");
  return id;
}

test.describe("chat sessions", () => {
  test("lists previous chats on the landing page, grouped by date", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    await createChat(page, "first question about billing");
    await createChat(page, "second question about agents");

    // The landing page lists them rather than showing only a hero.
    await expect(page.getByText("Pick up where you left off")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/2 chats in this workspace/)).toBeVisible();

    // Grouped by recency, and the header states its own size. The label is
    // uppercased by CSS, so match case-insensitively.
    const today = page.locator("h3", { hasText: /^TODAY/i }).first();
    await expect(today).toBeVisible();
    await expect(today).toContainText("2");
  });

  test("opens a previous chat from the landing page", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    const id = await createChat(page, "a question I need to come back to");

    await page.getByText("Untitled", { exact: false }).first().click();
    await page.waitForURL(new RegExp(`/chat/${id}$`), { timeout: 20_000 });
    await expect(page.getByText("a question I need to come back to")).toBeVisible();
  });

  test("previous chats are reachable on a phone — the rail used to be display:none below lg", async ({
    page,
  }) => {
    await signUpViaUi(page);
    // Explicit. The default Playwright viewport is 1280 wide, which is above the
    // `lg` breakpoint, so without this the test would assert on a desktop.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/chat");
    expect(page.viewportSize()?.width ?? 0).toBeLessThan(1024);

    const id = await createChat(page, "a thread I want to come back to");

    // On the landing the previous chats are simply listed — the rail is a
    // second copy of the same list below lg, so there is nothing to open.
    await page.goto("/chat");
    await expect(page.getByText("Pick up where you left off")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/1 chat in this workspace/)).toBeVisible();

    // Inside a thread the rail is a drawer, and the header toggle is the only
    // way in, so it has to exist here.
    await page.goto(`/chat/${id}`);
    const rail = page.getByRole("complementary", { name: "Chat history" });

    // Before opening, the rail is translated off-screen.
    await expect(rail).not.toBeInViewport();

    const toggle = page.getByRole("button", { name: "Open chats" });
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    await toggle.click();

    await expect(rail).toBeInViewport();
    // The dismiss layer covers the whole screen and sits *under* the drawer, so
    // its centre point is covered by the rail. Click clear of it.
    await page.getByRole("button", { name: "Close chats" }).click({ position: { x: 340, y: 300 } });
    await expect(rail).not.toBeInViewport();
  });

  test("searches and says so when nothing matches", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    // Six, because the search box is deliberately hidden at five or fewer —
    // a filter above three rows is furniture.
    for (let i = 0; i < 6; i += 1) {
      await createChat(page, `chat number ${i}`);
    }

    // Scoped by name: the dashboard shell has an `aside` too, and scoping to
    // `.first()` was silently searching the wrong column.
    const rail = page.getByRole("complementary", { name: "Chat history" });
    const search = rail.getByLabel("Search chats");
    await expect(search).toBeVisible({ timeout: 20_000 });

    // Sessions here are untitled, so search the group header or a title that
    // exists. "Untitled" matches all six; something narrower does not.
    await search.fill("nothingmatches");
    await expect(rail.getByText(/Nothing matches/)).toBeVisible();

    await search.fill("untitled");
    await expect(rail.getByText(/Nothing matches/)).toHaveCount(0);
    await expect(rail.getByText("Untitled").first()).toBeVisible();
  });

  test("archives a chat from the list without opening it", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    await createChat(page, "a chat I want to clear out");
    await createChat(page, "a chat that should stay");

    // Scoped to the rail. The landing renders the same list as a second,
    // wider copy, so an unscoped `li` matches both and doubles the count.
    const rail = page.getByRole("complementary", { name: "Chat history" });
    const rows = rail.locator("li").filter({ hasText: "Untitled" });
    await expect(rows).toHaveCount(2, { timeout: 20_000 });

    // The row's archive control, behind the hover-revealed "⋯". Previously it
    // was only reachable by opening the chat and finding the trash icon in its
    // header; a menu also keeps archiving from being one stray tap.
    const firstRow = rows.first();
    await firstRow.getByRole("button", { name: /^More actions/ }).click({ force: true });
    await page.getByRole("menuitem", { name: /Archive chat/ }).first().click();

    await expect(rows).toHaveCount(1, { timeout: 20_000 });
  });

  test("still shows the hero when there are genuinely no chats", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    // No sessions → hero, not an empty list with headers and nothing in it.
    await expect(page.getByText("Continue any chat, on any AI")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Pick up where you left off")).toHaveCount(0);
  });
});
