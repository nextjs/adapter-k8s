// tests/pool-server/dispatch-invocation.test.ts
// Regression tests for the handler-invocation boundary (loopback invocation +
// response relay), covering the live-deploy regressions:
//  1. requestMeta.initURL must carry the real public scheme (x-forwarded-proto) —
//     a hardcoded http:// made every absolute App Route redirect escape to http.
//  2. A rewrite's invocation target must NOT become the loopback request URL. Generated
//     entrypoints derive `req.url` / `request.nextUrl` / `resolvedAsPath` from
//     `new URL(innerReq.url, initURL)`, and `next start` hands them the PUBLIC url
//     (BaseServer: `request.url = initURL.pathname + initURL.search`), carrying the
//     rewrite target only through requestMeta. Passing the destination made req.url,
//     router.asPath and usePathname all report the rewrite destination. The single
//     exception is an App ROUTE handler, whose search params have no requestMeta
//     channel at all — the rewrite query folds onto the PUBLIC pathname there.
//  3. The same HTTP field must not be forwarded twice: on a shared-cache miss the
//     generated app-page template appends captured entry headers onto a response
//     whose streaming render already set them (duplicate identical `link` doubled
//     React's reactMaxHeadersLength budget at the client).
//  4. `x-nextjs-prerender`-marked responses must get the adapter's CDN cache policy —
//     an s-maxage=31536000 leak was stored untagged by Cloud CDN for a year and
//     tag-based cutover invalidation could never purge it (M13, stamping side).
//  5. PPR ownership must distinguish injected shells, runtime capture, unresolved root
//     params, and requests that cannot be resumed at the adapter boundary.
import { describe, it, expect, vi, afterEach } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { createDispatcher, invokeLocalHandlerOverHttp } from "../../src/pool-server/dispatch.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ResolveResult } from "../../src/pool-server/resolve.js";

type NodeHandler = (req: IncomingMessage, res: ServerResponse, ctx: any) => unknown;

function mockReq(
  url: string,
  headers: Record<string, string> = {},
  method: string = "GET",
): IncomingMessage {
  return {
    url,
    method,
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

function handlerLoaderFor(pathname: string, handler: NodeHandler, type = "APP_ROUTE") {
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
    matchedPathname: "/api/echo",
    routeMatches: null,
    resolvedHeaders: undefined,
    ...overrides,
  } as ResolveResult;
}

function makeDispatcher(handler: NodeHandler, options: Record<string, unknown> = {}) {
  return createDispatcher({
    handlerLoader: handlerLoaderFor("/api/echo", handler),
    poolName: "ssr",
    buildId: "test123",
    staticAssets: [],
    ...options,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("local handler loopback reuse", () => {
  it("survives reuse at the loopback server's idle timeout without replaying the handler", async () => {
    const handler = vi.fn((_req: IncomingMessage, res: ServerResponse) => res.end("ok"));
    const invoke = () => {
      const res = mockRes();
      return invokeLocalHandlerOverHttp({
        handler: handler as never,
        req: mockReq("/idle-reuse"),
        res,
        matchedPathname: "/idle-reuse",
        routeMatches: null,
        bufferedBody: undefined,
      }).then(() => res);
    };

    await invoke();
    // Let the default 5s keep-alive timeout (+1s buffer in newer Node) become due without
    // processing its socket close. Reusing the socket now reproduces the live six-second
    // probe gap: the server's due timer races the next request and resets the connection.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6_100);
    expect((await invoke())._body).toBe("ok");
    expect(handler).toHaveBeenCalledTimes(2);
  }, 10_000);

  it("reuses one process-level listener and connection for bodyless reads", async () => {
    const listenerPorts: number[] = [];
    const peerPorts: number[] = [];
    const handler: NodeHandler = (req, res) => {
      listenerPorts.push(req.socket.localPort!);
      peerPorts.push(req.socket.remotePort!);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    };

    for (let invocation = 0; invocation < 3; invocation++) {
      await invokeLocalHandlerOverHttp({
        handler: handler as never,
        req: mockReq(`/reuse-${invocation}`),
        res: mockRes(),
        matchedPathname: "/[slug]",
        routeMatches: { slug: `reuse-${invocation}` },
        bufferedBody: undefined,
      });
    }

    expect(listenerPorts).toHaveLength(3);
    expect(new Set(listenerPorts)).toHaveLength(1);
    expect(new Set(peerPorts)).toHaveLength(1);
  });

  it("keeps mutation connections invocation-scoped", async () => {
    const peerPorts: number[] = [];
    const handler: NodeHandler = (req, res) => {
      peerPorts.push(req.socket.remotePort!);
      res.end("ok");
    };

    for (let invocation = 0; invocation < 3; invocation++) {
      await invokeLocalHandlerOverHttp({
        handler: handler as never,
        req: mockReq(`/mutation-${invocation}`, {}, "POST"),
        res: mockRes(),
        matchedPathname: "/mutation",
        routeMatches: null,
        bufferedBody: Buffer.alloc(0),
      });
    }

    // Generated action entrypoints attach request-body state to their socket. Never let a later
    // mutation inherit it; this is the boundary the app-action-size-limit fixture regressed.
    expect(new Set(peerPorts)).toHaveLength(3);
  });

  it("does not let a mutation poison the reusable read connection", async () => {
    const peerPorts: number[] = [];
    const invoke = (method: "GET" | "POST") =>
      invokeLocalHandlerOverHttp({
        handler: ((req: IncomingMessage, innerRes: ServerResponse) => {
          peerPorts.push(req.socket.remotePort!);
          innerRes.end("ok");
        }) as never,
        req: mockReq(`/${method.toLowerCase()}`, {}, method),
        res: mockRes(),
        matchedPathname: "/boundary",
        routeMatches: null,
        bufferedBody: method === "POST" ? Buffer.from("action") : undefined,
      });

    await invoke("GET");
    await invoke("POST");
    await invoke("GET");

    expect(peerPorts[0]).toBe(peerPorts[2]);
    expect(peerPorts[1]).not.toBe(peerPorts[0]);
  });

  it("keeps concurrent invocation closures isolated and hides its selector header", async () => {
    const responseA = mockRes();
    const responseB = mockRes();
    const invoke = (name: string, delay: number, res: ServerResponse) =>
      invokeLocalHandlerOverHttp({
        handler: (async (req: IncomingMessage, innerRes: ServerResponse) => {
          expect(req.headers["x-adapter-k8s-local-invocation"]).toBeUndefined();
          await new Promise((resolve) => setTimeout(resolve, delay));
          innerRes.end(name);
        }) as never,
        req: mockReq(`/${name}`),
        res,
        matchedPathname: "/[slug]",
        routeMatches: { slug: name },
        bufferedBody: undefined,
      });

    await Promise.all([invoke("alpha", 20, responseA), invoke("beta", 0, responseB)]);

    expect(responseA._body).toBe("alpha");
    expect(responseB._body).toBe("beta");
  });

  it("restores each invocation's async context on the shared listener", async () => {
    const storage = new AsyncLocalStorage<string>();
    const seen: string[] = [];

    const invoke = (context: string) =>
      storage.run(context, () =>
        invokeLocalHandlerOverHttp({
          handler: ((_req: IncomingMessage, innerRes: ServerResponse) => {
            seen.push(storage.getStore() ?? "missing");
            innerRes.end("ok");
          }) as never,
          req: mockReq(`/${context}`),
          res: mockRes(),
          matchedPathname: "/[slug]",
          routeMatches: { slug: context },
          bufferedBody: undefined,
        }),
      );

    await invoke("first");
    await invoke("second");

    expect(seen).toEqual(["first", "second"]);
  });

  it("does not reuse a connection whose handler answered before consuming the request body", async () => {
    const peerPorts: number[] = [];
    const earlyResponse = invokeLocalHandlerOverHttp({
      handler: ((req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        innerRes.writeHead(413);
        innerRes.end("too large");
      }) as never,
      req: mockReq("/too-large", { "content-type": "application/octet-stream" }, "POST"),
      res: mockRes(),
      matchedPathname: "/too-large",
      routeMatches: null,
      bufferedBody: Buffer.alloc(3 * 1024 * 1024),
      handlerTimeoutMs: 1_000,
    });
    await earlyResponse;

    const nextResponse = mockRes();
    await invokeLocalHandlerOverHttp({
      handler: ((req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        innerRes.end("healthy");
      }) as never,
      req: mockReq("/healthy"),
      res: nextResponse,
      matchedPathname: "/healthy",
      routeMatches: null,
      bufferedBody: undefined,
      handlerTimeoutMs: 1_000,
    });

    expect(nextResponse._body).toBe("healthy");
    expect(new Set(peerPorts)).toHaveLength(2);
  });
});

describe("RSC cache-busting query param (_rsc)", () => {
  it("strips _rsc from the invocation URL for RSC requests, keeping other params", async () => {
    // base-server deletes NEXT_RSC_UNION_QUERY ('_rsc') from the render query
    // (base-server.ts:2719-2722) — the param exists only to partition browser/CDN caches.
    // Our loopback kept it, so the generated entrypoint saw an unexpected query param,
    // ssgCacheKey went null, and the stale-entry BACKGROUND REVALIDATION gate disarmed:
    // resume-data-cache's post-revalidateTag flow served stale forever under the suite's
    // cache-busted fetches while the identical param-less curl sequence passed.
    let innerUrl: string | undefined;
    const handler: NodeHandler = (req, res) => {
      innerUrl = req.url;
      res.writeHead(200, { "content-type": "text/x-component" });
      res.end("flight");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(
      mockReq("/api/echo?_rsc=abc123&keep=1", { rsc: "1" }),
      mockRes(),
      routeResolution(),
    );
    expect(innerUrl).toBe("/api/echo?keep=1");
  });

  it("leaves non-RSC requests untouched", async () => {
    let innerUrl: string | undefined;
    const handler: NodeHandler = (req, res) => {
      innerUrl = req.url;
      res.writeHead(200, {});
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(mockReq("/api/echo?_rsc=abc123"), mockRes(), routeResolution());
    expect(innerUrl).toBe("/api/echo?_rsc=abc123");
  });
});

describe("requestMeta.initURL public scheme", () => {
  it("derives the initURL scheme from a validated x-forwarded-proto", async () => {
    let initURL: string | undefined;
    const handler: NodeHandler = (_req, res, ctx) => {
      initURL = ctx.requestMeta.initURL;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(
      mockReq("/api/echo", { "x-forwarded-proto": "https" }),
      res,
      routeResolution(),
    );
    expect(initURL).toBe("https://app.example.com/api/echo");
    expect(res._status).toBe(200);
  });

  it("falls back to http for a spoofed/garbage x-forwarded-proto", async () => {
    let initURL: string | undefined;
    const handler: NodeHandler = (_req, res, ctx) => {
      initURL = ctx.requestMeta.initURL;
      res.writeHead(200, {});
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(
      mockReq("/api/echo", { "x-forwarded-proto": "javascript:" }),
      mockRes(),
      routeResolution(),
    );
    expect(initURL).toBe("http://app.example.com/api/echo");
  });
});

describe("shared use-cache preparation", () => {
  it("refreshes shared invalidation state before entering the Next handler", async () => {
    const order: string[] = [];
    const prepareUseCache = vi.fn(async () => {
      order.push("prepare");
    });
    const localHandlerInvoker = vi.fn(async () => {
      order.push("invoke");
    });
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/api/echo", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      prepareUseCache,
      localHandlerInvoker: localHandlerInvoker as any,
    });

    await dispatcher.dispatch(mockReq("/api/echo"), mockRes(), routeResolution());

    expect(prepareUseCache).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["prepare", "invoke"]);
  });

  it("runs module loading and invocation inside the prepared request scope", async () => {
    const order: string[] = [];
    let scopeDepth = 0;
    const prepareUseCache = vi.fn(async () => <T>(callback: () => T): T => {
      order.push("scope-enter");
      scopeDepth++;
      try {
        const result = callback();
        if (result instanceof Promise) {
          return result.finally(() => {
            scopeDepth--;
            order.push("scope-exit");
          }) as T;
        }
        scopeDepth--;
        order.push("scope-exit");
        return result;
      } catch (error) {
        scopeDepth--;
        order.push("scope-exit");
        throw error;
      }
    });
    const handlerLoader = handlerLoaderFor("/api/echo", vi.fn());
    handlerLoader.load.mockImplementation(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      order.push("load");
      return vi.fn();
    });
    const localHandlerInvoker = vi.fn(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      order.push("invoke");
    });
    const dispatcher = createDispatcher({
      handlerLoader,
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      prepareUseCache,
      localHandlerInvoker: localHandlerInvoker as any,
    });

    await dispatcher.dispatch(mockReq("/api/echo"), mockRes(), routeResolution());

    expect(prepareUseCache).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["scope-enter", "load", "invoke", "scope-exit"]);
  });

  it("runs a not-found entrypoint inside the prepared request scope", async () => {
    let scopeDepth = 0;
    const prepareUseCache = vi.fn(async () => <T>(callback: () => T): T => {
      scopeDepth++;
      const result = callback();
      if (result instanceof Promise) {
        return result.finally(() => {
          scopeDepth--;
        }) as T;
      }
      scopeDepth--;
      return result;
    });
    const handlerLoader = handlerLoaderFor("/_not-found", vi.fn());
    handlerLoader.load.mockImplementation(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      return vi.fn();
    });
    const localHandlerInvoker = vi.fn(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
    });
    const dispatcher = createDispatcher({
      handlerLoader,
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      prepareUseCache,
      localHandlerInvoker: localHandlerInvoker as any,
    });

    await dispatcher.dispatch(mockReq("/missing"), mockRes(), { kind: "not-found" });

    expect(prepareUseCache).toHaveBeenCalledTimes(1);
    expect(localHandlerInvoker).toHaveBeenCalledOnce();
  });

  it("refreshes before a tagged prerender seed can return", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-use-cache-seed-"));
    const seedFile = path.join(dir, "seed.html");
    writeFileSync(seedFile, "<html>seed</html>");
    try {
      const order: string[] = [];
      const prepareUseCache = vi.fn(async () => {
        order.push("prepare");
      });
      const checkShellStale = vi.fn(async () => {
        order.push("stale-check");
        return false;
      });
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/seed", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        builtAt: new Date().toISOString(),
        staticAssets: [
          {
            pathname: "/seed",
            filePath: seedFile,
            cacheControl: "public, max-age=0, must-revalidate",
            headers: { "x-next-cache-tags": "seed-tag" },
            prerender: true,
            revalidate: false,
          },
        ],
        prepareUseCache,
        checkShellStale,
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/seed"),
        res,
        routeResolution({ matchedPathname: "/seed" }),
      );

      expect(res._body).toContain("seed");
      expect(prepareUseCache).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["prepare", "stale-check"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("requestMeta path encoding", () => {
  it.each([undefined, "/%F0%9F%8E%89"])(
    "keeps the public URL encoded but gives Next a decoded concrete pathname (%s)",
    async (invocationPath) => {
      let seen:
        | {
            innerUrl: string | undefined;
            params: unknown;
            resolvedPathname: unknown;
            rewrittenPathname: unknown;
          }
        | undefined;
      const handler: NodeHandler = (req, res, ctx) => {
        seen = {
          innerUrl: req.url,
          params: ctx.requestMeta.params,
          resolvedPathname: ctx.requestMeta.resolvedPathname,
          rewrittenPathname: ctx.requestMeta.rewrittenPathname,
        };
        res.writeHead(200);
        res.end("ok");
      };

      await invokeLocalHandlerOverHttp({
        handler: handler as never,
        req: mockReq("/%F0%9F%8E%89"),
        res: mockRes(),
        matchedPathname: "/[slug]",
        routeMatches: { nxtPslug: "%F0%9F%8E%89" },
        routeParamPathname: "/🎉",
        ...(invocationPath ? { invocationPath } : {}),
        bufferedBody: undefined,
      });

      expect(seen?.innerUrl).toBe("/%F0%9F%8E%89");
      expect(seen?.params).toEqual({ slug: "🎉" });
      expect(seen?.resolvedPathname).toBe("/🎉");
      expect(seen?.rewrittenPathname).toBe(invocationPath ? "/🎉" : undefined);
    },
  );
});

describe("Server Action forwarded authority", () => {
  async function invokeAction(headers: Record<string, string>) {
    let innerHeaders: IncomingMessage["headers"] | undefined;
    const handler: NodeHandler = (req, res) => {
      innerHeaders = req.headers;
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(
      mockReq("/api/echo", { "next-action": "action-id", ...headers }, "POST"),
      mockRes(),
      routeResolution(),
    );
    return innerHeaders;
  }

  it("copies the public Host when x-forwarded-host is absent", async () => {
    const headers = await invokeAction({ host: "public.example:8443" });
    expect(headers?.["x-forwarded-host"]).toBe("public.example:8443");
  });

  it("preserves an existing x-forwarded-host", async () => {
    const headers = await invokeAction({
      host: "internal.example:3000",
      "x-forwarded-host": "public.example:8443",
    });
    expect(headers?.["x-forwarded-host"]).toBe("public.example:8443");
  });
});

describe("public request URL vs rewrite invocation target", () => {
  // Empirically pinned against `next start` (Next 16.2.10) on the upstream fixtures:
  //   /blog-post-2 -> /blog/post-2?hello=world   req.url + asPath = "/blog-post-2",
  //                                              resolvedUrl = "/blog/post-2",
  //                                              query = { post, hello }
  //   /rewrite-source/foo -> /rewrite-target     req.url + asPath = "/rewrite-source/foo"
  //   /rewritten-use-pathname -> /hooks/...      usePathname() = "/rewritten-use-pathname"
  // The destination must therefore stay OUT of the loopback URL for Pages/App PAGE
  // entries; it travels through requestMeta.query / .params / .resolvedPathname.
  function captureInvocation(type: string) {
    const seen: { innerUrl?: string | undefined; initURL?: string | undefined; meta?: any } = {};
    const handler: NodeHandler = (req, res, ctx) => {
      seen.innerUrl = req.url;
      seen.initURL = ctx.requestMeta.initURL;
      seen.meta = ctx.requestMeta;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    };
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/api/echo", handler, type),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
    });
    return { seen, dispatcher };
  }

  it("keeps the public URL byte-exact for a rewritten Pages request", async () => {
    const { seen, dispatcher } = captureInvocation("PAGES");
    await dispatcher.dispatch(
      mockReq("/rewrite-source/foo", { "x-forwarded-proto": "https" }),
      mockRes(),
      routeResolution({
        invokePath: "/api/echo?path=foo",
        invocationQuery: { path: "foo" },
      }),
    );
    // `next start`: req.url / asPath stay on the source; the destination reaches the
    // entry as requestMeta.resolvedPathname + requestMeta.query only.
    expect(seen.innerUrl).toBe("/rewrite-source/foo");
    expect(seen.initURL).toBe("https://app.example.com/rewrite-source/foo");
    expect(seen.meta.resolvedPathname).toBe("/api/echo");
    expect(seen.meta.rewrittenPathname).toBe("/api/echo");
    expect(seen.meta.query).toEqual({ path: "foo" });
  });

  it("keeps the public URL for a rewritten App PAGE request (usePathname parity)", async () => {
    const { seen, dispatcher } = captureInvocation("APP_PAGE");
    await dispatcher.dispatch(
      mockReq("/rewritten-use-pathname"),
      mockRes(),
      routeResolution({ invokePath: "/api/echo" }),
    );
    expect(seen.innerUrl).toBe("/rewritten-use-pathname");
  });

  it("does not let a rewrite-added query leak into a Pages loopback URL", async () => {
    const { seen, dispatcher } = captureInvocation("PAGES");
    await dispatcher.dispatch(
      mockReq("/blog-post-2"),
      mockRes(),
      routeResolution({
        invokePath: "/api/echo?hello=world",
        invocationQuery: { hello: "world" },
      }),
    );
    expect(seen.innerUrl).toBe("/blog-post-2");
    expect(seen.meta.query).toEqual({ hello: "world" });
  });

  it("folds the rewrite query onto the PUBLIC pathname for an App ROUTE handler", async () => {
    const { seen, dispatcher } = captureInvocation("APP_ROUTE");
    await dispatcher.dispatch(
      mockReq("/rewrite-query-array?cb=1", { "x-forwarded-proto": "https" }),
      mockRes(),
      routeResolution({
        invokePath: "/api/echo?item=one&item=two&cb=1",
        invocationQuery: { item: ["one", "two"], cb: "1" },
      }),
    );
    // A route handler reads search params from the request URL only (NextRequestAdapter),
    // so repeated destination keys must ride the PUBLIC pathname — never the destination
    // pathname, which would still be visible via request.nextUrl.pathname.
    expect(seen.innerUrl).toBe("/rewrite-query-array?item=one&item=two&cb=1");
    expect(seen.initURL).toBe("https://app.example.com/rewrite-query-array?cb=1");
  });

  it("keeps the public req.url when there is no rewrite", async () => {
    let innerUrl: string | undefined;
    const handler: NodeHandler = (req, res) => {
      innerUrl = req.url;
      res.writeHead(200, {});
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(mockReq("/api/echo?a=1"), mockRes(), routeResolution());
    expect(innerUrl).toBe("/api/echo?a=1");
  });

  it("does not fold query into the URL for an App ROUTE without a rewrite", async () => {
    const { seen, dispatcher } = captureInvocation("APP_ROUTE");
    await dispatcher.dispatch(
      mockReq("/api/echo?a=1"),
      mockRes(),
      routeResolution({ invocationQuery: { a: "1" } }),
    );
    expect(seen.innerUrl).toBe("/api/echo?a=1");
  });
});

describe("duplicate identical response headers are collapsed", () => {
  it("forwards a link header emitted twice with identical values only once", async () => {
    const linkValue = '</font-00.woff2>; rel=preload; as="font", </font-01.woff2>; rel=preload';
    const handler: NodeHandler = (_req, res) => {
      // Two raw `link` fields with the same value — the shared-cache-miss shape where the
      // template appends captured entry headers after the streaming render already set them.
      res.setHeader("link", [linkValue, linkValue]);
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._headers["link"]).toBe(linkValue);
  });

  it("preserves distinct repeated values and set-cookie lists", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.setHeader("link", ["</a.css>; rel=preload", "</b.css>; rel=preload"]);
      res.setHeader("set-cookie", ["a=1; Path=/", "a=1; Path=/"]);
      res.writeHead(200, {});
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    // Node folds distinct link values into a comma list — both survive.
    expect(res._headers["link"]).toContain("</a.css>");
    expect(res._headers["link"]).toContain("</b.css>");
    // set-cookie is never collapsed, even when identical.
    expect(res._headers["set-cookie"]).toEqual(["a=1; Path=/", "a=1; Path=/"]);
  });
});

describe("x-nextjs-prerender cache-control normalization (M13 stamping side)", () => {
  it("rewrites a cacheable s-maxage leak on a prerender-marked response", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, {
        "x-nextjs-prerender": "1",
        "cache-control": "s-maxage=31536000",
        "cache-tag": "stale-tag",
        "content-type": "text/html",
      });
      res.end("<p>page</p>");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
    expect(res._headers["cache-tag"]).toBeUndefined();
  });

  it("keeps a stricter uncacheable verdict on PPR-style prerender responses", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, {
        "x-nextjs-prerender": "1",
        "x-nextjs-postponed": "1",
        "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
      });
      res.end("shell");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._headers["cache-control"]).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });
});

describe("closed route invocation", () => {
  it.each([{ allowQuery: ["lang", "item"] }, { allowQuery: ["lang"] }])(
    "lets Next revalidate closed prefixes when the cache key selects %j",
    async ({ allowQuery }) => {
      const template = "/[lang]/[item]";
      const renders: boolean[] = [];
      const d = createDispatcher({
        handlerLoader: handlerLoaderFor(template, vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test",
        staticAssets: [],
        pprCapableRoutes: { [template]: { rootParams: [], allowQuery } },
        strictDynamicRoutes: [{ template, pageRegex: /^\/[^/]+\/[^/]+$/ }],
        prerenderedPaths: new Set(["/en/item"]),
        emulatePlatformCache: true,
        entrypointOwnsPprShell: true,
        localHandlerInvoker: async ({ res, minimalMode }) => {
          renders.push(!!minimalMode);
          res.writeHead(200);
          res.end("generation-" + renders.length);
        },
      });
      for (let i = 1; i <= 2; i++) {
        const res = mockRes();
        await d.dispatch(
          mockReq("/en/item"),
          res,
          routeResolution({
            matchedPathname: template,
            routeMatches: { lang: "en", item: "item" },
          }),
        );
        expect(res._body).toBe("generation-" + i);
      }
      expect(renders).toEqual([false, false]);
    },
  );
  it("preserves a literal percent sequence in a concrete output's dynamic params", async () => {
    const handler: NodeHandler = (_req, res, ctx) =>
      res.end(JSON.stringify(ctx.requestMeta.params));
    const d = createDispatcher({
      handlerLoader: handlerLoaderFor("/p/[slug]", handler, "APP_PAGE"),
      outputIds: ["/p/[slug]"],
      poolName: "ssr",
      buildId: "test",
      staticAssets: [],
    });
    const res = mockRes();
    await d.dispatch(
      mockReq("/p/literal%2520value"),
      res,
      routeResolution({ matchedPathname: "/p/literal%20value" }),
    );
    expect(JSON.parse(res._body)).toEqual({ slug: "literal%20value" });
  });
  it.each([
    ["POST", "/p/[slug]", "known", "127.0.0.1", 200],
    ["POST", "/p/[slug]/", "known", "::1", 200],
    ["POST", "/p/[slug]", "unknown", "127.0.0.1", 404],
    ["POST", "/p/unlisted", "known", "127.0.0.1", 404],
    ["GET", "/p/[slug]", "known", "127.0.0.1", 404],
    ["POST", "/p/[slug]", "known", "192.0.2.1", 404],
  ] as const)(
    "checks a forwarded worker template %s %s %s %s",
    async (method, pathname, id, address, status) => {
      const template = "/p/[slug]";
      const d = createDispatcher({
        handlerLoader: handlerLoaderFor(template, vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test",
        staticAssets: [],
        strictDynamicRoutes: [{ template, pageRegex: /^\/p\/[^/]+\/?$/ }],
        actionWorkers: new Map([["known", new Set([template])]]),
        localHandlerInvoker: vi.fn().mockResolvedValue(undefined),
      });
      const req = mockReq(pathname, { "next-action": id, "x-action-forwarded": "1" }, method);
      Object.defineProperty(req, "socket", { value: { remoteAddress: address } });
      const res = mockRes();
      await d.dispatch(req, res, routeResolution({ matchedPathname: template }));
      expect(res._status).toBe(status);
    },
  );
});

describe("PPR minimal-mode gate with a registered classic cacheHandler", () => {
  const pprRoutes = {
    "/ppr-page": {
      postponedState: "token",
      fallbackFilePath: ".next/server/app/ppr-page.html",
    },
  };

  function invokerCapture() {
    const calls: any[] = [];
    const invoker = vi.fn(async (args: any) => {
      calls.push(args);
    });
    return { calls, invoker };
  }

  it("injects the build shell for PPR under incrementalCacheShared too (k3d sub-shell family)", async () => {
    // The previous pin here expected NON-minimal with no injection, on the premise that a
    // registered classic cacheHandler means "Next itself performs the shell lookup + resume
    // join through the shared incremental cache". Measured false on the k3d cluster
    // (sub-shell-generation 6/7 failing: "(runtime)" layouts where "(buildtime)" is
    // expected): the generated adapter entrypoints are per-request render modules — the
    // route-shell orchestration lives in NextServer, which the pool replaces. The shell
    // dance is the PLATFORM's job in both cache modes; cross-replica coherence comes from
    // checkShellStale (live tag check against the shared Valkey manifest), exactly as on
    // the proven no-classic-handler path.
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-shell-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {
          "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile },
        },
        incrementalCacheShared: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      // Same shape as the no-classic-handler path: minimal render resumes onto the
      // injected token, and the document response is [shell][resume].
      expect(calls[0].minimalMode).toBe(true);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBe("token");
      expect(calls[0].responsePrefix?.filePath).toBe(shellFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps Server Actions on shell-bearing PPR routes NON-minimal under incrementalCacheShared", async () => {
    // resume-data-cache "should use RDC for server action re-renders": the injection path
    // deliberately never touches actions (the x-next-resume-state-length body framing is
    // Next's own), so a minimal action invocation would re-render without the Resume Data
    // Cache and produce fresh values. Actions keep the non-minimal path where Next performs
    // the action + inline resume itself.
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprRoutes,
      incrementalCacheShared: true,
      localHandlerInvoker: invoker as any,
    });
    const req = mockReq("/ppr-page", { "next-action": "abc123" }, "POST");
    await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(false);
    const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
    expect(meta?.postponed).toBeUndefined();
  });

  it("bypasses public shell reads and runtime capture for a verified draft", async () => {
    vi.stubEnv("__NEXT_PREVIEW_MODE_ID", "test-preview");
    try {
      const { calls, invoker } = invokerCapture();
      const readStored = vi.fn().mockResolvedValue(null);
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes,
        incrementalCacheShared: true,
        platformCache: { readStored, read: vi.fn().mockResolvedValue(null) },
        localHandlerInvoker: invoker,
      });
      const req = mockReq("/ppr-page", { cookie: "__prerender_bypass=test-preview" });
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(readStored).not.toHaveBeenCalled();
      expect(calls[0]).toMatchObject({ minimalMode: false, capturePostponedState: false });
      expect(calls[0].responsePrefix).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs a VERIFIED on-demand revalidation request NON-minimal (revalidate-reason)", async () => {
    // res.revalidate() sends x-prerender-revalidate: <previewModeId>. next start serves that
    // request non-minimal, so getStaticProps sees revalidateReason 'on-demand' AND the fresh
    // entry is written through the registered cache handler. Our minimal default suppressed
    // both — the revalidation rendered with reason 'build' and persisted nothing.
    process.env.__NEXT_PREVIEW_MODE_ID = "pmid-123";
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/isr-page", vi.fn(), "PAGES"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        incrementalCacheShared: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/isr-page", { "x-prerender-revalidate": "pmid-123" });
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/isr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
    } finally {
      delete process.env.__NEXT_PREVIEW_MODE_ID;
    }
  });

  it("keeps an UNVERIFIED revalidate header minimal (spoof guard)", async () => {
    process.env.__NEXT_PREVIEW_MODE_ID = "pmid-123";
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/isr-page", vi.fn(), "PAGES"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        incrementalCacheShared: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/isr-page", { "x-prerender-revalidate": "wrong-token" });
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/isr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
    } finally {
      delete process.env.__NEXT_PREVIEW_MODE_ID;
    }
  });

  it("stays NON-minimal for a partialPrefetching build (partialFallback contract is Next's)", async () => {
    // cache-components-prerender-matrix declares `partialPrefetching: true` and its
    // expectations are, per its own config comment, "the partialFallback serving contract"
    // — on-demand shell specialization and entry sharing across never-prerenderable
    // params. The adapter implements none of that, and minimal+inject made it WORSE
    // (3/60 -> 13/60 at baseline v6) by freezing a generic shell where Next's own
    // non-minimal path was already specializing per param set. Leave these builds to Next.
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-pp-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      // Control: WITHOUT the flag this usable shell is injected (minimal).
      const control = invokerCapture();
      const controlDispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: { "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile } },
        incrementalCacheShared: true,
        localHandlerInvoker: control.invoker as any,
      });
      await controlDispatcher.dispatch(
        mockReq("/ppr-page"),
        mockRes(),
        routeResolution({ matchedPathname: "/ppr-page" }),
      );
      expect(control.calls[0].minimalMode).toBe(true);

      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: { "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile } },
        incrementalCacheShared: true,
        partialPrefetching: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs NON-minimal for a runtime-static-capable template with no build asset (shared cache)", async () => {
    // sub-shell-generation-middleware: middleware rewrites /not-broken -> /rewrite/not-broken,
    // whose template /rewrite/[slug] has prerender-manifest fallback: null — Next's
    // declaration that non-prerendered paths are generatable at runtime. next start renders
    // it non-minimally and MATERIALIZES it (postponed=False on disk) so the next request is
    // HIT; a minimal render never writes through the cache handler, so the pool served
    // MISS forever (zero Valkey writes measured on the lane-4 probe).
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      incrementalCacheShared: true,
      runtimeStaticTemplates: new Set(["/rewrite/[slug]"]),
      localHandlerInvoker: invoker as any,
    });
    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/[slug]", routeMatches: { slug: "not-broken" } }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(false);
  });

  it("stays MINIMAL for the same shape when the template is not runtime-static-capable", async () => {
    // Control: without the prerender-manifest signal nothing changes — the otel/fallback-shells
    // lesson is that broad non-minimal flips regress cache-verdict semantics elsewhere.
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      incrementalCacheShared: true,
      localHandlerInvoker: invoker as any,
    });
    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/[slug]", routeMatches: { slug: "not-broken" } }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(true);
  });

  it("stays NON-minimal for a partialPrefetching build even WITHOUT a shared cache", async () => {
    // The no-Valkey posture: injection is gated off for partialPrefetching builds, and
    // without incrementalCacheShared no other rung forced non-minimal — a minimal render
    // with no injected shell is a truncated document (bare postponed shell, dynamic holes
    // never streamed). partialPrefetching must force non-minimal on its own.
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-pp-nv-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: { "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile } },
        incrementalCacheShared: false,
        partialPrefetching: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures a fresh runtime shell when the build shell is tag-stale", async () => {
    // A stale build token cannot be injected. The minimal invocation captures the fresh
    // postponed state and the adapter immediately resumes it, keeping the encoded routing key
    // while avoiding a truncated document.
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprRoutes: {
        "/ppr-page": {
          postponedState: "token",
          fallbackFilePath: ".next/server/app/ppr-page.html",
          tags: ["t1"],
        },
      },
      incrementalCacheShared: true,
      checkShellStale: async () => true,
      localHandlerInvoker: invoker as any,
    });
    const req = mockReq("/ppr-page");
    await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(true);
    expect(calls[0].capturePostponedState).toBe(true);
    const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
    expect(meta?.postponed).toBeUndefined();
    expect(calls[0].responsePrefix).toBeUndefined();
  });

  it("refreshes once before checking a PPR shell and entering the handler", async () => {
    const order: string[] = [];
    let scopeDepth = 0;
    const prepareUseCache = vi.fn(async () => {
      order.push("prepare");
      return <T>(callback: () => T): T => {
        order.push("scope-enter");
        scopeDepth++;
        const result = callback();
        if (result instanceof Promise) {
          return result.finally(() => {
            scopeDepth--;
            order.push("scope-exit");
          }) as T;
        }
        scopeDepth--;
        order.push("scope-exit");
        return result;
      };
    });
    const checkShellStale = vi.fn(async () => {
      order.push("stale-check");
      return true;
    });
    const localHandlerInvoker = vi.fn(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      order.push("invoke");
    });
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprRoutes: {
        "/ppr-page": {
          postponedState: "token",
          fallbackFilePath: ".next/server/app/ppr-page.html",
          tags: ["ppr-tag"],
        },
      },
      incrementalCacheShared: true,
      prepareUseCache,
      checkShellStale,
      localHandlerInvoker: localHandlerInvoker as any,
    });

    await dispatcher.dispatch(
      mockReq("/ppr-page"),
      mockRes(),
      routeResolution({ matchedPathname: "/ppr-page" }),
    );

    expect(prepareUseCache).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["prepare", "stale-check", "scope-enter", "invoke", "scope-exit"]);
  });

  it("matches a decoded concrete PPR shell for an encoded request pathname", async () => {
    const { calls, invoker } = invokerCapture();
    const checkShellStale = vi.fn().mockResolvedValue(true);
    const readStored = vi.fn().mockResolvedValue(null);
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/[slug]", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      outputIds: ["/[slug]"],
      pprRoutes: {
        "/🎉": {
          postponedState: "token",
          fallbackFilePath: ".next/server/app/🎉.html",
          tags: ["%F0%9F%8C%AE"],
        },
      },
      pprCapableRoutes: {
        "/[slug]": { rootParams: [], allowQuery: ["nxtPslug"] },
      },
      incrementalCacheShared: true,
      checkShellStale,
      platformCache: {
        read: vi.fn().mockResolvedValue(null),
        readStored,
      },
      localHandlerInvoker: invoker as any,
    });
    const req = mockReq("/%F0%9F%8E%89");
    await dispatcher.dispatch(
      req,
      mockRes(),
      routeResolution({
        matchedPathname: "/%F0%9F%8E%89",
        routeMatches: { slug: "%F0%9F%8E%89" },
      }),
    );

    expect(checkShellStale).toHaveBeenCalledWith(["%F0%9F%8C%AE"]);
    expect(readStored).toHaveBeenCalledWith("/🎉", {
      kind: "APP_PAGE",
      softTags: ["%F0%9F%8C%AE"],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(true);
    expect(calls[0].capturePostponedState).toBe(true);
    expect(calls[0].responsePrefix).toBeUndefined();
  });

  it("does not inject a generic PPR shell over an encoded concrete non-PPR prerender", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-unicode-shell-"));
    const shellFile = path.join(dir, "generic.html");
    writeFileSync(shellFile, "<html>generic shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/[slug]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        outputIds: ["/[slug]"],
        staticAssets: [
          {
            pathname: "/🎉",
            filePath: path.join(dir, "concrete.html"),
            cacheControl: "public, max-age=0, must-revalidate",
            prerender: true,
            ppr: false,
          },
        ],
        pprRoutes: {
          "/[slug]": { postponedState: "generic-token", fallbackFilePath: shellFile },
        },
        pprCapableRoutes: {
          "/[slug]": { rootParams: [], allowQuery: ["nxtPslug"] },
        },
        incrementalCacheShared: true,
        emulatePlatformCache: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/%F0%9F%8E%89");
      await dispatcher.dispatch(
        req,
        mockRes(),
        routeResolution({
          matchedPathname: "/%F0%9F%8E%89",
          routeMatches: { slug: "%F0%9F%8E%89" },
        }),
      );

      expect(calls).toHaveLength(1);
      expect(calls[0].responsePrefix).toBeUndefined();
      expect((req as any)[Symbol.for("NextInternalRequestMeta")]?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures a fresh runtime shell when the build shell's revalidate window expired", async () => {
    // pprRoutes[].revalidate was latent — a shell with `revalidate: 1` (vary-params) must
    // stop being injected after its window, like the concrete-seed path already does.
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-shell-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {
          "/ppr-page": {
            postponedState: "token",
            fallbackFilePath: shellFile,
            revalidate: 1,
          },
        } as NonNullable<Parameters<typeof createDispatcher>[0]["pprRoutes"]>,
        incrementalCacheShared: true,
        builtAt: new Date(Date.now() - 60_000).toISOString(),
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
      expect(calls[0].capturePostponedState).toBe(true);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // N16: a PPR-capable route whose build emitted NO fallback shell (`fallback: null`) is absent
  // from pprRoutes, so the old `!!handlerPprInfo` gate left it in minimal mode — the entrypoint
  // then answered with a truncated postponed shell (measured 1705 B + `x-nextjs-postponed: 1`,
  // no `$RC(` resume) instead of `next start`'s 7973 B complete document. pprCapableRoutes
  // carries those templates so they run NON-minimal and Next owns shell lookup + resume — but
  // ONLY the ROOT-param flavour. A shell-less PPR route with NO unresolved root params (no
  // Suspense boundary above the params access) is rendered dynamically by upstream; running it
  // non-minimal made Next resume a fallback shell upstream deliberately skips
  // (app-dir/fallback-shells: 5 tests, `x-nextjs-postponed: 1` + a buildtime root layout).
  describe("pprCapableRoutes: PPR with no build-emitted shell (N16)", () => {
    const rscConfig = { header: "rsc", suffix: ".rsc" } as any;

    it("runs non-minimal for a document request when only pprCapableRoutes knows the route", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/x/[id]": { rootParams: ["lang"] } },
        incrementalCacheShared: true,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1"),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id]" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      // No build-emitted shell exists, so nothing may be injected or prepended.
      expect(calls[0].responsePrefix).toBeUndefined();
    });

    // LOAD-BEARING: an RSC request's matched output id carries the `.rsc` suffix, so the base
    // route must be recovered via rscParentCandidates before the pprCapableRoutes lookup.
    // Without that rung the document request was fixed but the flight request still truncated.
    it("runs non-minimal for a .rsc flight output whose BASE route is PPR-capable", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/x/[id]": { rootParams: ["lang"] } },
        entrypointOwnsPprShell: true,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1", { rsc: "1" }),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id].rsc" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
    });

    // The regression this split fixes: shell-less with NO unresolved root params. Upstream does
    // a plain dynamic render for these, so the pool must stay MINIMAL.
    it("stays minimal for a shell-less PPR route with no unresolved root params", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/x/[id]": { rootParams: [] } },
        incrementalCacheShared: true,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1"),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id]" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
    });

    it.each([
      ["filesystem", true],
      ["flight handler", true],
      ["shared", true],
      ["failed fill", true],
      ["concurrent", true],
      ["no budget", false],
      ["partial key", false],
      ["no owner", false],
      ["prefetch", false],
      ["action", false],
      ["rewrite", false],
      ["partial prefetching", false],
      ["unclassified", false],
      ["resume", false],
      ["document", false],
    ] as const)("prepares a cold on-demand Flight entry only once (%s)", async (mode, warm) => {
      const template = "/x/[id]";
      const { calls, invoker } = invokerCapture();
      if (mode === "failed fill") {
        invoker.mockImplementationOnce(async (args) => {
          calls.push(args);
          throw new Error("prefetch failed");
        });
      }
      const d = createDispatcher({
        handlerLoader: handlerLoaderFor(
          mode === "flight handler" ? template + ".rsc" : template,
          vi.fn(),
          "APP_PAGE",
        ),
        poolName: "ssr",
        buildId: "test",
        staticAssets: [],
        rscConfig,
        pprCapableRoutes: {
          [template]: { rootParams: [], allowQuery: mode === "partial key" ? [] : ["nxtPid"] },
        },
        runtimeStaticTemplates: new Set(mode === "unclassified" ? [] : [template]),
        entrypointOwnsPprShell: mode !== "no owner" && mode !== "shared",
        incrementalCacheShared: mode === "shared",
        partialPrefetching: mode === "partial prefetching",
        handlerTimeoutMs: mode === "no budget" ? 1 : 1_000,
        localHandlerInvoker: invoker,
      });
      function navigate() {
        const headers: Record<string, string> = { rsc: "1" };
        if (mode === "prefetch") headers["next-router-prefetch"] = "2";
        if (mode === "action") headers["next-action"] = "example";
        if (mode === "resume") headers["next-resume"] = "1";
        if (mode === "document") delete headers.rsc;
        return d.dispatch(
          mockReq("/x/1", headers),
          mockRes(),
          routeResolution({
            matchedPathname: template + ".rsc",
            routeMatches: { id: "1" },
            ...(mode === "rewrite" ? { invokePath: "/x/2" } : {}),
          }),
        );
      }
      if (mode === "concurrent") {
        await Promise.all([navigate(), navigate()]);
      } else {
        await navigate();
        await navigate();
      }
      expect(calls.filter((x) => !x.discardResponse)).toHaveLength(2);
      expect(calls.filter((x) => x.discardResponse)).toHaveLength(warm ? 1 : 0);
      if (warm) {
        expect(calls[0]).toMatchObject({
          minimalMode: false,
          discardResponse: true,
          handlerTimeoutMs: 500,
          executionTimeoutMs: 500,
          invocationHeaders: { "next-router-prefetch": "1" },
        });
        expect(calls[1].req.headers["next-router-prefetch"]).toBeUndefined();
      }
    });

    it("lets Next own on-demand shells with a generated prefix and an open tail", async () => {
      const template = "/blocking/[one]/[two]";
      const { calls, invoker } = invokerCapture();
      const d = createDispatcher({
        handlerLoader: handlerLoaderFor(template, vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test",
        staticAssets: [],
        pprCapableRoutes: { [template]: { rootParams: [], allowQuery: ["nxtPone"] } },
        entrypointOwnsPprShell: true,
        localHandlerInvoker: invoker,
      });
      await d.dispatch(
        mockReq("/blocking/c/foo"),
        mockRes(),
        routeResolution({ matchedPathname: template, routeMatches: { one: "c", two: "foo" } }),
      );
      expect(calls[0].minimalMode).toBe(false);
    });

    it("persists fully keyed partial-prefetch entries through the shared cache", async () => {
      async function dispatchWithAllowQuery(allowQuery: string[]) {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[category]/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: {
            "/x/[category]/[id]": { rootParams: [], allowQuery },
          },
          incrementalCacheShared: true,
          partialPrefetching: true,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/shoes/1"),
          mockRes(),
          routeResolution({
            matchedPathname: "/x/[category]/[id]",
            routeMatches: { category: "shoes", id: "1" },
          }),
        );
        return calls[0];
      }

      const fullyKeyed = await dispatchWithAllowQuery(["nxtPcategory", "nxtPid"]);
      expect(fullyKeyed.minimalMode).toBe(false);
      expect(fullyKeyed.responsePrefix).toBeUndefined();

      const missingParam = await dispatchWithAllowQuery(["nxtPcategory"]);
      expect(missingParam.minimalMode).toBe(true);
    });

    it("stays minimal for a route absent from BOTH pprRoutes and pprCapableRoutes", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/other/[id]": { rootParams: ["lang"] } },
        incrementalCacheShared: true,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1"),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id]" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
    });

    // The gate is still conditioned on someone owning the shell cache: with neither
    // incrementalCacheShared nor entrypointOwnsPprShell there is no resume owner, so
    // pprCapableRoutes alone must not flip minimal mode.
    it("stays minimal when no cache owner is configured", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/x/[id]": { rootParams: ["lang"] } },
        incrementalCacheShared: false,
        entrypointOwnsPprShell: false,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1"),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id]" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
    });

    // Manifests emitted during the N16b experiment carried an inert `wouldPostpone` property.
    // Rolling upgrades may still load one. Keep proving that the old property cannot change the
    // root-param gate: the build-time state did not discriminate the two runtime behaviors.
    //
    //   with the rung:    app-dir/fallback-shells  8 passed / 5 failed
    //   without the rung: app-dir/fallback-shells 13 passed / 0 failed
    //   (and cache-components-allow-otel-spans stayed 3/1 either way — the rung only traded
    //    `early-span` for `prerendering at runtime` in the same file.)
    //
    // The current manifest no longer emits the property. Option D uses the live render result
    // instead, while this table pins compatibility with an outgoing build.
    describe("legacy wouldPostpone entries are ignored", () => {
      // (has build shell, has root params, wouldPostpone) → expected minimalMode.
      // A build never emits shell-bearing AND pprCapableRoutes for the same template — manifest.ts
      // keeps the two maps disjoint and tests that — but the rows are included anyway to pin that
      // `wouldPostpone` never moves the answer in either direction.
      const rows: Array<[boolean, boolean, boolean, boolean]> = [
        // hasShell, rootParams, wouldPostpone, expected minimalMode
        [false, false, false, true], // fallback-shells without-io/without-suspense: MINIMAL
        [false, false, true, true], // early-span: STILL minimal — the rung was measured out (above)
        [false, true, false, false], // unresolved root params (the live shell-less reason)
        [false, true, true, false], // …and wouldPostpone does not subtract from it
        // A missing build shell with no root params uses minimal runtime capture. Root params
        // still require Next to own shell selection and therefore remain non-minimal.
        [true, false, false, true],
        [true, false, true, true],
        [true, true, false, false], // root params always win
        [true, true, true, false],
      ];

      for (const [hasShell, hasRootParams, wouldPostpone, expected] of rows) {
        it(`shell=${hasShell} rootParams=${hasRootParams} wouldPostpone=${wouldPostpone} → minimalMode=${expected}`, async () => {
          const { calls, invoker } = invokerCapture();
          const dispatcher = createDispatcher({
            handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
            poolName: "ssr",
            buildId: "test123",
            staticAssets: [],
            pprRoutes: hasShell
              ? {
                  "/x/[id]": {
                    postponedState: "token",
                    // Deliberately ABSENT on disk: these rows pin the unusable-shell
                    // degradation (non-minimal complete render).
                    fallbackFilePath: ".next/server/app/x/[id].html",
                  },
                }
              : {},
            pprCapableRoutes: {
              "/x/[id]": { rootParams: hasRootParams ? ["lang"] : [], wouldPostpone },
            } as any,
            incrementalCacheShared: true,
            rscConfig,
            localHandlerInvoker: invoker as any,
          });
          await dispatcher.dispatch(
            mockReq("/x/1"),
            mockRes(),
            routeResolution({ matchedPathname: "/x/[id]" }),
          );
          expect(calls).toHaveLength(1);
          expect(calls[0].minimalMode).toBe(expected);
        });
      }

      // A shell-less runtime-capture route cannot resume a dynamic RSC request at the adapter
      // boundary. The parent-recovery ladder must find the base route and hand that request to
      // Next non-minimally; otherwise the entrypoint returns an incomplete runtime stage.
      it("runs non-minimal for a .rsc flight output whose base route needs runtime capture", async () => {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: { "/x/[id]": { rootParams: [], wouldPostpone: true } } as any,
          entrypointOwnsPprShell: true,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/1", { rsc: "1" }),
          mockRes(),
          routeResolution({ matchedPathname: "/x/[id].rsc" }),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].minimalMode).toBe(false);
      });

      // The gate is still conditioned on someone owning the shell cache. With no resume owner
      // there is nothing to hand the shell lifecycle to, so wouldPostpone alone must not flip it.
      it("stays minimal for a wouldPostpone route when no cache owner is configured", async () => {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: { "/x/[id]": { rootParams: [], wouldPostpone: true } } as any,
          incrementalCacheShared: false,
          entrypointOwnsPprShell: false,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/1"),
          mockRes(),
          routeResolution({ matchedPathname: "/x/[id]" }),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].minimalMode).toBe(true);
      });

      // Back-compat: a manifest built before N16b carries only `rootParams`. A missing bit must
      // degrade to the pre-N16b behavior (minimal), never be read as "would postpone".
      it("treats a pre-N16b entry with no wouldPostpone key as minimal", async () => {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: { "/x/[id]": { rootParams: [] } },
          incrementalCacheShared: true,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/1"),
          mockRes(),
          routeResolution({ matchedPathname: "/x/[id]" }),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].minimalMode).toBe(true);
      });

      // A wouldPostpone template has NO shell file, so nothing may be injected or prepended —
      // the whole point of running non-minimal is that Next owns the shell lifecycle.
      it("injects no postponed token and prepends no shell for a wouldPostpone route", async () => {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: { "/x/[id]": { rootParams: [], wouldPostpone: true } } as any,
          incrementalCacheShared: true,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/1"),
          mockRes(),
          routeResolution({ matchedPathname: "/x/[id]" }),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].responsePrefix).toBeUndefined();
        expect(calls[0].invocationHeaders).toBeUndefined();
      });
    });
  });

  it("keeps non-PPR handlers minimal when incrementalCacheShared is set", async () => {
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/api/echo", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprRoutes,
      incrementalCacheShared: true,
      localHandlerInvoker: invoker as any,
    });
    await dispatcher.dispatch(mockReq("/api/echo"), mockRes(), routeResolution());
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(true);
  });

  it("still injects the build token for PPR when NO cache handler owns the shell", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-shell-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {
          "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile },
        },
        incrementalCacheShared: false,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBe("token");
      // Document requests get the persisted shell prepended to the resume stream.
      expect(calls[0].responsePrefix?.filePath).toBe(shellFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// N13: NEXT_ENABLE_ADAPTER harness only. A concrete path served through an SSG/ISR app
// template has no build artifact of its own, so minimal mode made the entrypoint
// re-render it every request and emit NO x-nextjs-cache — the harness (which stands
// Next's filesystem cache in for the platform cache) never saw the MISS→HIT transition
// `next start` reports. Production is unaffected: Valkey + Cloud CDN own cache status.
describe("emulated platform cache: SSG app templates", () => {
  const staticAssets = [
    {
      pathname: "/rewrite/foo",
      filePath: ".next/server/app/rewrite/foo.html",
      cacheControl: "public, max-age=0, must-revalidate",
      prerender: true,
    },
  ] as any;

  function capture() {
    const calls: any[] = [];
    const invoker = vi.fn(async (args: any) => {
      calls.push(args);
    });
    return { calls, invoker };
  }

  const base = {
    poolName: "ssr",
    buildId: "test123",
    staticAssets,
    outputIds: ["/rewrite/[slug]"],
  };

  it("runs a concrete path under an SSG template NON-minimal so Next reports cache status", async () => {
    const { calls, invoker } = capture();
    const dispatcher = createDispatcher({
      ...base,
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      emulatePlatformCache: true,
      localHandlerInvoker: invoker as any,
    } as any);

    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/not-broken" }),
    );

    expect(calls[0].minimalMode).toBe(false);
  });

  it("stays minimal without the platform-cache emulation (production)", async () => {
    const { calls, invoker } = capture();
    const dispatcher = createDispatcher({
      ...base,
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      localHandlerInvoker: invoker as any,
    } as any);

    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/not-broken" }),
    );

    expect(calls[0].minimalMode).toBe(true);
  });

  // This emulation is for PLAIN SSG/ISR only. A PPR template also owns concrete
  // generateStaticParams prerenders whose assets carry no `ppr` flag (only outputs with a
  // postponed state get one), so they are indistinguishable from SSG instances here. Flipping
  // them non-minimal made Next resume a fallback shell upstream does not resume — that is the
  // second, independent cause of the app-dir/fallback-shells regression (narrowing the N16 gate
  // alone left all 5 failures in place). pprCapableRoutes membership is the PPR marker.
  it("stays minimal for a concrete path under a PPR template (pprCapableRoutes)", async () => {
    const { calls, invoker } = capture();
    const dispatcher = createDispatcher({
      ...base,
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      emulatePlatformCache: true,
      pprCapableRoutes: { "/rewrite/[slug]": { rootParams: [] } },
      localHandlerInvoker: invoker as any,
    } as any);

    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/not-broken" }),
    );

    expect(calls[0].minimalMode).toBe(true);
  });
});

// Survey batch 2 (plans/lessons-from-sibling-adapters.md Tier 3 #22, adapter-bun rule 3):
// a pages-router fallback page's FIRST miss streams through Next's private no-store branch
// while carrying `x-nextjs-cache: MISS` — the response bytes themselves are the fully
// cacheable page. Left as-is, Cloud CDN would treat a cacheable page as permanently
// uncacheable. The x-nextjs-cache branch of the rewrite deliberately outranks the
// keep-stricter-verdict guard (unlike the x-nextjs-prerender/postponed branches above,
// where private marks genuinely per-request bytes).
describe("pages-router fallback first-MISS cache-control (survey Tier 3 #22)", () => {
  it("rewrites the private first-MISS verdict on an x-nextjs-cache-marked response to public must-revalidate", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, {
        "x-nextjs-cache": "MISS",
        "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
        "content-type": "text/html",
      });
      res.end("<p>fallback page</p>");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/fallback/first-miss"), res, routeResolution());
    expect(res._headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
  });
});

describe("edge runtime /_not-found dispatch", () => {
  it("invokes edgeRouteRunner with forced 404 status when /_not-found is an edge output", async () => {
    const loadSpy = vi.fn(() => {
      throw new Error("Node handlerLoader.load must not be called for edge /_not-found");
    });
    const edgeRouteRunner = vi.fn(async () => ({
      response: new Response("<h1>Edge Custom 404</h1>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "x-edge-nf": "1" },
      }),
      waitUntil: Promise.resolve(),
    }));
    const dispatcher = createDispatcher({
      handlerLoader: {
        has: (id: string) => id === "/_not-found",
        get: (id: string) =>
          id === "/_not-found"
            ? { filePath: ".next/server/edge/not-found.js", type: "APP_PAGE", runtime: "edge" }
            : undefined,
        load: loadSpy,
        listOutputIds: () => ["/_not-found"],
      } as any,
      poolName: "default",
      buildId: "edge-nf-build",
      staticAssets: [],
      edgeRouteRunner,
    });

    const res = mockRes();
    await dispatcher.dispatch(mockReq("/random-content"), res, { kind: "not-found" });

    expect(loadSpy).not.toHaveBeenCalled();
    expect(edgeRouteRunner).toHaveBeenCalledTimes(1);
    expect((edgeRouteRunner.mock.calls[0] as any[])[0].name).toBe("/_not-found");
    expect(res._status).toBe(404);
    expect(res._headers["x-edge-nf"]).toBe("1");
    expect(res._body).toBe("<h1>Edge Custom 404</h1>");
  });

  it("falls back to plain-text 404 when edgeRouteRunner rejects before sending headers", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const edgeRouteRunner = vi.fn(async () => {
        throw new Error("edge sandbox failed");
      });
      const dispatcher = createDispatcher({
        handlerLoader: {
          has: (id: string) => id === "/_not-found",
          get: (id: string) =>
            id === "/_not-found"
              ? { filePath: ".next/server/edge/not-found.js", type: "APP_PAGE", runtime: "edge" }
              : undefined,
          load: vi.fn(),
          listOutputIds: () => ["/_not-found"],
        } as any,
        poolName: "default",
        buildId: "edge-nf-build",
        staticAssets: [],
        edgeRouteRunner,
      });

      const res = mockRes();
      await dispatcher.dispatch(mockReq("/missing"), res, { kind: "not-found" });

      expect(res._status).toBe(404);
      expect(res._body).toBe("Not Found");
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("prerendered APP_ROUTE non-read methods (auto-implemented OPTIONS)", () => {
  for (const mode of [
    { label: "emulatePlatformCache", opts: { emulatePlatformCache: true } },
    { label: "incrementalCacheShared", opts: { incrementalCacheShared: true } },
  ]) {
    it(`keeps OPTIONS in minimalMode:true while keeping GET/HEAD non-minimal (${mode.label})`, async () => {
      const calls: Array<{ minimalMode?: boolean; method?: string }> = [];
      const invoker = vi.fn(async (params: any) => {
        calls.push({ minimalMode: params.minimalMode, method: params.req.method });
        params.res.writeHead(params.req.method === "OPTIONS" ? 204 : 200, {
          allow: "GET, HEAD, OPTIONS",
        });
        params.res.end();
      });
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/options-auto-implemented", vi.fn(), "APP_ROUTE") as any,
        poolName: "default",
        buildId: "app-route-options-build",
        staticAssets: [
          {
            pathname: "/options-auto-implemented",
            filePath: ".next/server/app/options-auto-implemented.body",
            contentType: "text/plain",
            prerender: true,
            ppr: false,
            revalidate: false,
          } as any,
        ],
        localHandlerInvoker: invoker as any,
        ...mode.opts,
      });

      const optRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/options-auto-implemented", {}, "OPTIONS"),
        optRes,
        routeResolution({ pool: "default", matchedPathname: "/options-auto-implemented" }),
      );
      expect(optRes._status).toBe(204);
      expect(calls[0]).toEqual({ minimalMode: true, method: "OPTIONS" });

      if (mode.label === "emulatePlatformCache") {
        const getRes = mockRes();
        await dispatcher.dispatch(
          mockReq("/options-auto-implemented", {}, "GET"),
          getRes,
          routeResolution({ pool: "default", matchedPathname: "/options-auto-implemented" }),
        );
        expect(calls[1]).toEqual({ minimalMode: false, method: "GET" });
      }
    });
  }
});

describe("htmlLimitedBots & x-next-prelude-metadata on PPR document requests", () => {
  function captureInvoker() {
    const calls: any[] = [];
    const invoker = vi.fn(async (args: any) => {
      calls.push(args);
    });
    return { calls, invoker };
  }

  it("bypasses PPR shell injection and stored complete entries for HTML-limited bots, while streaming for Googlebot and browsers", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-bots-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = captureInvoker();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {
          "/ppr-page": {
            postponedState: "build-token",
            fallbackFilePath: shellFile,
            initialHeaders: {
              "x-next-prelude-metadata": "0",
              "x-shell-header": "yes",
            },
          },
        },
        incrementalCacheShared: true,
        localHandlerInvoker: invoker as any,
      });

      // Default HTML-limited bot (Discordbot) -> non-minimal blocking metadata render, no shell injected.
      const botReq = mockReq("/ppr-page", { "user-agent": "Discordbot/2.0" });
      await dispatcher.dispatch(
        botReq,
        mockRes(),
        routeResolution({ matchedPathname: "/ppr-page" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      expect(calls[0].capturePostponedState).toBe(false);
      expect(calls[0].responsePrefix).toBeUndefined();
      expect((botReq as any)[Symbol.for("NextInternalRequestMeta")]?.postponed).toBeUndefined();

      // Googlebot (headless browser) -> still uses PPR shell and preserves x-next-prelude-metadata.
      const googleReq = mockReq("/ppr-page", {
        "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      });
      await dispatcher.dispatch(
        googleReq,
        mockRes(),
        routeResolution({ matchedPathname: "/ppr-page" }),
      );
      expect(calls).toHaveLength(2);
      expect(calls[1].minimalMode).toBe(true);
      expect(calls[1].responsePrefix?.filePath).toBe(shellFile);
      expect(calls[1].responsePrefix?.headers?.["x-next-prelude-metadata"]).toBe("0");
      expect(calls[1].responsePrefix?.headers?.["x-shell-header"]).toBe("yes");
      expect((googleReq as any)[Symbol.for("NextInternalRequestMeta")]?.postponed).toBe(
        "build-token",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips stored complete-entry direct serve for bots, and still serves segment prefetches cached under wildcard htmlLimitedBots", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-wildcard-bots-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = captureInvoker();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {
          "/ppr-page": {
            postponedState: "build-token",
            fallbackFilePath: shellFile,
          },
        },
        htmlLimitedBots: ".*",
        incrementalCacheShared: true,
        platformCache: {
          read: async () => null,
          readStored: async () => ({
            lastModified: Date.now(),
            value: {
              kind: "APP_PAGE",
              html: "<html>complete-cached</html>",
              headers: { "x-next-prelude-metadata": "0", "x-ok": "1" },
              status: 200,
              segmentData: new Map([["/__PAGE__", Buffer.from("cached-segment-bytes")]]),
            },
          }),
        },
        localHandlerInvoker: invoker as any,
      });

      // Document request with wildcard htmlLimitedBots -> skips stored complete entry, runs non-minimal.
      const docRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/ppr-page", { "user-agent": "Mozilla/5.0 Chrome/130.0" }),
        docRes,
        routeResolution({ matchedPathname: "/ppr-page" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      expect(calls[0].capturePostponedState).toBe(false);

      // Segment prefetch with wildcard htmlLimitedBots -> STILL served directly from cache!
      const segRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/ppr-page", {
          "user-agent": "Mozilla/5.0 Chrome/130.0",
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/__PAGE__",
        }),
        segRes,
        routeResolution({ matchedPathname: "/ppr-page" }),
      );
      expect(calls).toHaveLength(1);
      expect(segRes._status).toBe(200);
      expect(segRes._body).toBe("cached-segment-bytes");
      expect(segRes._headers["x-nextjs-postponed"]).toBe("2");
      expect(segRes._headers["x-nextjs-prerender"]).toBe("1");
      expect(segRes._headers["x-next-prelude-metadata"]).toBeUndefined();

      // Oversized UA (>1024 bytes) -> skips bot regex and serves stored complete entry preserving x-next-prelude-metadata.
      const oversizedRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/ppr-page", { "user-agent": "x".repeat(1025) }),
        oversizedRes,
        routeResolution({ matchedPathname: "/ppr-page" }),
      );
      expect(calls).toHaveLength(1);
      expect(oversizedRes._body).toBe("<html>complete-cached</html>");
      expect(oversizedRes._headers["x-next-prelude-metadata"]).toBe("0");
      expect(oversizedRes._headers["x-ok"]).toBe("1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bypasses concrete static prerender seed carrying x-next-prelude-metadata: 0 for HTML-limited bots, preserves it for browsers, and omits it on segment prefetches", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-prelude-static-"));
    const htmlFile = path.join(dir, "page.html");
    const segFile = path.join(dir, "_tree.segment.rsc");
    writeFileSync(htmlFile, "<html>static-prelude</html>");
    writeFileSync(segFile, "0:segment-bytes");
    try {
      const { calls, invoker } = captureInvoker();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/static-meta", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
        staticAssets: [
          {
            pathname: "/static-meta",
            filePath: htmlFile,
            cacheControl: "public, max-age=0, must-revalidate",
            prerender: true,
            ppr: false,
            revalidate: false,
            headers: {
              "X-Next-Prelude-Metadata": "0",
              "x-keep": "yes",
            },
          },
          {
            pathname: "/static-meta.segments/_tree.segment.rsc",
            filePath: segFile,
            cacheControl: "public, max-age=0, must-revalidate",
            prerender: true,
            ppr: false,
            revalidate: false,
            headers: {
              "X-Next-Prelude-Metadata": "0",
              "x-keep": "yes",
            },
          },
        ],
        htmlLimitedBots: "CustomMetaBot",
        localHandlerInvoker: invoker as any,
      });

      // Normal browser -> served directly from seed, x-next-prelude-metadata preserved.
      const browserRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/static-meta", { "user-agent": "Mozilla/5.0" }),
        browserRes,
        routeResolution({ matchedPathname: "/static-meta" }),
      );
      expect(calls).toHaveLength(0);
      expect(browserRes._body).toBe("<html>static-prelude</html>");
      expect(browserRes._headers["x-keep"]).toBe("yes");
      expect(browserRes._headers["x-next-prelude-metadata"]).toBe("0");

      // Segment prefetch direct serve -> never emits x-next-prelude-metadata.
      const segRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/static-meta", {
          "user-agent": "Mozilla/5.0",
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/_tree",
        }),
        segRes,
        routeResolution({ matchedPathname: "/static-meta.segments/_tree.segment.rsc" }),
      );
      expect(calls).toHaveLength(0);
      expect(segRes._body).toBe("0:segment-bytes");
      expect(
        Object.keys(segRes._headers).some((k) => k.toLowerCase() === "x-next-prelude-metadata"),
      ).toBe(false);

      // HTML-limited bot -> bypasses seed and runs handler non-minimally for blocking metadata.
      await dispatcher.dispatch(
        mockReq("/static-meta", { "user-agent": "CustomMetaBot/1.0" }),
        mockRes(),
        routeResolution({ matchedPathname: "/static-meta" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fully-keyed runtime-capture persistence with partialPrefetching=false", () => {
  it("runs non-minimal for fully-keyed runtime-capture with shared cache even when partialPrefetching is false", async () => {
    const dispatchWithAllowQuery = async (allowQuery: string[]) => {
      const calls: any[] = [];
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ensure/[category]/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: {
          "/ensure/[category]/[id]": { rootParams: [], allowQuery },
        },
        incrementalCacheShared: true,
        partialPrefetching: false,
        localHandlerInvoker: (async (args: any) => {
          calls.push(args);
        }) as any,
      });
      await dispatcher.dispatch(
        mockReq("/ensure/books/42"),
        mockRes(),
        routeResolution({
          matchedPathname: "/ensure/[category]/[id]",
          routeMatches: { category: "books", id: "42" },
        }),
      );
      return calls[0];
    };

    const fullyKeyed = await dispatchWithAllowQuery(["nxtPcategory", "nxtPid"]);
    expect(fullyKeyed.minimalMode).toBe(false);
    expect(fullyKeyed.capturePostponedState).toBe(false);

    const unkeyed = await dispatchWithAllowQuery([]);
    expect(unkeyed.minimalMode).toBe(true);
    expect(unkeyed.capturePostponedState).toBe(true);
  });
});

describe("stored segment-prefetch fast path guard and prerender headers", () => {
  const rscConfig = {
    header: "rsc",
    varyHeader: "rsc",
    prefetchHeader: "next-router-prefetch",
    didPostponeHeader: "x-nextjs-postponed",
    contentTypeHeader: "text/x-component",
    suffix: ".rsc",
    prefetchSuffix: ".prefetch.rsc",
    prefetchSegmentHeader: "next-router-segment-prefetch",
    prefetchSegmentSuffix: ".segment.rsc",
    prefetchSegmentDirSuffix: ".segments",
  };

  it("skips the stored segment-prefetch fast path when nextOwnsVariant is true (partialPrefetching=true)", async () => {
    const calls: any[] = [];
    const readStored = vi.fn().mockResolvedValue({
      lastModified: Date.now(),
      value: {
        kind: "APP_PAGE",
        segmentData: new Map([["/__PAGE__", Buffer.from("stored-seg")]]),
      },
    });
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/items/[id]", vi.fn(), "APP_PAGE"),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [
        {
          pathname: "/items/[id].segments/__PAGE__.segment.rsc",
          filePath: ".next/server/app/items/[id].segments/__PAGE__.segment.rsc",
          cacheControl: "public, max-age=0, must-revalidate",
          prerender: true,
          ppr: true,
        },
      ],
      outputIds: ["/items/[id]"],
      pprRoutes: {
        "/items/[id]": {
          postponedState: "tok",
          fallbackFilePath: ".next/server/app/items/[id].html",
        },
      },
      incrementalCacheShared: true,
      partialPrefetching: true,
      rscConfig,
      platformCache: {
        read: async () => null,
        readStored,
      },
      localHandlerInvoker: (async (args: any) => {
        calls.push(args);
      }) as any,
    });

    await dispatcher.dispatch(
      mockReq("/items/1", {
        rsc: "1",
        "next-router-prefetch": "1",
        "next-router-segment-prefetch": "/__PAGE__",
      }),
      mockRes(),
      routeResolution({ matchedPathname: "/items/[id].segments/__PAGE__.segment.rsc" }),
    );

    expect(readStored).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(false);
  });

  it("emits x-nextjs-prerender: 1 (and x-nextjs-deployment-id when configured) on stored segment fast path when nextOwnsVariant is false", async () => {
    const prevDpl = process.env.NEXT_DEPLOYMENT_ID;
    process.env.NEXT_DEPLOYMENT_ID = "dpl-seg-123";
    try {
      const invoker = vi.fn();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/items/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [
          {
            pathname: "/items/[id].segments/__PAGE__.segment.rsc",
            filePath: ".next/server/app/items/[id].segments/__PAGE__.segment.rsc",
            cacheControl: "public, max-age=0, must-revalidate",
            prerender: true,
            ppr: true,
          },
        ],
        outputIds: ["/items/[id]"],
        incrementalCacheShared: true,
        partialPrefetching: false,
        rscConfig,
        platformCache: {
          read: async () => null,
          readStored: async () => ({
            lastModified: Date.now(),
            value: {
              kind: "APP_PAGE",
              segmentData: new Map([["/__PAGE__", Buffer.from("stored-seg-body")]]),
            },
          }),
        },
        localHandlerInvoker: invoker as any,
      });

      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/items/1", {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/__PAGE__",
        }),
        res,
        routeResolution({ matchedPathname: "/items/[id].segments/__PAGE__.segment.rsc" }),
      );

      // The foreground response is served directly from stored segmentData (only the detached
      // background shell fill, if any, may invoke the handler with discardResponse: true).
      expect(invoker.mock.calls.filter((c) => !c[0].discardResponse)).toHaveLength(0);
      expect(res._status).toBe(200);
      expect(res._body).toBe("stored-seg-body");
      expect(res._headers["x-nextjs-postponed"]).toBe("2");
      expect(res._headers["x-nextjs-prerender"]).toBe("1");
      expect(res._headers["x-nextjs-deployment-id"]).toBe("dpl-seg-123");
    } finally {
      if (prevDpl === undefined) delete process.env.NEXT_DEPLOYMENT_ID;
      else process.env.NEXT_DEPLOYMENT_ID = prevDpl;
    }
  });
});

describe("shared terminal shell revalidation (partialPrefetching=false)", () => {
  it("checks _N_T_<concreteReadPath> in checkShellStale and drops out to non-minimal regeneration on miss", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-shared-shell-"));
    const shellFile = path.join(dir, "shell.html");
    writeFileSync(shellFile, "<html>build-shell-b</html>");
    try {
      const calls: any[] = [];
      const checkShellStale = vi.fn(async (tags: string[]) => tags.includes("_N_T_/prefix/b/foo"));
      const readStored = vi.fn().mockResolvedValue(null);
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/prefix/[one]/[two]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        builtAt: new Date().toISOString(),
        staticAssets: [],
        outputIds: ["/prefix/[one]/[two]"],
        pprRoutes: {
          "/prefix/b/[two]": {
            postponedState: "build-token-b",
            fallbackFilePath: shellFile,
            tags: ["_N_T_/prefix/b/[two]"],
            allowQuery: ["nxtPone"],
          },
        },
        incrementalCacheShared: true,
        partialPrefetching: false,
        checkShellStale,
        platformCache: {
          read: async () => null,
          readStored,
        },
        localHandlerInvoker: (async (args: any) => {
          calls.push(args);
        }) as any,
      });

      const req = mockReq("/prefix/b/foo");
      await dispatcher.dispatch(
        req,
        mockRes(),
        routeResolution({
          matchedPathname: "/prefix/b/[two]",
          routeMatches: { one: "b", two: "foo" },
        }),
      );

      expect(checkShellStale).toHaveBeenCalledWith(["_N_T_/prefix/b/[two]", "_N_T_/prefix/b/foo"]);
      expect(readStored.mock.calls.map((c) => c[0])).toEqual(["/prefix/b/foo", "/prefix/b/[two]"]);
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      expect(calls[0].capturePostponedState).toBe(false);
      expect(calls[0].responsePrefix).toBeUndefined();
      expect((req as any)[Symbol.for("NextInternalRequestMeta")]?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves a revalidated shared terminal shell stored under exact handlerPprPathname for siblings without cross-branch leakage", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-shared-shell-hit-"));
    const shellFileB = path.join(dir, "shell-b.html");
    const shellFileC = path.join(dir, "shell-c.html");
    writeFileSync(shellFileB, "<html>build-shell-b</html>");
    writeFileSync(shellFileC, "<html>build-shell-c</html>");
    try {
      const calls: any[] = [];
      const readKeys: string[] = [];
      const storedByKey = new Map<string, any>([
        [
          "/prefix/b/[two]",
          {
            lastModified: Date.now(),
            value: {
              kind: "APP_PAGE",
              html: "<html>revalidated-shell-b</html>",
              postponed: "regen-token-b",
              headers: {},
              status: 200,
            },
          },
        ],
      ]);
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/prefix/[one]/[two]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        builtAt: new Date().toISOString(),
        staticAssets: [],
        outputIds: ["/prefix/[one]/[two]"],
        pprRoutes: {
          "/prefix/b/[two]": {
            postponedState: "build-token-b",
            fallbackFilePath: shellFileB,
            tags: ["_N_T_/prefix/b/[two]"],
            allowQuery: ["nxtPone"],
          },
          "/prefix/c/[two]": {
            postponedState: "build-token-c",
            fallbackFilePath: shellFileC,
            tags: ["_N_T_/prefix/c/[two]"],
            allowQuery: ["nxtPone"],
          },
        },
        incrementalCacheShared: true,
        partialPrefetching: false,
        checkShellStale: async (tags) => tags.includes("_N_T_/prefix/b/foo"),
        platformCache: {
          read: async () => null,
          readStored: async (key: string) => {
            readKeys.push(key);
            return storedByKey.get(key) ?? null;
          },
        },
        localHandlerInvoker: (async (args: any) => {
          calls.push(args);
        }) as any,
      });

      // Both /prefix/b/foo and /prefix/b/bar receive the revalidated /prefix/b/[two] shell.
      for (const sibling of ["foo", "bar"]) {
        const req = mockReq(`/prefix/b/${sibling}`);
        await dispatcher.dispatch(
          req,
          mockRes(),
          routeResolution({
            matchedPathname: "/prefix/b/[two]",
            routeMatches: { one: "b", two: sibling },
          }),
        );
        const last = calls.at(-1);
        expect(last.minimalMode).toBe(true);
        expect(last.responsePrefix?.content?.toString()).toBe("<html>revalidated-shell-b</html>");
        expect((req as any)[Symbol.for("NextInternalRequestMeta")]?.postponed).toBe(
          "regen-token-b",
        );
      }

      // /prefix/c/foo matches /prefix/c/[two] and never reads or receives /prefix/b/[two].
      readKeys.length = 0;
      const reqC = mockReq("/prefix/c/foo");
      await dispatcher.dispatch(
        reqC,
        mockRes(),
        routeResolution({
          matchedPathname: "/prefix/c/[two]",
          routeMatches: { one: "c", two: "foo" },
        }),
      );
      expect(readKeys).toEqual(["/prefix/c/foo", "/prefix/c/[two]"]);
      expect(calls.at(-1).minimalMode).toBe(true);
      expect(calls.at(-1).responsePrefix?.filePath).toBe(shellFileC);
      expect((reqC as any)[Symbol.for("NextInternalRequestMeta")]?.postponed).toBe("build-token-c");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dynamic template handler resolution for concrete segment prefetches", () => {
  it("resolves dynamic template handler for .segments/...segment.rsc and invokes Next under partialPrefetching", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-static-to-partial-"));
    const segFile = path.join(dir, "_tree.segment.rsc");
    writeFileSync(segFile, "stale-disk-segment");
    try {
      const calls: any[] = [];
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/static-to-partial-rsc/[kind]", vi.fn(), "APP_PAGE"),
        outputIds: ["/static-to-partial-rsc/[kind]"],
        poolName: "ssr",
        buildId: "test123",
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
        staticAssets: [
          {
            pathname: "/static-to-partial-rsc/runtime-prefetch.segments/_tree.segment.rsc",
            filePath: segFile,
            cacheControl: "public, max-age=0, must-revalidate",
            prerender: true,
            ppr: false,
            revalidate: false,
          },
        ],
        incrementalCacheShared: true,
        partialPrefetching: true,
        localHandlerInvoker: (async (args: any) => {
          calls.push(args);
        }) as any,
      });

      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/static-to-partial-rsc/runtime-prefetch", {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/_tree",
        }),
        res,
        routeResolution({
          matchedPathname: "/static-to-partial-rsc/runtime-prefetch.segments/_tree.segment.rsc",
        }),
      );

      // Must resolve to the owning dynamic template handler and invoke Next rather than serving
      // the stale handlerless disk segment.
      expect(calls).toHaveLength(1);
      expect(calls[0].matchedPathname).toBe("/static-to-partial-rsc/[kind]");
      expect(res._body).not.toBe("stale-disk-segment");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
