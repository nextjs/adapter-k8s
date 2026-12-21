import { fc, it } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import { createLocalResolver, type ResolveResult } from "../src/pool-server/resolve.js";
import { createRequestHandler } from "../src/routing-service/handler.js";
import type { HeaderValue, ProcessingResponse } from "../src/routing-service/ext-proc-types.js";
import {
  EDGE_STRIPPED_REQUEST_HEADERS,
  INTERNAL_DISPATCH_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_SECRET_HEADER,
  NODE_SINGLETON_REQUEST_HEADERS,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  UNTRUSTED_NEXT_REQUEST_HEADERS,
  parseForwardedProtocol,
  parseRequestUrl,
  serializeHeaderMap,
  verifyDispatchProof,
  buildProofHeaderNames,
} from "../src/routing-common.js";
import type { RoutingManifest } from "../src/types.js";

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

const POOL_STRIPPED_HEADERS = new Set<string>([
  ...INTERNAL_DISPATCH_HEADERS,
  ...UNTRUSTED_NEXT_REQUEST_HEADERS,
  ...PRERENDER_REVALIDATE_REQUEST_HEADERS,
  INTERNAL_SECRET_HEADER,
  INTERNAL_DISPATCH_PROOF_HEADER,
]);

const BUILD_ID = "diff-build-165";

function buildStandardManifest(overrides: Partial<RoutingManifest> = {}): RoutingManifest {
  const pathnames = [
    "/",
    "/.rsc",
    "/about",
    "/about.rsc",
    "/blog/pinned",
    "/blog/pinned.rsc",
    "/blog/[slug]",
    "/blog/[slug].rsc",
    "/blog/[slug].segments/_tree.segment.rsc",
    "/docs/[[...parts]]",
    "/docs/[[...parts]].rsc",
    "/api/items/[id]",
    "/api/echo",
    "/closed/hello world",
    "/private",
    "/beta-home",
    "/away",
    "/mw-gated-dest",
  ];
  return {
    routeGraph: {
      caseSensitive: true,
      beforeMiddleware: [
        {
          sourceRegex: "^/headers/.*$",
          headers: { "x-phase": "before-mw", "x-overlap": "config" },
        },
        {
          sourceRegex: "^/old-blog/([^/]+)$",
          headers: { Location: "/blog/$1?from=old&tag=a&tag=b#sec" },
          status: 308,
        },
        {
          sourceRegex: "^/ext-redir/([^/]+)$",
          headers: { Location: "https://external.example/dest/$1" },
          status: 307,
        },
        {
          sourceRegex: "^/gated-cookie$",
          has: [{ type: "cookie", key: "beta", value: "1" }],
          headers: { Location: "/beta-home" },
          status: 302,
        },
        {
          sourceRegex: "^/gated-header$",
          has: [{ type: "header", key: "x-go-away" }],
          headers: { Location: "/away" },
          status: 307,
        },
      ],
      beforeFiles: [
        {
          sourceRegex: "(?i:^/bf-rewrite/([^/]+)(?:/)?$)",
          destination: "/blog/$1?stage=bf&dup=1&dup=2",
        },
        {
          sourceRegex: "^/bf-redir/([^/]+)$",
          headers: { Location: "/blog/$1" },
          status: 307,
        },
        {
          sourceRegex: "^/mw-header-target$",
          has: [{ type: "header", key: "x-auth-user", value: "alice" }],
          destination: "/mw-gated-dest?via=mw-header",
        },
        {
          sourceRegex: "^/api/.*$",
          headers: { "x-api-stage": "beforeFiles" },
        },
      ],
      afterFiles: [
        {
          sourceRegex: String.raw`(?i:^\/alias(?:\/((?:[^\/]+?)(?:\/(?:[^\/]+?))*))?(?:\/)?$)`,
          destination: "/docs/$1?stage=af",
        },
        {
          sourceRegex: "^/encoded-alias$",
          destination: "/closed/hello%20world",
        },
        {
          sourceRegex: "^/proxy-ext/([^/]+)$",
          destination: "https://upstream.example/items/$1",
        },
      ],
      dynamicRoutes: [
        {
          sourceRegex: String.raw`^[/]?/blog/(?<nxtPslug>[^/]+?)(\.rsc|\.segments/.+\.segment\.rsc|)(?:/)?$`,
          destination: "/blog/[slug]$2?nxtPslug=$nxtPslug",
        },
        {
          sourceRegex: String.raw`^[/]?/docs(?:/(?<nxtPparts>.+?))?(\.rsc|\.segments/.+\.segment\.rsc|)(?:/)?$`,
          destination: "/docs/[[...parts]]$2?nxtPparts=$nxtPparts",
        },
        {
          sourceRegex: String.raw`^[/]?/api/items/(?<nxtPid>[^/]+?)(?:/)?$`,
          destination: "/api/items/[id]?nxtPid=$nxtPid",
        },
      ],
      onMatch: [
        {
          sourceRegex: "^/blog/.*$",
          headers: { "x-on-match": "blog" },
        },
      ],
      fallback: [
        {
          sourceRegex: "(?i:^/legacy/(.+)$)",
          destination: "/api/echo?stage=fallback&path=$1",
        },
      ],
      shouldNormalizeNextData: false,
      rsc,
    },
    pathnames,
    i18n: null,
    buildId: BUILD_ID,
    builtAt: "2026-01-01T00:00:00.000Z",
    basePath: "",
    middleware: null,
    poolAssignments: {
      "/": "ssr",
      "/.rsc": "ssr",
      "/about": "ssr",
      "/about.rsc": "ssr",
      "/blog/pinned": "blog",
      "/blog/pinned.rsc": "blog",
      "/blog/[slug]": "blog",
      "/blog/[slug].rsc": "blog",
      "/blog/[slug].segments/_tree.segment.rsc": "blog",
      "/docs/[[...parts]]": "docs",
      "/docs/[[...parts]].rsc": "docs",
      "/api/items/[id]": "api",
      "/api/echo": "api",
      "/closed/hello world": "ssr",
      "/private": "ssr",
      "/beta-home": "ssr",
      "/away": "ssr",
      "/mw-gated-dest": "ssr",
    },
    pprRoutes: {
      "/blog/[slug]": {
        postponedState: "postponed",
        fallbackFilePath: "/app/.next/server/app/blog/[slug].html",
      },
    },
    nextVersion: "16.5.1",
    ...overrides,
  };
}

function buildI18nBasePathManifest(
  basePath: string,
  trailingSlash: boolean,
  withMiddleware: boolean,
): RoutingManifest {
  const p = (sub: string) => (sub === "/" ? basePath || "/" : `${basePath}${sub}`);
  const pathnames = [
    p("/en"),
    p("/fr"),
    p("/nl-NL"),
    p("/en/about"),
    p("/fr/about"),
    p("/nl-NL/about"),
    p("/en/company/about-us"),
    p("/fr/company/about-us"),
    p("/nl-NL/company/about-us"),
    p("/[...slug]"),
  ];
  const bpEsc = basePath.replace(/\//g, "\\/");
  const matchers = withMiddleware
    ? [
        {
          regexp: `^${bpEsc}(?:\\/(en|fr|nl\\-NL))?(?:\\/(?!_next\\/static|favicon\\.ico).*)$`,
          missing: [{ type: "header" as const, key: "x-skip-mw", value: "yes" }],
        },
      ]
    : undefined;
  return {
    routeGraph: {
      caseSensitive: true,
      beforeMiddleware: [
        {
          sourceRegex: `^${bpEsc}(?:\\/(en|fr|nl\\-NL))?\\/go-about(?:\\/)?$`,
          headers: { Location: `${basePath}/about` },
          status: 307,
        },
      ],
      beforeFiles: [],
      afterFiles: [
        {
          sourceRegex: `(?i:^${bpEsc}\\/(en|fr|nl\\-NL)(?:\\/)?$)`,
          destination: `${basePath}/$1/company/about-us?nextInternalLocale=$1`,
        },
      ],
      dynamicRoutes: [
        {
          sourceRegex: `^[/]?${bpEsc}\\/(?<nextLocale>en|fr|nl\\-NL)\\/(?<nxtPslug>.+?)(?:/)?$`,
          destination: `${basePath}/$nextLocale/[...slug]?nxtPslug=$nxtPslug`,
        },
      ],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc,
    },
    pathnames,
    i18n: { locales: ["en", "fr", "nl-NL"], defaultLocale: "en" },
    buildId: BUILD_ID,
    builtAt: "2026-01-01T00:00:00.000Z",
    basePath,
    trailingSlash,
    middleware: withMiddleware
      ? { filePath: "middleware.js", ...(matchers !== undefined ? { matchers } : {}) }
      : null,
    poolAssignments: Object.fromEntries(
      pathnames.map((pn) => [pn, pn.includes("company") ? "marketing" : "ssr"]),
    ),
    pprRoutes: {},
    nextVersion: "16.5.1",
  };
}

interface NormalizedVerdict {
  kind:
    | "route"
    | "redirect"
    | "middleware-response"
    | "external-rewrite"
    | "error"
    | "not-found"
    | "pool-handoff";
  status?: number | undefined;
  location?: string | undefined;
  refresh?: string | undefined;
  pool?: string | undefined;
  outputId?: string | undefined;
  invokePath?: string | undefined;
  invocationQuery?: Record<string, string | string[]> | undefined;
  routeMatches?: Record<string, string> | null | undefined;
  responseStatus?: number | undefined;
  externalRewriteUrl?: string | undefined;
  ppr?: boolean | undefined;
  /** Non-internal response headers (lowercased, excluding cache-control policy & framing diffs). */
  customHeaders?: Record<string, string> | undefined;
  setCookies?: string[] | undefined;
  mwRequestHeaders?: Record<string, string | string[]> | undefined;
  bodyText?: string | undefined;
}

const IGNORED_IMMEDIATE_HEADER_KEYS = new Set([
  "location",
  "refresh",
  "content-length",
  "content-type",
  "cache-control",
  "expires",
  "cdn-cache-control",
  "surrogate-control",
  "set-cookie",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
]);

function extractCustomHeaders(headers: Headers | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of headers.entries()) {
    const lower = k.toLowerCase();
    if (IGNORED_IMMEDIATE_HEADER_KEYS.has(lower)) continue;
    if (lower.startsWith("x-middleware-") && lower !== "x-middleware-skip") continue;
    out[lower] = v;
  }
  return out;
}

function relativizeIfSameOrigin(target: URL, requestOrigin: string): string {
  const sameOrigin = target.origin === requestOrigin && !target.pathname.startsWith("//");
  return sameOrigin ? target.pathname + target.search + target.hash : target.toString();
}

function normalizeMwRequestHeaders(
  headers: Headers | undefined,
): Record<string, string | string[]> | undefined {
  if (!headers) return undefined;
  const serialized = serializeHeaderMap(headers);
  return serialized ? (JSON.parse(serialized) as Record<string, string | string[]>) : {};
}

async function normalizePhase1(
  result: ResolveResult,
  requestOrigin: string,
  manifest: RoutingManifest,
): Promise<NormalizedVerdict> {
  switch (result.kind) {
    case "error":
      return { kind: "error", status: result.status };
    case "not-found":
      return { kind: "not-found" };
    case "redirect": {
      // Mirrors pool-server/dispatch.ts lines 2016-2025:
      // middleware/rule redirects carrying resolvedHeaders.location are relativized;
      // prepareRequest slash-collapse 308 uses resolution.url.toString(); all 308s get Refresh.
      const location = result.resolvedHeaders?.has("location")
        ? relativizeIfSameOrigin(result.url, requestOrigin)
        : result.url.toString();
      return {
        kind: "redirect",
        status: result.status,
        location,
        refresh: result.status === 308 ? `0;url=${location}` : undefined,
        customHeaders: extractCustomHeaders(result.resolvedHeaders),
        setCookies: result.resolvedHeaders?.getSetCookie() ?? [],
      };
    }
    case "middleware-response":
      return {
        kind: "middleware-response",
        status: result.response.status,
        customHeaders: extractCustomHeaders(result.response.headers),
        setCookies: result.response.headers.getSetCookie(),
        bodyText: await result.response.text(),
      };
    case "external-rewrite":
      return {
        kind: "external-rewrite",
        externalRewriteUrl: result.url.toString(),
        customHeaders: extractCustomHeaders(result.resolvedHeaders),
        mwRequestHeaders: normalizeMwRequestHeaders(result.middlewareRequestHeaders),
      };
    case "route": {
      const normalizedQuery =
        result.invocationQuery && Object.keys(result.invocationQuery).length > 0
          ? result.invocationQuery
          : undefined;
      return {
        kind: "route",
        pool: result.pool,
        outputId: result.matchedPathname,
        invokePath: result.invokePath,
        invocationQuery: normalizedQuery,
        routeMatches: result.routeMatches ?? null,
        responseStatus: result.responseStatus,
        ppr:
          result.matchedPathname in manifest.pprRoutes ||
          result.matchedPathname.replace(/\.rsc$|\.segments\/.+$/, "") in manifest.pprRoutes,
        customHeaders: extractCustomHeaders(result.resolvedHeaders),
        setCookies: result.resolvedHeaders?.getSetCookie() ?? [],
        mwRequestHeaders: normalizeMwRequestHeaders(result.middlewareRequestHeaders),
      };
    }
  }
}

function normalizePhase2(response: ProcessingResponse, method: string): NormalizedVerdict {
  if (response.immediateResponse) {
    const imm = response.immediateResponse;
    const status = imm.status?.code ?? 200;
    const setHeaders = imm.headers?.setHeaders ?? [];
    const headerMap: Record<string, string> = {};
    const setCookies: string[] = [];
    for (const entry of setHeaders) {
      const k = entry.header.key.toLowerCase();
      const v = entry.header.value ?? "";
      if (k === "set-cookie") {
        setCookies.push(v);
      } else {
        headerMap[k] = v;
      }
    }
    if ([301, 302, 303, 307, 308].includes(status) && headerMap["location"] !== undefined) {
      const customHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(headerMap)) {
        if (!IGNORED_IMMEDIATE_HEADER_KEYS.has(k)) customHeaders[k] = v;
      }
      return {
        kind: "redirect",
        status,
        location: headerMap["location"],
        refresh: headerMap["refresh"],
        customHeaders,
        setCookies,
      };
    }
    if (status === 400 || status === 500 || status === 502 || status === 503) {
      if (
        (!imm.body || imm.body.length === 0) &&
        Object.keys(headerMap).every((k) => k === "content-type" || k === "cache-control") &&
        setCookies.length === 0
      ) {
        return { kind: "error", status };
      }
    }
    const customHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headerMap)) {
      if (!IGNORED_IMMEDIATE_HEADER_KEYS.has(k)) customHeaders[k] = v;
    }
    const bodyText =
      method === "HEAD"
        ? ""
        : typeof imm.body === "string"
          ? imm.body
          : imm.body
            ? new TextDecoder().decode(imm.body)
            : "";
    return {
      kind: "middleware-response",
      status,
      customHeaders,
      setCookies,
      bodyText,
    };
  }

  const mutation = response.requestHeaders?.response?.headerMutation;
  const setHeaders = mutation?.setHeaders ?? [];
  const removeHeaders = mutation?.removeHeaders ?? [];
  if (setHeaders.length === 0 && removeHeaders.length >= EDGE_STRIPPED_REQUEST_HEADERS.length) {
    return { kind: "pool-handoff" };
  }

  const dispatch = (key: string): string | undefined =>
    setHeaders.find((h) => h.header.key === key)?.header.value;

  const parseJsonHeaders = (
    raw: string | undefined,
  ): {
    headers: Record<string, string>;
    setCookies: string[];
  } => {
    if (!raw) return { headers: {}, setCookies: [] };
    const parsed = JSON.parse(raw) as Record<string, string | string[]>;
    const headers: Record<string, string> = {};
    const setCookies: string[] = [];
    for (const [k, v] of Object.entries(parsed)) {
      const lower = k.toLowerCase();
      if (lower === "set-cookie") {
        if (Array.isArray(v)) setCookies.push(...v);
        else setCookies.push(v);
      } else if (
        !IGNORED_IMMEDIATE_HEADER_KEYS.has(lower) &&
        !(lower.startsWith("x-middleware-") && lower !== "x-middleware-skip")
      ) {
        headers[lower] = Array.isArray(v) ? v.join(", ") : v;
      }
    }
    return { headers, setCookies };
  };

  const mwReqRaw = dispatch("x-mw-request-headers");
  const mwRequestHeaders = mwReqRaw ? (JSON.parse(mwReqRaw) as Record<string, string>) : undefined;

  const { headers: customHeaders, setCookies } = parseJsonHeaders(dispatch("x-resolved-headers"));
  const extUrl = dispatch("x-external-rewrite-url");
  if (extUrl) {
    return {
      kind: "external-rewrite",
      externalRewriteUrl: extUrl,
      customHeaders,
      mwRequestHeaders,
    };
  }

  const rawQuery = dispatch("x-invoke-query");
  const rawMatches = dispatch("x-route-matches");
  const rawStatus = dispatch("x-mw-response-status");
  return {
    kind: "route",
    pool: dispatch("x-upstream-pool"),
    outputId: dispatch("x-output-id"),
    invokePath: dispatch("x-invoke-path"),
    invocationQuery: rawQuery
      ? (JSON.parse(rawQuery) as Record<string, string | string[]>)
      : undefined,
    routeMatches: rawMatches ? (JSON.parse(rawMatches) as Record<string, string>) : null,
    responseStatus: rawStatus ? Number(rawStatus) : undefined,
    ppr: dispatch("x-nextjs-ppr") === "1",
    customHeaders,
    setCookies,
    mwRequestHeaders,
  };
}

interface GeneratedRequest {
  rawPath: string;
  method: string;
  scheme: "http" | "https";
  authority: string;
  headers: Array<[string, string]>;
}

async function runBothTiers(
  manifest: RoutingManifest,
  req: GeneratedRequest,
  makeMiddleware?: () => { module: Record<string, unknown>; callCount: () => number },
) {
  const mw1 = makeMiddleware?.();
  const mw2 = makeMiddleware?.();

  // Construct Phase 2 wire headers
  const p2Headers: HeaderValue[] = [
    { key: ":path", value: req.rawPath },
    { key: ":method", value: req.method },
    { key: ":scheme", value: req.scheme },
    { key: ":authority", value: req.authority },
    { key: "host", value: req.authority },
    ...req.headers.map(([key, value]) => ({ key, value })),
  ];

  // Phase 1 inputs mirror pool-server/index.ts + server.ts trust boundary + Node HTTP parser coalescing
  const p1Headers = new Headers();
  p1Headers.set("host", req.authority);
  for (const [k, v] of req.headers) {
    const lower = k.toLowerCase();
    if (POOL_STRIPPED_HEADERS.has(lower)) continue;
    if (lower === "cookie") {
      const prev = p1Headers.get("cookie");
      p1Headers.set("cookie", prev ? `${prev}; ${v}` : v);
    } else if (NODE_SINGLETON_REQUEST_HEADERS.has(lower)) {
      if (!p1Headers.has(lower)) p1Headers.set(lower, v);
    } else {
      p1Headers.append(lower, v);
    }
  }
  const xfp = p1Headers.get("x-forwarded-proto") ?? undefined;
  const effectiveScheme = (xfp ? parseForwardedProtocol(xfp) : undefined) ?? req.scheme;
  const p1Url = parseRequestUrl(req.rawPath, req.authority);
  if (effectiveScheme !== "http") p1Url.protocol = `${effectiveScheme}:`;

  const resolver = createLocalResolver(
    manifest,
    mw1?.module ?? null,
    null,
    null,
    manifest.middleware?.matchers,
  );
  const p1Raw = await resolver.resolve(
    p1Url,
    p1Headers,
    req.method,
    new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
  );
  const p2Raw = await createRequestHandler(manifest, mw2?.module ?? null)(p2Headers);

  return {
    phase1: await normalizePhase1(p1Raw, p1Url.origin, manifest),
    phase2: normalizePhase2(p2Raw, req.method),
    mwCalls1: mw1?.callCount() ?? 0,
    mwCalls2: mw2?.callCount() ?? 0,
    p1Raw,
    p2Raw,
  };
}

// --- Arbitraries -------------------------------------------------------------

const safeSegmentArb = fc.oneof(
  fc.constantFrom(
    "about",
    "blog",
    "pinned",
    "docs",
    "api",
    "items",
    "echo",
    "old-blog",
    "ext-redir",
    "bf-rewrite",
    "bf-redir",
    "mw-header-target",
    "alias",
    "encoded-alias",
    "proxy-ext",
    "legacy",
    "headers",
    "gated-cookie",
    "gated-header",
    "private",
    "en",
    "fr",
    "nl-NL",
    "go-about",
    "hello%20world",
    "100%25",
    "a%2Fb",
    "a%252Fb",
    "caf%C3%A9",
    "UPPER",
    "Blog",
    "ALIAS",
  ),
  fc.stringMatching(/^[a-zA-Z0-9._-]{1,10}$/),
);

const pathArb = fc.oneof(
  fc.constantFrom(
    "/",
    "/about",
    "/blog/pinned",
    "/blog/post-1",
    "/blog/post-1.rsc",
    "/blog/post-1.segments/_tree.segment.rsc",
    "/docs",
    "/docs/a/b",
    "/docs/a%2Fb/c",
    "/old-blog/hello",
    "/ext-redir/hello",
    "/bf-rewrite/hello",
    "/BF-REWRITE/pinned",
    "/bf-redir/hello",
    "/mw-header-target",
    "/alias",
    "/alias/x/y",
    "/ALIAS/a%2Fb/c",
    "/encoded-alias",
    "/proxy-ext/42",
    "/legacy/one/two",
    "/headers/test",
    "/gated-cookie",
    "/gated-header",
    "/private",
    "/bad%ZZpath",
    "/bad%2",
    "//double//slash",
    "/blog//extra",
    `/_next/data/${BUILD_ID}/about.json`,
    `/_next/data/${BUILD_ID}/index.json`,
    `/_next/data/${BUILD_ID}/blog/pinned.json`,
  ),
  fc
    .array(safeSegmentArb, { minLength: 1, maxLength: 3 })
    .chain((segs) => fc.boolean().map((trailing) => "/" + segs.join("/") + (trailing ? "/" : ""))),
);

const queryKeyArb = fc.constantFrom("q", "slug", "tag", "dup", "item", "foo", "_rsc", "stage");
const queryValArb = fc.oneof(
  fc.constantFrom("", "1", "a", "hello%20world", "a%2Fb", "caf%C3%A9"),
  fc.stringMatching(/^[a-zA-Z0-9._-]{0,8}$/),
);
const queryStringArb = fc.oneof(
  fc.constant(""),
  fc
    .array(fc.tuple(queryKeyArb, queryValArb), { minLength: 1, maxLength: 4 })
    .map((pairs) => "?" + pairs.map(([k, v]) => `${k}=${v}`).join("&")),
);

const requestHeadersArb = fc.array(
  fc.oneof(
    fc.tuple(
      fc.constant("cookie"),
      fc.constantFrom(
        "beta=1",
        "beta=0",
        "session=abc; beta=1",
        "NEXT_LOCALE=fr",
        "NEXT_LOCALE=nl-NL",
        "flag; beta=1",
      ),
    ),
    fc.tuple(fc.constant("x-go-away"), fc.constantFrom("1", "yes", "")),
    fc.tuple(fc.constant("x-skip-mw"), fc.constantFrom("yes", "no")),
    fc.tuple(fc.constant("x-custom"), fc.stringMatching(/^[a-zA-Z0-9._-]{0,12}$/)),
    fc.tuple(fc.constant("authorization"), fc.constantFrom("Bearer a", "Bearer b")),
    fc.tuple(
      fc.constant("accept-language"),
      fc.constantFrom("fr,en;q=0.8", "nl-NL", "en-US", "de"),
    ),
    fc.tuple(fc.constant("rsc"), fc.constantFrom("1", "0")),
    fc.tuple(fc.constant("next-router-prefetch"), fc.constantFrom("1", "2")),
    fc.tuple(fc.constant("next-router-segment-prefetch"), fc.constant("/_tree")),
    fc.tuple(fc.constant("x-nextjs-data"), fc.constant("1")),
    fc.tuple(fc.constant("x-user-id"), fc.constant("client-spoof")),
    fc.tuple(fc.constant("x-output-id"), fc.constant("/spoofed")),
    fc.tuple(fc.constant("x-mw-evaluated"), fc.constant("ran")),
    fc.tuple(fc.constant("x-middleware-set-cookie"), fc.constant("evil=1")),
  ),
  { maxLength: 5 },
);

// --- Differential Property Suites --------------------------------------------

describe("Differential routing fuzzing: local resolver (Phase 1) vs ext_proc handler (Phase 2) on real @next/routing", () => {
  const standardManifest = buildStandardManifest();

  it.prop(
    [
      pathArb,
      queryStringArb,
      fc.constantFrom("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"),
      fc.constantFrom<"http" | "https">("http", "https"),
      requestHeadersArb,
    ],
    {
      numRuns: 150,
      examples: [
        ["/old-blog/hello", "?foo=1", "GET", "http", []],
        ["/bf-rewrite/pinned", "?x=1", "GET", "http", [["rsc", "1"]]],
        ["/bf-redir/hello", "?foo=1", "GET", "http", []],
        ["/alias/a%2Fb/c", "", "GET", "http", []],
        ["/encoded-alias", "", "GET", "http", []],
        ["/proxy-ext/42", "?k=v", "POST", "https", []],
        ["/bad%ZZpath", "", "GET", "http", []],
      ],
    },
  )(
    "standard manifest without middleware: both tiers produce identical verdicts across random paths, encodings, queries, headers, and methods",
    async (pathname, query, method, scheme, headers) => {
      const { phase1, phase2 } = await runBothTiers(standardManifest, {
        rawPath: pathname + query,
        method,
        scheme,
        authority: "app.example.com",
        headers,
      });

      expect(phase2.kind).toBe(phase1.kind);
      expect(phase2.status).toBe(phase1.status);
      expect(phase2.location).toBe(phase1.location);
      expect(phase2.pool).toBe(phase1.pool);
      expect(phase2.outputId).toBe(phase1.outputId);
      expect(phase2.invokePath).toBe(phase1.invokePath);
      expect(phase2.invocationQuery).toEqual(phase1.invocationQuery);
      expect(phase2.routeMatches).toEqual(phase1.routeMatches);
      expect(phase2.externalRewriteUrl).toBe(phase1.externalRewriteUrl);
      expect(phase2.customHeaders).toEqual(phase1.customHeaders);
      expect(phase2.setCookies).toEqual(phase1.setCookies);
    },
  );

  it.prop(
    [
      fc.array(fc.stringMatching(/^[a-z0-9_-]{1,8}$/), { minLength: 1, maxLength: 3 }),
      queryStringArb,
      fc.constantFrom<"http" | "https">("http", "https"),
    ],
    {
      numRuns: 30,
      examples: [[["double", "slash"], "?a=1", "http"]],
    },
  )(
    "slash-collapse 308 redirect from prepareRequest includes Refresh header on both tiers",
    async (segments, query, scheme) => {
      const rawPath = "//" + segments.join("//") + query;
      const { phase1, phase2 } = await runBothTiers(standardManifest, {
        rawPath,
        method: "GET",
        scheme,
        authority: "app.example.com",
        headers: [],
      });

      expect(phase1.kind).toBe("redirect");
      expect(phase2.kind).toBe("redirect");
      expect(phase2.status).toBe(308);
      expect(phase2.location).toBe(phase1.location);
      expect(phase2.refresh).toBe(phase1.refresh);
    },
  );

  it.prop(
    [
      fc.constantFrom("hello", "pinned", "a%20b", "post-42"),
      queryStringArb,
      fc.constantFrom<"http" | "https">("http", "https"),
    ],
    {
      numRuns: 30,
      examples: [["hello", "?q=1", "http"]],
    },
  )(
    "same-origin full-URL config rewrite resolves identically on both tiers and mints a valid dispatch proof",
    async (slug, query, scheme) => {
      const manifest = buildStandardManifest({
        routeGraph: {
          ...standardManifest.routeGraph,
          afterFiles: [
            ...standardManifest.routeGraph.afterFiles,
            {
              sourceRegex: "^/same-origin-full/([^/]+)$",
              destination: `${scheme}://app.example.com/blog/$1?rewritten=1`,
            },
          ],
        },
      });
      const prevSecret = process.env.INTERNAL_HEADER_SECRET;
      process.env.INTERNAL_HEADER_SECRET = "test-dispatch-secret-for-same-deployment-rewrite";
      try {
        const rawPath = `/same-origin-full/${slug}${query}`;
        const { phase1, phase2, p2Raw } = await runBothTiers(manifest, {
          rawPath,
          method: "GET",
          scheme,
          authority: "app.example.com",
          headers: scheme === "https" ? [["x-forwarded-proto", "https"]] : [],
        });

        expect(phase2.kind).toBe(phase1.kind);
        expect(phase2.pool).toBe(phase1.pool);
        expect(phase2.outputId).toBe(phase1.outputId);
        expect(phase2.invokePath).toBe(phase1.invokePath);
        expect(phase2.externalRewriteUrl).toBe(phase1.externalRewriteUrl);

        // Verify the minted dispatch proof validates against the ORIGINAL wire target & host.
        const mutations = p2Raw.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
        const nodeHeaders: Record<string, string | undefined> = {
          host: "app.example.com",
          ...(scheme === "https" ? { "x-forwarded-proto": "https" } : {}),
        };
        for (const m of mutations) {
          nodeHeaders[m.header.key.toLowerCase()] = m.header.value ?? "";
        }
        const proof = nodeHeaders[INTERNAL_DISPATCH_PROOF_HEADER];
        expect(proof).toBeDefined();
        const verdict = verifyDispatchProof(
          process.env.INTERNAL_HEADER_SECRET,
          {
            method: "GET",
            target: rawPath,
            headers: nodeHeaders,
            proofHeaderNames: buildProofHeaderNames(manifest),
          },
          proof!,
        );
        expect(verdict.trusted).toBe(true);
      } finally {
        if (prevSecret === undefined) delete process.env.INTERNAL_HEADER_SECRET;
        else process.env.INTERNAL_HEADER_SECRET = prevSecret;
      }
    },
  );

  it.prop(
    [
      fc.constantFrom("hello", "pinned"),
      fc.constantFrom<[string, string]>(
        ["localhost:3000", "127.0.0.1:3000"],
        ["127.0.0.1:3000", "localhost:3000"],
      ),
      queryStringArb,
    ],
    {
      numRuns: 20,
      examples: [["hello", ["localhost:3000", "127.0.0.1:3000"], ""]],
    },
  )(
    "loopback-alias middleware rewrite resolves identically on both tiers",
    async (slug, [reqAuth, rwAuth], query) => {
      const manifest = buildStandardManifest({
        middleware: { filePath: "middleware.js" },
      });
      const { phase1, phase2 } = await runBothTiers(
        manifest,
        {
          rawPath: `/about${query}`,
          method: "GET",
          scheme: "http",
          authority: reqAuth,
          headers: [],
        },
        () => {
          let calls = 0;
          return {
            module: {
              default: {
                handler: async () => {
                  calls++;
                  return new Response(null, {
                    status: 200,
                    headers: { "x-middleware-rewrite": `http://${rwAuth}/blog/${slug}` },
                  });
                },
              },
            },
            callCount: () => calls,
          };
        },
      );

      expect(phase2.kind).toBe(phase1.kind);
      expect(phase2.pool).toBe(phase1.pool);
      expect(phase2.outputId).toBe(phase1.outputId);
      expect(phase2.invokePath).toBe(phase1.invokePath);
      expect(phase2.externalRewriteUrl).toBe(phase1.externalRewriteUrl);
    },
  );

  const mwModeArb = fc.constantFrom<
    | "next"
    | "next-with-headers"
    | "next-override-req-headers"
    | "next-clear-req-headers"
    | "redirect-relative"
    | "redirect-protocol-relative"
    | "redirect-external"
    | "rewrite-same-origin-route"
    | "rewrite-same-origin-status"
    | "rewrite-same-origin-unmatched"
    | "rewrite-external"
    | "direct-response"
    | "throw"
  >(
    "next",
    "next-with-headers",
    "next-override-req-headers",
    "next-clear-req-headers",
    "redirect-relative",
    "redirect-protocol-relative",
    "redirect-external",
    "rewrite-same-origin-route",
    "rewrite-same-origin-status",
    "rewrite-same-origin-unmatched",
    "rewrite-external",
    "direct-response",
    "throw",
  );

  const manifestWithMiddleware = buildStandardManifest({
    middleware: {
      filePath: "middleware.js",
      matchers: [
        {
          regexp: "^/(?!_next/static|favicon\\.ico).*$",
          missing: [{ type: "header", key: "x-skip-mw", value: "yes" }],
        },
      ],
    },
  });

  function makeMiddlewareFactory(mode: typeof mwModeArb extends fc.Arbitrary<infer T> ? T : never) {
    return () => {
      let calls = 0;
      const handler = async (request: Request) => {
        calls++;
        const origin = new URL(request.url).origin;
        switch (mode) {
          case "next":
            return new Response(null, { status: 200, headers: { "x-middleware-next": "1" } });
          case "next-with-headers": {
            const h = new Headers({
              "x-middleware-next": "1",
              "x-mw-ran": "yes",
              "x-overlap": "mw",
            });
            h.append("set-cookie", "a=1; Path=/");
            h.append("set-cookie", "b=2; Path=/; HttpOnly");
            return new Response(null, { status: 200, headers: h });
          }
          case "next-override-req-headers": {
            const h = new Headers({
              "x-middleware-next": "1",
              "x-middleware-override-headers": "host,x-auth-user",
              "x-middleware-request-host": "app.example.com",
              "x-middleware-request-x-auth-user": "alice",
            });
            return new Response(null, { status: 200, headers: h });
          }
          case "next-clear-req-headers":
            return new Response(null, {
              status: 200,
              headers: {
                "x-middleware-next": "1",
                "x-middleware-override-headers": "",
              },
            });
          case "redirect-relative": {
            const h = new Headers({ location: "/private?from=mw", "x-mw-redir": "1" });
            h.append("set-cookie", "redir=1; Path=/");
            return new Response(null, { status: 307, headers: h });
          }
          case "redirect-protocol-relative":
            return new Response(null, {
              status: 307,
              headers: { location: `${origin}//evil.example/pwn` },
            });
          case "redirect-external":
            return new Response(null, {
              status: 302,
              headers: { location: "https://auth.example/login" },
            });
          case "rewrite-same-origin-route":
            return new Response(null, {
              status: 200,
              headers: {
                "x-middleware-rewrite": `${origin}/blog/rewritten-by-mw?mw=1`,
                "x-mw-rw": "1",
              },
            });
          case "rewrite-same-origin-status":
            return new Response(null, {
              status: 403,
              headers: {
                "x-middleware-rewrite": `${origin}/private`,
              },
            });
          case "rewrite-same-origin-unmatched":
            return new Response(null, {
              status: 200,
              headers: {
                "x-middleware-rewrite": `${origin}/bf-rewrite/from-mw?from=mw`,
              },
            });
          case "rewrite-external":
            return new Response(null, {
              status: 200,
              headers: {
                "x-middleware-rewrite": "https://partner.example/proxied?via=mw",
                "x-mw-ext": "1",
              },
            });
          case "direct-response": {
            const h = new Headers({ "x-direct": "mw", "x-overlap": "mw" });
            h.append("set-cookie", "direct=1; Path=/");
            return new Response("hello-from-mw", { status: 201, headers: h });
          }
          case "throw":
            throw new Error("boom in middleware");
        }
      };
      return {
        module: { default: { handler } },
        callCount: () => calls,
      };
    };
  }

  it.prop(
    [
      pathArb,
      queryStringArb,
      fc.constantFrom("GET", "HEAD", "POST", "PUT"),
      fc.constantFrom<"http" | "https">("http", "https"),
      requestHeadersArb,
      mwModeArb,
    ],
    {
      numRuns: 150,
      examples: [
        ["/about", "?a=1", "GET", "http", [], "rewrite-same-origin-route"],
        ["/about", "", "GET", "http", [], "rewrite-same-origin-unmatched"],
        ["/mw-header-target", "", "GET", "http", [], "next-override-req-headers"],
        ["/about", "", "GET", "http", [], "redirect-protocol-relative"],
        ["/about", "", "GET", "http", [], "rewrite-external"],
        ["/headers/x", "", "GET", "http", [], "direct-response"],
        ["/about", "", "POST", "http", [], "next"],
        ["/about", "", "GET", "http", [], "throw"],
      ],
    },
  )(
    "manifest with middleware and matchers: both tiers agree on middleware execution, verdict, headers, and pool handoff",
    async (pathname, query, method, scheme, headers, mwMode) => {
      const { phase1, phase2, mwCalls1, mwCalls2 } = await runBothTiers(
        manifestWithMiddleware,
        {
          rawPath: pathname + query,
          method,
          scheme,
          authority: "app.example.com",
          headers,
        },
        makeMiddlewareFactory(mwMode),
      );

      // Non-GET/HEAD with middleware: Phase 2 deliberately hands off to pool (except pre-routing 400/308).
      if (method !== "GET" && method !== "HEAD" && phase2.kind === "pool-handoff") {
        expect(mwCalls2).toBe(0);
        return;
      }

      // Middleware execution count must match (0 if skipped/pre-empted, 1 if matched).
      expect(mwCalls2).toBe(mwCalls1);
      expect(phase2.kind).toBe(phase1.kind);
      expect(phase2.status).toBe(phase1.status);
      expect(phase2.location).toBe(phase1.location);
      expect(phase2.pool).toBe(phase1.pool);
      expect(phase2.outputId).toBe(phase1.outputId);
      expect(phase2.invokePath).toBe(phase1.invokePath);
      expect(phase2.invocationQuery).toEqual(phase1.invocationQuery);
      expect(phase2.routeMatches).toEqual(phase1.routeMatches);
      expect(phase2.responseStatus).toBe(phase1.responseStatus);
      expect(phase2.externalRewriteUrl).toBe(phase1.externalRewriteUrl);
      expect(phase2.customHeaders).toEqual(phase1.customHeaders);
      expect(phase2.setCookies).toEqual(phase1.setCookies);
      expect(phase2.mwRequestHeaders).toEqual(phase1.mwRequestHeaders);
      if (phase1.kind === "middleware-response" && method !== "HEAD") {
        expect(phase2.bodyText).toBe(phase1.bodyText);
      }
    },
  );

  it.prop(
    [
      fc.constantFrom("", "/app"),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom(
        "/",
        "/about",
        "/about/",
        "/en",
        "/en/",
        "/en/about",
        "/fr",
        "/fr/about",
        "/nl-NL",
        "/nl-NL/about",
        "/go-about",
        "/fr/go-about",
        "/app",
        "/app/",
        "/app/about",
        "/app/en",
        "/app/fr/about",
        "/app/go-about",
        "/app/blog/hello",
        "/unknown/path",
      ),
      queryStringArb,
      fc.constantFrom("GET", "HEAD"),
      requestHeadersArb,
    ],
    {
      numRuns: 100,
      examples: [
        ["", false, true, "/", "?q=1", "GET", [["accept-language", "fr,en;q=0.8"]]],
        ["", true, true, "/about", "?foo=1", "GET", []],
        ["/app", false, true, "/app/go-about", "?foo=1", "GET", []],
      ],
    },
  )(
    "i18n + basePath + trailingSlash manifest: both tiers agree on locale routing, redirects, retries, and middleware execution",
    async (basePath, trailingSlash, withMiddleware, pathname, query, method, headers) => {
      const manifest = buildI18nBasePathManifest(basePath, trailingSlash, withMiddleware);
      const { phase1, phase2, mwCalls1, mwCalls2 } = await runBothTiers(
        manifest,
        {
          rawPath: pathname + query,
          method,
          scheme: "http",
          authority: "app.example.com",
          headers,
        },
        withMiddleware ? makeMiddlewareFactory("next-override-req-headers") : undefined,
      );

      expect(mwCalls2).toBe(mwCalls1);
      expect(phase2.kind).toBe(phase1.kind);
      expect(phase2.status).toBe(phase1.status);
      expect(phase2.location).toBe(phase1.location);
      expect(phase2.pool).toBe(phase1.pool);
      expect(phase2.outputId).toBe(phase1.outputId);
      expect(phase2.invokePath).toBe(phase1.invokePath);
      expect(phase2.invocationQuery).toEqual(phase1.invocationQuery);
      expect(phase2.customHeaders).toEqual(phase1.customHeaders);
      expect(phase2.mwRequestHeaders).toEqual(phase1.mwRequestHeaders);
    },
  );
});
