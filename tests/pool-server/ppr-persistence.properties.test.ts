// tests/pool-server/ppr-persistence.properties.test.ts
//
// Property-based state-machine tests for PPR invocation decisions and `onCacheEntryV2` persistence:
//  - `classifyPprRequest()` & `decidePprInvocation()` (`src/pool-server/dispatch.ts`)
//  - End-to-end blocking-metadata / stale-entry dispatch invariants (`createDispatcher`)
//  - `onCacheEntryV2` persistence guards (`src/pool-server/loopback-invoker.ts`)
import { fc, it } from "@fast-check/vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, vi } from "vitest";
import { hasNonSharedCacheHeaders } from "../../src/cache-control.js";
import {
  classifyPprRequest,
  createDispatcher,
  decidePprInvocation,
  invokeLocalHandlerOverHttp,
  type PprInvocationDecisionInput,
  type PprRequestKind,
  type PprRouteKind,
} from "../../src/pool-server/dispatch.js";
import type { ResolveResult } from "../../src/pool-server/resolve.js";

const pprRouteKindArb: fc.Arbitrary<PprRouteKind> = fc.constantFrom(
  "none",
  "build-shell",
  "root-params",
  "runtime-capture",
);

const pprRequestKindArb: fc.Arbitrary<PprRequestKind> = fc.constantFrom(
  "capturable-document",
  "noncapturable-document",
  "dynamic-rsc",
  "segment-prefetch",
  "other",
);

const pprDecisionInputArb: fc.Arbitrary<PprInvocationDecisionInput> = fc.record({
  routeKind: pprRouteKindArb,
  requestKind: pprRequestKindArb,
  sharedCache: fc.boolean(),
  entrypointOwnsPprShell: fc.boolean(),
  partialPrefetching: fc.boolean(),
  platformFullyKeyed: fc.boolean(),
  shellInjected: fc.boolean(),
  staleStoredEntry: fc.boolean(),
  requiresBlockingMetadata: fc.boolean(),
  platformCacheWritable: fc.boolean(),
});

// --- 1. decidePprInvocation & classifyPprRequest state-machine invariants ---

it.prop([pprDecisionInputArb], { numRuns: 250 })(
  "decidePprInvocation maintains consistent invariants across minimalMode, allowOptionD, injectShell, blocking metadata, and stale entries",
  (input) => {
    const decision = decidePprInvocation(input);
    const minimalMode = !decision.forceNonMinimal;
    const allowOptionD = decision.capturePostponedState;
    const injectShell = input.shellInjected;

    // Mutual exclusion: Option-D capture only ever runs in minimal mode on a capturable document
    // that does NOT already have an injected shell and is NOT stale.
    if (allowOptionD) {
      expect(minimalMode).toBe(true);
      expect(injectShell).toBe(false);
      expect(input.staleStoredEntry).toBe(false);
      expect(input.requestKind).toBe("capturable-document");
      expect(
        input.routeKind === "runtime-capture" ||
          (input.routeKind === "build-shell" && input.sharedCache),
      ).toBe(true);
    }

    // Blocking metadata for HTML-limited bots on ANY PPR route forces non-minimal and forbids
    // Option-D postponed shell capture.
    if (input.requiresBlockingMetadata && input.routeKind !== "none") {
      expect(decision.forceNonMinimal).toBe(true);
      expect(allowOptionD).toBe(false);
    }

    // Non-PPR routes never force non-minimal or enable Option-D capture via the PPR state machine.
    if (input.routeKind === "none") {
      expect(decision.forceNonMinimal).toBe(false);
      expect(allowOptionD).toBe(false);
    }

    // Root-param routes never use Option-D runtime capture.
    if (input.routeKind === "root-params") {
      expect(allowOptionD).toBe(false);
    }

    // Stale stored entries NEVER trigger Option-D capture, and on shared-cache SWR paths MUST
    // force non-minimal regeneration rather than serving fresh/capturing.
    if (input.staleStoredEntry) {
      expect(allowOptionD).toBe(false);
      if (input.sharedCache && input.routeKind === "runtime-capture" && input.platformFullyKeyed) {
        expect(decision.forceNonMinimal).toBe(true);
      }
      if (
        input.sharedCache &&
        !injectShell &&
        (input.routeKind === "build-shell" || input.routeKind === "root-params")
      ) {
        expect(decision.forceNonMinimal).toBe(true);
      }
    }

    // Non-capturable requests on runtime-capture routes must be owned non-minimally by Next.
    if (input.routeKind === "runtime-capture" && input.requestKind !== "capturable-document") {
      expect(decision.forceNonMinimal).toBe(true);
    }

    // Fully-keyed runtime-capture routes with sharedCache enabled cannot stay minimal unless
    // durable platformCache.write persistence is wired (otherwise cold misses would never persist).
    if (
      input.routeKind === "runtime-capture" &&
      input.sharedCache &&
      input.platformFullyKeyed &&
      !input.platformCacheWritable
    ) {
      expect(decision.forceNonMinimal).toBe(true);
    }
  },
);

it.prop(
  [
    fc.constantFrom("GET", "POST", "HEAD", "PUT", "DELETE", undefined),
    fc.constantFrom(undefined, "1", "0"),
    fc.constantFrom(undefined, "1", "0"),
    fc.constantFrom(undefined, "/__PAGE__", "/_tree"),
    fc.constantFrom(undefined, "action-id-1"),
    fc.constantFrom(undefined, "128"),
    fc.constantFrom(undefined, "1", "0"),
  ],
  { numRuns: 200 },
)(
  "classifyPprRequest never marks non-GET, RSC, prefetch, action, or resume requests as capturable-document",
  (method, rsc, routerPrefetch, segmentPrefetch, nextAction, resumeStateLength, resume) => {
    const kind = classifyPprRequest({
      method,
      rsc,
      routerPrefetch,
      segmentPrefetch,
      nextAction,
      resumeStateLength,
      resume,
    });
    if (method !== "GET") {
      expect(kind).toBe("other");
    } else if (segmentPrefetch !== undefined) {
      expect(kind).toBe("segment-prefetch");
    } else if (rsc === "1" && routerPrefetch !== "1") {
      expect(kind).toBe("dynamic-rsc");
    } else if (rsc === "1" || routerPrefetch === "1") {
      expect(kind).toBe("other");
    } else if (nextAction !== undefined || resumeStateLength !== undefined || resume === "1") {
      expect(kind).toBe("noncapturable-document");
    } else {
      expect(kind).toBe("capturable-document");
    }
  },
);

// --- 2. End-to-end dispatcher invariants for blocking metadata and stale stored entries ---

function mockReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url,
    method: "GET",
    headers: { host: "app.example.com", ...headers },
    pipe: vi.fn(),
  } as unknown as IncomingMessage;
}

function mockRes(): ServerResponse & {
  _status: number;
  _headers: Record<string, string | string[]>;
  _body: string;
  _ended: boolean;
} {
  const res = {
    _status: 200,
    _headers: {} as Record<string, string | string[]>,
    _body: "",
    _ended: false,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status: number, headers?: Record<string, string | string[]>) {
      res._status = status;
      res.headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          res._headers[k.toLowerCase()] = v;
        }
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
    write(chunk: Buffer | string) {
      res._body += chunk.toString();
      return true;
    },
    end(body?: Buffer | string) {
      if (body) res._body += body.toString();
      res._ended = true;
      res.writableEnded = true;
    },
    once() {
      return res;
    },
    off() {
      return res;
    },
  };
  return res as unknown as ServerResponse & typeof res;
}

const FULLY_KEYED_ROUTE = {
  "/[slug]/item": { rootParams: [] as string[], allowQuery: ["nxtPslug"] },
};

function makeRouteResolution(slug: string): ResolveResult {
  return {
    kind: "route",
    pool: "ssr",
    matchedPathname: "/[slug]/item",
    routeMatches: { slug },
    resolvedHeaders: undefined,
  };
}

it.prop(
  [
    fc.constantFrom("Discordbot/2.0", "Twitterbot/1.0", "Slackbot/1.0", "Mediapartners-Google"),
    fc.boolean(), // whether stored entry is postponed shell vs complete HTML
    fc.boolean(), // whether stored entry is stale
  ],
  { numRuns: 32 },
)(
  "dispatcher NEVER serves or injects a postponed shell when requiresBlockingMetadata is true on a document request",
  async (botUa, storedPostponed, isStale) => {
    let observedMinimalMode: boolean | undefined;
    let observedPostponedMeta: unknown;
    let handlerCalls = 0;

    const handler = async (_req: IncomingMessage, res: ServerResponse, ctx: any) => {
      handlerCalls += 1;
      observedMinimalMode = ctx?.requestMeta?.minimalMode;
      observedPostponedMeta = ctx?.requestMeta?.postponed;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><head><title>BlockingBot</title></head><body>fresh</body>");
    };

    const storedEntry = {
      lastModified: Date.now() - (isStale ? 60_000 : 0),
      isStale,
      value: {
        kind: "APP_PAGE",
        status: 200,
        html: "<!DOCTYPE html><body>STORED-SHELL</body>",
        ...(storedPostponed ? { postponed: "POSTPONED-STATE-TOKEN" } : {}),
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    };

    const dispatcher = createDispatcher({
      handlerLoader: {
        load: vi.fn().mockResolvedValue(handler),
        has: vi.fn((p: string) => p === "/[slug]/item"),
        get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE", filePath: "x.js" }),
      } as any,
      poolName: "ssr",
      buildId: "ppr-prop-build",
      staticAssets: [],
      pprCapableRoutes: FULLY_KEYED_ROUTE,
      incrementalCacheShared: true,
      platformCache: {
        read: vi.fn(async () => storedEntry),
        readStored: vi.fn(async () => storedEntry),
        readSeed: vi.fn(async () => null),
        write: vi.fn(async () => undefined),
      },
    });

    const res = mockRes();
    await dispatcher.dispatch(
      mockReq("/alpha/item", { "user-agent": botUa }),
      res,
      makeRouteResolution("alpha"),
    );

    expect(handlerCalls).toBe(1);
    expect(observedMinimalMode).toBe(false);
    expect(observedPostponedMeta).toBeUndefined();
    expect(res._body).toContain("BlockingBot");
    expect(res._body).not.toContain("STORED-SHELL");
  },
);

it.prop(
  [
    fc.boolean(), // postponed vs complete stored entry
    fc.stringMatching(/^[a-z0-9-]{1,10}$/),
  ],
  { numRuns: 32 },
)(
  "dispatcher NEVER direct-serves or injects a stale platform entry (must hand off non-minimally for SWR regeneration)",
  async (storedPostponed, slug) => {
    let observedMinimalMode: boolean | undefined;
    let observedPostponedMeta: unknown;
    let handlerCalls = 0;

    const handler = async (_req: IncomingMessage, res: ServerResponse, ctx: any) => {
      handlerCalls += 1;
      observedMinimalMode = ctx?.requestMeta?.minimalMode;
      observedPostponedMeta = ctx?.requestMeta?.postponed;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><body>SWR-REGENERATED</body>");
    };

    const staleEntry = {
      lastModified: Date.now() - 120_000,
      isStale: true,
      value: {
        kind: "APP_PAGE",
        status: 200,
        html: "<!DOCTYPE html><body>STALE-STORED</body>",
        ...(storedPostponed ? { postponed: "STALE-TOKEN" } : {}),
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    };

    const dispatcher = createDispatcher({
      handlerLoader: {
        load: vi.fn().mockResolvedValue(handler),
        has: vi.fn((p: string) => p === "/[slug]/item"),
        get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE", filePath: "x.js" }),
      } as any,
      poolName: "ssr",
      buildId: "ppr-prop-build",
      staticAssets: [],
      pprCapableRoutes: FULLY_KEYED_ROUTE,
      incrementalCacheShared: true,
      platformCache: {
        read: vi.fn(async () => staleEntry),
        readStored: vi.fn(async () => staleEntry),
        readSeed: vi.fn(async () => null),
        write: vi.fn(async () => undefined),
      },
    });

    const res = mockRes();
    await dispatcher.dispatch(mockReq(`/${slug}/item`), res, makeRouteResolution(slug));

    expect(handlerCalls).toBe(1);
    expect(observedMinimalMode).toBe(false);
    expect(observedPostponedMeta).toBeUndefined();
    expect(res._body).toBe("<!DOCTYPE html><body>SWR-REGENERATED</body>");
  },
);

// --- 3. onCacheEntryV2 persistence guards across arbitrary statuses, revalidate, isDynamic, headers ---

const entryHeadersArb = fc
  .record({
    cacheControl: fc.option(
      fc.constantFrom(
        "public, s-maxage=3600",
        "max-age=60, x-private-ext=1",
        "private, max-age=60",
        "no-store",
        'private="set-cookie", public',
        "PUBLIC, NO-STORE",
      ),
      { nil: undefined },
    ),
    cdnCacheControl: fc.option(fc.constantFrom("public, s-maxage=60", "private", "no-store"), {
      nil: undefined,
    }),
    setCookie: fc.option(fc.constantFrom("sid=alice; HttpOnly", ""), { nil: undefined }),
  })
  .map((r) => {
    const h: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
    if (r.cacheControl !== undefined) h["cache-control"] = r.cacheControl;
    if (r.cdnCacheControl !== undefined) h["cdn-cache-control"] = r.cdnCacheControl;
    if (r.setCookie !== undefined) h["Set-Cookie"] = r.setCookie;
    return h;
  });

it.prop(
  [
    fc.integer({ min: 100, max: 599 }),
    fc.oneof(
      fc.constant(false as const),
      fc.constant(0 as const),
      fc.integer({ min: 1, max: 86_400 }),
      fc.constant(undefined),
    ),
    fc.boolean(), // isDynamic
    fc.constantFrom("APP_PAGE", "PAGES", "APP_ROUTE", "FETCH"),
    entryHeadersArb,
  ],
  {
    numRuns: 100,
    examples: [
      [100, 3600, false, "APP_PAGE", { "content-type": "text/html; charset=utf-8" }],
      [500, 3600, false, "APP_PAGE", { "content-type": "text/html; charset=utf-8" }],
      [200, 0, false, "APP_PAGE", { "content-type": "text/html; charset=utf-8" }],
      [200, 3600, true, "APP_PAGE", { "content-type": "text/html; charset=utf-8" }],
      [
        200,
        3600,
        false,
        "APP_PAGE",
        { "content-type": "text/html; charset=utf-8", "Set-Cookie": "sid=1" },
      ],
      [
        200,
        false,
        false,
        "APP_PAGE",
        { "content-type": "text/html; charset=utf-8", "cache-control": "public, s-maxage=60" },
      ],
    ],
  },
)(
  "onCacheEntryV2 NEVER persists status >= 500, status < 200, revalidate === 0, isDynamic === true, non-APP_PAGE, or non-shared-cache headers",
  async (status, revalidate, isDynamic, kind, headers) => {
    let persistedCount = 0;
    let toUnchunkedCalled = false;
    let handledResult: boolean | undefined;

    const handler = async (_req: IncomingMessage, res: ServerResponse, ctx: any) => {
      handledResult = await ctx?.requestMeta?.onCacheEntryV2?.({
        value: {
          kind,
          status,
          headers,
          html: {
            isDynamic,
            toUnchunkedString: () => {
              toUnchunkedCalled = true;
              return "<!DOCTYPE html><main>ok</main>";
            },
          },
        },
        cacheControl: revalidate === undefined ? undefined : { revalidate },
      });
      if (!handledResult && !res.writableEnded) {
        // Send a valid non-1xx fallback response so the loopback client completes cleanly.
        res.writeHead(status >= 200 ? status : 200, { "content-type": "text/html; charset=utf-8" });
        res.end("fallback");
      }
    };

    const res = mockRes();
    await invokeLocalHandlerOverHttp({
      handler: handler as any,
      req: mockReq("/test-entry"),
      res,
      matchedPathname: "/[slug]",
      routeMatches: { slug: "test-entry" },
      bufferedBody: undefined,
      minimalMode: true,
      capturePostponedState: true,
      handlerTimeoutMs: 1_000,
      onPersistCacheEntry: async () => {
        persistedCount += 1;
      },
    });

    const mustSkip =
      kind !== "APP_PAGE" ||
      status < 200 ||
      status >= 500 ||
      revalidate === 0 ||
      isDynamic ||
      hasNonSharedCacheHeaders(headers);

    if (mustSkip) {
      expect(persistedCount).toBe(0);
      expect(handledResult).toBe(false);
      if (isDynamic) {
        expect(toUnchunkedCalled).toBe(false);
      }
    } else {
      expect(persistedCount).toBe(1);
      expect(handledResult).toBe(true);
      expect(toUnchunkedCalled).toBe(true);
    }
  },
);
