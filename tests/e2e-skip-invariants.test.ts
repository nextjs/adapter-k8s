/**
 * Contract tests covering adapter behaviors that are intentionally excluded from upstream
 * Next.js deploy-mode manifests (test/deploy-tests-manifest.adapter-k8s*.json), plus manifest
 * hygiene invariants ensuring every skip carries an explicit rationale.
 *
 * See docs/reviewed-failures.md for the full skip audit table cross-linking each manifest entry
 * to its owning test in this repository.
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createDispatcher } from "../src/pool-server/dispatch.js";
import {
  explicitCacheControlWins,
  forcedCdnCacheControl,
} from "../src/pool-server/cache-policy.js";
import { extractRouteParams } from "../src/pool-server/loopback-invoker.js";
import type { ResolveResult } from "../src/pool-server/resolve.js";
import {
  STORE_INCREMENTAL_ENTRY_SCRIPT,
  ValkeyIncrementalCacheHandler,
} from "../src/pool-server/valkey-cache/incremental-cache-handler.js";
import { evaluateEntry } from "../src/pool-server/valkey-cache/tag-manifest.js";
import { READ_VALKEY_TIME_SCRIPT } from "../src/pool-server/valkey-cache/valkey-clock.js";
import { decodeNextPathname } from "../src/next-runtime/pathname.js";

function mockReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url,
    method: "GET",
    headers: { host: "app.example.com", ...headers },
    pipe: vi.fn(),
  } as unknown as IncomingMessage;
}

function mockRes() {
  const res = {
    _status: 200,
    _headers: {} as Record<string, string | string[]>,
    _body: "",
    _ended: false,
    writeHead(status: number, headers?: Record<string, string | string[]>) {
      res._status = status;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) res._headers[k.toLowerCase()] = v;
      }
      return res;
    },
    setHeader(key: string, value: string | string[]) {
      res._headers[key.toLowerCase()] = value;
      return res;
    },
    getHeader(key: string) {
      return res._headers[key.toLowerCase()];
    },
    getHeaderNames() {
      return Object.keys(res._headers);
    },
    removeHeader(key: string) {
      delete res._headers[key.toLowerCase()];
    },
    write(chunk: Buffer | string) {
      res._body += chunk.toString();
      return true;
    },
    end(body?: Buffer | string) {
      if (body) res._body += body.toString();
      res._ended = true;
    },
    on: vi.fn(),
    once: vi.fn(),
    emit: vi.fn(),
    headersSent: false,
    writableEnded: false,
    destroyed: false,
  };
  return res as unknown as ServerResponse & typeof res;
}

describe("adapter e2e skip manifest hygiene", () => {
  const manifests = [
    "test/deploy-tests-manifest.adapter-k8s.json",
    "test/deploy-tests-manifest.adapter-k8s.k3s.json",
    "test/deploy-tests-manifest.adapter-k8s.pool-local.json",
  ];

  it("requires a non-empty _reason for every skipped suite and _excludeReasons for every excluded file", () => {
    for (const file of manifests) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        suites?: Record<string, { _reason?: string[]; failed?: string[] }>;
        rules?: { exclude?: string[] };
        _excludeReasons?: Record<string, string[]>;
      };
      for (const [suite, entry] of Object.entries(parsed.suites ?? {})) {
        expect(
          Array.isArray(entry._reason) && entry._reason.join("").trim().length > 0,
          `${file} -> ${suite} missing _reason`,
        ).toBe(true);
        expect(
          Array.isArray(entry.failed) && entry.failed.length > 0,
          `${file} -> ${suite} has empty failed[]`,
        ).toBe(true);
      }
      for (const excluded of parsed.rules?.exclude ?? []) {
        const reason = parsed._excludeReasons?.[excluded];
        expect(
          Array.isArray(reason) && reason.join("").trim().length > 0,
          `${file} -> ${excluded} missing _excludeReasons`,
        ).toBe(true);
      }
    }
  });

  it("keeps cache-components-allow-otel-spans enabled (durable onCacheEntryV2 persistence closed the gap)", () => {
    const manifest = JSON.parse(
      readFileSync("test/deploy-tests-manifest.adapter-k8s.json", "utf8"),
    ) as { suites?: Record<string, unknown> };
    expect(
      manifest.suites?.[
        "test/e2e/app-dir/cache-components-allow-otel-spans/cache-components-allow-otel-spans.test.ts"
      ],
    ).toBeUndefined();
  });
});

describe("intentional divergence invariants (covered directly in unit tests)", () => {
  it("expire-time: preserves cacheControl.expire for Next blocking revalidation and expires use-cache entries on deadline", async () => {
    // Upstream test/e2e/app-dir/expire-time asserts Vercel's deviation (serving stale after expire).
    // adapter-k8s strictly enforces `expire`:
    //   1. ValkeyIncrementalCacheHandler persists and returns `cacheControl: { revalidate, expire }`
    //      with the true `lastModified` so Next's ResponseCache performs a blocking revalidation
    //      once `expire` elapses instead of serving stale.
    //   2. `use cache` freshness evaluation marks entries `expired` past `timestamp + expire*1000`.
    const kv = new Map<string, string>();
    let nowMs = 1_700_000_000_000;
    const client = {
      get: vi.fn(async (k: string) => kv.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        kv.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (...keys: string[]) => {
        let n = 0;
        for (const k of keys) if (kv.delete(k)) n++;
        return n;
      }),
      hmget: vi.fn(async (_k: string, ...fields: string[]) => fields.map(() => null)),
      hset: vi.fn(async () => 0),
      eval: vi.fn(async (...args: unknown[]) => {
        const script = String(args[0]);
        if (script === READ_VALKEY_TIME_SCRIPT) return nowMs;
        if (script === STORE_INCREMENTAL_ENTRY_SCRIPT) {
          const key = String(args[2]);
          const entry = JSON.parse(String(args[3])) as Record<string, unknown>;
          entry.lastModified = nowMs;
          kv.set(key, JSON.stringify(entry));
          return 0;
        }
        return 0;
      }),
      quit: vi.fn(async () => undefined),
    };

    const handler = new ValkeyIncrementalCacheHandler({
      client: client as any,
      buildId: "expire-test",
      now: () => nowMs,
    });

    const writtenAt = nowMs;
    await handler.set(
      "/expiring-page",
      { kind: "APP_PAGE", html: "<p>v1</p>", headers: {} },
      { cacheControl: { revalidate: 2, expire: 5 } },
    );

    // Within revalidate window (t + 1s): fresh hit carrying full { revalidate, expire } metadata
    nowMs += 1_000;
    const fresh = await handler.get("/expiring-page", { kind: "APP_PAGE" });
    expect(fresh?.value).toMatchObject({ kind: "APP_PAGE", html: "<p>v1</p>" });
    expect(fresh?.lastModified).toBe(writtenAt);
    expect(fresh?.cacheControl).toEqual({ revalidate: 2, expire: 5 });

    // Past expire window (t + 6s): incremental cache still surfaces the original lastModified +
    // expire: 5 so Next's ResponseCache detects `now >= lastModified + expire*1000` and blocks,
    // while `use cache` freshness evaluation marks the entry expired directly.
    nowMs += 5_000;
    const pastExpire = await handler.get("/expiring-page", { kind: "APP_PAGE" });
    expect(pastExpire?.lastModified).toBe(writtenAt);
    expect(pastExpire?.cacheControl).toEqual({ revalidate: 2, expire: 5 });
    expect(nowMs - (pastExpire?.lastModified ?? 0)).toBeGreaterThan(
      (pastExpire?.cacheControl?.expire ?? 0) * 1000,
    );
    expect(
      evaluateEntry({ timestamp: writtenAt, revalidate: 2, expire: 5, tags: [] }, new Map(), nowMs),
    ).toEqual({ state: "expired" });
  });

  it("revalidation-sync-io: returns 500 when blocking revalidation throws (matches next start, not stale-if-error 200)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const dispatcher = createDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(async () => {
            throw new Error("sync IO error during blocking revalidation");
          }),
          has: vi.fn((p: string) => p === "/sync-io"),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE", filePath: "x.js" }),
        } as any,
        poolName: "ssr",
        buildId: "reval-err",
        staticAssets: [],
      });
      const res = mockRes();
      await dispatcher.dispatch(mockReq("/sync-io"), res, {
        kind: "route",
        pool: "ssr",
        matchedPathname: "/sync-io",
        routeMatches: null,
        resolvedHeaders: undefined,
      } as ResolveResult);
      expect(res._status).toBe(500);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("prerender-encoding & incremental-cache-path-traversal: preserves encoded %2F inside a single catch-all segment", () => {
    // Upstream Vercel splits `%2F` into separate catch-all segments; adapter-k8s matches
    // `next start` by splitting on literal `/` before decoding each segment.
    expect(decodeNextPathname("/docs/a%2Fb")).toBe("/docs/a%2Fb");
    expect(extractRouteParams("/docs/[...slug]", null, "/docs/a%2Fb")).toEqual({
      slug: ["a/b"],
    });
    expect(
      extractRouteParams("/pages/[...slug]", null, "/pages/..%2F..%2Fserver-reference-manifest"),
    ).toEqual({
      slug: ["../../server-reference-manifest"],
    });
  });

  it("no-duplicate-headers-middleware: forces Cache-Control: no-cache on middleware-covered static responses", () => {
    // Documented security invariant (AGENTS.md #2): a CDN must never cache middleware-covered
    // responses and bypass middleware on subsequent requests, even when middleware or next.config
    // supplies a long-lived public Cache-Control directive.
    const forced = forcedCdnCacheControl({
      isPprRoute: false,
      middlewareCovers: true,
      emulateNextServer: false,
    });
    expect(forced).toBe("no-cache");
    expect(
      explicitCacheControlWins({
        forced: forced!,
        resolvedCacheControl: "public, max-age=31536000, immutable",
        responseCacheControls: [],
      }),
    ).toBe(false);
    // Stricter or zero-freshness directives (no-store, max-age=0) keep middleware in the loop.
    expect(
      explicitCacheControlWins({
        forced: forced!,
        resolvedCacheControl: "no-store",
        responseCacheControls: [],
      }),
    ).toBe(true);
  });
});
