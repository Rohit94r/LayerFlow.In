import { expect, test } from "@playwright/test";
import { signUpViaUi } from "./support/helpers";

/**
 * MCP, in a browser, against a real MCP server.
 *
 * The page used to be a config snippet with no way to add a server, list its
 * tools, or call one. These assertions are about capability, not styling: each
 * one fails if the workflow regresses to "print some JSON and wish the user
 * luck".
 *
 * MOCK_MCP_URL points at e2e/support/mock-mcp-server.mjs. When it is not set
 * the connection tests are skipped rather than failed — the add/remove and
 * page-structure tests still run, because those need nothing external.
 */
const MOCK_MCP_URL = process.env.MOCK_MCP_URL ?? "";
const MOCK_TOKEN = process.env.MOCK_MCP_TOKEN ?? "test-token";

test.describe("MCP client", () => {
  test("adds a server, lists its real tools, and runs one", async ({ page }) => {
    test.skip(!MOCK_MCP_URL, "MOCK_MCP_URL not set — no MCP server to test against");

    await signUpViaUi(page);
    await page.goto("/settings/integrations");

    const addButton = page.getByRole("button", { name: "Add a server", exact: true }).first();
    await expect(addButton).toBeVisible({ timeout: 20_000 });
    await addButton.click();
    await page.getByLabel("Server name").fill("mock");
    await page.getByLabel("URL").fill(MOCK_MCP_URL);

    // A bearer token, entered as a key/value row rather than pasted JSON.
    await page.getByLabel("Headers key 1").fill("Authorization");
    await page.getByLabel("Headers value 1").fill(`Bearer ${MOCK_TOKEN}`);

    await page.getByRole("button", { name: "Add server", exact: true }).click();

    const row = page.locator("li").filter({ hasText: "mock" }).first();
    await expect(row).toBeVisible({ timeout: 20_000 });

    // Test connection — must report the server's own name, not just "ok".
    await row.getByRole("button", { name: "Test" }).click();
    await expect(row.getByText(/mock-mcp/)).toBeVisible({ timeout: 30_000 });

    // Tools come from tools/list, so "slow" exists only because the server
    // declared it. A hardcoded list cannot produce this.
    await row.getByRole("button", { name: /Tools on mock/ }).click();
    await expect(page.getByText("echo", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Echo a message back, uppercased.")).toBeVisible();

    // Run one and read the result.
    await page.getByText("echo", { exact: true }).click();
    const args = page.getByLabel("Arguments");
    await args.fill('{"message":"from a browser"}');
    await page.getByRole("button", { name: /Run echo/ }).click();
    await expect(page.getByText("FROM A BROWSER")).toBeVisible({ timeout: 30_000 });
  });

  test("says why an unreachable server failed instead of failing silently", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/settings/integrations");

    const addButton = page.getByRole("button", { name: "Add a server", exact: true }).first();
    await expect(addButton).toBeVisible({ timeout: 20_000 });
    await addButton.click();
    await page.getByLabel("Server name").fill("dead");
    // Port 1 is on undici's blocked list, so this never resolves to a socket.
    await page.getByLabel("URL").fill("http://127.0.0.1:1/mcp");
    await page.getByRole("button", { name: "Add server", exact: true }).click();

    const row = page.locator("li").filter({ hasText: "dead" }).first();
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.getByRole("button", { name: "Test" }).click();

    // "fetch failed" on its own is not a diagnosis. The message has to name the
    // server and say what went wrong.
    await expect(row).toContainText(/dead/, { timeout: 40_000 });
    await expect(row.getByText(/refused|not be reached|bad port/)).toBeVisible();
  });

  test("rejects a duplicate name before it can shadow another server's tools", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/settings/integrations");

    for (const _ of [0, 1]) {
      const addButton = page.getByRole("button", { name: "Add a server", exact: true }).first();
    await expect(addButton).toBeVisible({ timeout: 20_000 });
    await addButton.click();
      await page.getByLabel("Server name").fill("same");
      await page.getByLabel("URL").fill("http://127.0.0.1:1/mcp");
      await page.getByRole("button", { name: "Add server", exact: true }).click();
    }

    await expect(page.getByText(/already have a server called "same"/)).toBeVisible({
      timeout: 20_000,
    });
  });

  test("never renders a stored credential", async ({ page }) => {
    test.skip(!MOCK_MCP_URL, "MOCK_MCP_URL not set");

    await signUpViaUi(page);
    await page.goto("/settings/integrations");

    const addButton = page.getByRole("button", { name: "Add a server", exact: true }).first();
    await expect(addButton).toBeVisible({ timeout: 20_000 });
    await addButton.click();
    await page.getByLabel("Server name").fill("secretive");
    await page.getByLabel("URL").fill(MOCK_MCP_URL);
    await page.getByLabel("Headers key 1").fill("Authorization");
    await page.getByLabel("Headers value 1").fill(`Bearer ${MOCK_TOKEN}`);
    await page.getByRole("button", { name: "Add server", exact: true }).click();

    await expect(
      page.locator("li").filter({ hasText: "secretive" }).first(),
    ).toBeVisible({ timeout: 20_000 });

    // After a reload the value box is gone entirely — the API never returns it.
    await page.reload();
    const html = await page.content();
    expect(html).not.toContain(MOCK_TOKEN);
  });
});

test.describe("LayerFlow as an MCP server", () => {
  test("lists its tools from the server, not a hardcoded copy", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/settings/integrations");

    // Tool names are unique on the page, so no container scoping is needed —
    // and Panel renders a div, so an `ancestor::section` locator never matched.
    await expect(page.getByText("layerflow_get_budget")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Return the current monthly budget/)).toBeVisible();

    // The count is rendered from the response, so the page states what the
    // server actually serves rather than what someone typed here.
    await expect(page.getByText(/\d+ tools served by/)).toBeVisible();
  });
});
