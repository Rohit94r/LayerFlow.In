import { expect, test } from "@playwright/test";
import { signUpViaUi } from "./support/helpers";

/**
 * The agent builder, in a real browser.
 *
 * These exist because the builder's failures were all invisible to a type
 * checker and a build. It typechecked, it rendered, and it still discarded
 * whatever you typed into the context field, sent no cron expression, offered
 * six tools when nine existed, and could not be edited at all. Each of those
 * is a claim about a request that leaves the browser, so each is asserted
 * against the request.
 */

test.describe("agent builder", () => {
  test("offers every registered tool, not a hardcoded subset", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/agents/new");

    // The catalog comes from GET /api/agents/tools. If the builder ever goes
    // back to a client-side list, this is the assertion that notices.
    const catalog = await page.request
      .get("/api/agents/tools")
      .then((r) => r.json())
      .then((d: { tools: Array<{ name: string }> }) => d.tools.map((t) => t.name));

    expect(catalog.length).toBeGreaterThan(0);
    for (const tool of catalog) {
      await expect(page.getByRole("button", { name: new RegExp(tool) }).first()).toBeVisible();
    }
  });

  test("sends the name, context, tools and schedule it was given", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/agents/new");

    await page.getByLabel("Agent name").fill("Acme competitor tracker");
    await page
      .getByLabel("What should this agent do?")
      .fill("Audit layerflow.dev against five competitors every week");
    await page.getByLabel("About you").fill("React dev, $30/hr, based in Pune.");

    // Grant a tool the old hardcoded list never offered.
    await page.getByRole("button", { name: /compare_sites/ }).first().click();

    await page.getByLabel("Run on a schedule").click();
    await page.getByLabel("Schedule preset").selectOption("0 9 * * 1");

    const created = page.waitForResponse(
      (r) => r.url().includes("/api/agents") && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: /Create & start agent/ }).click();
    const body = await (await created).json();

    // The name is what distinguishes two agents in a job timeline; the
    // context is what the prompt is built from.
    expect(body.agent.name).toBe("Acme competitor tracker");
    expect(body.agent.goal).toContain("five competitors");

    // extraContext has to reach the system prompt, not just onboarding.
    // Storing it in onboarding without reading it is the bug this guards.
    expect(body.agent.systemPrompt).toContain("React dev, $30/hr");

    expect(body.agent.tools).toContain("compare_sites");

    // These were accepted by the contract and dropped on the floor by the
    // create route, so every "scheduled" agent silently had no schedule.
    expect(body.agent.scheduleCron).toBe("0 9 * * 1");
    expect(body.agent.schedulingEnabled).toBe(true);
  });

  test("an agent can be edited — update had no callers at all", async ({ page }) => {
    await signUpViaUi(page);
    await page.goto("/agents/new");

    await page.getByLabel("Agent name").fill("Before");
    const created = page.waitForResponse(
      (r) => r.url().includes("/api/agents") && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: /Create & start agent/ }).click();
    const agentId = (await (await created).json()).agent.id as string;

    await page.goto(`/agents/${agentId}/edit`);
    const nameField = page.getByLabel("Agent name");
    await expect(nameField).toHaveValue("Before");

    await nameField.fill("After");

    const patched = page.waitForResponse(
      (r) => r.url().includes(`/api/agents/${agentId}`) && r.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: /Save changes/ }).click();
    const body = await (await patched).json();

    expect(body.agent.name).toBe("After");
  });
});