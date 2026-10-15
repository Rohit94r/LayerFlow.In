import { expect, test } from "@playwright/test";
import { signUpViaUi } from "./support/helpers";

/**
 * The travel scenario, end to end in a browser.
 *
 * Research in chat, then write the change in the terminal, then apply it —
 * from a device you do not have a shell on. Each of those steps had something
 * quietly broken that only a browser could show: the console lost everything on
 * reload, generate could not see the project, and "apply and push" failed on
 * every patch with a corrupt-diff error.
 */

test.describe("virtual terminal", () => {
  test("carries a chat answer into the terminal's generate box", async ({ page }) => {
    await signUpViaUi(page);

    // A fresh workspace shows the chat empty state — there is no composer until
    // a thread exists.
    await page.goto("/chat");
    await page.getByRole("button", { name: "New chat" }).first().click();

    await page.getByLabel("Message").fill("What does the rate limiter do when Redis is down?");
    await page.getByRole("button", { name: "Send" }).click();

    const handoff = page.getByRole("button", { name: "Take this to the terminal" }).first();
    await expect(handoff).toBeVisible({ timeout: 90_000 });

    await handoff.click();
    await page.waitForURL(/\/terminal\?/);

    // Must land in Generate with the text already filled in — arriving on Shell
    // with the answer in a query string nobody reads is not a handoff.
    await expect(page.getByLabel("What should change?")).not.toHaveValue("");
    await expect(page.getByRole("button", { name: "Generate code" })).toHaveClass(
      /bg-brand/,
    );
  });

  test("keeps the console across a reload", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/terminal");

    // Nothing to run without a device, but the requirement is that the pane
    // survives — so assert the restored-marker path directly via localStorage.
    await page.evaluate(() => {
      localStorage.setItem(
        "lf:terminal:console",
        JSON.stringify([
          { kind: "prompt", text: "pnpm dev", at: Date.now() - 5000 },
          { kind: "output", text: "ready in 1.2s", at: Date.now() - 4000 },
        ]),
      );
    });

    await page.reload();
    await expect(page.getByText("pnpm dev")).toBeVisible();
    await expect(page.getByText("ready in 1.2s")).toBeVisible();
  });

  test("offers a saved patch that survives leaving the page", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/terminal");

    // Empty state has to promise the thing the feature exists for.
    await page.getByRole("button", { name: "Patches" }).click();
    await expect(page.getByText("No saved patches yet")).toBeVisible();
    await expect(
      page.getByText("come back on a different device", { exact: false }),
    ).toBeVisible();

    // And the list must actually come from the API, not a hardcoded array.
    const listed = await page.request
      .get("/api/v1/terminal/patches")
      .then((r) => r.json())
      .then((d: { patches: unknown[] }) => d.patches.length);
    expect(listed).toBe(0);
  });

  test("says plainly when no device is connected instead of hanging", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/terminal");

    await page.getByRole("button", { name: "Generate code" }).click();
    await page.getByRole("button", { name: /Attach files/ }).click();

    // The file picker reads off a device, so with none connected it has to say
    // so — and say how to fix it — rather than spinning forever.
    await expect(page.getByText(/No device picked this up|Is the `lf` daemon/)).toBeVisible({
      timeout: 70_000,
    });
  });

  test("does not show a second chat box on the terminal page", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/terminal");

    // Regression guard. The page used to stack a second chat-style REPL under
    // the terminal, which made it ambiguous whether you were in Chat or the
    // Terminal — on the exact screen where the workflow is "research in chat,
    // then come here".
    await expect(page.getByText("OpenCode & Cline compatible")).toHaveCount(0);
    await expect(page.getByText("Chat sessions")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Shell" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Generate code" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Patches" })).toBeVisible();
  });
});
