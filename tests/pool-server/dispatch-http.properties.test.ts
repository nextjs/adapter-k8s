// tests/pool-server/dispatch-http.properties.test.ts
// End-to-end HTTP/1.1 localhost socket property fuzzing of src/pool-server/server.ts,
// src/pool-server/dispatch.ts, src/pool-server/proxy.ts, src/pool-server/http-headers.ts,
// src/pool-server/http-cache.ts, and src/pool-server/index.ts.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { fc } from "@fast-check/vitest";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import net, { type AddressInfo } from "node:net";
import dns from "node:dns";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { createPoolServer, enforceDispatchBodyBinding } from "../../src/pool-server/server.js";
import {
  createDispatcher,
  installResolvedResponseHeaders,
  type DispatcherOptions,
} from "../../src/pool-server/dispatch.js";
import {
  computeDispatchProof,
  dispatchProofInputsFromRequest,
  INTERNAL_DISPATCH_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_SECRET_HEADER,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  UNTRUSTED_NEXT_REQUEST_HEADERS,
} from "../../src/routing-common.js";
import {
  MIDDLE_CACHE_ASSET_HEADER,
  MIDDLE_CACHE_REQUEST_HEADER,
} from "../../src/pool-server/middle-cache.js";
import { STATIC_STREAM_THRESHOLD_BYTES } from "../../src/pool-server/http-cache.js";
import type { ResolveResult } from "../../src/pool-server/resolve.js";
import type { StaticAssetEntry } from "../../src/types.js";

process.env.NEXT_UNHANDLED_REJECTION_FILTER = "silent";

const REPO_ROOT = process.cwd();
const ALLOW_LOOPBACK_POLICY = { mode: "external-rewrite" as const, allowLoopback: true };

interface WireResponse {
  status: number;
  headers: IncomingMessage["headers"];
  rawHeaders: string[];
  body: Buffer;
}

function sendHttp(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string | string[]>;
  body?: Buffer | string;
  timeoutMs?: number;
}): Promise<WireResponse> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy(new Error(`HTTP request timed out: ${opts.method ?? "GET"} ${opts.path}`));
    }, opts.timeoutMs ?? 5000);
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          clearTimeout(timer);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      },
    );
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

function sendRawTcp(port: number, rawRequest: string, timeoutMs = 4000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("raw TCP request timed out"));
    }, timeoutMs);
    socket.on("connect", () => {
      socket.write(rawRequest);
    });
    socket.on("data", (c) => chunks.push(Buffer.from(c)));
    socket.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("latin1"));
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function rawHeaderNames(rawHeaders: string[]): string[] {
  const names: string[] = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    names.push(rawHeaders[i]!.toLowerCase());
  }
  return names;
}

function mixCase(s: string, mask: number): string {
  return [...s].map((ch, i) => ((mask >> (i % 16)) & 1 ? ch.toUpperCase() : ch)).join("");
}

function startRawServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  return new Promise<{ server: Server; port: number }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr) return reject(new Error("no address"));
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function noopHandlerLoader(has: (p: string) => boolean = () => false) {
  return {
    load: vi.fn().mockResolvedValue(vi.fn()),
    has: vi.fn(has),
    get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE" }),
  } as any;
}

const safeToken = fc.stringMatching(/^[a-z0-9][a-z0-9._-]{0,14}$/);
const safeHeaderVal = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,18}$/);

// ============================================================================
// Suite 1: Trust Boundary Fuzzing over Real HTTP/1.1 Sockets
// ============================================================================
describe("HTTP/1.1 trust boundary fuzzing", () => {
  const SECRET = "prop-test-internal-secret-9f2a";
  const PROOF_HEADERS = ["x-matcher-flag", "rsc"] as const;

  let pool: ReturnType<typeof createPoolServer>;
  let port: number;
  let lastSeenReqHeaders: IncomingMessage["headers"] = {};
  let responseMode:
    | { kind: "echo" }
    | {
        kind: "emit-internal";
        shape: "setHeader" | "obj" | "tuples" | "flat" | "statusMsgObj";
        headers: Array<[string, string]>;
      } = { kind: "echo" };

  beforeAll(async () => {
    pool = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      internalSecret: SECRET,
      proofHeaderNames: PROOF_HEADERS,
      requestLogging: false,
      readiness: () => ({ ready: true, reason: "ok" }),
      onRequest: async (req, res) => {
        if (req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          enforceDispatchBodyBinding(req, Buffer.concat(chunks));
        }
        lastSeenReqHeaders = { ...req.headers };

        if (responseMode.kind === "emit-internal") {
          const pairs = responseMode.headers;
          if (responseMode.shape === "setHeader") {
            for (const [k, v] of pairs) res.setHeader(k, v);
            res.end("ok");
            return;
          }
          if (responseMode.shape === "obj") {
            res.writeHead(200, Object.fromEntries(pairs));
            res.end("ok");
            return;
          }
          if (responseMode.shape === "statusMsgObj") {
            res.writeHead(200, "OK", Object.fromEntries(pairs));
            res.end("ok");
            return;
          }
          if (responseMode.shape === "tuples") {
            res.writeHead(200, pairs as unknown as Record<string, string>);
            res.end("ok");
            return;
          }
          res.writeHead(
            200,
            pairs.flatMap(([k, v]) => [k, v]) as unknown as Record<string, string>,
          );
          res.end("ok");
          return;
        }

        // Echo mode: reflect every surviving req.headers entry into both JSON body and
        // `x-echo-*` / same-name response headers to prove stripped headers cannot leak.
        const outHeaders: Record<string, string> = { "content-type": "application/json" };
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string" && k.startsWith("x-")) {
            outHeaders[k] = v;
          }
        }
        res.writeHead(200, outHeaders);
        res.end(JSON.stringify({ headers: req.headers }));
      },
    });
    port = (await pool.start()).port;
  });

  afterAll(async () => {
    await pool.stop({ graceMs: 100 });
  });

  const FORBIDDEN_CLIENT_HEADERS = [
    INTERNAL_SECRET_HEADER,
    INTERNAL_DISPATCH_PROOF_HEADER,
    ...INTERNAL_DISPATCH_HEADERS,
    ...PRERENDER_REVALIDATE_REQUEST_HEADERS,
    ...UNTRUSTED_NEXT_REQUEST_HEADERS,
    "x-middleware-custom",
    "x-middleware-request-x-admin",
    MIDDLE_CACHE_REQUEST_HEADER,
    MIDDLE_CACHE_ASSET_HEADER,
  ] as const;

  it("strips every client-forged internal/dispatch/revalidate/middleware header regardless of casing or Connection nomination and never leaks them into responses", async () => {
    responseMode = { kind: "echo" };
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.constantFrom(...FORBIDDEN_CLIENT_HEADERS), {
          minLength: 1,
          maxLength: 8,
        }),
        fc.array(fc.nat(65535), { minLength: 8, maxLength: 8 }),
        safeToken,
        fc.boolean(),
        fc.boolean(),
        async (forgedList, masks, benVal, presentRawSecret, nominateInConnection) => {
          const headers: Record<string, string> = {
            "x-client-benign": benVal,
            "x-middleware-prefetch": "1",
          };
          forgedList.forEach((h, idx) => {
            const cased = mixCase(h, masks[idx % masks.length]!);
            // Even presenting the REAL raw internal secret (v1) or bogus proof must fail closed.
            headers[cased] =
              h === INTERNAL_SECRET_HEADER && presentRawSecret ? SECRET : `forged-${idx}`;
          });
          if (nominateInConnection) {
            headers[mixCase("connection", masks[0]!)] =
              `close, ${forgedList.map((h, i) => mixCase(h, masks[i % masks.length]!)).join(", ")}`;
          }

          const res = await sendHttp({ port, method: "GET", path: "/probe-target", headers });
          expect(res.status).toBe(200);
          const parsed = JSON.parse(res.body.toString()) as { headers: Record<string, unknown> };

          // Benign + public Pages prefetch header survive
          expect(parsed.headers["x-client-benign"]).toBe(benVal);
          expect(parsed.headers["x-middleware-prefetch"]).toBe("1");

          // Every forged header must be stripped from req.headers AND absent from response headers
          for (const h of forgedList) {
            expect(Object.hasOwn(parsed.headers, h), `leaked into req.headers: ${h}`).toBe(false);
            expect(Object.hasOwn(lastSeenReqHeaders, h), `seen by handler: ${h}`).toBe(false);
            expect(res.headers[h], `leaked into response headers: ${h}`).toBeUndefined();
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("accepts valid per-request dispatch proofs and rejects any single-field tampering or body-digest mismatch", async () => {
    responseMode = { kind: "echo" };
    await fc.assert(
      fc.asyncProperty(
        safeToken,
        fc.constantFrom("ran", "skip-nomatch", "none"),
        fc.constantFrom(
          "mutate-path",
          "mutate-output-id",
          "mutate-proto",
          "mutate-revalidate",
          "mutate-body",
        ),
        safeToken,
        async (slug, mwVerdict, tamperKind, bodyText) => {
          const target = `/items/${slug}`;
          const host = `127.0.0.1:${port}`;
          const isPost = tamperKind === "mutate-body";
          const bodyBuf = Buffer.from(bodyText, "utf8");
          const signedHeaders: Record<string, string> = {
            host,
            "x-output-id": `/items/[slug]`,
            "x-mw-evaluated": mwVerdict,
            "x-upstream-pool": "ssr",
            "x-forwarded-proto": "https",
            "x-matcher-flag": "on",
          };
          const proof = computeDispatchProof(
            SECRET,
            dispatchProofInputsFromRequest(
              {
                method: isPost ? "POST" : "GET",
                target,
                headers: signedHeaders,
                proofHeaderNames: PROOF_HEADERS,
              },
              isPost ? { body: bodyBuf } : undefined,
            ),
          );

          // 1. Exact signed request is trusted
          const okRes = await sendHttp({
            port,
            method: isPost ? "POST" : "GET",
            path: target,
            headers: { ...signedHeaders, [INTERNAL_DISPATCH_PROOF_HEADER]: proof },
            ...(isPost ? { body: bodyBuf } : {}),
          });
          expect(okRes.status).toBe(200);
          const okBody = JSON.parse(okRes.body.toString()) as { headers: Record<string, string> };
          expect(okBody.headers["x-output-id"]).toBe("/items/[slug]");
          expect(okBody.headers["x-mw-evaluated"]).toBe(mwVerdict);
          // Proof header itself is always deleted before onRequest
          expect(okBody.headers[INTERNAL_DISPATCH_PROOF_HEADER]).toBeUndefined();

          // 2. Tampered request is rejected and dispatch + revalidate headers are stripped
          const tamperedHeaders: Record<string, string> = {
            ...signedHeaders,
            [INTERNAL_DISPATCH_PROOF_HEADER]: proof,
          };
          let tamperedPath = target;
          let tamperedBody = bodyBuf;
          if (tamperKind === "mutate-path") tamperedPath = `${target}-tampered`;
          else if (tamperKind === "mutate-output-id") tamperedHeaders["x-output-id"] = "/admin";
          else if (tamperKind === "mutate-proto") tamperedHeaders["x-forwarded-proto"] = "http";
          else if (tamperKind === "mutate-revalidate") {
            tamperedHeaders["x-prerender-revalidate"] = "forged-preview-id";
          } else if (tamperKind === "mutate-body") {
            tamperedBody = Buffer.from(`${bodyText}-mutated`, "utf8");
          }

          const badRes = await sendHttp({
            port,
            method: isPost ? "POST" : "GET",
            path: tamperedPath,
            headers: tamperedHeaders,
            ...(isPost ? { body: tamperedBody } : {}),
          });
          expect(badRes.status).toBe(200);
          const badBody = JSON.parse(badRes.body.toString()) as { headers: Record<string, string> };
          expect(badBody.headers["x-output-id"]).toBeUndefined();
          expect(badBody.headers["x-mw-evaluated"]).toBeUndefined();
          expect(badBody.headers["x-upstream-pool"]).toBeUndefined();
          expect(badBody.headers["x-prerender-revalidate"]).toBeUndefined();
        },
      ),
      { numRuns: 25 },
    );
  });

  it("strips internal response headers across setHeader and every writeHead argument shape while preserving x-middleware-skip", async () => {
    const INTERNAL_OUT = [
      "x-next-cache-tags",
      "x-middleware-next",
      "x-middleware-rewrite",
      "x-middleware-refresh",
      "x-middleware-override-headers",
      "x-middleware-set-cookie",
      "x-middleware-request-x-secret",
      MIDDLE_CACHE_ASSET_HEADER,
      MIDDLE_CACHE_REQUEST_HEADER,
    ] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"setHeader" | "obj" | "tuples" | "flat" | "statusMsgObj">(
          "setHeader",
          "obj",
          "tuples",
          "flat",
          "statusMsgObj",
        ),
        fc.uniqueArray(fc.constantFrom(...INTERNAL_OUT), { minLength: 1, maxLength: 5 }),
        fc.nat(65535),
        safeToken,
        async (shape, leakedNames, mask, okVal) => {
          const pairs: Array<[string, string]> = [
            ["content-type", "text/plain"],
            ["x-app-ok", okVal],
            [mixCase("x-middleware-skip", mask), "1"],
            ...leakedNames.map((n): [string, string] => [mixCase(n, mask), "secret-val"]),
          ];
          responseMode = { kind: "emit-internal", shape, headers: pairs };

          const res = await sendHttp({ port, path: "/emit-check" });
          expect(res.status).toBe(200);
          expect(res.headers["x-app-ok"]).toBe(okVal);
          expect(res.headers["x-middleware-skip"]).toBe("1");
          for (const banned of leakedNames) {
            expect(res.headers[banned], `shape=${shape} leaked ${banned}`).toBeUndefined();
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("rejects absolute-form proxy targets with 400 at the HTTP boundary", async () => {
    responseMode = { kind: "echo" };
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "http://evil.example/healthz",
          "https://evil.example/admin",
          "http://127.0.0.1/",
        ),
        async (absTarget) => {
          const raw = await sendRawTcp(
            port,
            `GET ${absTarget} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
          );
          expect(raw.startsWith("HTTP/1.1 400 ")).toBe(true);
        },
      ),
      { numRuns: 6 },
    );
  });
});

// ============================================================================
// Suite 2: GET vs HEAD Parity & Conditional Requests (If-None-Match)
// ============================================================================
describe("HTTP/1.1 GET vs HEAD parity and conditional requests", () => {
  let tmpDir: string;
  let server: Server;
  let port: number;
  let largeFilePath: string;
  let smallFilePath: string;
  let customEtagFilePath: string;
  let mixedCaseHeaderFilePath: string;
  let prerender404Path: string;

  let currentResolution: (req: IncomingMessage) => ResolveResult = () => ({ kind: "not-found" });
  let dynamicHandlerFn: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-length": "2" });
    res.end("ok");
  };

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(REPO_ROOT, ".prop-http-"));
    smallFilePath = path.join(tmpDir, "hello.txt");
    largeFilePath = path.join(tmpDir, "large.bin");
    customEtagFilePath = path.join(tmpDir, "custom-etag.txt");
    mixedCaseHeaderFilePath = path.join(tmpDir, "mixed-headers.txt");
    prerender404Path = path.join(tmpDir, "404.html");

    writeFileSync(smallFilePath, "hello static world\n");
    writeFileSync(largeFilePath, Buffer.alloc(STATIC_STREAM_THRESHOLD_BYTES + 1024, 0x5a));
    writeFileSync(customEtagFilePath, "custom etag asset");
    writeFileSync(mixedCaseHeaderFilePath, "mixed case asset bytes");
    writeFileSync(prerender404Path, "<html><body>Custom 404</body></html>");

    const staticAssets: StaticAssetEntry[] = [
      {
        pathname: "/static/hello.txt",
        filePath: smallFilePath,
        cacheControl: "public, max-age=31536000, immutable",
      },
      {
        pathname: "/static/large.bin",
        filePath: largeFilePath,
        cacheControl: "public, max-age=31536000, immutable",
      },
      {
        pathname: "/static/custom-etag.txt",
        filePath: customEtagFilePath,
        cacheControl: "public, max-age=0, must-revalidate",
        headers: { etag: '"custom-v1"' },
      },
      {
        pathname: "/static/mixed-headers.txt",
        filePath: mixedCaseHeaderFilePath,
        cacheControl: "public, max-age=0, must-revalidate",
        headers: {
          "Cache-Control": "public, max-age=120",
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Length": "999999",
        },
      },
      {
        pathname: "/404",
        filePath: prerender404Path,
        cacheControl: "public, max-age=0, must-revalidate",
        prerender: true,
      },
    ];

    const handlerLoader = {
      has: (p: string) => p === "/dynamic",
      load: async () => (req: IncomingMessage, res: ServerResponse) => dynamicHandlerFn(req, res),
      get: () => ({ runtime: "nodejs", type: "APP_ROUTE" }),
    } as any;

    const dispatcher = createDispatcher({
      handlerLoader,
      poolName: "main",
      buildId: "propbuild1",
      staticAssets,
    });

    const poolSrv = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      requestLogging: false,
      onRequest: async (req, res) => {
        await dispatcher.dispatch(req, res, currentResolution(req));
      },
    });
    const started = await poolSrv.start();
    port = started.port;
    server = poolSrv.server;
  });

  afterAll(async () => {
    await closeServer(server);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("maintains GET vs HEAD parity across small/streamed static assets, dynamic routes, and error/not-found routes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<
          "static-small" | "static-large" | "static-custom-etag" | "dynamic" | "not-found" | "error"
        >("static-small", "static-large", "static-custom-etag", "dynamic", "not-found", "error"),
        safeToken,
        fc.constantFrom(
          "public, max-age=60",
          "private, no-store",
          "public, max-age=0, must-revalidate",
        ),
        async (routeKind, dynPayload, dynCc) => {
          let reqPath = "/dynamic";
          if (routeKind === "static-small") {
            reqPath = "/static/hello.txt";
            currentResolution = () => ({
              kind: "route",
              pool: "main",
              matchedPathname: "/static/hello.txt",
              routeMatches: null,
              resolvedHeaders: undefined,
            });
          } else if (routeKind === "static-large") {
            reqPath = "/static/large.bin";
            currentResolution = () => ({
              kind: "route",
              pool: "main",
              matchedPathname: "/static/large.bin",
              routeMatches: null,
              resolvedHeaders: undefined,
            });
          } else if (routeKind === "static-custom-etag") {
            reqPath = "/static/custom-etag.txt";
            currentResolution = () => ({
              kind: "route",
              pool: "main",
              matchedPathname: "/static/custom-etag.txt",
              routeMatches: null,
              resolvedHeaders: undefined,
            });
          } else if (routeKind === "dynamic") {
            reqPath = "/dynamic";
            const buf = Buffer.from(`payload:${dynPayload}`, "utf8");
            dynamicHandlerFn = (_req, res) => {
              res.writeHead(200, {
                "content-type": "text/plain; charset=utf-8",
                "content-length": String(buf.length),
                "cache-control": dynCc,
                etag: `"dyn-${dynPayload}"`,
              });
              res.end(buf);
            };
            currentResolution = () => ({
              kind: "route",
              pool: "main",
              matchedPathname: "/dynamic",
              routeMatches: null,
              resolvedHeaders: undefined,
            });
          } else if (routeKind === "not-found") {
            reqPath = "/missing-page";
            currentResolution = () => ({ kind: "not-found" });
          } else {
            reqPath = "/bad-req";
            currentResolution = () => ({ kind: "error", status: 400 });
          }

          const [getRes, headRes] = await Promise.all([
            sendHttp({ port, method: "GET", path: reqPath }),
            sendHttp({ port, method: "HEAD", path: reqPath }),
          ]);

          expect(headRes.status).toBe(getRes.status);
          expect(headRes.body.length).toBe(0);
          expect(headRes.headers["etag"]).toBe(getRes.headers["etag"]);
          expect(headRes.headers["cache-control"]).toBe(getRes.headers["cache-control"]);
          expect(headRes.headers["content-type"]).toBe(getRes.headers["content-type"]);
          if (getRes.headers["content-length"] !== undefined) {
            expect(headRes.headers["content-length"]).toBe(getRes.headers["content-length"]);
            expect(Number(getRes.headers["content-length"])).toBe(getRes.body.length);
          }
        },
      ),
      { numRuns: 24 },
    );
  });

  it("does not emit duplicate Cache-Control or Content-Length headers when staticAsset.headers uses mixed casing", async () => {
    currentResolution = () => ({
      kind: "route",
      pool: "main",
      matchedPathname: "/static/mixed-headers.txt",
      routeMatches: null,
      resolvedHeaders: undefined,
    });
    const res = await sendHttp({ port, method: "GET", path: "/static/mixed-headers.txt" });
    expect(res.status).toBe(200);
    const names = rawHeaderNames(res.rawHeaders);
    expect(names.filter((n) => n === "cache-control")).toHaveLength(1);
    expect(names.filter((n) => n === "content-length")).toHaveLength(1);
    expect(res.headers["content-length"]).toBe(String("mixed case asset bytes".length));
    expect(res.headers["cache-control"]).toBe("public, max-age=120");
  });

  it("evaluates conditional If-None-Match (weak/strong/quoted/comma-containing/wildcard) accurately over HTTP/1.1", async () => {
    currentResolution = () => ({
      kind: "route",
      pool: "main",
      matchedPathname: "/static/hello.txt",
      routeMatches: null,
      resolvedHeaders: undefined,
    });
    const base = await sendHttp({ port, method: "GET", path: "/static/hello.txt" });
    expect(base.status).toBe(200);
    const realEtag = base.headers.etag!;
    expect(realEtag).toMatch(/^W\/"[^"]+"$/);
    const strongEtag = realEtag.replace(/^W\//, "");

    const etagBody = fc
      .array(fc.constantFrom("a", "b", "0", "1", ",", " ", "*", "W", "/", "-"), {
        minLength: 1,
        maxLength: 12,
      })
      .map((chars) => chars.join(""));

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"GET" | "HEAD">("GET", "HEAD"),
        etagBody,
        etagBody,
        fc.constantFrom<
          | "exact"
          | "weak"
          | "list-with-comma-tag"
          | "wildcard"
          | "weak-wildcard"
          | "embedded-wildcard"
          | "miss"
          | "preceding-trailing-backslash"
        >(
          "exact",
          "weak",
          "list-with-comma-tag",
          "wildcard",
          "weak-wildcard",
          "embedded-wildcard",
          "miss",
          "preceding-trailing-backslash",
        ),
        fc.boolean(),
        async (method, p1, p2, kind, includeIms) => {
          let inm: string;
          let expect304: boolean;
          switch (kind) {
            case "exact":
              inm = realEtag;
              expect304 = true;
              break;
            case "weak":
              inm = strongEtag;
              expect304 = true;
              break;
            case "list-with-comma-tag":
              inm = `"${p1},${p2}", ${realEtag}`;
              expect304 = true;
              break;
            case "wildcard":
              inm = "*";
              expect304 = true;
              break;
            case "weak-wildcard":
              inm = "W/*";
              expect304 = false;
              break;
            case "embedded-wildcard":
              inm = `"${p1},*,${p2}"`;
              expect304 = false;
              break;
            case "miss":
              inm = `"nonmatch-${p1}"`;
              expect304 = false;
              break;
            case "preceding-trailing-backslash":
              // RFC 9110 §8.8.3: `\` (%x5C) is an ordinary etagc char with NO escaping in opaque-tag.
              inm = `"other\\", ${realEtag}`;
              expect304 = true;
              break;
          }

          const headers: Record<string, string> = { "if-none-match": inm };
          if (includeIms) headers["if-modified-since"] = "Wed, 21 Oct 2030 07:28:00 GMT";

          const res = await sendHttp({ port, method, path: "/static/hello.txt", headers });
          if (expect304) {
            expect(res.status, `kind=${kind} inm=${inm}`).toBe(304);
            expect(res.body.length).toBe(0);
            expect(res.headers.etag).toBe(realEtag);
          } else {
            expect(res.status, `kind=${kind} inm=${inm}`).toBe(200);
            expect(res.body.length).toBe(method === "HEAD" ? 0 : base.body.length);
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

// ============================================================================
// Suite 3: Path Traversal & Percent-Encoding Fuzzing on Real startPoolServer
// ============================================================================
describe("HTTP/1.1 path traversal and percent-encoding fuzzing against static, public, and /_next/data", () => {
  const BUILD_ID = "propsecbuild1";
  const SECRET_CANARY = "TOP_SECRET_CANARY_DO_NOT_LEAK_7741";
  const ENV_KEYS = [
    "__NEXT_PRIVATE_ORIGIN",
    "POOL_NAME",
    "NEXT_BUILD_ID",
    "PORT",
    "CONFIG_DIR",
    "RELEASE_NAME",
    "TRUST_INTERNAL_HEADERS",
    "INTERNAL_HEADER_SECRET",
    "ADAPTER_K8S_DIST_DIR",
    "VALKEY_URL",
    "NEXT_ENABLE_ADAPTER",
  ];

  let stagedDir: string;
  let port: number;
  let poolServer: Awaited<
    ReturnType<typeof import("../../src/pool-server/index.js").startPoolServer>
  >;
  let savedEnv: Record<string, string | undefined>;
  let listenersBefore: Record<string, Function[]>;

  beforeAll(async () => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    listenersBefore = {
      uncaughtException: process.listeners("uncaughtException") as Function[],
      unhandledRejection: process.listeners("unhandledRejection") as Function[],
      SIGTERM: process.listeners("SIGTERM") as Function[],
      SIGINT: process.listeners("SIGINT") as Function[],
    };
    delete process.env.VALKEY_URL;
    delete process.env.NEXT_ENABLE_ADAPTER;
    delete process.env.__NEXT_PRIVATE_ORIGIN;

    stagedDir = mkdtempSync(path.join(REPO_ROOT, ".prop-stage-"));
    const configDir = path.join(stagedDir, "config");
    const serverPages = path.join(stagedDir, ".next", "server", "pages");
    const staticChunks = path.join(stagedDir, ".next", "static", "chunks");
    const publicDir = path.join(stagedDir, "public");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(serverPages, { recursive: true });
    mkdirSync(staticChunks, { recursive: true });
    mkdirSync(publicDir, { recursive: true });
    mkdirSync(path.join(stagedDir, "handlers"), { recursive: true });

    writeFileSync(path.join(stagedDir, "package.json"), JSON.stringify({ secret: SECRET_CANARY }));
    writeFileSync(path.join(stagedDir, "secret.json"), JSON.stringify({ canary: SECRET_CANARY }));
    writeFileSync(path.join(serverPages, "_app.js"), `const s = "${SECRET_CANARY}";`);
    writeFileSync(
      path.join(serverPages, "_app.js.nft.json"),
      JSON.stringify({ secret: SECRET_CANARY }),
    );
    writeFileSync(path.join(serverPages, "orphan.json"), JSON.stringify({ secret: SECRET_CANARY }));
    writeFileSync(path.join(serverPages, "ssg.json"), JSON.stringify({ pageProps: { ok: true } }));
    writeFileSync(path.join(staticChunks, "app.js"), "console.log('ok');\n");
    writeFileSync(path.join(publicDir, "hello world.txt"), "public-ok\n");
    symlinkSync(path.join(stagedDir, "secret.json"), path.join(staticChunks, "escape.js"));
    symlinkSync(path.join(stagedDir, "secret.json"), path.join(publicDir, "escape.txt"));

    writeFileSync(
      path.join(stagedDir, ".next", "prerender-manifest.json"),
      JSON.stringify({
        version: 4,
        routes: {
          "/ssg": {
            initialRevalidateSeconds: false,
            srcRoute: null,
            dataRoute: `/_next/data/${BUILD_ID}/ssg.json`,
          },
        },
        dynamicRoutes: {},
        preview: {
          previewModeId: "prop-preview-id",
          previewModeSigningKey: "k",
          previewModeEncryptionKey: "k",
        },
      }),
    );

    writeFileSync(
      path.join(stagedDir, "handlers", "ok.mjs"),
      `export function handler(_req, res) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("handler-ok");
      }\n`,
    );

    writeFileSync(
      path.join(configDir, "pool-manifest-main.json"),
      JSON.stringify({
        buildId: BUILD_ID,
        poolName: "main",
        outputs: {
          "/ok": { id: "/ok", filePath: "handlers/ok.mjs", pathname: "/ok", type: "PAGES_API" },
        },
      }),
    );
    writeFileSync(
      path.join(configDir, "routing-manifest.json"),
      JSON.stringify({
        routeGraph: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: true,
        },
        pathnames: ["/ok"],
        i18n: null,
        buildId: BUILD_ID,
        basePath: "",
        middleware: null,
        poolAssignments: { "/ok": "main" },
        pprRoutes: {},
        pprCapableRoutes: {},
        nextVersion: "16.5.1",
        requestLogging: false,
      }),
    );
    writeFileSync(path.join(configDir, "static-assets.json"), JSON.stringify([]));

    const freeSrv = createServer();
    await new Promise<void>((resolve) => freeSrv.listen(0, "127.0.0.1", resolve));
    port = (freeSrv.address() as AddressInfo).port;
    await closeServer(freeSrv);

    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = BUILD_ID;
    process.env.PORT = String(port);
    process.env.CONFIG_DIR = configDir;
    delete process.env.TRUST_INTERNAL_HEADERS;
    delete process.env.INTERNAL_HEADER_SECRET;

    process.chdir(stagedDir);
    const { startPoolServer } = await import("../../src/pool-server/index.js");
    poolServer = await startPoolServer();
  }, 60_000);

  afterAll(async () => {
    if (poolServer) await poolServer.close();
    process.chdir(REPO_ROOT);
    if (stagedDir) rmSync(stagedDir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    for (const ev of ["uncaughtException", "unhandledRejection", "SIGTERM", "SIGINT"] as const) {
      for (const l of process.listeners(ev)) {
        if (!listenersBefore[ev]!.includes(l as Function)) process.removeListener(ev, l);
      }
    }
  });

  it("blocks randomized path traversal, percent-encoding, null-byte, and symlink escape attacks against /_next/static, /_next/data, and public/", async () => {
    const traversalSeg = fc.constantFrom(
      "..",
      "%2e%2e",
      "%2E%2E",
      ".%2e",
      "..%2f",
      "..%2F",
      "..%5c",
      "..%252f",
      "%c0%af",
      "chunks/..",
    );
    const targetFile = fc.constantFrom(
      "package.json",
      "secret.json",
      "_app.js",
      "_app.js.nft.json",
      "orphan.json",
      "escape.js",
      "escape.txt",
      "ssg.json%00.js",
      "%00secret.json",
    );
    const prefix = fc.constantFrom("/_next/static/", `/_next/data/${BUILD_ID}/`, "/");

    await fc.assert(
      fc.asyncProperty(
        prefix,
        fc.array(traversalSeg, { minLength: 0, maxLength: 4 }),
        targetFile,
        async (pfx, segs, file) => {
          const attackPath = `${pfx}${segs.join("/")}${segs.length > 0 ? "/" : ""}${file}`;
          const res = await sendHttp({ port, method: "GET", path: attackPath });
          expect(res.status, `attackPath=${attackPath}`).not.toBe(200);
          expect(res.body.toString(), `attackPath=${attackPath}`).not.toContain(SECRET_CANARY);
        },
      ),
      { numRuns: 45 },
    );
  });

  it("serves legitimate /_next/static, /_next/data, and encoded public files with GET/HEAD parity and 405 on writes", async () => {
    const assets = [
      "/_next/static/chunks/app.js",
      `/_next/data/${BUILD_ID}/ssg.json`,
      "/hello%20world.txt",
    ];
    for (const assetPath of assets) {
      const getRes = await sendHttp({ port, method: "GET", path: assetPath });
      expect(getRes.status, assetPath).toBe(200);
      expect(getRes.headers["content-length"]).toBe(String(getRes.body.length));
      expect(getRes.headers.etag).toBeDefined();

      const headRes = await sendHttp({ port, method: "HEAD", path: assetPath });
      expect(headRes.status, assetPath).toBe(200);
      expect(headRes.body.length).toBe(0);
      expect(headRes.headers["content-length"]).toBe(getRes.headers["content-length"]);
      expect(headRes.headers["cache-control"]).toBe(getRes.headers["cache-control"]);
      expect(headRes.headers.etag).toBe(getRes.headers.etag);

      const postRes = await sendHttp({ port, method: "POST", path: assetPath, body: "x" });
      expect(postRes.status, assetPath).toBe(405);
      expect(postRes.headers.allow).toBe("GET, HEAD");
      expect(postRes.body.length).toBe(0);
    }
  });
});

// ============================================================================
// Suite 4: Cross-Pool Proxy Hops & External-Rewrite Proxy Properties
// ============================================================================
describe("HTTP/1.1 cross-pool and external-rewrite proxy properties", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(closeServer));
    vi.restoreAllMocks();
  });

  async function track<T extends { server: Server }>(p: Promise<T>): Promise<T> {
    const started = await p;
    servers.push(started.server);
    return started;
  }

  async function startFront(
    resolution: ResolveResult | ((req: IncomingMessage) => ResolveResult),
    options: Partial<DispatcherOptions> = {},
  ) {
    const dispatcher = createDispatcher({
      handlerLoader: noopHandlerLoader(),
      poolName: "ssr",
      buildId: "prox1",
      staticAssets: [],
      ...options,
    });
    const poolSrv = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      requestLogging: false,
      onRequest: async (req, res) => {
        await dispatcher.dispatch(
          req,
          res,
          typeof resolution === "function" ? resolution(req) : resolution,
        );
      },
    });
    const started = await poolSrv.start();
    servers.push(poolSrv.server);
    return { port: started.port, server: poolSrv.server };
  }

  it("strips RFC 9110 Connection-nominated headers on BOTH request and response sides of external-rewrite proxy", async () => {
    let seenUpstreamReqHeaders: IncomingMessage["headers"] = {};
    let responseHeadersToSend: Record<string, string> = {};

    const upstream = await track(
      startRawServer((req, res) => {
        seenUpstreamReqHeaders = { ...req.headers };
        res.writeHead(200, responseHeadersToSend);
        res.end("proxied-ok");
      }),
    );
    const front = await startFront(
      {
        kind: "external-rewrite",
        url: new URL(`http://127.0.0.1:${upstream.port}/upstream`),
      },
      { externalRewritePolicy: ALLOW_LOOPBACK_POLICY },
    );

    const customHopName = fc.stringMatching(/^x-hop-[a-z0-9]{1,8}$/);
    await fc.assert(
      fc.asyncProperty(
        customHopName,
        customHopName,
        fc.nat(65535),
        safeToken,
        async (reqHop, resHop, mask, okVal) => {
          responseHeadersToSend = {
            "content-type": "text/plain",
            [mixCase("connection", mask)]: `keep-alive, ${mixCase(resHop, mask)}`,
            [mixCase(resHop, mask)]: "must-not-cross-proxy",
            "x-upstream-end2end": okVal,
          };

          const res = await sendHttp({
            port: front.port,
            method: "GET",
            path: "/ext",
            headers: {
              [mixCase("connection", mask)]: `keep-alive, ${mixCase(reqHop, mask)}`,
              [mixCase(reqHop, mask)]: "client-hop-secret",
              "x-client-end2end": okVal,
            },
          });

          expect(res.status).toBe(200);
          expect(res.body.toString()).toBe("proxied-ok");
          // Request-side hop-by-hop stripped before upstream
          expect(seenUpstreamReqHeaders[reqHop]).toBeUndefined();
          expect(seenUpstreamReqHeaders["x-client-end2end"]).toBe(okVal);
          // Response-side RFC 9110 §7.6.1 Connection-nominated header MUST be stripped
          expect(res.headers["x-upstream-end2end"]).toBe(okVal);
          expect(
            res.headers[resHop],
            `upstream Connection-nominated header ${resHop} leaked to client`,
          ).toBeUndefined();
        },
      ),
      { numRuns: 20 },
    );
  });

  it("never leaks stale Cache-Control, CDN-Cache-Control, Surrogate-Control, Expires, or ETag from resolvedHeaders onto 502/504 proxy errors", async () => {
    // Hanging upstream for 504 timeout testing
    const hangingUpstream = await track(startRawServer(() => undefined));
    // Short-circuit DNS for the synthetic unreachable pool hostname so CI runners with slow
    // external DNS resolvers return ENOTFOUND (502) immediately instead of timing out (504).
    const origLookup = dns.lookup;
    const lookupSpy = vi.spyOn(dns, "lookup").mockImplementation(((
      hostname: string,
      options: unknown,
      cb?: unknown,
    ) => {
      if (hostname.startsWith("nonexistent-rel-")) {
        const callback = (typeof options === "function" ? options : cb) as (
          err: NodeJS.ErrnoException | null,
        ) => void;
        const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
          code: "ENOTFOUND",
        });
        queueMicrotask(() => callback(err));
        return;
      }
      return (origLookup as (...args: unknown[]) => unknown)(hostname, options, cb);
    }) as typeof dns.lookup);

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<"ssrf-502" | "timeout-504" | "cross-pool-502">(
            "ssrf-502",
            "timeout-504",
            "cross-pool-502",
          ),
          fc.constantFrom(
            "public, max-age=3600",
            "public, s-maxage=86400",
            "public, max-age=60, stale-while-revalidate=300",
          ),
          safeToken,
          async (failureKind, cc, etagBody) => {
            const resolvedHeaders = new Headers({
              "cache-control": cc,
              "cdn-cache-control": "public, max-age=600",
              "surrogate-control": "max-age=600",
              expires: "Wed, 21 Oct 2030 07:28:00 GMT",
              etag: `"${etagBody}"`,
              "content-type": "application/json",
            });

            const front = await startFront(
              failureKind === "cross-pool-502"
                ? {
                    kind: "route",
                    pool: "unreachable-pool",
                    matchedPathname: "/api/down",
                    routeMatches: null,
                    resolvedHeaders,
                  }
                : {
                    kind: "external-rewrite",
                    url:
                      failureKind === "ssrf-502"
                        ? new URL("http://169.254.169.254/latest/meta-data/")
                        : new URL(`http://127.0.0.1:${hangingUpstream.port}/hang`),
                    resolvedHeaders,
                  },
              failureKind === "timeout-504"
                ? { externalRewritePolicy: ALLOW_LOOPBACK_POLICY, proxyTimeoutMs: 60 }
                : { releaseName: "nonexistent-rel", buildId: "dead1", handlerTimeoutMs: 500 },
            );

            const res = await sendHttp({ port: front.port, method: "GET", path: "/fail" });
            expect(res.status).toBe(failureKind === "timeout-504" ? 504 : 502);
            expect(res.headers["cache-control"]).toBeUndefined();
            expect(res.headers["cdn-cache-control"]).toBeUndefined();
            expect(res.headers["surrogate-control"]).toBeUndefined();
            expect(res.headers["expires"]).toBeUndefined();
            expect(res.headers["etag"]).toBeUndefined();
            expect(res.headers["content-type"]).toContain("text/plain");
          },
        ),
        { numRuns: 12 },
      );
    } finally {
      lookupSpy.mockRestore();
    }
  });

  it("relays upstream redirect Location intact and prevents protocol-relative open redirects in middleware redirects", async () => {
    let upstreamStatus = 302;
    let upstreamLocation = "/next";
    const upstream = await track(
      startRawServer((_req, res) => {
        res.writeHead(upstreamStatus, { location: upstreamLocation });
        res.end();
      }),
    );

    const extFront = await startFront(
      {
        kind: "external-rewrite",
        url: new URL(`http://127.0.0.1:${upstream.port}/redir`),
      },
      { externalRewritePolicy: ALLOW_LOOPBACK_POLICY },
    );

    let redirRes: ResolveResult = {
      kind: "redirect",
      status: 307,
      url: new URL("http://example.com/dest"),
    };
    const mwFront = await startFront(() => redirRes);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(301, 302, 303, 307, 308),
        safeToken,
        fc.constantFrom("evil.example", "bad host", "evil.example:99999", "a@b.com"),
        fc.boolean(),
        async (status, seg, fwdHost, doubleSlashPath) => {
          // 1. External rewrite relays upstream Location verbatim without following
          upstreamStatus = status;
          upstreamLocation = `https://target.example/${seg}?a=1`;
          const ext = await sendHttp({ port: extFront.port, path: "/redir" });
          expect(ext.status).toBe(status);
          expect(ext.headers.location).toBe(upstreamLocation);

          // 2. Middleware redirect never emits protocol-relative `//...` Location and never 500s
          const host = `127.0.0.1:${mwFront.port}`;
          const targetUrl = doubleSlashPath
            ? new URL(`http://${host}//evil.example/${seg}`)
            : new URL(`http://${host}/safe/${seg}`);
          const rh = new Headers({ location: targetUrl.toString() });
          if (status === 308) rh.set("refresh", "9;url=/stale");
          redirRes = { kind: "redirect", status, url: targetUrl, resolvedHeaders: rh };

          const mw = await sendHttp({
            port: mwFront.port,
            path: "/mw-redir",
            headers: { "x-forwarded-host": fwdHost },
          });
          expect(mw.status).toBe(status);
          expect(mw.headers.location).toBeDefined();
          expect(mw.headers.location!.startsWith("//")).toBe(false);
          if (status === 308) {
            // Must not emit duplicate `refresh` + `Refresh` headers on the wire
            expect(rawHeaderNames(mw.rawHeaders).filter((n) => n === "refresh")).toHaveLength(1);
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("preserves public Host and valid cross-pool dispatch proof even when client sends Connection: host", async (ctx) => {
    const SECRET = "cross-pool-prop-secret";
    vi.spyOn(dns, "lookup").mockImplementation(((
      _hostname: string,
      options: unknown,
      cb?: unknown,
    ) => {
      let opts = options as { all?: boolean } | undefined;
      let callback = cb;
      if (typeof options === "function") {
        callback = options;
        opts = {};
      }
      const done = callback as (err: Error | null, addr: unknown, family?: number) => void;
      queueMicrotask(() => {
        if (opts?.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
        else done(null, "127.0.0.1", 4);
      });
    }) as typeof dns.lookup);

    let targetSeenHeaders: IncomingMessage["headers"] = {};
    const targetPool = createPoolServer({
      port: 3000,
      host: "127.0.0.1",
      internalSecret: SECRET,
      requestLogging: false,
      onRequest: (req, res) => {
        targetSeenHeaders = { ...req.headers };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            host: req.headers.host ?? null,
            mwEvaluated: req.headers["x-mw-evaluated"] ?? null,
            outputId: req.headers["x-output-id"] ?? null,
          }),
        );
      },
    });
    try {
      await targetPool.start();
      servers.push(targetPool.server);
    } catch {
      ctx.skip();
      return;
    }

    const front = await startFront(
      {
        kind: "route",
        pool: "api",
        matchedPathname: "/api/cross",
        routeMatches: null,
        resolvedHeaders: undefined,
      },
      { releaseName: "rel", buildId: "b1", internalSecret: SECRET },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("host", "Host", "keep-alive, host", "keep-alive, Host, x-hop-drop"),
        safeToken,
        async (connHeader, pubHostLabel) => {
          const publicHost = `${pubHostLabel}.example.com`;
          const res = await sendHttp({
            port: front.port,
            method: "GET",
            path: "/api/cross",
            headers: {
              host: publicHost,
              connection: connHeader,
              "x-hop-drop": "dropme",
            },
          });
          expect(res.status).toBe(200);
          const body = JSON.parse(res.body.toString()) as {
            host: string | null;
            mwEvaluated: string | null;
            outputId: string | null;
          };
          // Client's Connection: host MUST NOT break the cross-pool HMAC proof or leak internal host
          expect(body.host).toBe(publicHost);
          expect(body.mwEvaluated).toBe("ran");
          expect(body.outputId).toBe("/api/cross");
          if (connHeader.toLowerCase().includes("x-hop-drop")) {
            expect(targetSeenHeaders["x-hop-drop"]).toBeUndefined();
          } else {
            expect(targetSeenHeaders["x-hop-drop"]).toBe("dropme");
          }
        },
      ),
      { numRuns: 8 },
    );
  });
});

// ============================================================================
// Suite 5: Streaming Body & Response-Header Merge Invariants (incl. PPR)
// ============================================================================
describe("HTTP/1.1 streaming body and response-header merge invariants", () => {
  let tmpDir: string;
  let shellFilePath: string;
  let server: Server;
  let port: number;

  let nextResolution: () => ResolveResult = () => ({ kind: "not-found" });
  let streamHandlerFn: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200);
    res.end();
  };
  let pprHandlerFn: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200);
    res.end();
  };
  let currentPprInitialHeaders: Record<string, string | string[]> = {};

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(REPO_ROOT, ".prop-stream-"));
    shellFilePath = path.join(tmpDir, "shell.html");
    writeFileSync(shellFilePath, "<!DOCTYPE html><html><body><div>SHELL</div>");

    const handlerLoader = {
      has: (p: string) => p === "/stream" || p === "/ppr",
      load: async (p: string) =>
        p === "/ppr"
          ? (req: IncomingMessage, res: ServerResponse) => pprHandlerFn(req, res)
          : (req: IncomingMessage, res: ServerResponse) => streamHandlerFn(req, res),
      get: () => ({ runtime: "nodejs", type: "APP_PAGE" }),
    } as any;

    const poolSrv = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      requestLogging: false,
      onRequest: async (req, res) => {
        const dispatcher = createDispatcher({
          handlerLoader,
          poolName: "main",
          buildId: "stream1",
          staticAssets: [],
          pprRoutes: {
            "/ppr": {
              postponedState: "postponed-token-1",
              fallbackFilePath: shellFilePath,
              initialHeaders: currentPprInitialHeaders,
            },
          },
        });
        await dispatcher.dispatch(req, res, nextResolution());
      },
    });
    const started = await poolSrv.start();
    port = started.port;
    server = poolSrv.server;
  });

  afterAll(async () => {
    await closeServer(server);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("streams arbitrary multi-chunk bodies byte-for-byte identically across handler loopback and middleware-response", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"handler" | "middleware">("handler", "middleware"),
        fc.array(fc.uint8Array({ minLength: 0, maxLength: 512 }), { minLength: 1, maxLength: 12 }),
        async (mode, chunks) => {
          const buffers = chunks.map((u) => Buffer.from(u));
          const expected = Buffer.concat(buffers);

          if (mode === "handler") {
            streamHandlerFn = (_req, res) => {
              res.writeHead(200, { "content-type": "application/octet-stream" });
              let idx = 0;
              const pump = () => {
                if (idx >= buffers.length) {
                  res.end();
                  return;
                }
                res.write(buffers[idx++]!);
                setImmediate(pump);
              };
              pump();
            };
            nextResolution = () => ({
              kind: "route",
              pool: "main",
              matchedPathname: "/stream",
              routeMatches: null,
              resolvedHeaders: undefined,
            });
          } else {
            nextResolution = () => ({
              kind: "middleware-response",
              response: new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    for (const u of chunks) {
                      if (u.byteLength > 0) controller.enqueue(u);
                    }
                    controller.close();
                  },
                }),
                { status: 200, headers: { "content-type": "application/octet-stream" } },
              ),
            });
          }

          const res = await sendHttp({ port, method: "GET", path: "/stream" });
          expect(res.status).toBe(200);
          expect(res.body.equals(expected)).toBe(true);
        },
      ),
      { numRuns: 24 },
    );
  });

  it("preserves Set-Cookie from BOTH res.setHeader() and resolvedHeaders when handler calls writeHead(status, headersObj)", async () => {
    // 1. Over loopback handler invocation (normal route path)
    await fc.assert(
      fc.asyncProperty(
        safeToken,
        safeToken,
        safeHeaderVal,
        async (handlerCookieVal, mwCookieVal, mwHeaderVal) => {
          const hCookie = `h_sid=${handlerCookieVal}; Path=/`;
          const mCookie = `mw_sid=${mwCookieVal}; Path=/`;
          const resolvedHeaders = new Headers({ "x-mw-added": mwHeaderVal });
          resolvedHeaders.append("set-cookie", mCookie);

          streamHandlerFn = (_req, res) => {
            res.setHeader("set-cookie", hCookie);
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok");
          };
          nextResolution = () => ({
            kind: "route",
            pool: "main",
            matchedPathname: "/stream",
            routeMatches: null,
            resolvedHeaders,
          });

          const res = await sendHttp({ port, method: "GET", path: "/stream" });
          expect(res.status).toBe(200);
          expect(res.headers["x-mw-added"]).toBe(mwHeaderVal);
          const cookies = res.headers["set-cookie"] ?? [];
          expect(cookies).toContain(mCookie);
          expect(cookies).toContain(hCookie);
        },
      ),
      { numRuns: 15 },
    );

    // 2. Direct installResolvedResponseHeaders wrapper on outer ServerResponse (e.g. image
    // handler / direct response writer calling setHeader("set-cookie") then writeHead(200, obj))
    let directHandler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
      res.end();
    };
    const directSrv = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      requestLogging: false,
      onRequest: (req, res) => directHandler(req, res),
    });
    const { port: directPort } = await directSrv.start();
    try {
      await fc.assert(
        fc.asyncProperty(
          safeToken,
          safeToken,
          safeHeaderVal,
          async (handlerCookieVal, mwCookieVal, mwHeaderVal) => {
            const hCookie = `h_sid=${handlerCookieVal}; Path=/`;
            const mCookie = `mw_sid=${mwCookieVal}; Path=/`;
            const resolvedHeaders = new Headers({ "x-mw-added": mwHeaderVal });
            resolvedHeaders.append("set-cookie", mCookie);

            directHandler = (_req, res) => {
              installResolvedResponseHeaders(res, resolvedHeaders);
              res.setHeader("set-cookie", hCookie);
              res.writeHead(200, { "content-type": "text/plain" });
              res.end("ok");
            };

            const res = await sendHttp({ port: directPort, method: "GET", path: "/direct" });
            expect(res.status).toBe(200);
            expect(res.headers["x-mw-added"]).toBe(mwHeaderVal);
            const cookies = res.headers["set-cookie"] ?? [];
            expect(cookies).toContain(mCookie);
            expect(cookies).toContain(hCookie);
          },
        ),
        { numRuns: 15 },
      );
    } finally {
      await directSrv.stop({ graceMs: 100 });
    }
  });

  it("concatenates PPR shell + multi-chunk resume stream, merges Set-Cookie from both, deduplicates case-variant headers, and skips prefix on full-document responses", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z0-9<>/: -]{1,32}$/), { minLength: 1, maxLength: 6 }),
        safeToken,
        safeToken,
        fc.boolean(),
        async (tailParts, shellCookieVal, resumeCookieVal, handlerReturnsFullDoc) => {
          const shellText = "<!DOCTYPE html><html><body><div>SHELL</div>";
          writeFileSync(shellFilePath, shellText);

          const shellCookie = `shell=${shellCookieVal}; Path=/`;
          const resumeCookie = `resume=${resumeCookieVal}; Path=/`;
          currentPprInitialHeaders = {
            Link: "</shell.css>; rel=preload; as=style",
            "Set-Cookie": shellCookie,
            "X-Next-Cache-Tags": "internal-shell-tag",
            "Content-Length": String(shellText.length),
          };

          const tailChunks = handlerReturnsFullDoc
            ? ["<!DOCTYPE html><html><body>FULL:", ...tailParts, "</body></html>"]
            : [...tailParts, "</body></html>"];

          pprHandlerFn = (_req, res) => {
            res.writeHead(200, {
              "content-type": "text/html; charset=utf-8",
              link: "</resume.css>; rel=preload; as=style",
              "set-cookie": resumeCookie,
              "x-next-cache-tags": "internal-resume-tag",
            });
            for (const part of tailChunks) res.write(part);
            res.end();
          };
          nextResolution = () => ({
            kind: "route",
            pool: "main",
            matchedPathname: "/ppr",
            routeMatches: null,
            resolvedHeaders: undefined,
          });

          const res = await sendHttp({ port, method: "GET", path: "/ppr" });
          expect(res.status).toBe(200);
          expect(res.headers["x-next-cache-tags"]).toBeUndefined();

          const expectedBody = handlerReturnsFullDoc
            ? tailChunks.join("")
            : shellText + tailChunks.join("");
          expect(res.body.toString("utf8")).toBe(expectedBody);

          // Link must be deduplicated case-insensitively (resume wins)
          expect(rawHeaderNames(res.rawHeaders).filter((n) => n === "link")).toHaveLength(1);
          expect(res.headers.link).toBe("</resume.css>; rel=preload; as=style");

          // Set-Cookie: both survive when shell prepended; resume cookie survives always
          const cookies = res.headers["set-cookie"] ?? [];
          expect(cookies).toContain(resumeCookie);
          if (!handlerReturnsFullDoc) {
            expect(cookies).toContain(shellCookie);
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});
