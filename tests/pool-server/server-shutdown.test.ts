// tests/pool-server/server-shutdown.test.ts
// N41: the pool's shutdown path could never reach `process.exit(0)`.
//
// `server.close()` has two behaviors that the three-line `await server.close(); process.exit(0)`
// shutdown could not survive:
//   • it REJECTS with ERR_SERVER_NOT_RUNNING when the server is already closing, so a second
//     SIGTERM produced an unhandled rejection rather than an exit;
//   • it does not RESOLVE while any connection is open — an idle keep-alive socket is enough,
//     and a streaming response guarantees it — so the exit was unreachable and every rollout
//     waited out `terminationGracePeriodSeconds` and died to SIGKILL.
// `stop()` is the settle-always form the signal handler now uses. Real sockets throughout: the
// bug only exists at the socket layer, so a mock could not have caught it.
import { replaySteps } from "../verification/model-mutations/replay.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import net from "node:net";
import { createServer, get as httpGet, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createPoolServer } from "../../src/pool-server/server.js";
import { handleWebSocketUpgrade } from "../../src/pool-server/websocket-upgrade.js";
import { INTERNAL_DISPATCH_PROOF_HEADER } from "../../src/routing-common.js";
import { signDispatch } from "../helpers/dispatch-proof.js";

let pool: ReturnType<typeof createPoolServer> | null = null;
afterEach(async () => {
  if (pool) {
    await pool.stop({ graceMs: 200 });
    pool = null;
  }
  vi.restoreAllMocks();
});

/**
 * The single "drain complete" line is the whole post-incident record of a rollout, so its counts
 * are asserted as parsed numbers rather than as a substring match.
 */
function captureDrainLog(): () => Record<string, number> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  return () => {
    const line = lines.find((value) => value.includes("drain complete"));
    if (!line) throw new Error(`no drain-complete log line in: ${JSON.stringify(lines)}`);
    const counts: Record<string, number> = {};
    for (const [, key, value] of line.matchAll(/([A-Za-z]+)=(\d+)/g)) {
      if (key !== undefined) counts[key] = Number(value);
    }
    return counts;
  };
}

describe("createPoolServer().stop()", () => {
  it("tracks upgraded sockets and closes them with WebSocket 1001 after the grace window", async () => {
    pool = createPoolServer({
      onRequest: () => undefined,
      onUpgrade: (_req, socket) => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        );
        return "accepted-local";
      },
      port: 0,
    });
    const { port } = await pool.start();
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(
      "GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n" +
        "Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n\r\n",
    );
    await new Promise<void>((resolve) => socket.once("data", () => resolve()));

    await pool.stop({ graceMs: 80 });
    const received = Buffer.concat(chunks);
    expect(received.toString("latin1")).toContain("101 Switching Protocols");
    expect(received.subarray(-4)).toEqual(Buffer.from([0x88, 0x02, 0x03, 0xe9]));
    socket.destroy();
    pool = null;
  });

  it("applies the same proof-gated request boundary to upgrade traffic", async () => {
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    pool = createPoolServer({
      onRequest: () => undefined,
      onUpgrade: (req, socket) => {
        seen.push({ ...req.headers });
        socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
        return "rejected";
      },
      internalSecret: "correct-secret",
      port: 0,
    });
    const { port } = await pool.start();

    const send = (proof: string) =>
      new Promise<void>((resolve, reject) => {
        const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
          socket.write(
            "GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n" +
              "Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
              "Sec-WebSocket-Version: 13\r\nX-Output-Id: /admin\r\n" +
              `X-Internal-Dispatch-Proof: ${proof}\r\n\r\n`,
          );
        });
        socket.on("data", () => undefined);
        socket.once("close", () => resolve());
        socket.once("error", reject);
      });

    const signed = signDispatch(
      "correct-secret",
      "GET",
      "/socket",
      { "x-output-id": "/admin" },
      { authority: "localhost" },
    );
    await send("invalid-proof");
    await send(signed[INTERNAL_DISPATCH_PROOF_HEADER]!);
    expect(seen[0]?.["x-output-id"]).toBeUndefined();
    expect(seen[1]?.["x-output-id"]).toBe("/admin");
    expect(seen[0]?.[INTERNAL_DISPATCH_PROOF_HEADER]).toBeUndefined();
    expect(seen[1]?.[INTERNAL_DISPATCH_PROOF_HEADER]).toBeUndefined();
  });

  it("settles with an idle keep-alive connection open (close() alone would not)", async () => {
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      },
      port: 0,
    });
    const { port } = await pool.start();

    // A real keep-alive agent: the socket stays open after the response completes, which is the
    // state every pool pod is in when SIGTERM arrives.
    const http = await import("node:http");
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/x", agent }, (res) => {
        res.resume();
        res.on("end", () => resolve());
      });
      req.on("error", reject);
    });

    // Bounded by the test timeout: before the fix this is exactly where shutdown hung.
    await pool.stop({ graceMs: 500 });
    agent.destroy();
    pool = null;
  });

  it("lets a finite stream finish after the old halfway cutoff", async () => {
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.flushHeaders();
        res.write("first\n");
        // With graceMs=500 the former halfway close fired at 250ms and truncated this response.
        setTimeout(() => res.end("last\n"), 350);
      },
      port: 0,
    });
    const { port } = await pool.start();

    let responseStarted!: () => void;
    const started = new Promise<void>((resolve) => (responseStarted = resolve));
    const body = new Promise<string>((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port, path: "/finite" }, (res) => {
        let value = "";
        responseStarted();
        res.on("data", (chunk) => (value += String(chunk)));
        res.on("end", () => resolve(value));
        res.on("aborted", () => reject(new Error("finite response aborted")));
        res.on("error", reject);
      }).on("error", reject);
    });
    await started;

    const drain = pool.stop({ graceMs: 500 });
    await expect(body).resolves.toBe("first\nlast\n");
    await drain;
    pool = null;
  });

  it("keeps SSE open for the full grace window, then ends it cleanly", async () => {
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.flushHeaders();
        const timer = setInterval(() => res.write(": heartbeat\n\n"), 20);
        res.on("close", () => clearInterval(timer));
      },
      port: 0,
    });
    const { port } = await pool.start();

    let responseStarted!: () => void;
    const started = new Promise<void>((resolve) => (responseStarted = resolve));
    let clientSawBytes = 0;
    const ended = new Promise<void>((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port, path: "/events" }, (res) => {
        responseStarted();
        res.on("data", (chunk) => (clientSawBytes += chunk.length));
        res.on("end", resolve);
        res.on("aborted", () => reject(new Error("SSE response aborted")));
        res.on("error", reject);
      }).on("error", reject);
    });
    await started;

    const drainStartedAt = Date.now();
    const drain = pool.stop({ graceMs: 300 });
    await ended;
    expect(Date.now() - drainStartedAt).toBeGreaterThanOrEqual(260);
    expect(clientSawBytes).toBeGreaterThan(0);
    await drain;
    pool = null;
  });

  it("resets an unfinished finite body at the deadline instead of authenticating truncation", async () => {
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.write("partial-body");
        // Never finishes: a normal res.end() during drain would make the client accept these bytes
        // as the complete representation even though the handler promised more.
      },
      port: 0,
    });
    const { port } = await pool.start();

    let responseStarted!: () => void;
    const started = new Promise<void>((resolve) => (responseStarted = resolve));
    const aborted = new Promise<boolean>((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port, path: "/finite-never-ends" }, (res) => {
        responseStarted();
        res.on("data", () => undefined);
        res.on("aborted", () => resolve(true));
        res.on("end", () => resolve(false));
        res.on("error", (error) => {
          if ((error as NodeJS.ErrnoException).code === "ECONNRESET") resolve(true);
          else reject(error);
        });
      }).on("error", reject);
    });
    await started;

    const drainStartedAt = Date.now();
    const drain = pool.stop({ graceMs: 180 });
    await expect(aborted).resolves.toBe(true);
    expect(Date.now() - drainStartedAt).toBeGreaterThanOrEqual(150);
    await drain;
    pool = null;
  });

  it("resets a finite body when an earlier SSE content type was removed", async () => {
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        res.setHeader("content-type", "text/event-stream");
        res.removeHeader("content-type");
        res.write("partial-body");
        // Never finishes. The final response is no longer SSE, so shutdown must reset it rather
        // than turn the partial chunked body into a cleanly terminated representation.
      },
      port: 0,
    });
    const { port } = await pool.start();

    let responseStarted!: () => void;
    const started = new Promise<void>((resolve) => (responseStarted = resolve));
    const aborted = new Promise<boolean>((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port, path: "/finite-after-sse" }, (res) => {
        responseStarted();
        res.on("data", () => undefined);
        res.on("aborted", () => resolve(true));
        res.on("end", () => resolve(false));
        res.on("error", (error) => {
          if ((error as NodeJS.ErrnoException).code === "ECONNRESET") resolve(true);
          else reject(error);
        });
      }).on("error", reject);
    });
    await started;

    const drain = pool.stop({ graceMs: 180 });
    await expect(aborted).resolves.toBe(true);
    await drain;
    pool = null;
  });

  it("rejects pipelined work that arrives on an existing connection after drain starts", async () => {
    let firstResponse!: ServerResponse;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => (firstStarted = resolve));
    let requestCount = 0;
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        requestCount += 1;
        if (requestCount === 1) {
          firstResponse = res;
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("first");
          firstStarted();
          return;
        }
        res.end("application handled second request");
      },
      port: 0,
    });
    const { port } = await pool.start();

    const socket = net.createConnection({ host: "127.0.0.1", port });
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString("latin1")));
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("GET /one HTTP/1.1\r\nHost: localhost\r\n\r\n");
    await started;

    const drain = pool.stop({ graceMs: 250 });
    socket.write("GET /two HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    firstResponse.end();
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await drain;

    expect(requestCount).toBe(1);
    expect(received).toContain("503 Service Unavailable");
    expect(received.toLowerCase()).toContain("retry-after: 1");
    socket.destroy();
    pool = null;
  });

  it("TLA replay: pool-drain counts a stalled SSE stream exactly once", async () => {
    // A client that stops reading closes its TCP receive window, so the drain's res.end() sits in
    // the socket buffer past the 250ms flush window and the response is still active when the
    // final destroy loop runs. That loop used to credit the same stream to httpForced on top of
    // the sseEnded it already had, so the categories summed to 2 for a single response.
    // Tracked through the public writable contract rather than a sleep: `drain` firing would mean
    // the buffers absorbed everything, and the wait below then fails loudly instead of asserting
    // the fixed counts against a response that actually flushed.
    const steps = replaySteps("pool-drain");
    const observed: string[] = [];
    let backpressured = false;
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        // Observe the server's actual terminal actions without changing
        // backpressure, timers or the return values of the stream methods.
        const end = res.end.bind(res);
        const destroy = res.destroy.bind(res);
        vi.spyOn(res, "end").mockImplementation(() => {
          observed.push("enterTerminalPhase");
          return end();
        });
        vi.spyOn(res, "destroy").mockImplementation((error) => {
          observed.push("forceCloseSurvivors");
          return destroy(error);
        });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        res.on("drain", () => (backpressured = false));
        // Enough volume that no loopback socket buffer can swallow the whole body — the writes
        // that do not fit stay queued in userland for as long as the client refuses to read.
        const chunk = `: ${"x".repeat(256 * 1024)}\n\n`;
        for (let index = 0; index < 96; index += 1) {
          if (!res.write(chunk)) backpressured = true;
        }
      },
      port: 0,
    });
    const { port } = await pool.start();

    const socket = net.createConnection({ host: "127.0.0.1", port });
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("GET /events HTTP/1.1\r\nHost: localhost\r\n\r\n");
    // Never read: no 'data' listener and no resume(), so the receive window fills and stays shut.
    socket.pause();
    while (!backpressured) await new Promise<void>((resolve) => setTimeout(resolve, 10));

    const readDrainLog = captureDrainLog();
    steps.take("startDrain");
    await pool.stop({ graceMs: 120 });
    const counts = readDrainLog();
    for (const action of observed) steps.take(action);
    steps.done();

    expect(counts.http).toBe(1);
    expect(counts.sseForced).toBe(1);
    expect(counts.sseEnded).toBe(0);
    expect(counts.httpForced).toBe(0);
    expect(
      counts.completed! +
        counts.clientClosed! +
        counts.sseEnded! +
        counts.sseForced! +
        counts.httpForced!,
    ).toBe(counts.http);
    socket.destroy();
    pool = null;
  });

  // N90/N91. A cross-pool tunnel (websocket-upgrade.ts proxyUpgradeToPool) is a byte pipe whose
  // framing nothing in this pod owns: a frame relayed from the sibling pool routinely spans several
  // TCP chunks, so at drain time this pool's client can hold a partially relayed frame whose header
  // already promised more payload. Writing the 1001 frame a locally owned socket gets would put
  // close-frame bytes inside that payload — the client reads a header promising N bytes and gets
  // 0x88 … instead. Real sockets and a real sibling server throughout: the corruption only exists
  // at the byte level, and a mock pipe could not have shown it.
  //
  // GRACE/TIMING NOTE, because it is what makes these tests able to fail: `stop()`'s poll loop
  // cannot break early while a socket is still tracked, so with graceMs=200 it signals at ~200ms
  // and then holds the terminal flush window (min(250, graceMs) = 200ms) until ~400ms. A sibling
  // write BEFORE 200ms therefore tests "the frame was already complete when we signalled"; a write
  // between 200ms and 400ms tests the actual mid-frame instant, where a regression splices its
  // 1001 between the two halves rather than merely appending bytes at the end.
  async function tunnelledPool(onSiblingUpgrade: (socket: Duplex) => void) {
    let siblingSocket: Duplex | undefined;
    const sibling = createServer();
    sibling.on("upgrade", (_req, socket) => {
      siblingSocket = socket;
      socket.on("error", () => undefined);
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      );
      onSiblingUpgrade(socket);
    });
    await new Promise<void>((resolve) => sibling.listen(0, "127.0.0.1", () => resolve()));
    const siblingAddress = sibling.address();
    if (!siblingAddress || typeof siblingAddress === "string") {
      throw new Error("missing sibling pool address");
    }

    const poolServer = createPoolServer({
      onRequest: () => undefined,
      onUpgrade: (req, socket, head) =>
        handleWebSocketUpgrade(
          {
            resolve: async () =>
              ({ kind: "route", pool: "chat", matchedPathname: "/socket" }) as never,
            handlerLoader: {
              has: () => true,
              get: () => ({ runtime: "nodejs", type: "APP_ROUTE" }),
              loadUpgrade: async () => undefined,
            } as never,
            poolName: "default",
            releaseName: "app",
            buildId: "b1",
            webSocketRegistryScope: {},
            resolvePoolEndpoint: () => ({
              hostname: "127.0.0.1",
              port: siblingAddress.port,
            }),
          },
          req,
          socket,
          head,
        ),
      port: 0,
    });
    pool = poolServer;
    const { port } = await poolServer.start();
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(
      "GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n" +
        "Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n\r\n",
    );
    await new Promise<void>((resolve) => socket.once("data", () => resolve()));

    return {
      stop: poolServer.stop,
      /** The relayed WebSocket byte stream, with the 101 head asserted and stripped. */
      relayedBytes() {
        const received = Buffer.concat(chunks);
        const bodyAt = received.indexOf("\r\n\r\n") + 4;
        expect(received.subarray(0, bodyAt).toString("latin1")).toContain(
          "101 Switching Protocols",
        );
        return received.subarray(bodyAt);
      },
      sibling: () => siblingSocket,
      async close() {
        socket.destroy();
        siblingSocket?.destroy();
        await new Promise<void>((resolve) => sibling.close(() => resolve()));
        pool = null;
      },
    };
  }

  it.each<[string, number, string]>([
    // [name, sibling-write delay relative to a 200ms grace, why this timing matters]
    [
      "already complete when the drain signals",
      40,
      "the accounting case: the frame finished before the signalling loop ran",
    ],
    [
      "still incomplete when the drain signals",
      260,
      "the corruption case: the signalling loop runs at ~200ms with two payload bytes owed",
    ],
  ])(
    "relays a tunnelled WebSocket's own close frame, never splicing one into a frame %s",
    async (_name, siblingWriteMs) => {
      const partialFrame = Buffer.from([0x81, 0x08, 0x61, 0x62]); // header claims 8 bytes, 2 sent
      const restOfFrame = Buffer.from("cdefgh");
      const siblingGoingAway = Buffer.from([0x88, 0x02, 0x03, 0xe9]);
      const tunnel = await tunnelledPool((socket) => socket.write(partialFrame));

      const readDrainLog = captureDrainLog();
      const drain = tunnel.stop({ graceMs: 200 });
      // The sibling pool drains too (a rollout SIGTERMs every pool of the build) and emits its own
      // 1001 at a real frame boundary. The tunnel must still be open to relay it.
      await new Promise<void>((resolve) => setTimeout(resolve, siblingWriteMs));
      tunnel.sibling()?.write(Buffer.concat([restOfFrame, siblingGoingAway]));
      await drain;

      // Exactly the relayed byte stream: the completed frame, then the sibling's close frame. An
      // injected 1001 appears appended after it (40ms) or spliced between `ab` and `cdefgh`
      // (260ms) instead.
      expect(tunnel.relayedBytes()).toEqual(
        Buffer.concat([partialFrame, restOfFrame, siblingGoingAway]),
      );

      const counts = readDrainLog();
      expect(counts.webSockets).toBe(1);
      expect(counts.tunnelled).toBe(1);
      expect(counts.signalled).toBe(0);
      expect(counts.peerClosed).toBe(0);
      expect(counts.wsForced).toBe(1);
      await tunnel.close();
    },
  );

  it.each<[string, Buffer | undefined]>([
    // [name, bytes the sibling relays before the drain]
    ["that never carried a frame", undefined],
    ["sitting between frames", Buffer.from([0x81, 0x02, 0x68, 0x69])],
  ])("injects 1001 into a tunnel %s when the peer pool is not draining", async (_name, relayed) => {
    // N91. The peer pool is a separate Deployment with its own HPA, so the ORDINARY case (a
    // front pool scaling down, one pod evicted, a rollout touching one Deployment) leaves it
    // healthy and silent — no close frame ever arrives to relay. Refusing to inject at all
    // would end these clients on ws 1006. The cursor makes the frame position knowable, so a
    // tunnel that is provably between frames gets the same clean 1001 as a local socket.
    const goingAway = Buffer.from([0x88, 0x02, 0x03, 0xe9]);
    const tunnel = await tunnelledPool((socket) => {
      if (relayed) socket.write(relayed);
    });
    // Let the relayed frame arrive and be counted before the drain reads the cursor.
    if (relayed) await new Promise<void>((resolve) => setTimeout(resolve, 50));

    const readDrainLog = captureDrainLog();
    await tunnel.stop({ graceMs: 100 });

    expect(tunnel.relayedBytes()).toEqual(
      relayed ? Buffer.concat([relayed, goingAway]) : goingAway,
    );
    const counts = readDrainLog();
    expect(counts.webSockets).toBe(1);
    expect(counts.signalled).toBe(1);
    expect(counts.tunnelled).toBe(0);
    expect(counts.peerClosed).toBe(0);
    expect(counts.wsForced).toBe(1);
    await tunnel.close();
  });

  it("does not report a server-rejected upgrade as a voluntary peer close", async () => {
    let releaseUpgrade!: (disposition: "accepted-local" | "rejected") => void;
    const disposition = new Promise<"accepted-local" | "rejected">((resolve) => {
      releaseUpgrade = resolve;
    });
    let upgradeEntered!: () => void;
    const entered = new Promise<void>((resolve) => (upgradeEntered = resolve));
    pool = createPoolServer({
      onRequest: () => undefined,
      onUpgrade: () => {
        upgradeEntered();
        return disposition;
      },
      port: 0,
    });
    const { port } = await pool.start();

    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.on("data", () => undefined);
    socket.on("error", () => undefined);
    const clientClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(
      "GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n" +
        "Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n\r\n",
    );
    await entered;

    const readDrainLog = captureDrainLog();
    const drain = pool.stop({ graceMs: 400 });
    // Resolve the handshake DURING the drain wait loop: the rejection's socket.end() is the only
    // server-initiated close that runs before the terminal WebSocket phase, and it used to leave
    // serverSignalled false so the close listener booked it as peerClosed.
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    releaseUpgrade("rejected");
    await clientClosed;
    await drain;
    const counts = readDrainLog();

    expect(counts.webSockets).toBe(1);
    expect(counts.peerClosed).toBe(0);
    pool = null;
  });

  it("does not report a throwing upgrade handler as a voluntary peer close (pool-drain.tla.ts)", async () => {
    let failUpgrade!: (err: Error) => void;
    const disposition = new Promise<"accepted-local">((_resolve, reject) => {
      failUpgrade = reject;
    });
    let upgradeEntered!: () => void;
    const entered = new Promise<void>((resolve) => (upgradeEntered = resolve));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      pool = createPoolServer({
        onRequest: () => undefined,
        onUpgrade: () => {
          upgradeEntered();
          return disposition;
        },
        port: 0,
      });
      const { port } = await pool.start();

      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.on("data", () => undefined);
      socket.on("error", () => undefined);
      const clientClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      await new Promise<void>((resolve) => socket.once("connect", resolve));
      socket.write(
        "GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n" +
          "Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n\r\n",
      );
      await entered;

      const readDrainLog = captureDrainLog();
      const drain = pool.stop({ graceMs: 400 });
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      failUpgrade(new Error("boom during upgrade"));
      await clientClosed;
      await drain;
      const counts = readDrainLog();

      expect(counts.webSockets).toBe(1);
      expect(counts.peerClosed).toBe(0);
      pool = null;
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("classifies an already-ended stalled SSE stream as sseForced, not httpForced (pool-drain.tla.ts)", async () => {
    let backpressured = false;
    let endStream!: () => void;
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        res.on("drain", () => (backpressured = false));
        // Fill past the loopback socket buffer while the client is paused.
        const chunk = `: ${"x".repeat(256 * 1024)}\n\n`;
        for (let index = 0; index < 96; index += 1) {
          if (!res.write(chunk)) backpressured = true;
        }
        endStream = () => res.end();
      },
      port: 0,
    });
    const { port } = await pool.start();

    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("GET /events HTTP/1.1\r\nHost: localhost\r\n\r\n");
    socket.pause();
    while (!backpressured) await new Promise<void>((resolve) => setTimeout(resolve, 10));

    const readDrainLog = captureDrainLog();
    // Exact pool-drain.tla.ts trace: startDrain -> handler calls res.end() during grace while
    // backpressured (writableEnded=true, writableFinished=false) -> terminal phase -> force close.
    const drain = pool.stop({ graceMs: 120 });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    endStream();
    await drain;
    const counts = readDrainLog();

    expect(counts.http).toBe(1);
    expect(counts.sseForced).toBe(1);
    expect(counts.sseEnded).toBe(0);
    expect(counts.httpForced).toBe(0);
    expect(
      (counts.completed ?? 0) +
        (counts.clientClosed ?? 0) +
        (counts.sseEnded ?? 0) +
        (counts.sseForced ?? 0) +
        (counts.httpForced ?? 0),
    ).toBe(counts.http);
    socket.destroy();
    pool = null;
  });

  it("is idempotent — a second stop() resolves instead of rejecting ERR_SERVER_NOT_RUNNING", async () => {
    pool = createPoolServer({ onRequest: () => undefined, port: 0 });
    await pool.start();
    await pool.stop({ graceMs: 200 });
    // The strict close() rejects here; that rejection was the observed unhandled error on a
    // second signal. stop() must simply resolve.
    await expect(pool.stop({ graceMs: 200 })).resolves.toBeUndefined();
    await expect(pool.close()).rejects.toThrow();
    pool = null;
  });

  it("stops accepting new connections", async () => {
    pool = createPoolServer({
      onRequest: (_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200);
        res.end("ok");
      },
      port: 0,
    });
    const { port } = await pool.start();
    await pool.stop({ graceMs: 200 });
    await expect(fetch(`http://127.0.0.1:${port}/x`)).rejects.toThrow();
    pool = null;
  });
});
