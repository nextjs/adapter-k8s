// src/pool-server/index.ts
import { handOffStaticAsset } from "./middle-cache.js";
import { collectWriteHeadHeaderValues } from "./http-headers.js";
import { createRetentionReader } from "../retention.js";
import { proxyRetainedBuild } from "./retention.js";
import { createReadStream, readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { pipeline } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isPrivateAddress } from "./ssrf.js";
export { isPrivateAddress };
import {
  createImageRequestHandler,
  imageOptimizerAdmissionStats,
  redactImageUrlForLog,
} from "./image-handler.js";
export { imageOptimizerAdmissionStats, redactImageUrlForLog };
import type { PoolManifest, RoutingManifest, StaticAssetEntry } from "../types.js";
import {
  assertSupportedNextVersion,
  SUPPORTED_NEXT_RELEASE_LINE,
} from "../next-runtime/version.js";
import {
  ensureNextNodeEnvironment,
  registerInstrumentationHook,
} from "../next-runtime/instrumentation.js";
import { installActionRedirectGuard } from "../next-runtime/action-redirect-guard.js";
import {
  getRscConfig,
  grantsSharedCacheFreshness,
  INTERNAL_EXECUTION_DEADLINE_HEADER,
  manifestNextConfig,
  middlewareMayCoverPath,
  INTERNAL_DISPATCH_HEADERS,
  buildProofHeaderNames,
  hydratePreviewModeConditions,
  mapRouteGraphRoutes,
  PREVIEW_MODE_ID_PLACEHOLDER,
  routeGraphUsesPreviewPlaceholder,
  MW_EVALUATED_TRUSTED,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  parseRequestUrl,
  rscCacheBustingUnvalidated,
  rscParentCandidates,
  SHARED_CACHE_ALTERNATE_HEADERS,
  stripBasePath,
  templateOutputCandidates,
  trailingSlashVariants,
  type MiddlewareMatcher,
  assertValidRoutingManifest,
} from "../routing-common.js";
import { resolveNextDistDir } from "../next-runtime/dist-dir.js";
import { createHandlerLoader } from "./handler-loader.js";
import { collectPublicPathnames } from "./public-files.js";
import { restoreFetchCacheSeed } from "./fetch-cache-seed.js";
import { cdnCacheTag } from "../cdn-tags.js";
import {
  createLocalResolver,
  hasCallableMiddlewareExport,
  resolvePlatformRequest,
  targetsSamePlatformUrl,
} from "./resolve.js";
import {
  applyMiddlewareRequestHeaders,
  createDispatcher,
  getContentType,
  installResolvedResponseHeaders,
  isVerifiedPreviewRequest,
  mergeResolvedHeadersIntoHeadersArg,
  REQUEST_HEAD_TIMEOUT_MS,
  validatedForwardedProtocol,
} from "./dispatch.js";
import {
  parseDispatchDeadline,
  parseDispatchExternalRewrite,
  parseDispatchHeaderMap,
  parseDispatchInvocationQuery,
  parseDispatchRouteMatches,
} from "./dispatch-metadata.js";
import { nextStaticAssetHeaders } from "../static-asset-headers.js";
import { createStaticAssetIndex } from "./static-asset-index.js";
import {
  getCachedStaticAssetEtag,
  ifNoneMatchMatches,
  readSmallAsset,
  staticAssetEtagForFileAsync,
} from "./http-cache.js";
import { decodePublicPathname } from "./public-files.js";
import {
  applyRequestTrustBoundary,
  createPoolServer,
  enforceDispatchBodyBinding,
  filterWriteHeadHeadersArg,
  LIVENESS_PATH,
  READINESS_PATH,
  type ReadinessState,
} from "./server.js";
import { handleWebSocketUpgrade } from "./websocket-upgrade.js";
import {
  registerValkeyCacheHandler,
  seedSandboxCacheHandlerRegistry,
} from "./valkey-cache/register.js";
import { createValkeyClient } from "./valkey-cache/client.js";
import { ValkeyIncrementalCacheHandler } from "./valkey-cache/incremental-cache-handler.js";
import { poolCacheScope } from "./valkey-cache/keyspace.js";
import { createBuildSeedLookup } from "./valkey-cache/build-seed-index.js";
import {
  createPprRouteMatcher,
  explicitCacheControlWins,
  forcedCdnCacheControl,
} from "./cache-policy.js";

const NEXT_REQUEST_META = Symbol.for("NextInternalRequestMeta");

/**
 * Default post-SIGTERM application drain budget (see the shutdown handler at the end of
 * startPoolServer), overridable per-pod via `ADAPTER_K8S_SHUTDOWN_GRACE_MS`.
 *
 * A2-repair: deliberately NOT exported, and deliberately not mirrored into the emit layer.
 * A2 mirrored it as `POOL_SHUTDOWN_GRACE_SECONDS` so the cutover could add it to the surge
 * step's old-pod occupancy term, but an env-overridable default is not a bound on anything —
 * raising the knob would have made a surge step outlast the budget derived from it. The
 * kubelet's `terminationGracePeriodSeconds` is the real ceiling on how long a terminating pod
 * holds its slot, so that is what src/cutover/gates.ts derives from now.
 */
const DEFAULT_SHUTDOWN_GRACE_MS = 60_000;

// DoS backstop: the pool buffers request/image bodies fully in memory (the
// loopback handler needs a fixed-length body, and middleware may read it). Cap
// the buffer well above any legitimate payload so app-level limits
// (serverActions.bodySizeLimit, the image optimizer) still fire first; this
// only stops an unbounded upload from exhausting pod memory. Configurable.
const MAX_BODY_BYTES = Math.max(
  1,
  parseInt(process.env.ADAPTER_K8S_MAX_BODY_BYTES ?? "", 10) || 26_214_400, // 25 MiB
);

// N34: the per-request cap above bounds ONE upload; nothing bounded their SUM. ~40 concurrent
// maximal uploads is a 1 GB spike on a pod whose memory limit is a fraction of that, and the
// OOMKill that follows is read by the blue/green gate as a healthy pod dying under traffic —
// i.e. an unauthenticated way to fail a deploy, not just to degrade one. This is a process-wide
// admission budget: once the bytes currently buffered across all in-flight requests would exceed
// it, further uploads are refused with 503 + Retry-After rather than accepted into memory.
// Default 100 MiB (4× the per-request cap, so a single maximal upload always fits).
const MAX_INFLIGHT_BODY_BYTES = Math.max(
  MAX_BODY_BYTES,
  parseInt(process.env.ADAPTER_K8S_MAX_INFLIGHT_BODY_BYTES ?? "", 10) || 104_857_600,
);
let inflightBodyBytes = 0;

class BodyTooLargeError extends Error {
  constructor() {
    super("request body exceeds ADAPTER_K8S_MAX_BODY_BYTES");
    this.name = "BodyTooLargeError";
  }
}

class BodyBudgetExceededError extends Error {
  constructor() {
    super("in-flight request bodies exceed ADAPTER_K8S_MAX_INFLIGHT_BODY_BYTES");
    this.name = "BodyBudgetExceededError";
  }
}

// N34: hold the budget charge for as long as the buffer is actually held — the buffered body is
// attached to the request as `actionBody` and lives until the response completes, so releasing it
// the moment the upload finished would bound only bytes IN TRANSIT, not bytes resident.
function releaseBodyBudgetWhenResponseCompletes(res: ServerResponse, bytes: number): void {
  if (bytes <= 0) return;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    inflightBodyBytes -= bytes;
  };
  if (typeof (res as { once?: unknown }).once === "function") {
    res.once("close", release);
    res.once("finish", release);
  } else {
    // A response double with no EventEmitter surface (unit tests) cannot signal completion;
    // release immediately rather than leaking the charge for the life of the process.
    release();
  }
}

async function readRequestBody(
  req: NodeJS.ReadableStream,
  res: ServerResponse,
  maxBytes = MAX_BODY_BYTES,
): Promise<Buffer> {
  const stream = req as NodeJS.ReadableStream & {
    on: (event: string, cb: (...args: never[]) => void) => unknown;
    off: (event: string, cb: (...args: never[]) => void) => unknown;
    once: (event: string, cb: (...args: never[]) => void) => unknown;
    pause?: () => void;
  };
  const chunks: Buffer[] = [];
  let total = 0;
  // N34: bytes this read has charged to the process-wide budget. Released immediately if the read
  // fails, and otherwise when the response completes (the buffer outlives this function).
  // Charging INCREMENTALLY rather than reserving content-length up front is deliberate: a declared
  // length is client-controlled and may be absent, forged, or contradicted by chunked framing.
  let charged = 0;
  // Explicit listener pump instead of `for await`: an early exit from a stream async
  // iterator DESTROYS the stream (and, for IncomingMessage, the socket), which turned
  // a deliverable 413 into an ECONNRESET the client couldn't read. On oversize we
  // pause and throw; the caller writes 413 + `connection: close` and only then
  // destroys the socket after the response has been flushed.
  try {
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: Buffer | string): void => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          cleanup();
          stream.pause?.();
          reject(new BodyTooLargeError());
          return;
        }
        inflightBodyBytes += buf.length;
        charged += buf.length;
        if (inflightBodyBytes > MAX_INFLIGHT_BODY_BYTES) {
          cleanup();
          stream.pause?.();
          reject(new BodyBudgetExceededError());
          return;
        }
        chunks.push(buf);
      };
      let ended = false;
      const onEnd = (): void => {
        ended = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const onClose = (): void => {
        if (ended) return;
        cleanup();
        reject(new Error("request closed before body completed"));
      };
      const cleanup = (): void => {
        stream.off("data", onData);
        stream.off("end", onEnd);
        stream.off("error", onError);
        stream.off("close", onClose);
      };
      stream.on("data", onData);
      stream.once("end", onEnd);
      stream.once("error", onError);
      stream.once("close", onClose);
    });
  } catch (err) {
    // Nothing is retained on a failed read — release immediately.
    inflightBodyBytes -= charged;
    throw err;
  }
  releaseBodyBudgetWhenResponseCompletes(res, charged);
  // An empty body is still a body value for a non-read method. Keep it as a zero-length Buffer
  // rather than collapsing it to null: proxyToPool binds `actionBody` into the dispatch proof,
  // and ABSENT means the signer could not observe the body at all. Treating a known-empty POST as
  // ABSENT let its proof be replayed with attacker-controlled chunked bytes inside the freshness
  // window while the receiving pool still honored `x-mw-evaluated: ran`.
  return Buffer.concat(chunks, total);
}

function createBufferedStream(body: Buffer | null): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (body && body.length > 0) {
        controller.enqueue(body);
      }
      controller.close();
    },
  });
}

export function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    // The authenticated dispatch vocabulary is parsed directly from req.headers before this
    // point. It is private control metadata, not part of the application request. In particular,
    // decoded UTF-8 output ids may contain code points that Web Headers correctly rejects when it
    // is asked to reinterpret Node's request-header ByteStrings.
    if ((INTERNAL_DISPATCH_HEADERS as readonly string[]).includes(key)) continue;
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) value.forEach((entry) => headers.append(key, entry));
  }
  return headers;
}

// Every cache-control observable on the response at writeHead time: from the headers
// ARGUMENT (object, tuple-array, and flat-array forms — the same shapes the strip
// wrappers handle) and from the setHeader map. The forced-cache skip below must see a
// `no-store` in ANY of them: dispatch's resolved-header merge may have replaced the
// argument copy while a setHeader copy still records the handler's own verdict (or
// vice versa), and missing one would let a weaker resolved value uncork a response
// the app declared uncacheable.
function observedCacheControls(args: unknown[], res: ServerResponse): string[] {
  const found: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (!arg || typeof arg !== "object") continue;
    found.push(...collectWriteHeadHeaderValues(arg, "cache-control"));
  }
  const fromMap = res.getHeader("cache-control");
  if (fromMap !== undefined) {
    found.push(Array.isArray(fromMap) ? fromMap.join(", ") : String(fromMap));
  }
  return found;
}

// N31: a disk/manifest asset serve answers GET/HEAD only. `next start`'s router-server gates
// every static output this way (`res.setHeader('Allow', ['GET','HEAD']); res.statusCode = 405`
// before serveStatic), and the pool had the gate in exactly one of its three serve sites —
// dispatch's manifest serve — so POST/PUT/DELETE to a `_next/static` chunk or a public/ file
// returned 200 with the full body and the deploy cache-tag, after reading and discarding the
// request body. Measured on both servers 2026-07-25.
function isReadMethod(method: string | undefined): boolean {
  return method === "GET" || method === "HEAD";
}

// `Allow: GET, HEAD` as one field, matching dispatch's existing 405 for a prerender write.
// `next start` emits the two values as two `Allow` field lines, which RFC 9110 §5.3 defines as
// equivalent to the comma-joined form. Deliberate divergence on ONE point: `next start` answers
// OPTIONS on a static output with 400 (its 405 handler re-enters the router to render a `/405`
// page, and that nested render is what mangles the status — measured); 405 is the status its own
// gate sets, and the RFC-correct answer, so the adapter reports it for every non-read method.
function methodNotAllowed(res: ServerResponse): void {
  res.writeHead(405, { allow: "GET, HEAD", "content-length": "0" });
  res.end();
}

// S14/S41: the public fallback, build chunks and SSG data share one disk path.
// A cold plain HEAD needs only stat. A conditional request can use the memoized
// validator without opening the body. Cold small GETs reuse the bytes they hash.
async function serveDiskAsset(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  stat: { size: number; mtimeMs: number },
  headers: Record<string, string | string[]>,
): Promise<void> {
  const condition = req.headers["if-none-match"];
  let etag = headers.etag ?? getCachedStaticAssetEtag(filePath, stat);
  let body: Buffer | undefined;
  const cold = etag === undefined;
  if (cold && (req.method !== "HEAD" || condition)) {
    body = await readSmallAsset(filePath, stat);
    etag =
      getCachedStaticAssetEtag(filePath, stat) ??
      (await staticAssetEtagForFileAsync(filePath, stat)) ??
      undefined;
  }
  if (res.destroyed) return;
  if (etag !== undefined) headers.etag = etag;
  if (
    condition?.trim() === "*" ||
    (etag !== undefined && ifNoneMatchMatches(condition, String(etag)))
  ) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  if (!cold && req.method !== "HEAD") body = await readSmallAsset(filePath, stat);
  if (res.destroyed) return;
  // N31: Node omits Content-Length on a bodyless HEAD unless we set it explicitly.
  res.writeHead(200, { ...headers, "content-length": String(stat.size) });
  if (req.method === "HEAD") res.end();
  else if (body) res.end(body);
  else pipeline(createReadStream(filePath), res, () => undefined);
}

// LAST-RESORT public/ file serving from disk. The canonical path for public files is the
// static-assets manifest via dispatcher.dispatch (which merges the resolved routing
// verdict — next.config headers() / middleware headers — over the adapter's mutable
// default); this fallback exists only for a file that is on disk but missing from the
// manifest (stale or absent static-assets.json, e.g. emulate/bootstrap setups or a
// canonical-encoding miss), so a build inconsistency degrades to the old serve instead
// of a 404. It applies the SAME resolved-header merge dispatch would have, then stamps
// the CDN cache tag from the EFFECTIVE cache-control (mutable cacheable ⇒ tagged,
// uncacheable ⇒ never — the final-Cache-Control rule).
async function servePublicFileFromDisk(
  req: IncomingMessage,
  res: ServerResponse,
  requestPathname: string,
  resolvedHeaders: Headers | undefined,
  buildId: string,
): Promise<boolean> {
  const decodedPathname = decodePublicPathname(requestPathname);
  const publicFile = decodedPathname
    ? resolveWithinRoot(path.join(process.cwd(), "public"), decodedPathname)
    : null;
  if (!publicFile) return false;
  const publicStat = statSync(publicFile, { throwIfNoEntry: false });
  if (!publicStat?.isFile()) {
    return false;
  }
  // N31: GET/HEAD only, and the existence check comes FIRST so a write to a path with no public
  // file still falls through to routing (which is `next start`'s ordering: it 405s only once the
  // static output matched). Measured on `next start`: POST/PUT/DELETE on a public file → 405 with
  // `Allow: GET, HEAD`; the adapter answered 200 with the full body and the deploy cache-tag.
  // This is the live path for `fixtures/main`, whose static-assets.json carries no public entries.
  if (!isReadMethod(req.method)) {
    methodNotAllowed(res);
    return true;
  }
  let responseHeaders: Record<string, string | string[]> = {
    "content-type": getContentType(decodedPathname!),
    // N31: `next start` serves a public/ file `public, max-age=0` (measured), NOT a positive
    // max-age: these files change across deploys at the SAME url, so a browser copy with an
    // hour of freshness survives a cutover and no cache-tag invalidation can reach it (a
    // browser cache has no tags). `must-revalidate` is added on top so a shared cache cannot
    // serve it stale either; the ETag below makes each revalidation a 304. Keep this in step
    // with the manifest default in emit/static-assets.ts — the manifest is the canonical path
    // for public files and this disk serve is only the last resort for one it missed.
    "cache-control": "public, max-age=0, must-revalidate",
  };
  if (resolvedHeaders) {
    responseHeaders = mergeResolvedHeadersIntoHeadersArg(
      resolvedHeaders,
      responseHeaders,
    ) as Record<string, string | string[]>;
  }
  Object.assign(
    responseHeaders,
    cdnCacheTag(String(responseHeaders["cache-control"] ?? ""), buildId),
  );
  await serveDiskAsset(req, res, publicFile, publicStat, responseHeaders);
  return true;
}

function addRequestMeta(req: Record<PropertyKey, unknown>, key: string, value: unknown): void {
  const meta = (req[NEXT_REQUEST_META] as Record<string, unknown> | undefined) ?? {};
  meta[key] = value;
  req[NEXT_REQUEST_META] = meta;
}

function isServerActionRequest(headers: Headers, method: string): boolean {
  if (method !== "POST") return false;
  const nextAction = headers.get("next-action");
  const contentType = headers.get("content-type") ?? "";
  return (
    typeof nextAction === "string" ||
    contentType.startsWith("multipart/form-data") ||
    contentType.startsWith("application/x-www-form-urlencoded")
  );
}

// True when the app has a classic incremental cacheHandler registered (next.config.cacheHandler).
// The adapter registers ours (dist/cache-handler.cjs) only when the cache is enabled AND there's no
// edge middleware; when registered, that handler owns the PPR shell so dispatch must NOT inject the
// build-time postponed token. Reading the resolved config (rather than VALKEY_URL) tracks exactly
// that build decision — a cache + edge-middleware app has VALKEY_URL but no registered handler.
// True when the BUILD prerendered `/_not-found` — read from the prerender manifest, which
// is the exact discriminator between the two upstream suites (both ship an EMPTY
// next.config, so no config flag separates them):
//   • not-found-non-document:         manifest.routes["/_not-found"] present (static
//     prerender) → the deployed contract serves that prerender even for non-HTML
//     subresource requests, so a handler fallback must still render the HTML document.
//   • not-found-non-document-dynamic: absent (the app's not-found is dynamic) → keep
//     `next start`'s text/plain answer for subresources.
// `next.config.partialPrefetching` from the resolved build config — see the dispatcher
// option of the same name.
function partialPrefetchingEnabled(distDir: string): boolean {
  try {
    const rsfPath = path.join(distDir, "required-server-files.json");
    if (!existsSync(rsfPath)) return false;
    const rsf = JSON.parse(readFileSync(rsfPath, "utf-8")) as {
      config?: { partialPrefetching?: boolean };
    };
    return rsf?.config?.partialPrefetching === true;
  } catch {
    return false;
  }
}

function notFoundIsPrerenderedBuild(distDir: string): boolean {
  try {
    const manifestPath = path.join(distDir, "prerender-manifest.json");
    if (!existsSync(manifestPath)) return false;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
      routes?: Record<string, unknown>;
    };
    return manifest?.routes?.["/_not-found"] !== undefined;
  } catch {
    return false;
  }
}

function hasRegisteredCacheHandler(distDir: string): boolean {
  try {
    const rsfPath = path.join(distDir, "required-server-files.json");
    if (!existsSync(rsfPath)) return false;
    const rsf = JSON.parse(readFileSync(rsfPath, "utf-8"));
    return Boolean(rsf?.config?.cacheHandler);
  } catch {
    return false;
  }
}

/**
 * Resolve `relPath` under `root`, returning null if it escapes the root (traversal).
 *
 * S30 (SECURITY). The lexical `path.resolve` check answers "does this PATH STRING stay under
 * the root", which is not the same question as "does the file it opens stay under the root": a
 * symlink inside the root whose target is outside it passes lexically, and the subsequent
 * `readFileSync` follows it. In a deployed image that is unreachable — collectPublicPathnames
 * skips escaping symlinks at build time, so they never enter the inventory or the staged
 * context — but it IS reachable under `emulate`/local dev, where the server runs against the
 * working tree. Resolve the real path and re-check, so containment holds wherever this runs.
 *
 * The realpath is only attempted when the file exists; a miss keeps the lexical answer so a
 * 404 stays a 404 rather than becoming an error.
 */
function resolveWithinRoot(root: string, relPath: string): string | null {
  if (relPath.includes("\0")) return null;
  const rel = relPath.startsWith("/") ? relPath : `/${relPath}`;
  const resolved = path.resolve(root, `.${rel}`);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(resolved);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) return null;
  } catch {
    // Either the root or the candidate does not exist — the lexical verdict stands and the
    // caller's own existsSync decides.
  }
  return resolved;
}

// middleware-manifest.json keys app-router edge functions by their SOURCE page path,
// which KEEPS route groups and parallel-route slots — `app/(group)/twitter-image.tsx`
// is stored as `/(group)/twitter-image-1ow20b/route`. The edge route runner looks
// functions up by the URL pathname (`/twitter-image-1ow20b`), which never contains
// those segments, so EVERY edge route under a route group threw "Edge function not
// found in middleware-manifest.json" → 500 (app-dir/metadata-dynamic-routes' grouped
// `twitter-image` did exactly this while the ungrouped `/twitter-image2` worked).
//
// Return a lookup that tries the literal key first and then a group/slot-stripped
// index. Only keys that actually change are indexed, so a manifest without groups adds
// nothing, a real key can never be shadowed by a stripped one, and an ambiguous
// collision (two groups collapsing to one URL — which Next itself rejects at build
// time) keeps the FIRST entry rather than silently flipping between builds.
export function createEdgeFunctionLookup<T>(
  functions: Record<string, T>,
): (key: string) => T | undefined {
  const stripped = new Map<string, T>();
  for (const [key, entry] of Object.entries(functions)) {
    // N17: anchor both strips to a WHOLE segment — an interception marker is GLUED to its
    // segment (`(...)post`, `(.)modal`) and IS part of the route id; only `(group)` and
    // `@slot` segments are invisible in the URL. Unanchored, the group pattern also ate the
    // marker: `/foo/@modal/(...)post/[id]/page` collapsed to `/foo/[id]/page`, so every
    // intercepting EDGE route 500'd (function never found) AND the bogus key could shadow a
    // real `/foo/[id]`. Mirrors handler-loader.ts entryKeyToPathname.
    const bare = key.replace(/\/\([^/]*\)(?=\/|$)/g, "").replace(/\/@[^/]+(?=\/|$)/g, "");
    if (bare !== key && !(bare in functions) && !stripped.has(bare)) stripped.set(bare, entry);
  }
  return (key: string) => functions[key] ?? stripped.get(key);
}

// Boot the pool server. Exported (instead of a self-invoking main) so the startup
// smoke test can boot against a synthetic staged dir; the module self-runs only when
// executed directly (see the guard at the bottom).
export async function startPoolServer(): Promise<ReturnType<typeof createPoolServer>> {
  // A rejected fire-and-forget shouldn't take the pod down — log and continue (per-request
  // failures are already caught by the request handler).
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled promise rejection:", reason);
  });
  // A TRULY uncaught exception, however, means Node can no longer guarantee this process's
  // invariants — but /healthz would keep returning 200, so Kubernetes would keep routing
  // traffic to a corrupted pod. Crash so the kubelet restarts it. (Request-level errors are
  // caught in the handler and never reach here.)
  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception — terminating so Kubernetes restarts the pod:", err);
    process.exit(1);
  });

  // Load .env files (Next.js does this in next start, but we're standalone)
  try {
    const { loadEnvConfig } = require("@next/env");
    loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");
  } catch {
    // @next/env may not be available — .env files won't be loaded automatically
  }

  // Initialize Next.js runtime BEFORE anything else
  await ensureNextNodeEnvironment();
  // GHSA-4f2j-f7g9-g3gf: keep Next 16.3.8–16.5.1 internal Server Action redirect fetches on-origin
  // so x-next-revalidate-tag-token / cookies never leak cross-origin. Installed before route
  // modules load so Next's patchFetch wraps this guarded fetch.
  installActionRedirectGuard();
  const poolName = process.env.POOL_NAME;
  if (!poolName) throw new Error("POOL_NAME environment variable is required");

  const buildId = process.env.NEXT_BUILD_ID;
  if (!buildId) throw new Error("NEXT_BUILD_ID environment variable is required");

  // Install the Valkey-backed `use cache` handler BEFORE any app module (and therefore Next's
  // one-time cache-handler initialization) loads, so cache components / PPR `use cache` entries
  // are shared across replicas with cross-replica tag revalidation. Gated on the injected
  // connection URL; when absent the app falls back to Next's default in-process handler.
  const valkeyUrl = process.env.VALKEY_URL;
  let valkeyHandler: ReturnType<typeof registerValkeyCacheHandler> | undefined;
  if (valkeyUrl) {
    let workUnitStorageResolved = false;
    let workUnitAsyncStorage: { getStore?: () => unknown } | undefined;
    const isStagedRender = (): boolean => {
      if (!workUnitStorageResolved) {
        workUnitStorageResolved = true;
        try {
          const appReq = createRequire(path.join(process.cwd(), "package.json"));
          const mod = appReq("next/dist/server/app-render/work-unit-async-storage.external") as {
            workUnitAsyncStorage?: { getStore?: () => unknown };
          };
          if (typeof mod?.workUnitAsyncStorage?.getStore === "function") {
            workUnitAsyncStorage = mod.workUnitAsyncStorage;
          }
        } catch {
          workUnitAsyncStorage = undefined;
        }
      }
      // Fail safe to staged mode when Next's ALS is unavailable so a cold local front
      // never introduces async I/O into a staged prerender.
      if (!workUnitAsyncStorage) return true;
      const store = workUnitAsyncStorage.getStore?.();
      return Boolean(
        store &&
        typeof store === "object" &&
        "stagedRendering" in store &&
        store.stagedRendering != null,
      );
    };
    valkeyHandler = registerValkeyCacheHandler({
      url: valkeyUrl,
      buildId,
      isStagedRender,
      ...(process.env.VALKEY_AUTH ? { password: process.env.VALKEY_AUTH } : {}),
      ...(process.env.VALKEY_CA_CERT ? { caCert: process.env.VALKEY_CA_CERT } : {}),
    });
    console.log("[pool-server] Valkey use-cache handler registered (build " + buildId + ")");
  }

  // `instrumentation.js` register(), awaited before anything is served — see
  // registerInstrumentationHook. Placed here deliberately: AFTER the node-env shims and the
  // cache-handler install (both must precede any app module, and the hook IS app code), and
  // BEFORE the HTTP server is created, so a hook that patches `node:http` or installs a
  // tracer provider sees a clean process. That is a strictly stronger ordering guarantee
  // than `next start`, which binds the port first and queues arriving requests.
  // Pool-side classic incremental-cache handle for the PPR materialization layer. Distinct
  // from the app-registered handler instance (different module graph) but the same keyspace,
  // tag manifest, and seed semantics — Valkey is the shared truth. Constructed lazily-safe:
  // any failure leaves the dispatcher without a platformCache, which is exactly the old
  // behavior.
  const configDir = process.env.CONFIG_DIR ?? "/config";
  const routingManifestPath = path.join(configDir, "routing-manifest.json");
  if (!existsSync(routingManifestPath)) {
    throw new Error(`Routing manifest not found: ${routingManifestPath}`);
  }
  const routingManifest: RoutingManifest = JSON.parse(readFileSync(routingManifestPath, "utf-8"));
  assertValidRoutingManifest(routingManifest, routingManifestPath);
  process.env.ADAPTER_K8S_BUILD_AT = routingManifest.builtAt ?? "";
  let platformCacheHandler: ValkeyIncrementalCacheHandler | undefined;
  if (valkeyUrl) {
    try {
      platformCacheHandler = new ValkeyIncrementalCacheHandler({
        client: createValkeyClient({
          url: valkeyUrl,
          ...(process.env.VALKEY_AUTH ? { password: process.env.VALKEY_AUTH } : {}),
          ...(process.env.VALKEY_CA_CERT ? { caCert: process.env.VALKEY_CA_CERT } : {}),
        }),
        scope: poolCacheScope(),
        buildId,
        seedBuiltAt: process.env.ADAPTER_K8S_BUILD_AT,
        seedLookup: createBuildSeedLookup(),
      });
    } catch (error) {
      console.warn(
        "[pool-server] platform cache handle unavailable — PPR materialization disabled:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const port = parseInt(process.env.PORT ?? "3000", 10);
  // Updated from `server.start()` when PORT=0 so internal loopback fetches (e.g. /_next/image)
  // dial the actual kernel-assigned listening port rather than port 0.
  let boundPort = port;
  const releaseName = process.env.RELEASE_NAME ?? "nextjs";

  // Load pool manifest (mounted as ConfigMap or baked into container)
  const poolManifestPath = path.join(configDir, `pool-manifest-${poolName}.json`);
  if (!existsSync(poolManifestPath)) {
    throw new Error(`Pool manifest not found: ${poolManifestPath}`);
  }
  const poolManifest: PoolManifest = JSON.parse(readFileSync(poolManifestPath, "utf-8"));

  // Load routing manifest (for local route resolution in Phase 1)
  const runtimeDistDir = resolveNextDistDir(process.cwd(), routingManifest.distDir);
  const distDir = runtimeDistDir.absolute;
  // The bundled cache handler is constructed lazily after app modules load. Publish the validated
  // relative directory before that happens so its build-seed lookup follows the same artifact.
  process.env.ADAPTER_K8S_DIST_DIR = runtimeDistDir.relative;
  // The writable cache emptyDir shadows the image's build seed at its runtime location.
  restoreFetchCacheSeed(process.cwd(), distDir);
  const instrumentationStatus = await registerInstrumentationHook(
    process.cwd(),
    runtimeDistDir.relative,
  );
  const nextSupport = assertSupportedNextVersion(
    routingManifest.nextVersion,
    `Routing manifest at ${routingManifestPath}`,
  );
  if (nextSupport.prerelease && !nextSupport.warning) {
    console.warn(
      `[pool-server] Next.js ${routingManifest.nextVersion} is accepted for the pinned ` +
        `upstream conformance lane; stable releases support ${SUPPORTED_NEXT_RELEASE_LINE}.`,
    );
  }

  // Load static assets manifest
  const staticAssetsPath = path.join(configDir, "static-assets.json");
  const staticAssets: StaticAssetEntry[] = existsSync(staticAssetsPath)
    ? JSON.parse(readFileSync(staticAssetsPath, "utf-8"))
    : [];
  const staticAssetIndex = createStaticAssetIndex(staticAssets);
  const middleAssetsByPath = new Map(
    process.env.ADAPTER_K8S_MIDDLE_CACHE === "1"
      ? staticAssets
          .filter((asset) => !asset.prerender)
          .map((asset) => [path.resolve(process.cwd(), asset.filePath), asset] as const)
      : [],
  );
  // Whether dispatch's static-manifest lookup would find this pathname (a SUBSET of
  // dispatch's own candidates — exact, trailing-slash variant, and the "/index" root
  // alias — so `true` here guarantees dispatch finds an entry). Public files now live
  // in the manifest (see emit/static-assets.ts), so a covered pathname must flow
  // through dispatcher.dispatch, which merges the resolved routing verdict; the disk
  // fallback (servePublicFileFromDisk) is reserved for pathnames this returns false for.
  const staticManifestCovers = (pathname: string): boolean =>
    staticAssetIndex.findRoute([pathname]) !== undefined;

  // A path-based assetPrefix (e.g. "/assets") prefixes `_next/static` URLs; strip it so those
  // requests are served/404'd like un-prefixed ones. (URL assetPrefixes point at a separate host,
  // so those requests never reach the pool.)
  let assetPrefix = "";
  let webSocketAllowedOrigins: string[] = [];
  try {
    const rsf = JSON.parse(readFileSync(path.join(distDir, "required-server-files.json"), "utf-8"));
    const ap = String(rsf?.config?.assetPrefix ?? "");
    if (ap.startsWith("/")) assetPrefix = ap.replace(/\/$/, "");
    const webSocketConfig = rsf?.config?.experimental?.webSocketRouteHandlers;
    const configuredOrigins =
      webSocketConfig && typeof webSocketConfig === "object"
        ? webSocketConfig.allowedOrigins
        : undefined;
    if (Array.isArray(configuredOrigins)) {
      // Next validates the canonical HTTP(S)-origin shape at build time. Re-check the serialized
      // artifact's element types at consumption so malformed build output cannot broaden policy.
      webSocketAllowedOrigins = configuredOrigins.filter(
        (origin: unknown): origin is string => typeof origin === "string",
      );
    }
  } catch {
    // No assetPrefix or WebSocket cross-origin exception. Same-origin remains the safe default.
  }

  // Set preview/draft mode env vars from prerender manifest.
  // The web adapter reads these via getEdgePreviewProps() — without them,
  // middleware invocation crashes with "previewProps missing previewModeId".
  // Also collect strict (fallback: false / dynamicParams: false) dynamic routes:
  // a request matching such a route's regex but NOT in the prerendered set must
  // 404, mirroring `next start` — our loopback handler invocation doesn't
  // reproduce that check on its own.
  const prerenderManifestPath = path.join(distDir, "prerender-manifest.json");
  const strictDynamicRoutes: { template: string; pageRegex: RegExp }[] = [];
  const runtimeStaticTemplates = new Set<string>();
  const prerenderedPaths = new Set<string>();
  // Only this image can supply the ID for its redacted routes. The process may have
  // inherited __NEXT_PREVIEW_MODE_ID from a different build.
  let imagePreviewModeId: string | undefined;
  if (existsSync(prerenderManifestPath)) {
    try {
      const prerenderManifest = JSON.parse(readFileSync(prerenderManifestPath, "utf-8"));
      const preview = prerenderManifest.preview;
      if (preview) {
        if (typeof preview.previewModeId === "string" && preview.previewModeId.length > 0) {
          imagePreviewModeId = preview.previewModeId;
          process.env.__NEXT_PREVIEW_MODE_ID = imagePreviewModeId;
        }
        if (preview.previewModeSigningKey)
          process.env.__NEXT_PREVIEW_MODE_SIGNING_KEY = preview.previewModeSigningKey;
        if (preview.previewModeEncryptionKey)
          process.env.__NEXT_PREVIEW_MODE_ENCRYPTION_KEY = preview.previewModeEncryptionKey;
      }
      // i18n prerender routes are locale-prefixed (/en/blog/x) while the
      // strict-route regex and default-locale requests are unprefixed — store
      // both forms so a generated path is recognized regardless of prefixing.
      const i18nLocales = (routingManifest.i18n as { locales?: string[] } | null)?.locales ?? [];
      for (const p of Object.keys(prerenderManifest.routes ?? {})) {
        prerenderedPaths.add(p);
        const seg = p.split("/", 2)[1]?.toLowerCase();
        if (seg && i18nLocales.some((l) => l.toLowerCase() === seg)) {
          prerenderedPaths.add(p.slice(seg.length + 1) || "/");
        }
      }
      for (const [template, route] of Object.entries<Record<string, unknown>>(
        prerenderManifest.dynamicRoutes ?? {},
      )) {
        if (route.fallback === false && typeof route.routeRegex === "string") {
          strictDynamicRoutes.push({
            template,
            pageRegex: new RegExp(route.routeRegex),
          });
        }
        // `fallback: null` on an APP route (dataRoute *.rsc): Next may statically GENERATE
        // never-prerendered concrete paths at runtime — under a shared cache these render
        // non-minimal so Next's own response-cache write materializes them (dispatch's
        // runtimeStaticTemplates rung; sub-shell-generation-middleware parity).
        if (
          route.fallback === null &&
          typeof route.dataRoute === "string" &&
          route.dataRoute.endsWith(".rsc")
        ) {
          runtimeStaticTemplates.add(template);
        }
      }
    } catch {
      // Non-fatal — draft mode just won't work
    }
  }
  // Load the middleware manifest — contains edge function names, files, and assets.
  // This is used by the edge sandbox to find the right _ENTRIES key.
  const middlewareManifestPath = path.join(distDir, "server", "middleware-manifest.json");
  const middlewareManifest: {
    middleware: Record<
      string,
      {
        name: string;
        files: string[];
        wasm?: any[];
        assets?: any[];
        matchers?: MiddlewareMatcher[];
      }
    >;
    functions: Record<string, { name: string; files: string[]; wasm?: any[]; assets?: any[] }>;
  } = existsSync(middlewareManifestPath)
    ? JSON.parse(readFileSync(middlewareManifestPath, "utf-8"))
    : { middleware: {}, functions: {} };

  // Initialize edge sandbox (shared by edge middleware + edge route handlers)
  let edgeSandboxRun:
    | ((params: any) => Promise<{ response: Response; waitUntil: Promise<void> }>)
    | null = null;
  let edgeSandboxLoadError: Error | undefined;
  try {
    const { createRequire: cr } = await import("node:module");
    const appReq = cr(path.join(process.cwd(), "package.json"));
    const sandbox = appReq("next/dist/server/web/sandbox") as {
      run: (params: any) => Promise<{ response: Response; waitUntil: Promise<void> }>;
    };
    // Node-side IncrementalCache for edge invocations on a cold replica (see the wiring note
    // below). Mirrors NextNodeServer.getIncrementalCache: the app's own IncrementalCache class,
    // the REGISTERED cacheHandler (required-server-files config, resolved against distDir), and
    // a minimal prerender-manifest surface. Lazy + memoized; any failure returns undefined,
    // which is exactly the previous behavior (edge runs with an isolated cache).
    let fallbackIncrementalCache: unknown;
    let fallbackIncrementalCacheFailed = false;
    const getFallbackIncrementalCache = (): unknown => {
      if (fallbackIncrementalCache !== undefined || fallbackIncrementalCacheFailed) {
        return fallbackIncrementalCache;
      }
      try {
        const rsf = JSON.parse(
          readFileSync(path.join(distDir, "required-server-files.json"), "utf-8"),
        );
        const cacheHandlerRel: string | undefined = rsf?.config?.cacheHandler;
        if (!cacheHandlerRel) {
          fallbackIncrementalCacheFailed = true;
          return undefined;
        }
        const { IncrementalCache } = appReq("next/dist/server/lib/incremental-cache") as {
          IncrementalCache: new (options: Record<string, unknown>) => unknown;
        };
        const CurCacheHandler = appReq(
          path.isAbsolute(cacheHandlerRel)
            ? cacheHandlerRel
            : path.resolve(distDir, cacheHandlerRel),
        );
        fallbackIncrementalCache = new IncrementalCache({
          fs: appReq("next/dist/server/lib/node-fs-methods").nodeFs,
          dev: false,
          flushToDisk: false,
          fetchCache: true,
          minimalMode: false,
          serverDistDir: path.join(distDir, "server"),
          requestHeaders: {},
          getPrerenderManifest: () => ({
            version: -1,
            routes: {},
            dynamicRoutes: {},
            notFoundRoutes: [],
            preview: { previewModeId: "", previewModeSigningKey: "", previewModeEncryptionKey: "" },
          }),
          CurCacheHandler: CurCacheHandler?.default ?? CurCacheHandler,
        });
      } catch (error) {
        fallbackIncrementalCacheFailed = true;
        console.warn(
          "[pool-server] could not build the fallback IncrementalCache for edge invocations; " +
            "edge revalidateTag on a cold replica will not reach the shared cache:",
          error instanceof Error ? error.message : String(error),
        );
      }
      return fallbackIncrementalCache;
    };
    const sandboxContext = appReq("next/dist/server/web/sandbox/context") as {
      getModuleContext: (options: {
        moduleName: string;
        onWarning: (w: unknown) => void;
        onError: (e: unknown) => void;
        useCache: boolean;
        edgeFunctionEntry: unknown;
        distDir: string;
      }) => Promise<{ runtime: { context: { globalThis: Record<symbol, unknown> } } }>;
    };
    edgeSandboxRun = async (params) => {
      // Seed the sandbox realm's `use cache` handler registry BEFORE the entry modules
      // evaluate in it. getModuleContext is cached by moduleName and does NOT evaluate the
      // entry files (sandbox.run does, afterwards), so this hands the fresh realm the
      // node-side Valkey handlers in time: without it, edge-runtime after() revalidatePath
      // found zero handlers in the sandbox and the write vanished — an edge-middleware app
      // registers no classic cacheHandler, so there is no incrementalCache fallback either
      // (measured live: next-after-app-deploy, all edge + middleware cases).
      const { runtime } = await sandboxContext.getModuleContext({
        moduleName: params.name,
        onWarning: () => {},
        onError: () => {},
        useCache: true,
        edgeFunctionEntry: params.edgeFunctionEntry,
        distDir,
      });
      seedSandboxCacheHandlerRegistry(runtime.context.globalThis);
      return sandbox.run({
        ...params,
        useCache: true,
        distDir,
        // Match NextNodeServer.runEdgeFunction: Node entrypoints publish their
        // request-scoped IncrementalCache on globalThis, and every edge sandbox
        // must receive that shared instance. Without it each edge function
        // creates an isolated cache, so fetch/unstable_cache entries never
        // survive across routes and edge revalidateTag/revalidatePath cannot
        // invalidate the Node-rendered page cache.
        incrementalCache:
          params.incrementalCache ??
          (globalThis as typeof globalThis & { __incrementalCache?: unknown }).__incrementalCache ??
          // COLD-REPLICA FIX (2026-07-30): `__incrementalCache` is published by NODE
          // entrypoints on their first invocation, so on a pod where no node route has run
          // yet an edge function got NO incremental cache here — and inside the sandbox the
          // bundled cache handler detects EdgeRuntime and goes INERT (cache-handler-entry.ts),
          // so an edge route handler's `revalidateTag` wrote into a void and the invalidation
          // was lost cluster-wide. Measured on GKE: upstream app-static's "revalidate tag
          // correctly with edge route handler" timed out forever. Build a real Node-side
          // IncrementalCache backed by the registered handler, once, lazily.
          getFallbackIncrementalCache(),
        clientAssetToken: "",
      });
    };
    console.log("Edge sandbox initialized");
  } catch (err) {
    // Do NOT swallow this. For a node-runtime app an unavailable sandbox is genuinely
    // harmless, but for an edge-middleware app it is fatal — and the downstream symptom
    // ("middleware has no callable export") blames the app's own middleware, which is fine.
    // Live on GKE the actual cause was a missing @swc/helpers in the traced image, and
    // finding that took a probe pod because this handler discarded it.
    edgeSandboxLoadError = err instanceof Error ? err : new Error(String(err));
  }

  // The edge sandbox loads an entry's WASM/asset bindings by their `filePath`, but the middleware
  // manifest stores those relative to distDir — and the sandbox resolves them against the pool's
  // CWD, not .next/. Left relative, `next/og`'s yoga/resvg WASM fails with ENOENT and the handler
  // 500s. Absolutize the binding paths so they're found.
  const resolveEdgeEntryAssets = <T extends { wasm?: unknown[]; assets?: unknown[] }>(
    entry: T,
  ): T => {
    const abs = (arr?: unknown[]): unknown[] =>
      (arr ?? []).map((b) => {
        const binding = b as { filePath?: string };
        return binding?.filePath
          ? { ...binding, filePath: path.join(distDir, binding.filePath) }
          : b;
      });
    return { ...entry, wasm: abs(entry.wasm), assets: abs(entry.assets) };
  };

  // App-scoped next/dist/server/body-streams#getCloneableBody. Both the edge
  // sandbox (sandbox.run reads request.body.cloneBodyStream()) and the node
  // middleware web adapter require a POST body to be a CloneableBody, not a raw
  // stream. Resolve from the app's next so the representation matches its
  // runtime. Without this, middleware invocation threw on every body request —
  // previously masked by fail-open (middleware silently skipped), now surfaced.
  let getCloneableBody: ((readable: unknown) => unknown) | null = null;
  try {
    const appReq2 = createRequire(path.join(process.cwd(), "package.json"));
    const bodyStreams = appReq2("next/dist/server/body-streams") as {
      getCloneableBody?: (readable: unknown) => unknown;
    };
    getCloneableBody = bodyStreams.getCloneableBody ?? null;
  } catch {
    console.warn(
      "[pool-server] getCloneableBody unavailable — middleware may not run on POST bodies",
    );
  }
  // Wrap a body (Buffer | web ReadableStream | undefined) as a CloneableBody.
  const wrapCloneableBody = (body: Buffer | ReadableStream<Uint8Array> | undefined): unknown => {
    if (!body || !getCloneableBody) return body;
    const { Readable } = require("node:stream") as typeof import("node:stream");
    const nodeReadable = Buffer.isBuffer(body)
      ? Readable.from(body)
      : Readable.fromWeb(body as import("node:stream/web").ReadableStream);
    return getCloneableBody(nodeReadable);
  };

  // Optionally load middleware module
  let middlewareModule = null;
  let edgeMiddlewareRunner:
    | ((ctx: {
        url: URL;
        headers: Headers;
        method: string;
        body?: ReadableStream<Uint8Array>;
      }) => Promise<Response | null>)
    | null = null;
  // Load a compiled middleware module, resolving the top-level-await wrapper.
  // When middleware source has a top-level await, Next compiles module.exports
  // as a Promise of the real exports. import() surfaces that Promise as the
  // default export; without awaiting it, path detection finds no middleware
  // function and the middleware silently no-ops (every request bypasses it).
  const resolveMiddlewareModule = async (mwPath: string) => {
    const mod = await import(pathToFileURL(mwPath).href);
    if (mod?.default && typeof (mod.default as { then?: unknown }).then === "function") {
      return await (mod.default as Promise<Record<string, unknown>>);
    }
    return mod;
  };

  if (routingManifest.middleware) {
    const mwPath = path.resolve(process.cwd(), routingManifest.middleware.filePath);
    const isEdge = routingManifest.middleware.runtime === "edge";
    // Find edge middleware info from the middleware manifest
    const mwManifestEntry = Object.values(middlewareManifest.middleware)[0];

    if (!existsSync(mwPath)) {
      throw new Error(
        `Configured middleware not found at ${mwPath}. Refusing to start the pool: ` +
          `serving without it would bypass the application's middleware policy.`,
      );
    } else if (isEdge && edgeSandboxRun && mwManifestEntry) {
      // Edge middleware: use the sandbox with the correct name/files from the manifest
      const mwName = mwManifestEntry.name;
      const mwFiles = mwManifestEntry.files.map((f: string) => path.join(distDir, f));
      edgeMiddlewareRunner = async (ctx) => {
        const headerObj: Record<string, string> = {};
        for (const [k, v] of ctx.headers.entries()) {
          if (!k.startsWith(":")) headerObj[k] = v;
        }
        const result = await edgeSandboxRun!({
          name: mwName,
          paths: mwFiles,
          request: {
            url: ctx.url.toString(),
            method: ctx.method,
            headers: headerObj,
            body:
              ctx.method !== "GET" && ctx.method !== "HEAD"
                ? wrapCloneableBody(ctx.body)
                : undefined,
            // Next's web adapter builds request.nextUrl from this — without it,
            // locale/basePath prefixes aren't stripped and middleware pathname
            // checks silently never match.
            nextConfig: manifestNextConfig(routingManifest),
          },
          edgeFunctionEntry: resolveEdgeEntryAssets(mwManifestEntry),
        });
        // The pod process, unlike a per-request isolate, outlives this response. Observe rejection
        // without delaying the routing verdict, matching next start's middleware lifecycle.
        void result.waitUntil?.catch((error) => {
          console.error("[pool-server] edge middleware background work failed:", error);
        });
        return result.response;
      };
      console.log(`Edge middleware sandbox ready (name=${mwName}, files=${mwFiles.length})`);
    } else if (isEdge) {
      console.warn(
        "Edge middleware found but sandbox not available, falling back to Node.js loading" +
          (edgeSandboxLoadError ? ` (${edgeSandboxLoadError.message})` : ""),
      );
      middlewareModule = await resolveMiddlewareModule(mwPath);
      console.log("Middleware module loaded (Node.js fallback)");
    } else {
      middlewareModule = await resolveMiddlewareModule(mwPath);
      console.log("Middleware module loaded");
    }

    if (!edgeMiddlewareRunner && !hasCallableMiddlewareExport(middlewareModule)) {
      // An EDGE entry reaching here means the sandbox never loaded: the module is a webpack
      // edge wrapper, which Node cannot call, so "no callable export" is a true statement
      // about a file that was never meant to be loaded this way. Lead with the real cause —
      // it is nearly always a dependency missing from the container image, not the app.
      if (isEdge) {
        throw new Error(
          `Edge middleware at ${mwPath} could not be run: the Next.js edge sandbox failed to ` +
            `load, and the Node.js fallback found no callable export (an edge bundle is not ` +
            `callable from Node). This usually means the container image is missing a runtime ` +
            `dependency of next/dist/server/web/sandbox. Underlying error: ` +
            `${edgeSandboxLoadError?.message ?? "sandbox unavailable, no error recorded"}`,
        );
      }
      throw new Error(
        `Configured middleware at ${mwPath} has no callable export. Refusing to start the pool.`,
      );
    }
  }

  // Edge route runner — uses the middleware manifest's `functions` to get the correct
  // name and files for each edge-compiled route handler.
  let edgeRouteRunner:
    | ((params: any) => Promise<{ response: Response; waitUntil: Promise<void> }>)
    | null = null;
  const lookupEdgeFunction = createEdgeFunctionLookup(middlewareManifest.functions);
  const edgeFunctionForOutput = (name: string) => {
    const rscConfig = getRscConfig(routingManifest);
    const candidates = [name, ...rscParentCandidates(name, rscConfig)];
    const configuredBasePath = routingManifest.basePath ?? "";
    if (
      configuredBasePath &&
      (name === configuredBasePath || name.startsWith(`${configuredBasePath}/`))
    ) {
      const stripped = name.slice(configuredBasePath.length) || "/";
      candidates.push(stripped, ...rscParentCandidates(stripped, rscConfig));
    }
    for (const candidate of candidates) {
      const base = candidate === "/" ? "" : candidate;
      const entry =
        lookupEdgeFunction(candidate) ??
        lookupEdgeFunction(`${base}/page`) ??
        lookupEdgeFunction(`${base}/route`);
      if (entry) return entry;
    }
    return undefined;
  };
  if (edgeSandboxRun && Object.keys(middlewareManifest.functions).length > 0) {
    edgeRouteRunner = (params) => {
      // Look up the edge function in the manifest by pathname. Pages-router
      // entries are keyed by the bare pathname; app-router pages/route handlers
      // are keyed "<pathname>/page" / "<pathname>/route". RSC output ids
      // (.rsc / segment payloads) map to their parent page's edge function —
      // the rsc request headers drive flight-payload negotiation.
      const fnEntry = edgeFunctionForOutput(params.name);
      if (!fnEntry) {
        throw new Error(`Edge function not found in middleware-manifest.json: ${params.name}`);
      }
      return edgeSandboxRun!({
        ...params,
        name: fnEntry.name,
        paths: fnEntry.files.map((f: string) => path.join(distDir, f)),
        edgeFunctionEntry: resolveEdgeEntryAssets(fnEntry),
        request: {
          nextConfig: manifestNextConfig(routingManifest),
          ...params.request,
          // The sandbox reads request.body via .cloneBodyStream() — wrap the
          // (possibly Buffer) body as a CloneableBody. undefined passes through.
          ...(params.request?.body !== undefined
            ? { body: wrapCloneableBody(params.request.body) }
            : {}),
        },
      });
    };
    console.log(
      `Edge route runner ready (${Object.keys(middlewareManifest.functions).length} functions)`,
    );
  }

  const poolRscConfig = getRscConfig(routingManifest);
  const handlerLoader = createHandlerLoader(
    poolManifest,
    undefined,
    poolRscConfig ? { rscHeader: poolRscConfig.header } : undefined,
  );
  // Middleware matchers (source regexp + has/missing) gate whether middleware runs — and,
  // downstream, whether a route is forced `no-cache` for the CDN. Read them from the ADAPTER's
  // routing manifest (built from the build's `outputs.middleware.config.matchers`), NOT Next's
  // `middleware-manifest.json`: the latter only holds EDGE middleware and is EMPTY for a
  // Node-runtime `proxy.ts`, which left middlewareMatchers `undefined` → matchesMiddleware
  // fail-broad-covered EVERY request (incl. `_next/static`) → every response forced `no-cache`
  // → the CDN cached nothing. The routing manifest carries matchers for both node and edge.
  //
  // P1 (SECURITY). The manifest no longer carries the build's preview id — every Next matcher's
  // `missing: x-prerender-revalidate` condition holds PREVIEW_MODE_ID_PLACEHOLDER instead, because
  // the manifest is a ConfigMap (and a GitOps file). Restore it here, from the prerender-manifest.json
  // in this image (loaded into __NEXT_PREVIEW_MODE_ID above), so the in-process revalidation
  // re-entry keeps skipping middleware exactly as under `next start`. Written back onto the manifest
  // so every downstream reader (createLocalResolver included) sees the same matchers. Header NAMES
  // are unchanged, so buildProofHeaderNames below agrees with the routing tier, which never hydrates.
  if (routingManifest.middleware?.matchers) {
    routingManifest.middleware.matchers = hydratePreviewModeConditions(
      routingManifest.middleware.matchers,
      imagePreviewModeId,
    );
  }
  // Same for the route graph: `fallback: false` dynamic routes are gated on a draft-mode cookie
  // equal to the id. The routing tier hands every request presenting that cookie to this pool
  // untrusted, so this is the one tier that evaluates it.
  routingManifest.routeGraph = mapRouteGraphRoutes(routingManifest.routeGraph, (routes) =>
    hydratePreviewModeConditions(routes, imagePreviewModeId),
  );
  // Fail closed: a manifest the build redacted, in an image whose prerender-manifest.json could not
  // supply the id (unreadable, truncated, edited), would serve `fallback: false` draft routes and
  // middleware matchers against the placeholder. Refuse to start; readiness never goes green and
  // the blue/green cutover keeps the previous build serving (invariant 3).
  if (
    !imagePreviewModeId &&
    (routeGraphUsesPreviewPlaceholder(routingManifest.routeGraph) ||
      (routingManifest.middleware?.matchers ?? []).some((m) =>
        [...(m.has ?? []), ...(m.missing ?? [])].some(
          (c) => c.value === PREVIEW_MODE_ID_PLACEHOLDER,
        ),
      ))
  ) {
    throw new Error(
      "[pool-server] The routing manifest carries the redacted preview-id placeholder, but this " +
        "image's .next/prerender-manifest.json supplied no preview id to restore it. Refusing to " +
        "start rather than evaluate draft-mode routes and middleware matchers without it.",
    );
  }
  const middlewareMatchers: MiddlewareMatcher[] | undefined = routingManifest.middleware?.matchers;
  // The build-derived request headers the dispatch proof covers (routing-common.ts
  // buildProofHeaderNames): the middleware-matcher inputs, because those matchers decide the
  // `x-mw-evaluated` verdict and an unbound input would let a `skip-nomatch` proof verify for a
  // request the matcher DOES cover, plus the RSC negotiation headers that pick the dispatched
  // `x-output-id` variant. Derived HERE, from the same manifest, and handed to every party that
  // signs or verifies: the trust boundary, its second entrance (`revalidate`), and the cross-pool
  // proxy. The routing service derives the identical list from its copy of the manifest.
  const proofHeaderNames = buildProofHeaderNames(routingManifest);

  const internalSecret = process.env.INTERNAL_HEADER_SECRET || undefined;
  routingManifest.pathnames = [
    ...new Set([
      ...routingManifest.pathnames,
      ...collectPublicPathnames(process.cwd()).map(
        (name) => (routingManifest.basePath ?? "") + name,
      ),
    ]),
  ].sort();
  const resolver = createLocalResolver(
    routingManifest,
    middlewareModule,
    edgeMiddlewareRunner,
    getCloneableBody,
    middlewareMatchers,
  );
  const imageHandler = createImageRequestHandler({
    projectDir: process.cwd(),
    distDir,
    buildId,
    basePath: routingManifest.basePath ?? "",
    routingManifest,
    hasMiddleware: Boolean(middlewareModule || edgeMiddlewareRunner),
    middlewareMatchers,
    getBoundPort: () => boundPort,
    resolveWithinRoot,
  });
  const appRequire = createRequire(path.join(process.cwd(), "package.json"));
  const pinnedWebSocket = appRequire("next/dist/compiled/ws") as {
    extension?: { parse?: (value: string) => unknown };
  };
  // N89. Optional on purpose, and absent in practice: the compiled bundle exports only the ws
  // transport classes, so `extension` is undefined for every Next release the adapter has seen
  // (16.3.0 included). The handshake validator skips adapter-side Sec-WebSocket-Extensions
  // validation when this is undefined instead of failing the handshake — Next's generated ws
  // stack is what negotiates extensions, and it parses the header itself. The lookup stays so a
  // future Next that does export the parser is used immediately, and the shape is checked because
  // a non-callable `extension.parse` would otherwise throw inside the handshake path.
  const parseWebSocketExtensions =
    typeof pinnedWebSocket.extension?.parse === "function"
      ? pinnedWebSocket.extension.parse
      : undefined;
  const { createRequestResponseMocks } = appRequire("next/dist/server/lib/mock-request") as {
    createRequestResponseMocks(options: {
      url: string;
      headers: Record<string, string | string[]>;
    }): {
      req: unknown;
      res: {
        statusCode: number;
        hasStreamed: Promise<unknown>;
        getHeader(name: string): string | string[] | number | undefined;
      };
    };
  };
  // In GKE, the pool server is behind the ALB — the routing extension sets internal dispatch
  // headers and authenticates them with a PER-REQUEST HMAC PROOF derived from the shared secret
  // (INTERNAL_HEADER_SECRET, injected from a Secret; the secret itself never crosses the wire —
  // routing-common.ts INTERNAL_DISPATCH_PROOF_HEADER). When the secret is set the pool trusts
  // dispatch headers only if the presented proof verifies over every routing input it is about to
  // act on; TRUST_INTERNAL_HEADERS is the legacy no-secret fallback (still used by some test
  // paths).
  // Declared here (rather than beside the server construction) because `revalidate` below is the
  // second entrance to the same trust boundary and must be configured identically.
  const trustInternalHeaders = process.env.TRUST_INTERNAL_HEADERS === "1";

  let handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  const revalidate = async ({
    urlPath,
    headers,
    opts,
  }: {
    urlPath: string;
    headers: Record<string, string | string[]>;
    opts: { unstable_onlyGenerated?: boolean };
  }): Promise<void> => {
    const mocked = createRequestResponseMocks({
      url: urlPath,
      headers: { host: "127.0.0.1", ...headers },
    });
    // N33: this is the SECOND door into handleRequest (Pages `res.revalidate()` re-enters the
    // pipeline in-process), and it used to skip everything createPoolServer installs — the
    // untrusted-dispatch-header strip, the internal-response-header strip, and guardStreamErrors —
    // while handleRequest still reads `x-output-id`/`x-mw-evaluated` as trusted. Not exploitable
    // today (Next builds those internal headers itself) but a trust boundary with two entrances,
    // one of them unguarded, is one bad `headers` pass-through away from being one. Both callers
    // now share the same boundary function.
    applyRequestTrustBoundary(
      mocked.req as unknown as IncomingMessage,
      mocked.res as unknown as ServerResponse,
      // P1: this door alone may carry the revalidation credential — it is the one this pool just
      // minted (`headers` above), not a client's. See PRERENDER_REVALIDATE_REQUEST_HEADERS.
      { internalSecret, trustInternalHeaders, proofHeaderNames, allowPrerenderRevalidate: true },
    );
    await handleRequest(
      mocked.req as unknown as IncomingMessage,
      mocked.res as unknown as ServerResponse,
    );
    await mocked.res.hasStreamed;

    const cacheHeader = mocked.res.getHeader("x-nextjs-cache");
    if (
      cacheHeader !== "REVALIDATED" &&
      mocked.res.statusCode !== 200 &&
      !(mocked.res.statusCode === 404 && opts.unstable_onlyGenerated)
    ) {
      throw new Error(`Invalid revalidate response ${mocked.res.statusCode} for ${urlPath}`);
    }
  };
  // Register the same fn on the router-server-methods global (the slot every sibling
  // adapter leaves unfilled — sibling survey 2026-08-01): route modules resolve
  // routerServerContext[relativeProjectDir] from this symbol when no requestMeta channel is
  // present, and the edge sandbox mirrors the symbol into its context (sandbox.js), so edge
  // API routes get the in-process res.revalidate() path too.
  {
    const routerGlobal = globalThis as typeof globalThis & Record<symbol, unknown>;
    const RouterServerContextSymbol = Symbol.for("@next/router-server-methods");
    const existing =
      (routerGlobal[RouterServerContextSymbol] as Record<string, unknown> | undefined) ?? {};
    routerGlobal[RouterServerContextSymbol] = {
      ...existing,
      ".": { ...(existing["."] as object | undefined), revalidate },
    };
  }
  // Next's local deploy-test harness (NEXT_ENABLE_ADAPTER=1) has neither Cloud CDN nor Valkey, so
  // it stands in Next's built-in filesystem cache for the platform cache and expects `next start`
  // response headers. This is E2E-only and MUST NOT be true in a real deployment — the second guard
  // (no VALKEY_URL) ensures production, which always sets it, never takes these branches. Single
  // source of truth so the three safety-critical flags below can never diverge.
  const emulateNextServer =
    process.env.NEXT_ENABLE_ADAPTER === "1" && process.env.VALKEY_URL === undefined;
  // Build-pinned RSC negotiation config (header name + output suffixes). Hoisted so the N18
  // `_rsc` validation below reads the SAME header names the dispatcher negotiates on — an app
  // with a custom RSC header must not silently skip the check.
  // N30 (SECURITY/CACHE): the pool's OWN PPR inventory, so the `no-store` verdict survives every
  // path that never sees the ext_proc tier's `x-nextjs-ppr` header. See createPprRouteMatcher.
  const isLocallyKnownPprRoute = createPprRouteMatcher({
    pprRoutes: routingManifest.pprRoutes,
    pprCapableRoutes: routingManifest.pprCapableRoutes,
    basePath: routingManifest.basePath ?? "",
    i18nLocales: (routingManifest.i18n as { locales?: string[] } | null)?.locales ?? [],
    rscConfig: poolRscConfig,
  });
  const actionWorkers = new Map<string, Set<string>>();
  const referencesPath = path.join(distDir, "server/server-reference-manifest.json");
  if (strictDynamicRoutes.length && existsSync(referencesPath)) {
    const references = JSON.parse(readFileSync(referencesPath, "utf8")) as {
      node?: Record<string, { workers?: Record<string, unknown> }>;
    };
    const { normalizeAppPath } = appRequire("next/dist/shared/lib/router/utils/app-paths") as {
      normalizeAppPath: (p: string) => string;
    };
    for (const [id, entry] of Object.entries(references.node ?? {})) {
      const templates = Object.keys(entry.workers ?? {})
        .map((worker) => normalizeAppPath(worker.replace(/^app\//, "/")))
        .filter((t) => t.includes("["));
      if (templates.length) actionWorkers.set(id, new Set(templates));
    }
  }
  const dispatcher = createDispatcher({
    handlerLoader,
    poolName,
    buildId,
    staticAssets,
    staticAssetIndex,
    releaseName,
    edgeRouteRunner,
    pprRoutes: routingManifest.pprRoutes,
    pprCapableRoutes: routingManifest.pprCapableRoutes,
    ...(routingManifest.htmlLimitedBots !== undefined
      ? { htmlLimitedBots: routingManifest.htmlLimitedBots }
      : {}),
    rscConfig: poolRscConfig,
    externalRewritePolicy: {
      mode: "external-rewrite",
      blockPrivateAddresses: routingManifest.externalRewrites?.blockPrivateAddresses === true,
      allowLoopback:
        routingManifest.externalRewrites?.allowLoopback === true ||
        process.env.ADAPTER_K8S_EXTERNAL_REWRITE_ALLOW_LOOPBACK === "1",
    },
    outputIds: Object.keys(poolManifest.outputs),
    strictDynamicRoutes,
    actionWorkers,
    runtimeStaticTemplates,
    prerenderedPaths,
    // Next's OWN build id (manifest) — clients build /_next/data URLs from the id Next
    // inlined, which under deploymentId mode is NOT the adapter's effective NEXT_BUILD_ID.
    buildIdForData: routingManifest.buildId ?? buildId,
    internalSecret,
    // Same covered-input list the trust boundary verifies with — a cross-pool hop signs the
    // proof for the sibling pool, which derives this list from its copy of the same manifest.
    proofHeaderNames,
    basePath: routingManifest.basePath ?? "",
    distDir,
    i18nLocales: (routingManifest.i18n as { locales?: string[] } | null)?.locales ?? [],
    // Build timestamp anchoring the ISR seed-freshness window and tagged build-seed age bound.
    // Newer adapters write it into the routing manifest; when absent, untagged ISR windows fall
    // back to pod start while tagged build seeds fail closed in `taggedSeedAgeExpired`.
    builtAt: (routingManifest as { builtAt?: string }).builtAt,
    routeExecutionTimeouts: routingManifest.routeExecutionTimeouts,
    poolResponseHeadTimeouts: routingManifest.poolResponseHeadTimeouts,
    revalidate,
    incrementalCacheShared: hasRegisteredCacheHandler(distDir),
    // NEXT_ENABLE_ADAPTER is set by Next's local deploy-test harness. That harness has neither
    // Cloud CDN nor Valkey, so let Next's built-in filesystem incremental cache stand in for the
    // platform PPR-shell cache and exercise shell upgrades/RDC end to end. Production deliberately
    // does NOT take this branch: cache entries that are unsafe for Cloud CDN belong in Valkey via
    // the registered cacheHandler, never in process-local memory or an ephemeral pod filesystem.
    entrypointOwnsPprShell: emulateNextServer,
    // Explicit E2E-only stand-in for classic Pages fallback:true cache orchestration: serve the
    // build shell on the first miss, then let Next's filesystem cache return the materialized page.
    // NEVER use this with Valkey or in production; shared cache state cannot live in one pod.
    emulatePlatformCache: emulateNextServer,
    // Only used when no classic incremental handler is registered (e.g. edge-middleware apps): lets
    // revalidateTag invalidate a PPR shell by checking its baked tags against the shared manifest.
    // Cache-components builds prerender /_not-found; the deployed contract then serves that
    // prerender for subresource requests (not-found-non-document), while a dynamic app keeps
    // next start's text/plain (not-found-non-document-dynamic).
    notFoundIsPrerendered: notFoundIsPrerenderedBuild(distDir),
    partialPrefetching: partialPrefetchingEnabled(distDir),
    ...(valkeyHandler
      ? {
          prepareUseCache: () => valkeyHandler.prepareForInvocation(),
          checkShellStale: (tags: string[]) => valkeyHandler.hasTagUpdates(tags),
        }
      : {}),
    // PPR MATERIALIZATION (see dispatch.ts platformCache): the pool's read view of the shared
    // incremental cache. Reads own tag staleness and fall back to the build seed through the
    // same fs-mirror as Next; ResponseCache writes through the registered handler.
    // Regeneration fires whenever the build has a preview identity (__NEXT_PREVIEW_MODE_ID,
    // loaded unconditionally from the prerender manifest at startup) — it is always-on, not
    // flag-gated.
    ...(platformCacheHandler
      ? {
          platformCache: {
            // getPeek, NOT get: dispatch reads entries to SERVE them and never
            // revalidates from these paths — get()'s single-flight lock consumption
            // starved the entrypoint's own revalidation (told FRESH, never regenerated;
            // rdc stale-forever, traced 2026-08-04). Only Next's own reads through the
            // registered cacheHandler may spend the lock.
            read: (key: string, ctx?: { kind?: string }) =>
              platformCacheHandler!.getPeek(key, ctx ?? {}),
            readStored: (key: string, ctx?: { kind?: string; softTags?: string[] }) =>
              platformCacheHandler!.getStored(key, ctx ?? {}),
            readSeed: (key: string, ctx?: { kind?: string }) =>
              platformCacheHandler!.getSeed(key, ctx ?? {}),
            write: (
              key: string,
              data: Record<string, unknown>,
              ctx?: {
                revalidate?: number | false;
                cacheControl?: { revalidate?: number | false; expire?: number };
                tags?: string[];
              },
            ) => platformCacheHandler!.set(key, data, ctx),
          },
        }
      : {}),
  });

  const retainedBuild = createRetentionReader({
    buildId,
    ...(process.env.ADAPTER_K8S_RETENTION_FILE
      ? { file: process.env.ADAPTER_K8S_RETENTION_FILE }
      : {}),
    ...(process.env.INTERNAL_HEADER_SECRET ? { secret: process.env.INTERNAL_HEADER_SECRET } : {}),
  });
  handleRequest = async (req, res) => {
    let url: URL;
    try {
      // N10 (SECURITY): the authority must come from Host, never from the request target.
      // `new URL("//evil.example/x", base)` read the target as protocol-relative — it parsed
      // with host `evil.example`, so the pool served `/x` under the key `//evil.example/x`
      // (CDN key/content confusion) and emitted `Location: http://evil.example/x` for any
      // rule redirect (open redirect) — and threw outright for a bare `//`, which became a
      // 400 where `next start` 308s to `/`. parseRequestUrl splices the target after a
      // VALIDATED authority, so `//…` stays a path and collapseSlashesRedirect normalizes it.
      url = parseRequestUrl(req.url ?? "/", req.headers.host);
      // TLS terminates at ingress. Middleware must see the public scheme too:
      // an http URL here makes auth middleware write development session cookies
      // while Node handlers correctly look for the HTTPS cookie names.
      url.protocol = `${validatedForwardedProtocol(req) ?? "http"}:`;
    } catch {
      // A malformed Host header (or absolute-form request-target) must not become a
      // 500 — it's the client's own protocol error.
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    const retained = await retainedBuild(
      url,
      req.method ?? "GET",
      typeof req.headers["x-deployment-id"] === "string"
        ? req.headers["x-deployment-id"]
        : undefined,
      typeof req.headers["next-action"] === "string" ? req.headers["next-action"] : undefined,
    );
    if (retained) {
      await proxyRetainedBuild(req, res, retained.origin, retained.responseHeadTimeoutMs);
      return;
    }

    // When middleware's `matcher` covers this path, it must run BEFORE the
    // filesystem fast paths — Next runs middleware for matched static/public
    // requests (e.g. a matcher on `/file.svg` or `/_next/static/css/:path*`).
    // The catch-all matcher excludes /_next/, so normal middleware still lets
    // static assets fast-path. Skip the fast paths in that case and let
    // resolve() run middleware.
    // S2 (SECURITY). Coverage here is PATH-ONLY — `has`/`missing` deliberately ignored.
    //
    // A full `matchesMiddleware` verdict is per-REQUEST, because those conditions read this
    // request's own cookies and headers. But every consumer in this function decides something
    // whose effect outlives one request: the forced CDN cache-control verdict, and the
    // static/`_next/data` fast paths that skip resolution. The CDN entry they govern is SHARED,
    // and the cache key holds neither `Cookie` nor `Authorization` — so the request that does
    // NOT match a conditional matcher would fill the cache with a shared-cacheable body that
    // the request which DOES match then hits, ahead of the post-cache extension, with
    // middleware never running. Treating a conditionally-covered path as covered is the only
    // verdict that is correct for a shared consequence.
    //
    // The decision to actually RUN middleware is not made here — it belongs to resolve(), which
    // evaluates the conditions per request as `next start` does. See routing-common.ts
    // (matchesMiddleware vs middlewareMayCoverPath).
    // A path-based assetPrefix (e.g. "/assets") prefixes `_next/static` URLs; strip it so those
    // requests are served/404'd like un-prefixed ones. (URL assetPrefixes point at a separate host,
    // so those requests never reach the pool.) Computed here rather than at the serve site because
    // both middlewareMayCoverPath (i18n) and the PPR verdict below need basePath.
    const basePath = routingManifest.basePath ?? "";
    const middlewareMayCover =
      !!(middlewareModule || edgeMiddlewareRunner) &&
      middlewareMayCoverPath(middlewareMatchers, url, {
        i18n: routingManifest.i18n,
        basePath,
        trailingSlash: routingManifest.trailingSlash,
      });
    const staticPathname =
      assetPrefix && url.pathname.startsWith(assetPrefix + "/_next/static/")
        ? url.pathname.slice(assetPrefix.length)
        : url.pathname;
    // True for a request the pool answers from disk/the static manifest as a PLAIN asset —
    // `/_next/*` (chunks, data payloads, the optimizer) and manifest entries that are not
    // prerenders (public/ files, build assets). Prerenders are deliberately NOT plain assets: a
    // PPR route has a manifest entry of its own and must keep its PPR verdict. Without this
    // exclusion a root optional catch-all PPR template (`/[[...slug]]`) matches every asset URL
    // and would force `no-store` onto immutable chunks that `next start` serves `immutable`.
    const servedAsPlainAsset =
      staticPathname.startsWith("/_next/") ||
      stripBasePath(url.pathname, basePath).startsWith("/_next/") ||
      staticAssetIndex.hasPlainPath(url.pathname);

    // next.config headers() + middleware response headers, serialized by the routing
    // extension (secret-gated: server.ts already stripped the header unless the request
    // proved trust). Parsed ONCE here — the forced cache-policy wrapper below must see an
    // explicit app-owned cache-control before any response is written, and the Phase-2
    // dispatch reuses the same parse. Deleted immediately so it can never leak to handlers.
    // `let`, not `const`: enforceDispatchBodyBinding below can REVOKE this request's trust after
    // this parse has already happened, and the revocation has to reach the values it captured.
    const extResolvedHeadersField = parseDispatchHeaderMap(req.headers["x-resolved-headers"]);
    let extResolvedHeaders = extResolvedHeadersField.ok ? extResolvedHeadersField.value : undefined;
    delete req.headers["x-resolved-headers"];
    // N40 (SECURITY). The middleware's FINAL request-header set, stamped by the routing
    // extension (routing-service/handler.ts) and secret-gated exactly like
    // `x-resolved-headers` — server.ts already stripped it unless the request proved trust.
    // `responseToMiddlewareResult` has already resolved the override list into it, so this is
    // the authoritative REPLACEMENT set for `req.headers` (a header absent from the set means
    // DELETED); dispatch.ts installs it that way for Phase 1
    // (`resolution.middlewareRequestHeaders`) and the Phase-2 branch below now feeds the same
    // field. Without it, `NextResponse.next({ request: { headers } })` was a total no-op in
    // production — a middleware that strips a spoofed `x-user-id` or stamps
    // `x-authenticated-user` accomplished NEITHER at the edge, while `x-mw-evaluated: ran`
    // told this pool the middleware stage was already complete, so the client's spoofed header
    // reached the handler unmodified. Parsed with the SAME reader as `x-resolved-headers` (one
    // wire shape) and deleted immediately so it can never leak to a handler on either phase.
    // `let` for the same reason as `extResolvedHeaders` above.
    const extMwRequestHeadersField = parseDispatchHeaderMap(req.headers["x-mw-request-headers"]);
    let extMwRequestHeaders = extMwRequestHeadersField.ok
      ? extMwRequestHeadersField.value
      : undefined;
    delete req.headers["x-mw-request-headers"];
    const extRouteMatchesField = parseDispatchRouteMatches(req.headers["x-route-matches"]);
    const extInvocationQueryField = parseDispatchInvocationQuery(req.headers["x-invoke-query"]);
    const extDeadlineField = parseDispatchDeadline(req.headers[INTERNAL_EXECUTION_DEADLINE_HEADER]);
    const extExternalRewriteField = parseDispatchExternalRewrite(
      req.headers["x-external-rewrite-url"],
    );
    let extExternalRewrite = extExternalRewriteField.ok ? extExternalRewriteField.value : undefined;
    delete req.headers["x-external-rewrite-url"];
    const extDispatchMetadataValid =
      extResolvedHeadersField.ok &&
      extMwRequestHeadersField.ok &&
      extRouteMatchesField.ok &&
      extInvocationQueryField.ok &&
      extDeadlineField.ok &&
      extExternalRewriteField.ok;

    // The explicit app-owned cache-control for this request, if any: from the routing
    // extension's resolved verdict (Phase 2, above) or from local resolution (Phase 1
    // fills this in after resolve()). The forced-cache wrapper reads it lazily at
    // writeHead time — every response write happens after the owning phase populated it.
    let appCacheControl: string | null = extResolvedHeaders?.get("cache-control") ?? null;

    // Force the CDN caching verdict for four kinds of request (anything else keeps its origin
    // Cache-Control):
    //   • Verified preview and revalidation renders must not populate shared caches.
    //   • PPR routes stream a per-request dynamic resume onto the shell, so the response must
    //     never be edge-cached — `no-store`. Chunked encoding alone does NOT stop Cloud CDN
    //     from caching (proven), so this override is required. N30: the verdict is computed
    //     LOCALLY from this build's PPR inventory; the routing service's `x-nextjs-ppr`
    //     dispatch header is only a hint that can confirm it, never the sole source.
    //   • Middleware-matched routes must reach the ext_proc extension every request (the
    //     verdict can change), so they must revalidate — `no-cache` (App Hosting model).
    //   • N18 (SECURITY) RSC requests whose `_rsc` cache-busting param does not authenticate
    //     their RSC headers — `no-store`. THE POOL IS THE RIGHT TIER for this, deliberately:
    //     it is the only one every request reaches (invariant #1: a request arriving without
    //     trusted dispatch headers is fully re-resolved here) AND the only one that owns the
    //     response's Cache-Control and Cache-Tag. The ext_proc routing service is post-cache on
    //     GXLB (docs/superpowers/plans/gcp-edge-compute-cdn-findings.md — the same ordering fact
    //     `forcedCdnCacheControl`'s middleware rule exists for), and it never sees a Phase-1
    //     request at all, so a check there alone would leave the invariant unenforced. It DOES
    //     cover its own immediate responses (middleware-authored bodies and rule redirects never
    //     touch a pool) — see routing-service/handler.ts.
    //     Restricted to GET/HEAD: no other method's response is shared-cacheable, and leaving
    //     POST alone keeps server actions (which carry router state headers) untouched.
    // `no-store` wins when a request falls into more than one of these.
    const rscHeadersUnvalidated =
      (req.method === "GET" || req.method === "HEAD") &&
      rscCacheBustingUnvalidated({
        header: (name) => req.headers[name],
        searchParams: url.searchParams,
        rsc: poolRscConfig,
      });
    // N30 (SECURITY/CACHE): compute the PPR verdict LOCALLY and treat `x-nextjs-ppr` as a hint.
    // The header is stamped only by the ext_proc tier, so relying on it lost the verdict on every
    // pool-only path (ext_proc fail-open, CEL-excluded path, an app with no middleware and hence
    // no extension at all, a timeout shed, a body request, a cross-pool hop) — and the fail-safe
    // path then passed the entrypoint's `s-maxage=31536000` through with NO cache-tag, so Cloud
    // CDN stored an unfinished shell for a year that cutover invalidation could never purge (the
    // M13 stale-apex class). `next start` answers a PPR document `private, no-cache, no-store,
    // max-age=0, must-revalidate` (measured, Next 16.2.10). The trusted output id is preferred
    // when present (it is the exact route the upstream resolved); otherwise the request pathname
    // is matched against the local PPR inventory. Untrusted dispatch headers were already
    // stripped in server.ts, so reading x-output-id here cannot be steered by a client.
    const extPprOutputId = req.headers["x-output-id"];
    const isPprRoute =
      req.headers["x-nextjs-ppr"] === "1" ||
      (typeof extPprOutputId === "string" && isLocallyKnownPprRoute(extPprOutputId)) ||
      (!servedAsPlainAsset && isLocallyKnownPprRoute(url.pathname));
    const previewRequest = isVerifiedPreviewRequest(req);
    let forcedCacheControl: ReturnType<typeof forcedCdnCacheControl> = previewRequest
      ? "no-store"
      : forcedCdnCacheControl({
          isPprRoute,
          // S2: path-only. A conditionally-covered route must be treated as covered here —
          // the cache entry this decides is shared across requests whose has/missing verdicts
          // differ, and the cache key cannot partition on a cookie.
          middlewareCovers: middlewareMayCover,
          emulateNextServer,
          rscHeadersUnvalidated,
        });
    if (forcedCacheControl || middlewareModule || edgeMiddlewareRunner) {
      const originalWriteHead = res.writeHead.bind(res);
      // Cache-control values seen BEFORE a later wrapper rewrote the headers argument.
      // dispatch's resolved-header merge stacks OVER this wrapper and MUTATES the
      // argument in place (replacing the serve site's cache-control with the resolved
      // value) — so by the time forceCacheControl runs, a handler's own `no-store` has
      // already been overwritten there. The writeHead setter below prefixes every
      // later-stacked wrapper with a recorder that snapshots the serve site's values
      // first; the never-weaken-`no-store` rule depends on this record.
      const preMergeCacheControls: string[] = [];
      const forceWriteHead = function forceCacheControl(...args: unknown[]) {
        if (!forcedCacheControl) {
          return originalWriteHead(...(args as Parameters<typeof originalWriteHead>));
        }
        // An EXPLICIT app-owned cache-control (next.config headers() / middleware response
        // headers, carried by the resolved routing verdict) overrides the middleware-matched
        // `no-cache` default — the app took ownership of the cache decision, matching
        // `next start`, which serves the headers() value on matched responses.
        // explicitCacheControlWins pins the precedence: never for the PPR `no-store`
        // verdict, and never weakening a response that itself declares `no-store`.
        const currentCacheControls = observedCacheControls(args, res);
        if (
          explicitCacheControlWins({
            forced: forcedCacheControl,
            resolvedCacheControl: appCacheControl,
            responseCacheControls: [...preMergeCacheControls, ...currentCacheControls],
          })
        ) {
          // dispatch's resolved-header merge only rewrites a headers ARGUMENT — a serve
          // site that used setHeader (or passed no headers arg) still needs the explicit
          // value stamped. And the CDN cache tag must be reconciled with the EFFECTIVE
          // cache-control (M13 rule: mutable cacheable ⇒ deploy-tagged so cutover can
          // invalidate it; uncacheable ⇒ never tagged): strip any tag a serve site
          // stamped from its pre-merge default, then re-derive from the app value.
          for (let i = 1; i < args.length; i++) {
            const arg = args[i];
            if (arg && typeof arg === "object") {
              args[i] = filterWriteHeadHeadersArg(arg, (name) => {
                const lower = name.toLowerCase();
                return (
                  lower === "cache-tag" ||
                  (SHARED_CACHE_ALTERNATE_HEADERS as readonly string[]).includes(lower)
                );
              });
            }
          }
          res.removeHeader("cache-tag");
          for (const alt of SHARED_CACHE_ALTERNATE_HEADERS) res.removeHeader(alt);
          res.setHeader("cache-control", appCacheControl!);
          const reconciledTag = cdnCacheTag(appCacheControl!, buildId)["cache-tag"];
          if (reconciledTag) res.setHeader("cache-tag", reconciledTag);
          return originalWriteHead(...(args as Parameters<typeof originalWriteHead>));
        }
        // When the forced verdict is middleware `no-cache` (not strict `no-store` / preview)
        // and the response itself already emits a non-empty Cache-Control policy that grants
        // NO shared-cache freshness (e.g. Next's dynamic `private, no-cache, no-store,
        // max-age=0, must-revalidate`), preserve that stricter/equivalent header verbatim
        // instead of downgrading it to bare `no-cache`. Shared-cache alternates and deploy
        // cache-tags are still stripped so no CDN caches or tags the response.
        const nonEmptyResponseCacheControls = currentCacheControls
          .map((cc) => cc.trim())
          .filter(Boolean);
        const preserveResponseCacheControl =
          forcedCacheControl === "no-cache" &&
          !previewRequest &&
          nonEmptyResponseCacheControls.length > 0 &&
          nonEmptyResponseCacheControls.every((cc) => !grantsSharedCacheFreshness(cc));
        // forcedCacheControl is always no-cache/no-store (uncacheable), so a serve site's
        // preliminary cache-control (unless preserved above), alternate CDN cache headers
        // (Expires, CDN-Cache-Control, Surrogate-Control), AND its CDN cache-tag are all
        // moot — strip them so no CDN caches the response or receives a stale tag.
        // The headers argument may be an object, a tuple array, or a FLAT array
        // ([name1, value1, …]) — filterWriteHeadHeadersArg handles every shape Node
        // accepts (a tuple-only filter let the flat form sail past).
        for (let i = 1; i < args.length; i++) {
          const arg = args[i];
          if (arg && typeof arg === "object") {
            args[i] = filterWriteHeadHeadersArg(arg, (name) => {
              const lower = name.toLowerCase();
              return (
                (!preserveResponseCacheControl && lower === "cache-control") ||
                lower === "cache-tag" ||
                (SHARED_CACHE_ALTERNATE_HEADERS as readonly string[]).includes(lower)
              );
            });
          }
        }
        res.removeHeader("cache-tag");
        for (const alt of SHARED_CACHE_ALTERNATE_HEADERS) res.removeHeader(alt);
        if (!preserveResponseCacheControl) {
          res.setHeader("cache-control", previewRequest ? "private, no-store" : forcedCacheControl);
        }
        return originalWriteHead(...(args as Parameters<typeof originalWriteHead>));
      } as typeof res.writeHead;
      // Accessor instead of a plain assignment: later wrappers install themselves with
      // `res.writeHead = wrapped(res.writeHead.bind(res))` (dispatch's resolved-header
      // merge does exactly this), and the merge mutates the headers argument before this
      // wrapper can read it. The setter re-wraps anything stacked later with the
      // pre-merge cache-control recorder; the getter keeps normal stacking intact.
      let stackedWriteHead: typeof res.writeHead = forceWriteHead;
      Object.defineProperty(res, "writeHead", {
        configurable: true,
        get() {
          return stackedWriteHead;
        },
        set(next: typeof res.writeHead) {
          stackedWriteHead = function recordPreMergeCacheControls(...args: unknown[]) {
            preMergeCacheControls.push(...observedCacheControls(args, res));
            return (next as (...a: unknown[]) => ServerResponse).apply(res, args);
          } as typeof res.writeHead;
        },
      });
    }

    // Serve _next/static/* and _next/data/* directly from filesystem.
    // In production, CDN handles these. In standalone/emulate mode, the pool server must serve them.
    if (!middlewareMayCover && staticPathname.startsWith("/_next/static/")) {
      // S30, same containment as the public/data/image disk serves: the request path is
      // percent-encoded (so `%2f` stays a literal character and the WHATWG parser has
      // already folded dot segments — lexical traversal is not possible here), but a bare
      // path.join FOLLOWS SYMLINKS, and an escaping symlink inside .next/static is
      // reachable under emulate/local dev against a working tree (a malicious postinstall,
      // a committed symlink). resolveWithinRoot's realpath re-check closes exactly that.
      const filePath = resolveWithinRoot(
        path.join(distDir, "static"),
        staticPathname.slice("/_next/static/".length),
      );
      let staticStat: ReturnType<typeof statSync> | null = null;
      if (filePath) {
        try {
          staticStat = statSync(filePath);
        } catch {
          staticStat = null;
        }
      }
      if (filePath && staticStat?.isFile()) {
        // N31: a build asset answers GET/HEAD only. `next start`'s router-server sets
        // `Allow: GET, HEAD` and 405s every other method BEFORE serveStatic (measured:
        // POST/PUT/DELETE on a chunk → 405; the adapter used to answer 200 with the full body
        // AND the deploy cache-tag, having read and discarded the request body). Placed before
        // the read so an oversized write to an asset URL is refused without buffering it.
        if (!isReadMethod(req.method)) {
          methodNotAllowed(res);
          return;
        }
        // Mirror Next's own server: service workers are revalidated (not immutable) and get
        // Service-Worker-Allowed; every other _next/static asset is immutable.
        const { cacheControl, headers } = nextStaticAssetHeaders(staticPathname, basePath);
        const middleAsset = middleAssetsByPath.get(filePath);
        if (
          middleAsset &&
          handOffStaticAsset(req, res, middleAsset, {
            "content-type": getContentType(staticPathname),
            "cache-control": cacheControl,
            ...headers,
          })
        )
          return;
        await serveDiskAsset(req, res, filePath, staticStat, {
          "content-type": getContentType(staticPathname),
          "cache-control": cacheControl,
          ...headers,
        });
        return;
      }
      // A missing `/_next/static/*` asset is a plain 404 — these paths are never app routes, so
      // don't fall through to render the app's (HTML) 404 page. Matches Next's own router-server.
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    // Pages Router SSG data routes: /_next/data/<buildId>/<page>.json.
    // SSG data JSONs exist only in the build output (no manifest entry), so
    // serve them from disk — but only when no pool output owns the data
    // pathname: GSSP and ISR pages have function outputs keyed by their data
    // URL, and those must go through dispatch so the handler (and its
    // incremental cache) produces the payload.
    // Next's own build id (see buildIdForData above) — clients inline it into data URLs.
    const dataPrefix = `${basePath}/_next/data/${routingManifest.buildId ?? buildId}/`;
    let pagesDataRoutingUrl: URL | undefined;
    if (!middlewareMayCover && url.pathname.startsWith(dataPrefix)) {
      const dataPath = url.pathname.slice(dataPrefix.length);
      // Map the data URL to its page: /_next/data/<id>/en/blog/x.json → /en/blog/x
      const pagePathWithoutBase = "/" + dataPath.replace(/\.json$/, "");
      const pagePath =
        pagePathWithoutBase === "/index" ? basePath || "/" : `${basePath}${pagePathWithoutBase}`;
      const owned =
        handlerLoader.has(url.pathname) ||
        handlerLoader.has(pagePath) ||
        templateOutputCandidates(pagePath, Object.keys(poolManifest.outputs)).some((t) =>
          handlerLoader.has(t),
        );
      // GSSP/ISR data is owned by a handler (and its incremental cache) —
      // fall through to dispatch for those; serve only truly static SSG data.
      if (!owned) {
        // N30 (SECURITY): this serve is `.next/server/pages` — the ENTIRE Pages server build.
        // With no `.json` requirement and no inventory check it was a read primitive over that
        // directory for anyone who knows the build id (it is public, in every asset URL).
        // Measured against `next start` on a real fixture: `/_next/data/<id>/_app.js` → 200 with
        // the compiled server bundle, `_app.js.map` → 200 (⇒ original TypeScript source),
        // `_app.js.nft.json` → 200 with absolute build-machine paths; `next start` 404s all
        // three. Note `.json` ALONE is not enough — `_app.js.nft.json` ends in `.json` — so the
        // page the data URL maps to must also be a real prerender of this build. `next start`
        // 404s a data URL for a page with no data route too (measured: `/index.json` for a
        // static `/` with no getStaticProps, and the un-prefixed `/ssg.json` in an i18n app),
        // which is exactly what this inventory check reproduces.
        const dataPageIsPrerendered =
          trailingSlashVariants(pagePath).some((variant) => prerenderedPaths.has(variant)) ||
          staticAssets.some(
            (a) =>
              a.prerender &&
              (a.pathname === pagePath ||
                a.pathname === (pagePath === (basePath || "/") ? `${basePath}/index` : pagePath)),
          );
        // Containment is re-asserted at the point of consumption even though WHATWG URL
        // normalization already collapses `..`/`%2e%2e` and never decodes `%2f`.
        const filePath = dataPath.endsWith(".json")
          ? resolveWithinRoot(path.join(distDir, "server", "pages"), dataPath)
          : null;
        // Draft mode bypasses the static serve (survey Tier 1 #2): an AUTHENTICATED
        // `__prerender_bypass` cookie (validated constant-time against the build's
        // previewModeId, same gate as the strict-404 yield in dispatch.ts) must fall through
        // to a live render, exactly as `next start` does. An invalid cookie value changes
        // nothing — honoring arbitrary values would let any client bust this tier.
        let dataStat: ReturnType<typeof statSync> | null = null;
        if (filePath) {
          try {
            dataStat = statSync(filePath);
          } catch {
            dataStat = null;
          }
        }
        if (
          dataPageIsPrerendered &&
          filePath &&
          dataStat?.isFile() &&
          !isVerifiedPreviewRequest(req)
        ) {
          // Scope 405 strictly to static/SSG data files (not handler-owned getServerSideProps POST).
          if (!isReadMethod(req.method)) {
            methodNotAllowed(res);
            return;
          }
          await serveDiskAsset(req, res, filePath, dataStat, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "public, max-age=0, must-revalidate",
          });
          return;
        }
        // Anything else falls through to normal resolution exactly as before — deliberately,
        // not a flat 404: a data route owned by ANOTHER pool has no handler and no file here and
        // must still reach the cross-pool proxy, and an unknown data URL then gets the app's own
        // 404 page, which is what `next start` answers (404, text/html, the rendered 404).
      } else {
        // Route lookup operates on the public page pathname, while the Pages
        // entrypoint must still observe the original `/_next/data/...` URL so
        // it negotiates JSON. Keep req.url untouched and use this URL only to
        // locate the owning page/dynamic template.
        pagesDataRoutingUrl = new URL(url);
        // N11: with `trailingSlash: true` the page form of a data URL must carry the slash.
        // Next's own add-slash 308 rule (routeGraph.beforeMiddleware) would otherwise fire on
        // the slash-less page path and answer the DATA request with a redirect to the HTML
        // page, breaking client-side navigation. Mirrors prepareRequest's data-URL mapping.
        pagesDataRoutingUrl.pathname =
          routingManifest.trailingSlash && pagePath !== "/" && !pagePath.endsWith("/")
            ? `${pagePath}/`
            : pagePath;
      }
    }

    const headers = requestHeaders(req);

    let bodyBuffer: Buffer | null;
    try {
      bodyBuffer = isReadMethod(req.method) ? null : await readRequestBody(req, res);
    } catch (err) {
      const overLimit = err instanceof BodyTooLargeError;
      const overBudget = err instanceof BodyBudgetExceededError;
      if (overLimit || overBudget) {
        // readRequestBody deliberately left the socket alive (paused, not destroyed):
        // destroying first turns the 413 into an ECONNRESET the client can't read.
        // Say we're closing, flush the response, and only then tear the socket down
        // so the remainder of the oversized upload can't pin the connection.
        //
        // N34: the process-wide budget answers 503 + Retry-After, not 413 — the request itself
        // was within the per-request limit; the POD is out of admission capacity. That is the
        // distinction a client (and an operator reading logs) needs, and 503 is the status a
        // load balancer will retry elsewhere.
        if (overBudget) {
          console.warn(
            `[pool-server] refusing upload: in-flight request bodies would exceed ` +
              `${MAX_INFLIGHT_BODY_BYTES} bytes (ADAPTER_K8S_MAX_INFLIGHT_BODY_BYTES)`,
          );
        }
        res.writeHead(overBudget ? 503 : 413, {
          "content-type": "text/plain; charset=utf-8",
          connection: "close",
          ...(overBudget ? { "retry-after": "1", "cache-control": "no-store" } : {}),
        });
        res.end(overBudget ? "Service Unavailable" : "Payload Too Large");
        // 'finish' never fires if the socket dies first (client gone mid-flush) —
        // listen for 'close' too so the paused oversized upload can't pin the
        // connection. destroy() on an already-destroyed socket is a no-op.
        const teardown = () => {
          if (!req.destroyed) req.destroy();
        };
        res.once("finish", teardown);
        res.once("close", teardown);
        return;
      }
      throw err;
    }
    if (bodyBuffer !== null) {
      // Next.js action-handler checks request meta first when the original
      // Node stream has already been consumed upstream. Preserve Buffer.alloc(0): the cross-pool
      // proof must bind a known-empty body instead of weakening it to ABSENT.
      addRequestMeta(req as unknown as Record<PropertyKey, unknown>, "actionBody", bodyBuffer);
    }

    // A0-DP-5 (SECURITY). The second half of the dispatch proof's body binding. The trust boundary
    // verified the MAC (which covers the digest the signer DECLARED, so it cannot be edited in
    // transit) but had no body to compare it against — the boundary runs at the header phase, by
    // design. This is the single point on the serving path where the body becomes known, so a
    // mismatch revokes trust here: the dispatch vocabulary is stripped from `req.headers` and this
    // request re-resolves locally with its real body, exactly like an unproven one. Closes the
    // cross-pool replay where an observed POST proof was re-sent with attacker-chosen bytes.
    //
    // WHERE THIS SITS IN THE ORDER, precisely — the revocation strips HEADERS, and cannot undo a
    // value already captured into a local:
    //   • AFTER the `x-resolved-headers` parse, the `x-mw-request-headers` parse and the PPR
    //     `x-output-id` peek above. Those three ran before the body existed, so the revocation has
    //     to reach their captures explicitly; that is what the block below does.
    //   • BEFORE every read of the trusted `x-mw-evaluated` / `x-output-id` dispatch verdict
    //     (the Phase-2 branch, the image fast path). Those re-read `req.headers` after the strip,
    //     so they see an untrusted request and fall through to local resolution on their own.
    if (!enforceDispatchBodyBinding(req, bodyBuffer)) {
      // Trust is revoked: drop what the pre-body captures took from the now-untrusted verdict.
      // `appCacheControl` is the load-bearing one — it was seeded unconditionally from
      // `x-resolved-headers`, and it feeds the forced-cache-policy wrapper (this request's
      // Cache-Control and its derived CDN cache-tag), so leaving it would let the replayed proof
      // still choose the response's cache policy. Nulling it hands the slot back to local
      // resolution, which re-seeds it below exactly as it does for a request that never presented
      // a proof. `isPprRoute` is deliberately NOT recomputed: its inputs only ever OR the verdict
      // ON (`no-store`), so a forged `x-output-id` can only make the cache policy stricter, and
      // the wrapper it feeds is already installed above.
      extResolvedHeaders = undefined;
      extMwRequestHeaders = undefined;
      extExternalRewrite = undefined;
      appCacheControl = null;
      // P1: enforceDispatchBodyBinding stripped the revalidation credential from `req.headers`,
      // but resolve reads the `headers` snapshot taken before the body existed. A credential the
      // revoked proof vouched for must not reach the matcher (it would skip middleware).
      for (const h of PRERENDER_REVALIDATE_REQUEST_HEADERS) headers.delete(h);
    }

    // Opt-in diagnostic only. NEVER log request bodies or router state: Server Action
    // bodies routinely carry credentials, tokens, and PII, and were previously written to
    // production logs on every action. Body length only, and only when explicitly enabled.
    if (
      process.env.ADAPTER_K8S_DEBUG_ACTIONS === "1" &&
      isServerActionRequest(headers, req.method ?? "GET")
    ) {
      console.log("[pool-server] action request", {
        url: url.pathname,
        method: req.method,
        nextAction: headers.get("next-action"),
        rsc: headers.get("rsc"),
        accept: headers.get("accept"),
        nextRouterStateTreeLength: headers.get("next-router-state-tree")?.length ?? 0,
        nextUrl: headers.get("next-url"),
        contentType: headers.get("content-type"),
        contentLength: headers.get("content-length"),
        bodyLength: bodyBuffer?.length ?? 0,
      });
    }

    const requestHasBasePath =
      !basePath || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
    const imagePlatformPath = requestHasBasePath
      ? stripBasePath(url.pathname, basePath)
      : url.pathname;
    const isImageRequest =
      requestHasBasePath &&
      (imagePlatformPath === "/_next/image" || imagePlatformPath === "/_next/image/");
    const upstreamMiddlewareVerdict = req.headers["x-mw-evaluated"];
    const upstreamAlreadyResolved =
      typeof upstreamMiddlewareVerdict === "string" &&
      MW_EVALUATED_TRUSTED.has(upstreamMiddlewareVerdict) &&
      extDispatchMetadataValid;
    const upstreamInvokePath = req.headers["x-invoke-path"];
    const upstreamRewrotePlatform =
      upstreamAlreadyResolved &&
      (extExternalRewrite !== undefined ||
        (typeof upstreamInvokePath === "string" &&
          !targetsSamePlatformUrl(upstreamInvokePath, url)));
    const shouldHandleImage = isImageRequest && !upstreamRewrotePlatform;

    // Next routing runs before the optimizer for every method. Redirects, middleware-authored
    // responses and rewrites away from the optimizer are terminal. An unchanged app catch-all is
    // not: BaseServer gives its platform image route priority over the selected page output.
    if (shouldHandleImage && upstreamAlreadyResolved) {
      // A trusted routing extension already ran this phase. Reuse its result rather than running
      // middleware twice; body-capable requests never carry this assertion because the header-only
      // extension deliberately hands those to the pool for local resolution.
      applyMiddlewareRequestHeaders(req, extMwRequestHeaders);
      installResolvedResponseHeaders(res, extResolvedHeaders);
    } else if (shouldHandleImage) {
      // A corrupt phase-two verdict is indivisible: do not expose the surviving transport
      // fields to image-route middleware while locally rebuilding the decision.
      for (const header of INTERNAL_DISPATCH_HEADERS) {
        delete req.headers[header];
        headers.delete(header);
      }
      const resolution = await resolvePlatformRequest(
        resolver,
        url,
        headers,
        req.method ?? "GET",
        createBufferedStream(bodyBuffer),
      );
      if (resolution.kind !== "continue-platform") {
        await dispatcher.dispatch(req, res, resolution);
        return;
      }
      applyMiddlewareRequestHeaders(req, resolution.middlewareRequestHeaders);
      installResolvedResponseHeaders(res, resolution.resolvedHeaders);
      if (appCacheControl === null) {
        appCacheControl = resolution.resolvedHeaders?.get("cache-control") ?? null;
      }
    }

    // Next image optimization: /_next/image?url=...&w=...&q=...
    // Fetches the source with adapter safeguards, then delegates to the app’s Next optimizer.
    // Both forms: a custom images.loaderFile commonly emits `/_next/image/?url=…` (the
    // upstream loader-config fixture does), and `trailingSlash: true` apps mirror it. The
    // exact match silently bypassed the optimizer for the slash form (canary.97 catch-up ②).
    if (shouldHandleImage) {
      await imageHandler.handle(req, res, url, (value) => {
        forcedCacheControl = value;
      });
      return;
    }

    // public/ files deliberately have NO pre-routing fast path here. They are in the
    // static-assets manifest (see emit/static-assets.ts), so Phase 2 serves them via
    // dispatcher.dispatch and Phase 1 via resolve() → dispatch — both of which merge the
    // resolved routing verdict (next.config headers() / middleware response headers)
    // over the adapter's `public, max-age=0, must-revalidate` + deploy-tag default (N50:
    // the manifest's public-file default was `max-age=3600`, which `next start` never
    // sends — measured `public, max-age=0` on 16.2.10 — and it now matches the value this
    // file already uses at :489). A pre-parse disk
    // serve here returned the hardcoded default and silently dropped headers() and
    // middleware headers. servePublicFileFromDisk remains as the last resort for files
    // the manifest missed (both phases, below).

    // Phase 2+: if dispatch headers exist (from route extension), use them directly.
    // These are only present when the request passed the secret check in server.ts (else they
    // were stripped), so they can be trusted here.
    const extOutputId = req.headers["x-output-id"] as string | undefined;
    const extMwEvaluated = req.headers["x-mw-evaluated"] as string | undefined;
    const statusHeader = req.headers["x-mw-response-status"];
    const extResponseStatus =
      typeof statusHeader === "string" && /^[2-5][0-9]{2}$/.test(statusHeader)
        ? Number(statusHeader)
        : undefined;
    const extResponseStatusValid = statusHeader === undefined || extResponseStatus !== undefined;
    const routeMatches = extRouteMatchesField.ok ? (extRouteMatchesField.value ?? null) : null;
    delete req.headers["x-mw-evaluated"];
    // Skip the pool's own middleware ONLY when the trusted upstream POSITIVELY asserts it
    // evaluated the middleware stage (x-mw-evaluated ∈ ran/skip-nomatch/none). x-output-id
    // alone is NOT proof — a broken ext_proc or cross-pool proxy can emit routing headers
    // without having run middleware. Absent / `error` / unrecognized ⇒ fall through to
    // Phase 1 below so the pool evaluates middleware itself. Both headers are secret-gated
    // (untrusted ones were already stripped in server.ts), so this can't be forged.
    if (
      (extOutputId || extExternalRewrite) &&
      extMwEvaluated &&
      MW_EVALUATED_TRUSTED.has(extMwEvaluated) &&
      extDispatchMetadataValid &&
      extResponseStatusValid
    ) {
      const pool = (req.headers["x-upstream-pool"] as string) ?? poolName;

      // Public files flow through dispatch via the static manifest (which merges
      // extResolvedHeaders — parsed and deleted above — into the response). Disk is the
      // LAST resort for a public file the manifest missed: without it a stale/absent
      // static-assets.json would turn the file into a 404 (dispatch has already written
      // its verdict by the time it misses, so this check must come first).
      if (
        extOutputId &&
        !handlerLoader.has(extOutputId) &&
        !staticManifestCovers(extOutputId) &&
        (await servePublicFileFromDisk(req, res, extOutputId, extResolvedHeaders, buildId))
      ) {
        return;
      }

      // Rewrite invocation target stamped by the routing extension / cross-pool proxy
      // (secret-gated members of INTERNAL_DISPATCH_HEADERS, stripped from untrusted
      // clients in server.ts): the pool supplies the REWRITE TARGET to the generated
      // entrypoint as requestMeta (query / params / resolvedPathname) — the loopback
      // request URL itself stays the PUBLIC one, mirroring Next's base-server, because
      // req.url is what feeds req.url / router.asPath / usePathname. See
      // dispatch.ts invokeLocalHandlerOverHttp. The JSON metadata was validated as one
      // indivisible verdict above; a skewed or corrupt routing tier falls through to local
      // resolution instead of mixing phase-one and phase-two state.
      const extInvokePath = req.headers["x-invoke-path"] as string | undefined;
      const extDeadlineAt = extDeadlineField.ok ? extDeadlineField.value : undefined;
      const extInvocationQuery = extInvocationQueryField.ok
        ? extInvocationQueryField.value
        : undefined;

      // S22. Every dispatch header has now been READ into a local — delete the whole
      // vocabulary before anything downstream sees it. Only `x-mw-evaluated` (and the two
      // parsed above) used to be removed, so `x-output-id`, `x-upstream-pool`,
      // `x-route-matches`, `x-nextjs-ppr`, `x-invoke-path` and `x-invoke-query` reached
      // Node and edge handlers as ordinary request headers: any app that logs, reflects or
      // forwards its request headers leaked the internal routing state (including the
      // rewrite destination and its query). These values are transport, not request data —
      // the pool passes what handlers need through requestMeta instead.
      for (const h of INTERNAL_DISPATCH_HEADERS) delete req.headers[h];

      if (extExternalRewrite) {
        await dispatcher.dispatch(req, res, {
          kind: "external-rewrite",
          url: extExternalRewrite,
          resolvedHeaders: extResolvedHeaders,
          middlewareRequestHeaders: extMwRequestHeaders,
        });
        return;
      }

      await dispatcher.dispatch(req, res, {
        kind: "route",
        pool,
        matchedPathname: extOutputId!, // guarded above; external rewrites returned separately
        routeMatches,
        resolvedHeaders: extResolvedHeaders,
        responseStatus: extResponseStatus,
        // N40: the same field Phase 1 populates, so dispatch.ts's existing "apply middleware's
        // final request-header set as a REPLACEMENT, not a merge" block runs unchanged — and,
        // being upstream of the cross-pool proxy, the rewritten headers survive a pool hop
        // exactly as they do in Phase 1.
        ...(extMwRequestHeaders ? { middlewareRequestHeaders: extMwRequestHeaders } : {}),
        ...(extInvokePath ? { invokePath: extInvokePath } : {}),
        ...(extInvocationQuery ? { invocationQuery: extInvocationQuery } : {}),
        ...(extDeadlineAt ? { executionDeadlineAt: extDeadlineAt } : {}),
      });
      return;
    }

    // The fall-through path: a secret-gated `x-output-id` was present but the middleware
    // verdict was absent/untrusted or any dispatch metadata was malformed, so Phase 1
    // re-derives EVERYTHING itself. Revoke the values parsed before this decision as one unit:
    // in particular, a valid x-resolved-headers beside a malformed query/deadline/route-match
    // must not retain its Cache-Control slot while local resolution owns the response.
    extResolvedHeaders = undefined;
    extMwRequestHeaders = undefined;
    extExternalRewrite = undefined;
    appCacheControl = null;
    // The
    // dispatch vocabulary is unusable here by construction. S22 deleted it only inside the
    // trusted branch above; left in place on this path, `x-output-id`, `x-upstream-pool`,
    // `x-route-matches`, `x-invoke-path`, `x-invoke-query`, `x-nextjs-ppr` and the execution
    // deadline rode into resolveRoutes, the middleware invocation, the loopback handler
    // request (dispatch.ts's toNodeHeaders copy) and EXTERNAL-REWRITE targets as ordinary
    // request headers — leaking the internal routing state (rewrite destination included)
    // to app code and off-cluster third parties. Strip both the live request and the
    // `headers` snapshot taken at :2894 (resolve reads the snapshot, dispatch reads req).
    for (const h of INTERNAL_DISPATCH_HEADERS) {
      delete req.headers[h];
      headers.delete(h);
    }

    // Phase 1: resolve route locally
    const resolution = await resolver.resolve(
      pagesDataRoutingUrl ?? url,
      headers,
      req.method ?? "GET",
      createBufferedStream(bodyBuffer),
    );
    // The explicit app-owned cache-control discovered by local resolution (next.config
    // headers() / middleware response headers) — the forced-cache wrapper reads this at
    // writeHead time, which always happens after this point (Phase 2 populated it from
    // x-resolved-headers instead and returned above).
    if (appCacheControl === null && "resolvedHeaders" in resolution) {
      appCacheControl = resolution.resolvedHeaders?.get("cache-control") ?? null;
    }
    if (resolution.kind === "route" && !handlerLoader.has(resolution.matchedPathname)) {
      const resolvedPathname = resolution.invokePath
        ? new URL(resolution.invokePath, url).pathname
        : resolution.matchedPathname;
      // Manifest-covered pathnames flow through dispatch, which serves the manifest
      // entry and merges resolution.resolvedHeaders over the adapter default. Disk is
      // the LAST resort for a public file the manifest missed (or a rewrite target the
      // manifest can't key) — it applies the same resolved-header merge itself.
      if (
        !staticManifestCovers(resolution.matchedPathname) &&
        (await servePublicFileFromDisk(
          req,
          res,
          resolvedPathname,
          resolution.resolvedHeaders,
          buildId,
        ))
      ) {
        return;
      }
    }
    await dispatcher.dispatch(req, res, resolution);
  };

  // N32: the readiness state behind `/readyz`. `/healthz` proves only that a socket is
  // listening — see READINESS_PATH in server.ts for the failure this exists to stop.
  // "serving" means BOTH:
  //   • the app's instrumentation register() did not throw (a rejected registration is memoized
  //     by Next and re-awaited per request, so every app route 500s forever), and
  //   • at least one of this pool's route modules actually `import()`ed. A build whose Next
  //     output cannot be loaded (missing chunk, broken native dep, TLA that rejects) answered
  //     /healthz 200 while every route 500'd.
  let readinessReason =
    instrumentationStatus === "failed"
      ? "instrumentation register() failed"
      : "route modules not yet verified";
  let routeModulesVerified = false;
  const readiness = (): ReadinessState => ({
    ready: instrumentationStatus !== "failed" && routeModulesVerified,
    reason: readinessReason,
  });

  // Next's generated WebSocket entrypoint accepts a framework-owned lifecycle scope only when it
  // is stamped on the raw request before the Adapter handoff. Keep one stable object for this
  // server: a per-request scope would defeat Next's connection registry and shutdown bookkeeping.
  const webSocketRegistryScope = {};

  // Create and start server
  const server = createPoolServer({
    port,
    host: process.env.ADAPTER_K8S_LISTEN_HOST,
    poolName,
    requestLogging: routingManifest.requestLogging !== false,
    trustInternalHeaders,
    internalSecret,
    proofHeaderNames,
    onRequest: handleRequest,
    // The generated upgrade entrypoint is additive: ordinary requests continue through the exact
    // HTTP path above, while Node's separate `upgrade` event gets raw persistent-socket transport.
    onUpgrade: (req, socket, head) =>
      handleWebSocketUpgrade(
        {
          resolve: (url, headers, method, body) => resolver.resolve(url, headers, method, body),
          handlerLoader,
          poolName,
          releaseName,
          buildId,
          internalSecret,
          proofHeaderNames,
          webSocketRegistryScope,
          webSocketAllowedOrigins,
          parseWebSocketExtensions,
          ...(valkeyHandler ? { prepareUseCache: () => valkeyHandler.prepareForInvocation() } : {}),
          handshakeTimeoutMs: REQUEST_HEAD_TIMEOUT_MS,
        },
        req,
        socket,
        head,
      ),
    readiness,
    // A probe path the APP owns must not be silently shadowed (it was: the old check also
    // ignored a query string, so `/healthz` was intercepted and `/healthz?x=1` was not).
    appOwnsProbePath: (pathname) =>
      handlerLoader.has(pathname) ||
      routingManifest.pathnames.includes(pathname) ||
      staticManifestCovers(pathname),
  });

  boundPort = (await server.start()).port;

  // Verify the executable path after listen. The pod answers liveness during this work while
  // readiness withholds traffic. Node imports are cached. Edge modules must not be imported into
  // the Node graph, but every edge output must map to staged files in a live sandbox.
  // Entries, not values: the handler-loader keys strictly on the MANIFEST KEY, and under a
  // basePath the key ("/base/ssr") differs from Next's output id ("/ssr"). Probing by `.id`
  // meant NO basePath build could ever load its probe ("Unknown output ID"), /readyz sat 503,
  // and the blue/green gate timed out every basePath rollout — the full run's entire
  // ~20-suite basePath cluster was this one lookup.
  const nodeOutputs = Object.entries(poolManifest.outputs).filter(
    ([, output]) => output.runtime !== "edge",
  );
  const edgeOutputs = Object.entries(poolManifest.outputs).filter(
    ([, output]) => output.runtime === "edge",
  );
  if (instrumentationStatus === "failed") {
    console.error(
      "[pool-server] NOT READY: instrumentation register() failed — /readyz will report 503 " +
        "so the blue/green gate cannot promote this build (app routes would 500)",
    );
  } else {
    try {
      const [nodeProbe] = nodeOutputs[0] ?? [];
      if (nodeProbe) await handlerLoader.load(nodeProbe);
      if (edgeOutputs.length > 0 && !edgeSandboxRun) {
        throw new Error(
          `edge sandbox unavailable${edgeSandboxLoadError ? `: ${edgeSandboxLoadError.message}` : ""}`,
        );
      }
      for (const [key, output] of edgeOutputs) {
        const candidates = [...new Set([key, output.id, output.pathname])];
        const entry = candidates.map(edgeFunctionForOutput).find(Boolean);
        if (!entry) throw new Error(`no middleware-manifest function maps edge output ${key}`);
        const missingFile = entry.files.find((file) => !existsSync(path.resolve(distDir, file)));
        if (missingFile) {
          throw new Error(`edge output ${key} is missing staged file ${missingFile}`);
        }
      }
      routeModulesVerified = true;
      readinessReason = nodeProbe
        ? `route module loaded (${nodeProbe}); ${edgeOutputs.length} edge output(s) mapped`
        : edgeOutputs.length > 0
          ? `${edgeOutputs.length} edge output(s) mapped to the sandbox`
          : "no executable route modules to verify (static-only pool)";
      console.log(`[pool-server] READY: ${readinessReason}`);
    } catch (err) {
      readinessReason = "serving output verification failed";
      console.error(`[pool-server] NOT READY: ${readinessReason} — /readyz will report 503:`, err);
    }
  }

  // Graceful shutdown. Three separate defects lived in the previous three lines:
  //   • `server.close()` REJECTS with ERR_SERVER_NOT_RUNNING when it is already closing, so a
  //     second SIGTERM produced an unhandled rejection instead of a clean exit;
  //   • it never RESOLVES while any connection is open (a streaming response, or an idle
  //     keep-alive socket), so `process.exit(0)` was unreachable and every rollout waited out
  //     `terminationGracePeriodSeconds` for SIGKILL;
  //   • readiness kept reporting 200 while draining, so the load balancer kept sending new work.
  let shuttingDown = false;
  const SHUTDOWN_GRACE_MS = Math.max(
    100,
    // deployment.ts gives the process 90s after the 120s preStop inside the 210s pod grace.
    // Spend 60s on application work and retain 30s for close-frame flushing, runtime cleanup,
    // kubelet scheduling delay, and the hard-exit cushion. The old 15s budget then cut HTTP/SSE
    // streams at its halfway mark (7.5s), despite the pod already reserving far more time.
    parseInt(process.env.ADAPTER_K8S_SHUTDOWN_GRACE_MS ?? "", 10) || DEFAULT_SHUTDOWN_GRACE_MS,
  );
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Fail readiness FIRST so the LB/kubelet stops routing new requests while in-flight ones
    // finish. Liveness deliberately stays 200 — a draining pod is not a broken pod.
    routeModulesVerified = false;
    readinessReason = "shutting down";
    console.log("Shutting down pool server...");
    // Belt and braces: `stop()` is itself bounded, but an exit path must not depend on any
    // promise settling. A signal handler that can hang is how the old three lines failed.
    const hardExit = setTimeout(() => {
      console.warn(
        `[pool-server] shutdown did not complete within ${SHUTDOWN_GRACE_MS}ms — exiting anyway`,
      );
      process.exit(0);
    }, SHUTDOWN_GRACE_MS + 1_000);
    hardExit.unref?.();
    // Drops idle keep-alive sockets at once, lets finite responses use the whole budget, then
    // closes SSE/WebSockets protocol-appropriately and always settles — see server.stop().
    await server.stop({ graceMs: SHUTDOWN_GRACE_MS });
    // A stale image response may have finished before its refresh. The hard exit above
    // bounds this drain by the same application shutdown budget.
    await imageHandler.drainPendingWork();
    clearTimeout(hardExit);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  console.log(`[pool-server] liveness ${LIVENESS_PATH}, readiness ${READINESS_PATH}`);

  return server;
}

// Self-run only when executed directly (node dist/pool-server.cjs), never on import
// (tests import startPoolServer). The production bundle is CJS, where require.main
// identifies the entry module; require/module are undefined under the ESM source
// loader (vitest), so the guard is false there even with this module imported.
// (import.meta is intentionally NOT used: esbuild leaves it empty in CJS output.)
const isDirectRun =
  typeof require !== "undefined" && typeof module !== "undefined" && require.main === module;
if (isDirectRun) {
  startPoolServer().catch((err) => {
    console.error("Pool server failed to start:", err);
    process.exit(1);
  });
}
