import { expect, test, type Page } from "@playwright/test";
import { signUpViaUi } from "./support/helpers";

/**
 * Finding a previous chat, and the shape of the chat screen.
 *
 * No test here waits for an assistant reply. The e2e environment has no usable
 * provider key, so a reply never arrives — but the *session* is created the
 * moment the first message is sent, which is all these tests are about.
 */

/** Send one message from a new chat and return the resulting session id. */
async function createChat(page: Page, text: string): Promise<string> {
  // One visible "New chat" button: the rail's from lg up, the header's below
  // (the rail is an inert drawer there). On /chat it just focuses the box.
  await page.getByRole("button", { name: "New chat", exact: true }).last().click();
  await page.getByLabel("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  // The chat is created by its first message, and the URL follows.
  await page.waitForURL(/\/chat\/[^/]+$/, { timeout: 30_000 });
  const id = page.url().split("/chat/")[1].split("?")[0];
  await page.goto("/chat");
  return id;
}

test.describe("chat sessions", () => {
  test("lists previous chats in the rail, grouped by date", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    await createChat(page, "first question about billing");
    await createChat(page, "second question about agents");

    const rail = page.getByRole("complementary", { name: "Chat history" });
    // The label is uppercased by CSS, so match case-insensitively.
    const today = rail.locator("h3", { hasText: /^TODAY/i }).first();
    await expect(today).toBeVisible({ timeout: 20_000 });
    await expect(today).toContainText("2");
  });

  test("opens a previous chat from the rail", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    const id = await createChat(page, "a question I need to come back to");

    const rail = page.getByRole("complementary", { name: "Chat history" });
    await rail.getByText("Untitled", { exact: false }).first().click();
    await page.waitForURL(new RegExp(`/chat/${id}$`), { timeout: 20_000 });
    await expect(page.getByText("a question I need to come back to")).toBeVisible();
  });

  test("sending the first message keeps the screen in place", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    const composer = page.getByLabel("Message");
    await expect(composer).toBeVisible({ timeout: 20_000 });
    const before = await composer.boundingBox();

    await composer.fill("does the composer stay put?");
    await page.getByRole("button", { name: "Send" }).click();
    await page.waitForURL(/\/chat\/[^/]+$/, { timeout: 30_000 });
    await expect(page.getByText("does the composer stay put?")).toBeVisible();

    // Same composer element, same place: the screen was not remounted.
    const after = await composer.boundingBox();
    expect(after?.x).toBe(before?.x);
    expect(after?.width).toBe(before?.width);
    expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThanOrEqual(1);
    // Only the message list scrolls; the page itself never does.
    const pageScrolls = await page.evaluate(
      () => document.scrollingElement!.scrollHeight > document.scrollingElement!.clientHeight,
    );
    expect(pageScrolls).toBe(false);
  });

  test("previous chats are reachable on a phone through the drawer", async ({ page }) => {
    await signUpViaUi(page);
    // Explicit: the default viewport is 1280 wide, above the `lg` breakpoint.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/chat");
    expect(page.viewportSize()?.width ?? 0).toBeLessThan(1024);

    const id = await createChat(page, "a thread I want to come back to");

    for (const url of ["/chat", `/chat/${id}`]) {
      await page.goto(url);
      const rail = page.getByRole("complementary", { name: "Chat history" });
      await expect(rail).not.toBeInViewport();

      const toggle = page.getByRole("button", { name: "Open chats" });
      await expect(toggle).toBeVisible({ timeout: 20_000 });
      await toggle.click();

      await expect(rail).toBeInViewport();
      await expect(rail.getByText("Untitled", { exact: false }).first()).toBeVisible();
      // The dismiss layer sits under the drawer; click clear of it.
      await page.getByRole("button", { name: "Close chats" }).click({ position: { x: 340, y: 300 } });
      await expect(rail).not.toBeInViewport();
    }
  });

  test("searches and says so when nothing matches", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    // Six, because the search box is deliberately hidden at five or fewer.
    for (let i = 0; i < 6; i += 1) {
      await createChat(page, `chat number ${i}`);
    }

    const rail = page.getByRole("complementary", { name: "Chat history" });
    const search = rail.getByLabel("Search chats");
    await expect(search).toBeVisible({ timeout: 20_000 });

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

    const rail = page.getByRole("complementary", { name: "Chat history" });
    const rows = rail.locator("li").filter({ hasText: "Untitled" });
    await expect(rows).toHaveCount(2, { timeout: 20_000 });

    const firstRow = rows.first();
    await firstRow.getByRole("button", { name: /^More actions/ }).click({ force: true });
    await page.getByRole("menuitem", { name: /Archive chat/ }).first().click();

    await expect(rows).toHaveCount(1, { timeout: 20_000 });
  });

  test("a new account sees an empty chat ready to type in", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/chat");

    await expect(page.getByText("What are we working on?")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByLabel("Message")).toBeEnabled();
    const rail = page.getByRole("complementary", { name: "Chat history" });
    await expect(rail.getByText(/No chats yet/)).toBeVisible();
  });
});
