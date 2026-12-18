import { describe, expect, it } from "vitest";
import { createUpdateApi, FQDN } from "../../../test/helpers/update-api.js";
import { parseBasicAuth, UPDATE_PATHS } from "./update.js";

describe("parseBasicAuth", () => {
  const encode = (value: string) => `Basic ${Buffer.from(value).toString("base64")}`;

  it("decodes user and password, keeping colons in the password", () => {
    expect(parseBasicAuth(encode("user:pa:ss"))).toEqual({ username: "user", password: "pa:ss" });
    expect(parseBasicAuth(encode("user:"))).toEqual({ username: "user", password: "" });
    expect(parseBasicAuth(`basic   ${Buffer.from("u:p").toString("base64")}  `)).toEqual({
      username: "u",
      password: "p",
    });
    expect(parseBasicAuth(encode("jürgen:pässwort"))).toEqual({
      username: "jürgen",
      password: "pässwort",
    });
  });

  it.each([
    ["no header", undefined],
    ["another scheme", "Bearer abc"],
    ["no colon", encode("userpass")],
    ["an empty user", encode(":pass")],
    ["invalid base64", "Basic ***"],
    ["only the scheme", "Basic"],
  ])("returns null for %s", (_, header) => {
    expect(parseBasicAuth(header)).toBeNull();
  });
});

describe("update routes", () => {
  it.each(UPDATE_PATHS)("updates via %s", async (path) => {
    const { request, basic } = await createUpdateApi();

    const res = await request(`${path}?hostname=${FQDN}`, { headers: { authorization: basic() } });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("good 9.9.9.9\n");
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("challenges clients that send no credentials", async () => {
    const { request } = await createUpdateApi();

    const res = await request(`/nic/update?hostname=${FQDN}`);

    expect(res.status).toBe(401);
    expect(await res.text()).toBe("badauth\n");
    expect(res.headers.get("www-authenticate")).toBe('Basic realm="ddns-manager", charset="UTF-8"');
  });

  it("rejects wrong credentials with 401", async () => {
    const { request, basic } = await createUpdateApi();

    const res = await request(`/nic/update?hostname=${FQDN}`, {
      headers: { authorization: basic("home-user", "wrong") },
    });

    expect(res.status).toBe(401);
    expect(await res.text()).toBe("badauth\n");
  });

  it("uses X-Forwarded-For only from trusted proxies", async () => {
    const { request, basic, repositories, host } = await createUpdateApi({
      trustedProxies: ["172.16.0.0/12"],
    });
    const headers = { authorization: basic(), "x-forwarded-for": "1.1.1.1" };

    expect(
      await (
        await request(`/update?hostname=${FQDN}`, { headers, peer: "149.112.112.112" })
      ).text(),
    ).toBe("good 149.112.112.112\n");
    expect(
      await (await request(`/update?hostname=${FQDN}`, { headers, peer: "172.18.0.5" })).text(),
    ).toBe("good 1.1.1.1\n");
    expect(repositories.hosts.findById(host.id)?.ipv4?.text).toBe("1.1.1.1");
  });

  it("updates IPv6 from an IPv6 caller and keeps IPv4", async () => {
    const { request, basic } = await createUpdateApi();
    const headers = { authorization: basic() };

    await request(`/update?hostname=${FQDN}`, { headers, peer: "::ffff:9.9.9.9" });
    const res = await request(`/update?hostname=${FQDN}`, { headers, peer: "2620:fe::fe" });

    expect(await res.text()).toBe("good 9.9.9.9,2620:fe::fe\n");
  });

  it("answers badrequest when the caller address is unknown and none is sent", async () => {
    const { app, basic } = await createUpdateApi();

    const res = await app.request(`/update?hostname=${FQDN}`, {
      headers: { authorization: basic() },
    });

    expect(res.status).toBe(400);
    expect(await res.text()).toBe("badrequest\n");
  });

  it("sends Retry-After when a host is rate limited", async () => {
    const { request, basic, clock } = await createUpdateApi({
      limits: {
        authFailures: { limit: 10, windowMs: 60_000 },
        hostRequests: { limit: 1, windowMs: 60_000 },
      },
    });
    const headers = { authorization: basic() };
    await request(`/update?hostname=${FQDN}`, { headers });
    clock.advance(500);

    const res = await request(`/update?hostname=${FQDN}`, { headers });

    expect(res.status).toBe(429);
    expect(await res.text()).toBe("abuse\n");
    expect(res.headers.get("retry-after")).toBe("60");
  });

  it("ignores query credentials unless they are enabled", async () => {
    const query = `/update?hostname=${FQDN}&username=home-user&password=s3cr%3Aet`;

    const disabled = await createUpdateApi();
    expect((await disabled.request(query)).status).toBe(401);

    const enabled = await createUpdateApi({ allowQueryCredentials: true });
    expect(await (await enabled.request(query)).text()).toBe("good 9.9.9.9\n");
    expect((await enabled.request(`/update?hostname=${FQDN}&username=home-user`)).status).toBe(401);
  });

  it("prefers the Authorization header over query credentials", async () => {
    const { request, basic } = await createUpdateApi({ allowQueryCredentials: true });

    const res = await request(`/update?hostname=${FQDN}&username=home-user&password=wrong`, {
      headers: { authorization: basic() },
    });

    expect(res.status).toBe(200);
  });

  it("answers like the Go original in legacy style", async () => {
    const { request, basic } = await createUpdateApi({ style: "legacy" });
    const headers = { authorization: basic() };

    expect(await (await request(`/update?hostname=${FQDN}`, { headers })).text()).toBe("good\n");
    expect(await (await request(`/update?hostname=${FQDN}`, { headers })).text()).toBe("good\n");
    const bad = await request("/update?hostname=home", { headers });
    expect([bad.status, await bad.text()]).toEqual([400, "notfqdn\n"]);
  });

  it("rejects other methods", async () => {
    const { request, basic } = await createUpdateApi();

    const res = await request(`/update?hostname=${FQDN}`, {
      method: "POST",
      headers: { authorization: basic() },
    });

    expect(res.status).toBe(404);
  });

  it("keeps the legacy /ping health check", async () => {
    const { request } = await createUpdateApi();

    const res = await request("/ping");

    expect(await res.json()).toEqual({ message: "OK" });
  });
});
