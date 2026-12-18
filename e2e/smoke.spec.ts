import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { base32Decode, totpCode, totpStep } from "../src/infrastructure/crypto/totp.js";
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

  await test.step("the client configuration is shown again after the password", async () => {
    await page.getByRole("link", { name: "Client configuration" }).click();
    await expectAccessible(page, "client configuration form");
    await page.getByLabel("Your password").fill(NEW_PASSWORD);
    await page.getByRole("button", { name: "Show configuration" }).click();
    await expect(page.locator("#update-secret")).toHaveText(secret);
    await expect(page.locator("#script-curl")).toContainText("DDNS_HOST='home.dyndns.example.com'");
    await page.getByText("Update script for Windows (PowerShell)").click();
    const download = page.waitForEvent("download");
    await page.locator('[data-download="script-powershell"]').click();
    expect((await download).suggestedFilename()).toBe("ddns-update-home.dyndns.example.com.ps1");
    await expectAccessible(page, "client configuration");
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

  await test.step("turn on two-factor sign-in and sign in with a code", async () => {
    await page.goto("/account");
    await page.getByRole("button", { name: "Set up two-factor sign-in" }).click();
    await expect(page.getByRole("heading", { name: "Set up two-factor sign-in" })).toBeVisible();
    await expectAccessible(page, "two-factor setup");
    const key = ((await page.locator("#totp-secret").textContent()) ?? "").replace(/ /g, "");
    await page.getByLabel("Code", { exact: true }).fill(codeAt(key, 0));
    await page.getByLabel("Password", { exact: true }).fill(NEW_PASSWORD);
    await page.getByRole("button", { name: "Turn on" }).click();
    await expect(page.getByRole("heading", { name: "Recovery codes" })).toBeVisible();
    await expectAccessible(page, "recovery codes");

    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByLabel("Username or email").fill(ADMIN);
    await page.getByLabel("Password", { exact: true }).fill(NEW_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/login\/2fa$/);
    await expectAccessible(page, "two-factor sign-in");
    // The setup used the current code; the next one is accepted too (clock drift window).
    await page.getByLabel("Code", { exact: true }).fill(codeAt(key, 1));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await page.goto("/account");
    await expectAccessible(page, "profile with two-factor sign-in");
  });

  expect(cspErrors).toEqual([]);
});

/** The TOTP code for `key`, `offset` periods from now. */
function codeAt(key: string, offset: number): string {
  return totpCode(base32Decode(key) as Buffer, totpStep(Date.now()) + offset);
}
