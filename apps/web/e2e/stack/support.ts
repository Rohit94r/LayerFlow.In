import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const MAILPIT_URL = (process.env.E2E_MAILPIT_URL ?? "http://localhost:8025").replace(/\/$/, "");

const stamp = Date.now().toString(36);
let seq = 0;

export interface StackUser {
  name: string;
  email: string;
  password: string;
}

export function freshUser(): StackUser {
  seq += 1;
  return {
    name: "E2E Stack",
    // Mailpit accepts any domain; .test never routes to a real mailbox.
    email: `e2e.${stamp}.${seq}@layerflow.test`,
    password: "E2E-stack-pass-12345",
  };
}

interface MailpitSummary {
  ID: string;
  Subject: string;
  Created: string;
}

/**
 * Poll Mailpit for the newest message to `to` and return the first link in
 * it that matches `pattern`. HTML entities are decoded so the link can be
 * opened as-is.
 */
export async function waitForEmailLink(
  request: APIRequestContext,
  to: string,
  pattern: RegExp,
  timeoutMs = 60_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no message yet";
  while (Date.now() < deadline) {
    const search = await request.get(`${MAILPIT_URL}/api/v1/search`, {
      params: { query: `to:"${to}"`, limit: "10" },
    });
    if (search.ok()) {
      const { messages } = (await search.json()) as { messages?: MailpitSummary[] };
      for (const m of messages ?? []) {
        const res = await request.get(`${MAILPIT_URL}/api/v1/message/${m.ID}`);
        if (!res.ok()) continue;
        const body = (await res.json()) as { Text?: string; HTML?: string };
        const text = `${body.Text ?? ""}\n${body.HTML ?? ""}`.replace(/&amp;/g, "&");
        const links = text.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
        const hit = links.find((l) => pattern.test(l));
        if (hit) return hit;
        lastError = `message "${m.Subject}" has no link matching ${pattern}`;
      }
    } else {
      lastError = `Mailpit search answered ${search.status()}`;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`No email for ${to} within ${timeoutMs} ms (${lastError}). Is Mailpit at ${MAILPIT_URL}?`);
}

/** Fill and submit the sign-up form on /sign-up. */
export async function submitSignUp(page: Page, user: StackUser): Promise<void> {
  await page.goto("/sign-up", { waitUntil: "domcontentloaded" });
  const name = page.getByLabel("Name", { exact: true });
  await expect(name).toBeVisible();
  // Hydration: a fill before React attaches its handlers is lost, so check it stuck.
  await expect(async () => {
    await name.fill(user.name);
    await expect(name).toHaveValue(user.name, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel("Email", { exact: true }).fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.getByLabel("Confirm password", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Create account" }).click();
}

/**
 * Sign up, then verify through the link Mailpit received. Ends signed in on
 * the "Email verified" page.
 */
export async function signUpAndVerify(page: Page, user: StackUser = freshUser()): Promise<StackUser> {
  await submitSignUp(page, user);
  await page.waitForURL(/\/check-email/);
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();

  const link = await waitForEmailLink(page.request, user.email, /verify-email/);
  await page.goto(link);
  await page.waitForURL(/\/verify-email/);
  await expect(page.getByRole("heading", { name: "Email verified" })).toBeVisible();
  return user;
}

export async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/sign-in", { waitUntil: "domcontentloaded" });
  const emailField = page.getByLabel("Email", { exact: true });
  await expect(async () => {
    await emailField.fill(email);
    await expect(emailField).toHaveValue(email, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in with email" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"), { timeout: 45_000 });
}

/** The id at the end of /chat/<id> or /workspace/<id>. */
export function idFromPath(url: string, prefix: "/chat/" | "/workspace/"): string {
  const path = new URL(url).pathname;
  const id = path.slice(path.indexOf(prefix) + prefix.length).split("/")[0];
  if (!id) throw new Error(`No id in ${url}`);
  return id;
}
