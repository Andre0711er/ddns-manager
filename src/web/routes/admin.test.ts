import { describe, expect, it, vi } from "vitest";
import { ip } from "../../../test/helpers/database.js";
import { createWebTest, PASSWORD } from "../../../test/helpers/web.js";
import { SYSTEM } from "../../application/actor.js";
import { ValidationError } from "../../application/errors.js";
import { SECRET_COPY_MESSAGES } from "../../application/host-service.js";
import { UPDATE_LOG_PAGE_SIZE } from "./admin.js";

async function setup({ role = "admin" as "admin" | "user", withAppSecret = true } = {}) {
  const web = await createWebTest({ withAppSecret });
  const admin = await web.createUser("admin", "admin");
  const user = await web.createUser("owner", "user");
  const browser = await web.signIn(role === "admin" ? "admin" : "owner");
  const domain = () =>
    web.domains.create(SYSTEM, {
      fqdn: "dyndns.example.com",
      zone: "example.com",
      provider: "dry-run",
      defaultTtl: 60,
      allowWildcard: false,
    });
  return { ...web, admin, user, browser, domain };
}

const text = (res: Response) => res.text();
const SECRET = `Secret${"1".padStart(26, "0")}`;

describe("layout and assets", () => {
  it("serves hashed assets that may be cached forever", async () => {
    const { app, assets } = await setup();

    const css = await app.request(assets.css.url);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(css.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect((await app.request(assets.htmx.url)).headers.get("content-type")).toContain(
      "javascript",
    );
    expect((await app.request("/assets/app.0000.css")).status).toBe(404);
    expect(assets.htmx.url).toMatch(/^\/assets\/htmx\.[0-9a-f]{12}\.js$/);
    expect(assets.css.integrity).toMatch(/^sha384-/);
  });

  it("loads htmx with SRI, boosts navigation and sends the CSRF token as a header", async () => {
    const { browser, assets } = await setup();

    const page = await text(await browser.get("/"));

    expect(page).toContain(
      `<script src="${assets.htmx.url}" integrity="${assets.htmx.integrity}" defer></script>`,
    );
    expect(page).toContain(
      `<meta name="htmx-config" content='{"includeIndicatorCSS":false,"defaultTimeout":30000}'>`,
    );
    expect(page).toContain('hx-boost:inherited="true"');
    expect(page).toContain(
      `hx-headers:inherited='{&quot;X-CSRF-Token&quot;:&quot;${browser.csrf}&quot;}'`,
    );
    expect(page).toContain('<a href="/" aria-current="page">Dashboard</a>');
  });

  it("shows the domain menu to administrators only", async () => {
    const { browser } = await setup({ role: "user" });

    const page = await text(await browser.get("/"));

    expect(page).toContain('href="/hosts"');
    expect(page).not.toContain('href="/domains"');
  });

  it("hides the menu while a password change is due", async () => {
    const web = await createWebTest();
    await web.createUser("admin", "admin", true);
    const browser = await web.signIn();

    const page = await text(await browser.get("/account/password"));

    expect(page).not.toContain('href="/hosts"');
    expect(page).toContain("Sign out");
  });

  it("answers htmx requests with the same full page and varies the cache on it", async () => {
    const { browser } = await setup();

    const res = await browser.get("/hosts", { "hx-request": "true", "hx-request-type": "full" });

    expect(res.headers.get("vary")).toBe("HX-Request, Cookie");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toMatch(/^<!doctype html>/);
  });
});

describe("dashboard", () => {
  it("summarizes hosts, sync problems and recent updates", async () => {
    const { browser, domain, hosts, repositories } = await setup();
    const { host } = await hosts.create(SYSTEM, { domainId: domain().id, hostname: "home" });
    repositories.updateLog.append({
      hostId: host.id,
      result: "good",
      message: "updated",
      sentIpv4: "9.9.9.9",
      sentIpv6: null,
      callerIp: "9.9.9.9",
      userAgent: "curl/8",
    });
    const key = { provider: "dry-run", recordName: host.fqdn, recordType: "A" } as const;
    repositories.syncState.setDesired(key, "example.com", "9.9.9.9 (ttl 60)");
    repositories.syncState.markFailed(key, "HTTP 500");

    const page = await text(await browser.get("/"));

    expect(page).toContain("1 enabled");
    expect(page).toContain("<h2>Sync problems</h2>");
    expect(page).toContain("HTTP 500");
    expect(page).toContain('<span class="badge ok">good</span>');
    expect(page).toContain(`<a href="/hosts/${host.id}">home.dyndns.example.com</a>`);
  });

  it("says when there is nothing yet", async () => {
    const { browser } = await setup();

    const page = await text(await browser.get("/"));

    expect(page).toContain("No update requests yet.");
    expect(page).toContain("all records in sync");
  });
});

describe("hosts", () => {
  it("asks for a domain before the first host", async () => {
    const { browser, app } = await setup();

    const res = await browser.get("/hosts/new");

    expect(res.headers.get("location")).toBe("/domains/new");
    const cookie = res.headers.get("set-cookie") as string;
    const next = await app.request("/domains/new", {
      headers: { cookie: `${browser.cookie}; ${cookie.split(";")[0]}` },
    });
    expect(await next.text()).toContain("Create a domain first; hosts live in a domain.");
  });

  it("creates a host and shows the secret once with client configurations", async () => {
    const { browser, domain, hosts, user } = await setup();
    const { id } = domain();

    const form = await text(await browser.get("/hosts/new"));
    expect(form).toContain('name="ipv4Enabled" checked');
    expect(form).toContain(`<option value="${user.id}">owner</option>`);

    const res = await browser.send("/hosts", {
      hostname: "home",
      domainId: String(id),
      ttl: "",
      updateUsername: "",
      ipv4Enabled: "on",
      ipv6Enabled: "on",
      enabled: "on",
      ownerUserId: String(user.id),
      description: "Cellar",
    });

    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("Host home.dyndns.example.com created");
    expect(page).toContain(`<code id="update-secret" class="secret">${SECRET}</code>`);
    expect(page).toContain(`curl -4 -fsS -u &#39;home:${SECRET}&#39;`);
    expect(page).toContain("myip=&lt;ipaddr&gt;&amp;myipv6=&lt;ip6addr&gt;");
    expect(page).toContain("this page can be shown again from the host page");
    expect(page).toContain('<pre id="script-curl" tabindex="0"');
    expect(page).toContain(
      '<button type="button" data-download="script-powershell" data-filename="ddns-update-home.dyndns.example.com.ps1">Download</button>',
    );
    expect(hosts.list(SYSTEM)[0]).toMatchObject({
      ownerUserId: user.id,
      description: "Cellar",
      ipv4Enabled: true,
    });
  });

  it("shows validation errors at the field with status 422", async () => {
    const { browser, domain } = await setup();
    const { id } = domain();

    const bad = await browser.send("/hosts", {
      hostname: "a b",
      domainId: String(id),
      ttl: "fast",
    });
    expect(bad.status).toBe(422);
    const page = await bad.text();
    expect(page).toContain('aria-invalid="true"');
    expect(page).toContain("the TTL must be a whole number of seconds from 60 to 86400");
    expect(page).toContain('value="fast"');

    const invalidName = await text(
      await browser.send("/hosts", { hostname: "a b", domainId: String(id) }),
    );
    expect(invalidName).toContain("only letters, digits and hyphens are allowed");
  });

  it("lists, searches and shows hosts", async () => {
    const { browser, domain, hosts } = await setup();
    const { id } = domain();
    const { host } = await hosts.create(SYSTEM, {
      domainId: id,
      hostname: "home",
      description: "Cellar",
    });
    await hosts.create(SYSTEM, {
      domainId: id,
      hostname: "office",
      enabled: false,
      ipv4Enabled: false,
      ipv6Enabled: false,
    });

    const list = await text(await browser.get("/hosts"));
    expect(list).toContain("home.dyndns.example.com");
    expect(list).toContain('<span class="badge warn">disabled</span>');
    expect(list).toContain("no address family enabled");

    const found = await text(await browser.get("/hosts?q=cellar"));
    expect(found).toContain("home.dyndns.example.com");
    expect(found).not.toContain("office.dyndns.example.com");
    expect(await text(await browser.get("/hosts?q=nothing"))).toContain(
      "No host matches the search.",
    );

    const detail = await text(await browser.get(`/hosts/${host.id}`));
    expect(detail).toContain("<h1>home.dyndns.example.com</h1>");
    expect(detail).toContain("Nothing synced yet");
    expect(detail).toContain(`/updates?host=${host.id}`);
  });

  it("shows records, CNAMEs and updates on the detail page", async () => {
    const { browser, domain, hosts, repositories } = await setup();
    const { id } = domain();
    const { host } = await hosts.create(SYSTEM, {
      domainId: id,
      hostname: "home",
      allowPrivateIps: true,
    });
    hosts.createCname(SYSTEM, { domainId: id, hostname: "www", targetHostId: host.id });
    for (const [type, status] of [
      ["A", "synced"],
      ["AAAA", "pending"],
      ["CNAME", "failed"],
    ] as const) {
      const key = { provider: "dry-run", recordName: host.fqdn, recordType: type } as const;
      repositories.syncState.setDesired(
        key,
        "example.com",
        status === "synced" ? "9.9.9.9 (ttl 60)" : null,
      );
      if (status === "synced") repositories.syncState.markSynced(key, "9.9.9.9 (ttl 60)");
      if (status === "pending") repositories.syncState.setDesired(key, "example.com", "x");
      if (status === "failed") repositories.syncState.markFailed(key, "HTTP 422");
    }
    repositories.updateLog.append({
      hostId: host.id,
      result: "good",
      message: "updated",
      sentIpv4: "9.9.9.9",
      sentIpv6: "2606:4700:4700::1111",
      callerIp: null,
      userAgent: null,
    });

    const detail = await text(await browser.get(`/hosts/${host.id}`));

    expect(detail).toContain("<code>www.dyndns.example.com</code>");
    expect(detail).toContain("private addresses allowed");
    expect(detail).toContain('<span class="badge ok">in sync</span>');
    expect(detail).toContain('<span class="badge warn">pending</span>');
    expect(detail).toContain('<span class="error">HTTP 422</span>');
    expect(detail).toContain("<code>(delete)</code>");
    expect(detail).toContain("<code>9.9.9.9</code><br><code>2606:4700:4700::1111</code>");

    const list = await text(await browser.get("/hosts"));
    expect(list).toContain('<span class="badge danger">sync failed</span>');
  });

  it("edits a host and reports problems", async () => {
    const { browser, domain, hosts, user } = await setup();
    const { host } = await hosts.create(SYSTEM, {
      domainId: domain().id,
      hostname: "home",
      ownerUserId: user.id,
    });

    const form = await text(await browser.get(`/hosts/${host.id}/edit`));
    expect(form).toContain('value="60"');
    expect(form).toContain(`<option value="${user.id}" selected>owner</option>`);

    const saved = await browser.send(`/hosts/${host.id}`, {
      ttl: "300",
      updateUsername: "router",
      ipv4Enabled: "on",
      enabled: "on",
      ownerUserId: "",
      description: "x",
    });
    expect(saved.headers.get("location")).toBe(`/hosts/${host.id}`);
    expect(hosts.get(SYSTEM, host.id)).toMatchObject({
      ttl: 300,
      updateUsername: "router",
      ipv6Enabled: false,
      allowPrivateIps: false,
      ownerUserId: null,
    });

    const bad = await browser.send(`/hosts/${host.id}`, { ttl: "1", updateUsername: "router" });
    expect(bad.status).toBe(422);
    const kept = await browser.send(`/hosts/${host.id}`, { ttl: "", updateUsername: "router" });
    expect(kept.status).toBe(303);
  });

  it("creates a new secret and deletes hosts", async () => {
    const { browser, domain, hosts } = await setup();
    const { host } = await hosts.create(SYSTEM, { domainId: domain().id, hostname: "home" });

    const secretResponse = await browser.send(`/hosts/${host.id}/secret`);
    expect(secretResponse.headers.get("hx-push-url")).toBe("false");
    expect(await secretResponse.text()).toContain("New update secret for home.dyndns.example.com");
    expect((await browser.get("/hosts")).headers.get("hx-push-url")).toBeNull();

    const deleted = await browser.send(`/hosts/${host.id}/delete`);
    expect(deleted.headers.get("location")).toBe("/hosts");
    expect(hosts.list(SYSTEM)).toEqual([]);
    expect((await browser.get(`/hosts/${host.id}`)).status).toBe(404);
    expect((await browser.get("/hosts/abc")).status).toBe(404);
  });
});

describe("hosts for users", () => {
  it("lets owners see and adjust only their hosts", async () => {
    const { browser, domain, hosts, user } = await setup({ role: "user" });
    const { id } = domain();
    const { host: own } = await hosts.create(SYSTEM, {
      domainId: id,
      hostname: "home",
      ownerUserId: user.id,
    });
    const { host: other } = await hosts.create(SYSTEM, { domainId: id, hostname: "office" });

    const list = await text(await browser.get("/hosts"));
    expect(list).toContain("home.dyndns.example.com");
    expect(list).not.toContain("office.dyndns.example.com");
    expect(list).not.toContain("New host");
    expect((await browser.get(`/hosts/${other.id}`)).status).toBe(404);

    const form = await text(await browser.get(`/hosts/${own.id}/edit`));
    expect(form).not.toContain("updateUsername");
    expect(form).not.toContain("allowPrivateIps");

    const saved = await browser.send(`/hosts/${own.id}`, {
      ttl: "120",
      ipv4Enabled: "on",
      enabled: "on",
      allowPrivateIps: "on",
      ownerUserId: "",
    });
    expect(saved.status).toBe(303);
    expect(hosts.get(SYSTEM, own.id)).toMatchObject({
      ttl: 120,
      allowPrivateIps: false,
      ownerUserId: user.id,
    });

    const detail = await text(await browser.get(`/hosts/${own.id}`));
    expect(detail).not.toContain(`/hosts/${own.id}/delete`);
    const denied = await browser.send(`/hosts/${own.id}/delete`);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("Not allowed");
    expect((await browser.get("/hosts/new")).status).toBe(403);
  });
});

describe("CNAMEs", () => {
  it("lists, creates and deletes CNAMEs", async () => {
    const { browser, domain, hosts } = await setup();
    const { id } = domain();

    expect(await text(await browser.get("/cnames"))).toContain("Create a host first");
    const { host } = await hosts.create(SYSTEM, { domainId: id, hostname: "home" });

    const created = await browser.send("/cnames", {
      hostname: "www",
      domainId: String(id),
      targetHostId: String(host.id),
      ttl: "",
    });
    expect(created.headers.get("location")).toBe("/cnames");
    const list = await text(await browser.get("/cnames"));
    expect(list).toContain("<code>www.dyndns.example.com</code>");
    expect(list).toContain(`<a href="/hosts/${host.id}">home.dyndns.example.com</a>`);

    const taken = await browser.send("/cnames", {
      hostname: "home",
      domainId: String(id),
      targetHostId: String(host.id),
      ttl: "x",
    });
    expect(taken.status).toBe(422);

    const cname = hosts.listCnames(SYSTEM)[0];
    expect((await browser.send(`/cnames/${cname?.id}/delete`)).headers.get("location")).toBe(
      "/cnames",
    );
    expect(hosts.listCnames(SYSTEM)).toEqual([]);
    expect(await text(await browser.get("/cnames"))).toContain("No CNAMEs yet.");
    expect((await browser.send("/cnames/99/delete")).status).toBe(404);
  });

  it("shows users the CNAMEs of their hosts without the form", async () => {
    const { browser, domain, hosts, user } = await setup({ role: "user" });
    const { id } = domain();
    const { host } = await hosts.create(SYSTEM, {
      domainId: id,
      hostname: "home",
      ownerUserId: user.id,
    });
    hosts.createCname(SYSTEM, { domainId: id, hostname: "www", targetHostId: host.id });

    const page = await text(await browser.get("/cnames"));

    expect(page).toContain("www.dyndns.example.com");
    expect(page).not.toContain("New CNAME");
    expect(page).not.toContain("/delete");
  });
});

describe("domains", () => {
  it("creates, edits and deletes domains", async () => {
    const { browser, domains } = await setup();

    expect(await text(await browser.get("/domains"))).toContain("No domains yet.");
    expect(await text(await browser.get("/domains/new"))).toContain(
      '<option value="hetzner" selected>',
    );

    const created = await browser.send("/domains", {
      fqdn: "dyndns.example.com",
      zone: "example.com",
      provider: "dry-run",
      defaultTtl: "60",
      allowWildcard: "on",
    });
    expect(created.headers.get("location")).toBe("/domains");
    const [domain] = domains.list(SYSTEM);
    expect(domain).toMatchObject({ provider: "dry-run", allowWildcard: true });

    const edit = await text(await browser.get(`/domains/${domain?.id}/edit`));
    expect(edit).toContain("domain and zone cannot be changed");
    const saved = await browser.send(`/domains/${domain?.id}`, {
      provider: "hetzner",
      defaultTtl: "300",
    });
    expect(saved.status).toBe(303);
    expect(domains.get(SYSTEM, domain?.id as number)).toMatchObject({
      provider: "hetzner",
      defaultTtl: 300,
      allowWildcard: false,
    });

    const bad = await browser.send(`/domains/${domain?.id}`, {
      provider: "hetzner",
      defaultTtl: "x",
    });
    expect(bad.status).toBe(422);

    expect(await text(await browser.get("/domains"))).toContain("<code>dyndns.example.com</code>");
    expect((await browser.send(`/domains/${domain?.id}/delete`)).headers.get("location")).toBe(
      "/domains",
    );
    expect(domains.list(SYSTEM)).toEqual([]);
  });

  it("explains invalid input and domains still in use", async () => {
    const { browser, domain, hosts, app } = await setup();
    const existing = domain();
    await hosts.create(SYSTEM, { domainId: existing.id, hostname: "home" });

    const bad = await browser.send("/domains", {
      fqdn: "dyndns.example.com",
      zone: "example.org",
      provider: "hetzner",
      defaultTtl: "",
    });
    expect(bad.status).toBe(422);
    expect(await bad.text()).toContain("is not part of the zone example.org");

    const inUse = await browser.send(`/domains/${existing.id}/delete`);
    expect(inUse.headers.get("location")).toBe("/domains");
    const flash = (inUse.headers.get("set-cookie") as string).split(";")[0] as string;
    const page = await app.request("/domains", {
      headers: { cookie: `${browser.cookie}; ${flash}` },
    });
    expect(decodeURIComponent(await page.text())).toContain(
      "was not deleted: the domain still has hosts",
    );
  });

  it("is closed to users", async () => {
    const { browser } = await setup({ role: "user" });

    expect((await browser.get("/domains")).status).toBe(403);
    expect((await browser.get("/domains/new")).status).toBe(403);
    expect((await browser.get("/domains/1/edit")).status).toBe(403);
    expect((await browser.send("/domains", {})).status).toBe(403);
  });
});

describe("update log", () => {
  it("filters by host and result and pages through older entries", async () => {
    const { browser, domain, hosts, repositories } = await setup();
    const { host } = await hosts.create(SYSTEM, { domainId: domain().id, hostname: "home" });
    for (let i = 0; i < UPDATE_LOG_PAGE_SIZE + 1; i++) {
      repositories.updateLog.append({
        hostId: i === 0 ? null : host.id,
        result: i % 2 === 0 ? "good" : "badauth",
        message: `entry ${i}`,
        sentIpv4: null,
        sentIpv6: null,
        callerIp: "9.9.9.9",
        userAgent: null,
      });
    }

    const first = await text(await browser.get("/updates"));
    expect(first).toContain("Older entries");
    expect(first).toContain("entry 50");
    expect(first).not.toContain("entry 0<");

    const older = await text(await browser.get("/updates?before=2"));
    expect(older).toContain("entry 0");
    expect(older).toContain('<span class="muted">–</span>');
    expect(older).not.toContain("Older entries");

    const filtered = await text(await browser.get(`/updates?host=${host.id}&result=badauth`));
    expect(filtered).toContain(`<option value="${host.id}" selected>`);
    expect(filtered).toContain('<option value="badauth" selected>');
    expect(filtered).not.toContain('<span class="badge ok">good</span>');

    expect(await text(await browser.get("/updates?result=bogus&host=x"))).toContain("Update log");
    expect(await text(await browser.get("/updates?result=911"))).toContain(
      "No matching update requests.",
    );
  });

  it("links to older entries with the filters kept", async () => {
    const { browser, domain, hosts, repositories } = await setup();
    const { host } = await hosts.create(SYSTEM, { domainId: domain().id, hostname: "home" });
    for (let i = 0; i < UPDATE_LOG_PAGE_SIZE; i++) {
      repositories.updateLog.append({
        hostId: host.id,
        result: "good",
        message: "",
        sentIpv4: null,
        sentIpv6: null,
        callerIp: null,
        userAgent: null,
      });
    }

    const page = await text(await browser.get(`/updates?host=${host.id}&result=good`));

    expect(page).toContain(`href="/updates?host=${host.id}&amp;result=good&amp;before=1"`);
  });
});

describe("errors", () => {
  it("passes unexpected errors on to the error handler", async () => {
    const { browser, hosts } = await setup();
    hosts.list = () => {
      throw new Error("database is locked");
    };

    const res = await browser.get("/hosts");

    expect(res.status).toBe(500);
  });

  it.each([
    ["/hosts", { hostname: "home", domainId: "1" }],
    ["/hosts/1", {}],
    ["/cnames", { hostname: "www" }],
    ["/domains", { fqdn: "x" }],
    ["/domains/1", {}],
    ["/domains/1/delete", {}],
  ])("passes unexpected errors of %s on", async (path, fields) => {
    const { browser, domain, hosts, domains } = await setup();
    const { id } = domain();
    await hosts.create(SYSTEM, { domainId: id, hostname: "home" });
    const boom = () => {
      throw new Error("database is locked");
    };
    hosts.create = boom;
    hosts.update = boom;
    hosts.createCname = boom;
    domains.create = boom;
    domains.update = boom;
    domains.delete = boom;

    expect((await browser.send(path, fields)).status).toBe(500);
  });
});

describe("form details", () => {
  it("takes TTL, update username and owner on creation and checks every field", async () => {
    const { browser, domain, hosts, user } = await setup();
    const { id } = domain();

    const created = await browser.send("/hosts", {
      hostname: "home",
      domainId: String(id),
      ttl: "300",
      updateUsername: "router",
      ownerUserId: String(user.id),
    });
    expect(created.status).toBe(200);
    expect(hosts.list(SYSTEM)[0]).toMatchObject({
      ttl: 300,
      updateUsername: "router",
      enabled: false,
    });

    const noDomain = await text(await browser.send("/hosts", { hostname: "other" }));
    expect(noDomain).toMatch(/<select id="field-domainId" name="domainId" aria-invalid="true"/);

    const badOwner = await text(
      await browser.send("/hosts", { hostname: "other", domainId: String(id), ownerUserId: "abc" }),
    );
    expect(badOwner).toContain("the owner does not exist");

    const longText = await text(
      await browser.send("/hosts", {
        hostname: "other",
        domainId: String(id),
        description: "x".repeat(501),
      }),
    );
    expect(longText).toMatch(
      /<textarea id="field-description" name="description" rows="3" aria-invalid="true" aria-describedby="field-description-error">/,
    );
  });

  it("shows errors that belong to no single field above the form", async () => {
    const { browser, domain, hosts } = await setup();
    const { id } = domain();
    hosts.create = async () => {
      throw new ValidationError("the host name or update username is already taken");
    };

    const res = await browser.send("/hosts", { hostname: "home", domainId: String(id) });

    expect(res.status).toBe(422);
    expect(await res.text()).toContain(
      '<div class="notice danger" role="alert">the host name or update username is already taken</div>',
    );
  });

  it("edits hosts without an owner and creates CNAMEs with a TTL", async () => {
    const { browser, domain, hosts } = await setup();
    const { id } = domain();
    const { host } = await hosts.create(SYSTEM, { domainId: id, hostname: "home" });

    expect(await text(await browser.get(`/hosts/${host.id}/edit`))).toContain(
      '<option value="" selected>(none)</option>',
    );
    await browser.send("/cnames", {
      hostname: "www",
      domainId: String(id),
      targetHostId: String(host.id),
      ttl: "300",
    });
    expect(hosts.listCnames(SYSTEM)[0]?.ttl).toBe(300);
  });

  it("marks the profile in the menu on the password page", async () => {
    const { browser } = await setup();

    expect(await text(await browser.get("/account/password"))).toContain(
      '<a href="/account" aria-current="page">Profile</a>',
    );
  });
});

describe("host views", () => {
  it("shows addresses, last change and the sync state in the list", async () => {
    const { browser, domain, hosts, repositories, clock } = await setup();
    const { id } = domain();
    const { host: synced } = await hosts.create(SYSTEM, { domainId: id, hostname: "home" });
    const { host: pending } = await hosts.create(SYSTEM, { domainId: id, hostname: "office" });
    repositories.hosts.setAddresses(synced.id, { ipv4: ip("9.9.9.9") });
    clock.advance(60_000);
    repositories.hosts.setAddresses(synced.id, { ipv6: ip("2606:4700:4700::1111") });
    const key = (fqdn: string) =>
      ({ provider: "dry-run", recordName: fqdn, recordType: "A" }) as const;
    repositories.syncState.setDesired(key(synced.fqdn), "example.com", "v");
    repositories.syncState.markSynced(key(synced.fqdn), "v");
    repositories.syncState.setDesired(key(pending.fqdn), "example.com", "v");

    const list = await text(await browser.get("/hosts"));

    expect(list).toContain("<code>9.9.9.9</code><br><code>2606:4700:4700::1111</code>");
    expect(list).toContain('<time datetime="2026-12-18T09:01:00.000Z">2026-12-18 09:01 UTC</time>');
    expect(list).toContain('<span class="badge ok">in sync</span>');
    expect(list).toContain('<span class="badge warn">pending</span>');
  });

  it("marks disabled hosts and wildcard domains", async () => {
    const { browser, domains, hosts } = await setup();
    const domain = domains.create(SYSTEM, {
      fqdn: "dyndns.example.com",
      zone: "example.com",
      provider: "hetzner",
      defaultTtl: 60,
      allowWildcard: true,
    });
    const { host } = await hosts.create(SYSTEM, {
      domainId: domain.id,
      hostname: "home",
      enabled: false,
    });

    expect(await text(await browser.get(`/hosts/${host.id}`))).toContain(
      '<span class="badge warn">disabled</span>',
    );
    expect(await text(await browser.get("/domains"))).toContain("<td>yes</td>");
  });
});

describe("client configuration", () => {
  const PASSWORD_FIELD = 'name="password" type="password"';

  async function withHost(options: { role?: "admin" | "user"; withAppSecret?: boolean } = {}) {
    const web = await setup(options);
    const { host, secret } = await web.hosts.create(SYSTEM, {
      domainId: web.domain().id,
      hostname: "home",
      ownerUserId: web.user.id,
    });
    return { ...web, host, secret };
  }

  it("shows the scripts with the secret after the user's own password", async () => {
    const { browser, host, secret, repositories } = await withHost({ role: "user" });

    expect(await text(await browser.get(`/hosts/${host.id}`))).toContain(
      `<a class="button" href="/hosts/${host.id}/configuration">Client configuration</a>`,
    );
    const form = await text(await browser.get(`/hosts/${host.id}/configuration`));
    expect(form).toContain(PASSWORD_FIELD);
    expect(form).not.toContain(secret);

    const wrong = await browser.send(`/hosts/${host.id}/configuration`, { password: "wrong" });
    expect(wrong.status).toBe(422);
    const wrongPage = await wrong.text();
    expect(wrongPage).toContain("the password is wrong");
    expect(wrongPage).not.toContain(secret);

    const shown = await browser.send(`/hosts/${host.id}/configuration`, { password: PASSWORD });
    expect(shown.status).toBe(200);
    expect(shown.headers.get("cache-control")).toBe("no-store");
    expect(shown.headers.get("hx-push-url")).toBe("false");
    const page = await shown.text();
    expect(page).toContain("Client configuration for home.dyndns.example.com");
    expect(page).toContain("This page shows the update secret.");
    expect(page).toContain(`<code id="update-secret" class="secret">${secret}</code>`);
    for (const tool of ["curl", "wget", "powershell"]) {
      expect(page).toContain(`<pre id="script-${tool}" tabindex="0"`);
    }
    expect(page).toContain(`PASSWORD=&#39;${secret}&#39;`);
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      action: "host.secret_shown",
      username: "owner",
    });
  });

  it("explains why it cannot be shown, without asking for the password", async () => {
    const { browser, host, repositories } = await withHost();
    repositories.hosts.update(host.id, { updateSecretEnc: null });

    const page = await text(await browser.get(`/hosts/${host.id}/configuration`));
    expect(page).toContain(SECRET_COPY_MESSAGES["not-stored"]);
    expect(page).not.toContain(PASSWORD_FIELD);

    const posted = await browser.send(`/hosts/${host.id}/configuration`, { password: PASSWORD });
    expect(posted.status).toBe(422);
    expect(await posted.text()).toContain(SECRET_COPY_MESSAGES["not-stored"]);
  });

  it("is not available without an app secret", async () => {
    const { browser, host } = await withHost({ withAppSecret: false });

    expect(await text(await browser.get(`/hosts/${host.id}/configuration`))).toContain(
      SECRET_COPY_MESSAGES["no-app-secret"],
    );
    const renewed = await text(await browser.send(`/hosts/${host.id}/secret`));
    expect(renewed).toContain("This secret is shown only now.");
  });

  it("shows the error page for unexpected errors", async () => {
    const { browser, host, hosts } = await withHost();
    vi.spyOn(hosts, "revealSecret").mockRejectedValueOnce(new Error("disk on fire"));

    const res = await browser.send(`/hosts/${host.id}/configuration`, { password: PASSWORD });

    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("disk on fire");
  });

  it("does not exist for hosts of other users", async () => {
    const web = await setup({ role: "user" });
    const { host } = await web.hosts.create(SYSTEM, {
      domainId: web.domain().id,
      hostname: "home",
    });

    expect((await web.browser.get(`/hosts/${host.id}/configuration`)).status).toBe(404);
    const posted = await web.browser.send(`/hosts/${host.id}/configuration`, {
      password: PASSWORD,
    });
    expect(posted.status).toBe(404);
  });
});
