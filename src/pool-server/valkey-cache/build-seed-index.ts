// Build-seed index: maps an incremental-cache key to the on-disk build prerender, so a Valkey
// MISS can answer the way `next start`'s filesystem cache would — that cache STARTS FULL (the
// build outputs are its initial content) while a custom handler starts empty. Next assumes the
// full model in two load-bearing places, both observed live on GKE 2026-07-30:
//
//   - `dynamicParams: false` routes refuse to render dynamically: a miss throws
//     "invariant: cache entry required but not generated" and the request 500s.
//   - First requests to any prerendered page re-render instead of serving the artifact,
//     which is wrong even when it does not crash.
//
// The index is built once per process from the SAME static-assets manifest the pool server
// serves from (CONFIG_DIR/static-assets.json, present in the pool image). PPR artifacts are
// excluded from THAT source (an html-only seed is half-usable) — they are covered by the
// filesystem-mirror layer below, which reads `<distDir>/server/app/<key>` exactly the way
// next start's FileSystemCache does (html + .meta postponed state + .segments), so
// route-keyed fallback-shell lookups behave like a warm fs cache. Without it, every PPR
// shell lookup missed under the production config and the route rendered fully dynamically
// (k3d full run: the sub-shell-generation family, "(runtime)" where "(buildtime)").
//
// This module is bundled into cache-handler.cjs, which must evaluate cleanly in EVERY runtime
// including edge — so node builtins are required lazily inside functions, never at module eval
// (same rule as the Valkey client; see cache-handler-entry.ts).
import { nextCacheTags } from "../../next-cache-tags.js";
import type { SeedEntry } from "./incremental-cache-handler.js";

interface StaticAssetRecord {
  pathname: string;
  filePath: string;
  prerender?: boolean;
  ppr?: unknown;
  status?: number;
  headers?: Record<string, string>;
}

interface SeedSource {
  htmlPath: string;
  rscPath?: string;
  status: number;
  headers: Record<string, string>;
  tags: string[];
}

/**
 * Response headers for an APP_PAGE seed value: strip Next's internal tag transport
 * (`x-next-cache-tags`) and `content-type`. `static-assets.json` carries `content-type:
 * text/html; charset=utf-8` from the HTML prerender fallback, whereas an APP_PAGE cache
 * entry serves both HTML and RSC (`text/x-component`) requests; `app-page-runtime.js` sets
 * the request-appropriate `content-type` itself before copying `value.headers` over the
 * response (so keeping `content-type: text/html` here poisons every RSC seed hit).
 */
function seedHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower === "x-next-cache-tags" || lower === "content-type") continue;
    out[name] = value;
  }
  return out;
}

/**
 * Build the cache-key → seed-source map. Only App Router document prerenders participate
 * (filePath under `server/app/` or Next 16.5+ `server/route-cache/APP_PAGE/`, `.html`);
 * their `.rsc` sibling is attached when the manifest carries one. Scoped Next 16.5+ entries
 * are indexed strictly by their exact `/route-cache/APP_PAGE/<hash>/$/<key>` cache key so
 * two route owners sharing a pathname never collide. Pages Router prerenders are
 * deliberately absent for now — their cache entries need `pageData` from the JSON sibling
 * and nothing measured requires them yet.
 */
export function buildSeedSources(
  assets: StaticAssetRecord[],
  distDir = ".next",
): Map<string, SeedSource> {
  // Match the output directory, since a Pages Router route can itself be named /server/app/x.
  const normalizedDistDir = distDir.replace(/\/+$/, "");
  const serverPrefix = normalizedDistDir ? `${normalizedDistDir}/server` : "server";
  const appPrefix = `${serverPrefix}/app/`;
  const scopedAppPrefix = `${serverPrefix}/route-cache/APP_PAGE/`;

  const rscByPathname = new Map<string, string>();
  const scopedRscByKey = new Map<string, string>();
  for (const asset of assets) {
    if (!asset.prerender || asset.ppr) continue;
    if (
      asset.filePath.startsWith(scopedAppPrefix) &&
      asset.filePath.endsWith(".rsc") &&
      !asset.filePath.endsWith(".segment.rsc")
    ) {
      const scopedKey = asset.filePath.slice(serverPrefix.length, -".rsc".length);
      if (parseScopedRouteCacheKey(scopedKey)) {
        scopedRscByKey.set(scopedKey, asset.filePath);
      }
      continue;
    }
    if (asset.pathname.endsWith(".rsc") && asset.filePath.startsWith(appPrefix)) {
      rscByPathname.set(asset.pathname.slice(0, -".rsc".length) || "/", asset.filePath);
    }
  }
  const sources = new Map<string, SeedSource>();
  for (const asset of assets) {
    if (!asset.prerender || asset.ppr) continue;
    if (!asset.filePath.endsWith(".html")) continue;
    if (asset.filePath.startsWith(scopedAppPrefix)) {
      const scopedKey = asset.filePath.slice(serverPrefix.length, -".html".length);
      if (!parseScopedRouteCacheKey(scopedKey)) continue;
      const source: SeedSource = {
        htmlPath: asset.filePath,
        status: asset.status ?? 200,
        headers: seedHeaders(asset.headers),
        tags: nextCacheTags(asset.headers),
      };
      const rsc = scopedRscByKey.get(scopedKey);
      if (rsc !== undefined) source.rscPath = rsc;
      sources.set(scopedKey, source);
      continue;
    }
    if (!asset.filePath.startsWith(appPrefix)) continue;
    const source: SeedSource = {
      htmlPath: asset.filePath,
      status: asset.status ?? 200,
      headers: seedHeaders(asset.headers),
      tags: nextCacheTags(asset.headers),
    };
    const rsc = rscByPathname.get(asset.pathname);
    if (rsc !== undefined) source.rscPath = rsc;
    sources.set(asset.pathname, source);
    // Next normalizes the root cache key to "/index" (normalizePagePath); the manifest keys
    // the root prerender as "/". Register both spellings so neither caller misses.
    if (asset.pathname === "/") sources.set("/index", source);
  }
  return sources;
}

/**
 * Create the `seedLookup` used by ValkeyIncrementalCacheHandler. Lazy and defensive: the
 * manifest is read once on first use; any failure (missing manifest, unreadable file) is a
 * miss, never a crash — the caller already treats seed errors as misses and logs them.
 */
// Edge-compile-safe builtin loading — same contract as resp-client.ts: Turbopack refuses
// static `require("node:*")` specifiers in the Edge Runtime compilation, and this module is
// bundled into next.config.cacheHandler which the edge middleware graph pulls in. The seed
// lookup only ever RUNS in the Node pool; in the edge bundle this is dead code that parses.
function builtin<T>(id: string): T {
  const getBuiltin = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
    .process?.getBuiltinModule;
  if (!getBuiltin) {
    throw new Error(`[valkey-cache] process.getBuiltinModule unavailable loading ${id}`);
  }
  return getBuiltin(id) as T;
}

/** Edge-parse-safe cwd — Turbopack flags a literal `process.cwd()` as a Node API even in
 * dead code; property access through globalThis is invisible to that detector. */
function cwd(): string {
  return (globalThis as { process?: { cwd?: () => string } }).process!.cwd!();
}

interface RouteCacheMeta {
  key?: unknown;
  owner?: {
    kind?: unknown;
    sourceRoute?: unknown;
  };
  isFallback?: unknown;
}

interface DiskRouteMeta {
  status?: number;
  headers?: Record<string, string>;
  postponed?: string;
  segmentPaths?: string[];
  cacheControl?: unknown;
  routeCache?: RouteCacheMeta;
}

interface ParsedScopedKey {
  scopedKind: string;
  ownerHash: string;
  legacyKey: string;
}

/**
 * Next 16.5+ wraps every non-FETCH incremental cache key as
 * `/route-cache/<owner.kind>/<sha256(sourceRoute)>/$/<normalizedPathname>`.
 */
const SCOPED_ROUTE_CACHE_KEY_RE = /^\/route-cache\/([A-Z_]+)\/([0-9a-f]{64})\/\$\/(.+)$/;

function parseScopedRouteCacheKey(cacheKey: string): ParsedScopedKey | null {
  const match = SCOPED_ROUTE_CACHE_KEY_RE.exec(cacheKey);
  if (!match) return null;
  const [, scopedKind, ownerHash, rest] = match;
  if (!scopedKind || !ownerHash || !rest) return null;
  if (rest.includes("\0") || rest.includes("\\")) return null;
  const parts = rest.split("/");
  if (parts.some((segment) => segment === "." || segment === "..")) return null;
  return {
    scopedKind,
    ownerHash,
    legacyKey: `/${rest}`,
  };
}

function normalizeCacheControl(raw: unknown): SeedEntry["cacheControl"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as { revalidate?: unknown; expire?: unknown };
  const out: { revalidate?: number | false; expire?: number } = {};
  if (
    candidate.revalidate === false ||
    (typeof candidate.revalidate === "number" && Number.isFinite(candidate.revalidate))
  ) {
    out.revalidate = candidate.revalidate;
  }
  if (typeof candidate.expire === "number" && Number.isFinite(candidate.expire)) {
    out.expire = candidate.expire;
  }
  return out.revalidate !== undefined || out.expire !== undefined ? out : undefined;
}

interface VerifiedScopedMeta {
  meta: DiskRouteMeta;
  /** Exact on-disk `.html` path corresponding to the verified `.meta`. */
  htmlAbs: string;
  /** True when loaded from Next 16.5+ `server/route-cache/...`, false for legacy `server/{app,pages}/...`. */
  isScopedDir: boolean;
}

/**
 * Verify a Next 16.5+ scoped route-cache key against its on-disk `.meta` sidecar, mirroring
 * FileSystemCache.get (file-system-cache.ts:169-212). Checks the primary `useScopedBuildArtifacts`
 * path under `<distDir>/server/route-cache/<kind>/<ownerHash>/$/<key>.meta` first, falling back
 * to `<distDir>/server/{app,pages}/<key>.meta` only when the primary `.meta` is absent (ENOENT).
 * Fails closed on missing `.meta`, owner mismatch, or incompatible `isFallback` state so one
 * route group / parallel slot can never serve another owner's prerendered artifact.
 */
async function verifyScopedRouteCacheMeta(
  appRoot: string,
  distDir: string,
  cacheKey: string,
  parsed: ParsedScopedKey,
  ctx?: SeedLookupCtx,
): Promise<VerifiedScopedMeta | null> {
  const serverSubdir =
    parsed.scopedKind === "APP_PAGE" || parsed.scopedKind === "APP_ROUTE"
      ? "app"
      : parsed.scopedKind === "PAGES"
        ? "pages"
        : null;
  if (!serverSubdir) return null;

  const fsp = builtin<typeof import("node:fs")>("node:fs").promises;
  const path = builtin<typeof import("node:path")>("node:path");
  const rawSegments = parsed.legacyKey.split("/").filter(Boolean);
  if (rawSegments.some((segment) => segment === "." || segment === "..")) return null;

  const routeCacheDir = path.resolve(appRoot, distDir, "server", "route-cache");
  const scopedEntryDir = path.resolve(routeCacheDir, parsed.scopedKind, parsed.ownerHash, "$");
  if (!scopedEntryDir.startsWith(`${routeCacheDir}${path.sep}`)) return null;
  const scopedMetaAbs =
    rawSegments.length === 0
      ? path.join(scopedEntryDir, "index.meta")
      : `${path.resolve(scopedEntryDir, ...rawSegments)}.meta`;
  if (!scopedMetaAbs.startsWith(`${scopedEntryDir}${path.sep}`)) return null;

  let rawText: string;
  let resolvedMetaAbs = scopedMetaAbs;
  let isScopedDir = true;
  try {
    rawText = await fsp.readFile(scopedMetaAbs, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      return null;
    }
    const serverDir = path.resolve(appRoot, distDir, "server", serverSubdir);
    const legacyMetaAbs =
      rawSegments.length === 0
        ? path.join(serverDir, "index.meta")
        : `${path.resolve(serverDir, ...rawSegments)}.meta`;
    if (!legacyMetaAbs.startsWith(`${serverDir}${path.sep}`)) return null;
    try {
      rawText = await fsp.readFile(legacyMetaAbs, "utf8");
      resolvedMetaAbs = legacyMetaAbs;
      isScopedDir = false;
    } catch {
      return null;
    }
  }

  let meta: DiskRouteMeta;
  try {
    const raw = JSON.parse(rawText) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    meta = raw as DiskRouteMeta;
  } catch {
    return null;
  }

  const routeCache = meta.routeCache;
  if (!routeCache || typeof routeCache !== "object" || routeCache.key !== cacheKey) {
    return null;
  }
  if (routeCache.owner !== undefined) {
    if (
      !routeCache.owner ||
      typeof routeCache.owner !== "object" ||
      routeCache.owner.kind !== parsed.scopedKind ||
      typeof routeCache.owner.sourceRoute !== "string"
    ) {
      return null;
    }
    const crypto = builtin<typeof import("node:crypto")>("node:crypto");
    const computedHash = crypto
      .createHash("sha256")
      .update(routeCache.owner.sourceRoute)
      .digest("hex");
    if (computedHash !== parsed.ownerHash) return null;
  }
  if (ctx?.isFallback !== undefined) {
    const isFallbackCompatible =
      Boolean(routeCache.isFallback) === Boolean(ctx.isFallback) ||
      (parsed.scopedKind === "APP_PAGE" &&
        Boolean(ctx.isRoutePPREnabled) &&
        meta.postponed != null);
    if (!isFallbackCompatible) return null;
  }
  return {
    meta,
    htmlAbs: resolvedMetaAbs.replace(/\.meta$/, ".html"),
    isScopedDir,
  };
}

async function readOptionalCacheControl(htmlAbs: string): Promise<SeedEntry["cacheControl"]> {
  const fsp = builtin<typeof import("node:fs")>("node:fs").promises;
  try {
    const raw = JSON.parse(await fsp.readFile(htmlAbs.replace(/\.html$/, ".meta"), "utf8")) as {
      cacheControl?: unknown;
    };
    return normalizeCacheControl(raw?.cacheControl);
  } catch {
    return undefined;
  }
}

export interface SeedLookupCtx {
  kind?: string;
  isFallback?: boolean;
  isRoutePPREnabled?: boolean;
}

/**
 * Next's fetch-cache keys are hex digests (`incremental-cache/index.ts` generateCacheKey);
 * validate at the point of consumption — the key becomes a filename under `<distDir>/cache`, so
 * separators and dots are refused outright rather than path-normalized.
 */
const SAFE_FETCH_CACHE_KEY = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Fetch-cache mirror seed: read `<appRoot>/<distDir>/cache/fetch-cache/<key>` the way
 * FileSystemCache.get does for kind FETCH (file-system-cache.ts:146-188 — one JSON file,
 * the CachedFetchValue stored verbatim, lastModified from the file mtime). The BUILD's
 * fetch entries are `next start`'s warm-start content, and their absence is not a mere
 * cold-start cost: after a PROFILED `revalidateTag`, upstream patch-fetch foreground-
 * refetches a STALE fetch entry with the prerender's abort signal DETACHED
 * (patch-fetch.ts:1073-1104, `signal: isStale ? undefined : signal`), while a MISS
 * re-fetches signal-ATTACHED — under load the cache-components background revalidation
 * loses that race and dies with "uncached or runtime data during prerendering", so the
 * page serves stale forever (both rdc consistency tests, traced live 2026-08-04).
 */
async function fetchCacheSeed(
  appRoot: string,
  distDir: string,
  cacheKey: string,
): Promise<SeedEntry | null> {
  if (!SAFE_FETCH_CACHE_KEY.test(cacheKey)) return null;
  const fsp = builtin<typeof import("node:fs")>("node:fs").promises;
  const path = builtin<typeof import("node:path")>("node:path");
  const fetchCacheDir = path.resolve(appRoot, distDir, "cache", "fetch-cache");
  const abs = path.resolve(fetchCacheDir, cacheKey);
  if (!abs.startsWith(`${fetchCacheDir}${path.sep}`)) return null;
  let stat;
  let raw: string;
  try {
    [stat, raw] = await Promise.all([fsp.stat(abs), fsp.readFile(abs, "utf8")]);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null; // corrupt artifact → miss, exactly like a corrupt stored entry (L5)
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { kind?: unknown }).kind !== "FETCH") {
    return null;
  }
  const tags = (parsed as { tags?: unknown }).tags;
  return {
    lastModified: Math.round(stat.mtimeMs),
    tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
    value: parsed as Record<string, unknown>,
  };
}

/**
 * Filesystem-mirror seed: read `<distDir>/server/app/<key>` (or a verified Next 16.5+
 * `htmlAbsOverride` under `<distDir>/server/route-cache/...`) the way FileSystemCache.get does
 * (file-system-cache.js:138-181 in the installed next) — html, `.meta` (postponed / headers /
 * status / segmentPaths), rscData only when there is NO postponed state, segment files from
 * `<key>.segments/`. Returns null (miss) when the html is absent or the entry would be
 * half-usable.
 *
 * Uses lazily acquired `fs.promises` (Edge-compile-safe — no static `node:fs/promises`
 * import) and enforces strict containment inside `<distDir>/server/route-cache` (for scoped
 * overrides) or `<distDir>/server/app` (and `<key>.segments`) so traversal segments (including
 * double-decoded `%252e%252e` → `..`) can never escape.
 */
async function fsMirrorSeed(
  appRoot: string,
  distDir: string,
  cacheKey: string,
  _ctx?: SeedLookupCtx,
  preloadedMeta?: DiskRouteMeta,
  htmlAbsOverride?: string,
): Promise<SeedEntry | null> {
  const fsp = builtin<typeof import("node:fs")>("node:fs").promises;
  const path = builtin<typeof import("node:path")>("node:path");

  let htmlAbs: string;
  if (htmlAbsOverride !== undefined) {
    if (!htmlAbsOverride || htmlAbsOverride.includes("\0") || !htmlAbsOverride.endsWith(".html")) {
      return null;
    }
    const routeCacheDir = path.resolve(appRoot, distDir, "server", "route-cache");
    const resolvedOverride = path.resolve(htmlAbsOverride);
    if (!resolvedOverride.startsWith(`${routeCacheDir}${path.sep}`)) return null;
    htmlAbs = resolvedOverride;
  } else {
    if (
      !cacheKey ||
      !cacheKey.startsWith("/") ||
      cacheKey.includes("\0") ||
      cacheKey.includes("\\")
    ) {
      return null;
    }
    const rawSegments = cacheKey.split("/").filter(Boolean);
    if (rawSegments.some((segment) => segment === "." || segment === "..")) return null;

    const appServerDir = path.resolve(appRoot, distDir, "server", "app");
    htmlAbs =
      rawSegments.length === 0
        ? path.join(appServerDir, "index.html")
        : `${path.resolve(appServerDir, ...rawSegments)}.html`;
    if (!htmlAbs.startsWith(`${appServerDir}${path.sep}`)) return null;
  }

  let stat;
  let html: string;
  try {
    [stat, html] = await Promise.all([fsp.stat(htmlAbs), fsp.readFile(htmlAbs, "utf8")]);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  let meta: DiskRouteMeta | undefined = preloadedMeta;
  if (meta === undefined) {
    try {
      meta = JSON.parse(await fsp.readFile(htmlAbs.replace(/\.html$/, ".meta"), "utf8"));
    } catch {
      // fs-cache tolerates a missing meta the same way.
    }
  }
  let rscData: unknown;
  // DELIBERATE DIVERGENCE from FileSystemCache.get (whose gate reduces to
  // `!isFallback && postponed == null`): an isFallback read with no postponed state and no
  // .rsc file DECLINES here instead of returning the bare fallback HTML. Measured A/B on
  // cache-components-prerender-matrix (2026-08-02, lane A/B): honoring fallback reads for
  // these entries hands Next's runtime the build's GENERIC fallback shell and param
  // regions render empty — 3/60 -> 21/60 failing ("Expected: id-<uuid> Received: ''").
  // Declining makes Next render the document fresh, which is the correct (and green)
  // behavior for the partialFallback contract this adapter does not implement.
  if (meta?.postponed == null) {
    const rscAbs = htmlAbs.replace(/\.html$/, ".rsc");
    try {
      rscData = await fsp.readFile(rscAbs);
    } catch {
      return null; // half-usable without flight data — decline
    }
  }
  let segmentData: Map<string, unknown> | undefined;
  if (Array.isArray(meta?.segmentPaths)) {
    segmentData = new Map();
    const segmentsDir = htmlAbs.replace(/\.html$/, ".segments");
    for (const segmentPath of meta.segmentPaths) {
      if (
        typeof segmentPath !== "string" ||
        segmentPath.length === 0 ||
        segmentPath.includes("\0") ||
        segmentPath.includes("\\")
      ) {
        continue;
      }
      const segParts = segmentPath.split("/").filter(Boolean);
      if (segParts.length === 0 || segParts.some((part) => part === "." || part === "..")) {
        continue;
      }
      const segAbs = `${path.resolve(segmentsDir, ...segParts)}.segment.rsc`;
      if (!segAbs.startsWith(`${segmentsDir}${path.sep}`)) continue;
      try {
        // `<key>.segments` + segmentPath + RSC_SEGMENT_SUFFIX (".segment.rsc"), exactly as
        // FileSystemCache.get concatenates them — segmentPath always starts with "/".
        segmentData.set(segmentPath, await fsp.readFile(segAbs));
      } catch {
        // Same as fs-cache: a missing segment file is treated as dynamic (no prefetch).
      }
    }
  }
  const cacheControl = normalizeCacheControl(meta?.cacheControl);
  return {
    lastModified: Math.round(stat.mtimeMs),
    tags: nextCacheTags(meta?.headers),
    ...(cacheControl !== undefined ? { cacheControl } : {}),
    value: {
      kind: "APP_PAGE",
      html,
      ...(rscData !== undefined ? { rscData } : {}),
      ...(meta?.postponed !== undefined ? { postponed: meta.postponed } : {}),
      headers: seedHeaders(meta?.headers),
      status: meta?.status ?? 200,
      ...(segmentData !== undefined ? { segmentData } : {}),
    },
  };
}

export function createBuildSeedLookup(options?: {
  configDir?: string;
  appRoot?: string;
  distDir?: string;
}): (cacheKey: string, ctx?: SeedLookupCtx) => Promise<SeedEntry | null> {
  let sources: Map<string, SeedSource> | null | undefined;

  const load = (): Map<string, SeedSource> | null => {
    if (sources !== undefined) return sources;
    try {
      const fs = builtin<typeof import("node:fs")>("node:fs");
      const path = builtin<typeof import("node:path")>("node:path");
      const appRoot = options?.appRoot ?? cwd();
      const configDir = options?.configDir ?? process.env.CONFIG_DIR ?? "config";
      const manifestPath = path.resolve(appRoot, configDir, "static-assets.json");
      const assets = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as StaticAssetRecord[];
      const distDir = options?.distDir ?? process.env.ADAPTER_K8S_DIST_DIR ?? ".next";
      sources = buildSeedSources(assets, path.relative(appRoot, path.resolve(appRoot, distDir)));
    } catch {
      // No manifest (local run, cache-disabled build) → no seeds. Cached as null so a missing
      // manifest costs one failed read per process, not one per request.
      sources = null;
    }
    return sources;
  };

  return async (cacheKey: string, ctx?: SeedLookupCtx): Promise<SeedEntry | null> => {
    // FETCH keys never appear in the static-assets manifest and must never fall through to
    // the page fs-mirror — they are answered from the staged build fetch-cache or not at all.
    if (ctx?.kind === "FETCH") {
      try {
        return await fetchCacheSeed(
          options?.appRoot ?? cwd(),
          options?.distDir ?? process.env.ADAPTER_K8S_DIST_DIR ?? ".next",
          cacheKey,
        );
      } catch {
        return null;
      }
    }
    // Both seed sources produce APP_PAGE values. Other kinds require different shapes.
    if (ctx?.kind !== undefined && ctx.kind !== "APP_PAGE") return null;

    const appRoot = options?.appRoot ?? cwd();
    const distDir = options?.distDir ?? process.env.ADAPTER_K8S_DIST_DIR ?? ".next";

    // Next 16.5+ namespaces response-cache keys under `/route-cache/<kind>/<sha256>/$/<key>`
    // and writes build prerenders under `<distDir>/server/route-cache/<kind>/<sha256>/$/<key>.*`
    // (falling back to legacy `server/app/` when `useScopedBuildArtifacts` is disabled). Verify
    // ownership against the on-disk `.meta` sidecar (failing closed on any mismatch or traversal)
    // before manifest / fs-mirror lookup.
    let lookupKey = cacheKey;
    let verified: VerifiedScopedMeta | undefined;
    if (SCOPED_ROUTE_CACHE_KEY_RE.test(cacheKey)) {
      const parsed = parseScopedRouteCacheKey(cacheKey);
      if (!parsed) return null;
      if (ctx?.kind !== undefined && ctx.kind !== parsed.scopedKind) return null;
      const checked = await verifyScopedRouteCacheMeta(appRoot, distDir, cacheKey, parsed, ctx);
      if (!checked) return null;
      if (parsed.scopedKind !== "APP_PAGE") return null;
      lookupKey = parsed.legacyKey;
      verified = checked;
    }

    const map = load();
    const hasSegments =
      Array.isArray(verified?.meta.segmentPaths) && verified.meta.segmentPaths.length > 0;
    const source =
      verified?.meta.postponed != null || hasSegments
        ? undefined
        : verified?.isScopedDir
          ? map?.get(cacheKey)
          : (map?.get(lookupKey) ?? (lookupKey === "/index" ? map?.get("/") : undefined));
    if (!source) {
      // Keys the manifest doesn't carry — route-keyed PPR fallback shells, concrete PPR
      // prerenders, segment-bearing entries — fall through to the filesystem mirror.
      try {
        return await fsMirrorSeed(
          appRoot,
          distDir,
          lookupKey,
          ctx,
          verified?.meta,
          verified?.isScopedDir ? verified.htmlAbs : undefined,
        );
      } catch {
        return null;
      }
    }
    // rscData is REQUIRED on APP_PAGE entries for RSC requests; a seed without one only
    // serves documents, so decline entirely rather than emit a half-usable entry.
    if (!source.rscPath) return null;
    const fsp = builtin<typeof import("node:fs")>("node:fs").promises;
    const path = builtin<typeof import("node:path")>("node:path");
    const resolvedAppRoot = path.resolve(appRoot);
    const htmlAbs = path.resolve(resolvedAppRoot, source.htmlPath);
    const rscAbs = path.resolve(resolvedAppRoot, source.rscPath);
    if (
      !htmlAbs.startsWith(`${resolvedAppRoot}${path.sep}`) ||
      !rscAbs.startsWith(`${resolvedAppRoot}${path.sep}`)
    ) {
      return null;
    }
    const [stat, html, rscData, optionalCacheControl] = await Promise.all([
      fsp.stat(htmlAbs),
      fsp.readFile(htmlAbs, "utf8"),
      fsp.readFile(rscAbs),
      verified !== undefined
        ? Promise.resolve(normalizeCacheControl(verified.meta.cacheControl))
        : readOptionalCacheControl(htmlAbs),
    ]);
    return {
      // The artifact's mtime — identical across replicas (it is an image layer), survives pod
      // restarts, and anchors Next's own age-vs-revalidate staleness math the same way the
      // filesystem cache's file mtimes do in `next start`.
      lastModified: Math.round(stat.mtimeMs),
      tags: source.tags,
      ...(optionalCacheControl !== undefined ? { cacheControl: optionalCacheControl } : {}),
      value: {
        kind: "APP_PAGE",
        html,
        rscData,
        headers: source.headers,
        status: source.status,
      },
    };
  };
}
