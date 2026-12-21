// src/pool-server/handler-loader.ts
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import path from "node:path";
import type { ResponseCacheOwner } from "next/dist/server/lib/route-cache-key.js";
import { PINNED_NEXT_CANARY } from "../next-runtime/version.js";
import type { PoolManifest } from "../types.js";

export type ArtifactRouteHandler = (...args: unknown[]) => unknown;
type LoadedModule = Record<string, unknown>;
type LoadModuleFn = (entrypointPath: string) => Promise<LoadedModule>;

type IncrementalCacheWriter = {
  requestHeaders?: Record<string, string | string[] | undefined>;
  set?: (key: string, value: unknown, ctx: Record<string, unknown>) => Promise<void>;
};
type IncrementalResponseEntry = {
  cacheControl?: unknown;
  isStale?: boolean | -1;
  value?: { kind?: string };
} | null;
type ResponseGeneratorContext = Record<string, unknown> & { forceStaticRender?: boolean };
type ResponseGenerator = (context: ResponseGeneratorContext) => unknown;
type HandleRevalidate = (
  key: string,
  incrementalCache: IncrementalCacheWriter,
  isRoutePPREnabled: boolean,
  isFallback: boolean,
  responseGenerator: ResponseGenerator,
  previousIncrementalCacheEntry: IncrementalResponseEntry,
  hasResolved: boolean,
) => Promise<IncrementalResponseEntry>;

// Normalize a Turbopack _ENTRIES key (`middleware_app/api/edge/route`,
// `middleware_pages/api/foo`, `middleware_app/(group)/dashboard/page`) to the public
// route pathname it serves, so a route can select ITS OWN entry from the
// process-global registry. Returns null when the key doesn't look like a route entry.
function entryKeyToPathname(entryKey: string): string | null {
  let name = entryKey.startsWith("middleware_") ? entryKey.slice("middleware_".length) : entryKey;
  if (name.startsWith("app/") || name === "app") name = name.slice("app".length);
  else if (name.startsWith("pages/") || name === "pages") name = name.slice("pages".length);
  else return null;
  // Route groups `(group)` and parallel-route slots `@slot` are invisible in the URL.
  // N17: anchor both strips to a WHOLE segment. `(group)` and `@slot` are invisible in the URL,
  // but an interception marker is GLUED to its segment (`(...)post`, `(.)modal`) and must
  // survive — unanchored, `/foo/@modal/(...)post/[id]/page` collapsed to `/foo/[id]/page`, so
  // the interception route was never found AND the bogus key could shadow a real `/foo/[id]`.
  name = name.replace(/\/\([^/]*\)(?=\/|$)/g, "").replace(/\/@[^/]+(?=\/|$)/g, "");
  // App Router entries end in the file kind; the route itself is the dirname.
  name = name.replace(/\/(route|page)$/, "");
  if (!name.startsWith("/")) name = `/${name}`;
  return name === "/index" || name === "" ? "/" : name;
}

function routePathnamesEqual(a: string, b: string): boolean {
  const normalize = (p: string) => (p === "/index" || p === "" ? "/" : p);
  return normalize(a) === normalize(b);
}

// Same resolution order as AWS adapter: handler, default, default.handler, default.fetch, fetch
export function resolveRouteHandlerExport(
  module: LoadedModule,
  routePathname?: string,
): ArtifactRouteHandler {
  if (typeof module.handler === "function") return module.handler as ArtifactRouteHandler;
  if (typeof module.default === "function") return module.default as ArtifactRouteHandler;
  if (module.default && typeof module.default === "object") {
    const nested = module.default as Record<string, unknown>;
    if (typeof nested.handler === "function") return nested.handler as ArtifactRouteHandler;
    if (typeof nested.fetch === "function") return nested.fetch as ArtifactRouteHandler;
  }
  if (typeof module.fetch === "function") return module.fetch as ArtifactRouteHandler;

  // App Router route modules compiled by Turbopack may export routeModule with a handle method
  if (module.routeModule && typeof module.routeModule === "object") {
    const rm = module.routeModule as Record<string, unknown>;
    if (typeof rm.handle === "function") {
      return (rm.handle as ArtifactRouteHandler).bind(module.routeModule);
    }
    if (typeof rm.render === "function") {
      return (rm.render as ArtifactRouteHandler).bind(module.routeModule);
    }
  }

  // Edge runtime modules compiled by Turbopack register in globalThis._ENTRIES.
  // The registry is PROCESS-global and CUMULATIVE: once two edge modules are loaded
  // it holds both routes' entries, and taking "the" entry could resolve ANOTHER
  // route's handler. The keys embed the route's build path (e.g.
  // `middleware_app/api/edge/route`), so select the entry matching THIS route's
  // pathname. A pool with several edge routes must not 500 on the second one (the
  // old exactly-one gate did exactly that). Fall back to a lone registered entry
  // when the key format doesn't match (unambiguous); with genuine ambiguity — no
  // matching key among several entries, or several matching keys — fail loudly
  // (the throw below names the module's actual exports) rather than serve the
  // wrong route.
  const entries = (globalThis as Record<string, unknown>)._ENTRIES as
    | Record<string, Record<string, unknown>>
    | undefined;
  if (entries) {
    const keys = Object.keys(entries);
    const fromEntry = (key: string): ArtifactRouteHandler | undefined => {
      const entry = entries[key];
      if (typeof entry?.default === "function") return entry.default as ArtifactRouteHandler;
      if (typeof entry?.handler === "function") return entry.handler as ArtifactRouteHandler;
      return undefined;
    };
    const matches = routePathname
      ? keys.filter((key) => {
          const keyPathname = entryKeyToPathname(key);
          return keyPathname !== null && routePathnamesEqual(keyPathname, routePathname);
        })
      : [];
    if (matches.length === 1) {
      const handler = fromEntry(matches[0]!);
      if (handler) return handler;
    } else if (matches.length === 0 && keys.length === 1) {
      const handler = fromEntry(keys[0]!);
      if (handler) return handler;
    }
  }

  const exportKeys = Object.keys(module);
  const exportTypes = exportKeys.map((k) => `${k}:${typeof module[k]}`).join(", ");
  // Also dump nested default keys if it's an object
  let defaultInfo = "";
  if (module.default && typeof module.default === "object") {
    const dk = Object.keys(module.default as Record<string, unknown>);
    const dt = dk
      .map((k) => `${k}:${typeof (module.default as Record<string, unknown>)[k]}`)
      .join(", ");
    defaultInfo = ` default={${dt}}`;
  }
  throw new Error(
    `Could not find a valid handler export (handler, default, fetch) in the module. ` +
      `Exports: [${exportTypes}]${defaultInfo}`,
  );
}

/**
 * Resolve Next's generated adapter-facing WebSocket entrypoint.
 *
 * The public Route Handler API remains a normal `GET` that may eventually return
 * `NextResponse.upgrade()`. Next compiles that API into an additive `upgradeHandler` export for
 * adapters that own a persistent Node.js server. Do not inspect `routeModule.userland` here: a
 * user-authored export with that name is not the adapter contract, and accepting it would let a
 * fixture pass without proving that Next generated the real entrypoint.
 *
 * Dynamic `import()` of a CommonJS route can expose `module.exports` under `default`, hence the
 * one wrapper shape in addition to the canonical top-level export.
 */
export function resolveUpgradeHandlerExport(
  module: LoadedModule,
): ArtifactRouteHandler | undefined {
  if (typeof module.upgradeHandler === "function") {
    return module.upgradeHandler as ArtifactRouteHandler;
  }
  if (module.default && typeof module.default === "object") {
    const nested = module.default as Record<string, unknown>;
    if (typeof nested.upgradeHandler === "function") {
      return nested.upgradeHandler as ArtifactRouteHandler;
    }
  }
  return undefined;
}

function routeModuleOf(module: LoadedModule) {
  type RouteModuleish = {
    getResponseCache?: (req: unknown) => unknown;
    cacheOwner?: ResponseCacheOwner;
  };
  const candidates = module as {
    routeModule?: RouteModuleish;
    default?: { routeModule?: RouteModuleish };
  };
  // The template exports `routeModule` at top level; some bundlings put the real exports
  // on `default`. Older artifacts without this route-module contract have nothing to un-latch.
  return candidates.routeModule ?? candidates.default?.routeModule;
}

/**
 * Un-latch the route module's ResponseCache mode (the rdc stale-forever root cause):
 * `RouteModule.getResponseCache` lazily constructs `new ResponseCache(minimalMode)` ONCE
 * per instance (route-module.ts:1101), latching the FIRST request's mode for the process
 * lifetime — and this loader caches the module for the process lifetime. ResponseCache
 * skips the incremental-cache write under minimal mode (response-cache/index.ts:493), so a
 * pod whose first hit on a route was a MINIMAL document render never persisted a
 * background revalidation again: measured as resume-data-cache serving stale >12s on cold
 * pods while byte-identical request sequences passed on warmed ones. Replace the accessor
 * with one that keys a ResponseCache instance per MODE off the live request's meta —
 * minimal requests keep skip-write semantics (the platform owns those entries), and the
 * Batcher dedupe survives within each mode.
 */
function unlatchResponseCache(
  module: LoadedModule,
  responseCacheCtor: () => new (minimalMode: boolean, owner?: ResponseCacheOwner) => unknown,
  rscHeader: string,
): void {
  const rm = routeModuleOf(module);
  if (!rm || typeof rm.getResponseCache !== "function") return;
  const META = Symbol.for("NextInternalRequestMeta");
  const perMode = new Map<boolean, unknown>();
  rm.getResponseCache = (req: unknown): unknown => {
    const minimal = !!(
      req as { [key: symbol]: { minimalMode?: boolean } | undefined } | undefined
    )?.[META]?.minimalMode;
    let rc = perMode.get(minimal);
    if (!rc) {
      const ResponseCacheCtor = responseCacheCtor();
      rc = new ResponseCacheCtor(minimal, rm.cacheOwner);
      const inst = rc as { handleRevalidate?: HandleRevalidate };
      // Next 16.3's public get() normally reaches revalidate(), but a PPR prefetch miss calls
      // handleRevalidate() directly. Wrap the common conversion seam so both paths persist the
      // platform-owned minimal-mode entry. This private positional signature is verified against
      // the supported Next runtime when a route first requests its cache; it is not public API.
      const orig = inst.handleRevalidate?.bind(inst);
      if (!orig) {
        throw new Error(
          "Unsupported Next.js ResponseCache contract: handleRevalidate is unavailable; " +
            "refusing to run because PPR cache persistence would be incorrect",
        );
      }
      inst.handleRevalidate = async (
        key,
        incrementalCache,
        isRoutePPREnabled,
        isFallback,
        responseGenerator,
        previousIncrementalCacheEntry,
        hasResolved,
      ) => {
        // A dynamic RSC request first starts a normal background revalidation, then discovers
        // the stale APP_PAGE/RDC and schedules the required force-static regeneration. Both use
        // Next's pathname-only revalidate batcher, so the second generator joins the first and
        // never runs. Force the FIRST generator static at this exact seam: it cannot resume from
        // the stale page's embedded fetch/use-cache RDC, and its nested stale reads refresh
        // synchronously before the new APP_PAGE is persisted.
        const requestRsc = incrementalCache.requestHeaders?.[rscHeader.toLowerCase()];
        const staleDynamicRscAppPage =
          !minimal &&
          requestRsc === "1" &&
          isRoutePPREnabled &&
          (previousIncrementalCacheEntry?.isStale === true ||
            previousIncrementalCacheEntry?.isStale === -1) &&
          previousIncrementalCacheEntry.value?.kind === "APP_PAGE";
        const effectiveGenerator: ResponseGenerator = staleDynamicRscAppPage
          ? (context) => responseGenerator({ ...context, forceStaticRender: true })
          : responseGenerator;
        const out = await orig(
          key,
          incrementalCache,
          isRoutePPREnabled,
          isFallback,
          effectiveGenerator,
          previousIncrementalCacheEntry,
          hasResolved,
        );

        // Next deliberately skips incrementalCache.set under minimal mode because the
        // deployment platform owns persistence. The pool is that platform: for a PPR
        // APP_PAGE, persist the already-converted incremental value through the registered
        // handler. Keep every other minimal response uncached.
        if (minimal && isRoutePPREnabled && out?.cacheControl && out.value?.kind === "APP_PAGE") {
          if (typeof incrementalCache?.set === "function") {
            try {
              await incrementalCache.set(key, out.value, {
                cacheControl: out.cacheControl,
                ...(rm.cacheOwner ? { route: rm.cacheOwner, kind: "APP_PAGE" } : {}),
                isFallback,
                isRoutePPREnabled: true,
              });
            } catch (error) {
              // Cache failure must not fail the request. The registered handler logs its own
              // storage errors; this also covers a foreign/older handler throwing at the seam.
              console.error("[pool-server] minimal PPR cache write failed:", error);
            }
          }
        }

        return out;
      };
      perMode.set(minimal, rc);
    }
    return rc;
  };
}

/** Resolve Next's ResponseCache class through the app's own Next.js module graph. */
function defaultResponseCacheCtor(): new (
  minimalMode: boolean,
  owner?: ResponseCacheOwner,
) => unknown {
  try {
    const req = createRequire(path.resolve(process.cwd(), "package.json"));
    const mod = req("next/dist/server/response-cache") as {
      default?: new (minimalMode: boolean, owner?: ResponseCacheOwner) => unknown;
    };
    if (typeof mod.default === "function") {
      const { version } = req("next/package.json") as { version: string };
      if (version === PINNED_NEXT_CANARY) return mod.default;
      const Ctor =
        mod.default as unknown as typeof import("next/dist/server/response-cache/index.js").default;
      // Preserve Next 16.3.8's module identity when replacing its per-module latch.
      // A pathname alone loses App groups/slots and can cross route cache boundaries.
      return class {
        constructor(minimalMode: boolean, owner?: ResponseCacheOwner) {
          if (!owner)
            throw new Error("Unsupported Next.js route module: cacheOwner is unavailable");
          return new Ctor({ minimalMode, route: owner });
        }
      };
    }
    throw new Error("default export is not a constructor");
  } catch (error) {
    throw new Error(
      "Unsupported Next.js ResponseCache contract: unable to load next/dist/server/response-cache",
      { cause: error },
    );
  }
}

export function createHandlerLoader(
  manifest: PoolManifest,
  loadModule: LoadModuleFn = (p) => import(pathToFileURL(path.resolve(process.cwd(), p)).href),
  options?: {
    responseCacheCtor?: new (minimalMode: boolean, owner?: ResponseCacheOwner) => unknown;
    rscHeader?: string;
  },
) {
  let resolvedCtor: (new (minimalMode: boolean, owner?: ResponseCacheOwner) => unknown) | undefined;
  const responseCacheCtor = (): new (
    minimalMode: boolean,
    owner?: ResponseCacheOwner,
  ) => unknown => {
    if (options?.responseCacheCtor) return options.responseCacheCtor;
    return (resolvedCtor ??= defaultResponseCacheCtor());
  };
  // Cache the imported module rather than only its HTTP handler. HTTP and WebSocket dispatch are
  // two entrypoints on the SAME generated route module and must share initialization, module state,
  // route-wide WebSocket peer tracking, and the ResponseCache patch below.
  let routeKey:
    | typeof import("next/dist/server/lib/route-cache-key.js").getRouteCacheKey
    | undefined;
  const moduleCache = new Map<string, Promise<LoadedModule>>();
  const handlerCache = new Map<
    string,
    { promise: Promise<ArtifactRouteHandler>; modulePromise: Promise<LoadedModule> }
  >();

  function loadModuleForOutput(outputId: string): Promise<LoadedModule> {
    const output = manifest.outputs[outputId];
    if (!output) {
      return Promise.reject(
        new Error(`Unknown output ID: ${outputId} for pool ${manifest.poolName}`),
      );
    }
    const moduleKey = output.filePath;
    const cached = moduleCache.get(moduleKey);
    if (cached) return cached;

    const promise = loadModule(output.filePath).then(async (module): Promise<LoadedModule> => {
      // Turbopack modules with top-level await (e.g., Genkit, heavy async deps) may export a
      // Promise as module.exports. Await it to get the real exports.
      let resolved: LoadedModule = module;
      const defaultExport = module.default;
      if (defaultExport instanceof Promise) {
        resolved = (await defaultExport) as LoadedModule;
      } else if (
        defaultExport &&
        typeof defaultExport === "object" &&
        Object.getPrototypeOf(defaultExport)?.constructor?.name === "Promise"
      ) {
        resolved = await (defaultExport as Promise<LoadedModule>);
      }
      // Only generated route modules expose getResponseCache. Keep the private Next.js import
      // behind that shape check so middleware, edge, and plain route-handler modules can load
      // without depending on an implementation detail they never use.
      unlatchResponseCache(
        resolved,
        responseCacheCtor,
        (options?.rscHeader ?? "rsc").toLowerCase(),
      );
      return resolved;
    });
    // A transient import failure must not poison either transport for the life of the pod.
    // Evict dependent handlerCache entries in the same rejection reaction as moduleCache so a
    // concurrent `loadUpgrade()` caller that catches this rejection and immediately retries
    // `load()` cannot observe a stale rejected handler promise before its own `.catch()` runs.
    promise.catch(() => {
      if (moduleCache.get(moduleKey) === promise) {
        moduleCache.delete(moduleKey);
        for (const [id, entry] of handlerCache) {
          if (entry.modulePromise === promise) handlerCache.delete(id);
        }
      }
    });
    moduleCache.set(moduleKey, promise);
    return promise;
  }

  return {
    // Read the same identity that Next uses for writes. App groups and slots cannot
    // be inferred from the public pathname. Never retry an owner miss under a raw key.
    async storedKey(outputId: string, pathname: string): Promise<string> {
      const owner = routeModuleOf(await loadModuleForOutput(outputId))?.cacheOwner;
      if (!owner) return pathname === "/" ? "/index" : pathname;
      if (!routeKey) {
        const req = createRequire(path.resolve(process.cwd(), "package.json"));
        routeKey = (
          req(
            "next/dist/server/lib/route-cache-key",
          ) as typeof import("next/dist/server/lib/route-cache-key.js")
        ).getRouteCacheKey;
      }
      return routeKey(pathname, owner);
    },

    async load(outputId: string): Promise<ArtifactRouteHandler> {
      const cached = handlerCache.get(outputId);
      if (cached) return cached.promise;

      const output = manifest.outputs[outputId];
      if (!output) {
        throw new Error(`Unknown output ID: ${outputId} for pool ${manifest.poolName}`);
      }

      const modulePromise = loadModuleForOutput(outputId);
      const promise = modulePromise.then((resolved): ArtifactRouteHandler => {
        try {
          // The route's own pathname keys the _ENTRIES fallback — the registry is
          // process-global, so a pool with several edge routes must select by key.
          return resolveRouteHandlerExport(resolved, output.pathname);
        } catch (err) {
          throw new Error(
            `Failed to resolve handler for outputId="${outputId}" ` +
              `filePath="${output.filePath}": ${(err as Error).message}`,
          );
        }
      });
      // Handler-shape failures are retryable too. The module stays imported, but a later call can
      // observe a generated registry entry that completed initialization in the meantime.
      const entry = { promise, modulePromise };
      promise.catch(() => {
        if (handlerCache.get(outputId) === entry) handlerCache.delete(outputId);
      });
      handlerCache.set(outputId, entry);
      return promise;
    },

    /**
     * Load the optional generated WebSocket entrypoint. `undefined` is an ordinary HTTP-only route,
     * not a module failure. Unknown outputs remain loud, matching `load()`.
     */
    async loadUpgrade(outputId: string): Promise<ArtifactRouteHandler | undefined> {
      if (!manifest.outputs[outputId]) {
        throw new Error(`Unknown output ID: ${outputId} for pool ${manifest.poolName}`);
      }
      const module = await loadModuleForOutput(outputId);
      return resolveUpgradeHandlerExport(module);
    },

    has(outputId: string): boolean {
      return !!manifest.outputs[outputId];
    },

    get(outputId: string) {
      return manifest.outputs[outputId];
    },
  };
}

export type HandlerLoader = ReturnType<typeof createHandlerLoader>;
