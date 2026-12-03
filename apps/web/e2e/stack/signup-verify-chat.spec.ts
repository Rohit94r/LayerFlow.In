import { expect, test } from "@playwright/test";
import { idFromPath, signIn, signUpAndVerify, submitSignUp, freshUser } from "./support";

test.describe("sign-up → verify → first chat", () => {
  test("a new user verifies by email, sets up a project and chats in it", async ({ page }) => {
    const user = await signUpAndVerify(page);

    // "Email verified" → onboarding step 1.
    await page.getByRole("link", { name: "Continue" }).click();
    await page.waitForURL(/\/onboarding/);

    const projectName = `E2E project ${Date.now().toString(36)}`;
    await page.getByLabel("Project name").fill(projectName);
    await page.getByLabel("Brief (optional)").fill("A Next.js app. Keep answers short.");
    await page.getByRole("button", { name: "Continue" }).click();

    // Step 2 → the first chat opens inside the project.
    await page.waitForURL(/step=chat/);
    await page.getByRole("button", { name: "Start the chat" }).click();
    await page.waitForURL(/\/chat\/[^/?]+\?welcome=1/);
    const chatId = idFromPath(page.url(), "/chat/");

    await expect(page.getByRole("link", { name: projectName })).toBeVisible();
    await expect(page.getByRole("link", { name: /Connect the CLI/ })).toBeVisible();

    const message = page.getByLabel("Message");
    await message.fill("Reply with the single word: pong");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("Reply with the single word: pong")).toBeVisible();

    // The turn must settle one way or another: a reply, an error bubble or an
    // access notice (no platform model configured, plan limit). What it must
    // not do is hang with the Stop button showing.
    await expect(page.getByRole("button", { name: "Stop generating" })).toBeHidden({ timeout: 90_000 });
    await expect(page.getByLabel("Message")).toBeEnabled();

    // The chat is listed on the project page.
    await page.getByRole("link", { name: projectName }).click();
    await page.waitForURL(/\/workspace\//);
    await expect(page.getByRole("heading", { level: 1, name: projectName })).toBeVisible();
    await expect(page.locator(`a[href="/chat/${chatId}"]`)).toBeVisible();

    // Signing out and back in works with the verified account.
    await page.context().clearCookies();
    await signIn(page, user.email, user.password);
    await expect(page).not.toHaveURL(/\/sign-in/);
  });

  test("an unverified account is asked to verify instead of being signed in", async ({ page }) => {
    const user = freshUser();
    await submitSignUp(page, user);
    await page.waitForURL(/\/check-email/);

    await page.context().clearCookies();
    await page.goto("/sign-in", { waitUntil: "domcontentloaded" });
    const emailField = page.getByLabel("Email", { exact: true });
    await expect(async () => {
      await emailField.fill(user.email);
      await expect(emailField).toHaveValue(user.email, { timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
    await page.getByLabel("Password", { exact: true }).fill(user.password);
    await page.getByRole("button", { name: "Sign in with email" }).click();

    await expect(page.getByRole("button", { name: /Resend|Send.*again/i })).toBeVisible();
    await expect(page).toHaveURL(/\/sign-in/);
  });
});
