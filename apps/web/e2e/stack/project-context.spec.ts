import { expect, test } from "@playwright/test";
import { idFromPath, signUpAndVerify } from "./support";

test.describe("project context page", () => {
  test("create a project, edit its brief and see its chats", async ({ page }) => {
    await signUpAndVerify(page);

    // Create from the projects list (POST /api/projects/quick).
    await page.goto("/workspace");
    await page.getByRole("button", { name: "New project" }).first().click();
    const dialog = page.getByRole("dialog", { name: "New project" });
    const projectName = `Context ${Date.now().toString(36)}`;
    await dialog.getByLabel(/^Name/).fill(projectName);
    await dialog.getByLabel(/Brief/).fill("Initial brief: a Hono API.");
    await dialog.getByRole("button", { name: "Create project" }).click();

    await page.waitForURL(/\/workspace\/[^/]+$/);
    const projectId = idFromPath(page.url(), "/workspace/");
    await expect(page.getByRole("heading", { level: 1, name: projectName })).toBeVisible();

    // The brief round-trips through PUT /api/projects/:id/brief.
    const brief = page.getByLabel("Project brief");
    await expect(brief).toHaveValue("Initial brief: a Hono API.");
    const updated = `Updated brief ${Date.now().toString(36)}: Postgres, Redis, strict TypeScript.`;
    await brief.fill(updated);
    await page.getByRole("button", { name: "Save brief" }).click();
    await expect(page.getByText(/Brief saved/)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Project brief")).toHaveValue(updated);

    // The CLI panel names this project in `lf link`.
    await page.getByRole("button", { name: /Use from the CLI/ }).click();
    const cli = page.getByRole("region", { name: "Use this project from the lf CLI" });
    await expect(cli.getByText(`lf link ${projectId}`)).toBeVisible();

    // A chat started here belongs to the project and is listed on its page.
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await page.waitForURL(/\/chat\/[^/?]+/);
    const chatId = idFromPath(page.url(), "/chat/");
    await expect(page.getByRole("link", { name: projectName })).toHaveAttribute("href", `/workspace/${projectId}`);

    await page.goto(`/workspace/${projectId}`);
    await expect(page.locator(`a[href="/chat/${chatId}"]`)).toBeVisible();

    // Context endpoint agrees with the page.
    const res = await page.request.get(`/api/projects/${projectId}/context`);
    expect(res.ok()).toBeTruthy();
    const ctx = (await res.json()) as { project: { brief: string | null }; chats: Array<{ id: string }> };
    expect(ctx.project.brief).toBe(updated);
    expect(ctx.chats.map((c) => c.id)).toContain(chatId);
  });

  test("an unknown project shows not found", async ({ page }) => {
    await signUpAndVerify(page);
    await page.goto("/workspace/proj_does_not_exist");
    await expect(page.getByText("Project not found")).toBeVisible();
  });
});
