import { expect, test } from "@playwright/test";
import { signIn } from "./support";

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD;
/** Provider slot the spec writes to. Pick one the stack does not rely on. */
const PROVIDER = process.env.E2E_ADMIN_PROVIDER_LABEL ?? "Groq";
const PROVIDER_ID = process.env.E2E_ADMIN_PROVIDER_ID ?? "groq";

test.describe("admin: provider key and model", () => {
  test.skip(!ADMIN_EMAIL || !ADMIN_PASSWORD, "set E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD (an ADMIN_EMAILS account)");

  test("an operator stores a provider key and adds a priced model", async ({ page }) => {
    await signIn(page, ADMIN_EMAIL!, ADMIN_PASSWORD!);

    // The Admin link only shows for admins.
    await page.goto("/home");
    await expect(page.getByRole("link", { name: "Admin" })).toBeVisible();

    // ── Provider ────────────────────────────────────────────────────────
    await page.goto("/admin/providers");
    const card = page.getByRole("region", { name: `${PROVIDER} provider` });
    await expect(card).toBeVisible();

    await card.getByRole("button", { name: /Add key|Replace key|Override key/ }).click();
    const fakeKey = `e2e-not-a-real-key-${Date.now().toString(36)}`;
    const keyInput = card.getByLabel(/API key/);
    await keyInput.fill(fakeKey);
    await expect(keyInput).toHaveAttribute("type", "password");
    await card.getByRole("button", { name: "Save" }).click();

    // Stored in the database; only the last four characters come back.
    await expect(card.getByText("db", { exact: true })).toBeVisible();
    await expect(card.getByText(`••••${fakeKey.slice(-4)}`)).toBeVisible();
    await expect(page.getByText(fakeKey)).toHaveCount(0);

    // ── Model ───────────────────────────────────────────────────────────
    await page.goto("/admin/models");
    const modelId = `e2e-model-${Date.now().toString(36)}`;
    const displayName = `E2E Model ${Date.now().toString(36)}`;
    await page.getByRole("button", { name: "Add model" }).click();

    const dialog = page.getByRole("dialog", { name: "Add a model" });
    await dialog.getByLabel(/Model id/).fill(modelId);
    await dialog.getByLabel("Provider").selectOption(PROVIDER_ID);
    await dialog.getByLabel(/Display name/).fill(displayName);
    await dialog.getByLabel(/^Input/).fill("0.30");
    await dialog.getByLabel(/^Output/).fill("1.20");
    await dialog.getByLabel(/Context window/).fill("128000");
    await dialog.getByRole("button", { name: "Add model" }).click();
    await expect(dialog).toBeHidden();

    const row = page.getByRole("row").filter({ hasText: modelId });
    await expect(row).toBeVisible();
    await expect(row).toContainText(displayName);
    await expect(row).toContainText("$0.30");
    await expect(row).toContainText("$1.20");

    // ── Clean up: the model, then the stored key ────────────────────────
    await row.getByRole("button", { name: `Delete ${displayName}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: /Delete/ }).click();
    await expect(page.getByRole("row").filter({ hasText: modelId })).toHaveCount(0);

    await page.goto("/admin/providers");
    await card.getByRole("button", { name: "Delete key" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete key" }).click();
    await expect(card.getByText(`••••${fakeKey.slice(-4)}`)).toHaveCount(0);
  });

  test("a non-admin cannot open the admin section", async ({ page }) => {
    test.skip(!process.env.E2E_USER_EMAIL || !process.env.E2E_USER_PASSWORD, "set E2E_USER_EMAIL/PASSWORD (a verified non-admin)");
    await signIn(page, process.env.E2E_USER_EMAIL!, process.env.E2E_USER_PASSWORD!);
    await page.goto("/home");
    await expect(page.getByRole("link", { name: "Admin" })).toHaveCount(0);
    const res = await page.request.get("/api/admin/platform/providers");
    expect([401, 403]).toContain(res.status());
  });
});
