import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeClock, START } from "../../../test/helpers/clock.js";
import { WebhookSendError } from "../../application/errors.js";
import { type Cidr, parseCidr, type parseIp } from "../../domain/ip.js";
import {
  BlockedTargetError,
  type DnsLookup,
  EXCERPT_BYTES,
  guardLookup,
  HttpWebhookSender,
  type HttpWebhookSenderOptions,
} from "./http-sender.js";
import { verifyWebhook } from "./signature.js";

const SECRET = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
const TLS = new URL("../../../test/fixtures/tls/", import.meta.url);
const cert = readFileSync(new URL("cert.pem", TLS), "utf8");
const key = readFileSync(new URL("key.pem", TLS), "utf8");

const cidrs = (...entries: string[]): Cidr[] => entries.map((entry) => parseCidr(entry) as Cidr);

interface Received {
  readonly method: string | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

type Responder = (req: IncomingMessage, res: ServerResponse) => void;

const servers: (http.Server | https.Server)[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function serve(
  respond: Responder = (_req, res) => res.end("ok"),
  tls = false,
): Promise<{ port: number; received: Received[] }> {
  const received: Received[] = [];
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      respond(req, res);
    });
  };
  const server = tls ? https.createServer({ cert, key }, handler) : http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, received };
}

function sender(options: Partial<HttpWebhookSenderOptions> = {}) {
  let tick = 0;
  return new HttpWebhookSender({
    allowedTargets: cidrs("127.0.0.1"),
    userAgent: "ddns-manager/test",
    clock: createFakeClock(),
    now: () => (tick += 25),
    ...options,
  });
}

const request = (url: string, body = '{"type":"webhook.test"}') => ({
  url,
  messageId: "evt_01JFQ7Z3K2M8X4N6P9R1S5T7V0",
  body,
  secret: SECRET,
});

/** Resolves every name to the given addresses. */
const resolvingTo =
  (...addresses: string[]): DnsLookup =>
  (_hostname, _options, callback) =>
    callback(
      null,
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    );

describe("HttpWebhookSender.send", () => {
  it("posts the signed event and reports the response", async () => {
    const { port, received } = await serve((_req, res) => {
      res.writeHead(202);
      res.end("accepted");
    });

    const response = await sender().send(request(`http://127.0.0.1:${port}/hook?x=1`));

    expect(response).toEqual({ status: 202, durationMs: 25, excerpt: "accepted" });
    const [message] = received;
    expect(message?.method).toBe("POST");
    expect(message?.body).toBe('{"type":"webhook.test"}');
    expect(message?.headers).toMatchObject({
      "webhook-id": "evt_01JFQ7Z3K2M8X4N6P9R1S5T7V0",
      "webhook-timestamp": String(START / 1000),
      "content-type": "application/json",
      "content-length": "23",
      "user-agent": "ddns-manager/test",
    });
    expect(
      verifyWebhook(
        SECRET,
        {
          id: message?.headers["webhook-id"] as string,
          timestamp: message?.headers["webhook-timestamp"] as string,
          signature: message?.headers["webhook-signature"] as string,
        },
        message?.body as string,
        START / 1000,
      ),
    ).toBe(true);
  });

  it("keeps only the start of a long response", async () => {
    const { port } = await serve((_req, res) => res.end("x".repeat(5 * EXCERPT_BYTES)));

    const response = await sender().send(request(`http://127.0.0.1:${port}/`));

    expect(response.excerpt).toBe("x".repeat(EXCERPT_BYTES));
  });

  it("keeps what arrived when the receiver breaks off the response", async () => {
    const { port } = await serve((_req, res) => {
      res.writeHead(500, { "content-length": "100" });
      res.write("partial");
      setTimeout(() => res.socket?.destroy(), 10);
    });

    const response = await sender().send(request(`http://127.0.0.1:${port}/`));

    expect(response).toMatchObject({ status: 500, excerpt: "partial" });
  });

  it("passes on Retry-After for 429 and 503 only", async () => {
    const statuses = [429, 503, 500];
    const { port } = await serve((_req, res) => {
      res.writeHead(statuses.shift() as number, { "retry-after": "120" });
      res.end();
    });
    const url = `http://127.0.0.1:${port}/`;
    const s = sender();

    expect(await s.send(request(url))).toMatchObject({ status: 429, retryAfterMs: 120_000 });
    expect(await s.send(request(url))).toMatchObject({ status: 503, retryAfterMs: 120_000 });
    expect(await s.send(request(url))).not.toHaveProperty("retryAfterMs");
  });

  it("speaks HTTPS and checks the certificate against the host name", async () => {
    const { port, received } = await serve(undefined, true);
    const url = `https://hooks.test:${port}/hook`;

    const response = await sender({ ca: cert, lookup: resolvingTo("127.0.0.1") }).send(
      request(url),
    );
    expect(response.status).toBe(200);
    expect(received).toHaveLength(1);

    await expect(sender({ lookup: resolvingTo("127.0.0.1") }).send(request(url))).rejects.toThrow(
      /^request failed: self-signed certificate.*\(DEPTH_ZERO_SELF_SIGNED_CERT\)$/,
    );
  });

  it("blocks targets that resolve to addresses that are not allowed", async () => {
    const { port, received } = await serve();

    await expect(
      sender({ allowedTargets: [], lookup: resolvingTo("127.0.0.1") }).send(
        request(`https://hooks.test:${port}/`),
      ),
    ).rejects.toThrow(
      new WebhookSendError(
        "blocked: hooks.test resolves to 127.0.0.1: 127.0.0.1 is not a public address and not in DDNS_WEBHOOK_ALLOWED_TARGETS",
      ),
    );
    await expect(
      sender({ lookup: resolvingTo("127.0.0.1", "10.1.2.3") }).send(
        request(`http://hooks.test:${port}/`),
      ),
    ).rejects.toThrow(
      "blocked: hooks.test resolves to 10.1.2.3: plain HTTP is only allowed for targets in DDNS_WEBHOOK_ALLOWED_TARGETS (10.1.2.3 is not)",
    );
    await expect(sender().send(request("https://10.0.0.1/"))).rejects.toThrow(
      "blocked: 10.0.0.1 is not a public address and not in DDNS_WEBHOOK_ALLOWED_TARGETS",
    );
    expect(received).toEqual([]);
  });

  it("reports DNS failures, refused connections and timeouts", async () => {
    const notFound: DnsLookup = (hostname, _options, callback) =>
      callback(
        Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }),
        [],
      );
    await expect(
      sender({ lookup: notFound }).send(request("https://nowhere.test/")),
    ).rejects.toThrow("request failed: getaddrinfo ENOTFOUND nowhere.test");

    const { port } = await serve();
    await new Promise<void>((resolve) => (servers.pop() as http.Server).close(() => resolve()));
    await expect(sender().send(request(`http://127.0.0.1:${port}/`))).rejects.toThrow(
      `request failed: connect ECONNREFUSED 127.0.0.1:${port}`,
    );

    const silent = await serve(() => {});
    await expect(
      sender({ timeoutMs: 50 }).send(request(`http://127.0.0.1:${silent.port}/`)),
    ).rejects.toThrow("timed out after 50 ms");
  });

  it("passes the caller's abort on unchanged", async () => {
    const { port } = await serve(() => {});
    const controller = new AbortController();
    const reason = new Error("shutting down");
    setTimeout(() => controller.abort(reason), 20);

    await expect(
      sender().send(request(`http://127.0.0.1:${port}/`), controller.signal),
    ).rejects.toBe(reason);
  });

  it("works with the default DNS, clock and timer", async () => {
    const { port } = await serve();
    const plain = new HttpWebhookSender({
      allowedTargets: cidrs("127.0.0.1", "::1"),
      userAgent: "ddns-manager/test",
    });

    const response = await plain.send(request(`http://localhost:${port}/`));

    expect(response.status).toBe(200);
    expect(response.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("HttpWebhookSender.checkUrl", () => {
  const check = (url: string) => sender({ allowedTargets: cidrs("192.168.1.10") }).checkUrl(url);

  it.each([
    ["https://hooks.example.com/ddns", null],
    ["https://9.9.9.9/hook", null],
    ["https://[2606:4700:4700::1111]/hook", null],
    ["http://192.168.1.10:5678/webhook/ddns", null],
    ["http://n8n.internal/webhook", null],
    ["not a url", "not a valid URL"],
    ["ftp://hooks.example.com/", "only http and https URLs are supported"],
    ["https://user:pass@hooks.example.com/", "credentials in the URL are not allowed"],
    [
      "http://9.9.9.9/hook",
      "plain HTTP is only allowed for targets in DDNS_WEBHOOK_ALLOWED_TARGETS (9.9.9.9 is not)",
    ],
    ["https://[::1]/hook", "::1 is not a public address and not in DDNS_WEBHOOK_ALLOWED_TARGETS"],
    [
      "https://169.254.169.254/latest/meta-data",
      "169.254.169.254 is not a public address and not in DDNS_WEBHOOK_ALLOWED_TARGETS",
    ],
  ])("%s → %j", (url, problem) => {
    expect(check(url)).toBe(problem);
  });
});

describe("guardLookup", () => {
  const allowOnly = (text: string) => (ip: { text: string }) =>
    ip.text === text ? null : `${ip.text} is not allowed`;
  const run = (
    lookup: DnsLookup,
    options: { all?: boolean; family?: number },
    problemFor = allowOnly("9.9.9.9"),
  ) =>
    new Promise<unknown[]>((resolve) => {
      const guarded = guardLookup(lookup, problemFor) as unknown as (
        hostname: string,
        options: object,
        callback: (...args: unknown[]) => void,
      ) => void;
      guarded("hooks.test", options, (...args) => resolve(args));
    });

  it("answers in the shape the caller asked for", async () => {
    const lookup = resolvingTo("9.9.9.9");
    expect(await run(lookup, { all: true })).toEqual([null, [{ address: "9.9.9.9", family: 4 }]]);
    expect(await run(lookup, {})).toEqual([null, "9.9.9.9", 4]);
  });

  it("passes a family hint on and ignores other values", async () => {
    const seen: object[] = [];
    const lookup: DnsLookup = (hostname, options, callback) => {
      seen.push(options);
      resolvingTo("9.9.9.9")(hostname, options, callback);
    };

    await run(lookup, { family: 6 });
    await run(lookup, { family: 0 });

    expect(seen).toEqual([{ all: true, family: 6 }, { all: true }]);
  });

  it("fails for blocked, unparsable or missing addresses", async () => {
    const [blocked] = await run(resolvingTo("9.9.9.9", "1.1.1.1"), { all: true });
    expect(blocked).toBeInstanceOf(BlockedTargetError);
    expect((blocked as Error).message).toBe(
      "hooks.test resolves to 1.1.1.1: 1.1.1.1 is not allowed",
    );

    const [odd] = await run(resolvingTo("not-an-ip"), {});
    expect((odd as Error).message).toBe(
      "hooks.test resolves to not-an-ip: unexpected address not-an-ip",
    );

    const [none] = await run(resolvingTo(), {});
    expect((none as Error).message).toBe("hooks.test does not resolve to any address");
  });

  it("checks addresses with the given rule", async () => {
    const problemFor = (ip: ReturnType<typeof parseIp>) => (ip?.family === 6 ? null : "only IPv6");
    expect(await run(resolvingTo("2606:4700:4700::1111"), {}, problemFor as never)).toEqual([
      null,
      "2606:4700:4700::1111",
      6,
    ]);
  });
});
