import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { ADMIN, INITIAL_PASSWORD, NEW_PASSWORD } from "./fixtures.js";

/** WCAG 2.1 A and AA rules; the page must have no violations. */
async function expectAccessible(page: Page, name: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const summary = results.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
  );
  expect(summary, `accessibility violations on ${name}`).toEqual([]);
}

test("an administrator sets up a host that a client then updates", async ({ page, request }) => {
  const cspErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy/i.test(message.text())) {
      cspErrors.push(message.text());
    }
  });

  await test.step("sign in and choose an own password", async () => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await expectAccessible(page, "login");
    await page.getByLabel("Username or email").fill(ADMIN);
    await page.getByLabel("Password", { exact: true }).fill(INITIAL_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();

    await expect(page).toHaveURL(/\/account\/password$/);
    await expectAccessible(page, "password change");
    await page.getByLabel("Current password").fill(INITIAL_PASSWORD);
    await page.getByLabel("New password").fill(NEW_PASSWORD);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await expectAccessible(page, "dashboard");
  });

  await test.step("create a domain", async () => {
    await page.getByRole("link", { name: "Domains" }).click();
    await page.getByRole("link", { name: "New domain" }).click();
    await expectAccessible(page, "domain form");
    await page.getByLabel("Domain", { exact: true }).fill("dyndns.example.com");
    await page.getByLabel("DNS zone").fill("example.com");
    await page.getByRole("button", { name: "Create domain" }).click();
    await expect(page.getByRole("cell", { name: "dyndns.example.com" })).toBeVisible();
    await expectAccessible(page, "domains");
  });

  let secret = "";
  await test.step("create a host and read its secret once", async () => {
    await page.getByRole("link", { name: "Hosts", exact: true }).click();
    await page.getByRole("link", { name: "New host" }).click();
    await expectAccessible(page, "host form");
    await page.getByLabel("Host name").fill("home");
    await page.getByRole("button", { name: "Create host" }).click();
    await expect(page.getByRole("heading", { name: /home\.dyndns\.example\.com/ })).toBeVisible();
    await expectAccessible(page, "secret page");
    secret = (await page.locator("#update-secret").textContent()) ?? "";
    expect(secret).not.toBe("");
  });

  await test.step("a client updates the address over the DynDNS2 API", async () => {
    const username = "home";
    const res = await request.get("/nic/update?hostname=home.dyndns.example.com&myip=9.9.9.9", {
      headers: {
        authorization: `Basic ${Buffer.from(`${username}:${secret}`).toString("base64")}`,
      },
    });
    expect(await res.text()).toBe("good 9.9.9.9\n");
  });

  await test.step("the address shows up in the UI", async () => {
    await page.getByRole("link", { name: "Hosts", exact: true }).click();
    await page.getByRole("link", { name: "home.dyndns.example.com" }).click();
    await expect(page.getByText("9.9.9.9").first()).toBeVisible();
    await expectAccessible(page, "host detail");
  });

  await test.step("the other pages are accessible", async () => {
    for (const [path, name] of [
      ["/hosts", "hosts"],
      ["/cnames", "CNAMEs"],
      ["/updates", "update log"],
      ["/webhooks", "webhooks"],
      ["/webhooks/new", "webhook form"],
      ["/users", "users"],
      ["/users/new", "user form"],
      ["/audit", "audit log"],
      ["/account", "profile"],
      ["/settings", "settings"],
    ] as const) {
      await page.goto(path);
      await expectAccessible(page, name);
    }
  });

  expect(cspErrors).toEqual([]);
});
