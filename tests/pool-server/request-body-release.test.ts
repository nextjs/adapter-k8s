// Contract tests verifying that an incoming POST upload body left unread by middleware
// (`x-middleware-next: 1`) completes cleanly across every downstream terminal branch:
//  - 404 (no route matched)
//  - handlerless static prerender (405) and static asset (404)
//  - external rewrite to a local loopback stub server (healthy upload, empty POST, and 502)
// without hanging, leaking buffered streams, or emitting unhandled stream/socket errors.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createDispatcher } from "../../src/pool-server/dispatch.js";
import { NEXT_REQUEST_META } from "../../src/pool-server/proxy.js";
import { createLocalResolver } from "../../src/pool-server/resolve.js";
import { createPoolServer } from "../../src/pool-server/server.js";
import type { RoutingManifest, StaticAssetEntry } from "../../src/types.js";
import { mockRouting } from "../helpers/mock-outputs.js";

const tmpDirs: string[] = [];
const openPoolServers: Array<{ stop: () => Promise<void> }> = [];
const openHttpServers: Server[] = [];

afterEach(async () => {
  await Promise.all(openPoolServers.map((s) => s.stop()));
  openPoolServers.length = 0;
  await Promise.all(openHttpServers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  openHttpServers.length = 0;
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createBufferedStream(body: Buffer | null): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (body && body.length > 0) controller.enqueue(body);
      controller.close();
    },
  });
}

async function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendPost(
  port: number,
  targetPath: string,
  chunks: readonly (string | Buffer)[],
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: targetPath,
        headers: {
          "content-type": "application/octet-stream",
          ...headers,
        },
      },
      (res) => {
        const resChunks: Buffer[] = [];
        res.on("data", (c: Buffer) => resChunks.push(c));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(resChunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.setTimeout(5_000, () => req.destroy(new Error(`POST ${targetPath} timed out`)));
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

async function startStubUpstream(
  onRequest: (req: IncomingMessage, body: Buffer) => { status: number; body: string },
): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    void readIncomingBody(req).then((body) => {
      const reply = onRequest(req, body);
      res.writeHead(reply.status, { "content-type": "text/plain; charset=utf-8" });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  openHttpServers.push(server);
  return { port: (server.address() as AddressInfo).port, server };
}

async function getUnusedLoopbackPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface HarnessOptions {
  externalUpstreamPort: number;
  unreachablePort: number;
  staticAssets: StaticAssetEntry[];
  bufferRequestBody?: boolean;
}

async function startPoolHarness(opts: HarnessOptions) {
  const middlewareCalls: Array<{ path: string; method: string; bodyUsed: boolean }> = [];
  // Middleware deliberately returns `x-middleware-next: 1` WITHOUT reading `request.body`.
  const middlewareModule = {
    handler: async (request: Request) => {
      middlewareCalls.push({
        path: new URL(request.url).pathname,
        method: request.method,
        bodyUsed: request.bodyUsed,
      });
      return new Response(null, {
        headers: {
          "x-middleware-next": "1",
          "x-mw-passed": "yes",
        },
      });
    },
  };

  const routing = mockRouting();
  const manifest: RoutingManifest = {
    buildId: "body-release-test",
    builtAt: "2026-01-01T00:00:00.000Z",
    basePath: "",
    i18n: null,
    pprRoutes: {},
    nextVersion: "16.5.1",
    middleware: { filePath: "middleware.js" },
    pathnames: ["/static-prerender", "/assets/logo.txt"],
    poolAssignments: {
      "/static-prerender": "main",
      "/assets/logo.txt": "main",
    },
    routeGraph: {
      beforeMiddleware: [],
      beforeFiles: [
        {
          sourceRegex: "^/ext-upload$",
          destination: `http://127.0.0.1:${opts.externalUpstreamPort}/receive`,
        },
        {
          sourceRegex: "^/ext-dead$",
          destination: `http://127.0.0.1:${opts.unreachablePort}/receive`,
        },
      ],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc: routing.rsc,
    },
  };

  const resolver = createLocalResolver(manifest, middlewareModule);
  const dispatcher = createDispatcher({
    handlerLoader: {
      has: () => false,
      load: async () => {
        throw new Error("unexpected handler load");
      },
      get: () => undefined,
    } as any,
    poolName: "main",
    buildId: "body-release-test",
    staticAssets: opts.staticAssets,
    externalRewritePolicy: { mode: "external-rewrite", allowLoopback: true },
    proxyTimeoutMs: 3_000,
  });

  const bufferRequestBody = opts.bufferRequestBody ?? true;
  const server = createPoolServer({
    port: 0,
    host: "127.0.0.1",
    requestLogging: false,
    onRequest: async (req, res) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) v.forEach((item) => headers.append(k, item));
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      let requestBodyStream: ReadableStream<Uint8Array>;
      if (bufferRequestBody) {
        // Mirrors src/pool-server/index.ts: buffer non-read body, stash under NEXT_REQUEST_META,
        // and pass a buffered ReadableStream into local resolution.
        const bodyBuffer =
          req.method === "GET" || req.method === "HEAD" ? null : await readIncomingBody(req);
        if (bodyBuffer !== null) {
          const meta =
            (req as IncomingMessage & { [NEXT_REQUEST_META]?: Record<string, unknown> })[
              NEXT_REQUEST_META
            ] ?? {};
          meta.actionBody = bodyBuffer;
          (req as IncomingMessage & { [NEXT_REQUEST_META]?: Record<string, unknown> })[
            NEXT_REQUEST_META
          ] = meta;
        }
        requestBodyStream = createBufferedStream(bodyBuffer);
      } else {
        // Direct streaming path without pre-buffering (exercises `pipeline(req, proxyReq)`).
        requestBodyStream = createBufferedStream(null);
      }
      const resolution = await resolver.resolve(
        url,
        headers,
        req.method ?? "GET",
        requestBodyStream,
      );
      await dispatcher.dispatch(req, res, resolution);
    },
  });

  const { port } = await server.start();
  openPoolServers.push(server);
  return { port, middlewareCalls };
}

describe("POST upload body unread by middleware (x-middleware-next: 1)", () => {
  it("finishes cleanly across 404, handlerless prerender 405, static asset 404, and external rewrites", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "body-release-"));
    tmpDirs.push(dir);
    const prerenderFile = path.join(dir, "static-prerender.html");
    const assetFile = path.join(dir, "logo.txt");
    writeFileSync(prerenderFile, "<!doctype html><html><body>Static Prerender</body></html>");
    writeFileSync(assetFile, "logo-bytes");

    const receivedUploads: Array<{
      method: string | undefined;
      path: string | undefined;
      bytes: number;
      body: string;
    }> = [];
    const upstream = await startStubUpstream((req, body) => {
      receivedUploads.push({
        method: req.method,
        path: req.url,
        bytes: body.byteLength,
        body: body.toString("utf8"),
      });
      return { status: 200, body: `received:${body.byteLength}` };
    });
    const deadPort = await getUnusedLoopbackPort();

    const { port, middlewareCalls } = await startPoolHarness({
      externalUpstreamPort: upstream.port,
      unreachablePort: deadPort,
      staticAssets: [
        {
          pathname: "/static-prerender",
          filePath: prerenderFile,
          cacheControl: "public, max-age=0, must-revalidate",
          prerender: true,
        },
        {
          pathname: "/assets/logo.txt",
          filePath: assetFile,
          cacheControl: "public, max-age=0, must-revalidate",
        },
      ],
    });

    const multiChunkUpload = Array.from({ length: 16 }, (_, i) => `chunk-${i}-${"x".repeat(4096)}`);
    const expectedUploadBytes = multiChunkUpload.reduce((sum, c) => sum + Buffer.byteLength(c), 0);

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      // 1. Downstream 404 (no route matched)
      const notFoundRes = await sendPost(port, "/missing-route", multiChunkUpload);
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers["x-mw-passed"]).toBe("yes");

      // 2. Downstream handlerless prerender (405 Method Not Allowed)
      const prerenderRes = await sendPost(port, "/static-prerender", multiChunkUpload);
      expect(prerenderRes.status).toBe(405);
      expect(prerenderRes.headers["allow"]).toBe("GET, HEAD");
      expect(prerenderRes.headers["x-mw-passed"]).toBe("yes");

      // 3. Downstream non-prerender static asset with no handler (404)
      const assetRes = await sendPost(port, "/assets/logo.txt", multiChunkUpload);
      expect(assetRes.status).toBe(404);
      expect(assetRes.headers["x-mw-passed"]).toBe("yes");

      // 4. Downstream external rewrite with full multi-chunk upload body
      const rewriteRes = await sendPost(port, "/ext-upload", multiChunkUpload);
      expect(rewriteRes.status).toBe(200);
      expect(rewriteRes.headers["x-mw-passed"]).toBe("yes");
      expect(rewriteRes.body).toBe(`received:${expectedUploadBytes}`);
      expect(receivedUploads[0]!.method).toBe("POST");
      expect(receivedUploads[0]!.path).toBe("/receive");
      expect(receivedUploads[0]!.bytes).toBe(expectedUploadBytes);

      // 5. Regression: empty POST body (`Buffer.alloc(0)` after `req` reached EOF) to external
      //    rewrite must send `content-length: 0` instead of piping an already-ended `req`.
      const emptyRewriteRes = await sendPost(port, "/ext-upload", [], { "content-length": "0" });
      expect(emptyRewriteRes.status).toBe(200);
      expect(emptyRewriteRes.body).toBe("received:0");
      expect(receivedUploads[1]!.bytes).toBe(0);

      // 6. Downstream external rewrite whose upstream refuses connection -> 502 without hanging
      const deadRewriteRes = await sendPost(port, "/ext-dead", multiChunkUpload);
      expect(deadRewriteRes.status).toBe(502);

      // Middleware ran once for each request and never consumed the body stream.
      expect(middlewareCalls).toHaveLength(6);
      expect(middlewareCalls.every((c) => !c.bodyUsed)).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("cleans up an unbuffered streaming POST upload when an external rewrite target fails", async () => {
    const deadPort = await getUnusedLoopbackPort();
    const { port } = await startPoolHarness({
      externalUpstreamPort: deadPort,
      unreachablePort: deadPort,
      staticAssets: [],
      bufferRequestBody: false,
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const payload = ["part-1-", "part-2-".repeat(1024)];
      const res = await sendPost(port, "/ext-dead", payload);
      expect(res.status).toBe(502);

      // Server must remain healthy after tearing down the failed streaming upload.
      const followUp = await sendPost(port, "/still-missing", ["after-502"]);
      expect(followUp.status).toBe(404);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
