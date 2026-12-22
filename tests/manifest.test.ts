// tests/manifest.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildRoutingManifest, collectOutputPathnames } from "../src/manifest.js";
import {
  mockAppPage,
  mockAppRoute,
  mockOutputs,
  mockPage,
  mockPagesApi,
  mockPrerender,
  mockStaticFile,
  mockRouting,
} from "./helpers/mock-outputs.js";
import type { PoolDefinition } from "../src/types.js";
import { conditionRegex, type RouteHasCondition } from "../src/routing-common.js";

describe("collectOutputPathnames", () => {
  it("collects unique sorted pathnames from all output types", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/about" }), mockAppPage({ pathname: "/" })],
      appRoutes: [mockAppRoute({ pathname: "/api/hello" })],
      staticFiles: [mockStaticFile({ pathname: "/_next/static/chunk.js" })],
    });
    const result = collectOutputPathnames(outputs);
    expect(result).toEqual(["/", "/_next/static/chunk.js", "/about", "/api/hello"]);
  });

  it("adds the public '/' alias for the Pages Router '/index' root output", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/index" }), mockAppPage({ pathname: "/about" })],
    });
    const result = collectOutputPathnames(outputs);
    // both the internal "/index" key and the public "/" the request arrives as
    expect(result).toContain("/");
    expect(result).toContain("/index");
    expect(result).toContain("/about");
  });
});

describe("buildRoutingManifest", () => {
  it("records only the non-default request logging state", () => {
    const page = mockAppPage({ pathname: "/" });
    const common = {
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [page] }),
      pools: new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [page], config: { routes: ["appPages"] } }],
      ]),
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.3.8",
      projectDir: "/app",
    };

    expect(buildRoutingManifest({ ...common, requestLogging: false }).requestLogging).toBe(false);
    expect(
      buildRoutingManifest({ ...common, requestLogging: true }).requestLogging,
    ).toBeUndefined();
  });

  it("records route maxDuration and pool response-head deadlines", () => {
    const page = mockAppPage({
      pathname: "/reports/[id]",
      config: { maxDuration: 7 } as never,
    });
    const concrete = mockPrerender({
      pathname: "/reports/one",
      parentOutputId: page.id,
      sourcePage: page.pathname,
    });
    const outputs = mockOutputs({ appPages: [page], prerenders: [concrete] });
    const pools = new Map<string, PoolDefinition>([
      [
        "ssr",
        {
          name: "ssr",
          outputs: [page],
          config: { routes: ["appPages"], timeout: 15 },
        },
      ],
    ]);

    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.3.8",
      projectDir: "/app",
    });

    expect(manifest.poolResponseHeadTimeouts).toEqual({ ssr: 15_000 });
    expect(manifest.routeExecutionTimeouts).toEqual({
      "/reports/[id]": 7_000,
      "/reports/one": 7_000,
    });
  });

  // REGRESSION: middleware config.matcher must be carried into the routing
  // manifest (build-time sourceRegex -> regexp) so the ext_proc edge can gate
  // middleware. Without it the routing service runs middleware on every path.
  it("extracts middleware matchers (sourceRegex -> regexp) into the manifest", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/" })],
      middleware: {
        pathname: "/_middleware",
        filePath: "/app/.next/server/middleware.js",
        config: {
          matchers: [
            {
              source: "/only-here",
              sourceRegex: "^\\/only-here$",
              has: [{ type: "header", key: "x" }],
            },
            { source: "/other", sourceRegex: "^\\/other$", missing: [{ type: "query", key: "q" }] },
          ],
        },
      } as any,
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    } as any);
    expect(manifest.middleware?.matchers).toEqual([
      {
        regexp: "^\\/only-here$",
        has: [{ type: "header", key: "x" }],
        originalSource: "/only-here",
      },
      { regexp: "^\\/other$", missing: [{ type: "query", key: "q" }], originalSource: "/other" },
    ]);
  });

  // S11 (AVAILABILITY), build-time half. The runtime guard degrades a pathological has/missing
  // pattern to exact string comparison and warns in a pod log — correct, but it narrows middleware
  // coverage silently and in production. The shape is known at build, so the build must fail.
  // See docs/superpowers/specs/2026-07-26-smaller-open-items.md §2.
  describe("pathological has/missing patterns fail the build (S11)", () => {
    function buildWithCondition(cond: RouteHasCondition, field: "has" | "missing" = "has") {
      const outputs = mockOutputs({
        appPages: [mockAppPage({ pathname: "/" })],
        middleware: {
          pathname: "/_middleware",
          filePath: "/app/.next/server/middleware.js",
          config: {
            matchers: [{ source: "/gated", sourceRegex: "^\\/gated$", [field]: [cond] }],
          },
        } as any,
      });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      return () =>
        buildRoutingManifest({
          routing: mockRouting(),
          outputs,
          pools,
          buildId: "b",
          basePath: "",
          i18n: null,
          trailingSlash: false,
          nextVersion: "16.2.0",
          projectDir: "/app",
        } as any);
    }

    it("THROWS naming the matcher, the field, the key and the pattern", () => {
      expect(buildWithCondition({ type: "header", key: "x-tier", value: "^(a+)+$" })).toThrow(
        /Middleware matcher "\/gated" has an unevaluatable has\.header condition on "x-tier": "\^\(a\+\)\+\$"/,
      );
    });

    it("explains the consequence rather than just refusing", () => {
      // The message has to say what WOULD have happened, because the failure mode it prevents
      // (exact-match degradation ⇒ middleware skipped for requests that should run it) is not
      // something an author would guess from "invalid pattern".
      expect(buildWithCondition({ type: "header", key: "x", value: "^(a+)+$" })).toThrow(
        /EXACT string comparison, silently narrowing which requests run middleware/,
      );
    });

    it("checks `missing` conditions too, not only `has`", () => {
      expect(buildWithCondition({ type: "cookie", key: "sid", value: "(x*)*" }, "missing")).toThrow(
        /unevaluatable missing\.cookie condition on "sid"/,
      );
    });

    it("rejects quantified alternation before `(a|aa)+` reaches a request value", () => {
      for (const value of ["(a|aa)+", "(aa|a)*", "((?:ab|aba)){2,}"]) {
        expect(buildWithCondition({ type: "query", key: "value", value }), value).toThrow(
          /quantified group containing alternation/,
        );
      }
    });

    it("rejects ambiguous adjacent repetitions found by bounded automaton analysis", () => {
      for (const value of ["a*a*a*a*a*b", "a.*a.*a.*a.*a.*b"]) {
        expect(buildWithCondition({ type: "header", key: "x-value", value }), value).toThrow(
          /bounded automaton analysis/,
        );
      }
    });

    it("allows a presence-only condition (no value is ever compiled)", () => {
      expect(buildWithCondition({ type: "header", key: "x-tier" })).not.toThrow();
    });

    it("allows ordinary patterns, including a single quantifier", () => {
      for (const value of ["beta", "^(beta|canary)$", "^v[0-9]+$", "a+", "^.*$"]) {
        expect(buildWithCondition({ type: "query", key: "flag", value })).not.toThrow();
      }
    });

    // The build check and the runtime guard MUST agree — a build that passes must never hit the
    // degrade path, and a build that fails must be one the runtime would have refused. Pinned by
    // running both predicates over the same corpus rather than by asserting the shared import.
    it("agrees exactly with the runtime guard over a corpus", () => {
      const corpus = [
        "beta",
        "^(beta|canary)$",
        "a+",
        "^v[0-9]+$",
        "^(a+)+$",
        "(x*)*",
        "^(ab+)+$",
        "([0-9]{2,})+",
        "(aa?)+",
        "(a|aa)+",
        "(aa|a)*",
        "((?:ab|aba)){2,}",
        "a*a*a*a*a*b",
        "a.*a.*a.*a.*a.*b",
        "[a-z]+-[0-9]+",
        "^.*$",
      ];
      for (const value of corpus) {
        const buildRejects = (() => {
          try {
            buildWithCondition({ type: "header", key: "k", value })();
            return false;
          } catch {
            return true;
          }
        })();
        // conditionRegex returns null both for "refused" and for "uncompilable"; every corpus
        // entry compiles, so null here means refused.
        const runtimeRefuses = conditionRegex(value) === null;
        expect(runtimeRefuses, `disagreement on ${JSON.stringify(value)}`).toBe(buildRejects);
      }
    });
  });

  it("generates manifest with routeGraph and pool assignments", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/" }), mockAppPage({ pathname: "/about" })],
      appRoutes: [mockAppRoute({ pathname: "/api/hello" })],
    });
    const pools = new Map<string, PoolDefinition>([
      [
        "ssr",
        {
          name: "ssr",
          outputs: [outputs.appPages[0]!, outputs.appPages[1]!],
          config: { routes: ["appPages"] },
        },
      ],
      ["api", { name: "api", outputs: [outputs.appRoutes[0]!], config: { routes: ["appRoutes"] } }],
    ]);
    const routing = mockRouting();
    const manifest = buildRoutingManifest({
      routing,
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.buildId).toBe("test123");
    expect(manifest.poolAssignments).toEqual({
      "/": "ssr",
      "/about": "ssr",
      "/api/hello": "api",
    });
    expect(manifest.routeGraph).toBeDefined();
    expect(manifest.pathnames).toContain("/");
    expect(manifest.pathnames).toContain("/api/hello");
  });

  it("encodes the default insensitive policy only on custom route buckets", () => {
    const routing = mockRouting({
      beforeFiles: [
        { source: "/redir", sourceRegex: "^\\/redir(?:\\/)?$", destination: "/dest", status: 307 },
      ],
      afterFiles: [
        { source: "/rewrite-1", sourceRegex: "^\\/rewrite-1(?:\\/)?$", destination: "/gssp" },
      ],
    });
    const manifest = buildRoutingManifest({
      routing,
      outputs: mockOutputs({}),
      pools: new Map<string, PoolDefinition>(),
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      caseSensitive: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    const rg = manifest.routeGraph as {
      caseSensitive?: boolean;
      afterFiles: Array<{ sourceRegex: string }>;
      beforeFiles: Array<{ sourceRegex: string }>;
    };
    expect(rg.caseSensitive).toBe(true);
    expect(rg.afterFiles[0]!.sourceRegex).toBe("(?i:^\\/rewrite-1(?:\\/)?$)");
    expect(rg.beforeFiles[0]!.sourceRegex).toBe("(?i:^\\/redir(?:\\/)?$)");
    expect(new RegExp(rg.afterFiles[0]!.sourceRegex).test("/Rewrite-1")).toBe(true);
  });

  it("passes the case-sensitive Next config without rewriting any route bucket", () => {
    const routing = mockRouting({
      beforeMiddleware: [{ source: "/bm", sourceRegex: "^\\/bm(?:\\/)?$", destination: "/dest" }],
      beforeFiles: [{ source: "/bf", sourceRegex: "^\\/bf(?:\\/)?$", destination: "/dest" }],
      afterFiles: [{ source: "/af", sourceRegex: "^\\/af(?:\\/)?$", destination: "/dest" }],
      fallback: [{ source: "/fb", sourceRegex: "^\\/fb(?:\\/)?$", destination: "/dest" }],
      onMatch: [{ source: "/om", sourceRegex: "^\\/om(?:\\/)?$", headers: { "x-h": "1" } }],
      dynamicRoutes: [{ source: "/blog/[slug]", sourceRegex: "^\\/blog\\/([^/]+?)(?:\\/)?$" }],
    } as any);
    const manifest = buildRoutingManifest({
      routing,
      outputs: mockOutputs({}),
      pools: new Map<string, PoolDefinition>(),
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      caseSensitive: true,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    const rg = manifest.routeGraph as typeof manifest.routeGraph &
      Record<
        | "beforeMiddleware"
        | "beforeFiles"
        | "afterFiles"
        | "fallback"
        | "onMatch"
        | "dynamicRoutes",
        Array<{ sourceRegex: string }>
      >;
    expect(rg.caseSensitive).toBe(true);
    for (const bucket of [
      "beforeMiddleware",
      "beforeFiles",
      "afterFiles",
      "fallback",
      "onMatch",
      "dynamicRoutes",
    ] as const) {
      expect(rg[bucket][0]!.sourceRegex.startsWith("(?i:"), bucket).toBe(false);
    }
    expect(new RegExp(rg.beforeMiddleware[0]!.sourceRegex).test("/BM")).toBe(false);
    expect(new RegExp(rg.dynamicRoutes[0]!.sourceRegex).test("/BLOG/x")).toBe(false);
  });

  it("emits sourceRegexes that compile with new RegExp on the deploy runtime", () => {
    // Default custom routes use Node 24 scoped modifiers because @next/routing has only one
    // global case flag. Every emitted image pins that same runtime floor.
    const routing = mockRouting({
      beforeMiddleware: [{ source: "/bm", sourceRegex: "^\\/bm(?:\\/)?$", destination: "/d" }],
      beforeFiles: [{ source: "/bf", sourceRegex: "^\\/bf(?:\\/)?$", destination: "/d" }],
      afterFiles: [{ source: "/af", sourceRegex: "^\\/af(?:\\/)?$", destination: "/d" }],
      fallback: [{ source: "/fb", sourceRegex: "^\\/fb(?:\\/)?$", destination: "/d" }],
      onMatch: [{ source: "/om", sourceRegex: "^\\/om(?:\\/)?$", headers: { "x-h": "1" } }],
      dynamicRoutes: [{ source: "/blog/[slug]", sourceRegex: "^\\/blog\\/([^/]+?)(?:\\/)?$" }],
    } as any);
    const manifest = buildRoutingManifest({
      routing,
      outputs: mockOutputs({
        middleware: {
          pathname: "/_middleware",
          filePath: "/app/.next/server/middleware.js",
          config: { matchers: [{ source: "/m", sourceRegex: "^\\/m$" }] },
        } as any,
      }),
      pools: new Map<string, PoolDefinition>(),
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });
    const rg = manifest.routeGraph as unknown as Record<string, Array<{ sourceRegex?: string }>>;
    const allRegexes = [
      ...["beforeMiddleware", "beforeFiles", "afterFiles", "fallback", "onMatch", "dynamicRoutes"]
        .flatMap((bucket) => rg[bucket] ?? [])
        .map((r) => r.sourceRegex),
      ...(manifest.middleware?.matchers ?? []).map((m) => m.regexp),
    ].filter((r): r is string => typeof r === "string" && r.length > 0);
    expect(allRegexes.length).toBeGreaterThanOrEqual(7);
    for (const regex of allRegexes) {
      expect(() => new RegExp(regex), regex).not.toThrow();
    }
  });

  describe("builtAt determinism (chart-regeneration invariant)", () => {
    // builtAt lands in the chart ConfigMap and every Docker context — a wall-clock
    // stamp makes byte-different charts per regeneration and busts Docker caches.
    const build = (projectDir: string) =>
      buildRoutingManifest({
        routing: mockRouting(),
        outputs: mockOutputs({}),
        pools: new Map<string, PoolDefinition>(),
        buildId: "test123",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.2.0",
        projectDir,
      });

    let savedEpoch: string | undefined;
    beforeEach(() => {
      savedEpoch = process.env.SOURCE_DATE_EPOCH;
    });
    afterEach(() => {
      if (savedEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH;
      else process.env.SOURCE_DATE_EPOCH = savedEpoch;
    });

    it("stamps builtAt as an ISO timestamp", () => {
      delete process.env.SOURCE_DATE_EPOCH;
      const manifest = build("/app");
      expect(typeof manifest.builtAt).toBe("string");
      expect(Number.isNaN(Date.parse(manifest.builtAt))).toBe(false);
    });

    it("honors SOURCE_DATE_EPOCH (reproducible-builds standard)", () => {
      process.env.SOURCE_DATE_EPOCH = "1750000000";
      const manifest = build("/app");
      expect(manifest.builtAt).toBe(new Date(1750000000 * 1000).toISOString());
    });

    it("anchors builtAt to the .next/BUILD_ID mtime so regeneration is byte-stable", () => {
      delete process.env.SOURCE_DATE_EPOCH;
      const projectDir = mkdtempSync(path.join(os.tmpdir(), "manifest-builtat-"));
      try {
        mkdirSync(path.join(projectDir, ".next"), { recursive: true });
        writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), "test123");
        const past = new Date("2026-01-02T03:04:05Z");
        utimesSync(path.join(projectDir, ".next", "BUILD_ID"), past, past);
        const first = build(projectDir).builtAt;
        const second = build(projectDir).builtAt;
        expect(first).toBe(past.toISOString());
        expect(second).toBe(first);
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    // N50 (review #33): `.next` was hardcoded here too, so with a custom `distDir` the
    // BUILD_ID mtime anchor silently missed and builtAt fell back to Date.now() — the
    // manifest (embedded in the chart ConfigMap AND every Docker context) then differed on
    // every regeneration of the same build.
    it("uses ctx.distDir for the BUILD_ID anchor (custom distDir)", () => {
      delete process.env.SOURCE_DATE_EPOCH;
      const projectDir = mkdtempSync(path.join(os.tmpdir(), "manifest-distdir-"));
      try {
        const distDir = path.join(projectDir, "build");
        mkdirSync(distDir, { recursive: true });
        writeFileSync(path.join(distDir, "BUILD_ID"), "test123");
        const past = new Date("2026-02-03T04:05:06Z");
        utimesSync(path.join(distDir, "BUILD_ID"), past, past);
        const manifest = buildRoutingManifest({
          routing: mockRouting(),
          outputs: mockOutputs({}),
          pools: new Map<string, PoolDefinition>(),
          buildId: "test123",
          basePath: "",
          i18n: null,
          trailingSlash: false,
          nextVersion: "16.2.0",
          projectDir,
          distDir,
        });
        expect(manifest.builtAt).toBe(past.toISOString());
        expect(manifest.distDir).toBe("build");
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
  });

  it("rejects pathnames that would break out of the HTTPRoute quoted YAML scalar", () => {
    // poolAssignments keys land in gateway.ts as `path: { value: "<prefix>" }` —
    // a quote/backslash/control char in a page pathname is a chart-YAML injection.
    for (const bad of ['/evil"page', "/evil\\page", "/evil\npage"]) {
      expect(() =>
        buildRoutingManifest({
          routing: mockRouting(),
          outputs: mockOutputs({ appPages: [mockAppPage({ pathname: bad })] }),
          pools: new Map<string, PoolDefinition>(),
          buildId: "test123",
          basePath: "",
          i18n: null,
          trailingSlash: false,
          nextVersion: "16.2.0",
          projectDir: "/app",
        }),
      ).toThrow(/Unsafe pathname/);
    }
  });

  it("assigns a prerender to its parent route's pool, not the first pool", () => {
    // Multi-pool setup: "web" is first (the default fallback pool), "blog" owns
    // the /blog/[slug] template. A concrete prerender /blog/hello must inherit
    // "blog" via its parentOutputId, not be force-assigned to "web".
    const webPage = mockAppPage({ pathname: "/", id: "/app/page" });
    const blogTemplate = mockAppPage({ pathname: "/blog/[slug]", id: "/app/blog/[slug]" });
    const outputs = mockOutputs({
      appPages: [webPage, blogTemplate],
      prerenders: [
        mockPrerender({
          pathname: "/blog/hello",
          sourcePage: "/blog/[slug]",
          // parentOutputId defaults to `/app/blog/[slug]`, matching blogTemplate.id
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["web", { name: "web", outputs: [webPage], config: { routes: ["appPages"] } }],
      ["blog", { name: "blog", outputs: [blogTemplate], config: { routes: ["/blog/**"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.poolAssignments["/blog/hello"]).toBe("blog");
  });

  it("detects PPR routes from prerenders", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/dashboard" })],
      prerenders: [
        mockPrerender({
          pathname: "/dashboard",
          // @ts-ignore - mock property
          parentOutputId: "/app/dashboard",
          fallback: {
            filePath: "/app/dist/dashboard.html",
            postponedState: "abc123",
          },
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.pprRoutes["/dashboard"]).toEqual({
      postponedState: "abc123",
      fallbackFilePath: "dist/dashboard.html",
    });
  });

  it.each(["x-next-cache-tags", "X-Next-Cache-Tags"])(
    "captures shell cache tags + revalidate/expire from %s",
    (name) => {
      const outputs = mockOutputs({
        appPages: [mockAppPage({ pathname: "/dashboard" })],
        prerenders: [
          mockPrerender({
            pathname: "/dashboard",
            // @ts-ignore - mock property
            parentOutputId: "/app/dashboard",
            fallback: {
              filePath: "/app/dist/dashboard.html",
              postponedState: "abc123",
              // @ts-ignore - mock property
              initialHeaders: { [name]: "_N_T_/layout,_N_T_/page,_N_T_/dashboard" },
              initialRevalidate: 60,
              initialExpiration: 300,
            },
            config: { renderingMode: "PARTIALLY_STATIC" as any },
          }),
        ],
      });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      const manifest = buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "test123",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.2.0",
        projectDir: "/app",
      });

      expect(manifest.pprRoutes["/dashboard"]).toEqual({
        postponedState: "abc123",
        fallbackFilePath: "dist/dashboard.html",
        initialHeaders: { [name]: "_N_T_/layout,_N_T_/page,_N_T_/dashboard" },
        tags: ["_N_T_/layout", "_N_T_/page", "_N_T_/dashboard"],
        revalidate: 60,
        expire: 300,
      });
    },
  );

  it("excludes PPR routes when postponedState or filePath is missing", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/partial" })],
      prerenders: [
        mockPrerender({
          pathname: "/partial",
          // @ts-ignore - mock property
          parentOutputId: "/app/partial",
          fallback: {
            filePath: undefined,
            postponedState: undefined,
          },
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.pprRoutes["/partial"]).toBeUndefined();
  });

  // N16: `pprRoutes` only carries routes whose build emitted a fallback shell. A PPR-capable
  // route with `fallback: null` still answers with a postponed shell in minimal mode (measured:
  // 1705 B + `x-nextjs-postponed: 1`, no `$RC(` resume, vs `next start`'s 7973 B complete
  // document), so the pool needs a separate list. It is keyed by template with the prerender
  // manifest's `fallbackRootParams` attached, because only the root-param flavour may run
  // NON-minimal — see the RoutingManifest doc comment.
  describe("pprCapableRoutes (N16)", () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-ppr-capable-"));
      mkdirSync(path.join(dir, ".next"), { recursive: true });
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function writePrerenderManifest(manifest: {
      dynamicRoutes?: Record<string, { fallbackRootParams?: unknown }>;
      routes?: Record<string, unknown>;
    }) {
      writeFileSync(
        path.join(dir, ".next", "prerender-manifest.json"),
        JSON.stringify(manifest),
        "utf-8",
      );
    }

    // N16b: the real adapter output always pairs a PARTIALLY_STATIC template with a same-`groupId`
    // `.rsc` PRERENDER sibling that carries the postponed state
    // (build-complete.js:986-991) — the sibling has a `fallback` object with NO `filePath`.
    // These helpers make the fixtures model that pairing, including DISTINCT groupIds per group:
    // `mockPrerender` otherwise defaults groupId to `sourcePage`, which would put a template and
    // its concrete generateStaticParams instances in one group and let a concrete param's
    // postponed state answer for the template.
    function template(
      pathname: string,
      groupId: number,
      overrides: Record<string, unknown> = {},
    ): ReturnType<typeof mockPrerender> {
      return mockPrerender({
        pathname,
        sourcePage: pathname,
        // @ts-ignore - mock property
        groupId,
        // @ts-ignore - mock property
        fallback: null,
        config: { renderingMode: "PARTIALLY_STATIC" as any },
        ...overrides,
      });
    }

    // The sibling upstream emits at build-complete.js:986-991: `filePath: undefined`, and
    // `postponedState: meta.postponed` — present only when the build render postponed.
    function rscSibling(
      pathname: string,
      groupId: number,
      postponedState: string | undefined,
    ): ReturnType<typeof mockPrerender> {
      return mockPrerender({
        pathname: `${pathname}.rsc`,
        sourcePage: pathname,
        // @ts-ignore - mock property
        groupId,
        fallback: { filePath: undefined, postponedState } as any,
        config: { renderingMode: "PARTIALLY_STATIC" as any },
      });
    }

    function build(prerenders: ReturnType<typeof mockPrerender>[], basePath = "") {
      const outputs = mockOutputs({
        appPages: [mockAppPage({ pathname: "/x/[id]" })],
        prerenders,
      });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      return buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "test123",
        basePath,
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.2.0",
        projectDir: dir,
      });
    }

    it("includes a PARTIALLY_STATIC template with fallback: null, which pprRoutes omits", () => {
      writePrerenderManifest({ dynamicRoutes: { "/x/[id]": { fallbackRootParams: [] } } });
      const manifest = build([template("/x/[id]", 1), rscSibling("/x/[id]", 1, undefined)]);
      expect(manifest.pprCapableRoutes).toEqual({
        "/x/[id]": { rootParams: [] },
      });
      expect(manifest.pprRoutes["/x/[id]"]).toBeUndefined();
    });

    // The ROOT params that stopped the build from emitting a shell travel with the entry: they
    // are the only reason the pool may run such a route non-minimal, because upstream keeps
    // unknown root branches blocking and renders a runtime shell per root-param value.
    it("matches base-prefixed outputs to app-relative root parameter metadata", () => {
      writePrerenderManifest({
        dynamicRoutes: { "/[team]/[region]": { fallbackRootParams: ["team", "region"] } },
      });
      const route = "/base/[team]/[region]";
      expect(
        build([template(route, 1), rscSibling(route, 1, undefined)], "/base").pprCapableRoutes,
      ).toEqual({ [route]: { rootParams: ["team", "region"] } });
    });

    it("carries the prerender manifest's fallbackRootParams", () => {
      writePrerenderManifest({
        dynamicRoutes: { "/[lang]/x/[id]": { fallbackRootParams: ["lang"] } },
      });
      const manifest = build([
        template("/[lang]/x/[id]", 1),
        rscSibling("/[lang]/x/[id]", 1, undefined),
      ]);
      expect(manifest.pprCapableRoutes).toEqual({
        "/[lang]/x/[id]": { rootParams: ["lang"] },
      });
    });

    // DISJOINT from pprRoutes, not a superset: a shell-bearing entry is already driven
    // non-minimal via handlerPprInfo.
    it("EXCLUDES routes that already have a build-emitted shell (disjoint from pprRoutes)", () => {
      writePrerenderManifest({ dynamicRoutes: { "/x/[id]": { fallbackRootParams: [] } } });
      const manifest = build([
        template("/x/[id]", 1, {
          fallback: { filePath: "/app/dist/x.html", postponedState: "abc" },
        }),
        rscSibling("/x/[id]", 1, "abc"),
      ]);
      expect(manifest.pprCapableRoutes).toEqual({});
      expect(manifest.pprRoutes["/x/[id]"]).toBeDefined();
    });

    // Only prerender-manifest `dynamicRoutes` members are TEMPLATES. Concrete
    // generateStaticParams instances (`routes`) and the `.rsc`/`.segments/` flight variants are
    // PARTIALLY_STATIC with no fallback of their own; listing them flipped them to non-minimal,
    // which resumed fallback shells upstream expects NOT to be resumed
    // (app-dir/fallback-shells regressed 5 tests).
    it("excludes concrete prerenders and the .rsc / .segments/ flight variants", () => {
      writePrerenderManifest({
        dynamicRoutes: { "/x/[id]": { fallbackRootParams: [] } },
        routes: { "/x/foo": {} },
      });
      const manifest = build([
        template("/x/[id]", 1),
        rscSibling("/x/[id]", 1, undefined),
        // The concrete instance lives in its OWN group (upstream increments prerenderGroupId per
        // route), which is what keeps its postponed state out of the template's flag.
        mockPrerender({
          pathname: "/x/foo",
          sourcePage: "/x/[id]",
          // @ts-ignore - mock property
          groupId: 2,
          // @ts-ignore - mock property
          fallback: null,
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
        mockPrerender({
          pathname: "/x/[id].segments/_tree.segment.rsc",
          sourcePage: "/x/[id]",
          // @ts-ignore - mock property
          groupId: 1,
          // @ts-ignore - mock property
          fallback: null,
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
      ]);
      expect(manifest.pprCapableRoutes).toEqual({
        "/x/[id]": { rootParams: [] },
      });
    });

    it("excludes non-PPR rendering modes", () => {
      writePrerenderManifest({ dynamicRoutes: { "/x/[id]": { fallbackRootParams: [] } } });
      const manifest = build([
        template("/x/[id]", 1, { config: { renderingMode: "STATIC" as any } }),
      ]);
      expect(manifest.pprCapableRoutes).toEqual({});
    });

    // Missing/unreadable manifest must fail toward minimal mode (pre-N16 behavior), never
    // toward "every PPR route is root-param-capable".
    it("is empty when the prerender manifest is absent", () => {
      const manifest = build([template("/x/[id]", 1)]);
      expect(manifest.pprCapableRoutes).toEqual({});
    });
  });

  it("places rsc inside routeGraph", () => {
    const outputs = mockOutputs({ appPages: [mockAppPage({ pathname: "/" })] });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.routeGraph.rsc).toBeDefined();
    expect(manifest.routeGraph.rsc.header).toBe("RSC");
    expect((manifest as any).rsc).toBeUndefined();
  });
});

// Matrix iteration 4 (plans/prerender-matrix-catchup.md): the platform cache key must
// exclude never-enumerable params, and `config.allowQuery` is the build's own statement of
// which params PARTITION the key. Emit it on both PPR maps so dispatch can compute keys.
describe("allowQuery on PPR manifest entries (matrix key registry)", () => {
  it("carries allowQuery on shell-bearing pprRoutes entries", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/m/[lang]/[id]" })],
      prerenders: [
        mockPrerender({
          pathname: "/m/[lang]/[id]",
          fallback: { filePath: "/app/dist/m.html", postponedState: "st" },
          config: {
            renderingMode: "PARTIALLY_STATIC" as any,
            allowQuery: ["lang"],
          },
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });
    expect((manifest.pprRoutes["/m/[lang]/[id]"] as any)?.allowQuery).toEqual(["lang"]);
  });
});

describe("buildRoutingManifest public files", () => {
  // Full-run v4 (custom-routes-catchall, i18n-ignore-rewrite-source-locale): a next.config
  // rewrite whose destination is a PUBLIC file 404'd — the manifest's `pathnames` came only
  // from build outputs, so @next/routing had no filesystem route for `/another.txt` and the
  // rewrite fell through (`next start` serves public files as filesystem routes between
  // beforeFiles and afterFiles). Public pathnames must join the manifest.
  it.each(["", "/base"])("includes public/ files for rewrites under %s", async (basePath) => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const projectDir = mkdtempSync(nodePath.join(os.tmpdir(), "manifest-public-"));
    try {
      mkdirSync(nodePath.join(projectDir, "public", "static"), { recursive: true });
      writeFileSync(nodePath.join(projectDir, "public", "another.txt"), "some text");
      writeFileSync(nodePath.join(projectDir, "public", "static", "data.txt"), "some data...");
      const outputs = mockOutputs({ appPages: [mockAppPage({ pathname: "/hello" })] });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      const manifest = buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "b",
        basePath,
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.2.0",
        projectDir,
      } as any);
      expect(manifest.pathnames).toContain(basePath + "/another.txt");
      expect(manifest.pathnames).toContain(basePath + "/static/data.txt");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("inherits poolAssignments['/'] from '/index' before defaultPool fallback", () => {
    const apiOut = mockPagesApi({ pathname: "/api/ping" });
    const indexOut = mockPage({ pathname: "/index" });
    const outputs = mockOutputs({ pagesApi: [apiOut], pages: [indexOut] });
    const pools = new Map<string, PoolDefinition>([
      ["api", { name: "api", outputs: [apiOut], config: { routes: ["/api/**"] } }],
      ["pages", { name: "pages", outputs: [indexOut], config: { routes: ["pages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });
    expect(manifest.poolAssignments["/index"]).toBe("pages");
    expect(manifest.poolAssignments["/"]).toBe("pages");
  });

  it("wraps partial (?i:...) route regexes without double-wrapping already wrapped regexes", () => {
    const outputs = mockOutputs({ appPages: [mockAppPage({ pathname: "/" })] });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const routing = mockRouting({
      beforeFiles: [
        { sourceRegex: "(?i:^/already$)", destination: "/a" },
        { sourceRegex: "(?i:^/foo)/bar$", destination: "/b" },
        { sourceRegex: "(?i:^/a)|^/b$", destination: "/c" },
      ] as any,
    });
    const manifest = buildRoutingManifest({
      routing,
      outputs,
      pools,
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });
    expect(manifest.routeGraph.beforeFiles.map((r) => r.sourceRegex)).toEqual([
      "(?i:^/already$)",
      "(?i:(?i:^/foo)/bar$)",
      "(?i:(?i:^/a)|^/b$)",
    ]);
  });

  it.each([
    "beforeMiddleware",
    "beforeFiles",
    "afterFiles",
    "dynamicRoutes",
    "onMatch",
    "fallback",
  ] as const)(
    "fails the build on backtracking routeGraph.%s has/missing conditions (CWE-1333)",
    (bucket) => {
      const outputs = mockOutputs({ appPages: [mockAppPage({ pathname: "/" })] });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      for (const field of ["has", "missing"] as const) {
        const routing = mockRouting({
          [bucket]: [
            {
              sourceRegex: "^/guarded$",
              [field]: [{ type: "header", key: "x-val", value: "^(a+)+$" }],
            },
          ] as any,
        });
        expect(() =>
          buildRoutingManifest({
            routing,
            outputs,
            pools,
            buildId: "b",
            basePath: "",
            i18n: null,
            trailingSlash: false,
            nextVersion: "16.5.1",
            projectDir: "/app",
          }),
        ).toThrow(new RegExp(`routeGraph\\.${bucket}.*unsafe ${field}\\.header`, "i"));
      }
    },
  );

  it("fails the build on backtracking middleware matcher sourceRegex (CWE-1333)", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/" })],
      middleware: {
        id: "/middleware",
        pathname: "/middleware",
        filePath: "/app/.next/server/middleware.js",
        runtime: "nodejs",
        config: {
          matchers: [{ source: "/(a+)+", sourceRegex: "^/(a+)+$" }],
        },
      } as any,
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    expect(() =>
      buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "b",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.3.8",
        projectDir: "/app",
      }),
    ).toThrow(/unsafe sourceRegex/i);
  });

  it.each([
    "beforeMiddleware",
    "beforeFiles",
    "afterFiles",
    "dynamicRoutes",
    "onMatch",
    "fallback",
  ] as const)("fails the build on backtracking routeGraph.%s sourceRegex (CWE-1333)", (bucket) => {
    const outputs = mockOutputs({ appPages: [mockAppPage({ pathname: "/" })] });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const routing = mockRouting({
      [bucket]: [{ source: "/bad", sourceRegex: "^/(a+)+$", destination: "/dest" }] as any,
    });
    expect(() =>
      buildRoutingManifest({
        routing,
        outputs,
        pools,
        buildId: "b",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.3.8",
        projectDir: "/app",
      }),
    ).toThrow(new RegExp(`routeGraph\\.${bucket}\\[0\\].*unsafe sourceRegex`, "i"));
  });

  it("allows linear Next.js catch-all and negative-lookahead sourceRegexes", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/" })],
      middleware: {
        id: "/middleware",
        pathname: "/middleware",
        filePath: "/app/.next/server/middleware.js",
        runtime: "nodejs",
        config: {
          matchers: [
            {
              source: "/((?!_next/static|_next/image|favicon.ico).*)",
              sourceRegex: "^/((?!_next/static|_next/image|favicon\\.ico).*)$",
            },
          ],
        },
      } as any,
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const routing = mockRouting({
      dynamicRoutes: [
        {
          source: "/docs/[...slug]",
          sourceRegex: "^\\/docs\\/((?:[^\\/]+?)(?:\\/(?:[^\\/]+?))*)$",
        },
      ] as any,
    });
    expect(() =>
      buildRoutingManifest({
        routing,
        outputs,
        pools,
        buildId: "b",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.3.8",
        projectDir: "/app",
      }),
    ).not.toThrow();
  });

  it("allows real Next.js getMiddlewareMatchers, getNamedRouteRegex, redirects, and onMatch patterns while catching evil matchers", async () => {
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    const { getMiddlewareMatchers } = req("next/dist/build/analysis/get-page-static-info") as {
      getMiddlewareMatchers: (
        matchers: string[],
        opts: { nextConfig: Record<string, unknown> },
      ) => Array<{ regexp: string; originalSource: string }>;
    };
    const { getNamedRouteRegex } = req("next/dist/shared/lib/router/utils/route-regex") as {
      getNamedRouteRegex: (
        route: string,
        opts: { prefixRouteKeys: boolean },
      ) => { namedRegex: string };
    };
    const { convertRedirects, convertRewrites } = req(
      "next/dist/compiled/@vercel/routing-utils",
    ) as {
      convertRedirects: (
        items: Array<{ source: string; destination: string; permanent: boolean }>,
        status: number,
      ) => Array<{ src: string }>;
      convertRewrites: (
        items: Array<{ source: string; destination: string }>,
        locales: string[],
      ) => Array<{ src: string }>;
    };
    const { modifyRouteRegex } = req("next/dist/lib/redirect-status") as {
      modifyRouteRegex: (regex: string) => string;
    };

    const realMatchers = getMiddlewareMatchers(
      [
        "/about",
        "/((?!api|_next/static|_next/image|favicon.ico).*)",
        "/dashboard/:path*",
        "/blog/:slug",
        "/:path*",
        "/api/:path+",
      ],
      { nextConfig: {} },
    );
    const realDynamicRoutes = [
      "/blog/[slug]",
      "/docs/[...slug]",
      "/shop/[[...cat]]",
      "/[lang]/items/[id]/[...rest]",
    ].flatMap((route) => {
      const base = getNamedRouteRegex(route, { prefixRouteKeys: true }).namedRegex.replace(
        "^",
        "^[/]?",
      );
      return [
        { source: route, sourceRegex: base },
        {
          source: `${route}.rsc`,
          sourceRegex: base.replace(
            "(?:/)?$",
            "(?<rscSuffix>\\.rsc|\\.segments/.+\\.segment\\.rsc)(?:/)?$",
          ),
        },
      ];
    });
    const realRedirects = convertRedirects(
      [
        { source: "/old/:path*", destination: "/new/:path*", permanent: true },
        { source: "/docs/:slug+", destination: "/v2/:slug+", permanent: true },
      ],
      307,
    ).map((r) => ({ source: r.src, sourceRegex: modifyRouteRegex(r.src), destination: "/new" }));

    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/" })],
      middleware: {
        id: "/middleware",
        pathname: "/middleware",
        filePath: "/app/.next/server/middleware.js",
        runtime: "nodejs",
        config: {
          matchers: realMatchers.map((m) => ({ source: m.originalSource, sourceRegex: m.regexp })),
        },
      } as any,
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const routing = mockRouting({
      beforeMiddleware: [
        ...realRedirects,
        {
          source: "/:file((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/]+\\.\\w+)/",
          sourceRegex: "^(?:\\/((?!\\.well-known(?:\\/.*)?)(?:[^/]+\\/)*[^/]+\\.\\w+))\\/$",
          destination: "/$file",
        },
        {
          source: "/:path((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/\\.]+)",
          sourceRegex: "^(?:\\/((?!\\.well-known(?:\\/.*)?)(?:[^/]+\\/)*[^/\\.]+))$",
          destination: "/$path/",
        },
      ] as any,
      dynamicRoutes: [
        // Next 16.5 build-complete emits positional suffix captures with
        // and without the empty document alternative (collapseAdapterRoutes).
        {
          source: "/edge-catchall/[[...slug]]",
          sourceRegex:
            "^[/]?/edge\\-catchall(?:/(?<nxtPslug>.+?))?(\\.rsc|\\.segments/.+\\.segment\\.rsc|)(?:/)?$",
        },
        {
          source: "/[...slug].rsc",
          sourceRegex: "^[/]?/(?<nxtPslug>.+?)(\\.rsc|\\.segments/.+\\.segment\\.rsc)(?:/)?$",
        },
        ...realDynamicRoutes,
        {
          source: "/[...catchAll].rsc",
          sourceRegex:
            "^[/]?/(?<nxtPcatchAll>.+?)(?<rscSuffix>\\.rsc|\\.segments/.+\\.segment\\.rsc)(?:/)?$",
        },
        {
          source: "/[[...slug]].rsc",
          sourceRegex:
            "^[/]?(?:/(?<nxtPslug>.+?))?(?<rscSuffix>\\.rsc|\\.segments/.+\\.segment\\.rsc)(?:/)?$",
        },
        {
          source: "/[...slug]",
          sourceRegex: "^/_next/data/build\\-TfctsWXpff2fKS[/]?/(?<nxtPslug>.+?)\\.json(?:/)?$",
        },
        {
          source: "/[[...optionalName]]",
          sourceRegex:
            "^/docs/_next/data/build\\-TfctsWXpff2fKS[/]?(?:/(?<nxtPoptionalName>.+?))?\\.json(?:/)?$",
        },
      ] as any,
      onMatch: [
        {
          sourceRegex:
            "/_next/static/(?:[^/]+/pages|pages|chunks|immutable|runtime|css|image|media|build123)/.+",
          headers: { "cache-control": "public,max-age=31536000,immutable" },
        },
      ] as any,
    });

    outputs.middleware!.config.matchers!.push({
      source: "/base/path/((?!_next|favicon.ico).*)",
      sourceRegex:
        "^\\/base\\/path(?:\\/(_next\\/data\\/[^/]{1,}))?(?:\\/((?!_next|favicon.ico).*))(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$",
    } as any);

    expect(() =>
      buildRoutingManifest({
        routing,
        outputs,
        pools,
        buildId: "build123",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.3.8",
        projectDir: "/app",
      }),
    ).not.toThrow();

    // Real Next.js compiled nested-repetition matcher & rewrite must still be rejected.
    const [evilMw] = getMiddlewareMatchers(["/:path((?:a+)+)"], { nextConfig: {} });
    expect(() =>
      buildRoutingManifest({
        routing: mockRouting(),
        outputs: mockOutputs({
          appPages: [mockAppPage({ pathname: "/" })],
          middleware: {
            id: "/middleware",
            pathname: "/middleware",
            filePath: "/app/.next/server/middleware.js",
            runtime: "nodejs",
            config: {
              matchers: [{ source: evilMw!.originalSource, sourceRegex: evilMw!.regexp }],
            },
          } as any,
        }),
        pools,
        buildId: "build123",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.3.8",
        projectDir: "/app",
      }),
    ).toThrow(/unsafe sourceRegex/i);

    const [evilRewrite] = convertRewrites(
      [{ source: "/bad/:x((?:a|aa)+)", destination: "/ok" }],
      [],
    );
    expect(() =>
      buildRoutingManifest({
        routing: mockRouting({
          beforeFiles: [
            {
              source: "/bad/:x((?:a|aa)+)",
              sourceRegex: modifyRouteRegex(evilRewrite!.src),
              destination: "/ok",
            },
          ] as any,
        }),
        outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/" })] }),
        pools,
        buildId: "build123",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.3.8",
        projectDir: "/app",
      }),
    ).toThrow(/routeGraph\.beforeFiles\[0\].*unsafe sourceRegex/i);
  });
});
