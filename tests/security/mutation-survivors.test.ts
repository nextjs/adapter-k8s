// Follow-up Track D: Targeted regression tests killing non-equivalent AST mutation
// survivors discovered across the four security-critical modules:
//   - src/pool-server/ssrf.ts
//   - src/routing-common.ts
//   - src/pool-server/websocket-upgrade.ts
//   - src/composition-plan/parse.ts
import { createServer, type IncomingMessage } from "node:http";
import { Duplex, PassThrough } from "node:stream";
import dns from "node:dns/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyIpAddress,
  createPinnedLookup,
  PUBLIC_ONLY_POLICY,
  stripIpv6Brackets,
  validateExternalRewriteTarget,
} from "../../src/pool-server/ssrf.js";
import {
  assertValidRoutingManifest,
  coalesceWireHeaderBytes,
  computeDispatchProof,
  conditionRegex,
  dispatchProofInputsFromRequest,
  EDGE_STRIPPED_REQUEST_HEADERS,
  filterInternalQuery,
  hydratePreviewModeConditions,
  INTERNAL_DISPATCH_HEADERS,
  lookupPool,
  matcherProofHeaderNames,
  matchesMiddleware,
  middlewareMayCoverPath,
  MW_EVALUATED_TRUSTED,
  normalizeMatchedPathname,
  parseRequestUrl,
  preferConcreteOutput,
  prepareRequest,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  PREVIEW_MODE_ID_PLACEHOLDER,
  resolveRscOutput,
  routeGraphUsesPreviewPlaceholder,
  rscProofHeaderNames,
  sanitizeRouteMatches,
  unsafeConditionPattern,
  unsafeSourceRegexPattern,
  UNTRUSTED_NEXT_REQUEST_HEADERS,
  verifyDispatchProof,
  type MiddlewareMatcher,
} from "../../src/routing-common.js";
import { handleWebSocketUpgrade } from "../../src/pool-server/websocket-upgrade.js";
import { parseCompositionPlan } from "../../src/composition-plan/parse.js";

afterEach(() => {
  vi.restoreAllMocks();
});

// =============================================================================
// 1. src/pool-server/ssrf.ts
// =============================================================================
describe("Track D: ssrf.ts AST mutation survivor kills", () => {
  it("stripIpv6Brackets requires BOTH leading '[' and trailing ']' (rejects unbalanced brackets)", () => {
    expect(stripIpv6Brackets("[::1")).toBe("[::1");
    expect(stripIpv6Brackets("::1]")).toBe("::1]");
    // With && -> ||, "[2000::1x" would slice to "2000::1" and classify as public.
    expect(stripIpv6Brackets("[2000::1x")).toBe("[2000::1x");
    expect(classifyIpAddress("[2000::1x")).toBe("reserved");
    expect(classifyIpAddress("x8.8.8.8]")).toBe("reserved");
  });

  it("classifyIPv4 does not over-block public IPs sharing octets with TEST-NET / 6to4 ranges", () => {
    for (const ip of [
      "8.8.2.1",
      "8.8.99.1",
      "8.8.100.1",
      "8.8.113.1",
      "1.0.113.1",
      "203.1.113.1",
    ]) {
      expect(classifyIpAddress(ip), ip).toBe("public");
    }
  });

  it("parseIPv6 strips zone identifiers so scoped IPv6 addresses retain their true category", () => {
    expect(classifyIpAddress("fe80::1%eth0")).toBe("linkLocal");
    expect(classifyIpAddress("fc00::1%eth0")).toBe("private");
    expect(classifyIpAddress("fd00:ec2::254%eth0")).toBe("metadata");
    expect(classifyIpAddress("2606:2800:220:1::1%eth0")).toBe("public");
  });

  it("classifyIPv6 classifies deprecated IPv4-compatible ::a.b.c.d addresses via IPv4 rules", () => {
    expect(classifyIpAddress("::8.8.8.8")).toBe("public");
    expect(classifyIpAddress("::169.254.169.254")).toBe("metadata");
    expect(classifyIpAddress("::10.0.0.0")).toBe("private"); // g[6] !== 0, g[7] === 0
    expect(classifyIpAddress("::0.0.0.2")).toBe("unspecified"); // g[6] === 0, g[7] !== 0
    expect(classifyIpAddress("::127.0.0.1")).toBe("loopback");
  });

  it("classifyIPv6 local-use NAT64 check does not misclassify global unicast sharing words 1 or 2", () => {
    expect(classifyIpAddress("2000:ff9b:1::1")).toBe("public");
    expect(classifyIpAddress("2000:0:1::1")).toBe("public");
    expect(classifyIpAddress("2000:ff9b::1")).toBe("public");
  });

  it("validateExternalRewriteTarget rejects an empty bare hostname", () => {
    const emptyHostUrl = {
      protocol: "http:",
      username: "",
      password: "",
      hostname: "",
    } as URL;
    const emptyBracketsUrl = {
      protocol: "http:",
      username: "",
      password: "",
      hostname: "[]",
    } as URL;
    expect(validateExternalRewriteTarget(emptyHostUrl)).toEqual({
      ok: false,
      reason: "empty external rewrite hostname",
    });
    expect(validateExternalRewriteTarget(emptyBracketsUrl)).toEqual({
      ok: false,
      reason: "empty external rewrite hostname",
    });
  });

  it("createPinnedLookup evaluates IP literals directly without invoking dns.lookup", async () => {
    const spy = vi.spyOn(dns, "lookup").mockRejectedValue(new Error("DNS must not be called"));
    const lookup = createPinnedLookup(PUBLIC_ONLY_POLICY);

    const ok = await new Promise((resolve, reject) =>
      lookup("93.184.216.34", {}, (err, addr, family) =>
        err ? reject(err) : resolve({ addr, family }),
      ),
    );
    expect(ok).toEqual({ addr: "93.184.216.34", family: 4 });

    await expect(
      new Promise((resolve, reject) =>
        lookup("[::1]", {}, (err, addr) => (err ? reject(err) : resolve(addr))),
      ),
    ).rejects.toMatchObject({ code: "EAI_FAIL" });

    expect(spy).not.toHaveBeenCalled();
  });
});

// =============================================================================
// 2. src/routing-common.ts
// =============================================================================
describe("Track D: routing-common.ts AST mutation survivor kills", () => {
  const SECRET = "track-d-dispatch-secret";
  const NOW = 1_800_000_000_000;

  it("pins literal security header lists and verifies each dispatch/context/revalidate header is proof-bound", () => {
    const expectedDispatch = [
      "x-output-id",
      "x-matched-pathname",
      "x-route-matches",
      "x-upstream-pool",
      "x-nextjs-ppr",
      "x-resolved-headers",
      "x-mw-response-status",
      "x-mw-evaluated",
      "x-invoke-path",
      "x-invoke-query",
      "x-external-rewrite-url",
      "x-adapter-k8s-execution-deadline",
      "x-mw-request-headers",
    ];
    expect([...INTERNAL_DISPATCH_HEADERS]).toEqual(expect.arrayContaining(expectedDispatch));

    const expectedUntrusted = [
      "x-middleware-rewrite",
      "x-middleware-redirect",
      "x-middleware-set-cookie",
      "x-middleware-skip",
      "x-middleware-override-headers",
      "x-middleware-next",
      "x-now-route-matches",
      "x-matched-path",
      "x-nextjs-data",
      "next-resume",
      "x-next-resume-state-length",
    ];
    expect([...UNTRUSTED_NEXT_REQUEST_HEADERS]).toEqual(expect.arrayContaining(expectedUntrusted));

    const expectedRevalidate = ["x-prerender-revalidate", "x-prerender-revalidate-if-generated"];
    expect([...PRERENDER_REVALIDATE_REQUEST_HEADERS]).toEqual(
      expect.arrayContaining(expectedRevalidate),
    );
    for (const h of [...expectedDispatch, ...expectedUntrusted, ...expectedRevalidate]) {
      expect(EDGE_STRIPPED_REQUEST_HEADERS).toContain(h);
    }

    expect([...MW_EVALUATED_TRUSTED].sort()).toEqual(["none", "ran", "skip-nomatch"]);

    // Tampering any individual dispatch, context, or revalidate header must break the proof.
    const baseHeaders = { host: "example.com" };
    const baseReq = { method: "GET", target: "/page", headers: baseHeaders };
    const proof = computeDispatchProof(
      SECRET,
      dispatchProofInputsFromRequest(baseReq, { issuedAtMs: NOW }),
    );
    for (const header of [
      ...expectedDispatch,
      "x-forwarded-proto",
      "x-forwarded-host",
      ...expectedRevalidate,
    ]) {
      expect(
        verifyDispatchProof(
          SECRET,
          { ...baseReq, headers: { ...baseHeaders, [header]: "tampered" } },
          proof,
          { nowMs: NOW },
        ),
        `tampering ${header}`,
      ).toEqual({ trusted: false, reason: "mismatch" });
    }
  });

  it("excludes internal/revalidate/secret headers from matcherProofHeaderNames and empty names from rscProofHeaderNames", () => {
    const matchers: MiddlewareMatcher[] = [
      {
        regexp: "^/p$",
        has: [
          { type: "header", key: "x-internal-secret" },
          { type: "header", key: "x-prerender-revalidate" },
          { type: "header", key: "x-prerender-revalidate-if-generated" },
          { type: "header", key: "x-allowed-custom" },
        ],
      },
    ];
    expect(matcherProofHeaderNames(matchers)).toEqual(["x-allowed-custom"]);
    expect(rscProofHeaderNames({ header: "", prefetchSegmentHeader: "", suffix: ".rsc" })).toEqual(
      [],
    );
  });

  it("coalesceWireHeaderBytes keeps FIRST value for every Node singleton request header", () => {
    const singletons = [
      "age",
      "authorization",
      "content-length",
      "content-type",
      "etag",
      "expires",
      "from",
      "host",
      "if-modified-since",
      "if-unmodified-since",
      "last-modified",
      "location",
      "max-forwards",
      "proxy-authorization",
      "referer",
      "retry-after",
      "server",
      "user-agent",
    ];
    for (const name of singletons) {
      const coalesced = coalesceWireHeaderBytes(name, [Buffer.from("A"), Buffer.from("B")]);
      expect(coalesced?.toString("latin1"), name).toBe("A");
    }
    expect(
      coalesceWireHeaderBytes("x-multi", [Buffer.from("A"), Buffer.from("B")])?.toString("latin1"),
    ).toBe("A, B");
  });

  it("hydratePreviewModeConditions returns items unchanged when previewModeId is absent and detects all 6 route phases", () => {
    const raw: MiddlewareMatcher[] = [
      {
        regexp: "^/p$",
        has: [{ type: "cookie", key: "__prerender_bypass", value: PREVIEW_MODE_ID_PLACEHOLDER }],
      },
    ];
    expect(hydratePreviewModeConditions(raw, undefined)).toBe(raw);
    expect(hydratePreviewModeConditions(raw, "")).toBe(raw);

    for (const phase of [
      "beforeMiddleware",
      "beforeFiles",
      "afterFiles",
      "dynamicRoutes",
      "onMatch",
      "fallback",
    ]) {
      expect(
        routeGraphUsesPreviewPlaceholder({
          [phase]: [{ has: [{ type: "cookie", key: "k", value: PREVIEW_MODE_ID_PLACEHOLDER }] }],
        }),
        phase,
      ).toBe(true);
    }
  });

  it("conditionPresent handles missing query key, missing Cookie header, quoted cookies, and unsafe-regex literal fallback", () => {
    // Missing query key must not coerce undefined to "undefined"; positive query key must match
    expect(
      matchesMiddleware(
        [{ regexp: "^/p$", has: [{ type: "query" }] }],
        new URL("http://ex.com/p?undefined=1"),
        new Headers(),
      ),
    ).toBe(false);
    expect(
      matchesMiddleware(
        [{ regexp: "^/p$", has: [{ type: "query", key: "k", value: "v" }] }],
        new URL("http://ex.com/p?k=v"),
        new Headers(),
      ),
    ).toBe(true);

    // Cookie condition with absent Cookie header returns false without throwing
    expect(
      matchesMiddleware(
        [{ regexp: "^/p$", has: [{ type: "cookie", key: "session" }] }],
        new URL("http://ex.com/p"),
        new Headers(),
      ),
    ).toBe(false);

    // Quoted cookie value strips matching quotes only when BOTH ends are '"'
    expect(
      matchesMiddleware(
        [{ regexp: "^/p$", has: [{ type: "cookie", key: "session", value: "secret" }] }],
        new URL("http://ex.com/p"),
        new Headers({ cookie: 'session="secret"' }),
      ),
    ).toBe(true);
    expect(
      matchesMiddleware(
        [{ regexp: "^/p$", has: [{ type: "cookie", key: "session", value: '"secret' }] }],
        new URL("http://ex.com/p"),
        new Headers({ cookie: 'session="secret' }),
      ),
    ).toBe(true);
    expect(
      matchesMiddleware(
        [{ regexp: "^/p$", has: [{ type: "cookie", key: "session", value: "secret" }] }],
        new URL("http://ex.com/p"),
        new Headers({ cookie: 'session="secret' }),
      ),
    ).toBe(false);

    // Unsafe condition regex degrades to exact literal match (does not throw or invert)
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(
      matchesMiddleware(
        [{ regexp: "^/p$", has: [{ type: "header", key: "x-val", value: "(a+)+" }] }],
        new URL("http://ex.com/p"),
        new Headers({ "x-val": "(a+)+" }),
      ),
    ).toBe(true);
    expect(
      matchesMiddleware(
        [{ regexp: "^/p$", has: [{ type: "header", key: "x-val", value: "(a+)+" }] }],
        new URL("http://ex.com/p"),
        new Headers({ "x-val": "aaa" }),
      ),
    ).toBe(false);
    warnSpy.mockRestore();
  });

  it("ReDoS guards: quantifiedGroupHazard, unsafeConditionPattern automaton check, and conditionRegex caching/refusal", () => {
    // Character class exit ']' must close character class so subsequent (b+)+ is caught by quantifiedGroupHazard
    expect(unsafeConditionPattern("[a](b+)+")).toMatch(/containing another quantifier/);
    // All nested quantifier shapes report "containing another quantifier"
    for (const pat of [
      "(a+)+",
      "(a*)+",
      "(aa?)+",
      "(a{1,2})+",
      "(a+)*",
      "(a+){2,}",
      "((a+))+",
      "((a*))+",
      "((aa?))+",
      "((a{1,2}))+",
      "((a)+)*",
      "((a)*)+",
      "((a)?)+",
      "((a){1,2})+",
    ]) {
      expect(unsafeConditionPattern(pat), pat).toMatch(/containing another quantifier/);
    }
    // Alternation/closing paren outside groups and non-quantified nested groups must be handled safely
    expect(unsafeConditionPattern("foo|bar")).toBeNull();
    expect(unsafeConditionPattern("(?:ab)+")).toBeNull();
    expect(unsafeConditionPattern("([a|])+")).toBeNull();
    expect(unsafeConditionPattern("((a)b)+")).toBeNull();
    expect(unsafeConditionPattern("a)+")).not.toBeNull();
    // Named backreference returns dedicated error message
    expect(unsafeConditionPattern("(?<g>a)\\k<g>")).toMatch(/named backreferences/i);
    // Cross-group backtracking bypasses quantifiedGroupHazard and MUST be caught by redos-detector (!analysis.safe)
    expect(unsafeConditionPattern("a*a*a*a*a*b")).toMatch(/bounded automaton analysis/i);

    // conditionRegex refuses unsafe patterns (returns null) and warns only once via cache
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const uniqueUnsafe = "(b+)+trackd";
    expect(conditionRegex(uniqueUnsafe)).toBeNull();
    expect(conditionRegex(uniqueUnsafe)).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it("unsafeConditionPattern does not strip (?<name>...) inside character classes (prevents superlinear ReDoS bypass)", () => {
    // `[(?<x>]+x+z` and `[a(?<x>b]+x+` contain literal `x` inside the character class,
    // overlapping with `x+`. Using the character-class-aware `stripNamedCaptureGroupsForAnalysis`
    // keeps `x` intact during analysis so `redos-detector` catches the ambiguity, while genuine
    // top-level named captures still analyze cleanly.
    expect(unsafeConditionPattern("[(?<x>]+x+z")).toMatch(/bounded automaton analysis/i);
    expect(unsafeConditionPattern("[a(?<x>b]+x+")).toMatch(/bounded automaton analysis/i);
    expect(unsafeConditionPattern("(?<slug>[a-z]+)")).toBeNull();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(conditionRegex("[(?<x>]+x+z")).toBeNull();
    warnSpy.mockRestore();
  });

  it("unsafeSourceRegexPattern normalizes inline flags, named captures, lookbehinds, and Next boilerplate while blocking ReDoS", () => {
    // Safe inline-flag group, escaped \[ before inline-flag, and char-class containing (?i:
    expect(unsafeSourceRegexPattern("^(?i:/about)$")).toBeNull();
    expect(unsafeSourceRegexPattern("^/\\[(?i:about)$")).toBeNull();
    expect(unsafeSourceRegexPattern("^/[(?i:a]+i+z$")).toMatch(/superlinear/i);
    expect(unsafeSourceRegexPattern("^/[[(?i:a]+i+z$")).toMatch(/superlinear/i);
    // Case-insensitive ReDoS ONLY unsafe when inline `i` flag is propagated
    expect(unsafeSourceRegexPattern("^(?i:(?:a|A)+)x$")).toMatch(/superlinear/i);

    // Safe named capture, escaped \[ before named capture, char-class with (?<x>, and lookbehinds (?<= / (?<!
    expect(unsafeSourceRegexPattern("^/(?<slug>[^/]+)$")).toBeNull();
    expect(unsafeSourceRegexPattern("^/\\[(?<slug>[^/]+)$")).toBeNull();
    expect(unsafeSourceRegexPattern("^/[(?<x>]+x+z$")).toMatch(/superlinear/i);
    expect(unsafeSourceRegexPattern("^/[[(?<x>]+x+z$")).toMatch(/superlinear/i);
    expect(unsafeSourceRegexPattern("^(?<=a)b>c$")).toBeNull();
    expect(unsafeSourceRegexPattern("^(?<!a)b>c$")).toBeNull();
    expect(unsafeSourceRegexPattern("^/(?<unclosed$")).not.toBeNull();

    // Next.js boilerplate normalization branches (including suffix patterns that require stripping to be proven linear)
    expect(
      unsafeSourceRegexPattern(
        String.raw`^(?:\/((?!\.well-known(?:\/.*)?)(?:[^/]+\/)*[^/]+\.\w+))\/$`,
      ),
    ).toBeNull();
    expect(
      unsafeSourceRegexPattern(
        "/_next/static/(?:[^/]+/pages|pages|chunks|immutable|runtime|css|image|media|extra)/.+",
      ),
    ).toBeNull();
    expect(
      unsafeSourceRegexPattern(
        "^/(.+?)(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$",
      ),
    ).toBeNull();
    expect(
      unsafeSourceRegexPattern("^/(.+?)(?:\\.rsc|\\.segments/.+\\.segment\\.rsc)(?:/)?$"),
    ).toBeNull();

    // Named backreference & hitMaxSteps (in addition to hitMaxScore)
    expect(unsafeSourceRegexPattern("^(?<g>a)\\k<g>$")).toMatch(/named backreferences/i);
    expect(unsafeSourceRegexPattern("^/(a|aa)+b$")).toMatch(/superlinear/i);
  });

  it("matchesMiddleware & middlewareMayCoverPath enforce empty catch-all, decoded slashes, i18n exclusions, and uncompilable fail-safe", () => {
    const url = new URL("http://ex.com/public");
    expect(matchesMiddleware([], url, new Headers())).toBe(true);
    expect(
      matchesMiddleware(
        [{ regexp: "^/admin/secret$" }],
        new URL("http://ex.com/admin%2fsecret"),
        new Headers(),
      ),
    ).toBe(true);
    expect(matchesMiddleware([{ regexp: "^/admin$" }], url, new Headers())).toBe(false);

    expect(middlewareMayCoverPath(undefined, url)).toBe(true);
    expect(middlewareMayCoverPath([], url)).toBe(true);
    expect(
      middlewareMayCoverPath(
        [{ regexp: "^/admin/secret$" }],
        new URL("http://ex.com/admin%2fsecret"),
      ),
    ).toBe(true);
    expect(middlewareMayCoverPath([{ regexp: "^/admin$" }], url, { i18n: { locales: [] } })).toBe(
      false,
    );

    // Matcher covering ANY locale-prefixed path must still skip /_next/ and /api/
    const localeCatchAll: MiddlewareMatcher[] = [{ regexp: "^/(?:en|fr)/.*$" }];
    const i18nOpts = { i18n: { locales: ["en", "fr"] } };
    expect(
      middlewareMayCoverPath(localeCatchAll, new URL("http://ex.com/_next/static/a.js"), i18nOpts),
    ).toBe(false);
    expect(
      middlewareMayCoverPath(localeCatchAll, new URL("http://ex.com/api/health"), i18nOpts),
    ).toBe(false);
    // Already locale-prefixed path must not be double-prefixed
    expect(
      middlewareMayCoverPath(
        [{ regexp: "^/fr/en/admin$" }],
        new URL("http://ex.com/en/admin"),
        i18nOpts,
      ),
    ).toBe(false);
    // Root path with and without trailingSlash
    expect(middlewareMayCoverPath([{ regexp: "^/en$" }], new URL("http://ex.com/"), i18nOpts)).toBe(
      true,
    );
    expect(
      middlewareMayCoverPath([{ regexp: "^/en/$" }], new URL("http://ex.com/"), i18nOpts),
    ).toBe(false);
    expect(
      middlewareMayCoverPath([{ regexp: "^/en/$" }], new URL("http://ex.com/"), {
        ...i18nOpts,
        trailingSlash: true,
      }),
    ).toBe(true);
    // Uncompilable matcher fails safe (returns true so CDN does not cache)
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(middlewareMayCoverPath([{ regexp: "[" }], url)).toBe(true);
    warnSpy.mockRestore();
  });

  it("assertValidRoutingManifest rejects malformed shapes at boot", () => {
    const valid = () => ({
      buildId: "b1",
      basePath: "",
      distDir: ".next",
      pathnames: ["/"],
      poolAssignments: { "/": "default" },
      pprRoutes: {},
      routeGraph: {
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
      },
      middleware: { matchers: [{ regexp: Symbol("non-string") }] },
    });
    expect(() => assertValidRoutingManifest(valid(), "test")).not.toThrow();
    for (const bad of [null, "str", []]) {
      expect(() => assertValidRoutingManifest(bad, "test")).toThrow(/JSON object/);
      expect(() =>
        assertValidRoutingManifest({ ...valid(), poolAssignments: bad }, "test"),
      ).toThrow(/`poolAssignments` must be an object/);
      expect(() => assertValidRoutingManifest({ ...valid(), routeGraph: bad }, "test")).toThrow(
        /`routeGraph` must be an object/,
      );
    }
    const missingBucket = valid();
    delete (missingBucket.routeGraph as Record<string, unknown>).beforeFiles;
    expect(() => assertValidRoutingManifest(missingBucket, "test")).toThrow(/is missing/);

    for (const badEntry of [null, "bad"]) {
      const m = valid();
      (m.routeGraph.beforeFiles as unknown[]).push(badEntry);
      expect(() => assertValidRoutingManifest(m, "test")).toThrow(/must be an object/);
    }
  });

  it("lookupPool, preferConcreteOutput, normalizeMatchedPathname, resolveRscOutput, filterInternalQuery, sanitizeRouteMatches, prepareRequest, parseRequestUrl", () => {
    // lookupPool
    expect(lookupPool({ "/a": "pa", "/b": "pb" }, "/a", "/b")).toBe("pa");
    expect(
      lookupPool({ "/about": "p1", "/": "root", default: "def" }, undefined, "/en/about", ["en"]),
    ).toBe("p1");
    expect(
      lookupPool({ "/about": "p1", "/": "root", default: "def" }, undefined, "/en", ["en"]),
    ).toBe("root");
    expect(lookupPool({ "/about": "p1", default: "def" }, undefined, "/de/about", ["en"])).toBe(
      "def",
    );

    // preferConcreteOutput & normalizeMatchedPathname prototype guards
    expect(
      preferConcreteOutput("/about/", "/about", { "/about": "ssr", "/about/": "ssr" }),
    ).toBeUndefined();
    expect(preferConcreteOutput("/x", "toString", { "/x": "ssr" })).toBe("/x");
    expect(normalizeMatchedPathname("constructor/", { "/about": "ssr" })).toBe("constructor/");
    expect(normalizeMatchedPathname("/about", { "/about": "ssr" })).toBe("/about");

    // resolveRscOutput
    const rscConfig = {
      header: "rsc",
      suffix: ".rsc",
      prefetchSegmentHeader: "next-router-segment-prefetch",
      prefetchSegmentDirSuffix: ".segments",
      prefetchSegmentSuffix: ".segment.rsc",
    };
    expect(
      resolveRscOutput("/page", new Headers({ rsc: "1" }), undefined, { "/page.rsc": "p" }),
    ).toBe("/page");
    expect(resolveRscOutput("/page", new Headers(), rscConfig, { "/page.rsc": "p" })).toBe("/page");
    expect(
      resolveRscOutput("/page", new Headers({ rsc: "1" }), rscConfig, { "/page.rsc": "p" }),
    ).toBe("/page.rsc");
    expect(
      resolveRscOutput(
        "/page",
        new Headers({ rsc: "1", "next-router-segment-prefetch": "/_tree" }),
        rscConfig,
        { "/page.segments/_tree.segment.rsc": "p", "/page.rsc": "p" },
      ),
    ).toBe("/page.segments/_tree.segment.rsc");
    expect(
      resolveRscOutput(
        "/page",
        new Headers({ rsc: "1", "next-router-segment-prefetch": "" }),
        rscConfig,
        { "/page.segments/.segment.rsc": "p", "/page.rsc": "p" },
      ),
    ).toBe("/page.rsc");
    // Prototype-key safety on segment and whole-page RSC lookups
    expect(
      resolveRscOutput(
        "",
        new Headers({ rsc: "1", "next-router-segment-prefetch": "toString" }),
        {
          header: "rsc",
          suffix: "toString",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: "",
          prefetchSegmentSuffix: "",
        },
        { "/other": "p" },
      ),
    ).toBe("");

    // filterInternalQuery & sanitizeRouteMatches
    expect(filterInternalQuery(undefined)).toBeUndefined();
    expect(sanitizeRouteMatches({ slug: "hello", opt: "$nxtPopt" })).toEqual({ slug: "hello" });
    expect(sanitizeRouteMatches({})).toEqual({});
    expect(sanitizeRouteMatches({ opt: "$nxtPopt" })).toBeNull();

    // prepareRequest data request trailing slash edge cases
    const rootData = prepareRequest(
      new URL("http://ex.com/_next/data/b1/index.json"),
      new Headers(),
      { basePath: "", buildId: "b1", trailingSlash: true },
    );
    expect(rootData.kind === "ok" && rootData.url.pathname).toBe("/");
    const plainData = prepareRequest(
      new URL("http://ex.com/_next/data/b1/about.json"),
      new Headers(),
      { basePath: "", buildId: "b1", trailingSlash: false },
    );
    expect(plainData.kind === "ok" && plainData.url.pathname).toBe("/about");

    // parseRequestUrl empty Host must throw "malformed Host header" (not generic URL error)
    expect(() => parseRequestUrl("/", "")).toThrow(/malformed Host header/);
  });
});

// =============================================================================
// 3. src/pool-server/websocket-upgrade.ts
// =============================================================================
describe("Track D: websocket-upgrade.ts AST mutation survivor kills", () => {
  function captureSocket() {
    const socket = new PassThrough();
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    return {
      socket,
      text: () => Buffer.concat(chunks).toString("latin1"),
      bodyBytes() {
        const response = Buffer.concat(chunks);
        const boundary = response.indexOf("\r\n\r\n");
        expect(boundary).toBeGreaterThan(0);
        return response.length - boundary - 4;
      },
    };
  }

  function makeReq(
    url = "/ws",
    overrides: Record<string, string | string[] | undefined> = {},
    rawHeadersOverride?: string[],
    distinctOverride?: Record<string, string[]>,
  ): IncomingMessage {
    const headers: Record<string, string | string[] | undefined> = {
      host: "example.com",
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
      ...overrides,
    };
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) delete headers[k];
    }
    const rawHeaders =
      rawHeadersOverride ??
      Object.entries(headers).flatMap(([k, v]) =>
        Array.isArray(v) ? v.flatMap((entry) => [k, entry]) : [k, v!],
      );
    const headersDistinct =
      distinctOverride ??
      Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v!]]),
      );
    return {
      method: "GET",
      httpVersion: "1.1",
      url,
      headers,
      rawHeaders,
      headersDistinct,
      socket: { encrypted: false },
    } as unknown as IncomingMessage;
  }

  function makeDeps(
    options: {
      resolution?: Record<string, unknown>;
      upgradeHandler?: ((...args: any[]) => unknown) | undefined;
      parseWebSocketExtensions?: ((value: string) => unknown) | undefined;
      proofHeaderNames?: readonly string[];
    } = {},
  ) {
    const resolve = vi.fn(
      async () =>
        ({
          kind: "route",
          pool: "default",
          matchedPathname: "/ws",
          routeMatches: {},
          resolvedHeaders: undefined,
          ...options.resolution,
        }) as any,
    );
    const upgradeHandler =
      options.upgradeHandler ?? vi.fn(async () => ({ upgraded: true, statusCode: 101 }));
    return {
      deps: {
        resolve,
        handlerLoader: {
          has: vi.fn(() => true),
          get: vi.fn(() => ({ runtime: "nodejs", type: "APP_ROUTE" })),
          loadUpgrade: vi.fn(async () => upgradeHandler),
        } as any,
        poolName: "default",
        releaseName: "app",
        buildId: "b1",
        webSocketRegistryScope: {},
        ...(options.parseWebSocketExtensions
          ? { parseWebSocketExtensions: options.parseWebSocketExtensions }
          : {}),
        ...(options.proofHeaderNames ? { proofHeaderNames: options.proofHeaderNames } : {}),
      },
      resolve,
      upgradeHandler,
    };
  }

  it("strips EVERY private response header category and CRLF-injected header names/values", async () => {
    const fakeResolvedHeaders = {
      entries: () =>
        [
          ["x-bad\r\nname", "1"],
          ["x-bad-val", "ok\r\nX-Injected: evil"],
          ["x-safe-resolved", "yes"],
        ][Symbol.iterator](),
      getSetCookie: () => [],
    } as unknown as Headers;

    const { deps } = makeDeps({
      resolution: {
        kind: "redirect",
        status: 302,
        url: new URL("http://example.com/login"),
        resolvedHeaders: fakeResolvedHeaders,
      },
    });
    const s1 = captureSocket();
    await handleWebSocketUpgrade(deps, makeReq(), s1.socket, Buffer.alloc(0));
    expect(s1.text()).toContain("x-safe-resolved: yes\r\n");
    expect(s1.text()).not.toContain("X-Injected");
    expect(s1.text()).not.toContain("x-bad");

    const { deps: mwDeps } = makeDeps({
      resolution: {
        kind: "middleware-response",
        response: new Response("denied", {
          status: 403,
          headers: {
            "x-next-cache-tags": "tag1",
            "x-adapter-middle-cache": "hit",
            "x-adapter-asset": "1",
            "x-internal-secret": "s",
            "x-internal-dispatch-proof": "v3.1.-.0",
            "x-output-id": "/ws",
            "x-mw-evaluated": "ran",
            "x-middleware-custom": "1",
            "x-visible": "ok",
          },
        }),
      },
    });
    const s2 = captureSocket();
    await handleWebSocketUpgrade(mwDeps, makeReq(), s2.socket, Buffer.alloc(0));
    const lower = s2.text().toLowerCase();
    expect(lower).toContain("x-visible: ok");
    for (const leaked of [
      "x-next-cache-tags",
      "x-adapter-middle-cache",
      "x-adapter-asset",
      "x-internal-secret",
      "x-internal-dispatch-proof",
      "x-output-id",
      "x-mw-evaluated",
      "x-middleware-custom",
    ]) {
      expect(lower, leaked).not.toContain(leaked);
    }
  });

  it("rawHeaderValues falls back cleanly when rawHeaders is empty", async () => {
    const { deps } = makeDeps();
    const req = makeReq("/ws", {}, []);
    const { socket } = captureSocket();
    expect(await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0))).toBe("accepted-local");
    socket.destroy();
  });

  it("handshake validates wildcard/malformed Host before Origin, Host precedence over version, RFC 6455 key regex, non-origin-form URL, and absent extensions", async () => {
    const extSpy = vi.fn(() => {
      throw new Error("should not be invoked when header is absent");
    });
    const { deps, resolve } = makeDeps({ parseWebSocketExtensions: extSpy });

    // Wildcard Host rejected with 400 Invalid WebSocket Host header
    const sWild = captureSocket();
    await handleWebSocketUpgrade(
      deps,
      makeReq("/ws", { host: "*.example.com" }),
      sWild.socket,
      Buffer.alloc(0),
    );
    expect(sWild.text()).toContain("HTTP/1.1 400");
    expect(sWild.text()).toContain("Invalid WebSocket Host header.");

    // Malformed Host with cross-origin Origin must fail at Host check (400), NOT Origin check (403)
    for (const badHost of ["example.com\x01", "example.com:", ""]) {
      const s = captureSocket();
      await handleWebSocketUpgrade(
        deps,
        makeReq("/ws", { host: badHost, origin: "http://evil.com" }),
        s.socket,
        Buffer.alloc(0),
      );
      expect(s.text(), badHost).toContain("HTTP/1.1 400");
      expect(s.text(), badHost).toContain("Invalid WebSocket Host header.");
    }

    // Missing Host takes precedence (400) over bad Sec-WebSocket-Version (426)
    const sNoHost = captureSocket();
    await handleWebSocketUpgrade(
      deps,
      makeReq("/ws", { host: undefined, "sec-websocket-version": "12" }),
      sNoHost.socket,
      Buffer.alloc(0),
    );
    expect(sNoHost.text()).toContain("HTTP/1.1 400");

    // Keys that decode to 16 bytes in Node's lenient base64 decoder but violate RFC 6455 alphabet/format
    for (const badKey of ["!!dGhlIHNhbXBsZSBub25jZQ==", "dGhl_NhbXBsZSBub25jZQ=="]) {
      const s = captureSocket();
      await handleWebSocketUpgrade(
        deps,
        makeReq("/ws", { "sec-websocket-key": badKey }),
        s.socket,
        Buffer.alloc(0),
      );
      expect(s.text(), badKey).toContain("HTTP/1.1 400");
    }

    // Non-string sec-websocket-key in req.headers with single rawHeaders entry
    const sArrKey = captureSocket();
    const arrKeyReq = makeReq("/ws", { "sec-websocket-key": ["dGhlIHNhbXBsZSBub25jZQ=="] }, [
      "host",
      "example.com",
      "connection",
      "Upgrade",
      "upgrade",
      "websocket",
      "sec-websocket-key",
      "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version",
      "13",
    ]);
    await handleWebSocketUpgrade(deps, arrKeyReq, sArrKey.socket, Buffer.alloc(0));
    expect(sArrKey.text()).toContain("HTTP/1.1 400");

    // Non-origin-form req.url returns 400 before resolve
    const sAbsUrl = captureSocket();
    await handleWebSocketUpgrade(
      deps,
      makeReq("http://evil.example/ws"),
      sAbsUrl.socket,
      Buffer.alloc(0),
    );
    expect(sAbsUrl.text()).toContain("HTTP/1.1 400");
    expect(resolve).not.toHaveBeenCalled();

    // Valid request without Sec-WebSocket-Extensions does NOT invoke parseWebSocketExtensions
    const sOk = captureSocket();
    expect(await handleWebSocketUpgrade(deps, makeReq(), sOk.socket, Buffer.alloc(0))).toBe(
      "accepted-local",
    );
    expect(extSpy).not.toHaveBeenCalled();
    sOk.socket.destroy();
  });

  it("removePrivateRawRequestHeaders strips every private header from req.headers, req.rawHeaders, and req.headersDistinct", async () => {
    let seenHeaders: Record<string, unknown> = {};
    let seenRaw: string[] = [];
    let seenDistinct: Record<string, unknown> = {};
    const { deps } = makeDeps({
      upgradeHandler: async (_ctx: unknown, { node }: { node: { req: IncomingMessage } }) => {
        seenHeaders = { ...node.req.headers };
        seenRaw = [...node.req.rawHeaders];
        seenDistinct = { ...node.req.headersDistinct };
        return { upgraded: true, statusCode: 101 };
      },
    });
    const privateOverrides = {
      "x-internal-secret": "raw-secret",
      "x-internal-dispatch-proof": "v3.1.-.0",
      "x-adapter-middle-cache": "1",
      "x-adapter-asset": "1",
      "x-output-id": "/ws",
      "x-mw-evaluated": "ran",
      "x-nextjs-data": "1",
      "x-prerender-revalidate": "preview-id",
      "x-middleware-custom": "spoof",
      "x-public": "keep-me",
    };
    const req = makeReq("/ws", privateOverrides);
    // Prepend empty-name entry and append odd trailing name to cover !name and readIndex + 1 bounds
    req.rawHeaders.unshift("", "dropped");
    req.rawHeaders.push("x-dangling");
    const { socket } = captureSocket();
    expect(await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0))).toBe("accepted-local");

    const rawNames = seenRaw.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
    expect(rawNames).not.toContain("");
    expect(seenRaw).not.toContain(undefined);
    for (const priv of [
      "x-internal-secret",
      "x-internal-dispatch-proof",
      "x-adapter-middle-cache",
      "x-adapter-asset",
      "x-output-id",
      "x-mw-evaluated",
      "x-nextjs-data",
      "x-prerender-revalidate",
      "x-middleware-custom",
    ]) {
      expect(seenHeaders[priv], `headers.${priv}`).toBeUndefined();
      expect(rawNames, `rawHeaders.${priv}`).not.toContain(priv);
      expect(seenDistinct[priv], `headersDistinct.${priv}`).toBeUndefined();
    }
    expect(seenHeaders["x-public"]).toBe("keep-me");
    expect(rawNames).toContain("x-public");
    expect(seenDistinct["x-public"]).toEqual(["keep-me"]);
    socket.destroy();
  });

  it("generatedUpgradeDisposition rejects null, primitive, and non-boolean upgraded outcomes", async () => {
    for (const bad of [null, "accepted", {}]) {
      const { deps } = makeDeps({ upgradeHandler: async () => bad });
      const { socket } = captureSocket();
      await expect(
        handleWebSocketUpgrade(deps, makeReq(), socket, Buffer.alloc(0)),
      ).rejects.toThrow(TypeError);
      socket.destroy();
    }
  });

  it("trustedResolutionFromHeaders enforces required headers, optional parsers, invokePath/pool forwarding, and empty-pool local fallback", async () => {
    // Missing x-output-id OR missing x-mw-evaluated must fall back to local resolve
    for (const overrides of [
      { "x-mw-evaluated": "ran" },
      { "x-output-id": "/ws" },
      { "x-output-id": "/ws", "x-mw-evaluated": "ran", "x-route-matches": "{bad" },
      { "x-output-id": "/ws", "x-mw-evaluated": "ran", "x-resolved-headers": "{bad" },
      { "x-output-id": "/ws", "x-mw-evaluated": "ran", "x-invoke-query": "{bad" },
      {
        "x-output-id": "/ws",
        "x-mw-evaluated": "ran",
        "x-adapter-k8s-execution-deadline": "not-a-number",
      },
    ]) {
      const { deps, resolve } = makeDeps();
      const { socket } = captureSocket();
      expect(
        await handleWebSocketUpgrade(deps, makeReq("/ws", overrides), socket, Buffer.alloc(0)),
      ).toBe("accepted-local");
      expect(resolve, JSON.stringify(overrides)).toHaveBeenCalledTimes(1);
      socket.destroy();
    }

    // Valid trusted headers with x-invoke-path & x-upstream-pool skip resolve and preserve rewrittenPathname
    let seenMeta: Record<string, unknown> = {};
    const { deps, resolve } = makeDeps({
      upgradeHandler: async (ctx: { requestMeta: Record<string, unknown> }) => {
        seenMeta = ctx.requestMeta;
        return { upgraded: true, statusCode: 101 };
      },
    });
    const sTrusted = captureSocket();
    expect(
      await handleWebSocketUpgrade(
        deps,
        makeReq("/ws", {
          "x-output-id": "/ws",
          "x-mw-evaluated": "ran",
          "x-invoke-path": "/rewritten",
          "x-upstream-pool": "default",
        }),
        sTrusted.socket,
        Buffer.alloc(0),
      ),
    ).toBe("accepted-local");
    expect(resolve).not.toHaveBeenCalled();
    expect(seenMeta.rewrittenPathname).toBe("/rewritten");
    sTrusted.socket.destroy();

    // Empty resolution.pool defaults to deps.poolName (local execution)
    const localEmptyPool = makeDeps({ resolution: { pool: "" } });
    const sEmpty = captureSocket();
    expect(
      await handleWebSocketUpgrade(localEmptyPool.deps, makeReq(), sEmpty.socket, Buffer.alloc(0)),
    ).toBe("accepted-local");
    sEmpty.socket.destroy();

    // handlerLoader.has() === false must return 404 even if get() would return an APP_ROUTE
    const missingHandler = makeDeps();
    (missingHandler.deps.handlerLoader.has as any).mockReturnValue(false);
    const sMissing = captureSocket();
    expect(
      await handleWebSocketUpgrade(
        missingHandler.deps,
        makeReq(),
        sMissing.socket,
        Buffer.alloc(0),
      ),
    ).toBe("rejected");
    expect(sMissing.text()).toContain("HTTP/1.1 404");

    // Trusted x-upstream-pool pointing to a sibling pool must proxy rather than executing locally
    const sibling = createServer();
    let siblingHit = false;
    let siblingSock: Duplex | undefined;
    sibling.on("upgrade", (_req, sock) => {
      siblingHit = true;
      siblingSock = sock;
      sock.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
    });
    await new Promise<void>((res) => sibling.listen(0, "127.0.0.1", res));
    const port = (sibling.address() as { port: number }).port;
    const crossTrusted = makeDeps();
    (crossTrusted.deps as any).resolvePoolEndpoint = () => ({ hostname: "127.0.0.1", port });
    const sCross = captureSocket();
    try {
      expect(
        await handleWebSocketUpgrade(
          crossTrusted.deps,
          makeReq("/ws", {
            "x-output-id": "/ws",
            "x-mw-evaluated": "ran",
            "x-upstream-pool": "chat",
          }),
          sCross.socket,
          Buffer.alloc(0),
        ),
      ).toBe("accepted-tunnel");
      expect(siblingHit).toBe(true);
      expect(crossTrusted.resolve).not.toHaveBeenCalled();
    } finally {
      sCross.socket.destroy();
      siblingSock?.destroy();
      await new Promise<void>((res) => sibling.close(() => res()));
    }
  });

  it("cross-pool upgrade preserves every protectedFromNomination header, strips hop-by-hop on 101, gates Upgrade on 426, and enforces 1 MiB rejection body cap", async () => {
    let siblingHeaders: Record<string, string | string[] | undefined> | undefined;
    let siblingSocket: Duplex | undefined;
    let mode: "upgrade" | "reject-426" | "reject-403" | "reject-1mib" | "reject-over" = "upgrade";
    const sibling = createServer();
    sibling.on("upgrade", (req, sock) => {
      siblingSocket = sock;
      if (mode === "reject-426") {
        sock.end(
          "HTTP/1.1 426 Upgrade Required\r\n" +
            "Upgrade: websocket\r\n" +
            "Content-Length: 16\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "upgrade required",
        );
        return;
      }
      if (mode === "reject-403") {
        sock.end(
          "HTTP/1.1 403 Forbidden\r\n" +
            "Upgrade: websocket\r\n" +
            "Content-Length: 9\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "forbidden",
        );
        return;
      }
      if (mode === "reject-1mib" || mode === "reject-over") {
        const size = mode === "reject-1mib" ? 1024 * 1024 : 1024 * 1024 + 1;
        sock.write(
          `HTTP/1.1 403 Forbidden\r\nContent-Length: ${size}\r\nConnection: close\r\n\r\n`,
        );
        sock.end(Buffer.alloc(size, 0x61));
        return;
      }
      siblingHeaders = { ...req.headers };
      sock.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Keep-Alive: timeout=5\r\n" +
          "Transfer-Encoding: chunked\r\n" +
          "\r\n",
      );
    });
    await new Promise<void>((resolve) => sibling.listen(0, "127.0.0.1", resolve));
    const port = (sibling.address() as { port: number }).port;

    const makeProxyDeps = () => {
      const { deps } = makeDeps({
        resolution: { pool: "chat", matchedPathname: "/ws", routeMatches: null },
        proofHeaderNames: ["x-proof-custom"],
      });
      (deps as any).internalSecret = "internal-secret";
      (deps as any).resolvePoolEndpoint = () => ({ hostname: "127.0.0.1", port });
      return deps;
    };

    try {
      // 1. All protectedFromNomination headers survive Connection nomination; hop-by-hop stripped on 101
      const req = makeReq("/ws", {
        host: "app.example.com",
        origin: "https://app.example.com",
        cookie: "sid=1",
        authorization: "Bearer tok",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "app.example.com",
        "x-forwarded-for": "1.2.3.4",
        forwarded: "for=1.2.3.4;proto=https",
        "sec-websocket-protocol": "chat",
        "sec-websocket-extensions": "permessage-deflate",
        "x-proof-custom": "bound",
        "x-droppable": "gone",
        connection:
          "Upgrade, host, origin, cookie, authorization, x-forwarded-proto, x-forwarded-host, x-forwarded-for, forwarded, sec-websocket-key, sec-websocket-version, sec-websocket-protocol, sec-websocket-extensions, x-proof-custom, x-droppable",
      });
      const s1 = captureSocket();
      expect(await handleWebSocketUpgrade(makeProxyDeps(), req, s1.socket, Buffer.alloc(0))).toBe(
        "accepted-tunnel",
      );
      for (const kept of [
        "host",
        "origin",
        "cookie",
        "authorization",
        "x-forwarded-proto",
        "x-forwarded-host",
        "x-forwarded-for",
        "forwarded",
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-protocol",
        "sec-websocket-extensions",
        "x-proof-custom",
      ]) {
        expect(siblingHeaders?.[kept], kept).toBeDefined();
      }
      expect(siblingHeaders?.["x-droppable"]).toBeUndefined();
      const head101 = s1.text().toLowerCase();
      expect(head101).toContain("connection: upgrade");
      expect(head101).toContain("upgrade: websocket");
      expect(head101).not.toContain("keep-alive");
      expect(head101).not.toContain("transfer-encoding");
      s1.socket.destroy();
      siblingSocket?.destroy();

      // 2. Cross-pool 426 preserves Upgrade; 403 strips Upgrade
      mode = "reject-426";
      const s426 = captureSocket();
      await handleWebSocketUpgrade(makeProxyDeps(), makeReq(), s426.socket, Buffer.alloc(0));
      expect(s426.text().toLowerCase()).toContain("upgrade: websocket");

      mode = "reject-403";
      const s403 = captureSocket();
      await handleWebSocketUpgrade(makeProxyDeps(), makeReq(), s403.socket, Buffer.alloc(0));
      expect(s403.text().toLowerCase()).not.toContain("upgrade: websocket");

      // 3. Cross-pool rejection body exact 1 MiB ends cleanly; 1 MiB + 1 byte aborts before end
      mode = "reject-1mib";
      const sExact = captureSocket();
      await handleWebSocketUpgrade(makeProxyDeps(), makeReq(), sExact.socket, Buffer.alloc(0));
      expect(sExact.socket.writableEnded).toBe(true);
      expect(sExact.bodyBytes()).toBe(1024 * 1024);

      mode = "reject-over";
      const sOver = captureSocket();
      await handleWebSocketUpgrade(makeProxyDeps(), makeReq(), sOver.socket, Buffer.alloc(0));
      expect(sOver.socket.writableEnded).toBe(false);
      expect(sOver.socket.destroyed).toBe(true);
      // The relay drops the whole chunk that crosses the body cap. TCP can
      // deliver the excess byte alone, after exactly 1 MiB plus the HTTP head.
      expect(sOver.bodyBytes()).toBeLessThanOrEqual(1024 * 1024);
    } finally {
      siblingSocket?.destroy();
      sibling.closeAllConnections?.();
      await new Promise<void>((resolve) => sibling.close(() => resolve()));
    }
  });
});

// =============================================================================
// 4. src/composition-plan/parse.ts
// =============================================================================
describe("Track D: composition-plan/parse.ts AST mutation survivor kills", () => {
  const FINGERPRINT = `sha256:${"a".repeat(64)}`;

  function basePlan(): Record<string, unknown> {
    return {
      apiVersion: "adapter-k8s.nextjs.org/v1alpha1",
      kind: "CompositionPlan",
      metadata: { releaseName: "test-app", namespace: "test-app", buildId: "build-1" },
      target: {
        fingerprint: FINGERPRINT,
        identity: { kind: "unverified", requireExplicitConfirmation: true },
        access: { kind: "kubeconfig-current-context", requireExplicitConfirmation: true },
        registry: {
          repository: "ghcr.io/org/test-app",
          authentication: { kind: "ambient-credentials" },
          digestLookup: { kind: "oci-distribution" },
        },
      },
      requirements: {
        kubernetes: {
          minimumVersion: "1.33.0",
          resources: [{ apiVersion: "v1", resource: "services", optional: false }],
        },
      },
      operations: {
        resources: { objects: [], readiness: [] },
        network: {
          podCidrs: { kind: "not-required" },
          nodeCidrs: { kind: "kubernetes-node-addresses", addressTypes: ["InternalIP"] },
          missingSourcePolicy: "fail",
        },
        cache: { kind: "none" },
        cdn: { kind: "none" },
        routing: {
          protocol: "envoy-ext-proc-v3",
          failurePolicy: "closed",
          dataplane: { kind: "external-ext-proc", transport: "h2c", readiness: [] },
        },
        cleanup: {
          kubernetes: { strategy: "adapter-release-v1", contributedObjects: [] },
          external: [],
          retained: [],
        },
        diagnostics: [],
        logs: [],
      },
    };
  }

  function withManifest(manifest: Record<string, unknown>) {
    const raw = basePlan();
    (raw.operations as any).resources.objects = [manifest];
    return raw;
  }

  it("rejects __proto__, constructor, and prototype keys in Kubernetes manifest bodies", () => {
    for (const json of [
      '{"__proto__": {"polluted": true}}',
      '{"constructor": {"x": 1}}',
      '{"prototype": {"x": 1}}',
    ]) {
      const raw = withManifest({
        apiVersion: "v1",
        kind: "ConfigMap",
        resource: "configmaps",
        metadata: { name: "cm", namespace: "test-app" },
        body: JSON.parse(json),
      });
      expect(() => parseCompositionPlan(raw), json).toThrow(/forbidden property name/i);
    }
  });

  it("rejects Secret, List, *List, lowercase kinds, bad resource names, and enforces v1 Namespace name rules", () => {
    for (const badKind of ["Secret", "List", "ConfigMapList", "configmap"]) {
      const raw = withManifest({
        apiVersion: "v1",
        kind: badKind,
        resource: "configmaps",
        metadata: { name: "cm", namespace: "test-app" },
      });
      expect(() => parseCompositionPlan(raw), badKind).toThrow();
    }

    expect(() =>
      parseCompositionPlan(
        withManifest({
          apiVersion: "v1",
          kind: "ConfigMap",
          resource: "Bad_Res",
          metadata: { name: "cm", namespace: "test-app" },
        }),
      ),
    ).toThrow(/invalid Kubernetes resource name/);

    // v1 Namespace (or resource: namespaces) requires DNS-1123 label (no dots), while ConfigMap allows dots
    expect(() =>
      parseCompositionPlan(
        withManifest({
          apiVersion: "v1",
          kind: "Namespace",
          resource: "namespaces",
          metadata: { name: "bad.ns" },
        }),
      ),
    ).toThrow(/Invalid namespace/);
    expect(() =>
      parseCompositionPlan(
        withManifest({
          apiVersion: "v1",
          kind: "Custom",
          resource: "namespaces",
          metadata: { name: "bad.ns" },
        }),
      ),
    ).toThrow(/Invalid namespace/);
    expect(() =>
      parseCompositionPlan(
        withManifest({
          apiVersion: "v1",
          kind: "ConfigMap",
          resource: "configmaps",
          metadata: { name: "ok.cm", namespace: "test-app" },
        }),
      ),
    ).not.toThrow();
  });

  it("enforces exact depth=64, array=1024, finite numbers, JSON primitives, and metadata label/annotation limits", () => {
    const nest = (levels: number): unknown => {
      let node: unknown = "leaf";
      for (let i = 0; i < levels; i++) node = { a: node };
      return node;
    };
    // Exact depth 64: body(0) -> data(1) -> 63 nested objects -> leaf(64)
    expect(() =>
      parseCompositionPlan(
        withManifest({
          apiVersion: "v1",
          kind: "ConfigMap",
          resource: "configmaps",
          metadata: {
            name: "cm",
            namespace: "test-app",
            labels: { ok: "a".repeat(63) },
            annotations: { ok: "a".repeat(4096) },
          },
          body: {
            data: nest(63),
            nullVal: null,
            boolVal: true,
            numVal: 42,
            exactArr: Array.from({ length: 1024 }, () => "x"),
          },
        }),
      ),
    ).not.toThrow();

    // Non-finite numbers rejected
    for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        parseCompositionPlan(
          withManifest({
            apiVersion: "v1",
            kind: "ConfigMap",
            resource: "configmaps",
            metadata: { name: "cm", namespace: "test-app" },
            body: { n: badNum },
          }),
        ),
      ).toThrow(/finite JSON number/);
    }

    // Metadata non-string, >4096 annotation, 0x1f & 0x7f control characters rejected
    for (const [field, val] of [
      ["labels", { k: 123 }],
      ["annotations", { k: "a".repeat(4097) }],
      ["annotations", { k: "bad\x1fchar" }],
      ["annotations", { k: "bad\x7fchar" }],
    ] as const) {
      expect(() =>
        parseCompositionPlan(
          withManifest({
            apiVersion: "v1",
            kind: "ConfigMap",
            resource: "configmaps",
            metadata: { name: "cm", namespace: "test-app", [field]: val },
          }),
        ),
      ).toThrow();
    }
  });

  it("enforces primitive validators, safeText bounds/controls, array max, apiVersion, fingerprint, and version limits", () => {
    // object / string / oneOf / array / integer
    for (const badRoot of [null, "str", []]) {
      expect(() => parseCompositionPlan(badRoot)).toThrow(/expected an object/);
    }
    const emptyStr = basePlan();
    (emptyStr.metadata as any).buildId = "";
    expect(() => parseCompositionPlan(emptyStr)).toThrow(/non-empty string/);
    const numStr = basePlan();
    (numStr.metadata as any).buildId = 123;
    expect(() => parseCompositionPlan(numStr)).toThrow(/non-empty string/);

    const badOneOf = basePlan();
    (badOneOf.operations as any).routing.protocol = 123;
    expect(() => parseCompositionPlan(badOneOf)).toThrow(/expected one of/);
    (badOneOf.operations as any).routing.protocol = "unknown-proto";
    expect(() => parseCompositionPlan(badOneOf)).toThrow(/expected one of/);

    // safeText exact maxLength (253), 254 rejected, 0x1f & 0x7f rejected
    const okCtx = basePlan();
    (okCtx.target as any).access = { kind: "kubeconfig-context", context: "a".repeat(253) };
    expect(() => parseCompositionPlan(okCtx)).not.toThrow();
    for (const badCtx of ["a".repeat(254), "bad\x1fctx", "bad\x7fctx"]) {
      const p = basePlan();
      (p.target as any).access = { kind: "kubeconfig-context", context: badCtx };
      expect(() => parseCompositionPlan(p), badCtx).toThrow();
    }

    // integer non-integer and exact maximum 65535
    const okPort = basePlan();
    (okPort.operations as any).resources.readiness = [
      {
        kind: "kubernetes-service-endpoints",
        service: { name: "app-svc", namespace: "test-app", port: 65535 },
        minimumReady: 1,
      },
    ];
    expect(() => parseCompositionPlan(okPort)).not.toThrow();
    (okPort.operations as any).resources.readiness[0].service.port = 80.5;
    expect(() => parseCompositionPlan(okPort)).toThrow(/integer/);

    // array non-array, exact max 256 allowed, 257 rejected
    const nonArr = basePlan();
    (nonArr.operations as any).logs = "not-array";
    expect(() => parseCompositionPlan(nonArr)).toThrow(/expected an array/);
    const maxArr = basePlan();
    const logItem = {
      kind: "kubernetes-pods",
      namespace: "test-app",
      selector: { releaseName: "test-app" },
      containers: "all",
    };
    (maxArr.operations as any).logs = Array.from({ length: 256 }, () => logItem);
    expect(() => parseCompositionPlan(maxArr)).not.toThrow();
    (maxArr.operations as any).logs.push(logItem);
    expect(() => parseCompositionPlan(maxArr)).toThrow(/at most 256/);

    // apiVersion 3-part & bad version, requirement resource & optional boolean
    for (const badReq of [
      { apiVersion: "a/b/v1", resource: "services", optional: false },
      { apiVersion: "bad-ver", resource: "services", optional: false },
      { apiVersion: "v1", resource: "Bad_Res", optional: false },
      { apiVersion: "v1", resource: "services", optional: "false" },
    ]) {
      const p = basePlan();
      (p.requirements as any).kubernetes.resources = [badReq];
      expect(() => parseCompositionPlan(p)).toThrow();
    }

    // Fingerprint regex, exact 128-char semver, invalid semver message, unsafe integer semver
    const badFp = basePlan();
    (badFp.target as any).fingerprint = "sha256:not-valid-hex";
    expect(() => parseCompositionPlan(badFp)).toThrow(/sha256:/);

    const exactVer = basePlan();
    (exactVer.requirements as any).kubernetes.minimumVersion = `1.33.0+${"a".repeat(121)}`; // 128 chars
    expect(() => parseCompositionPlan(exactVer)).not.toThrow();

    const badVer = basePlan();
    (badVer.requirements as any).kubernetes.minimumVersion = "not-a-version";
    expect(() => parseCompositionPlan(badVer)).toThrow(/expected a semantic version/);

    const hugeIntVer = basePlan();
    (hugeIntVer.requirements as any).kubernetes.minimumVersion = "99999999999999999999.0.0";
    expect(() => parseCompositionPlan(hugeIntVer)).toThrow(/safe integers/);
  });

  it("enforces network, routing, cleanup, diagnostic, log, object-ref, telemetry, and cross-field ownership invariants", () => {
    // Empty static cidrs & invalid node addressTypes
    const emptyCidrs = basePlan();
    (emptyCidrs.operations as any).network.podCidrs = { kind: "static", cidrs: [] };
    expect(() => parseCompositionPlan(emptyCidrs)).toThrow(/at least one CIDR/);
    for (const badAddrTypes of ["InternalIP", ["InternalIP", "InternalIP"]]) {
      const p = basePlan();
      (p.operations as any).network.nodeCidrs = {
        kind: "kubernetes-node-addresses",
        addressTypes: badAddrTypes,
      };
      expect(() => parseCompositionPlan(p)).toThrow(/InternalIP/);
    }

    // pool-local-v1 registration & dataplane kind
    const localWithNone = basePlan();
    (localWithNone.operations as any).routing = {
      protocol: "pool-local-v1",
      failurePolicy: "closed",
      registration: { kind: "none" },
      dataplane: {
        kind: "portable-http-origin",
        service: { name: "origin", namespace: "test-app", port: 3000 },
        targetPool: "default",
        readiness: [],
      },
    };
    expect(() => parseCompositionPlan(localWithNone)).not.toThrow();

    const localBadReg = structuredClone(localWithNone);
    (localBadReg.operations as any).routing.registration = {
      kind: "gcp-traffic-extension-v1",
      projectId: "proj-a",
      extensionName: "ext-a",
      addressName: "addr-a",
    };
    expect(() => parseCompositionPlan(localBadReg)).toThrow(/cannot register/);

    const localBadDp = structuredClone(localWithNone);
    (localBadDp.operations as any).routing.dataplane = {
      kind: "external-ext-proc",
      transport: "h2c",
      readiness: [],
    };
    expect(() => parseCompositionPlan(localBadDp)).toThrow(/portable-http-origin/);

    // Object ref resource/service/namespace checks & external cleanup service account email
    for (const badRef of [
      { apiVersion: "v1", resource: "Bad_Res", name: "x", namespace: "test-app" },
      { apiVersion: "v1", resource: "services", name: "1bad-svc", namespace: "test-app" },
      { apiVersion: "v1", resource: "namespaces", name: "bad.ns" },
    ]) {
      const p = basePlan();
      (p.operations as any).resources.readiness = [
        { kind: "kubernetes-deployment-available", object: badRef, timeoutSeconds: 60 },
      ];
      expect(() => parseCompositionPlan(p)).toThrow();
    }
    const validObjRef = basePlan();
    (validObjRef.operations as any).resources.readiness = [
      {
        kind: "kubernetes-deployment-available",
        object: {
          apiVersion: "apps/v1",
          resource: "deployments",
          name: "1ok.deploy",
          namespace: "test-app",
        },
        timeoutSeconds: 60,
      },
      {
        kind: "kubernetes-deployment-available",
        object: { apiVersion: "v1", resource: "configmaps", name: "1ok.cm", namespace: "test-app" },
        timeoutSeconds: 60,
      },
      {
        kind: "gcp-traffic-extension",
        projectId: "proj-a",
        extensionName: "ext-a",
        addressName: "addr-a",
        requireEveryForwardingRule: true,
      },
    ];
    expect(() => parseCompositionPlan(validObjRef)).not.toThrow();

    // Invalid SA email, wrong diagnostic check kind, wrong log kind
    const badSa = basePlan();
    (badSa.operations as any).cleanup.external = [
      { kind: "gcp-service-account", projectId: "proj-a", email: "evil@not-gserviceaccount.com" },
    ];
    expect(() => parseCompositionPlan(badSa)).toThrow(/service-account email/);

    const badDiag = basePlan();
    (badDiag.operations as any).diagnostics = [
      {
        kind: "kubernetes-condition",
        label: "bad",
        check: {
          kind: "kubernetes-service-endpoints",
          service: { name: "svc", namespace: "test-app", port: 80 },
          minimumReady: 1,
        },
      },
    ];
    expect(() => parseCompositionPlan(badDiag)).toThrow(/kubernetes-condition/);

    const badLog = basePlan();
    (badLog.operations as any).logs = [{ kind: "unknown-log" }];
    expect(() => parseCompositionPlan(badLog)).toThrow(/unknown log operation/);

    // Cross-namespace checks on contributedObjects, resources.objects, resources.readiness, adapter-owned-envoy-proxy, releaseLabel
    const badContribNs = basePlan();
    (badContribNs.operations as any).cleanup.kubernetes.contributedObjects = [
      {
        ref: { apiVersion: "v1", resource: "configmaps", name: "cm", namespace: "other-ns" },
        lifecycle: "helm",
        ownership: { releaseLabel: { key: "adapter-k8s.dev/release", value: "test-app" } },
      },
    ];
    expect(() => parseCompositionPlan(badContribNs)).toThrow(/namespace test-app/);

    const badContribRelease = basePlan();
    (badContribRelease.operations as any).cleanup.kubernetes.contributedObjects = [
      {
        ref: { apiVersion: "v1", resource: "configmaps", name: "cm", namespace: "test-app" },
        lifecycle: "helm",
        ownership: { releaseLabel: { key: "adapter-k8s.dev/release", value: "other-app" } },
      },
    ];
    expect(() => parseCompositionPlan(badContribRelease)).toThrow(/release test-app/);

    expect(() =>
      parseCompositionPlan(
        withManifest({
          apiVersion: "v1",
          kind: "ConfigMap",
          resource: "configmaps",
          metadata: { name: "cm", namespace: "other-ns" },
        }),
      ),
    ).toThrow(/namespace test-app/);

    const badReadinessNs = basePlan();
    (badReadinessNs.operations as any).resources.readiness = [
      {
        kind: "kubernetes-deployment-available",
        object: {
          apiVersion: "apps/v1",
          resource: "deployments",
          name: "d",
          namespace: "other-ns",
        },
        timeoutSeconds: 60,
      },
    ];
    expect(() => parseCompositionPlan(badReadinessNs)).toThrow(/namespace test-app/);

    const badEnvoyNs = basePlan();
    (badEnvoyNs.operations as any).routing = {
      protocol: "envoy-ext-proc-v3",
      failurePolicy: "closed",
      dataplane: {
        kind: "adapter-owned-envoy-proxy",
        service: { name: "envoy", namespace: "other-ns", port: 8080 },
        readiness: [],
      },
    };
    expect(() => parseCompositionPlan(badEnvoyNs)).toThrow(/namespace test-app/);

    // GKE identity/access mismatch tested on EACH field individually
    const gkeBase = () => {
      const p = basePlan();
      (p.target as any).identity = {
        kind: "gke-resource",
        projectId: "project-a",
        clusterName: "cluster-a",
        location: { kind: "region", name: "us-central1" },
      };
      (p.target as any).access = {
        kind: "gke-get-credentials",
        projectId: "project-a",
        clusterName: "cluster-a",
        location: { kind: "region", name: "us-central1" },
      };
      return p;
    };
    for (const mutate of [
      (p: any) => {
        p.target.access.projectId = "project-b";
      },
      (p: any) => {
        p.target.access.clusterName = "cluster-b";
      },
      (p: any) => {
        p.target.access.location.kind = "zone";
      },
      (p: any) => {
        p.target.access.location.name = "us-east1";
      },
    ]) {
      const p = gkeBase();
      mutate(p);
      expect(() => parseCompositionPlan(p)).toThrow(/same GKE cluster/);
    }

    // Telemetry source invariants: ID regex, max 32 attrs, attr key regex, signals/propagation/protocols/workloads
    const validTelemetrySource = () => ({
      id: "app.runtime",
      producer: { kind: "adapter-runtime", name: "pool-server" },
      owner: "adapter",
      activation: { kind: "managed" },
      protocols: [],
      propagation: ["tracecontext"],
      signals: [],
      workloads: [{ kind: "adapter-routing-service" }],
      attributes: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`attr.${i}`, "v"])),
    });
    const okTel = basePlan();
    (okTel.operations as any).telemetry = [validTelemetrySource()];
    expect(() => parseCompositionPlan(okTel)).not.toThrow();

    for (const mutate of [
      (s: any) => {
        s.id = "Bad_ID";
      },
      (s: any) => {
        s.attributes["attr.32"] = "overflow";
      },
      (s: any) => {
        delete s.attributes["attr.0"];
        s.attributes["BadKey"] = "v";
      },
      (s: any) => {
        s.propagation = [];
      },
      (s: any) => {
        s.signals = [{ kind: "span", name: "http.request" }];
        s.protocols = [];
      },
      (s: any) => {
        s.workloads = [];
      },
    ]) {
      const p = basePlan();
      const s = validTelemetrySource();
      mutate(s);
      (p.operations as any).telemetry = [s];
      expect(() => parseCompositionPlan(p)).toThrow();
    }
  });
});
