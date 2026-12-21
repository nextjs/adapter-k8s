// Shell-less PPR template resume, "Option D".
//
// The class: routes in `pprCapableRoutes` with `rootParams: []` run MINIMAL (correctly — the
// fallback-shells `without-io` flavour must stay minimal), but when such a render POSTPONES,
// Next writes only the shell + `x-nextjs-postponed: 1` and expects the PLATFORM to finish.
// Upstream defines the two facts that killed the earlier attempts (measured + code-read):
//   • `onCacheEntryV2` returning false under minimal mode ALWAYS yields the truncated shell
//     (app-page.ts:1979 short-circuits on isMinimalMode; the inline resume at :2038 is
//     unreachable) — so "capture and let the response complete" cannot work;
//   • merely registering the callback globally flips supportsDynamicResponse for every
//     minimal HTML render (app-page.ts:554-567) — the ~30-test regression. The callback must
//     therefore be passed ONLY for this eligible route class.
// The working platform half (proven in the App Hosting ext_proc PoC, serve.ts): capture the
// postponed state from the live render, then fire Next's canonical resume — POST, same URL,
// `next-resume: 1`, state as the raw body (base-server.ts:1106-1135 / app-page.ts:384-406,
// gated on header+method, NOT on minimal mode) — and append the resumed stream after the
// shell. Runtime discrimination replaces the build-time signal rev 3 proved does not exist:
// a render that does not postpone is never touched.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createDispatcher } from "../../src/pool-server/dispatch.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ResolveResult } from "../../src/pool-server/resolve.js";

type NodeHandler = (req: IncomingMessage, res: ServerResponse, ctx: any) => unknown;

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
    writeHead(status: number, headers?: Record<string, string | string[]>) {
      res._status = status;
      if (headers) Object.assign(res._headers, headers);
      return res;
    },
    setHeader(key: string, value: string) {
      res._headers[key] = value;
      return res;
    },
    write(chunk: Buffer | string) {
      res._body += chunk.toString();
      return true;
    },
    end(body?: Buffer | string) {
      if (body) res._body += body.toString();
      res._ended = true;
    },
    headersSent: false,
    writableEnded: false,
    destroyed: false,
  };
  return res as unknown as ServerResponse & typeof res;
}

function handlerLoaderFor(pathname: string, handler: NodeHandler, type = "APP_PAGE") {
  return {
    load: vi.fn().mockResolvedValue(handler),
    has: vi.fn((p: string) => p === pathname),
    get: vi.fn().mockReturnValue({ runtime: "nodejs", type, filePath: "x.js" }),
  } as any;
}

function routeResolution(overrides: Partial<Extract<ResolveResult, { kind: "route" }>> = {}) {
  return {
    kind: "route",
    pool: "ssr",
    matchedPathname: "/novel/early-span",
    routeMatches: null,
    resolvedHeaders: undefined,
    ...overrides,
  } as ResolveResult;
}

interface SeenInvocation {
  method: string | undefined;
  nextResume: string | undefined;
  matchedPath: string | undefined;
  body: string;
  hadCaptureCallback: boolean;
  minimalMode?: boolean;
}

/**
 * A fake generated entrypoint for a postponing PARTIALLY_STATIC route:
 *  - first (render) invocation: hands the completed cache entry (carrying `postponed`) to
 *    `requestMeta.onCacheEntryV2` exactly like app-page.ts:1770-1791, then writes the shell
 *    with `x-nextjs-postponed: 1` — the truncated minimal-mode output;
 *  - a canonical resume invocation (POST + next-resume: 1): reads the state from the body and
 *    streams the resumed tail.
 */
function postponingHandler(seen: SeenInvocation[], opts: { resumeStatus?: number } = {}) {
  const handler: NodeHandler = async (req, res, ctx) => {
    const record: SeenInvocation = {
      method: req.method,
      nextResume: req.headers["next-resume"] as string | undefined,
      matchedPath: req.headers["x-matched-path"] as string | undefined,
      body: "",
      hadCaptureCallback: typeof ctx?.requestMeta?.onCacheEntryV2 === "function",
    };
    if (typeof (req as any).on === "function" && req.method === "POST") {
      record.body = await new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => resolve(Buffer.concat(chunks).toString()));
        req.on("error", () => resolve(""));
      });
    }
    seen.push(record);

    if (record.nextResume === "1" && record.method === "POST") {
      res.writeHead(opts.resumeStatus ?? 200, { "content-type": "text/html" });
      res.end("<resumed-tail>");
      return;
    }
    // Render invocation: report the entry to the platform, then emit the truncated shell.
    await ctx?.requestMeta?.onCacheEntryV2?.(
      { value: { kind: "APP_PAGE", postponed: "PPR-STATE-TOKEN", html: "<shell>" } },
      { url: "https://app.example.com/novel/early-span" },
    );
    res.writeHead(200, {
      "content-type": "text/html",
      "x-nextjs-postponed": "1",
      "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
    });
    res.end("<shell>");
  };
  return handler;
}

const ELIGIBLE = { "/novel/early-span": { rootParams: [] as string[] } };

function makeDispatcher(handler: NodeHandler, options: Record<string, unknown> = {}) {
  return createDispatcher({
    handlerLoader: handlerLoaderFor("/novel/early-span", handler),
    poolName: "ssr",
    buildId: "test123",
    staticAssets: [],
    pprCapableRoutes: ELIGIBLE,
    ...options,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("shell-less PPR capable route: live postpone → canonical resume → appended tail", () => {
  it("completes a postponed document by POSTing the captured state back with next-resume and appending the tail", async () => {
    const seen: SeenInvocation[] = [];
    const dispatcher = makeDispatcher(postponingHandler(seen));
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/novel/early-span"), res, routeResolution());

    expect(seen).toHaveLength(2);
    expect(seen[0]!.hadCaptureCallback).toBe(true);
    expect(seen[1]!.method).toBe("POST");
    expect(seen[1]!.nextResume).toBe("1");
    expect(seen[1]!.body).toBe("PPR-STATE-TOKEN");
    expect(res._status).toBe(200);
    expect(res._body).toBe("<shell><resumed-tail>");
  });

  it("leaves a render that does NOT postpone completely alone (the without-io flavour)", async () => {
    const seen: SeenInvocation[] = [];
    const plainDynamic: NodeHandler = (req, res, ctx) => {
      seen.push({
        method: req.method,
        nextResume: req.headers["next-resume"] as string | undefined,
        matchedPath: undefined,
        body: "",
        hadCaptureCallback: typeof ctx?.requestMeta?.onCacheEntryV2 === "function",
        minimalMode: ctx?.requestMeta?.minimalMode,
      });
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<complete-dynamic-document>");
    };
    const dispatcher = makeDispatcher(plainDynamic);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/novel/early-span"), res, routeResolution());

    expect(seen).toHaveLength(1);
    expect(res._body).toBe("<complete-dynamic-document>");
  });

  it("never resumes a route OUTSIDE the eligible class, even when it emits the postpone header", async () => {
    // A non-PPR APP_PAGE can emit x-nextjs-postponed (dispatch-streaming pins one); it must
    // not be resumed. NOTE the inert `onCacheEntryV2: async () => false` stub that dispatch
    // passes to EVERY invocation today stays exactly as-is for ineligible routes — its
    // presence is part of the measured 3,370-green baseline (app-page.ts:554-567 reads the
    // callback's existence), so eligibility must only ever swap the stub's BODY, never add or
    // remove the callback.
    const seen: SeenInvocation[] = [];
    const dispatcher = makeDispatcher(postponingHandler(seen), { pprCapableRoutes: {} });
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/novel/early-span"), res, routeResolution());

    expect(seen).toHaveLength(1);
    expect(res._body).toBe("<shell>");
  });

  it("never resumes a root-params template (those run non-minimal already)", async () => {
    const seen: SeenInvocation[] = [];
    const dispatcher = makeDispatcher(postponingHandler(seen), {
      pprCapableRoutes: { "/novel/early-span": { rootParams: ["lang"] } },
    });
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/novel/early-span"), res, routeResolution());

    expect(seen).toHaveLength(1);
    expect(res._body).toBe("<shell>");
  });

  it("does not run the document POST-resume protocol for an RSC response", async () => {
    const seen: SeenInvocation[] = [];
    const rscHandler: NodeHandler = async (req, res, ctx) => {
      seen.push({
        method: req.method,
        nextResume: req.headers["next-resume"] as string | undefined,
        matchedPath: undefined,
        body: "",
        hadCaptureCallback: typeof ctx?.requestMeta?.onCacheEntryV2 === "function",
        minimalMode: ctx?.requestMeta?.minimalMode,
      });
      // Real generated RSC entrypoints own their Flight response. Even if they report an APP_PAGE
      // cache entry through the always-present callback, the adapter must not append an HTML-style
      // POST resume tail to this transport.
      await ctx?.requestMeta?.onCacheEntryV2?.({
        value: { kind: "APP_PAGE", postponed: "RSC-STATE", html: "unused" },
      });
      res.writeHead(200, { "content-type": "text/x-component" });
      res.end("<complete-flight>");
    };
    const dispatcher = makeDispatcher(rscHandler, {
      rscConfig: { header: "rsc", suffix: ".rsc" },
    });
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/novel/early-span", { rsc: "1" }), res, routeResolution());

    expect(seen).toHaveLength(1);
    expect(seen[0]!.nextResume).toBeUndefined();
    expect(seen[0]!.minimalMode).toBe(false);
    expect(res._body).toBe("<complete-flight>");
  });

  it("serves the shell alone when the resume invocation fails — never the error body", async () => {
    const seen: SeenInvocation[] = [];
    const dispatcher = makeDispatcher(postponingHandler(seen, { resumeStatus: 500 }));
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/novel/early-span"), res, routeResolution());

    expect(seen).toHaveLength(2);
    expect(res._status).toBe(200);
    expect(res._body).toBe("<shell>");
  });
});

describe("minimal invocations carry a fresh x-invocation-id (matrix B-cluster)", () => {
  // Canary's ResponseCache grew a minimal-mode LRU with compound keys
  // (pathname + invocationID, response-cache/index.ts:134) — the platform contract is a
  // unique `x-invocation-id` header per invocation (route-module.ts:1153), which scopes
  // reuse to one request (Vercel stamps one per lambda invocation). Without it the cache
  // falls back to TTL mode and REPLAYS minimal renders byte-identically across requests —
  // measured live as the matrix's empty-shell "frozen badge" failures. The pool stamps a
  // fresh UUID on every minimal loopback invocation.
  it("stamps a unique x-invocation-id per minimal invocation", async () => {
    const ids: Array<string | undefined> = [];
    const handler: NodeHandler = (req, res) => {
      ids.push(req.headers["x-invocation-id"] as string | undefined);
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>fresh</p>");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(mockReq("/novel/early-span"), mockRes(), routeResolution());
    await dispatcher.dispatch(mockReq("/novel/early-span"), mockRes(), routeResolution());
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("never lets a client-supplied x-invocation-id through", async () => {
    // A client controlling the cache-scoping key could pin itself to another request's
    // invocation scope; the pool's stamp must always win.
    let seen: string | undefined;
    const handler: NodeHandler = (req, res) => {
      seen = req.headers["x-invocation-id"] as string | undefined;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(
      mockReq("/novel/early-span", { "x-invocation-id": "attacker-chosen" }),
      mockRes(),
      routeResolution(),
    );
    expect(seen).toBeTruthy();
    expect(seen).not.toBe("attacker-chosen");
  });
});

describe("durable onCacheEntryV2 Valkey persistence for fully-keyed shell-less PPR routes", () => {
  const FULLY_KEYED = {
    "/[slug]/server": { rootParams: [] as string[], allowQuery: ["nxtPslug"] },
  };

  function memoryPlatformCache() {
    const store = new Map<
      string,
      { lastModified: number; value: Record<string, unknown>; isStale?: boolean; tags?: string[] }
    >();
    const writes: Array<{ key: string; data: Record<string, unknown>; ctx: unknown }> = [];
    return {
      store,
      writes,
      platformCache: {
        read: vi.fn(async (key: string) => store.get(key) ?? null),
        readStored: vi.fn(async (key: string) => store.get(key) ?? null),
        readSeed: vi.fn(async () => null),
        write: vi.fn(async (key: string, data: Record<string, unknown>, ctx?: any) => {
          writes.push({ key, data, ctx });
          store.set(key, { lastModified: Date.now(), value: data, tags: ctx?.tags });
        }),
      },
    };
  }

  it("persists a postponed PPR shell on Request 1 and reuses that exact shell on Request 2 with fresh dynamic resumes", async () => {
    const { store, writes, platformCache } = memoryPlatformCache();
    let prerenderCount = 0;
    let resumeCount = 0;
    const handler: NodeHandler = async (req, res, ctx) => {
      const injectedPostponed = ctx?.requestMeta?.postponed as string | undefined;
      if (injectedPostponed) {
        resumeCount++;
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<resumed-${resumeCount}-from-${injectedPostponed}>`);
        return;
      }
      if (req.headers["next-resume"] === "1" && req.method === "POST") {
        resumeCount++;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<resumed-${resumeCount}-from-${Buffer.concat(chunks).toString()}>`);
        return;
      }
      prerenderCount++;
      const spanId = `SPAN-${prerenderCount}`;
      const handled = await ctx?.requestMeta?.onCacheEntryV2?.(
        {
          value: {
            kind: "APP_PAGE",
            postponed: `STATE-${prerenderCount}`,
            html: {
              isDynamic: false,
              toUnchunkedString: () => `<!DOCTYPE html><span id="t7">${spanId}</span>`,
            },
            headers: { "x-next-cache-tags": "_N_T_/layout,custom-tag" },
            status: 200,
          },
          cacheControl: { revalidate: 3600 },
        },
        { url: "https://app.example.com/novel/server" },
      );
      if (handled) return;
      res.writeHead(200, { "content-type": "text/html", "x-nextjs-postponed": "1" });
      res.end("SHOULD-NOT-FALL-THROUGH");
    };

    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/[slug]/server", handler),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprCapableRoutes: FULLY_KEYED,
      incrementalCacheShared: true,
      partialPrefetching: true,
      platformCache,
    });
    const resMatch = routeResolution({
      matchedPathname: "/[slug]/server",
      routeMatches: { slug: "novel" },
    });

    // Request 1 (cold miss): single blocking prerender persists shell + postponed state,
    // then Option D appends the resumed dynamic tail onto that exact shell.
    const res1 = mockRes();
    await dispatcher.dispatch(mockReq("/novel/server"), res1, resMatch);
    expect(prerenderCount).toBe(1);
    expect(resumeCount).toBe(1);
    expect(res1._status).toBe(200);
    expect(res1._body).toBe('<!DOCTYPE html><span id="t7">SPAN-1</span><resumed-1-from-STATE-1>');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.key).toBe("/novel/server");
    expect((writes[0]!.ctx as { tags?: string[] }).tags).toEqual([
      "_N_T_/layout",
      "custom-tag",
      "_N_T_/novel/server",
    ]);
    expect(store.has("/novel/server")).toBe(true);

    // Request 2 (warm hit, simulating another replica reading the same Valkey entry):
    // reuses SPAN-1 shell from Valkey without re-prerendering and resumes fresh dynamic holes.
    const res2 = mockRes();
    await dispatcher.dispatch(mockReq("/novel/server"), res2, resMatch);
    expect(prerenderCount).toBe(1);
    expect(resumeCount).toBe(2);
    expect(res2._status).toBe(200);
    expect(res2._body).toBe('<!DOCTYPE html><span id="t7">SPAN-1</span><resumed-2-from-STATE-1>');
  });

  it("persists a complete static APP_PAGE entry, returns true to avoid spurious PPR sentinel, and serves Request 2 directly from Valkey", async () => {
    const { writes, platformCache } = memoryPlatformCache();
    let invocations = 0;
    const handler: NodeHandler = async (_req, res, ctx) => {
      invocations++;
      res.setHeader("x-nextjs-prerender", "1");
      const handled = await ctx?.requestMeta?.onCacheEntryV2?.(
        {
          value: {
            kind: "APP_PAGE",
            html: {
              isDynamic: false,
              toUnchunkedString: () => "<!DOCTYPE html><main>Complete static</main>",
            },
            headers: { "x-next-cache-tags": "_N_T_/novel/server" },
            status: 200,
          },
          cacheControl: { revalidate: 3600 },
        },
        { url: "https://app.example.com/novel/server" },
      );
      if (handled) return;
      // If onCacheEntryV2 returned false, Next's test-mode minimal fallback would prepend
      // <!-- PPR_BOUNDARY_SENTINEL --> before <!DOCTYPE html>.
      res.end("<!-- PPR_BOUNDARY_SENTINEL --><!DOCTYPE html><main>Complete static</main>");
    };

    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/[slug]/server", handler),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprCapableRoutes: FULLY_KEYED,
      incrementalCacheShared: true,
      platformCache,
    });
    const resMatch = routeResolution({
      matchedPathname: "/[slug]/server",
      routeMatches: { slug: "novel" },
    });

    const res1 = mockRes();
    await dispatcher.dispatch(mockReq("/novel/server"), res1, resMatch);
    expect(invocations).toBe(1);
    expect(writes).toHaveLength(1);
    expect(res1._body).toBe("<!DOCTYPE html><main>Complete static</main>");
    expect(res1._body).not.toContain("PPR_BOUNDARY_SENTINEL");

    const res2 = mockRes();
    await dispatcher.dispatch(mockReq("/novel/server"), res2, resMatch);
    expect(invocations).toBe(1); // served directly from Valkey without invoking handler
    expect(res2._body).toBe(res1._body);
    expect(res2._headers["x-nextjs-prerender"]).toBe("1");
  });

  it("never persists 5xx errors, revalidate:0 entries, or live dynamic RenderResults, and fails open on Valkey write errors", async () => {
    const cases = [
      {
        name: "500 error shell",
        entry: {
          value: {
            kind: "APP_PAGE",
            status: 500,
            html: { isDynamic: false, toUnchunkedString: () => "<error>" },
          },
          cacheControl: { revalidate: 3600 },
        },
      },
      {
        name: "revalidate: 0",
        entry: {
          value: {
            kind: "APP_PAGE",
            status: 200,
            html: { isDynamic: false, toUnchunkedString: () => "<uncacheable>" },
          },
          cacheControl: { revalidate: 0 },
        },
      },
      {
        name: "dynamic RenderResult stream",
        entry: {
          value: {
            kind: "APP_PAGE",
            status: 200,
            html: {
              isDynamic: true,
              toUnchunkedString: () => {
                throw new Error("must not consume dynamic stream");
              },
            },
          },
          cacheControl: { revalidate: 3600 },
        },
      },
    ];

    for (const tc of cases) {
      const { writes, platformCache } = memoryPlatformCache();
      const handler: NodeHandler = async (_req, res, ctx) => {
        const handled = await ctx?.requestMeta?.onCacheEntryV2?.(tc.entry, {
          url: "https://app.example.com/novel/server",
        });
        expect(handled, tc.name).toBe(false);
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<fallback-rendered>");
      };
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/[slug]/server", handler),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprCapableRoutes: FULLY_KEYED,
        incrementalCacheShared: true,
        platformCache,
      });
      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/novel/server"),
        res,
        routeResolution({ matchedPathname: "/[slug]/server", routeMatches: { slug: "novel" } }),
      );
      expect(writes, tc.name).toHaveLength(0);
      expect(res._body, tc.name).toBe("<fallback-rendered>");
    }

    // Fail-open when Valkey write throws: foreground response still succeeds.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const failingPlatformCache = {
        read: vi.fn(async () => null),
        readStored: vi.fn(async () => null),
        readSeed: vi.fn(async () => null),
        write: vi.fn(async () => {
          throw new Error("valkey connection reset");
        }),
      };
      const handler: NodeHandler = async (_req, res, ctx) => {
        const handled = await ctx?.requestMeta?.onCacheEntryV2?.(
          {
            value: {
              kind: "APP_PAGE",
              status: 200,
              html: { isDynamic: false, toUnchunkedString: () => "<!DOCTYPE html><p>ok</p>" },
            },
            cacheControl: { revalidate: 60 },
          },
          { url: "https://app.example.com/novel/server" },
        );
        if (handled) return;
        res.end("unused");
      };
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/[slug]/server", handler),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprCapableRoutes: FULLY_KEYED,
        incrementalCacheShared: true,
        platformCache: failingPlatformCache,
      });
      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/novel/server"),
        res,
        routeResolution({ matchedPathname: "/[slug]/server", routeMatches: { slug: "novel" } }),
      );
      expect(res._status).toBe(200);
      expect(res._body).toBe("<!DOCTYPE html><p>ok</p>");
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining("failed to persist onCacheEntryV2 entry"),
        expect.any(Error),
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("hands stale Valkey entries to Next non-minimally for SWR regeneration", async () => {
    const { store, platformCache } = memoryPlatformCache();
    store.set("/novel/server", {
      lastModified: Date.now() - 10_000,
      isStale: true,
      value: { kind: "APP_PAGE", html: "<stale>" },
    });
    let observedMinimal: boolean | undefined;
    const handler: NodeHandler = async (_req, res, ctx) => {
      observedMinimal = ctx?.requestMeta?.minimalMode;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<swr-regenerated>");
    };
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/[slug]/server", handler),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprCapableRoutes: FULLY_KEYED,
      incrementalCacheShared: true,
      platformCache,
    });
    const res = mockRes();
    await dispatcher.dispatch(
      mockReq("/novel/server"),
      res,
      routeResolution({ matchedPathname: "/[slug]/server", routeMatches: { slug: "novel" } }),
    );
    expect(observedMinimal).toBe(false);
    expect(res._body).toBe("<swr-regenerated>");
  });
});
