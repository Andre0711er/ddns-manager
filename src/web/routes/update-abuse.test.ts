/**
 * Abuse tests for the update API: floods, oversized and malformed input.
 * Each test sends requests through the real routes, as an attacker would.
 */
import { describe, expect, it, vi } from "vitest";
import { fastHasher } from "../../../test/helpers/hasher.js";
import { createUpdateApi, FQDN, PASSWORD, USERNAME } from "../../../test/helpers/update-api.js";
import type { PasswordHasher } from "../../application/ports.js";
import {
  DEFAULT_UPDATE_LIMITS,
  UPDATE_CHECKS_PER_CALLER,
} from "../../application/update-service.js";
import { VerificationGate } from "../../application/verification-gate.js";
import { MAX_HOSTNAMES_PER_REQUEST } from "../../domain/dyndns.js";

/** A hasher whose checks only finish when `release` is called, counting how many ran. */
function slowHasher() {
  const waiting: (() => void)[] = [];
  const started = { count: 0 };
  const hold = <T>(result: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      started.count++;
      waiting.push(() => result().then(resolve, reject));
    });
  const hasher: PasswordHasher = {
    hash: (secret) => fastHasher.hash(secret),
    verify: (hash, secret) => hold(() => fastHasher.verify(hash, secret)),
    verifyDummy: (secret) => hold(() => fastHasher.verifyDummy(secret)),
  };
  return {
    hasher,
    started,
    release: () => {
      for (const next of waiting.splice(0)) next();
    },
  };
}

const text = async (res: Response) => (await res.text()).trim();

describe("update API under a flood of logins", () => {
  it("checks a few passwords per caller at a time and answers 911 to the rest", async () => {
    const slow = slowHasher();
    const { request, basic, log } = await createUpdateApi({ passwordHasher: slow.hasher });
    const attempt = () =>
      request(`/nic/update?hostname=${FQDN}`, {
        headers: { authorization: basic(USERNAME, "guess") },
      });

    const flood = Array.from({ length: 50 }, attempt);
    await vi.waitFor(() => expect(slow.started.count).toBe(UPDATE_CHECKS_PER_CALLER));
    slow.release();
    const answers = await Promise.all(flood);

    expect(slow.started.count).toBe(UPDATE_CHECKS_PER_CALLER);
    const refused = answers.filter((res) => res.status === 500);
    expect(refused).toHaveLength(50 - UPDATE_CHECKS_PER_CALLER);
    expect(refused[0]?.headers.get("retry-after")).toBe("5");
    // 911 means "try again later"; abuse would make DynDNS2 clients stop for good.
    expect(await text(refused[0] as Response)).toBe("911");
    // Only the real checks count as failed logins.
    expect(log().filter((entry) => entry.result === "badauth")).toHaveLength(
      UPDATE_CHECKS_PER_CALLER,
    );
  });

  it("lets several hosts behind one address update at the same moment", async () => {
    const { request, basic, repositories, host } = await createUpdateApi();
    const second = repositories.hosts.create({
      domainId: host.domainId,
      hostname: "office",
      ttl: 60,
      updateUsername: "office-user",
      updateSecretHash: await fastHasher.hash("office-secret"),
    });

    const answers = await Promise.all([
      request(`/nic/update?hostname=${FQDN}&myip=1.1.1.9`, {
        headers: { authorization: basic() },
      }),
      request(`/nic/update?hostname=${second.fqdn}&myip=1.1.1.9`, {
        headers: { authorization: basic("office-user", "office-secret") },
      }),
    ]);

    expect(await Promise.all(answers.map(text))).toEqual(["good 1.1.1.9", "good 1.1.1.9"]);
  });

  it("answers 911 when too many callers check passwords at once, and recovers", async () => {
    const slow = slowHasher();
    const gate = new VerificationGate({ total: 2 });
    const { request, basic } = await createUpdateApi({
      passwordHasher: slow.hasher,
      verificationGate: gate,
    });
    const from = (peer: string, password = "guess") =>
      request(`/nic/update?hostname=${FQDN}&myip=1.1.1.9`, {
        headers: { authorization: basic(USERNAME, password) },
        peer,
      });

    const busy = [from("198.51.100.1"), from("198.51.100.2")];
    await vi.waitFor(() => expect(slow.started.count).toBe(2));
    const overloaded = await from("198.51.100.3", PASSWORD);
    expect(overloaded.status).toBe(500);
    expect(overloaded.headers.get("retry-after")).toBe("5");
    expect(await text(overloaded)).toBe("911");

    slow.release();
    await Promise.all(busy);
    const later = from("198.51.100.3", PASSWORD);
    await vi.waitFor(() => expect(slow.started.count).toBe(3));
    slow.release();
    expect(await text(await later)).toBe("good 1.1.1.9");
  });

  it("blocks an address after the allowed number of wrong passwords", async () => {
    const { request, basic } = await createUpdateApi();
    const attempt = () =>
      request(`/nic/update?hostname=${FQDN}`, {
        headers: { authorization: basic(USERNAME, "guess") },
      });

    for (let i = 0; i < DEFAULT_UPDATE_LIMITS.authFailures.limit; i++) {
      expect((await attempt()).status).toBe(401);
    }
    const blocked = await request(`/nic/update?hostname=${FQDN}`, {
      headers: { authorization: basic() },
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("treats a whole IPv6 /64 as one caller", async () => {
    const { request, basic } = await createUpdateApi();
    for (let i = 0; i < DEFAULT_UPDATE_LIMITS.authFailures.limit; i++) {
      await request(`/nic/update?hostname=${FQDN}`, {
        headers: { authorization: basic(USERNAME, "guess") },
        peer: `2001:db8:1:2::${(i + 1).toString(16)}`,
      });
    }

    const other = await request(`/nic/update?hostname=${FQDN}`, {
      headers: { authorization: basic() },
      peer: "2001:db8:1:2:ffff::1",
    });
    expect(other.status).toBe(429);
  });
});

describe("update API with oversized or malformed input", () => {
  it.each([
    ["no Basic scheme", "Bearer abc"],
    ["broken base64", "Basic !!!"],
    ["no colon", `Basic ${Buffer.from("user").toString("base64")}`],
    ["empty username", `Basic ${Buffer.from(":pw").toString("base64")}`],
    ["a huge username", `Basic ${Buffer.from(`${"u".repeat(8000)}:pw`).toString("base64")}`],
    [
      "a huge password",
      `Basic ${Buffer.from(`${USERNAME}:${"p".repeat(8000)}`).toString("base64")}`,
    ],
  ])("answers badauth for %s", async (_case, authorization) => {
    const { request } = await createUpdateApi();

    const res = await request(`/nic/update?hostname=${FQDN}`, { headers: { authorization } });

    expect(res.status).toBe(401);
    expect(await text(res)).toBe("badauth");
  });

  it.each([
    [
      "too many hostnames",
      `hostname=${Array.from({ length: MAX_HOSTNAMES_PER_REQUEST + 1 }, (_, i) => `h${i}.example.com`).join(",")}`,
      "numhost",
    ],
    [
      "a hostname over 253 characters",
      `hostname=${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com`,
      "notfqdn",
    ],
    ["a label over 63 characters", `hostname=${"a".repeat(64)}.example.com`, "notfqdn"],
    ["a control character", `hostname=home%00.dyndns.example.com`, "notfqdn"],
    ["no hostname", "myip=203.0.113.9", "notfqdn"],
    ["an invalid address", `hostname=${FQDN}&myip=999.1.1.1`, "badrequest"],
    ["two IPv4 addresses", `hostname=${FQDN}&myip=203.0.113.9,203.0.113.10`, "badrequest"],
    ["a private address", `hostname=${FQDN}&myip=10.0.0.1`, "badrequest"],
  ])("refuses %s without changing the host", async (_case, query, code) => {
    const { request, basic, repositories, host } = await createUpdateApi();

    const res = await request(`/nic/update?${query}`, { headers: { authorization: basic() } });

    expect(await text(res)).toBe(code);
    expect(repositories.hosts.findById(host.id)?.ipv4).toBeNull();
  });

  it("stores at most 200 characters of the user agent", async () => {
    const { request, basic, log } = await createUpdateApi();

    await request(`/nic/update?hostname=${FQDN}&myip=203.0.113.9`, {
      headers: { authorization: basic(), "user-agent": "x".repeat(10_000) },
    });

    expect(log(1)[0]?.userAgent).toHaveLength(200);
  });

  it("ignores X-Forwarded-For from untrusted peers", async () => {
    const { request, basic } = await createUpdateApi();

    const res = await request(`/nic/update?hostname=${FQDN}`, {
      headers: { authorization: basic(), "x-forwarded-for": "198.51.100.77" },
      peer: "1.1.1.50",
    });

    expect(await text(res)).toBe("good 1.1.1.50");
  });
});
