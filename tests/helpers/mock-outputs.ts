// tests/helpers/mock-outputs.ts
import type { AdapterOutput, AdapterOutputs, BuildCompleteContext } from "../../src/types.js";

export function mockAppPage(
  overrides: Partial<AdapterOutput["APP_PAGE"]> = {},
): AdapterOutput["APP_PAGE"] {
  return {
    id: overrides.id ?? `/app${overrides.pathname ?? "/page"}`,
    filePath: overrides.filePath ?? `/dist/server/app${overrides.pathname ?? "/page"}.js`,
    pathname: overrides.pathname ?? "/page",
    sourcePage: overrides.sourcePage ?? "/page",
    runtime: overrides.runtime ?? "nodejs",
    assets: overrides.assets ?? {},
    assetsHashes: overrides.assetsHashes ?? {},
    type: 4 as any, // AdapterOutputType.APP_PAGE
    config: overrides.config ?? {},
  };
}

export function mockAppRoute(
  overrides: Partial<AdapterOutput["APP_ROUTE"]> = {},
): AdapterOutput["APP_ROUTE"] {
  return {
    id: overrides.id ?? `/app${overrides.pathname ?? "/api/hello"}`,
    filePath: overrides.filePath ?? `/dist/server/app${overrides.pathname ?? "/api/hello"}.js`,
    pathname: overrides.pathname ?? "/api/hello",
    sourcePage: overrides.sourcePage ?? "/api/hello",
    runtime: overrides.runtime ?? "nodejs",
    assets: overrides.assets ?? {},
    assetsHashes: overrides.assetsHashes ?? {},
    type: 5 as any, // AdapterOutputType.APP_ROUTE
    config: overrides.config ?? {},
  };
}

export function mockPage(overrides: Partial<AdapterOutput["PAGES"]> = {}): AdapterOutput["PAGES"] {
  return {
    id: overrides.id ?? `/pages${overrides.pathname ?? "/page"}`,
    filePath: overrides.filePath ?? `/dist/server/pages${overrides.pathname ?? "/page"}.js`,
    pathname: overrides.pathname ?? "/page",
    runtime: overrides.runtime ?? "nodejs",
    assets: overrides.assets ?? {},
    type: "PAGES" as any, // AdapterOutputType.PAGES
    config: overrides.config ?? {},
  } as AdapterOutput["PAGES"];
}

export function mockPagesApi(
  overrides: Partial<AdapterOutput["PAGES_API"]> = {},
): AdapterOutput["PAGES_API"] {
  return {
    id: overrides.id ?? `/pages${overrides.pathname ?? "/api/hello"}`,
    filePath: overrides.filePath ?? `/dist/server/pages${overrides.pathname ?? "/api/hello"}.js`,
    pathname: overrides.pathname ?? "/api/hello",
    runtime: overrides.runtime ?? "nodejs",
    assets: overrides.assets ?? {},
    type: "PAGES_API" as any, // AdapterOutputType.PAGES_API
    config: overrides.config ?? {},
  } as AdapterOutput["PAGES_API"];
}

export function mockStaticFile(
  overrides: Partial<AdapterOutput["STATIC_FILE"]> = {},
): AdapterOutput["STATIC_FILE"] {
  return {
    id: overrides.id ?? `static:${overrides.pathname ?? "/_next/static/chunk.js"}`,
    filePath: overrides.filePath ?? `/dist${overrides.pathname ?? "/_next/static/chunk.js"}`,
    pathname: overrides.pathname ?? "/_next/static/chunk.js",
    immutableHash: overrides.immutableHash,
    type: 7 as any, // AdapterOutputType.STATIC_FILE
  };
}

export function mockPrerender(
  overrides: Partial<AdapterOutput["PRERENDER"]> & {
    filePath?: string;
    sourcePage?: string;
  } = {},
): AdapterOutput["PRERENDER"] {
  return {
    id: overrides.id ?? `prerender:${overrides.pathname ?? "/blog/post"}`,
    filePath: overrides.filePath ?? `/dist/server/pages${overrides.pathname ?? "/blog/post"}.html`,
    pathname: overrides.pathname ?? "/blog/post",
    sourcePage: overrides.sourcePage ?? "/blog/[slug]",
    type: 6 as any, // AdapterOutputType.PRERENDER
    config: overrides.config ?? {},
    fallback: overrides.fallback,
    parentOutputId: overrides.parentOutputId ?? `/app${overrides.sourcePage ?? "/blog/[slug]"}`,
    groupId: overrides.groupId ?? overrides.sourcePage ?? "/blog/[slug]",
  } as unknown as AdapterOutput["PRERENDER"];
}

export function mockOutputs(overrides: Partial<AdapterOutputs> = {}): AdapterOutputs {
  return {
    appPages: overrides.appPages ?? [],
    appRoutes: overrides.appRoutes ?? [],
    pages: overrides.pages ?? [],
    pagesApi: overrides.pagesApi ?? [],
    prerenders: overrides.prerenders ?? [],
    staticFiles: overrides.staticFiles ?? [],
    ...(overrides.middleware !== undefined ? { middleware: overrides.middleware } : {}),
  };
}

export function mockRouting(
  overrides: Partial<BuildCompleteContext["routing"]> = {},
): BuildCompleteContext["routing"] {
  return {
    beforeMiddleware: overrides.beforeMiddleware ?? [],
    middlewareMatchers: overrides.middlewareMatchers ?? [],
    beforeFiles: overrides.beforeFiles ?? [],
    afterFiles: overrides.afterFiles ?? [],
    dynamicRoutes: overrides.dynamicRoutes ?? [],
    onMatch: overrides.onMatch ?? [],
    fallback: overrides.fallback ?? [],
    shouldNormalizeNextData: overrides.shouldNormalizeNextData ?? false,
    rsc:
      overrides.rsc ??
      ({
        header: "RSC",
        varyHeader: "RSC, Next-Router-State-Tree, Next-Router-Prefetch",
        contentType: "text/x-component",
        suffix: ".rsc",
        prefetchHeader: "Next-Router-Prefetch",
        didPostponeHeader: "x-nextjs-postponed",
      } as unknown as BuildCompleteContext["routing"]["rsc"]),
  };
}
