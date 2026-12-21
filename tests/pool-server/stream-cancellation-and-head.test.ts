// Transport-level stress tests for streaming route handlers:
//  1. Hard TCP RST (`socket.resetAndDestroy()`) after the first flushed chunk must cancel
//     Node, Web-Response, and Edge streaming producers promptly without hanging sockets or
//     emitting unhandled errors.
//  2. `HEAD` against a streaming route handler must preserve status/headers, emit an empty
//     body, and cancel/stop the producer promptly (while `GET` still streams the full body).
import { afterEach, describe, expect, it, vi } from "vitest";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import { createDispatcher } from "../../src/pool-server/dispatch.js";
import type { ResolveResult } from "../../src/pool-server/resolve.js";
import { createPoolServer } from "../../src/pool-server/server.js";

type AnyHandler = (req: IncomingMessage, res: ServerResponse) => unknown;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label} (${ms}ms)`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function handlerLoaderFor(
  outputId: string,
  handler: AnyHandler,
  runtime: "nodejs" | "edge" = "nodejs",
) {
  return {
    has: (id: string) => id === outputId,
    load: async () => handler,
    get: () => ({
      id: outputId,
      pathname: outputId,
      filePath: "unused",
      type: "APP_ROUTE",
      runtime,
    }),
  } as any;
}

function routeResolution(matchedPathname: string): ResolveResult {
  return {
    kind: "route",
    pool: "main",
    matchedPathname,
    routeMatches: null,
    resolvedHeaders: undefined,
  };
}

function sendHttpRequest(
  port: number,
  method: string,
  path: string,
): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.setTimeout(5_000, () => req.destroy(new Error(`${method} ${path} client timeout`)));
    req.end();
  });
}

/**
 * Connect via raw TCP, issue an HTTP/1.1 GET, wait until `first\n` arrives on the wire, then
 * send a hard TCP RST (`resetAndDestroy()`, not graceful FIN).
 */
async function connectWaitForFirstChunkAndRst(port: number, path: string): Promise<void> {
  const socket = netConnect({ host: "127.0.0.1", port });
  socket.setEncoding("utf8");
  let received = "";
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept-Encoding: identity\r\n\r\n`,
    );
    await withDeadline(
      (async () => {
        for await (const chunk of socket) {
          received += String(chunk);
          if (!received.includes("first\n")) continue;
          expect(received).toMatch(/^HTTP\/1\.1 200 /);
          // Hard TCP RST: unambiguous client abort (unlike a TCP FIN half-close).
          socket.resetAndDestroy();
          return;
        }
        throw new Error(
          `Stream closed before receiving first\\n (got: ${JSON.stringify(received)})`,
        );
      })(),
      5_000,
      `first chunk on ${path}`,
    );
  } finally {
    if (!socket.destroyed) socket.destroy();
  }
}

const activeServers: Array<{ stop: () => Promise<void> }> = [];
const activeTimers = new Set<ReturnType<typeof setInterval>>();

afterEach(async () => {
  for (const timer of activeTimers) clearInterval(timer);
  activeTimers.clear();
  await Promise.all(activeServers.map((s) => s.stop()));
  activeServers.length = 0;
});

async function startPoolWithDispatcher(
  dispatcherOptions: Parameters<typeof createDispatcher>[0],
  resolution: ResolveResult,
) {
  const dispatcher = createDispatcher(dispatcherOptions);
  const server = createPoolServer({
    port: 0,
    host: "127.0.0.1",
    requestLogging: false,
    onRequest: async (req, res) => {
      await dispatcher.dispatch(req, res, resolution);
    },
  });
  const { port } = await server.start();
  activeServers.push(server);
  return { port, server };
}

describe("hard TCP RST stream cancellation", () => {
  it("cancels a chunked Node ServerResponse producer promptly on TCP RST without hanging", async () => {
    const cancelled = deferred<void>();
    let chunksAfterFirst = 0;
    let closedAtChunks = -1;

    const { port } = await startPoolWithDispatcher(
      {
        handlerLoader: handlerLoaderFor("/api/stream", (req, res) => {
          res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          });
          res.flushHeaders();
          res.write("first\n");

          const timer = setInterval(() => {
            if (res.destroyed || res.writableEnded) {
              clearInterval(timer);
              activeTimers.delete(timer);
              return;
            }
            chunksAfterFirst += 1;
            res.write(`tick-${chunksAfterFirst}\n`);
          }, 10);
          activeTimers.add(timer);

          const onClose = () => {
            clearInterval(timer);
            activeTimers.delete(timer);
            if (closedAtChunks === -1) closedAtChunks = chunksAfterFirst;
            cancelled.resolve();
          };
          req.once("close", onClose);
          res.once("close", onClose);
        }),
        poolName: "main",
        buildId: "b1",
        staticAssets: [],
      },
      routeResolution("/api/stream"),
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      await connectWaitForFirstChunkAndRst(port, "/api/stream");
      await withDeadline(cancelled.promise, 2_000, "Node handler close after TCP RST");

      // After cancellation, the producer must have cleared its interval and stopped writing.
      expect(closedAtChunks).toBeGreaterThanOrEqual(0);
      expect(chunksAfterFirst).toBe(closedAtChunks);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("cancels an idle Web Response ReadableStream promptly on TCP RST while awaiting reader.read()", async () => {
    // Regression test: an SSE/streaming Web Response whose producer is idle after emitting its
    // first chunk previously kept `writeWebResponseToNode` blocked on `await reader.read()`
    // forever after a TCP RST because `res.once("close")` never cancelled the reader.
    const cancelled = deferred<void>();
    let cancelCalls = 0;

    const { port } = await startPoolWithDispatcher(
      {
        handlerLoader: handlerLoaderFor("/api/web-stream", () => {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("first\n"));
              // Deliberately enqueue nothing else: simulates an idle SSE stream waiting on events.
            },
            cancel() {
              cancelCalls += 1;
              cancelled.resolve();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }),
        poolName: "main",
        buildId: "b1",
        staticAssets: [],
      },
      routeResolution("/api/web-stream"),
    );

    await connectWaitForFirstChunkAndRst(port, "/api/web-stream");
    await withDeadline(cancelled.promise, 2_000, "Web ReadableStream cancel after TCP RST");
    expect(cancelCalls).toBe(1);
  });

  it("cancels an idle Edge runtime ReadableStream promptly on TCP RST", async () => {
    const cancelled = deferred<void>();
    let cancelCalls = 0;

    const { port } = await startPoolWithDispatcher(
      {
        handlerLoader: handlerLoaderFor("/api/edge-stream", () => undefined, "edge"),
        edgeRouteRunner: async () => {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("first\n"));
            },
            cancel() {
              cancelCalls += 1;
              cancelled.resolve();
            },
          });
          return {
            response: new Response(stream, {
              status: 200,
              headers: { "content-type": "text/plain; charset=utf-8" },
            }),
            waitUntil: Promise.resolve(),
          };
        },
        poolName: "main",
        buildId: "b1",
        staticAssets: [],
      },
      routeResolution("/api/edge-stream"),
    );

    await connectWaitForFirstChunkAndRst(port, "/api/edge-stream");
    await withDeadline(cancelled.promise, 2_000, "Edge ReadableStream cancel after TCP RST");
    expect(cancelCalls).toBe(1);
  });
});

describe("HEAD against a streaming route handler", () => {
  interface ProducerStats {
    chunks: number;
    cancelled: number;
    timerCleared: boolean;
  }

  function makeProducingStream(
    stats: ProducerStats,
    maxChunks: number,
  ): ReadableStream<Uint8Array> {
    const payload = new TextEncoder().encode("chunk-data\n");
    let timer: ReturnType<typeof setInterval> | undefined;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => {
          if (stats.chunks >= maxChunks) {
            if (timer) {
              clearInterval(timer);
              activeTimers.delete(timer);
            }
            stats.timerCleared = true;
            controller.close();
            return;
          }
          stats.chunks += 1;
          controller.enqueue(payload);
        }, 2);
        activeTimers.add(timer);
      },
      cancel() {
        stats.cancelled += 1;
        if (timer) {
          clearInterval(timer);
          activeTimers.delete(timer);
        }
        stats.timerCleared = true;
      },
    });
  }

  it("cancels a Web Response ReadableStream on HEAD and still streams the full body on GET", async () => {
    const MAX_CHUNKS = 20;
    const statsByRequest: ProducerStats[] = [];

    const { port } = await startPoolWithDispatcher(
      {
        handlerLoader: handlerLoaderFor("/api/web-head", () => {
          const stats: ProducerStats = { chunks: 0, cancelled: 0, timerCleared: false };
          statsByRequest.push(stats);
          return new Response(makeProducingStream(stats, MAX_CHUNKS), {
            status: 203,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "x-stream-route": "web",
            },
          });
        }),
        poolName: "main",
        buildId: "b1",
        staticAssets: [],
      },
      routeResolution("/api/web-head"),
    );

    const headRes = await sendHttpRequest(port, "HEAD", "/api/web-head");
    expect(headRes.status).toBe(203);
    expect(headRes.headers["x-stream-route"]).toBe("web");
    expect(headRes.body).toBe("");

    const headStats = statsByRequest[0]!;
    await vi.waitFor(() => {
      expect(headStats.cancelled).toBe(1);
      expect(headStats.timerCleared).toBe(true);
    });
    expect(headStats.chunks).toBeLessThan(MAX_CHUNKS);

    // Verify GET still receives every chunk without cancellation.
    const getRes = await sendHttpRequest(port, "GET", "/api/web-head");
    expect(getRes.status).toBe(203);
    expect(getRes.headers["x-stream-route"]).toBe("web");
    expect(getRes.body).toBe("chunk-data\n".repeat(MAX_CHUNKS));

    const getStats = statsByRequest[1]!;
    expect(getStats.chunks).toBe(MAX_CHUNKS);
    expect(getStats.cancelled).toBe(0);
    expect(getStats.timerCleared).toBe(true);
  });

  it("stops a Node ServerResponse streaming producer promptly on HEAD and preserves GET", async () => {
    const MAX_CHUNKS = 8;
    const headStopped = deferred<void>();
    let headChunks = 0;
    let headClosed = false;

    const { port } = await startPoolWithDispatcher(
      {
        handlerLoader: handlerLoaderFor("/api/node-head", (req, res) => {
          res.writeHead(203, {
            "content-type": "text/plain; charset=utf-8",
            "x-stream-route": "node",
          });
          res.flushHeaders();

          if (req.method === "HEAD") {
            // Simulate a streaming handler that forgot to special-case HEAD and writes on a timer
            // until the response closes: the loopback boundary must close promptly on HEAD so the
            // producer stops instead of hanging or poisoning the keep-alive agent.
            const timer = setInterval(() => {
              headChunks += 1;
              res.write(`head-${headChunks}\n`);
            }, 5);
            activeTimers.add(timer);
            res.once("close", () => {
              clearInterval(timer);
              activeTimers.delete(timer);
              headClosed = true;
              headStopped.resolve();
            });
            return;
          }

          let sent = 0;
          const timer = setInterval(() => {
            sent += 1;
            res.write(`item-${sent}\n`);
            if (sent >= MAX_CHUNKS) {
              clearInterval(timer);
              activeTimers.delete(timer);
              res.end();
            }
          }, 2);
          activeTimers.add(timer);
          res.once("close", () => {
            clearInterval(timer);
            activeTimers.delete(timer);
          });
        }),
        poolName: "main",
        buildId: "b1",
        staticAssets: [],
      },
      routeResolution("/api/node-head"),
    );

    const headRes = await sendHttpRequest(port, "HEAD", "/api/node-head");
    expect(headRes.status).toBe(203);
    expect(headRes.headers["x-stream-route"]).toBe("node");
    expect(headRes.body).toBe("");
    await withDeadline(headStopped.promise, 2_000, "Node HEAD producer close");
    expect(headClosed).toBe(true);

    // Follow-up GET must succeed cleanly (verifies loopback sockets were not poisoned).
    const getRes = await sendHttpRequest(port, "GET", "/api/node-head");
    expect(getRes.status).toBe(203);
    expect(getRes.body).toBe(
      Array.from({ length: MAX_CHUNKS }, (_, i) => `item-${i + 1}\n`).join(""),
    );
  });

  it("cancels an Edge runtime streaming ReadableStream on HEAD while GET streams in full", async () => {
    const MAX_CHUNKS = 15;
    const statsByRequest: ProducerStats[] = [];

    const { port } = await startPoolWithDispatcher(
      {
        handlerLoader: handlerLoaderFor("/api/edge-head", () => undefined, "edge"),
        edgeRouteRunner: async () => {
          const stats: ProducerStats = { chunks: 0, cancelled: 0, timerCleared: false };
          statsByRequest.push(stats);
          return {
            response: new Response(makeProducingStream(stats, MAX_CHUNKS), {
              status: 202,
              headers: { "content-type": "text/plain; charset=utf-8", "x-edge": "1" },
            }),
            waitUntil: Promise.resolve(),
          };
        },
        poolName: "main",
        buildId: "b1",
        staticAssets: [],
      },
      routeResolution("/api/edge-head"),
    );

    const headRes = await sendHttpRequest(port, "HEAD", "/api/edge-head");
    expect(headRes.status).toBe(202);
    expect(headRes.headers["x-edge"]).toBe("1");
    expect(headRes.body).toBe("");

    await vi.waitFor(() => {
      expect(statsByRequest[0]!.cancelled).toBe(1);
      expect(statsByRequest[0]!.timerCleared).toBe(true);
    });

    const getRes = await sendHttpRequest(port, "GET", "/api/edge-head");
    expect(getRes.status).toBe(202);
    expect(getRes.body).toBe("chunk-data\n".repeat(MAX_CHUNKS));
    expect(statsByRequest[1]!.cancelled).toBe(0);
  });

  it("cancels a middleware-authored streaming Response on HEAD", async () => {
    const MAX_CHUNKS = 15;
    const stats: ProducerStats = { chunks: 0, cancelled: 0, timerCleared: false };

    const { port } = await startPoolWithDispatcher(
      {
        handlerLoader: handlerLoaderFor("/unused", () => undefined),
        poolName: "main",
        buildId: "b1",
        staticAssets: [],
      },
      {
        kind: "middleware-response",
        response: new Response(makeProducingStream(stats, MAX_CHUNKS), {
          status: 201,
          headers: { "content-type": "text/plain; charset=utf-8", "x-mw-stream": "1" },
        }),
      },
    );

    const headRes = await sendHttpRequest(port, "HEAD", "/mw-stream");
    expect(headRes.status).toBe(201);
    expect(headRes.headers["x-mw-stream"]).toBe("1");
    expect(headRes.body).toBe("");

    await vi.waitFor(() => {
      expect(stats.cancelled).toBe(1);
      expect(stats.timerCleared).toBe(true);
    });
    expect(stats.chunks).toBeLessThan(MAX_CHUNKS);
  });
});
