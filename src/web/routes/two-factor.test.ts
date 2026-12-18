/** Two-factor sign-in in the web UI: setup on the profile, the second sign-in step, turning off, resets. */
import { describe, expect, it } from "vitest";
import { createWebTest, PASSWORD } from "../../../test/helpers/web.js";
import { base32Decode, totpCode, totpStep } from "../../infrastructure/crypto/totp.js";
import { SECOND_FACTOR_COOKIE } from "./auth.js";

const text = (res: Response) => res.text();
/** The key shown on the setup page, without the spaces. */
const secretOf = (page: string) =>
  (/id="totp-secret" class="secret">([^<]+)</.exec(page)?.[1] ?? "").replace(/ /g, "");

async function setup(options: Parameters<typeof createWebTest>[0] = {}) {
  const web = await createWebTest(options);
  await web.createUser("admin", "admin");
  const browser = await web.signIn("admin");
  const codeFor = (secret: string) =>
    totpCode(base32Decode(secret) as Buffer, totpStep(web.clock.now()));
  /** Follows a redirect with its flash cookie and returns the page. */
  const follow = async (res: Response) => {
    const flash = (res.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const page = await web.app.request(res.headers.get("location") as string, {
      headers: { cookie: `${browser.cookie}; ${flash}` },
    });
    return page.text();
  };
  /** Turns two-factor sign-in on through the UI; returns the secret and the page with the codes. */
  const enable = async () => {
    const page = await text(await browser.send("/account/2fa/setup"));
    const secret = secretOf(page);
    const codes = await text(
      await browser.send("/account/2fa/confirm", { code: codeFor(secret), password: PASSWORD }),
    );
    return { secret, setupPage: page, codesPage: codes };
  };
  return { ...web, browser, codeFor, follow, enable };
}

describe("two-factor setup on the profile", () => {
  it("shows a QR code, checks a code and shows the recovery codes once", async () => {
    const { browser, codeFor } = await setup();
    expect(await text(await browser.get("/account"))).toContain("Set up two-factor sign-in");

    const start = await text(await browser.send("/account/2fa/setup"));
    expect(start).toContain('<svg class="qr"');
    expect(start).toContain('aria-label="QR code for the authenticator app"');
    const secret = secretOf(start);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);

    const wrong = await browser.send("/account/2fa/confirm", {
      code: "000000",
      password: PASSWORD,
    });
    expect(wrong.status).toBe(422);
    const wrongPage = await wrong.text();
    expect(wrongPage).toContain("the code is not valid");
    expect(wrongPage).toContain(secret.slice(0, 4));

    const done = await browser.send("/account/2fa/confirm", {
      code: codeFor(secret),
      password: PASSWORD,
    });
    expect(done.status).toBe(200);
    expect(done.headers.get("hx-push-url")).toBe("false");
    const codes = /<pre id="recovery-codes"[^>]*>([^<]+)<\/pre>/.exec(await done.text())?.[1];
    expect(codes?.split("\n")).toHaveLength(10);

    const profile = await text(await browser.get("/account"));
    expect(profile).toContain('<span class="badge ok">on</span> 10 of 10 recovery codes left.');
    expect(await text(await browser.get("/users"))).toContain('<span class="badge">2FA</span>');
  });

  it("explains failures with a message", async () => {
    const { browser, follow, enable } = await setup();
    expect(await follow(await browser.send("/account/2fa/confirm", { code: "123456" }))).toContain(
      "Two-factor sign-in was not turned on: start the setup first.",
    );
    await enable();

    expect(await follow(await browser.send("/account/2fa/setup"))).toContain(
      "Two-factor sign-in was not set up: two-factor sign-in is already on.",
    );
    expect(
      await follow(await browser.send("/account/2fa/recovery-codes", { password: "wrong" })),
    ).toContain("No new recovery codes were created: the password is wrong.");
    expect(
      await follow(await browser.send("/account/2fa/disable", { password: "wrong" })),
    ).toContain("Two-factor sign-in is still on: the password is wrong.");
  });

  it("creates new recovery codes and turns off with the password", async () => {
    const { browser, follow, enable, twoFactor, repositories } = await setup();
    await enable();

    const codes = await browser.send("/account/2fa/recovery-codes", { password: PASSWORD });
    expect(await codes.text()).toContain('<pre id="recovery-codes"');

    expect(
      await follow(await browser.send("/account/2fa/disable", { password: PASSWORD })),
    ).toContain("Two-factor sign-in was turned off.");
    expect(twoFactor.isEnabled(repositories.users.findByLogin("admin") as never)).toBe(false);
  });

  it("says when DDNS_APP_SECRET is missing", async () => {
    const { browser } = await setup({ withAppSecret: false });

    expect(await text(await browser.get("/account"))).toContain(
      "Two-factor sign-in needs <code>DDNS_APP_SECRET</code>",
    );
  });
});

describe("signing in with a second factor", () => {
  async function enabled(options: Parameters<typeof createWebTest>[0] = {}) {
    const web = await setup(options);
    const { secret } = await web.enable();
    web.clock.advance(30_000); // the code of the setup cannot be used again
    const start = await web.post("/login", { login: "admin", password: PASSWORD });
    const challenge = /ddns_2fa=([^;]+)/.exec(start.headers.get("set-cookie") ?? "")?.[1] as string;
    const cookie = `${SECOND_FACTOR_COOKIE}=${challenge}`;
    const code = (value: string, withCookie = cookie) =>
      web.post("/login/2fa", { code: value }, { cookie: withCookie });
    return { ...web, secret, start, cookie, code };
  }

  it("asks for the code after the password and then signs in", async () => {
    const { start, cookie, code, codeFor, secret, app, auth } = await enabled();
    expect(start.status).toBe(303);
    expect(start.headers.get("location")).toBe("/login/2fa");
    expect(start.headers.get("set-cookie")).toMatch(
      /^ddns_2fa=[^;]+; Max-Age=300; Path=\/login; HttpOnly; Secure; SameSite=Strict$/,
    );

    expect((await app.request("/login/2fa")).headers.get("location")).toBe("/login");
    expect(await text(await app.request("/login/2fa", { headers: { cookie } }))).toContain(
      'autocomplete="one-time-code"',
    );

    const wrong = await code("000000");
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain("Invalid code.");

    const done = await code(codeFor(secret));
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("/");
    const cookies = done.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith("ddns_2fa=;"))).toBe(true);
    const session = /__Host-session=([^;]+)/.exec(cookies.join("\n"))?.[1];
    expect(auth.authenticate(session)?.user.username).toBe("admin");
  });

  it("accepts a recovery code", async () => {
    const web = await setup();
    const { codesPage } = await web.enable();
    const recovery = /<pre id="recovery-codes"[^>]*>([^\n<]+)/.exec(codesPage)?.[1] as string;
    const start = await web.post("/login", { login: "admin", password: PASSWORD });
    const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0] as string;

    const done = await web.post("/login/2fa", { code: recovery }, { cookie });

    expect(done.headers.get("location")).toBe("/");
  });

  it("treats a missing code as a wrong one", async () => {
    const { post, cookie } = await enabled();

    expect((await post("/login/2fa", {}, { cookie })).status).toBe(401);
  });

  it("starts over when the challenge is unknown or used up", async () => {
    const { code } = await enabled();

    const res = await code("123456", `${SECOND_FACTOR_COOKIE}=made-up`);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("The sign-in expired or had too many wrong codes.");
    expect(res.headers.get("set-cookie")).toMatch(/^ddns_2fa=;/);
  });

  it("refuses codes for a while after too many failures from a new address", async () => {
    const web = await enabled({
      limits: { accountFailures: { limit: 1, windowMs: 900_000 } },
    });
    /** Both sign-in steps from an address the account never signed in from. */
    const fromElsewhere = (path: string, fields: Record<string, string>, cookie = "") =>
      web.post(path, fields, {
        "x-test-peer": "198.51.100.5",
        ...(cookie === "" ? {} : { cookie }),
      });
    const start = await fromElsewhere("/login", { login: "admin", password: PASSWORD });
    const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0] as string;
    await fromElsewhere("/login/2fa", { code: "000000" }, cookie);

    const res = await fromElsewhere("/login/2fa", { code: "000001" }, cookie);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("900");
    expect(await res.text()).toContain("Too many attempts.");
  });

  it("does not lock the owner out at an address they signed in from before", async () => {
    const { code, codeFor, secret } = await enabled({
      limits: { accountFailures: { limit: 1, windowMs: 900_000 } },
    });
    await code("000000");

    expect((await code(codeFor(secret))).headers.get("location")).toBe("/");
  });
});

describe("resetting two-factor sign-in", () => {
  it("lets an administrator turn it off for a user who lost their device", async () => {
    const web = await setup();
    const owner = await web.createUser("owner", "user");
    const ownerBrowser = await web.signIn("owner");
    const signedIn = web.auth.authenticate(ownerBrowser.token);
    const { secret } = web.twoFactor.beginSetup(signedIn as never);
    await web.twoFactor.confirmSetup(signedIn as never, PASSWORD, web.codeFor(secret), null);

    expect(await text(await web.browser.get(`/users/${owner.id}`))).toContain(
      "Reset two-factor sign-in",
    );
    expect(await web.follow(await web.browser.send(`/users/${owner.id}/2fa/reset`))).toContain(
      "Two-factor sign-in of owner was turned off.",
    );
    expect(web.auth.authenticate(ownerBrowser.token)).toBeNull();
    expect(await web.follow(await web.browser.send(`/users/${owner.id}/2fa/reset`))).toContain(
      "Nothing was reset: owner has no two-factor sign-in.",
    );
    expect(await text(await web.browser.get(`/users/${owner.id}`))).not.toContain(
      "Reset two-factor sign-in",
    );
    expect((await web.browser.send("/users/999/2fa/reset")).status).toBe(404);
  });
});
