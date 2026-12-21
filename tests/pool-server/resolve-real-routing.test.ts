import { describe, expect, it } from "vitest";
import { extractRouteParams } from "../../src/pool-server/dispatch.js";
import { createLocalResolver } from "../../src/pool-server/resolve.js";
import {
  computeRewriteSignalHeaders,
  filterInternalQuery,
  routingPathnames,
  sanitizeRouteMatches,
} from "../../src/routing-common.js";
import { createRequestHandler } from "../../src/routing-service/handler.js";
import type { RoutingManifest } from "../../src/types.js";

const rsc: RoutingManifest["routeGraph"]["rsc"] = {
  header: "rsc",
  varyHeader: "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
  prefetchHeader: "next-router-prefetch",
  didPostponeHeader: "x-nextjs-postponed",
  contentTypeHeader: "text/x-component",
  suffix: ".rsc",
  prefetchSegmentHeader: "next-router-segment-prefetch",
  prefetchSegmentSuffix: ".segment.rsc",
  prefetchSegmentDirSuffix: ".segments",
  clientParamParsing: false,
  clientParamParsingOrigins: undefined,
  dynamicRSCPrerender: false,
};

// Unlike resolve.test.ts, this file intentionally uses the real @next/routing implementation.
// It locks the compiled route shape emitted by Next for `rewrites: [{ source: "/", ... }]` with
// i18n enabled; mocking this boundary previously hid the index-rewrite regression.
describe("createLocalResolver with real @next/routing", () => {
  it.each([
    ["/", "en"],
    ["/nl-NL", "nl-NL"],
  ])("resolves an i18n index rewrite for %s", async (pathname, locale) => {
    const manifest: RoutingManifest = {
      routeGraph: {
        caseSensitive: true,
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [
          {
            // source: "/:nextInternalLocale(en|nl\\-NL)"
            // The adapter scopes case folding to custom routes so dynamic routes remain
            // case-sensitive through every ordered @next/routing resolution stage.
            sourceRegex: "(?i:^(?:\\/(en|nl\\-NL))(?:\\/)?$)",
            destination: "/$1/company/about-us?nextInternalLocale=$1",
          },
        ],
        dynamicRoutes: [
          {
            // source: "/[...slug]"
            sourceRegex: "^[/]?(?<nextLocale>[^/]{1,})/(?<nxtPslug>.+?)(?:/)?$",
            destination: "/$nextLocale/[...slug]?nxtPslug=$nxtPslug",
          },
        ],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc,
      },
      pathnames: ["/[...slug]", "/en/company/about-us", "/nl-NL/company/about-us"],
      i18n: { locales: ["en", "nl-NL"], defaultLocale: "en" },
      buildId: "build-id",
      builtAt: "2026-01-01T00:00:00.000Z",
      basePath: "",
      middleware: null,
      poolAssignments: {
        "/[...slug]": "default",
        "/en/company/about-us": "default",
        "/nl-NL/company/about-us": "default",
      },
      pprRoutes: {},
      nextVersion: "16.3.8",
    };

    const result = await createLocalResolver(manifest).resolve(
      new URL(`http://localhost${pathname}`),
      new Headers(),
      "GET",
      new ReadableStream<Uint8Array>(),
    );

    expect(result.kind).toBe("route");
    if (result.kind === "route") {
      expect(result.matchedPathname).toBe(`/${locale}/company/about-us`);
      expect(result.invokePath).toBe(
        `${locale === "en" ? "" : `/${locale}`}/company/about-us?nextInternalLocale=${locale}`,
      );
    }
  });

  it.each([
    ["/en", { locale: "en" }],
    ["/en/books/new", { locale: "en", slug: ["books", "new"] }],
    ["/en/%5B%5B...slug%5D%5D", { locale: "en", slug: ["[[...slug]]"] }],
  ])("preserves real optional catch-all resolution for %s", async (pathname, expected) => {
    const template = "/[locale]/[[...slug]]";
    const manifest: RoutingManifest = {
      routeGraph: {
        caseSensitive: true,
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [
          {
            sourceRegex: "^/(?<nxtPlocale>[^/]+?)(?:/(?<nxtPslug>.+?))?(?:/)?$",
            destination: "/[locale]/[[...slug]]?nxtPlocale=$nxtPlocale&nxtPslug=$nxtPslug",
          },
        ],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc,
      },
      pathnames: [template],
      i18n: null,
      poolAssignments: { [template]: "default" },
      middleware: null,
      buildId: "test",
      builtAt: "2026-01-01T00:00:00.000Z",
      basePath: "",
      pprRoutes: {},
      nextVersion: "16.3.8",
    };
    const result = await createLocalResolver(manifest).resolve(
      new URL(`http://localhost${pathname}`),
      new Headers(),
      "GET",
      new ReadableStream<Uint8Array>(),
    );
    expect(result.kind).toBe("route");
    if (result.kind === "route") {
      expect(extractRouteParams(template, result.routeMatches, pathname)).toEqual(expected);
    }
  });

  it("keeps custom routes insensitive and filesystem dynamic routes sensitive by default", async () => {
    const manifest: RoutingManifest = {
      routeGraph: {
        caseSensitive: true,
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [
          {
            sourceRegex: "(?i:^\\/rewrite(?:\\/)?$)",
            destination: "/blog/rewritten",
          },
        ],
        dynamicRoutes: [
          {
            sourceRegex: "^\\/blog\\/([^/]+?)(?:\\/)?$",
            destination: "/blog/[slug]?slug=$1",
          },
        ],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc,
      },
      pathnames: ["/blog/[slug]"],
      i18n: null,
      buildId: "build-id",
      builtAt: "2026-01-01T00:00:00.000Z",
      basePath: "",
      middleware: null,
      poolAssignments: { "/blog/[slug]": "default" },
      pprRoutes: {},
      nextVersion: "16.3.8",
    };
    const resolver = createLocalResolver(manifest);
    const body = () => new ReadableStream<Uint8Array>();

    const custom = await resolver.resolve(
      new URL("http://localhost/REWRITE"),
      new Headers(),
      "GET",
      body(),
    );
    expect(custom.kind).toBe("route");
    if (custom.kind === "route") expect(custom.matchedPathname).toBe("/blog/[slug]");

    const dynamic = await resolver.resolve(
      new URL("http://localhost/BLOG/direct"),
      new Headers(),
      "GET",
      body(),
    );
    // The resolver still selects a fail-safe pool when no route matches; the important contract
    // is that it does not dispatch the differently-cased request to the dynamic template.
    expect(dynamic.kind).toBe("route");
    if (dynamic.kind === "route") expect(dynamic.matchedPathname).toBe("/BLOG/direct");

    const sensitiveResolver = createLocalResolver({
      ...manifest,
      routeGraph: {
        ...manifest.routeGraph,
        afterFiles: [
          {
            sourceRegex: "^\\/rewrite(?:\\/)?$",
            destination: "/blog/rewritten",
          },
        ],
      },
    });
    const sensitiveCustom = await sensitiveResolver.resolve(
      new URL("http://localhost/REWRITE"),
      new Headers(),
      "GET",
      body(),
    );
    expect(sensitiveCustom.kind).toBe("route");
    if (sensitiveCustom.kind === "route") {
      expect(sensitiveCustom.matchedPathname).toBe("/REWRITE");
    }
  });

  it("continues ordered rewrites before accepting a case-valid dynamic match", async () => {
    const manifest: RoutingManifest = {
      routeGraph: {
        caseSensitive: true,
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [
          { sourceRegex: "(?i:^/start$)", destination: "/BLOG/x" },
          { sourceRegex: "(?i:^/BLOG/x$)", destination: "/blog/x" },
        ],
        dynamicRoutes: [
          {
            sourceRegex: "^/blog/([^/]+?)$",
            destination: "/blog/[slug]?slug=$1",
          },
        ],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc,
      },
      pathnames: ["/blog/[slug]"],
      i18n: null,
      buildId: "build-id",
      builtAt: "2026-01-01T00:00:00.000Z",
      basePath: "",
      middleware: null,
      poolAssignments: { "/blog/[slug]": "default" },
      pprRoutes: {},
      nextVersion: "16.3.8",
    };
    const result = await createLocalResolver(manifest).resolve(
      new URL("http://localhost/start"),
      new Headers(),
      "GET",
      new ReadableStream<Uint8Array>(),
    );

    expect(result.kind).toBe("route");
    if (result.kind === "route") {
      expect(result.matchedPathname).toBe("/blog/[slug]");
      expect(result.invokePath).toBe("/blog/x?slug=x");
    }
  });
});

describe("middleware rewrite status with real routing", () => {
  it.each([200, 401, 403])(
    "preserves explicit status %s through same-deployment continuation",
    async (status) => {
      const manifest: RoutingManifest = {
        routeGraph: {
          caseSensitive: true,
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
          rsc,
        },
        pathnames: ["/"],
        i18n: null,
        poolAssignments: { "/": "default" },
        middleware: { filePath: "middleware.js" },
        buildId: "test",
        builtAt: "2026-01-01T00:00:00.000Z",
        basePath: "",
        pprRoutes: {},
        nextVersion: "16.3.8",
      };
      const resolver = createLocalResolver(manifest, {
        handler: async () =>
          new Response(null, { status, headers: { "x-middleware-rewrite": "http://localhost/" } }),
      });
      const result = await resolver.resolve(
        new URL("http://localhost/private"),
        new Headers(),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(result.kind).toBe("route");
      if (result.kind === "route") {
        expect(result.invokePath).toBe("/");
        expect(result.responseStatus).toBe(status === 200 ? undefined : status);
      }
      const extension = createRequestHandler(manifest, {
        handler: async () =>
          new Response(null, { status, headers: { "x-middleware-rewrite": "http://localhost/" } }),
      });
      const response = await extension([
        { key: ":path", value: "/private" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
      ]);
      const statusHeader = response.requestHeaders?.response?.headerMutation?.setHeaders?.find(
        (entry) => entry.header.key === "x-mw-response-status",
      );
      expect(statusHeader?.header.value).toBe(status === 200 ? undefined : String(status));
    },
  );
});

describe("Next 16.5 collapsed routes with real @next/routing", () => {
  // Captured from the edge fixture's build-complete output. $2 is the RSC
  // suffix, including an empty capture on document requests.
  const template = "/edge-catchall/[[...slug]]";
  const manifest: RoutingManifest = {
    routeGraph: {
      caseSensitive: true,
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [
        {
          sourceRegex: String.raw`(?i:^\/edge-rewrite(?:\/((?:[^\/]+?)(?:\/(?:[^\/]+?))*))?(?:\/)?$)`,
          destination: "/edge-catchall/$1",
        },
      ],
      dynamicRoutes: [
        {
          sourceRegex: String.raw`^[/]?/edge\-catchall(?:/(?<nxtPslug>.+?))?(\.rsc|\.segments/.+\.segment\.rsc|)(?:/)?$`,
          destination: template + "$2?nxtPslug=$nxtPslug",
        },
      ],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc,
    },
    pathnames: [template],
    i18n: null,
    poolAssignments: { [template]: "default" },
    middleware: null,
    buildId: "test",
    builtAt: "2026-01-01T00:00:00.000Z",
    basePath: "",
    pprRoutes: {},
    nextVersion: "16.5.1",
  };

  it.each([
    ["/from/blue", ""],
    ["/from/blue", "http://localhost"],
    ["/from/blue", "https://other.example"],
    ["/direct", ""],
  ] as const)(
    "orders configured headers, redirects and Proxy at %s with destination origin '%s'",
    async (path, origin) => {
      const app = {
        ...manifest,
        middleware: { filePath: "proxy.js" },
        routeGraph: {
          ...manifest.routeGraph,
          beforeMiddleware: [
            { sourceRegex: "^/.*$", headers: { "x-phase": "config", "x-overlap": "config" } },
            {
              sourceRegex: "^/from/([^/]+)$",
              headers: { Location: origin + "/dest?slug=$1&color=a&color=b#details" },
              status: 307,
            },
          ],
        },
      };
      let calls = 0;
      const proxy = {
        handler: async () => {
          calls++;
          return new Response("proxy", { status: 202, headers: { "x-overlap": "proxy" } });
        },
      };
      const target = path + "?slug=old&tag=a&tag=b";
      const local = await createLocalResolver(app, proxy).resolve(
        new URL("http://localhost" + target),
        new Headers(),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      const edge = await createRequestHandler(
        app,
        proxy,
      )([
        { key: ":path", value: target },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
      ]);
      const header = (key: string) =>
        edge.immediateResponse?.headers?.setHeaders?.find((h) => h.header.key === key)?.header
          .value;
      if (path === "/direct") {
        expect(calls).toBe(2);
        expect(local.kind).toBe("middleware-response");
        if (local.kind === "middleware-response") {
          expect(local.response.headers.get("x-phase")).toBe("config");
          expect(local.response.headers.get("x-overlap")).toBe("proxy");
          expect(await local.response.text()).toBe("proxy");
        }
        expect(header("x-phase")).toBe("config");
        expect(header("x-overlap")).toBe("proxy");
      } else {
        expect(calls).toBe(0);
        expect(local.kind).toBe("redirect");
        if (local.kind === "redirect") {
          expect(local.url.searchParams.getAll("slug")).toEqual(["blue"]);
          expect(local.url.searchParams.getAll("tag")).toEqual(["a", "b"]);
          expect(local.url.searchParams.getAll("color")).toEqual(["a", "b"]);
          expect(local.url.hash).toBe("#details");
          expect(header("location")).toBe(
            origin === "https://other.example"
              ? local.url.href
              : local.url.pathname + local.url.search + local.url.hash,
          );
        }
        expect(edge.immediateResponse?.status?.code).toBe(307);
      }
    },
  );

  it.each(["a", "a/b"])("keeps a page rewrite capture scalar for %s", async (suffix) => {
    const app = {
      ...manifest,
      pathnames: ["/"],
      poolAssignments: { "/": "ssr" },
      routeGraph: {
        ...manifest.routeGraph,
        afterFiles: [
          {
            source: "/some/:capture+",
            sourceRegex: "(?i:^/some/(.+)$)",
            destination: "/?pattern=one-or-more&capture=$1",
          },
        ],
      },
    };
    const local = await createLocalResolver(app).resolve(
      new URL("http://localhost/some/" + suffix),
      new Headers(),
      "GET",
      new ReadableStream<Uint8Array>(),
    );
    expect(local).toMatchObject({
      kind: "route",
      invocationQuery: { pattern: "one-or-more", capture: suffix },
    });
  });

  it.each([
    ["a/b", ["a", "b"]],
    ["a%2Fb/c", ["a/b", "c"]],
    ["one", ["one"]],
  ] as const)("keeps catch-all fallback query segments distinct for %s", async (suffix, parts) => {
    const app = {
      ...manifest,
      pathnames: ["/api/echo"],
      poolAssignments: { "/api/echo": "api" },
      routeGraph: {
        ...manifest.routeGraph,
        fallback: [
          {
            source: "/order/:path*",
            sourceRegex: "(?i:^/order/(.+)$)",
            destination: "/api/echo?stage=fallback&path=$1",
          },
        ],
      },
    };
    const local = await createLocalResolver(app).resolve(
      new URL("http://localhost/order/" + suffix),
      new Headers(),
      "GET",
      new ReadableStream<Uint8Array>(),
    );
    expect(local).toMatchObject({
      kind: "route",
      invocationQuery: { stage: "fallback", path: parts },
    });
  });

  it.each([
    ["/edge-catchall", undefined],
    ["/edge-rewrite", undefined],
    ["/edge-rewrite/a/b", { slug: ["a", "b"] }],
    ["/EDGE-REWRITE/a%2Fb/c", { slug: ["a/b", "c"] }],
  ] as const)(
    "agrees on the optional catch-all and capture values for %s",
    async (pathname, expected) => {
      const local = await createLocalResolver(manifest).resolve(
        new URL("http://localhost" + pathname),
        new Headers(),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(local.kind).toBe("route");
      if (local.kind !== "route") return;
      expect(local.matchedPathname).toBe(template);
      const response = await createRequestHandler(
        manifest,
        null,
      )([
        { key: ":path", value: pathname },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
      ]);
      const fields = Object.fromEntries(
        (response.requestHeaders?.response?.headerMutation?.setHeaders ?? []).map(({ header }) => [
          header.key,
          header.value,
        ]),
      );
      expect(fields["x-matched-pathname"]).toBe(template);
      expect(fields["x-invoke-path"]).toBe(local.invokePath);
      const target = local.invokePath ?? pathname;
      expect(extractRouteParams(template, local.routeMatches, target)).toEqual(expected);
      expect(
        extractRouteParams(template, JSON.parse(fields["x-route-matches"] ?? "{}"), target),
      ).toEqual(expected);
    },
  );

  it.each([
    ["hello%20world", "hello world"],
    ["100%25", "100%"],
    ["literal%2520value", "literal%20value"],
  ])(
    "matches a rewrite by wire spelling %s while dispatching the manifest output",
    async (wire, decoded) => {
      const destination = "/en/closed/" + wire;
      const output = "/en/closed/" + decoded;
      const app = {
        ...manifest,
        pathnames: ["/other", output],
        poolAssignments: { "/other": "other", [output]: "articles" },
        routeGraph: {
          ...manifest.routeGraph,
          dynamicRoutes: [],
          afterFiles: [{ sourceRegex: "^/alias$", destination }],
        },
      };
      const local = await createLocalResolver(app).resolve(
        new URL("http://localhost/alias"),
        new Headers(),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(local).toMatchObject({
        kind: "route",
        pool: "articles",
        matchedPathname: output,
        invokePath: destination,
      });
      const response = await createRequestHandler(
        app,
        null,
      )([
        { key: ":path", value: "/alias" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
      ]);
      const fields = Object.fromEntries(
        (response.requestHeaders?.response?.headerMutation?.setHeaders ?? []).map(({ header }) => [
          header.key,
          header.value,
        ]),
      );
      expect(fields).toMatchObject({
        "x-matched-pathname": output,
        "x-invoke-path": destination,
        "x-upstream-pool": "articles",
      });
    },
  );

  it("uses the proxy-prefixed path for Flight when the original URL also fits the template", async () => {
    const page = "/[locale]/[...pages]";
    const pathnames = [page, page + ".rsc"];
    const app = {
      ...manifest,
      middleware: { filePath: "proxy.js" },
      pathnames,
      poolAssignments: Object.fromEntries(pathnames.map((p) => [p, "default"])),
      routeGraph: {
        ...manifest.routeGraph,
        afterFiles: [],
        dynamicRoutes: [
          {
            sourceRegex:
              "^[/]?/(?<nxtPlocale>[^/]+?)/(?<nxtPpages>.+?)(\\.rsc|\\.segments/.+\\.segment\\.rsc|)(?:/)?$",
            destination: page + "$3?nxtPlocale=$nxtPlocale&nxtPpages=$nxtPpages",
          },
        ],
      },
    };
    const proxy = {
      handler: async () =>
        new Response(null, {
          headers: { "x-middleware-rewrite": "http://localhost/en/one/two" },
        }),
    };
    const result = await createLocalResolver(app, proxy).resolve(
      new URL("http://localhost/one/two"),
      new Headers({ rsc: "1" }),
      "GET",
      new ReadableStream<Uint8Array>(),
    );
    expect(result).toMatchObject({ kind: "route", invokePath: "/en/one/two" });
    const response = await createRequestHandler(
      app,
      proxy,
    )([
      { key: ":path", value: "/one/two" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "localhost" },
      { key: "rsc", value: "1" },
    ]);
    const mutations = response.requestHeaders?.response?.headerMutation?.setHeaders;
    expect(mutations?.find(({ header }) => header.key === "x-invoke-path")?.header.value).toBe(
      "/en/one/two",
    );
  });

  it.each(["", ".rsc", ".segments/_tree.segment.rsc"])(
    "routes the 16.5 positional suffix %s to its own output",
    async (suffix) => {
      const page = "/isr-repro/[slug]";
      const pathnames = [page, page + ".rsc", page + ".segments/_tree.segment.rsc"];
      const app = {
        ...manifest,
        pathnames,
        poolAssignments: Object.fromEntries(pathnames.map((p) => [p, "default"])),
        routeGraph: {
          ...manifest.routeGraph,
          dynamicRoutes: [
            {
              sourceRegex: String.raw`^[/]?/isr\-repro/(?<nxtPslug>[^/]+?)(\.rsc|\.segments/.+\.segment\.rsc|)(?:/)?$`,
              destination: page + "$2?nxtPslug=$nxtPslug",
            },
          ],
        },
      };
      const pathname = "/isr-repro/one" + suffix;
      const result = await createLocalResolver(app).resolve(
        new URL("http://localhost" + pathname),
        new Headers(),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(result).toMatchObject({ kind: "route", matchedPathname: page + suffix });
      const response = await createRequestHandler(
        app,
        null,
      )([
        { key: ":path", value: pathname },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
      ]);
      const matched = response.requestHeaders?.response?.headerMutation?.setHeaders?.find(
        ({ header }) => header.key === "x-matched-pathname",
      );
      expect(matched?.header.value).toBe(page + suffix);
    },
  );

  it("matches static routes with trailingSlash: true so onMatch emits x-nextjs-deployment-id on both tiers", async () => {
    const pathnames = [
      "/",
      "/parallel-scroll/nav",
      "/parallel-scroll/nav.rsc",
      "/intercepting-siblings/(.)modal",
      "/favicon.ico",
      "/_next/static/chunks/app.js",
    ];
    const rp = routingPathnames(pathnames, true);
    expect(rp.paths).toContain("/parallel-scroll/nav/");
    expect(rp.output("/parallel-scroll/nav/")).toBe("/parallel-scroll/nav");
    expect(rp.paths).toContain("/intercepting-siblings/(.)modal/");
    expect(rp.output("/intercepting-siblings/(.)modal/")).toBe("/intercepting-siblings/(.)modal");
    expect(rp.paths).not.toContain("/parallel-scroll/nav.rsc/");
    expect(rp.paths).not.toContain("/favicon.ico/");
    expect(rp.paths).not.toContain("/_next/static/chunks/app.js/");

    const app: RoutingManifest = {
      ...manifest,
      trailingSlash: true,
      pathnames,
      poolAssignments: Object.fromEntries(pathnames.map((p) => [p, "default"])),
      routeGraph: {
        ...manifest.routeGraph,
        rsc,
        onMatch: [
          {
            sourceRegex: "^/.*$",
            headers: { "x-nextjs-deployment-id": "dpl_test_123" },
          },
        ],
      },
    };

    // Phase 1: createLocalResolver
    const local = await createLocalResolver(app).resolve(
      new URL("http://localhost/parallel-scroll/nav/?_rsc=abc123"),
      new Headers({ rsc: "1" }),
      "GET",
      new ReadableStream<Uint8Array>(),
    );
    expect(local).toMatchObject({
      kind: "route",
      matchedPathname: "/parallel-scroll/nav.rsc",
    });
    expect(local.kind === "route" && local.resolvedHeaders?.get("x-nextjs-deployment-id")).toBe(
      "dpl_test_123",
    );

    // Phase 2: routing-service ext_proc handler
    const response = await createRequestHandler(
      app,
      null,
    )([
      { key: ":path", value: "/parallel-scroll/nav/?_rsc=abc123" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "localhost" },
      { key: "rsc", value: "1" },
    ]);
    const setHeaders = response.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
    const byKey = Object.fromEntries(setHeaders.map(({ header }) => [header.key, header.value]));
    expect(byKey["x-matched-pathname"]).toBe("/parallel-scroll/nav.rsc");
    const resolvedHeaders = JSON.parse(byKey["x-resolved-headers"] ?? "{}") as Record<
      string,
      string | string[]
    >;
    expect(resolvedHeaders["x-nextjs-deployment-id"]).toBe("dpl_test_123");
  });

  it("strips nxtI* interception capture params from internal queries and extracts params from nxtI<name>", async () => {
    expect(
      filterInternalQuery({
        nxtIid: "1",
        nxtPslug: "hello",
        unmatched: "$nxtIopt",
        _rsc: "abc",
        keep: "yes",
      }),
    ).toEqual({ keep: "yes" });

    expect(
      sanitizeRouteMatches({
        nxtIid: "1",
        nxtIopt: "$nxtIopt",
        "2": "$nxtIopt",
      }),
    ).toEqual({ nxtIid: "1" });

    expect(extractRouteParams("/intercepting/(.)[id]", { nxtIid: "42" })).toEqual({ id: "42" });
    expect(extractRouteParams("/intercepting/(.)[id]", { nxtIid: "$nxtIid" })).toBeUndefined();

    // computeRewriteSignalHeaders must not emit x-nextjs-rewritten-query for nxtIid=1.
    const signal = computeRewriteSignalHeaders({
      originalUrl: new URL("http://localhost/intercepting/1/"),
      addedLocale: null,
      isRscRequest: true,
      invocationTarget: { pathname: "/intercepting/1/" },
      invocationQuery: filterInternalQuery({ nxtIid: "1" }),
    });
    expect(signal).toEqual({});

    // End-to-end through real @next/routing interception rewrite on both tiers.
    const interceptedPage = "/intercepting/(.)[id]";
    const pathnames = [interceptedPage, `${interceptedPage}.rsc`, "/intercepting/[id]"];
    const app: RoutingManifest = {
      ...manifest,
      trailingSlash: true,
      pathnames,
      poolAssignments: Object.fromEntries(pathnames.map((p) => [p, "default"])),
      routeGraph: {
        ...manifest.routeGraph,
        rsc,
        beforeFiles: [
          {
            sourceRegex: "^/intercepting/(?<nxtIid>[^/]+?)(?:/)?$",
            destination: `${interceptedPage}?nxtIid=$nxtIid`,
            has: [{ type: "header", key: "next-url", value: "^/intercepting/?$" }],
          },
        ],
      },
    };

    const local = await createLocalResolver(app).resolve(
      new URL("http://localhost/intercepting/1/"),
      new Headers({ rsc: "1", "next-url": "/intercepting/" }),
      "GET",
      new ReadableStream<Uint8Array>(),
    );
    expect(local.kind).toBe("route");
    if (local.kind === "route") {
      expect(local.resolvedHeaders?.get("x-nextjs-rewritten-query")).toBeNull();
    }

    const response = await createRequestHandler(
      app,
      null,
    )([
      { key: ":path", value: "/intercepting/1/" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "localhost" },
      { key: "rsc", value: "1" },
      { key: "next-url", value: "/intercepting/" },
    ]);
    const setHeaders = response.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
    const byKey = Object.fromEntries(setHeaders.map(({ header }) => [header.key, header.value]));
    const resolvedHeaders = JSON.parse(byKey["x-resolved-headers"] ?? "{}") as Record<
      string,
      string | string[]
    >;
    expect(resolvedHeaders["x-nextjs-rewritten-query"]).toBeUndefined();
  });
});
