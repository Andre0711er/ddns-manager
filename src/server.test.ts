import { EventEmitter } from "node:events";
import { connect, createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../test/helpers/logger.js";
import { HTTP_LIMITS, registerShutdown, SHUTDOWN_SIGNALS, startServer } from "./server.js";
import { createApp } from "./web/app.js";

describe("startServer", () => {
  it("listens on the given host and serves the app", async () => {
    const { logger, entries } = createTestLogger();
    const server = await startServer({
      app: createApp({ logger }),
      port: 0,
      host: "127.0.0.1",
      logger,
    });

    try {
      const res = await fetch(`http://127.0.0.1:${server.address.port}/healthz`);
      expect(await res.json()).toEqual({ status: "ok" });
      expect(server.address.address).toBe("127.0.0.1");
      expect(entries).toContainEqual(
        expect.objectContaining({ msg: "http server listening", port: server.address.port }),
      );
    } finally {
      await server.close();
    }
  });

  /** Sends raw bytes and resolves with everything the server answers until it closes. */
  const raw = (port: number, data: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => socket.write(data));
      let answer = "";
      socket.on("data", (chunk) => {
        answer += chunk.toString();
      });
      socket.on("close", () => resolve(answer));
      socket.on("error", reject);
      socket.setTimeout(5000, () => socket.destroy(new Error("no answer")));
    });

  it("refuses oversized request headers", async () => {
    const { logger } = createTestLogger();
    const server = await startServer({
      app: createApp({ logger }),
      port: 0,
      host: "127.0.0.1",
      logger,
    });
    try {
      const answer = await raw(
        server.address.port,
        `GET /update?hostname=${"a".repeat(HTTP_LIMITS.maxHeaderSize)} HTTP/1.1\r\nHost: x\r\n\r\n`,
      );
      expect(answer).toMatch(/^HTTP\/1\.1 431 /);
    } finally {
      await server.close();
    }
  });

  it("cuts off clients that send their headers too slowly", async () => {
    const { logger } = createTestLogger();
    const server = await startServer({
      app: createApp({ logger }),
      port: 0,
      host: "127.0.0.1",
      logger,
      limits: { headersTimeout: 200, requestTimeout: 300, connectionsCheckingInterval: 50 },
    });
    try {
      const answer = await raw(server.address.port, "GET /healthz HTTP/1.1\r\nHost: x\r\n");
      expect(answer).toMatch(/^HTTP\/1\.1 408 /);
    } finally {
      await server.close();
    }
  });

  it("lets Node.js choose the address when no host is set", async () => {
    const { logger } = createTestLogger();
    const server = await startServer({
      app: createApp({ logger }),
      port: 0,
      host: undefined,
      logger,
    });

    await server.close();
    expect(server.address.port).toBeGreaterThan(0);
  });

  it("rejects when the port is already in use", async () => {
    const { logger } = createTestLogger();
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const { port } = blocker.address() as { port: number };

    try {
      await expect(
        startServer({ app: createApp({ logger }), port, host: "127.0.0.1", logger }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      blocker.close();
    }
  });

  it("fails close() when the server is already closed", async () => {
    const { logger } = createTestLogger();
    const server = await startServer({
      app: createApp({ logger }),
      port: 0,
      host: "127.0.0.1",
      logger,
    });

    await server.close();
    await expect(server.close()).rejects.toMatchObject({ code: "ERR_SERVER_NOT_RUNNING" });
  });
});

describe("registerShutdown", () => {
  it.each(SHUTDOWN_SIGNALS)("closes the server and exits 0 on %s", async (signal) => {
    const { logger, entries } = createTestLogger();
    const signals = new EventEmitter();
    const close = vi.fn(() => Promise.resolve());
    const exit = vi.fn();

    registerShutdown(signals, { close }, logger, exit);
    signals.emit(signal);

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(close).toHaveBeenCalledOnce();
    expect(entries).toContainEqual(expect.objectContaining({ msg: "shutting down", signal }));
  });

  it("shuts down only once when several signals arrive", async () => {
    const { logger } = createTestLogger();
    const signals = new EventEmitter();
    const close = vi.fn(() => Promise.resolve());
    const exit = vi.fn();

    registerShutdown(signals, { close }, logger, exit);
    signals.emit("SIGTERM");
    signals.emit("SIGINT");

    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });

  it("exits 1 and logs when closing fails", async () => {
    const { logger, entries } = createTestLogger();
    const signals = new EventEmitter();
    const exit = vi.fn();

    registerShutdown(signals, { close: () => Promise.reject(new Error("stuck")) }, logger, exit);
    signals.emit("SIGTERM");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "error", msg: "shutdown failed" }),
    );
  });
});
