// src/pool-server/dispatch.ts
import { handOffStaticAsset } from "./middle-cache.js";
import {
  deleteHeaderCaseInsensitive,
  parseConnectionNominatedHeaders,
  recordWriteHeadHeaders,
  writeHeadHeadersToPairs,
} from "./http-headers.js";
import { createReadStream, readFileSync, existsSync, statSync } from "node:fs";
import { pipeline } from "node:stream";
import path from "node:path";
import { splitCookiesString } from "next/dist/server/web/utils.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HandlerLoader } from "./handler-loader.js";
import type { ResolveResult } from "./resolve.js";
import type { StaticAssetEntry } from "../types.js";
import {
  INTERNAL_DISPATCH_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_SECRET_HEADER,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  timingSafeStringEqual,
  localeAlignedRouteParamPathname,
  parseRequestUrl,
  requestTargetPathname,
  rscParentCandidates,
  stripBasePath,
  templateOutputCandidates,
  trailingSlashVariants,
  unsafeHtmlLimitedBotsPattern,
  type RscConfig,
} from "../routing-common.js";
import { nextCacheTags } from "../next-cache-tags.js";
import { taggedSeedAgeExpired } from "./valkey-cache/seed-age.js";
import { hasNonSharedCacheHeaders, parseCacheControlDirectives } from "../cache-control.js";
import { cdnCacheTag } from "../cdn-tags.js";
import {
  ifNoneMatchMatches,
  STATIC_STREAM_THRESHOLD_BYTES,
  staticAssetEtagForFileAsync,
} from "./http-cache.js";
import { decodeNextPathname } from "../next-runtime/pathname.js";
import { createStaticAssetIndex, type StaticAssetIndex } from "./static-asset-index.js";
import type { ExternalRewritePolicy } from "./ssrf.js";
import {
  DeadlineExceededError,
  NEXT_REQUEST_META,
  PROXY_TIMEOUT_MS,
  REQUEST_HEAD_TIMEOUT_MS,
  bufferedActionBody,
  proxyExternalRewrite,
  proxyToPool,
} from "./proxy.js";
import {
  HANDLER_TIMEOUT_MS,
  PRERENDER_DEPLOY_CACHE_CONTROL,
  extractRouteParams,
  invokeLocalHandlerOverHttp,
  manifestPathname,
  manifestPathnameCandidates,
  mergeResponseHeaders,
  pagesDataRequestPathnameToPagePath,
  requestProtocol,
  validatedForwardedProtocol,
  webHeadersToNodeHeaders,
  writeChunkSafely,
  writeWebResponseToNode,
  type LocalHandlerInvoker,
  type Render404,
  type RenderError,
  type Revalidate,
} from "./loopback-invoker.js";

export {
  REQUEST_HEAD_TIMEOUT_MS,
  extractRouteParams,
  invokeLocalHandlerOverHttp,
  mergeResponseHeaders,
  pagesDataRequestPathnameToPagePath,
  validatedForwardedProtocol,
};

export type PreparedUseCacheRunner = <T>(callback: () => T) => T;
export type PrepareUseCache = () => Promise<void | PreparedUseCacheRunner>;
type RunPreparedUseCache = <T>(callback: () => Promise<T>) => Promise<T>;

const RUN_WITHOUT_USE_CACHE_SCOPE: PreparedUseCacheRunner = <T>(callback: () => T): T => callback();

export type PprRouteKind = "none" | "build-shell" | "root-params" | "runtime-capture";
export type PprRequestKind =
  | "capturable-document"
  | "noncapturable-document"
  | "dynamic-rsc"
  | "segment-prefetch"
  | "other";

export interface PprRequestClassificationInput {
  method: string | undefined;
  rsc: string | string[] | undefined;
  routerPrefetch: string | string[] | undefined;
  segmentPrefetch: string | string[] | undefined;
  nextAction: string | string[] | undefined;
  resumeStateLength: string | string[] | undefined;
  resume: string | string[] | undefined;
}

/** Classify the request once so PPR cache reads, invocation, and capture agree. */
export function classifyPprRequest({
  method,
  rsc,
  routerPrefetch,
  segmentPrefetch,
  nextAction,
  resumeStateLength,
  resume,
}: PprRequestClassificationInput): PprRequestKind {
  if (method !== "GET") return "other";
  if (segmentPrefetch !== undefined) return "segment-prefetch";
  if (rsc === "1" && routerPrefetch !== "1") return "dynamic-rsc";
  if (rsc === "1" || routerPrefetch === "1") return "other";
  return nextAction === undefined && resumeStateLength === undefined && resume !== "1"
    ? "capturable-document"
    : "noncapturable-document";
}

export interface PprInvocationDecisionInput {
  routeKind: PprRouteKind;
  requestKind: PprRequestKind;
  sharedCache: boolean;
  entrypointOwnsPprShell: boolean;
  partialPrefetching: boolean;
  platformFullyKeyed: boolean;
  shellInjected: boolean;
  staleStoredEntry: boolean;
  requiresBlockingMetadata?: boolean;
  /** True when the dispatcher has both `platformCache.readStored` and `platformCache.write`
   * wired for durable cross-replica persistence of minimal-mode `onCacheEntryV2` entries. */
  platformCacheWritable?: boolean;
}

/**
 * Decide which side of the adapter boundary owns a PPR request.
 *
 * A minimal document either already has an injected build shell or must opt into the runtime
 * capture-and-resume path. Requests that cannot be resumed here, root-param shells, blocking
 * metadata renders for HTML-limited bots, and fully-keyed shared-cache entries stay with Next's
 * non-minimal path. Keep this pure: every input is covered by the table test, while concrete
 * prerenders and non-PPR static generation remain separate dispatch rungs.
 */
export function decidePprInvocation({
  routeKind,
  requestKind,
  sharedCache,
  entrypointOwnsPprShell,
  partialPrefetching,
  platformFullyKeyed,
  shellInjected,
  staleStoredEntry,
  requiresBlockingMetadata = false,
  platformCacheWritable = false,
}: PprInvocationDecisionInput): {
  forceNonMinimal: boolean;
  capturePostponedState: boolean;
} {
  const generatedDocument =
    requestKind === "capturable-document" || requestKind === "noncapturable-document";
  const capturableDocument = requestKind === "capturable-document";
  const needsNextShellOwner = routeKind === "build-shell" || routeKind === "root-params";
  const blockingMetadataOnPpr = requiresBlockingMetadata && routeKind !== "none";
  const runtimeCapturePersistable =
    sharedCache &&
    routeKind === "runtime-capture" &&
    platformFullyKeyed &&
    capturableDocument &&
    platformCacheWritable;
  const forceNonMinimal =
    blockingMetadataOnPpr ||
    (routeKind === "runtime-capture" && !capturableDocument) ||
    // With `sharedCache` enabled, a fully-keyed `runtime-capture` route (`fallback: null`) needs
    // Valkey persistence so subsequent requests hit the cached entry. When `platformCache.write`
    // is wired, a cold miss runs minimal + Option-D `onCacheEntryV2` persistence (single blocking
    // prerender, avoiding `next start`'s double-render regression on novel slugs), a fresh hit
    // serves/resumes from Valkey, and a stale entry hands off to Next non-minimally for SWR.
    // Without `platformCache.write`, fall back to Next's non-minimal ResponseCache path.
    (sharedCache &&
      routeKind === "runtime-capture" &&
      platformFullyKeyed &&
      (!runtimeCapturePersistable || staleStoredEntry)) ||
    (needsNextShellOwner &&
      (entrypointOwnsPprShell ||
        partialPrefetching ||
        (sharedCache &&
          !shellInjected &&
          (!generatedDocument || staleStoredEntry || routeKind === "root-params"))));

  return {
    capturePostponedState:
      !forceNonMinimal &&
      capturableDocument &&
      ((sharedCache && routeKind === "build-shell" && !shellInjected && !staleStoredEntry) ||
        (routeKind === "runtime-capture" && !shellInjected && !staleStoredEntry)),
    forceNonMinimal,
  };
}

// Next's BaseServer preserves the public authority before a generated entrypoint can forward a
// Server Action to another worker. The pool invokes entrypoints directly, so it must supply that
// missing parity step itself. Node fetch replaces Host with __NEXT_PRIVATE_ORIGIN's loopback
// authority on the worker hop; x-forwarded-host is the value Next's CSRF check deliberately keeps.
// Missing-only matches upstream and preserves an ingress- or middleware-supplied public host.
function preserveServerActionAuthority(req: IncomingMessage): void {
  if (req.headers["next-action"] === undefined) return;
  if (req.headers["x-forwarded-host"] !== undefined) return;
  if (typeof req.headers.host === "string" && req.headers.host.length > 0) {
    req.headers["x-forwarded-host"] = req.headers.host;
  }
}

// Client-supplied forwarding headers are only a hint. x-forwarded-host is honored solely when it
// is a plain host[:port] token — anything else (URL syntax, whitespace, empty) falls back to the
// Host header so a malformed value can neither throw during URL construction nor smuggle an
// attacker-chosen origin into the relative-vs-absolute Location comparison below.
const FORWARDED_HOST_RE = /^[a-zA-Z0-9.-]+(:[0-9]{1,5})?$/;

function middlewareRedirectLocation(req: IncomingMessage, target: URL): string {
  const forwardedHost = req.headers["x-forwarded-host"];
  const forwardedHostValue = Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost;
  const host =
    (forwardedHostValue && FORWARDED_HOST_RE.test(forwardedHostValue)
      ? forwardedHostValue
      : undefined) ??
    req.headers.host ??
    "localhost";
  const protocol = requestProtocol(req);
  try {
    const requestOrigin = new URL(`${protocol}://${host}`).origin;
    // Guard against protocol-relative open redirects (`Location: //evil.com`): keep the
    // absolute same-origin URL when pathname starts with `//` (matches handler.ts).
    return target.origin === requestOrigin && !target.pathname.startsWith("//")
      ? `${target.pathname}${target.search}${target.hash}`
      : target.toString();
  } catch {
    // The port group above admits out-of-range ports (e.g. :99999), which the URL parser
    // rejects. A bad forwarded value must never turn a middleware redirect into a 500 —
    // the absolute target is always a valid Location.
    return target.toString();
  }
}

// Constant-time string compare. The canonical implementation lives in routing-common.ts
// (it is also the proof verifier's compare); re-exported so the historical import sites
// (server.ts, this file's preview check) can never drift apart.
export { timingSafeStringEqual };

// Extract one cookie's value from a Cookie header, percent-decoded the way Next's RequestCookies
// does it (next/dist/compiled/@edge-runtime/cookies). Returns undefined when the cookie is absent.
function readCookieValue(cookieHeader: string, name: string): string | undefined {
  for (const pair of cookieHeader.split(";")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    if (pair.slice(0, eq).trim() !== name) continue;
    const raw = pair.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      // Malformed percent-encoding: keep the raw value so the equality check below simply fails.
      return raw;
    }
  }
  return undefined;
}

// The strict-dynamic-route 404 (fallback:false / dynamicParams:false) may only yield to an
// AUTHENTICATED preview/draft or on-demand-revalidate request. Both credentials are validated
// against the build's random previewModeId, which pool-server/index.ts loads from
// prerender-manifest.json into __NEXT_PREVIEW_MODE_ID — the same values upstream Next 16.2 checks:
//  - `x-prerender-revalidate`: direct equality with previewModeId (checkIsOnDemandRevalidate in
//    next/dist/server/api-utils/index.js).
//  - `__prerender_bypass` cookie: Next sets the cookie's VALUE to the previewModeId itself
//    (setDraftMode in next/dist/server/api-utils/node/api-resolver.js), and tryGetPreviewData
//    (next/dist/server/api-utils/node/try-get-preview-data.js) accepts it when the decoded value
//    equals previewModeId. NOTE: the previewModeSigningKey signs only the separate legacy Preview
//    Mode `__next_preview_data` JWT — the bypass cookie carries no HMAC — so an exact,
//    constant-time equality against the random build-time id IS the complete upstream scheme.
// When the build produced no preview identity, neither credential is ever honored.
// Exported: index.ts's `_next/data` static fast path must yield to an authenticated
// draft-mode request the same way this file's strict-404 gate does (survey Tier 1 #2 —
// `next start` renders fresh in draft mode; the staged prerender must not be served).
export function isVerifiedPreviewRequest(req: IncomingMessage): boolean {
  const previewModeId = process.env.__NEXT_PREVIEW_MODE_ID;
  if (!previewModeId) return false;
  const revalidateHeader = req.headers["x-prerender-revalidate"];
  const revalidateValue = Array.isArray(revalidateHeader) ? revalidateHeader[0] : revalidateHeader;
  if (
    typeof revalidateValue === "string" &&
    timingSafeStringEqual(revalidateValue, previewModeId)
  ) {
    return true;
  }
  const cookieHeader = req.headers.cookie;
  const bypassValue = readCookieValue(
    Array.isArray(cookieHeader) ? cookieHeader.join("; ") : (cookieHeader ?? ""),
    "__prerender_bypass",
  );
  return bypassValue !== undefined && timingSafeStringEqual(bypassValue, previewModeId);
}

// Swallow socket errors on a client stream. A mid-response client disconnect emits an
// 'error' on req/res; with no listener Node rethrows it as an uncaught 'error' event and
// takes the whole process down. There's nothing to recover — the connection is gone.
// Exported so server.ts can attach the same guard at the single per-request choke point
// (the static/public/image fast paths in index.ts write responses without one).
export function guardStreamErrors(stream: IncomingMessage | ServerResponse): void {
  if (typeof (stream as { on?: unknown }).on === "function") {
    stream.on("error", () => undefined);
  }
}

// Hop-by-hop header strippers and deleteHeaderCaseInsensitive live in ./http-headers.js.

/**
 * Headers persisted on a platform-cache entry include Next's internal cache-transport
 * header (`x-next-cache-tags` — route/tag structure `next start` strips before the public
 * response). The stored-entry DIRECT serves bypass the loopback pipe that normally strips
 * it, so every direct `writeHead` and shell prefix from a cache/build entry must go through
 * this. Preserve `x-next-prelude-metadata` on non-bot document responses to match `next start`
 * (`metadata-streaming-cache-components-default-bots`).
 */
function sanitizeStoredEntryHeaders<T extends Record<string, string | string[]>>(
  headers: T | undefined,
): T {
  const out = { ...headers } as T;
  deleteHeaderCaseInsensitive(out, "x-next-cache-tags");
  return out;
}

function hasDeferredPreludeMetadata(
  headers: Record<string, string | string[] | undefined> | undefined,
): boolean {
  if (!headers) return false;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "x-next-prelude-metadata") continue;
    if (Array.isArray(value)) return value.some((v) => v.trim() === "0");
    return typeof value === "string" && value.trim() === "0";
  }
  return false;
}

// Valkey owns regeneration. An origin s-maxage on a completed document would
// let the CDN answer without checking the current value. Collapse every casing
// before writeHead, keeping stricter origin directives and dropping deploy tags.
function applyPrerenderPolicy(headers: Record<string, string | string[]>): void {
  const directives = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "cache-control") continue;
    for (const field of Array.isArray(value) ? value : [value]) {
      for (const directive of parseCacheControlDirectives(field)) {
        directives.add(directive.name);
      }
    }
  }
  // Never carry a positive browser lifetime along with "private". Repeated
  // fields must have the same effect as a single comma-separated field.
  const policy = ["private", "no-cache", "no-store"].filter((name) => directives.has(name));
  if (!policy.length) policy.push(PRERENDER_DEPLOY_CACHE_CONTROL);
  else if (!directives.has("no-store")) policy.push("max-age=0", "must-revalidate");
  if (directives.has("no-transform")) policy.push("no-transform");
  deleteHeaderCaseInsensitive(headers, "cache-control");
  deleteHeaderCaseInsensitive(headers, "cache-tag");
  headers["cache-control"] = policy.join(", ");
}

export function storedDocumentHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out = sanitizeStoredEntryHeaders(headers);
  // Defense-in-depth: never replay a persisted Set-Cookie header from a shared runtime cache
  // entry to subsequent visitors (build-time `pprInfo.initialHeaders` use `sanitizeStoredEntryHeaders`).
  deleteHeaderCaseInsensitive(out, "set-cookie");
  applyPrerenderPolicy(out);
  return out;
}

function sendDirectBody(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: Record<string, string | string[]>,
  body: Buffer,
): void {
  const out: Record<string, string | string[]> = { ...headers };
  deleteHeaderCaseInsensitive(out, "x-next-cache-tags");
  deleteHeaderCaseInsensitive(out, "content-length");
  out["content-length"] = String(body.length);
  res.writeHead(status, out);
  res.end(req.method === "HEAD" ? undefined : body);
}

// Keep Pages fallback:true shells away from crawlers that require a complete blocking render.
// This mirrors Next 16's isBot union (Googlebot plus HTML_LIMITED_BOT_UA_RE). It lives here rather
// than importing a private next/dist module so the adapter bundle is not coupled to an unstable
// internal file path; the upstream prerender-crawler E2E locks behavior across canary updates.
const FALLBACK_BLOCKING_BOT_UA_RE =
  /Googlebot(?!-)|Googlebot$|[\w-]+-Google|Google-[\w-]+|Chrome-Lighthouse|Slurp|DuckDuckBot|baiduspider|yandex|sogou|bitlybot|tumblr|vkShare|quora link preview|redditbot|ia_archiver|Bingbot|BingPreview|applebot|facebookexternalhit|facebookcatalog|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|SkypeUriPreview|Yeti|googleweblight/i;

// Mirrors upstream next/src/shared/lib/router/utils/html-bots.ts (`HTML_LIMITED_BOT_UA_RE`).
// Deliberately excludes headless-browser Googlebot (`Googlebot(?!-)|Googlebot$`), which executes
// JS and receives streaming metadata, while matching HTML-limited Google crawlers
// (`Mediapartners-Google`, `AdsBot-Google`, `Google-InspectionTool`) and social/preview bots.
const HTML_LIMITED_BOT_UA_RE =
  /[\w-]-Google|Google-[\w-]|Chrome-Lighthouse|Slurp|DuckDuckBot|baiduspider|yandex|sogou|bitlybot|tumblr|vkShare|quora link preview|redditbot|ia_archiver|Bingbot|BingPreview|applebot|facebookexternalhit|facebookcatalog|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|SkypeUriPreview|Yeti|googleweblight/i;

// Matches upstream MAX_USER_AGENT_LENGTH (packages/next/src/shared/lib/router/utils/is-bot.ts):
// no real UA string exceeds this bound, so skip bot regex evaluation on oversized inputs.
const MAX_USER_AGENT_LENGTH = 1024;

// Bounded cache + WeakSet of validated RegExp instances so hot-path requests stay O(1) while
// untrusted/custom patterns (including raw RegExp arguments) are still checked against size and
// ReDoS hazards before evaluating attacker-controlled User-Agent strings.
const HTML_LIMITED_BOTS_CACHE_MAX = 64;
const htmlLimitedBotsRegexCache = new Map<string, RegExp>();
const validatedHtmlLimitedBotsRegexes = new WeakSet<RegExp>([HTML_LIMITED_BOT_UA_RE]);

/**
 * Compile a custom `htmlLimitedBots` pattern safely with ASCII-only `/i` matching (matching
 * upstream `next/dist/server/lib/streaming-metadata.js`, deliberately without `/u` Unicode
 * case-folding). Rejects oversized (> 4096 bytes), invalid, or ReDoS-vulnerable patterns and
 * falls back to Next's default `HTML_LIMITED_BOT_UA_RE`.
 */
export function compileHtmlLimitedBotsRegex(htmlLimitedBots?: string): RegExp {
  if (!htmlLimitedBots || htmlLimitedBots === HTML_LIMITED_BOT_UA_RE.source) {
    return HTML_LIMITED_BOT_UA_RE;
  }
  const cached = htmlLimitedBotsRegexCache.get(htmlLimitedBots);
  if (cached) return cached;

  let compiled: RegExp = HTML_LIMITED_BOT_UA_RE;
  const unsafe = unsafeHtmlLimitedBotsPattern(htmlLimitedBots);
  if (unsafe) {
    console.warn(
      `[pool-server] Refusing unsafe htmlLimitedBots pattern ` +
        `(${JSON.stringify(htmlLimitedBots.slice(0, 120))}): ${unsafe}. ` +
        `Falling back to Next.js's default HTML-limited bot list.`,
    );
  } else {
    try {
      // Deliberately `"i"` (NOT `"iu"`): upstream Next compiles `new RegExp(pattern, "i")`,
      // so Unicode case-folding characters (U+212A Kelvin sign, U+0130 İ, U+017F ſ) must NOT
      // fold onto ASCII bot names.
      compiled = new RegExp(htmlLimitedBots, "i");
      validatedHtmlLimitedBotsRegexes.add(compiled);
    } catch {
      compiled = HTML_LIMITED_BOT_UA_RE;
    }
  }

  if (htmlLimitedBotsRegexCache.size >= HTML_LIMITED_BOTS_CACHE_MAX) {
    const oldest = htmlLimitedBotsRegexCache.keys().next().value;
    if (oldest !== undefined) htmlLimitedBotsRegexCache.delete(oldest);
  }
  htmlLimitedBotsRegexCache.set(htmlLimitedBots, compiled);
  return compiled;
}

/**
 * Mirrors upstream `shouldServeStreamingMetadata` (`packages/next/src/server/lib/streaming-metadata.ts`).
 * Returns `false` for HTML-limited bots that require blocking metadata in the initial `<head>`,
 * and `true` for normal browsers, headless-browser crawlers (Googlebot), absent UAs, or oversized UAs.
 */
export function shouldServeStreamingMetadata(
  userAgent: string | undefined,
  htmlLimitedBots?: string | RegExp,
): boolean {
  if (!userAgent || userAgent.length > MAX_USER_AGENT_LENGTH) {
    return true;
  }
  const re =
    htmlLimitedBots instanceof RegExp
      ? validatedHtmlLimitedBotsRegexes.has(htmlLimitedBots)
        ? htmlLimitedBots
        : compileHtmlLimitedBotsRegex(htmlLimitedBots.source)
      : compileHtmlLimitedBotsRegex(htmlLimitedBots);
  return !re.test(userAgent);
}

// Merge the resolved routing verdict (next.config headers() + middleware response
// headers) into the headers argument a serve site passed to writeHead. Node accepts
// THREE shapes there: an object map, an array of [name, value] tuples, and a FLAT
// array [name1, value1, name2, value2] (the request.rawHeaders layout). The array
// forms never enter an Object.keys loop usefully (it yields indices), which silently
// dropped middleware headers — normalize arrays to tuples and merge pairwise.
// Set-Cookie and Link are COMBINED (both the serve site's and middleware's cookies and
// Link headers — e.g. proxy hreflang links + next/font/local preload links — must survive);
// any other resolved header REPLACES the serve site's value, because next.config headers()
// and explicit middleware response headers are the final public response policy in Next's
// router-server — adapter defaults (including static/public cache-control) must not silently
// win over that app-owned value. Name comparison is case-insensitive (Node and Web Headers
// normalize differently).
export function mergeResolvedHeadersIntoHeadersArg(
  resolvedHeaders: Headers,
  headersArg: unknown,
  stagedSetCookies?: readonly string[],
  stagedLinks?: readonly string[],
): unknown {
  if (headersArg === undefined || headersArg === null) return headersArg;

  const resolvedSetCookies = resolvedHeaders
    .getSetCookie()
    .flatMap((maybeCompoundCookie) => splitCookiesString(maybeCompoundCookie));
  const resolvedLink = resolvedHeaders.get("link");

  if (Array.isArray(headersArg)) {
    const pairs: [string, unknown][] = [];
    if (headersArg.length > 0 && !Array.isArray(headersArg[0])) {
      // Flat form: even offsets are names, odd offsets are values.
      for (let i = 0; i + 1 < headersArg.length; i += 2) {
        pairs.push([String(headersArg[i]), headersArg[i + 1]]);
      }
    } else {
      for (const entry of headersArg as [unknown, unknown][]) {
        pairs.push([String(entry[0]), entry[1]]);
      }
    }
    for (const [key, value] of resolvedHeaders.entries()) {
      const lower = key.toLowerCase();
      if (lower === "set-cookie" || lower === "link") continue;
      for (let i = pairs.length - 1; i >= 0; i--) {
        if (pairs[i]![0].toLowerCase() === lower) pairs.splice(i, 1);
      }
      pairs.push([key, value]);
    }
    if (resolvedLink !== null) {
      const existingLinks: unknown[] = [];
      for (let i = pairs.length - 1; i >= 0; i--) {
        if (pairs[i]![0].toLowerCase() !== "link") continue;
        const val = pairs[i]![1];
        pairs.splice(i, 1);
        if (Array.isArray(val)) existingLinks.unshift(...val);
        else if (val !== undefined && val !== null && val !== "") existingLinks.unshift(val);
      }
      if (existingLinks.length === 0 && stagedLinks && stagedLinks.length > 0) {
        existingLinks.push(...stagedLinks);
      }
      // Proxy/config Link comes first, then handler Link (matches next start's
      // router-server setHeader + app-page-runtime appendHeader order).
      pairs.push(["link", resolvedLink]);
      for (const link of existingLinks) pairs.push(["link", link]);
    }
    if (
      resolvedSetCookies.length > 0 &&
      stagedSetCookies &&
      stagedSetCookies.length > 0 &&
      !pairs.some(([name]) => name.toLowerCase() === "set-cookie")
    ) {
      for (const cookie of stagedSetCookies) pairs.push(["set-cookie", cookie]);
    }
    for (const cookie of resolvedSetCookies) pairs.push(["set-cookie", cookie]);
    // Tuple form back to Node — it accepts tuples regardless of the input shape.
    return pairs;
  }

  if (typeof headersArg === "object") {
    const handlerHeaders = headersArg as Record<string, string | string[]>;
    for (const [key, value] of resolvedHeaders.entries()) {
      const lower = key.toLowerCase();
      if (lower === "set-cookie" || lower === "link") continue;
      for (const existingKey of Object.keys(handlerHeaders)) {
        if (existingKey.toLowerCase() === lower) {
          delete handlerHeaders[existingKey];
        }
      }
      handlerHeaders[key] = value;
    }
    if (resolvedLink !== null) {
      const existingLinks: string[] = [];
      for (const existingKey of Object.keys(handlerHeaders)) {
        if (existingKey.toLowerCase() !== "link") continue;
        const val = handlerHeaders[existingKey];
        if (Array.isArray(val)) existingLinks.push(...val.filter(Boolean));
        else if (val) existingLinks.push(val);
        delete handlerHeaders[existingKey];
      }
      if (existingLinks.length === 0 && stagedLinks && stagedLinks.length > 0) {
        existingLinks.push(...stagedLinks);
      }
      handlerHeaders["link"] =
        existingLinks.length > 0 ? [resolvedLink, ...existingLinks] : resolvedLink;
    }
    if (resolvedSetCookies.length > 0) {
      const existingCookies: string[] = [];
      for (const existingKey of Object.keys(handlerHeaders)) {
        if (existingKey.toLowerCase() !== "set-cookie") continue;
        const val = handlerHeaders[existingKey];
        if (Array.isArray(val)) existingCookies.push(...val);
        else if (val) existingCookies.push(val);
        delete handlerHeaders[existingKey];
      }
      if (existingCookies.length === 0 && stagedSetCookies && stagedSetCookies.length > 0) {
        existingCookies.push(...stagedSetCookies);
      }
      handlerHeaders["set-cookie"] = [...existingCookies, ...resolvedSetCookies];
    }
    return handlerHeaders;
  }

  return headersArg;
}

const WEBSOCKET_FALLBACK_REPLACED_HEADERS = new Set([
  "accept-ranges",
  "age",
  "cache-control",
  "connection",
  "content-digest",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-range",
  "content-type",
  "digest",
  "edge-control",
  "etag",
  "expires",
  "keep-alive",
  "last-modified",
  "proxy-connection",
  "repr-digest",
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-protocol",
  "sec-websocket-version",
  "surrogate-control",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-lighttpd-send-file",
  "x-sendfile",
]);

function isGeneratedWebSocketFallback(status: number, headersArg: unknown): boolean {
  if (status !== 426) return false;
  const headers = new Headers(writeHeadHeadersToPairs(headersArg));
  return (
    headers.get("connection")?.toLowerCase() === "close" &&
    headers.get("upgrade")?.toLowerCase() === "websocket" &&
    headers.get("sec-websocket-version") === "13"
  );
}

/**
 * The generated App Route has already canonicalized an ordinary HTTP invocation of
 * NextResponse.upgrade() into a safe 426. Routing headers live outside the loopback entrypoint in
 * this adapter, so merging them with the normal "routing wins" rule would re-introduce forbidden
 * Connection/framing/internal fields after Next removed them. Recreate the fallback's inheritance
 * order: safe routing fields first, then handler fields, while its canonical transport fields win.
 */
function mergeResolvedHeadersIntoWebSocketFallback(
  resolvedHeaders: Headers,
  headersArg: unknown,
): unknown {
  const handlerPairs = writeHeadHeadersToPairs(headersArg);
  const handlerNames = new Set(handlerPairs.map(([name]) => name.toLowerCase()));
  const nominated = parseConnectionNominatedHeaders(resolvedHeaders.get("connection"));
  const isForbidden = (name: string) => {
    const lower = name.toLowerCase();
    return (
      WEBSOCKET_FALLBACK_REPLACED_HEADERS.has(lower) ||
      nominated.has(lower) ||
      lower.endsWith("-cache-control") ||
      lower.startsWith("x-accel-") ||
      lower.startsWith("x-middleware-") ||
      lower.startsWith("x-nextjs-") ||
      lower === INTERNAL_SECRET_HEADER ||
      lower === INTERNAL_DISPATCH_PROOF_HEADER ||
      (INTERNAL_DISPATCH_HEADERS as readonly string[]).includes(lower) ||
      (PRERENDER_REVALIDATE_REQUEST_HEADERS as readonly string[]).includes(lower)
    );
  };

  const inherited: Array<[string, string]> = [];
  for (const [name, value] of resolvedHeaders.entries()) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie" || isForbidden(lower) || handlerNames.has(lower)) continue;
    inherited.push([name, value]);
  }
  if (!nominated.has("set-cookie")) {
    for (const cookie of resolvedHeaders.getSetCookie()) inherited.push(["set-cookie", cookie]);
  }
  return [...inherited, ...handlerPairs];
}

/** Apply Next middleware's authoritative request-header replacement to a Node request. */
export function applyMiddlewareRequestHeaders(
  req: IncomingMessage,
  middlewareRequestHeaders: Headers | undefined,
  options: { preserveMiddlewareCookieHeader?: boolean } = {},
): void {
  if (!middlewareRequestHeaders) return;
  const originalHost = req.headers.host;
  // Null-prototype map matches Node's own IncomingMessage.headers and preserves valid
  // HTTP token header names like "__proto__" instead of invoking Object.prototype setters.
  const nextHeaders: IncomingMessage["headers"] = Object.create(null);
  for (const [key, value] of middlewareRequestHeaders.entries()) {
    if (key === "x-middleware-set-cookie") {
      // WebSocket routing is split across Node's `upgrade` event and Next's generated
      // entrypoint. Next preserves this framework-authored header across that handoff so its
      // request store can merge middleware cookies without treating a client-forged cookie as
      // input. Ordinary HTTP dispatch keeps the historical cookie-header projection below.
      if (options.preserveMiddlewareCookieHeader) {
        nextHeaders[key] = value;
        continue;
      }
      const cookies: string[] = [];
      for (const setCookie of splitCookiesString(value)) {
        const nameValue = setCookie.trim().split(";")[0];
        if (nameValue) cookies.push(nameValue);
      }
      if (cookies.length > 0) {
        const existing = middlewareRequestHeaders.get("cookie") ?? "";
        nextHeaders.cookie = [existing, ...cookies].filter(Boolean).join("; ");
      }
      continue;
    }
    if (key.startsWith("x-middleware-")) continue;
    nextHeaders[key] = value;
  }
  if (!nextHeaders.host && originalHost) nextHeaders.host = originalHost;
  req.headers = nextHeaders;
}

// Cacheability, validator, and representation-type headers from a route's next.config headers()
// or middleware verdict describe the normal response and must never be stamped onto 5xx error
// responses (such as adapter-synthesized 502/504 gateway errors), or CDNs/browsers would cache
// transient failures and misinterpret plain-text error bodies.
const ERROR_RESPONSE_STRIPPED_RESOLVED_HEADERS = new Set([
  "cache-control",
  "cache-tag",
  "content-type",
  "edge-control",
  "etag",
  "expires",
  "last-modified",
  "surrogate-control",
]);

function filterResolvedHeadersForErrorResponse(resolvedHeaders: Headers): Headers {
  const filtered = new Headers();
  for (const [name, value] of resolvedHeaders.entries()) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie") continue;
    if (ERROR_RESPONSE_STRIPPED_RESOLVED_HEADERS.has(lower) || lower.endsWith("-cache-control")) {
      continue;
    }
    filtered.append(name, value);
  }
  for (const cookie of resolvedHeaders.getSetCookie()) {
    filtered.append("set-cookie", cookie);
  }
  return filtered;
}

/** Merge routing and middleware response headers into the next Node writeHead call. */
export function installResolvedResponseHeaders(
  res: ServerResponse,
  resolvedHeaders: Headers | undefined,
  responseStatus?: number,
): void {
  if (!resolvedHeaders && responseStatus === undefined) return;
  resolvedHeaders ??= new Headers();
  const originalWriteHead = res.writeHead.bind(res);
  res.writeHead = ((status: number, ...args: unknown[]) => {
    const headersIndex = typeof args[0] === "string" ? 1 : 0;
    const effectiveResolved =
      status >= 500 ? filterResolvedHeadersForErrorResponse(resolvedHeaders) : resolvedHeaders;
    // Next's image helper uses setHeader/end, which commits an implicit writeHead.
    // Apply the routing verdict there too, including middleware cookies and CSP.
    // When a caller stages Set-Cookie via res.setHeader() and then calls writeHead(status, obj)
    // without a set-cookie key in obj, merging resolved Set-Cookie onto obj would otherwise cause
    // Node's writeHead to overwrite (drop) the staged cookies. Capture them first.
    let stagedSetCookies: string[] | undefined;
    let stagedLinks: string[] | undefined;
    if (args[headersIndex] === undefined || args[headersIndex] === null) {
      args[headersIndex] = res.getHeaders();
    } else if (typeof res.getHeader === "function") {
      const staged = res.getHeader("set-cookie");
      if (Array.isArray(staged)) stagedSetCookies = staged.map(String);
      else if (typeof staged === "string" && staged.length > 0) stagedSetCookies = [staged];
      else if (typeof staged === "number") stagedSetCookies = [String(staged)];
      const stagedLink = res.getHeader("link");
      if (Array.isArray(stagedLink)) stagedLinks = stagedLink.map(String).filter(Boolean);
      else if (typeof stagedLink === "string" && stagedLink.length > 0) stagedLinks = [stagedLink];
      else if (typeof stagedLink === "number") stagedLinks = [String(stagedLink)];
    }
    if (args[headersIndex] !== undefined && args[headersIndex] !== null) {
      args[headersIndex] = isGeneratedWebSocketFallback(status, args[headersIndex])
        ? mergeResolvedHeadersIntoWebSocketFallback(effectiveResolved, args[headersIndex])
        : mergeResolvedHeadersIntoHeadersArg(
            effectiveResolved,
            args[headersIndex],
            stagedSetCookies,
            stagedLinks,
          );
    }
    // Keep handler failures and redirects; a successful render must preserve the
    // middleware rewrite verdict instead of turning an authentication error into 200.
    return Reflect.apply(originalWriteHead, res, [
      status === 200 ? (responseStatus ?? status) : status,
      ...args,
    ]) as ServerResponse;
  }) as typeof res.writeHead;
}

// Record a response's status/headers/body as it streams to the client, so a
// fully-keyed platform entry can be replayed byte-identically on later serves. Patches the
// live response object in place (per-request; same technique as the trust boundary wrapper).
// An over-budget body abandons recording — the serve itself is never affected.
function captureResponseForStore(res: ServerResponse, maxBytes: number) {
  let status = 200;
  let total = 0;
  let over = false;
  const chunks: Buffer[] = [];
  const headHeaders: Record<string, string | string[]> = {};
  const record = (chunk: unknown) => {
    if (over || chunk == null || typeof chunk === "function") return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) {
      over = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buf);
  };
  const origWriteHead = res.writeHead.bind(res);
  (res as any).writeHead = function (s: number, ...args: unknown[]) {
    status = s;
    const headersArg = typeof args[0] === "string" ? args[1] : args[0];
    recordWriteHeadHeaders(headHeaders, headersArg);
    return origWriteHead(s, ...(args as [never]));
  };
  const origWrite = res.write.bind(res);
  (res as any).write = function (chunk: unknown, ...args: unknown[]) {
    record(chunk);
    return (origWrite as (...a: unknown[]) => boolean)(chunk, ...args);
  };
  const origEnd = res.end.bind(res);
  (res as any).end = function (chunk?: unknown, ...args: unknown[]) {
    record(chunk);
    return (origEnd as (...a: unknown[]) => ServerResponse)(chunk, ...args);
  };
  return {
    finish():
      | { status: number; headers: Record<string, string | string[]>; body: Buffer }
      | undefined {
      if (over) return undefined;
      const merged: Record<string, string | string[]> = {
        ...(res.getHeaders?.() as Record<string, string | string[]> | undefined),
        ...headHeaders,
      };
      // The stored copy replays under its own verdict; drop the first serve's.
      delete merged["x-vercel-cache"];
      return { status, headers: merged, body: Buffer.concat(chunks) };
    },
  };
}

function pagesDataPathToPagePath(
  pathname: string,
  basePath: string,
  buildId: string,
): string | null {
  const prefix = `${basePath}/_next/data/${buildId}/`;
  if (!pathname.startsWith(prefix) || !pathname.endsWith(".json")) return null;
  const dataPath = pathname.slice(prefix.length, -".json".length);
  const pagePath = dataPath === "index" ? "/" : `/${dataPath}`;
  return `${basePath}${pagePath === "/" ? "" : pagePath}` || "/";
}

// Render the best available custom 404, then fall back to plain text. Order: App Router handler
// (`/_not-found`), Pages Router handler (`/404`), a prerendered Pages Router `/404.html` from the
// static manifest, then plain text. Previously only `/_not-found` was attempted, so a pages-router
// app with a custom `pages/404` (which prerenders to a static `404.html`) got a bare "Not Found".
// Mirrors upstream next/src/server/lib/is-non-html-sec-fetch-dest.ts (canary.97): request
// destinations that cannot display HTML. Excludes `document`/`iframe` (HTML-capable) and
// `empty` (fetch()/XHR, including RSC requests) — and absent headers, which must keep full
// handler semantics.
const NON_HTML_SEC_FETCH_DESTS = new Set([
  "audio",
  "audioworklet",
  "font",
  "image",
  "json",
  "manifest",
  "paintworklet",
  "report",
  "script",
  "serviceworker",
  "sharedworker",
  "style",
  "track",
  "video",
  "webidentity",
  "worker",
  "xslt",
]);

function isNonHtmlSecFetchDest(req: IncomingMessage): boolean {
  const dest = req.headers["sec-fetch-dest"];
  return typeof dest === "string" && NON_HTML_SEC_FETCH_DESTS.has(dest);
}

async function invokeEdgeNotFound(params: {
  edgeRouteRunner: EdgeRouteRunner;
  notFoundPath: string;
  filePath: string;
  req: IncomingMessage;
  res: ServerResponse;
  bufferedBody: Buffer | undefined;
  requestHeadTimeoutMs: number;
  executionDeadlineAt?: number | undefined;
  runPreparedUseCache: RunPreparedUseCache;
}): Promise<void> {
  const {
    edgeRouteRunner,
    notFoundPath,
    filePath,
    req,
    res,
    bufferedBody,
    requestHeadTimeoutMs,
    executionDeadlineAt,
    runPreparedUseCache,
  } = params;
  const headerObj: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headerObj[key] = value;
    else if (Array.isArray(value)) headerObj[key] = value.join(", ");
  }
  const fullUrl = parseRequestUrl(req.url ?? "/", req.headers.host);
  const edgeProto = requestProtocol(req);
  if (edgeProto !== "http") fullUrl.protocol = `${edgeProto}:`;
  const waitUntil = (waitable: Promise<unknown>): void => {
    void Promise.resolve(waitable).catch((error) => {
      console.error(`Edge background work failed for ${notFoundPath}:`, error);
    });
  };
  const remainingExecutionMs =
    executionDeadlineAt !== undefined ? Math.max(1, executionDeadlineAt - Date.now()) : undefined;
  let executionTimer: ReturnType<typeof setTimeout> | undefined;
  const executionExceeded =
    remainingExecutionMs !== undefined
      ? new Promise<never>((_resolve, reject) => {
          executionTimer = setTimeout(
            () =>
              reject(new DeadlineExceededError(`edge route ${notFoundPath} exceeded maxDuration`)),
            remainingExecutionMs,
          );
          executionTimer.unref?.();
        })
      : undefined;
  const withinExecution = <T>(promise: Promise<T>): Promise<T> =>
    executionExceeded ? Promise.race([promise, executionExceeded]) : promise;

  try {
    let headTimer: ReturnType<typeof setTimeout> | undefined;
    const responseHeadExceeded = new Promise<never>((_resolve, reject) => {
      headTimer = setTimeout(
        () =>
          reject(
            new DeadlineExceededError(
              `edge route ${notFoundPath} exceeded its response-head deadline`,
            ),
          ),
        requestHeadTimeoutMs,
      );
      headTimer.unref?.();
    });
    const result = await runPreparedUseCache(() =>
      withinExecution(
        Promise.race([
          edgeRouteRunner({
            name: notFoundPath,
            paths: [path.resolve(process.cwd(), filePath)],
            request: {
              url: fullUrl.toString(),
              method: req.method,
              headers: headerObj,
              body: req.method !== "GET" && req.method !== "HEAD" ? bufferedBody : undefined,
              page: { name: notFoundPath },
              waitUntil,
            },
          }),
          responseHeadExceeded,
        ]),
      ),
    ).finally(() => {
      if (headTimer) clearTimeout(headTimer);
    });
    const edgeRes = result.response;
    // Force 404 on not-found responses even if the edge wrapper returned 200.
    res.writeHead(404, webHeadersToNodeHeaders(edgeRes.headers));
    if (req.method?.toUpperCase() === "HEAD") {
      if (edgeRes.body) void edgeRes.body.cancel().catch(() => undefined);
    } else if (edgeRes.body) {
      const reader = edgeRes.body.getReader();
      let completed = false;
      const onClose = (): void => {
        if (!completed && !res.writableEnded) {
          void reader.cancel().catch(() => undefined);
        }
      };
      if (typeof (res as { once?: unknown }).once === "function") res.once("close", onClose);
      try {
        while (true) {
          const { done, value } = await withinExecution(reader.read());
          if (done) {
            completed = true;
            break;
          }
          if (value && !(await writeChunkSafely(res, Buffer.from(value)))) break;
        }
      } finally {
        if (typeof (res as { off?: unknown }).off === "function") res.off("close", onClose);
        if (!completed) void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    }
    if (!res.writableEnded) res.end();
    if (result.waitUntil) {
      await withinExecution(result.waitUntil).catch((error) => {
        if (error instanceof DeadlineExceededError) throw error;
        console.error(`Edge background work failed for ${notFoundPath}:`, error);
      });
    }
  } finally {
    if (executionTimer) clearTimeout(executionTimer);
  }
}

async function serveNotFound(
  handlerLoader: HandlerLoader,
  localHandlerInvoker: LocalHandlerInvoker,
  staticAssets: StaticAssetEntry[],
  req: IncomingMessage,
  res: ServerResponse,
  bufferedBody: Buffer | undefined,
  basePath = "",
  notFoundIsPrerendered = false,
  distDir = path.join(process.cwd(), ".next"),
  runPreparedUseCache: RunPreparedUseCache = async (callback) => callback(),
  edgeOptions?: {
    edgeRouteRunner?: EdgeRouteRunner | null;
    requestHeadTimeoutMs: number;
    executionDeadlineAt?: number | undefined;
  },
): Promise<void> {
  // Deploy contract (upstream not-found-non-document, canary.97): for non-HTML subresource
  // requests (sec-fetch-dest: image/font/manifest/…) the deployed routing layer serves the
  // PRERENDERED App Router /_not-found "without invoking Next.js" (the upstream test's own
  // comment — Vercel's CDN behavior). Invoking the /_not-found entrypoint instead runs
  // base-server's new isNonHtmlSecFetchDest branch, which answers text/plain — `next start`
  // semantics, where the deploy branch asserts text/html from the prerender. Deliberately
  // SCOPED to that request class: document/RSC/fetch requests keep the proven handler path
  // (fresh render, draft-capable). Two prerender sources, in order: the static-assets
  // manifest entry, then the build artifact on disk — the build's INJECTED /_not-found has
  // no source file, so its adapter output carries no fallback.filePath and no asset entry
  // is emitted, but `.next/server/app/_not-found.html` is always staged with the app.
  const nonHtmlSubresource = isNonHtmlSecFetchDest(req);
  if (nonHtmlSubresource) {
    const prerenderedNotFound = staticAssets.find(
      (a) =>
        (a.pathname === (basePath ? `${basePath}/_not-found` : "/_not-found") ||
          a.pathname === "/_not-found") &&
        (a as { prerender?: boolean }).prerender,
    );
    const candidates = [
      ...(prerenderedNotFound ? [path.resolve(process.cwd(), prerenderedNotFound.filePath)] : []),
      path.join(distDir, "server", "app", "_not-found.html"),
    ];
    for (const fullPath of candidates) {
      if (existsSync(fullPath) && !res.writableEnded) {
        sendDirectBody(
          req,
          res,
          404,
          {
            "content-type": "text/html; charset=utf-8",
            ...(prerenderedNotFound?.headers as Record<string, string> | undefined),
          },
          readFileSync(fullPath),
        );
        return;
      }
    }
  }
  // The platform prerender candidates missed (canary cache-components builds emit no
  // _not-found.html artifact at all) — the handler is the fallback, and it must render the
  // HTML DOCUMENT: base-server's isNonHtmlSecFetchDest branch would answer text/plain,
  // breaking the deploy contract (not-found-non-document expects text/html deployed). The
  // subresource decision was the platform's and it was already made above.
  if (nonHtmlSubresource && notFoundIsPrerendered) {
    delete req.headers["sec-fetch-dest"];
  }
  const notFoundPaths = [
    ...(basePath ? [`${basePath}/_not-found`, `${basePath}/404`] : []),
    "/_not-found",
    "/404",
  ];
  for (const notFoundPath of notFoundPaths) {
    if (!handlerLoader.has(notFoundPath)) continue;
    try {
      const notFoundOutputInfo = handlerLoader.get(notFoundPath);
      if (edgeOptions?.edgeRouteRunner && notFoundOutputInfo?.runtime === "edge") {
        await invokeEdgeNotFound({
          edgeRouteRunner: edgeOptions.edgeRouteRunner,
          notFoundPath,
          filePath: notFoundOutputInfo.filePath,
          req,
          res,
          bufferedBody,
          requestHeadTimeoutMs: edgeOptions.requestHeadTimeoutMs,
          executionDeadlineAt: edgeOptions.executionDeadlineAt,
          runPreparedUseCache,
        });
        return;
      }
      await runPreparedUseCache(async () => {
        const handler = await handlerLoader.load(notFoundPath);
        await localHandlerInvoker({
          handler,
          req,
          res,
          matchedPathname: notFoundPath,
          routeMatches: null,
          bufferedBody,
          // A Pages Router `/404` entrypoint renders like a normal page, so force the status here.
          forceStatus: 404,
          // …and tell the RENDER it is a 404: Next emits the default not-found metadata
          // (robots noindex) only when the render itself knows the status
          // (metadata-navigation "root not-found with default metadata").
          invokeStatus: 404,
        });
      });
      return;
    } catch (error) {
      // A broken custom 404 must not take down the request, but swallowing this made adapter
      // contract mismatches indistinguishable from a genuinely absent not-found output.
      console.error(`[pool-server] failed to invoke not-found handler ${notFoundPath}:`, error);
      if (res.headersSent) {
        if (!res.writableEnded) {
          if (typeof res.destroy === "function") res.destroy();
          else res.end();
        }
        return;
      }
      // Fall through to the next candidate or the prerendered 404.
    }
  }
  // Prerendered Pages Router 404 (static `404.html`) — serve its body with a 404 status.
  const prerendered404 = staticAssets.find(
    (a) => a.pathname === (basePath ? `${basePath}/404` : "/404") || a.pathname === "/404",
  );
  if (prerendered404) {
    const fullPath = path.resolve(process.cwd(), prerendered404.filePath);
    if (existsSync(fullPath) && !res.writableEnded) {
      sendDirectBody(
        req,
        res,
        404,
        {
          "content-type": "text/html; charset=utf-8",
          ...(prerendered404.headers as Record<string, string> | undefined),
        },
        readFileSync(fullPath),
      );
      return;
    }
  }
  // Some Pages builds (notably an app-wide getInitialProps) expose no standalone `/404` output:
  // Next's router renders the 404 through `/_error` with invokeStatus metadata. This is the
  // documented entrypoint contract, and must come after an explicit/prerendered custom 404.
  if (handlerLoader.has("/_error")) {
    try {
      await runPreparedUseCache(async () => {
        const handler = await handlerLoader.load("/_error");
        await localHandlerInvoker({
          handler,
          req,
          res,
          matchedPathname: "/_error",
          routeMatches: null,
          bufferedBody,
          invokeStatus: 404,
          forceStatus: 404,
        });
      });
      return;
    } catch (error) {
      console.error("[pool-server] failed to invoke Pages /_error for not-found:", error);
    }
  }
  if (!res.writableEnded) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  }
}

// Edge route runner: uses Next.js's edge sandbox to execute edge-compiled route handlers.
// Returns a web Response which we convert back to Node's ServerResponse.
type EdgeRouteRunner = (params: {
  name: string;
  paths: string[];
  request: Record<string, unknown>;
}) => Promise<{ response: Response; waitUntil: Promise<void> }>;

export interface DispatcherOptions {
  handlerLoader: HandlerLoader;
  poolName: string;
  buildId: string;
  staticAssets: StaticAssetEntry[];
  staticAssetIndex?: StaticAssetIndex;
  releaseName?: string;
  localHandlerInvoker?: LocalHandlerInvoker;
  /** Refresh shared `use cache` invalidation state before entering Next's staged render. Valkey
   * I/O inside CacheHandler.get changes static/runtime stage ownership, so the pool performs that
   * I/O at this boundary instead. */
  prepareUseCache?: PrepareUseCache;
  edgeRouteRunner?: EdgeRouteRunner | null;
  pprRoutes?: Record<
    string,
    {
      postponedState: string;
      fallbackFilePath: string;
      chainHeaders?: Record<string, string>;
      initialHeaders?: Record<string, string | string[]>;
      initialStatus?: number;
      tags?: string[];
      /** Params partitioning the platform cache key (build's allowQuery) — seen-key registry. */
      allowQuery?: string[];
    }
  >;
  /** N16: PPR-capable route templates with no build-emitted fallback shell (`fallback: null`),
   * each tagged with unresolved root params. See the RoutingManifest doc comment in types.ts.
   * Root-param templates run non-minimal. The no-root-param flavour stays minimal and completes
   * a postponed response through the runtime capture-and-resume path. `| undefined` is explicit:
   * older manifests have no such key. */
  pprCapableRoutes?: Record<string, { rootParams: string[]; allowQuery?: string[] }> | undefined;
  /** Returns true if any of a PPR shell's baked cache tags have been revalidated since deploy (read
   * live from the shared Valkey manifest). Used only when NO classic incremental cacheHandler is
   * registered (e.g. an edge-middleware app): it withholds the stale build-time postponed token so
   * `revalidateTag` still forces a fresh shell render. Absent when there's no shared cache. */
  checkShellStale?: (tags: string[]) => Promise<boolean>;
  /**
   * True when the BUILD prerendered `/_not-found` (a cache-components build). Upstream's
   * deployed contract then serves that prerender for non-HTML subresource requests
   * ("without invoking Next.js" — not-found-non-document), so if the artifact cannot be
   * found the handler must still render the HTML DOCUMENT. A dynamic app prerenders no
   * not-found and keeps `next start`'s text/plain answer (not-found-non-document-dynamic).
   */
  notFoundIsPrerendered?: boolean;
  /**
   * `next.config.partialPrefetching` — the app opts into the partialFallback serving
   * contract (on-demand shell specialization, entry sharing across never-prerenderable
   * params). The adapter implements NONE of it, and minimal+inject actively harms these
   * builds by freezing one generic shell where Next's own non-minimal path specializes per
   * param set (cache-components-prerender-matrix: 3/60 -> 13/60 when injection landed at
   * baseline v6). Until partialFallback is implemented, leave those routes to Next.
   */
  partialPrefetching?: boolean;
  /**
   * The platform's own view of the shared incremental cache (Valkey classic handler): the
   * serve ladder reads materialized/seed entries through it (get() owns tag staleness).
   * Regeneration writes use Next's ResponseCache and registered handler.
   * Cache keys are decoded manifest pathnames, including literal percent sequences.
   */
  platformCache?: {
    read: (
      key: string,
      ctx?: { kind?: string },
    ) => Promise<{ lastModified?: number | undefined; value: unknown } | null>;
    /** Like read() but STORED entries only (no seed fallback) — a revalidation's output.
     * `isStale` = soft-stale (tag or age, single-flight lock-gated): serve it AND schedule
     * a regeneration behind it (SWR), never suppress the regen because an entry exists. */
    readStored?: (
      key: string,
      ctx?: { kind?: string; softTags?: string[] },
    ) => Promise<{
      lastModified?: number | undefined;
      value: unknown;
      isStale?: boolean;
    } | null>;
    /** SEED-only read (build artifacts, no stored entries) — the template-shell rung, where
     * a stored entry must never answer (it would share one sibling's page across the route). */
    readSeed?: (
      key: string,
      ctx?: { kind?: string },
    ) => Promise<{ lastModified?: number | undefined; value: unknown } | null>;
    /** Persist a validated pre-resume `APP_PAGE` entry captured from minimal-mode `onCacheEntryV2`
     * into the shared incremental cache (Valkey) under the route's exact `storedKey`. */
    write?: (
      key: string,
      data: Record<string, unknown>,
      ctx?: {
        revalidate?: number | false;
        cacheControl?: { revalidate?: number | false; expire?: number };
        tags?: string[];
      },
    ) => Promise<void>;
  };
  rscConfig?: RscConfig | undefined;
  /** All output ids in this pool's manifest — used to map concrete prerender
   * paths back to their dynamic-route template handler (outputs of dynamic
   * routes are keyed by template, e.g. "/blog/[slug]"). */
  outputIds?: string[];
  /** Dynamic App Page worker templates declared by this build, keyed by action id. */
  actionWorkers?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Dynamic routes with fallback:false / dynamicParams:false — a matching path
   * not in prerenderedPaths must 404 (mirrors `next start`). */
  strictDynamicRoutes?: { template?: string; pageRegex: RegExp }[];
  /** App route TEMPLATES whose prerender-manifest entry has `fallback: null` — Next may
   * statically GENERATE never-prerendered concrete paths at runtime. Under a shared cache
   * these render non-minimal so Next's own response-cache write materializes them
   * (`next start` parity; a minimal render never writes). */
  runtimeStaticTemplates?: Set<string>;
  prerenderedPaths?: Set<string>;
  buildIdForData?: string;
  /** Build timestamp (ISO) from the routing manifest — anchors the ISR seed-freshness
   * window to build time rather than pod start. Absent in older manifests → pod start. */
  builtAt?: string | undefined;
  /** Bounded wait for proxied upstreams (external rewrite / cross-pool). Defaults to
   * PROXY_TIMEOUT_MS; injectable so tests don't wait out the real budget. */
  proxyTimeoutMs?: number | undefined;
  /** N37: bound on time-to-response-head for a LOCAL handler invocation. Defaults to
   * HANDLER_TIMEOUT_MS (ADAPTER_K8S_HANDLER_TIMEOUT_MS); injectable for the same reason. */
  handlerTimeoutMs?: number | undefined;
  /** Build-derived route execution and pool response-head budgets. */
  routeExecutionTimeouts?: Record<string, number> | undefined;
  poolResponseHeadTimeouts?: Record<string, number> | undefined;
  /** Shared secret used to authenticate cluster-internal cross-pool dispatch headers. */
  internalSecret?: string | undefined;
  /**
   * This build's proof-covered request headers (routing-common.ts `buildProofHeaderNames`) —
   * covered by the dispatch proof, so a cross-pool hop must sign with the same list the receiving
   * pool verifies with. Both come from the one build's manifest.
   */
  proofHeaderNames?: readonly string[] | undefined;
  /** True when a classic incremental `cacheHandler` is registered (via next.config.cacheHandler)
   * and therefore owns the PPR shell. When set, we DON'T inject the build-time postponed token —
   * the incremental cache serves + revalidates the shell instead. This must track the SAME build
   * decision that registers the handler (cache enabled AND no edge middleware), not merely whether
   * VALKEY_URL is present: a cache + edge-middleware app has VALKEY_URL but no classic handler, and
   * must keep injecting to preserve PPR resume. */
  incrementalCacheShared?: boolean;
  /** Test-harness-only equivalent of `incrementalCacheShared`: let the Next entrypoint own PPR
   * shell lookup/upgrades using its built-in filesystem cache. The real adapter must use the
   * registered Valkey incremental handler for this role; this option only simulates that missing
   * platform layer in Next's local deploy E2E and must never be enabled in production. */
  entrypointOwnsPprShell?: boolean;
  /** Test-harness-only stand-in for the platform cache miss/hit lifecycle. Production must leave
   * this false: Valkey, never process-local memory, owns mutable fallback materialization. */
  emulatePlatformCache?: boolean;
  /** Re-enter the pool request pipeline for Pages API `res.revalidate()` without a network hop. */
  revalidate?: Revalidate;
  /** Configured public basePath. Output ids and static 404 assets may be basePath-prefixed. */
  basePath?: string;
  /** SSRF address policy for HTTP `external-rewrite` proxying. Defaults to blocking cloud
   * metadata, link-local, unspecified, reserved, and loopback while permitting private ranges. */
  externalRewritePolicy?: ExternalRewritePolicy | undefined;
  /** Absolute validated Next build directory. */
  distDir?: string;
  /** Configured Pages Router locales, used to keep locale protocol prefixes out of route params. */
  i18nLocales?: string[];
  /**
   * Regex source string from `next.config.htmlLimitedBots` (compiled case-insensitively once per
   * dispatcher). Absent uses Next's built-in `HTML_LIMITED_BOT_UA_RE`.
   */
  htmlLimitedBots?: string | undefined;
}

export function createDispatcher(options: DispatcherOptions) {
  const {
    handlerLoader,
    poolName,
    buildId,
    staticAssets,
    releaseName = "nextjs",
    localHandlerInvoker = invokeLocalHandlerOverHttp,
    prepareUseCache,
    edgeRouteRunner = null,
    pprRoutes = {},
    pprCapableRoutes: pprCapableRouteMap = {},
    rscConfig,
    outputIds = [],
    actionWorkers,
    strictDynamicRoutes = [],
    runtimeStaticTemplates = new Set<string>(),
    prerenderedPaths = new Set<string>(),
    buildIdForData = "",
    internalSecret,
    proofHeaderNames,
    incrementalCacheShared = false,
    entrypointOwnsPprShell = false,
    emulatePlatformCache = false,
    checkShellStale,
    notFoundIsPrerendered = false,
    partialPrefetching = false,
    platformCache,
    revalidate,
    basePath = "",
    distDir = path.join(process.cwd(), ".next"),
    i18nLocales = [],
    htmlLimitedBots,
    builtAt,
    proxyTimeoutMs = PROXY_TIMEOUT_MS,
    handlerTimeoutMs = HANDLER_TIMEOUT_MS,
    routeExecutionTimeouts = {},
    poolResponseHeadTimeouts = {},
  } = options;
  const htmlLimitedBotsRe = compileHtmlLimitedBotsRegex(htmlLimitedBots);
  const staticAssetIndex = options.staticAssetIndex ?? createStaticAssetIndex(staticAssets);

  // Anchor the ISR seed-freshness window to BUILD time, not pod start: a pod
  // (re)started long after the build must not re-serve a stale seed as "fresh" for
  // another full revalidate window. Older manifests carry no builtAt — untagged ISR
  // windows fall back to pod start via `deployedAt`, while tagged build seeds fail
  // closed in `taggedSeedAgeExpired` because `builtAtMs` stays NaN.
  const builtAtMs = builtAt ? Date.parse(builtAt) : Number.NaN;
  const deployedAt = Number.isFinite(builtAtMs) ? builtAtMs : Date.now();
  // In-flight canonical regenerations, one per platform-cache key (bounded backstop — a
  // stampede of distinct stale keys must not fan out unbounded background renders).
  const MAX_PENDING_REGENS = 64;
  const pendingRegens = new Set<string>();
  // The Vary header every RSC-flavored platform response carries (mirrors the entrypoints).
  const RSC_VARY_HEADER =
    "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch";
  // N16: every shell-less PPR template (used only to recognize the route as PPR), and the
  // root-param subset that must actually run NON-minimal. Splitting these was the fix for
  // app-dir/fallback-shells: treating ALL shell-less PPR templates as non-minimal made Next
  // resume a fallback shell for `without-suspense`/`without-io` routes, which upstream renders
  // dynamically (it answered `x-nextjs-postponed: 1` and a build-time root layout).
  const pprCapableRoutes = new Set(Object.keys(pprCapableRouteMap));
  // The platform seen-key registry. Upstream's contract proves cache-
  // entry sharing THROUGH x-vercel-cache — a key's first serve is PRERENDER/MISS, every
  // later serve of the SAME key (params outside allowQuery mutated) is HIT, even when the
  // entry contributes zero bytes. Keyed template + allowQuery-param values; only routes
  // whose build declared allowQuery participate (bounded, and plain dynamic routes never
  // register). In-process per pool: the harness runs one pool; production cross-replica
  // consistency can later back this with Valkey (SETNX) — see plans/prerender-matrix-catchup.md.
  const PLATFORM_KEY_REGISTRY_CAP = 10_000;
  const platformSeenKeys = new Set<string>();
  function checkAndRecordPlatformKey(key: string): boolean {
    if (platformSeenKeys.has(key)) return true;
    if (platformSeenKeys.size >= PLATFORM_KEY_REGISTRY_CAP) {
      const oldest = platformSeenKeys.values().next().value;
      if (oldest !== undefined) platformSeenKeys.delete(oldest);
    }
    platformSeenKeys.add(key);
    return false;
  }
  // The platform RESPONSE store, for FULLY-KEYED entries only (allowQuery
  // covers every template param → the entry is fully static and the platform must replay
  // the stored bytes on a seen key — on Vercel this replay lives in the edge cache, which
  // the per-request x-invocation-id correctly scopes away from the lambda LRU). Partial
  // keys re-render per request and prove sharing through the header alone. Bounded both
  // ways; an over-size body is simply not stored (every serve stays correct, later serves
  // re-render).
  const PLATFORM_STORE_CAP = 500;
  const PLATFORM_STORE_MAX_BODY = 2 * 1024 * 1024;
  const platformResponseStore = new Map<
    string,
    { status: number; headers: Record<string, string | string[]>; body: Buffer }
  >();
  function storePlatformResponse(
    key: string,
    entry: { status: number; headers: Record<string, string | string[]>; body: Buffer },
  ): void {
    if (entry.body.length > PLATFORM_STORE_MAX_BODY) return;
    if (platformResponseStore.size >= PLATFORM_STORE_CAP) {
      const oldest = platformResponseStore.keys().next().value;
      if (oldest !== undefined) platformResponseStore.delete(oldest);
    }
    platformResponseStore.set(key, entry);
  }
  const closedTemplates = new Set(strictDynamicRoutes.map((route) => route.template));
  const TEMPLATE_PARAM_RE = /\[\[?\.\.\.([^\]]+)\]\]?|\[([^\]]+)\]/g;
  function templateParamNames(template: string): string[] {
    return [...template.matchAll(TEMPLATE_PARAM_RE)]
      .map((m) => m[1] ?? m[2])
      .filter((name): name is string => !!name);
  }
  // Option D eligibility (spec rev 4): shell-less PPR templates with NO unresolved root params
  // — the class whose minimal render can postpone with nothing to resume it. Root-param
  // templates are excluded (they already run non-minimal for their own documented reason).
  const pprCapableResumeRoutes = new Set(
    Object.entries(pprCapableRouteMap)
      .filter(([, entry]) => (entry.rootParams?.length ?? 0) === 0)
      .map(([route]) => route),
  );
  const pprRootParamRoutes = new Set(
    Object.entries(pprCapableRouteMap)
      .filter(([, entry]) => (entry.rootParams?.length ?? 0) > 0)
      .map(([route]) => route),
  );
  // N13, NEXT_ENABLE_ADAPTER-only (emulatePlatformCache): dynamic-route templates that own
  // at least one BUILD-TIME prerender (generateStaticParams) — the SSG/ISR app routes whose
  // concrete instances a real platform cache would materialize. The harness has no platform
  // cache, so those requests must run NON-minimal and let Next's own filesystem incremental
  // cache own them and report x-nextjs-cache MISS/STALE/HIT like `next start`. Precomputed
  // once; only the membership test runs per request.
  //
  // PRODUCTION FIX (attempt 2, 2026-07-30): the three incrementalCacheShared additions here
  // and below, plus seed-serving static pages (serveConcretePrerenderSeed) with an
  // x-vercel-cache verdict. The bug: these rungs were harness-only, so with Valkey configured
  // every plain SSG/static app page ran MINIMAL — the entrypoint re-rendered per request and
  // emitted no x-nextjs-cache (Next gates it on !isMinimalMode), while the adapter's
  // `max-age=0, must-revalidate` kept Cloud CDN out. MEASURED on GKE, same pod/build:
  // VALKEY_URL set -> 3 requests, 3 renders, MISS; unset -> 1 render, HIT x3.
  //
  // Attempt 1 (reverted) flipped ONLY these rungs. Measured against upstream app-static on
  // GKE: fixed force-static(lazy), broke dynamicParams:false + navigate-to-static-path,
  // untouched the five header/revalidate failures — because with Valkey EMPTY at deploy
  // (a custom cacheHandler never reads build artifacts off disk, unlike the harness's
  // filesystem cache) every first request was still a rendered MISS. Attempt 2 adds the
  // missing platform half: build seeds are served for static pages while fresh and not
  // tag-stale, so the first request answers from the artifact like `next start`.
  // incrementalCacheShared is FALSE in the upstream harness (no adapter config -> no
  // registered handler), so none of this moves the pool-only baseline.
  const emulatedSsgTemplates =
    emulatePlatformCache || incrementalCacheShared
      ? new Set(
          staticAssets
            .filter((asset) => asset.prerender && !asset.ppr)
            .flatMap((asset) => templateOutputCandidates(asset.pathname, outputIds)),
        )
      : new Set<string>();
  // NEXT_ENABLE_ADAPTER-only bookkeeping (unreachable in production — the add site is
  // gated on emulatePlatformCache): one shell-served marker per concrete URL. Cap it so
  // a long-lived harness pod crawling many URLs can't grow it without bound. Eviction
  // only means the harness re-serves a build shell for that URL; production never sees it.
  const MAX_SERVED_FALLBACK_SHELLS = 10_000;
  const servedFallbackShells = new Set<string>();

  // #42 production shell-fill dedupe: one background upgrade attempt per URL per window.
  // Segment prefetches arrive per client navigation, so without this every prefetch of a
  // fallback-served URL would fan out a full document render. Bounded like the marker set
  // above; eviction only means one extra (idempotent) upgrade attempt for that URL.
  const SHELL_FILL_COOLDOWN_MS = 60_000;
  const MAX_SHELL_FILL_URLS = 10_000;
  const shellFillLastAttempt = new Map<string, number>();
  const shellFillCooldownAllows = (url: string): boolean => {
    const now = Date.now();
    const last = shellFillLastAttempt.get(url);
    if (last !== undefined && now - last < SHELL_FILL_COOLDOWN_MS) return false;
    if (shellFillLastAttempt.size >= MAX_SHELL_FILL_URLS) {
      const oldest = shellFillLastAttempt.keys().next().value;
      if (oldest !== undefined) shellFillLastAttempt.delete(oldest);
    }
    // Delete-then-set so a refreshed URL moves to the back of the insertion order — the
    // capped eviction above stays an approximate-LRU instead of evicting hot URLs.
    shellFillLastAttempt.delete(url);
    shellFillLastAttempt.set(url, now);
    return true;
  };

  // Pages entrypoints call requestMeta.render404 when getStaticProps/getServerSideProps returns
  // notFound. In a custom adapter there is no Next router-server above the entrypoint, so provide
  // that missing layer explicitly and render into the SAME response. This also preserves request
  // metadata (locale, original URL, cookies) already attached by the calling pages entrypoint.
  const render404FromEntrypoint: Render404 = async (req, res) => {
    if (res.writableEnded) return;

    const renderHandler = async (notFoundPath: string): Promise<boolean> => {
      if (!handlerLoader.has(notFoundPath)) return false;
      try {
        const handler = await handlerLoader.load(notFoundPath);
        res.statusCode = 404;
        const maybeResult = await (handler as any)(req, res, {
          waitUntil(waitable: Promise<unknown>) {
            void waitable.catch(() => undefined);
          },
          requestMeta: {
            relativeProjectDir: ".",
            hostname: req.headers.host?.split(":")[0] ?? "127.0.0.1",
            outputId: notFoundPath,
            matchedPathname: notFoundPath,
            routeMatches: null,
            invokeStatus: 404,
          },
        });
        if (maybeResult instanceof Response) {
          await writeWebResponseToNode(res, maybeResult, 404, req.method);
        } else if (!res.writableEnded) {
          res.end();
        }
        return true;
      } catch (error) {
        console.error(`[pool-server] failed to render ${notFoundPath}:`, error);
        return false;
      }
    };

    const notFoundPaths = [
      ...(basePath ? [`${basePath}/_not-found`, `${basePath}/404`] : []),
      "/_not-found",
      "/404",
    ];
    for (const notFoundPath of notFoundPaths) {
      if (await renderHandler(notFoundPath)) return;
    }

    // A Pages Router custom 404 is commonly fully prerendered and therefore
    // has no runtime handler. It must win over the generic `/_error` function.
    const prerendered404 = staticAssets.find(
      (asset) =>
        asset.pathname === (basePath ? `${basePath}/404` : "/404") || asset.pathname === "/404",
    );
    if (prerendered404) {
      const fullPath = path.resolve(process.cwd(), prerendered404.filePath);
      if (existsSync(fullPath)) {
        res.writeHead(404, {
          "content-type": "text/html; charset=utf-8",
          ...(prerendered404.headers as Record<string, string> | undefined),
        });
        res.end(readFileSync(fullPath));
        return;
      }
    }

    if (await renderHandler("/_error")) return;

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("This page could not be found");
  };

  const renderErrorFromEntrypoint: RenderError = async (req, res, error) => {
    if (res.writableEnded) return;

    const renderErrorHandler = async (errorPath: string): Promise<boolean> => {
      if (!handlerLoader.has(errorPath)) return false;
      try {
        const handler = await handlerLoader.load(errorPath);
        res.statusCode = 500;
        const maybeResult = await (handler as any)(req, res, {
          waitUntil(waitable: Promise<unknown>) {
            void waitable.catch(() => undefined);
          },
          requestMeta: {
            relativeProjectDir: ".",
            hostname: req.headers.host?.split(":")[0] ?? "127.0.0.1",
            outputId: errorPath,
            matchedPathname: errorPath,
            routeMatches: null,
            invokeError: error,
            invokeStatus: 500,
          },
        });
        if (maybeResult instanceof Response) {
          await writeWebResponseToNode(res, maybeResult, 500, req.method);
        } else if (!res.writableEnded) {
          res.end();
        }
        return true;
      } catch (renderError) {
        console.error(`[pool-server] failed to render ${errorPath}:`, renderError);
        return false;
      }
    };

    if (await renderErrorHandler("/500")) return;

    // A custom Pages /500 is normally fully prerendered and may therefore have no callable output
    // in the adapter build. It must win over Next's generic /_error entrypoint just as a static
    // custom /404 wins on not-found. The original page error has already been logged upstream.
    const prerendered500 = staticAssets.find(
      (asset) =>
        asset.pathname === (basePath ? `${basePath}/500` : "/500") || asset.pathname === "/500",
    );
    if (prerendered500) {
      const fullPath = path.resolve(process.cwd(), prerendered500.filePath);
      if (existsSync(fullPath)) {
        res.writeHead(500, {
          "content-type": "text/html; charset=utf-8",
          ...(prerendered500.headers as Record<string, string> | undefined),
        });
        res.end(readFileSync(fullPath));
        return;
      }
    }

    if (await renderErrorHandler("/_error")) return;

    res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end("Internal Server Error");
  };

  return {
    async dispatch(
      req: IncomingMessage,
      res: ServerResponse,
      resolution: ResolveResult,
    ): Promise<void> {
      // A client that disconnects mid-response emits 'error' on the socket; without a
      // listener Node crashes the process. Guard the outer client response up front.
      guardStreamErrors(res);

      // One request can cross several adapter-owned cache boundaries before it reaches Next
      // (seed staleness, PPR shell selection, then handler invocation). Share one preparation
      // promise so every read sees the same invocation snapshot without repeating Valkey I/O.
      let useCachePreparation: Promise<PreparedUseCacheRunner> | undefined;
      const prepareUseCacheOnce = (): Promise<PreparedUseCacheRunner> => {
        if (!prepareUseCache) return Promise.resolve(RUN_WITHOUT_USE_CACHE_SCOPE);
        useCachePreparation ??= Promise.resolve()
          .then(prepareUseCache)
          .then((runner) => (typeof runner === "function" ? runner : RUN_WITHOUT_USE_CACHE_SCOPE));
        return useCachePreparation;
      };
      const runPreparedUseCache: RunPreparedUseCache = async (callback) => {
        const runner = await prepareUseCacheOnce();
        return runner(callback);
      };
      const render404Prepared: Render404 = (nestedReq, nestedRes) =>
        runPreparedUseCache(() => render404FromEntrypoint(nestedReq, nestedRes));
      const renderErrorPrepared: RenderError = (nestedReq, nestedRes, error) =>
        runPreparedUseCache(() => renderErrorFromEntrypoint(nestedReq, nestedRes, error));

      const configuredRequestHeadTimeoutMs =
        resolution.kind === "route"
          ? (poolResponseHeadTimeouts[resolution.pool] ?? handlerTimeoutMs)
          : handlerTimeoutMs;
      const configuredExecutionTimeoutMs =
        resolution.kind === "route"
          ? routeExecutionTimeouts[resolution.matchedPathname]
          : undefined;
      const localExecutionDeadlineAt =
        configuredExecutionTimeoutMs !== undefined
          ? Date.now() + configuredExecutionTimeoutMs
          : undefined;
      const propagatedExecutionDeadlineAt =
        resolution.kind === "route" ? resolution.executionDeadlineAt : undefined;
      const executionDeadlineAt =
        localExecutionDeadlineAt !== undefined && propagatedExecutionDeadlineAt !== undefined
          ? Math.min(localExecutionDeadlineAt, propagatedExecutionDeadlineAt)
          : (localExecutionDeadlineAt ?? propagatedExecutionDeadlineAt);
      const remainingExecutionMs =
        executionDeadlineAt !== undefined
          ? Math.max(1, executionDeadlineAt - Date.now())
          : undefined;
      const requestHeadTimeoutMs =
        remainingExecutionMs !== undefined
          ? Math.min(configuredRequestHeadTimeoutMs, remainingExecutionMs)
          : configuredRequestHeadTimeoutMs;

      // base-server deletes the RSC cache-busting param NEXT_RSC_UNION_QUERY ('_rsc') from
      // the render query (base-server.ts:2719-2722) — it exists only to partition
      // browser/CDN caches. The generated entrypoint parses req.url directly under our
      // loopback, so the param must come off HERE: left on, the entrypoint saw an
      // unexpected query param, ssgCacheKey went null, and the stale-entry background
      // revalidation never armed (resume-data-cache: stale-forever under the suite's
      // cache-busted fetches while the identical param-less sequence passed).
      if (
        req.url !== undefined &&
        req.headers[options.rscConfig?.header ?? "rsc"] === "1" &&
        req.url.includes("_rsc=")
      ) {
        const u = parseRequestUrl(req.url, req.headers.host);
        if (u.searchParams.has("_rsc")) {
          u.searchParams.delete("_rsc");
          req.url = `${u.pathname}${u.search}`;
        }
      }

      // Pages Router uses this response header to interpret middleware data-request
      // preflights and retain the matched route template. Next's router-server sets
      // it for both static and dynamic data routes.
      // N10: requestTargetPathname, not `new URL(target, base)` — a `//…` target would
      // otherwise throw (bare `//`) or be misread as an authority. See routing-common.
      const requestPathname = req.url ? requestTargetPathname(req.url) : "";
      const isPagesDataRequest = requestPathname.startsWith(`${basePath}/_next/data/`);
      if (resolution.kind === "route" && isPagesDataRequest) {
        const publicMatchedPathname = stripBasePath(resolution.matchedPathname, basePath);
        res.setHeader(
          "x-nextjs-matched-path",
          publicMatchedPathname === "/index" ? "/" : publicMatchedPathname,
        );
      }

      // Install writeHead wrapper early to merge resolved headers (from routing/middleware)
      // into ANY response — static assets, handler responses, and 404s (middleware
      // next() headers must reach the response even when no route matches).
      if (
        (resolution.kind === "route" ||
          resolution.kind === "not-found" ||
          resolution.kind === "external-rewrite") &&
        (resolution.resolvedHeaders ||
          (resolution.kind === "route" && resolution.responseStatus !== undefined))
      ) {
        installResolvedResponseHeaders(
          res,
          resolution.resolvedHeaders,
          resolution.kind === "route" ? resolution.responseStatus : undefined,
        );
      }

      // Resolve the handler output id up front (shared by the static fast path
      // decision and the route dispatch below). Prerendered RSC variants
      // (.rsc / segment payloads) have no handler of their own — fall back to
      // the parent page handler, which serves the flight payload based on the
      // rsc request headers.
      let handlerPathname = resolution.kind === "route" ? resolution.matchedPathname : "";
      if (resolution.kind === "route" && !handlerLoader.has(handlerPathname)) {
        const rscParents = rscParentCandidates(handlerPathname, rscConfig);
        const candidates = [
          ...(basePath && handlerPathname === basePath ? [`${basePath}/index`] : []),
          // Pages Router's root function output is keyed as `/index`, while
          // public requests and prerenders use `/`.
          ...(handlerPathname === "/" ? ["/index"] : []),
          ...rscParents,
          // Concrete prerendered RSC/segment paths (e.g.
          // "/static-to-partial-rsc/runtime-prefetch.segments/_tree.segment.rsc")
          // map back via their parent page to the dynamic-route template handler
          // ("/static-to-partial-rsc/[kind]") so partialPrefetching / revalidation
          // recognizes the owning handler instead of serving stale disk segments.
          ...rscParents.flatMap((parent) => templateOutputCandidates(parent, outputIds)),
          // Concrete prerender paths (e.g. "/blog/hello") map back to their
          // dynamic-route template handler ("/blog/[slug]") — ISR regeneration
          // and server actions on prerendered dynamic routes need the function.
          ...templateOutputCandidates(handlerPathname, outputIds),
        ];
        for (const candidate of candidates) {
          if (handlerLoader.has(candidate)) {
            handlerPathname = candidate;
            break;
          }
        }
      }
      const hasHandler = resolution.kind === "route" && handlerLoader.has(handlerPathname);
      const storedKeyForRoute = async (pathname: string): Promise<string> =>
        hasHandler && handlerLoader.storedKey
          ? await handlerLoader.storedKey(handlerPathname, pathname)
          : pathname === "/"
            ? "/index"
            : pathname;
      const readStoredForRoute = async (
        pathname: string,
        ctx: { kind: string; softTags?: string[] },
      ) => {
        if (!platformCache?.readStored) return null;
        return platformCache.readStored(await storedKeyForRoute(pathname), ctx);
      };
      const handlerOutputInfo = hasHandler ? handlerLoader.get(handlerPathname) : undefined;

      // Pages Router marks speculative middleware data requests explicitly. A
      // dynamic page must not run GSSP during that prefetch: Next returns an
      // empty, non-cacheable result with x-middleware-skip so the client will
      // perform the real request on navigation. In adapter/minimal mode the
      // generated entrypoint can classify the rewritten data URL as SSG, so
      // enforce the documented router protocol at the dispatch boundary where
      // the prerender inventory is authoritative.
      if (
        resolution.kind === "route" &&
        isPagesDataRequest &&
        req.headers["x-middleware-prefetch"]
      ) {
        // N12: `x-nextjs-rewrite` carries the PUBLIC page path of the rewrite destination
        // (`next start` parity — see pagesRewriteSignalPath in resolve.ts). Accept the
        // legacy `/_next/data/<buildId>/….json` form too: parse a data URL when it is
        // one, otherwise treat the path itself as the page path — otherwise every
        // prefetch would bail even when the rewrite target IS prerendered.
        const rewrittenTarget = resolution.resolvedHeaders?.get("x-nextjs-rewrite");
        const rewrittenPathname = rewrittenTarget
          ? new URL(rewrittenTarget, "http://localhost").pathname
          : undefined;
        const dataPagePath =
          rewrittenPathname !== undefined
            ? (pagesDataPathToPagePath(rewrittenPathname, basePath, buildIdForData || buildId) ??
              rewrittenPathname)
            : pagesDataPathToPagePath(requestPathname, basePath, buildIdForData || buildId);
        const isPrerendered =
          dataPagePath !== null &&
          staticAssets.some(
            (asset) =>
              asset.prerender &&
              (asset.pathname === dataPagePath ||
                stripBasePath(asset.pathname, basePath) === stripBasePath(dataPagePath, basePath)),
          );
        if (!isPrerendered) {
          res.writeHead(200, {
            "x-middleware-skip": "1",
            "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
            "content-type": "application/json; charset=utf-8",
          });
          res.end("{}");
          return;
        }
      }

      // 1. Serve static assets from the manifest — build assets, public/ files,
      // and prerenders that have NO handler (fully-static pages-router SSG emits
      // no function; the build file is the only source and can never be
      // revalidated). Prerenders WITH a handler always go through it: Next's
      // incremental cache serves hits cheaply and owns all the semantics the
      // manifest file can't (ISR staleness, revalidatePath/Tag — including from
      // after(), draft mode, PPR resume). Non-GET/HEAD methods also fall
      // through — server actions POST to the page's own pathname.
      let dispatchStaticAsset: (typeof staticAssets)[number] | undefined;
      let routedPathnameCandidates: string[] = [];
      if (resolution.kind === "route") {
        const mp = resolution.matchedPathname;
        routedPathnameCandidates = manifestPathnameCandidates(mp);
        const isRSC = req.headers[rscConfig?.header ?? "rsc"] === "1";
        const rawUserAgent = req.headers["user-agent"];
        const userAgent = Array.isArray(rawUserAgent) ? rawUserAgent[0] : rawUserAgent;
        const isHtmlLimitedBot = !shouldServeStreamingMetadata(userAgent, htmlLimitedBotsRe);
        const staticAsset = staticAssetIndex.findRoute(routedPathnameCandidates, basePath, isRSC);
        dispatchStaticAsset = staticAsset;
        const isReadMethod = req.method === "GET" || req.method === "HEAD";
        // N38 (SECURITY): a VERIFIED credential, not a cookie-name substring. This gate used to be
        // `(req.headers.cookie ?? "").includes("__prerender_bypass=")`, so any client — including
        // one sending `Cookie: not__prerender_bypass=x` — disabled the seed/shell fast paths and
        // forced a full render on every request (cheap CPU amplification, plus a way to keep a
        // shared-cache seed from ever being used). isVerifiedPreviewRequest implements upstream's
        // actual scheme: a constant-time match against this build's random previewModeId, for the
        // bypass cookie AND the on-demand-revalidate header, and never honored when the build
        // produced no preview identity.
        const isPreviewRequest = isVerifiedPreviewRequest(req);
        // Handler-less prerenders (pages SSG emits no function) are served from
        // the manifest file for GET/HEAD only. A POST to a fully-static page 405s
        // below — that IS upstream behavior: `next start` answers non-GET/HEAD on a
        // static Pages prerender with 405 + `Allow: GET, HEAD` (verified against the
        // Next 16.2 renderToResponse path; the "upstream serves SSG on POST too" note
        // that used to live here was wrong). The serve itself stays restricted to
        // this pool's own routes; a wrong-pool guess must fall through so proxyToPool
        // can recover (PPR shells especially must not be served incomplete by a
        // non-owning pool). Build assets and public/ files stay GET/HEAD-only too:
        // upstream 404s writes to them.
        const seedTags = nextCacheTags(staticAsset?.headers);
        const seedAgeExpired =
          !!checkShellStale && taggedSeedAgeExpired(seedTags, builtAtMs, Date.now());
        const serveHandlerlessPrerender =
          staticAsset?.prerender && !hasHandler && resolution.pool === poolName && !seedAgeExpired;
        // A concrete non-PPR prerender under a dynamic template is the initial response-cache
        // seed. Serve it while its build-time revalidate window is fresh; after expiry (or shared
        // tag invalidation), the handler regenerates and onCacheEntryV2 owns later completed
        // entries. PPR artifacts still require shell + resume and never take this path.
        const seedRevalidate = staticAsset?.revalidate;
        const seedWithinRevalidateWindow =
          seedRevalidate === false ||
          (typeof seedRevalidate === "number" &&
            seedRevalidate > 0 &&
            Date.now() - deployedAt < seedRevalidate * 1000);
        let seedTagsStale = seedAgeExpired;
        if (
          !seedTagsStale &&
          seedWithinRevalidateWindow &&
          checkShellStale &&
          seedTags.length > 0
        ) {
          await prepareUseCacheOnce();
          seedTagsStale = await checkShellStale(seedTags);
        }
        const serveConcretePrerenderSeed =
          isReadMethod &&
          !isPagesDataRequest &&
          !isPreviewRequest &&
          !!staticAsset?.prerender &&
          seedWithinRevalidateWindow &&
          !seedTagsStale &&
          !staticAsset.ppr &&
          !(
            isHtmlLimitedBot &&
            !isRSC &&
            hasHandler &&
            hasDeferredPreludeMetadata(staticAsset.headers)
          ) &&
          // In NEXT_ENABLE_ADAPTER's no-Valkey harness, let the generated entrypoint load this
          // build seed into Next's filesystem incremental cache. That supported cache owns later
          // revalidatePath/updateTag transitions and reports the real x-nextjs-cache status. The
          // gate is unreachable in production, where Valkey owns the same lifecycle.
          !(emulatePlatformCache && hasHandler) &&
          // Static pages (handlerPathname === mp) serve their seed too. This used to be
          // restricted to concrete instances under a dynamic template, with the static-page
          // half waved at as "Valkey owns the same lifecycle" — it does not: minimal-mode
          // entrypoints never consult the incremental cache for the response, so a static
          // page's first request (and, before the incrementalCacheShared rungs above, EVERY
          // request) rendered instead of serving the artifact `next start` would have served.
          resolution.pool === poolName;
        // Pages Router fallback:true emits a build-time HTML shell under the dynamic route
        // template. A first document request for a path outside getStaticPaths must receive that
        // shell; its subsequent /_next/data request invokes the handler and materializes the
        // concrete result in the platform cache. Minimal-mode entrypoints deliberately block-render
        // instead, so serving this emitted artifact is the adapter's documented fallback role.
        // Keep PPR out of this branch: PPR shells use postponed state and the resume protocol below.
        const servePagesDynamicFallbackShell =
          // Emulate mode models "one platform-cache miss per URL" with a process-local
          // marker; PRODUCTION serves the skeleton whenever the shared platform cache is
          // wired — a materialized entry supersedes it in the serve block below
          // (fallback-route-params: a blocking render put resolved params in the
          // skeleton's __NEXT_DATA__.query where `next start` serves the build skeleton
          // with query {} and lets the client's data fetch materialize the page).
          (emulatePlatformCache
            ? !servedFallbackShells.has(requestPathname)
            : !!platformCache?.readStored) &&
          isReadMethod &&
          !isPagesDataRequest &&
          !isPreviewRequest &&
          !FALLBACK_BLOCKING_BOT_UA_RE.test(req.headers["user-agent"] ?? "") &&
          !!staticAsset?.prerender &&
          !staticAsset.ppr &&
          !seedAgeExpired &&
          /\[[^/]+\]/.test(staticAsset.pathname) &&
          handlerPathname === mp &&
          resolution.pool === poolName;
        // Segment-prefetch outputs are independent build-time cache entries, not executable
        // handlers. `handlerPathname` deliberately maps them back to the parent page so dynamic
        // RSC requests can run, but a segment-prefetch request must still read its exact seeded
        // entry. Sending it to the parent with a document postponed token makes the app-page
        // entrypoint reject the request (404) and loses the Resume Data Cache payload.
        const isRscPrerenderVariant =
          isReadMethod &&
          isRSC &&
          !isPreviewRequest &&
          !!staticAsset?.prerender &&
          handlerPathname !== mp &&
          resolution.pool === poolName;
        const serveRscPrerenderVariant = isRscPrerenderVariant && !seedAgeExpired;
        // Next specializes partial prefetches and unresolved root params on
        // demand. A generic /[lang]/... segment cannot stand in for /fr/...
        // Honor a current materialized segment below, but never replay the
        // original fallback indefinitely or race Next with a second fill.
        const nextOwnsVariant =
          isRscPrerenderVariant &&
          hasHandler &&
          (entrypointOwnsPprShell || incrementalCacheShared) &&
          (partialPrefetching ||
            rscParentCandidates(mp, rscConfig).some((parent) => pprRootParamRoutes.has(parent)));
        const serveStaticFile = staticAsset && !staticAsset.prerender && isReadMethod;

        // Pages Router prerenders cannot own Server Actions. Reject writes from the adapter's
        // build metadata instead of relying on x-nextjs-cache: generated direct Pages entrypoints
        // do not consistently expose that internal response header. App prerenders still invoke
        // their handler so Server Actions remain supported.
        if (
          staticAsset?.prerender &&
          !isReadMethod &&
          (!hasHandler || handlerOutputInfo?.type === "PAGES")
        ) {
          res.writeHead(405, { allow: "GET, HEAD" });
          res.end();
          return;
        }

        // #42 (partial-fallback-shell-upgrade): production fires the SAME fill as the E2E
        // stand-in whenever the shared classic handler is registered — the detached
        // non-minimal document render drives Next's own fallback-upgrade scheduling
        // (app-page-runtime.ts:1276-1330, gated !isMinimalMode), whose writes land in
        // Valkey via the registered handler. Without this, segment prefetches are served
        // entirely from the build seed and NOTHING ever triggers the upgrade (the one
        // upstream trigger lives in the entrypoint, which seed serving never invokes).
        // Deduped per URL by a cooldown: prefetch traffic is per-navigation hot-path and
        // must not fan out one document render per prefetch — one attempt per URL per
        // window is enough (the upgrade is idempotent; Next's own gates make a no-op of
        // routes with nothing left to specialize).
        const productionOwnsShellFill = incrementalCacheShared && !!platformCache;
        if (
          !nextOwnsVariant &&
          (entrypointOwnsPprShell ||
            (productionOwnsShellFill && shellFillCooldownAllows(req.url ?? "/"))) &&
          serveRscPrerenderVariant &&
          typeof req.headers["next-router-segment-prefetch"] === "string"
        ) {
          // Next's deploy E2E has no Cloud CDN/Valkey platform layer. A real platform serves this
          // seeded segment immediately, then fills the more-specific route shell in its durable
          // middle cache. Reproduce only that missing orchestration here: keep the fast seeded
          // response, and run a document render whose output is discarded while Next writes the
          // upgraded shell — to its filesystem cache under the E2E stand-in, to Valkey through
          // the registered classic handler in production.
          const backgroundHeaders = { ...req.headers };
          delete backgroundHeaders.rsc;
          delete backgroundHeaders["next-router-prefetch"];
          delete backgroundHeaders["next-router-segment-prefetch"];
          const backgroundReq = {
            method: "GET",
            url: req.url,
            headers: backgroundHeaders,
          } as IncomingMessage;
          void runPreparedUseCache(async () => {
            const handler = await handlerLoader.load(handlerPathname);
            await localHandlerInvoker({
              handler,
              req: backgroundReq,
              res,
              matchedPathname: handlerPathname,
              routeMatches: resolution.routeMatches,
              bufferedBody: undefined,
              discardResponse: true,
              render404: render404Prepared,
              renderError: renderErrorPrepared,
              handlerTimeoutMs: requestHeadTimeoutMs,
              ...(remainingExecutionMs !== undefined
                ? { executionTimeoutMs: remainingExecutionMs }
                : {}),
              ...(revalidate ? { revalidate } : {}),
            });
          }).catch((error) => {
            console.error("[pool-server] background PPR shell fill failed:", error);
          });
        }

        // Track when a soft-stale STORED entry was observed for a handler-backed route so we
        // bypass BOTH the stored direct serve AND the static-asset build seed / fallback skeleton
        // below, routing cleanly to the live handler for SWR regeneration.
        let bypassSeedForStaleRegen = false;

        // A STORED platform-cache entry (written by an on-demand revalidation after deploy)
        // supersedes the build seed for document serves — the seed is the cold-start answer
        // only. Measured: revalidate-reason's res.revalidate() rendered 'on-demand' and
        // persisted the fresh page, but the seed rung kept serving the build artifact.
        // Keep serving fresh runtime-stored documents even after `seedAgeExpired` withholds
        // the baked build seed, while preserving Draft Mode bypass and pool-ownership guards.
        const canServeStoredDocument =
          serveConcretePrerenderSeed ||
          serveHandlerlessPrerender ||
          (seedAgeExpired &&
            !isPreviewRequest &&
            !(emulatePlatformCache && hasHandler) &&
            resolution.pool === poolName);
        if (
          staticAsset?.prerender &&
          !staticAsset.ppr &&
          canServeStoredDocument &&
          platformCache?.readStored &&
          isReadMethod &&
          !isPagesDataRequest &&
          !isRSC
        ) {
          // Same key contract as the PPR ladder: Next writes under the resolved invocation
          // pathname (rewrite destination), so read under it too — never the public URL.
          const storedConcrete = manifestPathname(
            requestTargetPathname(resolution.invokePath ?? req.url ?? "/"),
          );
          const stored = await readStoredForRoute(storedConcrete, { kind: "APP_PAGE" }).catch(
            () => null,
          );
          const sv = stored?.value as
            | { kind?: string; html?: unknown; headers?: Record<string, string>; status?: number }
            | undefined;
          if (
            (stored?.isStale === true && hasHandler) ||
            (isHtmlLimitedBot && hasHandler && hasDeferredPreludeMetadata(sv?.headers))
          ) {
            // Stale stored entry (or one with deferred streaming metadata requested by an
            // HTML-limited bot) with a live handler: bypass direct-serve + seed so Next's
            // handler runs SWR regeneration / blocking metadata render. Handlerless prerenders
            // have no handler and keep serving the stored entry.
            bypassSeedForStaleRegen = true;
          } else if (
            (sv?.kind === "PAGES" || sv?.kind === "APP_PAGE") &&
            sv.html !== undefined &&
            sv.html !== null
          ) {
            const body = Buffer.isBuffer(sv.html) ? sv.html : Buffer.from(String(sv.html));
            sendDirectBody(
              req,
              res,
              sv.status ?? 200,
              {
                "content-type": "text/html; charset=utf-8",
                ...storedDocumentHeaders(sv.headers),
              },
              body,
            );
            return;
          }
        }

        // A STORED materialized entry supersedes the seeded SEGMENT files too (rdc run 12,
        // 2026-08-04): the fast path below serves segment prefetches straight from the
        // BUILD file, so once the stored-supersedes-seed rung existed only for documents
        // (below), a regenerated page kept serving build-era segment bytes to every
        // prefetch forever. The materialized entry's segmentData is the CURRENT content —
        // exactly how `next start`'s fs-cache read keeps segment prefetches consistent
        // with regenerated documents. Missing/absent stored entry (or a stored entry
        // without this segment) falls through to the seeded file unchanged.
        if (
          !nextOwnsVariant &&
          isRscPrerenderVariant &&
          staticAsset &&
          incrementalCacheShared &&
          platformCache?.readStored &&
          typeof req.headers["next-router-segment-prefetch"] === "string"
        ) {
          const segDirSuffix = rscConfig?.prefetchSegmentDirSuffix ?? ".segments";
          const segIdx = staticAsset.pathname.indexOf(`${segDirSuffix}/`);
          if (segIdx > 0) {
            const pageKey = staticAsset.pathname.slice(0, segIdx);
            const storedSeg = await readStoredForRoute(pageKey === "/index" ? "/" : pageKey, {
              kind: "APP_PAGE",
            }).catch(() => null);
            const sv = storedSeg?.value as
              | { kind?: string; segmentData?: Map<string, unknown> }
              | undefined;
            const segPath = req.headers["next-router-segment-prefetch"];
            if (storedSeg?.isStale === true && hasHandler) {
              bypassSeedForStaleRegen = true;
            } else if (
              sv?.kind === "APP_PAGE" &&
              sv.segmentData instanceof Map &&
              sv.segmentData.has(segPath)
            ) {
              const seg = sv.segmentData.get(segPath) as Buffer | string;
              const body = Buffer.isBuffer(seg) ? seg : Buffer.from(String(seg));
              sendDirectBody(
                req,
                res,
                200,
                {
                  "content-type": "text/x-component",
                  "cache-control": "no-store",
                  vary: RSC_VARY_HEADER,
                  // The Segment Cache selects its tree-prefetch decoder from this header.
                  // Omitting it makes a valid `/_tree` payload look like legacy Flight data, so
                  // the client rejects the tree and never requests its child segments.
                  "x-nextjs-postponed": "2",
                  "x-nextjs-prerender": "1",
                  ...(process.env.NEXT_DEPLOYMENT_ID
                    ? { "x-nextjs-deployment-id": process.env.NEXT_DEPLOYMENT_ID }
                    : {}),
                },
                body,
              );
              return;
            }
          }
        }

        if (
          !bypassSeedForStaleRegen &&
          !nextOwnsVariant &&
          staticAsset &&
          (serveStaticFile ||
            serveHandlerlessPrerender ||
            serveConcretePrerenderSeed ||
            servePagesDynamicFallbackShell ||
            serveRscPrerenderVariant)
        ) {
          const fullPath = path.resolve(process.cwd(), staticAsset.filePath);
          let fallbackStaleBypass = false;
          if (existsSync(fullPath)) {
            if (servePagesDynamicFallbackShell && emulatePlatformCache) {
              // NEXT_ENABLE_ADAPTER's deploy harness has no Valkey. Model one platform cache miss
              // per concrete URL; after the data request materializes the page, later documents
              // invoke Next's filesystem-cache stand-in.
              if (servedFallbackShells.size >= MAX_SERVED_FALLBACK_SHELLS) {
                const oldest = servedFallbackShells.values().next().value;
                if (oldest !== undefined) servedFallbackShells.delete(oldest);
              }
              servedFallbackShells.add(requestPathname);
            }
            if (servePagesDynamicFallbackShell && !emulatePlatformCache) {
              // Production: the client's /_next/data fetch materializes the page through the
              // non-minimal data render (measured: `inc:/second` written by exactly that);
              // once it exists the STORED page supersedes the skeleton — without this rung
              // documents would serve the skeleton forever.
              const fallbackConcrete = manifestPathname(
                requestTargetPathname(resolution.invokePath ?? req.url ?? "/"),
              );
              const stored = await readStoredForRoute(fallbackConcrete, {
                kind: "PAGES",
              }).catch(() => null);
              const sv = stored?.value as
                | {
                    kind?: string;
                    html?: unknown;
                    headers?: Record<string, string>;
                    status?: number;
                  }
                | undefined;
              if (stored?.isStale === true) {
                // Stale materialized Pages fallback: bypass both stored serve and the build
                // skeleton so the live handler runs SWR regeneration.
                fallbackStaleBypass = true;
              } else if ((sv?.kind === "PAGES" || sv?.kind === "APP_PAGE") && sv.html != null) {
                const body = Buffer.isBuffer(sv.html) ? sv.html : Buffer.from(String(sv.html));
                sendDirectBody(
                  req,
                  res,
                  sv.status ?? 200,
                  {
                    "content-type": "text/html; charset=utf-8",
                    ...storedDocumentHeaders(sv.headers),
                  },
                  body,
                );
                return;
              }
            }
          }
          if (!fallbackStaleBypass && existsSync(fullPath)) {
            const staticStat = statSync(fullPath);
            const assetHeaders = staticAsset.headers;
            const headers: Record<string, string | string[]> = {
              "cache-control": staticAsset.cacheControl,
              // Derive the type from the file being served, not the public
              // route: a prerendered page's pathname is extensionless (e.g.
              // "/" or "/index"), which getContentType maps to octet-stream —
              // so the browser downloads the HTML instead of rendering it.
              // The filePath (".next/server/pages/index.html") carries the
              // real extension. assetHeaders still overrides when present.
              "content-type": getStaticAssetContentType(staticAsset.filePath, staticAsset.pathname),
            };
            if (assetHeaders) {
              // Build-time manifest headers preserve original casing (e.g. `Cache-Control`,
              // `Content-Type`, `Content-Length`). Merging case-sensitively leaves both default
              // lowercase and manifest mixed-case keys in `headers`, emitting duplicate wire
              // headers (and `Parse Error: Duplicate Content-Length` on HTTP/1.1 clients).
              for (const [name, value] of Object.entries(assetHeaders)) {
                deleteHeaderCaseInsensitive(headers, name);
                headers[name.toLowerCase()] = value;
              }
            }
            // Use the CONFIGURED RSC negotiation header (usually "rsc") — the isRSC
            // check at the top of this section already does; hardcoding "rsc" here
            // would skip Vary augmentation for apps with a custom RSC header name.
            const rscRequestHeader = rscConfig?.header ?? "rsc";
            if (req.headers[rscRequestHeader] === "1") {
              const varyKey = Object.keys(headers).find((name) => name.toLowerCase() === "vary");
              const existingVary = varyKey ? headers[varyKey] : undefined;
              const varyTokens = new Set(
                (Array.isArray(existingVary) ? existingVary : [existingVary ?? ""])
                  .flatMap((value) => value.split(","))
                  .map((value) => value.trim().toLowerCase())
                  .filter(Boolean),
              );
              // Even a Pages prerender must vary from the App Router's RSC negotiation request.
              // Next's router-server normally adds these fields above static serving; a direct
              // adapter entrypoint has no such layer, so lock the protocol at this boundary.
              for (const token of [
                rscRequestHeader,
                "next-router-state-tree",
                "next-router-prefetch",
                "next-router-segment-prefetch",
              ]) {
                varyTokens.add(token);
              }
              if (varyKey && varyKey !== "vary") delete headers[varyKey];
              headers.vary = [...varyTokens].join(", ");
            }
            const effectiveStaticStatus = resolution.responseStatus ?? staticAsset.status ?? 200;
            const effectiveStaticCacheControl =
              resolution.resolvedHeaders?.get("cache-control") ??
              String(headers["cache-control"] ?? staticAsset.cacheControl);
            // Resolution and response-header wrappers are already installed. Hand off only
            // immutable 200 build-file bytes, before Node reads/hashes them. Non-200 static
            // rewrites (e.g. middleware rewrite with status 403/410) must NOT hand off to the
            // middle-cache sidecar because sidecar handoff forces 200. Prerenders keep their
            // ISR/PPR invalidation path and never enter this cache.
            if (serveStaticFile && effectiveStaticStatus === 200) {
              deleteHeaderCaseInsensitive(headers, "x-next-cache-tags");
              Object.assign(headers, cdnCacheTag(effectiveStaticCacheControl, buildId));
              if (handOffStaticAsset(req, res, staticAsset, headers)) return;
            }
            // Next's generated service-worker chunks are deliberately mutable and revalidated.
            // Static files bypass the Next server in this adapter, so the adapter must supply the
            // validator that Next's normal static-file server would have emitted. App-provided
            // ETags still win when an output explicitly owns one.
            const manifestEtagKey = Object.keys(headers).find(
              (name) => name.toLowerCase() === "etag",
            );
            const ownedEtag =
              resolution.resolvedHeaders?.get("etag") ??
              (manifestEtagKey ? headers[manifestEtagKey] : undefined);
            // S41 (AVAILABILITY). Manifest-backed assets used to be synchronously read into a
            // Buffer before this validator was computed — even for a matching If-None-Match.
            // Hash once through a bounded async stream when the build did not supply an ETag,
            // then decide 304/HEAD before allocating or opening the response body.
            const etag =
              ownedEtag === null || ownedEtag === undefined
                ? await staticAssetEtagForFileAsync(fullPath, staticStat)
                : String(ownedEtag);
            if (manifestEtagKey && manifestEtagKey !== "etag") delete headers[manifestEtagKey];
            if (etag !== null) headers.etag = etag;
            if (staticAsset.prerender) {
              // Next's generated entrypoint emits origin-cache directives (s-maxage/SWR) because
              // it normally owns ISR. In this adapter Valkey is the mutable ISR/PPR cache; Cloud
              // CDN must revalidate prerendered HTML rather than retaining a stale copy after a
              // Valkey regeneration. Apply the same client-facing policy as writeInnerResponse()
              // to build-time seeds and fallback shells, which bypass the entrypoint entirely.
              // This is production behavior, not an E2E-only environment-variable exception.
              applyPrerenderPolicy(headers);
            }
            // Manifest headers preserve build-time casing (e.g. `X-Next-Cache-Tags`,
            // `Cache-Tag`) — a literal lowercase delete leaks the internal header to
            // clients whenever the build cased it differently.
            deleteHeaderCaseInsensitive(headers, "x-next-cache-tags");
            const segmentPrefetchHeaderName =
              rscConfig?.prefetchSegmentHeader ?? "next-router-segment-prefetch";
            if (serveRscPrerenderVariant || Boolean(req.headers[segmentPrefetchHeaderName])) {
              deleteHeaderCaseInsensitive(headers, "x-next-prelude-metadata");
            }
            // Stamp the CDN cache tag from the EFFECTIVE cache-control (reconciled with
            // resolvedHeaders for static files, or PRERENDER_DEPLOY_CACHE_CONTROL for prerenders),
            // and apply it last so it can't itself be overridden.
            Object.assign(
              headers,
              cdnCacheTag(
                staticAsset.prerender
                  ? PRERENDER_DEPLOY_CACHE_CONTROL
                  : effectiveStaticCacheControl,
                buildId,
              ),
            );
            if (
              effectiveStaticStatus === 200 &&
              etag !== null &&
              ifNoneMatchMatches(req.headers["if-none-match"], etag)
            ) {
              res.writeHead(304, headers);
              res.end();
              return;
            }
            // N31: REQUIRED for HEAD — Node marks a HEAD response body-less and then emits NEITHER
            // Content-Length NOR Transfer-Encoding, so HEAD reported no size where `next start`
            // sends the real one (measured). Third instance of the bug sendImageResponse already
            // documents. Stamped after the manifest headers so it always describes these bytes.
            deleteHeaderCaseInsensitive(headers, "content-length");
            headers["content-length"] = String(staticStat.size);
            // A stored (build) entry answered this key — that is HIT by the platform contract
            // above (and what `next start` reports for a prerendered page: its filesystem
            // cache reads the build output). Only for the seed path: plain static files and
            // fallback shells keep their existing header surface.
            if (serveConcretePrerenderSeed) headers["x-vercel-cache"] = "HIT";
            res.writeHead(effectiveStaticStatus, headers);
            if (req.method === "HEAD") {
              res.end();
              return;
            }
            if (staticStat.size > STATIC_STREAM_THRESHOLD_BYTES) {
              pipeline(createReadStream(fullPath), res, () => undefined);
              return;
            }
            const content = readFileSync(fullPath);
            res.end(content);
            return;
          }
        }
      }

      switch (resolution.kind) {
        case "error": {
          res.writeHead(resolution.status, { "content-type": "text/plain; charset=utf-8" });
          res.end(resolution.status >= 500 ? "Internal Server Error" : "Bad Request");
          return;
        }

        case "redirect": {
          // Middleware/rule redirects can carry additional response headers
          // (e.g. NextResponse.redirect(url, { headers })) — forward them.
          const headers: Record<string, string | string[]> = resolution.resolvedHeaders
            ? webHeadersToNodeHeaders(resolution.resolvedHeaders)
            : {};
          delete headers["content-length"];
          const location = resolution.resolvedHeaders?.has("location")
            ? middlewareRedirectLocation(req, resolution.url)
            : resolution.url.toString();
          // N15: no RSC special-case — `next start` answers RSC redirects with the real 3xx and
          // the App Router flight client follows it (fetch-server-response.ts reads
          // response.redirected). `x-nextjs-redirect` is a PAGES-router protocol (written under
          // isNextDataRequest, read by shared/lib/router/router.ts); emitting it for App Router
          // stranded the flight client, which then fell back to a document load.
          headers["location"] = location;
          if (resolution.status === 308) {
            // webHeadersToNodeHeaders emits lowercase `refresh`; delete case-insensitively before
            // stamping `Refresh` so Node never writes two refresh headers on the wire.
            deleteHeaderCaseInsensitive(headers, "refresh");
            headers["Refresh"] = `0;url=${location}`;
          }
          res.writeHead(resolution.status, headers);
          res.end(req.method === "HEAD" ? undefined : location);
          return;
        }

        case "middleware-response": {
          await writeWebResponseToNode(res, resolution.response, undefined, req.method);
          return;
        }

        case "external-rewrite": {
          // Proxy the request to the external URL (middleware rewrite / next.config.js rewrite)
          applyMiddlewareRequestHeaders(req, resolution.middlewareRequestHeaders);
          return proxyExternalRewrite(req, res, resolution.url, {
            externalRewritePolicy: options.externalRewritePolicy,
            proxyTimeoutMs,
          });
        }

        case "not-found": {
          // Render the app's custom 404 (App Router /_not-found or Pages Router /404), else plain text.
          const bufferedBody = bufferedActionBody(req);
          await serveNotFound(
            handlerLoader,
            localHandlerInvoker,
            staticAssets,
            req,
            res,
            bufferedBody,
            basePath,
            notFoundIsPrerendered,
            distDir,
            runPreparedUseCache,
            { edgeRouteRunner, requestHeadTimeoutMs, executionDeadlineAt },
          );
          return;
        }

        case "route": {
          // fallback: false / dynamicParams: false — a path matching a strict
          // dynamic route but not in the prerendered set 404s (as `next start`
          // does). Skipped only for VERIFIED preview/revalidate requests, which
          // legitimately render non-generated paths on demand. A bare
          // `x-prerender-revalidate` header or a forged `__prerender_bypass`
          // cookie must NOT skip the 404 — that would let any client force
          // renders (which then land in the shared cache) of paths the app
          // declared must 404. See isVerifiedPreviewRequest for the upstream
          // credential scheme this mirrors.
          if (strictDynamicRoutes.length > 0) {
            const reqPath = requestTargetPathname(resolution.invokePath || req.url || "/");
            const dataPrefix = `${basePath}/_next/data/${buildIdForData}/`;
            const encodedPagePath = reqPath.startsWith(dataPrefix)
              ? "/" + reqPath.slice(dataPrefix.length).replace(/\.json$/, "")
              : stripBasePath(reqPath, basePath);
            let pagePath = decodeNextPathname(encodedPagePath);
            // i18n requests arrive locale-prefixed (/en/blog/x — including data URLs
            // converted above), while the strict-route regexes and prerendered set are
            // unprefixed. Strip the prefix so a locale-prefixed request for a
            // non-generated path still hits the fallback:false 404 instead of sailing
            // past the regex and rendering a path the app declared must not exist.
            if (i18nLocales.length > 0) {
              const firstSegment = pagePath.split("/", 2)[1]?.toLowerCase();
              if (firstSegment && i18nLocales.some((l) => l.toLowerCase() === firstSegment)) {
                pagePath = pagePath.slice(firstSegment.length + 1) || "/";
              }
            }
            // Next forwards retained actions to the literal worker template (not
            // a concrete generated page). Only a local POST to this build's
            // declared worker is an action invocation. Normal route admission
            // still applies to every concrete path and to client requests.
            const workerPath = pagePath.replace(/\/$/, "");
            const action = req.headers["next-action"];
            const peer = req.socket?.remoteAddress;
            const workerPost =
              req.method === "POST" &&
              req.headers["x-action-forwarded"] === "1" &&
              (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") &&
              typeof action === "string" &&
              pagePath.includes("[") &&
              workerPath === stripBasePath(handlerPathname, basePath).replace(/\/$/, "") &&
              actionWorkers?.get(action)?.has(workerPath);
            const isBypass = isVerifiedPreviewRequest(req) || workerPost;
            if (
              !isBypass &&
              // N11: with `trailingSlash: true` the request path carries a slash while
              // prerender-manifest routes are keyed WITHOUT one — comparing the raw path
              // made every fallback:false prerender 404 (upstream normalizes the slash
              // before this membership test). Reached whenever the concrete seed isn't
              // served, i.e. the harness always AND production once a revalidate window
              // expires, so this was a live 404 for trailingSlash+fallback:false apps.
              !trailingSlashVariants(pagePath).some((variant) => prerenderedPaths.has(variant)) &&
              // Next can reject a closed matcher and select a less specific dynamic
              // route. Only the selected template controls admission in that case.
              strictDynamicRoutes.some((r) => {
                if (!r.pageRegex.test(pagePath)) return false;
                const selected = stripBasePath(
                  rscParentCandidates(resolution.matchedPathname, rscConfig)[0] ??
                    resolution.matchedPathname,
                  basePath,
                );
                return (
                  !r.template ||
                  selected === r.template ||
                  !templateOutputCandidates(pagePath, [selected]).length
                );
              })
            ) {
              await serveNotFound(
                handlerLoader,
                localHandlerInvoker,
                staticAssets,
                req,
                res,
                undefined,
                basePath,
                notFoundIsPrerendered,
                distDir,
                runPreparedUseCache,
                { edgeRouteRunner, requestHeadTimeoutMs, executionDeadlineAt },
              );
              return;
            }
          }

          // Apply middleware's final request-header set as a replacement, not a merge.
          // responseToMiddlewareResult processes x-middleware-set-cookie,
          // x-middleware-override-headers, and x-middleware-request-* headers.
          // The override list is authoritative: a listed header with no corresponding
          // x-middleware-request-* value means deletion. Merging would resurrect it.
          applyMiddlewareRequestHeaders(req, resolution.middlewareRequestHeaders);
          preserveServerActionAuthority(req);

          // Pool ownership is authoritative. A broad local dynamic template can match the
          // same concrete pathname as an exact route assigned elsewhere (for example an App
          // `/[locale]` beside a Pages `/legacy`). Serving merely because this image has that
          // template runs the wrong router and can feed a Pages cache entry to an App handler.
          // Shared static files have already returned through the fast path above; every
          // remaining foreign execution must go to its assigned pool.
          if (resolution.pool !== poolName) {
            return proxyToPool(
              req,
              res,
              resolution,
              releaseName,
              buildId,
              internalSecret,
              requestHeadTimeoutMs,
              executionDeadlineAt,
              proofHeaderNames,
            );
          }

          // If no handler exists for this output, fall through to 404
          if (!handlerLoader.has(handlerPathname)) {
            if (!handlerLoader.has("/_not-found") && !handlerLoader.has("/404")) {
              // Pathname only, never req.url — the raw query string routinely carries
              // tokens and signed parameters (server.ts's request log follows the same
              // rule), and this line fires on attacker-inducible 404s.
              console.log(
                `[dispatch] 404: no handler for matchedPathname="${handlerPathname}" url="${requestTargetPathname(req.url ?? "/")}"`,
              );
            }
            const bufferedBody = bufferedActionBody(req);
            await serveNotFound(
              handlerLoader,
              localHandlerInvoker,
              staticAssets,
              req,
              res,
              bufferedBody,
              basePath,
              notFoundIsPrerendered,
              distDir,
              runPreparedUseCache,
              { edgeRouteRunner, requestHeadTimeoutMs, executionDeadlineAt },
            );
            return;
          }

          // Edge runtime routes: use the edge sandbox instead of the loopback HTTP server
          const outputInfo = handlerOutputInfo;
          if (edgeRouteRunner && outputInfo?.runtime === "edge") {
            const headerObj: Record<string, string> = {};
            for (const [key, value] of Object.entries(req.headers)) {
              if (typeof value === "string") headerObj[key] = value;
              else if (Array.isArray(value)) headerObj[key] = value.join(", ");
            }
            // Edge Pages/API entrypoints observe the public request pathname,
            // even after a rewrite, but receive the rewrite-added query. Do
            // not replace req.url with the internal invocation target.
            const fullUrl = parseRequestUrl(req.url ?? "/", req.headers.host);
            const edgeProto = requestProtocol(req);
            if (edgeProto !== "http") fullUrl.protocol = `${edgeProto}:`;
            if (resolution.invocationQuery) {
              for (const [key, value] of Object.entries(resolution.invocationQuery)) {
                fullUrl.searchParams.delete(key);
                for (const item of Array.isArray(value) ? value : [value]) {
                  fullUrl.searchParams.append(key, item);
                }
              }
            }
            const declaredParams = new Set<string>();
            for (const match of handlerPathname.matchAll(
              /\[\[?\.\.\.([^\]]+)\]\]?|\[([^\]]+)\]/g,
            )) {
              const paramName = match[1] ?? match[2];
              if (paramName) declaredParams.add(paramName);
            }
            const extractedEdgeParams =
              extractRouteParams(
                handlerPathname,
                resolution.routeMatches,
                resolution.invokePath ?? fullUrl.pathname,
              ) ?? {};
            const edgeRouteParams: Record<string, string | string[]> = {};
            const edgeRouteQueryParams: Record<string, string> = {};
            for (const key of declaredParams) {
              const internalKey = `nxtP${key}`;
              const routedValue =
                resolution.routeMatches?.[key] ?? resolution.routeMatches?.[internalKey];
              const value = extractedEdgeParams[key];
              if (value !== undefined) {
                edgeRouteParams[key] = value;
                // @next/routing uses nxtP<name> as the transport key. The
                // Edge entrypoints consume this transport key: Pages exposes it
                // as query.<name>, while EdgeRouteModuleWrapper reconstructs
                // App Route params from the URL search params.
                edgeRouteQueryParams[internalKey] =
                  routedValue ?? (Array.isArray(value) ? value.join("/") : value);
              }
            }
            // NextNodeServer.runEdgeFunction merges dynamic params into the
            // request URL query for Pages Router edge functions as well as
            // passing page.params. Pages getServerSideProps/API handlers build
            // `ctx.query` from that URL; page.params alone only populates
            // `ctx.params`. Edge App Routes also require the internal nxtP keys
            // because EdgeRouteModuleWrapper derives params from searchParams.
            // App Pages remain excluded: rewrite params can change their RSC
            // payload and their entrypoint consumes page.params directly.
            if (
              (outputInfo.type === "PAGES" ||
                outputInfo.type === "PAGES_API" ||
                outputInfo.type === "APP_ROUTE") &&
              Object.keys(edgeRouteQueryParams).length > 0
            ) {
              for (const [key, value] of Object.entries(edgeRouteQueryParams)) {
                fullUrl.searchParams.set(key, value);
              }
            }
            const filePath = path.resolve(process.cwd(), outputInfo.filePath);
            // Edge handlers use ctx.waitUntil for stale-while-revalidate and
            // other background cache work. Keep those promises observed but do
            // not await them before streaming the response. This is the same
            // lifecycle boundary NextNodeServer supplies to sandbox.run.
            const waitUntil = (waitable: Promise<unknown>): void => {
              void Promise.resolve(waitable).catch((error) => {
                console.error(`Edge background work failed for ${handlerPathname}:`, error);
              });
            };
            let executionTimer: ReturnType<typeof setTimeout> | undefined;
            const executionExceeded =
              remainingExecutionMs !== undefined
                ? new Promise<never>((_resolve, reject) => {
                    executionTimer = setTimeout(
                      () =>
                        reject(
                          new DeadlineExceededError(
                            `edge route ${handlerPathname} exceeded maxDuration`,
                          ),
                        ),
                      remainingExecutionMs,
                    );
                    executionTimer.unref?.();
                  })
                : undefined;
            const withinExecution = <T>(promise: Promise<T>): Promise<T> =>
              executionExceeded ? Promise.race([promise, executionExceeded]) : promise;
            try {
              let headTimer: ReturnType<typeof setTimeout> | undefined;
              const responseHeadExceeded = new Promise<never>((_resolve, reject) => {
                headTimer = setTimeout(
                  () =>
                    reject(
                      new DeadlineExceededError(
                        `edge route ${handlerPathname} exceeded its response-head deadline`,
                      ),
                    ),
                  requestHeadTimeoutMs,
                );
                headTimer.unref?.();
              });
              const result = await runPreparedUseCache(() =>
                withinExecution(
                  Promise.race([
                    edgeRouteRunner({
                      name: handlerPathname,
                      paths: [filePath],
                      request: {
                        url: fullUrl.toString(),
                        method: req.method,
                        headers: headerObj,
                        body:
                          req.method !== "GET" && req.method !== "HEAD"
                            ? bufferedActionBody(req)
                            : undefined,
                        page: {
                          name: handlerPathname,
                          ...(Object.keys(edgeRouteParams).length > 0 && {
                            params: edgeRouteParams,
                          }),
                        },
                        waitUntil,
                      },
                    }),
                    responseHeadExceeded,
                  ]),
                ),
              ).finally(() => {
                if (headTimer) clearTimeout(headTimer);
              });
              const edgeRes = result.response;
              res.writeHead(edgeRes.status, webHeadersToNodeHeaders(edgeRes.headers));
              if (req.method?.toUpperCase() === "HEAD") {
                if (edgeRes.body) void edgeRes.body.cancel().catch(() => undefined);
              } else if (edgeRes.body) {
                const reader = edgeRes.body.getReader();
                let completed = false;
                const onClose = (): void => {
                  if (!completed && !res.writableEnded) {
                    void reader.cancel().catch(() => undefined);
                  }
                };
                if (typeof (res as { once?: unknown }).once === "function") {
                  res.once("close", onClose);
                }
                try {
                  while (true) {
                    const { done, value } = await withinExecution(reader.read());
                    if (done) {
                      completed = true;
                      break;
                    }
                    if (value && !(await writeChunkSafely(res, Buffer.from(value)))) break;
                  }
                } finally {
                  if (typeof (res as { off?: unknown }).off === "function") {
                    res.off("close", onClose);
                  }
                  if (!completed) void reader.cancel().catch(() => undefined);
                  reader.releaseLock();
                }
              }
              if (!res.writableEnded) res.end();
              // The body is already complete, but the platform invocation must remain alive until
              // Edge after()/cache work settles. This mirrors the Node entrypoint lifecycle above
              // and prevents a pod/request teardown from dropping revalidation side effects.
              if (result.waitUntil) {
                await withinExecution(result.waitUntil).catch((error) => {
                  if (error instanceof DeadlineExceededError) throw error;
                  console.error(`Edge background work failed for ${handlerPathname}:`, error);
                });
              }
            } catch (err) {
              if (err instanceof DeadlineExceededError) {
                console.error(`[pool-server] ${err.message}`);
                if (!res.headersSent) {
                  res.writeHead(504, { "content-type": "text/plain; charset=utf-8" });
                  res.end("Gateway Timeout");
                } else if (!res.writableEnded) {
                  res.destroy(err);
                }
                return;
              }
              console.error(`Edge route handler failed for ${handlerPathname}:`, err);
              if (!res.headersSent) {
                res.writeHead(500, { "content-type": "text/plain" });
                res.end("Internal Server Error");
              } else if (!res.writableEnded) {
                // The edge stream threw AFTER writeHead — a clean 500 is impossible,
                // but leaving the response open hangs the client until the server-wide
                // timeout. Terminate it instead (mirrors the loopback handler's
                // fail-safe mid-stream behavior).
                if (typeof res.destroy === "function") res.destroy();
                else res.end();
              }
            } finally {
              if (executionTimer) clearTimeout(executionTimer);
            }
            return;
          }

          // For PPR routes, set the postponed state on request metadata so the handler resumes
          // the dynamic holes onto the prebuilt shell — BUT only when no classic incremental
          // cacheHandler is registered. When it is (incrementalCacheShared), that handler owns the
          // PPR shell (populated on first render, shared + revalidated cross-replica exactly like
          // `next start`); injecting the build-time disk token here would bypass that cache and
          // re-serve a stale shell after a cross-replica `revalidateTag`. A cache + edge-middleware
          // app has VALKEY_URL set but NO classic handler registered, so it keeps injecting here.
          // Prefer the route selected by @next/routing over its executable handler template.
          // PPR builds can emit both a generic shell (`/[lang]/[slug]`) and a more-specialized
          // shell (`/en/[slug]`). The handler is necessarily the generic template, but resuming
          // it with the generic postponed state for an `/en/*` request duplicates/misplaces the
          // root-param shell. Fall back to the handler key only when no specialized entry exists.
          const matchedPrerender = staticAssetIndex.find(routedPathnameCandidates, "prerender");
          const handlerPprCandidates = [
            resolution.matchedPathname,
            handlerPathname,
            // Root alias, same as the handler-loader candidates: the router resolves the
            // root page as "/index" while pprRoutes keys the prerender "/" — without this
            // the rdc fixture's root PPR shell was never injected (live values instead of
            // the build shell, measured on k3d).
            ...(resolution.matchedPathname === "/index" || handlerPathname === "/index"
              ? ["/"]
              : []),
            ...(resolution.matchedPathname === "/" ? ["/index"] : []),
            ...rscParentCandidates(resolution.matchedPathname, rscConfig),
            ...rscParentCandidates(handlerPathname, rscConfig),
          ]
            // Routing uses the encoded wire pathname, while Next keys prerender metadata with
            // decoded UTF-8 path text. decodeURI preserves encoded path delimiters such as %2F.
            .flatMap(manifestPathnameCandidates);
          const handlerPprPathname = handlerPprCandidates.find(
            (candidate) => pprRoutes[candidate] !== undefined,
          );
          const handlerPprInfo = handlerPprPathname ? pprRoutes[handlerPprPathname] : undefined;
          // N16: PPR-capable without a build-emitted shell (`fallback: null`). Same candidate
          // ladder as handlerPprInfo — an RSC request's output id carries the `.rsc` suffix, so
          // the base route must be recovered before the lookup (LOAD-BEARING: without the
          // rscParentCandidates rungs the document request was fixed but the flight request
          // still truncated). `handlerPprCapable` only says "this route is PPR" (it keeps N13
          // off); `handlerPprRootParams` is the narrower signal that flips minimal mode.
          const pprCapableCandidates = [
            resolution.matchedPathname,
            handlerPathname,
            ...rscParentCandidates(resolution.matchedPathname, rscConfig),
            ...rscParentCandidates(handlerPathname, rscConfig),
          ].flatMap(manifestPathnameCandidates);
          const handlerPprCapable = pprCapableCandidates.some((candidate) =>
            pprCapableRoutes.has(candidate),
          );
          const handlerPprRootParams = pprCapableCandidates.some((candidate) =>
            pprRootParamRoutes.has(candidate),
          );
          const rscRequestHeader = rscConfig?.header ?? "rsc";
          const segmentPrefetchHeader =
            rscConfig?.prefetchSegmentHeader ?? "next-router-segment-prefetch";
          const pprRequestKind = classifyPprRequest({
            method: req.method,
            rsc: req.headers[rscRequestHeader],
            routerPrefetch: req.headers["next-router-prefetch"],
            segmentPrefetch: req.headers[segmentPrefetchHeader],
            nextAction: req.headers["next-action"],
            resumeStateLength: req.headers["x-next-resume-state-length"],
            resume: req.headers["next-resume"],
          });
          const isPprDocumentRequest =
            pprRequestKind === "capturable-document" || pprRequestKind === "noncapturable-document";
          const rawPprUserAgent = req.headers["user-agent"];
          const pprUserAgent = Array.isArray(rawPprUserAgent)
            ? rawPprUserAgent[0]
            : rawPprUserAgent;
          // Document requests from HTML-limited bots cannot stream metadata after the static
          // prelude's `<head>` closes (app-page-runtime.ts:598-613). Never gate RSC or segment
          // prefetch requests here — even with `htmlLimitedBots: /.*/`, segment prefetches still
          // serve from cache.
          const requiresBlockingMetadata =
            isPprDocumentRequest && !shouldServeStreamingMetadata(pprUserAgent, htmlLimitedBotsRe);
          // Platform cache key for the seen-key registry. First
          // candidate with a build-declared allowQuery wins; params resolve from the
          // routing verdict. Recorded on FIRST sight (a failed render then reports HIT on
          // the retry — acceptable: the contract's subjects always 200).
          let platformCacheSeen: boolean | undefined;
          let platformKey: string | undefined;
          let platformFullyKeyed = false;
          let generatedPrefix = false;
          // Byte-replay eligibility is NARROWER than key membership (measured against the
          // canary.97 suite): only SHELL-LESS templates (pprCapableRoutes-
          // sourced keys — the matrix's fully-static empty-shell class) and only DOCUMENT
          // requests. Shell-bearing routes replay through Next's own cache (and carry the
          // tag/revalidate surfaces the store must never serve stale); RSC/segment
          // requests have variant payloads the document-keyed store would corrupt.
          //
          // S17 (SECURITY): and only under emulatePlatformCache — i.e. NEVER in production.
          // The store is a process-local stand-in for the CDN edge cache, but its key is
          // `template|param=value` and nothing else: no cookies, no Authorization, no
          // middleware-injected identity. Capture rejects nothing either — not `Set-Cookie`,
          // not `Cache-Control: private`. A PPR route that personalizes inside a dynamic
          // hole would serve one visitor's document, and their session cookie, to the next.
          // A real deployment has Cloud CDN for the sharing this emulates and Valkey for
          // the entries worth keeping; neither is a per-pod Map. The x-vercel-cache HEADER
          // is unaffected in both postures — it comes from the seen-key registry, which
          // records key strings only and never response bytes.
          let platformStoreEligible = false;
          // A closed prefix can have an open, partially generated suffix. Only
          // Next knows which tail params belong in its completed shell key and
          // when revalidatePath invalidates it. Replaying a full response here
          // hides invalidation, while minimal rendering never persists the shell.
          const nextOwnsClosedShell =
            handlerPprCapable &&
            (entrypointOwnsPprShell || incrementalCacheShared) &&
            closedTemplates.has(stripBasePath(handlerPathname, basePath));
          const bypassPlatformCache = isVerifiedPreviewRequest(req);
          const platformDocumentRequest =
            emulatePlatformCache &&
            isPprDocumentRequest &&
            !bypassPlatformCache &&
            !requiresBlockingMetadata &&
            !nextOwnsClosedShell;
          for (const candidate of pprCapableCandidates) {
            const capableAq = (
              pprCapableRouteMap[candidate] as { allowQuery?: string[] } | undefined
            )?.allowQuery;
            const aq = pprRoutes[candidate]?.allowQuery ?? capableAq;
            if (!aq) continue;
            // Concrete prerenders can transition from static to partial after
            // revalidation. Byte replay would hide the new dynamic holes.
            platformStoreEligible =
              capableAq !== undefined && platformDocumentRequest && !matchedPrerender;
            // Exact prerenders and specialized shells can omit captures entirely.
            // Recover them from the same concrete rewrite target the entrypoint sees.
            const concreteTarget = requestTargetPathname(resolution.invokePath ?? req.url ?? "/");
            const params =
              extractRouteParams(candidate, resolution.routeMatches ?? null, concreteTarget) ?? {};
            // The build emits nxtP-prefixed param names in allowQuery; extracted route
            // params are bare. Try both spellings (measured on the matrix fixture:
            // ["nxtPlang"] vs params.lang — unnormalized, every key per template collapsed).
            const bareAq = aq.map((p) => (p.startsWith("nxtP") ? p.slice(4) : p));
            platformKey =
              candidate +
              "|" +
              aq
                .map((p, i) => {
                  const value =
                    (params as Record<string, unknown>)[bareAq[i]!] ??
                    (params as Record<string, unknown>)[p];
                  return `${p}=${Array.isArray(value) ? value.join("/") : String(value ?? "")}`;
                })
                .join("&");
            // Fully keyed ⟺ every template param partitions the key ⟺ the entry is fully
            // static ⟺ the platform replays stored bytes (the platform response store).
            platformFullyKeyed = templateParamNames(candidate).every((name) =>
              bareAq.includes(name),
            );
            generatedPrefix =
              !platformFullyKeyed &&
              capableAq !== undefined &&
              templateParamNames(candidate).some((name) => bareAq.includes(name));
            // Only complete keys replay bytes. Keep partial-region HIT accounting
            // shared, but disambiguate encoded delimiters and missing parameters.
            if (platformFullyKeyed && emulatePlatformCache)
              platformKey = JSON.stringify([platformKey, concreteTarget]);
            // A draft cannot warm the public key. Recording a HIT here would
            // suppress the next public render's first-response capture.
            if (!bypassPlatformCache) platformCacheSeen = checkAndRecordPlatformKey(platformKey);
            break;
          }
          // Platform replay: a seen, fully-keyed, stored entry is served without invoking
          // anything — the platform-cache behavior the matrix's fully-static cells assert.
          if (platformCacheSeen && platformFullyKeyed && platformStoreEligible && platformKey) {
            const stored = platformResponseStore.get(platformKey);
            if (stored && !res.writableEnded) {
              res.writeHead(stored.status, { ...stored.headers, "x-vercel-cache": "HIT" });
              res.end(stored.body);
              return;
            }
          }

          // A concrete non-PPR prerender under a PPR-capable dynamic handler is a blocking/static
          // branch of that route, not permission to reuse the handler template's generic shell.
          // Falling through to the generic postponed state leaks build-time layouts into requests
          // that Next intentionally classified as full renders.
          const manifestPprInfo =
            matchedPrerender && !matchedPrerender.ppr ? undefined : handlerPprInfo;
          // Even a non-minimal draft render must not inherit a published shell
          // or its postponed state. Next owns the complete render in preview.
          const pprInfo = bypassPlatformCache ? undefined : manifestPprInfo;
          let pprResponsePrefix:
            | {
                filePath?: string;
                content?: Buffer;
                headers?: Record<string, string | string[]>;
                status?: number;
              }
            | undefined;
          let pprInvocationHeaders: Record<string, string> | undefined;
          // Whether the shell actually got injected. A usable shell takes minimal+inject+prefix.
          // A capturable document with an unusable shell takes minimal+runtime capture; requests
          // that cannot be resumed here and root-param routes stay on Next's non-minimal path.
          let pprShellInjected = false;
          let stalePlatformEntry = false;
          if (
            pprInfo?.postponedState &&
            !entrypointOwnsPprShell &&
            !handlerPprRootParams &&
            !requiresBlockingMetadata &&
            // partialFallback builds keep Next's own serving path — see the option doc.
            !partialPrefetching
          ) {
            // Do NOT inject the resume token for Server Action requests. Next's app-page handler
            // only splits the postponed state out of the action body (via the
            // `x-next-resume-state-length` framing) when no `postponed` meta is already set —
            // injecting it here would leave the postponed prefix in the action body and corrupt
            // the action. Server actions carry the `next-action` header (or that length header).
            const isServerAction =
              !!req.headers["next-action"] || !!req.headers["x-next-resume-state-length"];
            // Concrete key = what Next WRITES under: the resolved invocation pathname (the
            // rewrite destination when a rewrite fired — requestMeta.resolvedPathname uses
            // the same derivation), never the public URL. `/alias -> /posts/1` writes
            // /posts/1; reading /alias would miss forever and double-schedule regens.
            const concreteReadPath = manifestPathname(
              requestTargetPathname(resolution.invokePath ?? req.url ?? "/"),
            );
            const platformKey = concreteReadPath === "/" ? "/index" : concreteReadPath;
            const templateKey =
              routedPathnameCandidates.at(-1) === "/"
                ? "/index"
                : (routedPathnameCandidates.at(-1) ?? resolution.matchedPathname);
            // A shared terminal shell (e.g. `/prefix/b/[two]` matched for `/prefix/b/foo` where
            // `!platformFullyKeyed`) keeps `[two]` deferred in Next's `shellCacheKey`. Require
            // either a specialized shell (`handlerPprPathname !== handlerPathname`) or an explicit
            // build `allowQuery` declaration so legacy/unannotated dynamic templates keep their
            // sibling-sharing guard and never read stored entries under the template key.
            // Including the concrete path's implicit tag lets `revalidatePath('/prefix/b/foo')`
            // mark the build shell stale and regenerate the shared entry at `handlerPprPathname`.
            const isSharedTerminalShell =
              !platformFullyKeyed &&
              !!handlerPprPathname &&
              handlerPprPathname !== concreteReadPath &&
              (handlerPprPathname !== handlerPathname || pprInfo.allowQuery !== undefined);
            // Without a classic handler owning the shell, still honor cross-replica revalidation:
            // if a tag baked into the shell has been revalidated since deploy (checked live against
            // the shared Valkey manifest), withhold the stale build-time token so the handler does a
            // fresh blocking render. Absent a shared cache, checkShellStale is undefined → inject.
            const pprTags = pprInfo.tags;
            const concreteImplicitTag = `_N_T_${stripBasePath(concreteReadPath, basePath)}`;
            const shellCheckTags = isSharedTerminalShell
              ? pprTags && pprTags.length > 0
                ? pprTags.includes(concreteImplicitTag)
                  ? pprTags
                  : [...pprTags, concreteImplicitTag]
                : [concreteImplicitTag]
              : pprTags;
            let shellStale = false;
            if (checkShellStale && shellCheckTags && shellCheckTags.length > 0) {
              await prepareUseCacheOnce();
              shellStale = await checkShellStale(shellCheckTags);
            }
            // Time-based revalidate window, same anchor as the concrete-seed path: a shell
            // with `revalidate: <seconds>` stops being injected once the window since BUILD
            // elapses (Next then regenerates per request until a fresher entry exists).
            // `revalidate: false`/absent means tag-lifetime only.
            const shellRevalidate = (pprInfo as { revalidate?: number | false }).revalidate;
            const shellWithinWindow =
              typeof shellRevalidate !== "number" ||
              (shellRevalidate > 0 && Date.now() - deployedAt < shellRevalidate * 1000);
            const shellPath = path.resolve(process.cwd(), pprInfo.fallbackFilePath);
            const shellAvailable = existsSync(shellPath);
            const shellAgeExpired =
              !!checkShellStale &&
              taggedSeedAgeExpired(shellCheckTags ?? [], builtAtMs, Date.now());
            const shellUsable =
              !isServerAction && !shellStale && !shellAgeExpired && shellWithinWindow;

            // MATERIALIZATION READ: the platform cache (Valkey classic handler; get() owns
            // tag staleness and falls back to the build seed) is the authority when wired.
            // A materialized entry — written by the canonical regeneration below after a
            // revalidation — supersedes the on-disk build shell: its html/postponed/
            // segmentData reflect the CURRENT content, which is how `next start` keeps
            // segment prefetches consistent with regenerated documents.
            // Read ladder: the CONCRETE request path first (a materialized per-URL entry
            // wins), then — for a shared terminal shell only — the exact matched
            // `handlerPprPathname` stored entry, then the ROUTE TEMPLATE seed.
            let platformEntry: {
              lastModified?: number | undefined;
              value: unknown;
              isStale?: boolean;
            } | null = null;
            const isPprReadMethod = req.method === "GET" || req.method === "HEAD";
            if (platformCache && !isServerAction && isPprReadMethod) {
              // STORED entries first, CONCRETE key first, regardless of SEED staleness: a
              // revalidation's output supersedes the build seed. Never read a wider template
              // key from stored entries — only the exact matched shared terminal shell
              // `handlerPprPathname` when `!platformFullyKeyed` (e.g. `/prefix/b/[two]`,
              // where Next's `shellCacheKey` deliberately keeps `[two]` deferred).
              if (platformCache.readStored) {
                platformEntry = await readStoredForRoute(concreteReadPath, {
                  kind: "APP_PAGE",
                  ...(pprTags?.length ? { softTags: pprTags } : {}),
                }).catch(() => null);
                if (!platformEntry && incrementalCacheShared && isSharedTerminalShell) {
                  platformEntry = await readStoredForRoute(handlerPprPathname, {
                    kind: "APP_PAGE",
                    ...(shellCheckTags?.length ? { softTags: shellCheckTags } : {}),
                  }).catch(() => null);
                }
              }
              if (!platformEntry && shellUsable) {
                // Both seeds are pathname-keyed. A stored-first fallback here could
                // serve another owner's raw entry after a correctly scoped miss.
                const readConcrete =
                  typeof handlerLoader.storedKey === "function" && platformCache.readSeed
                    ? platformCache.readSeed
                    : platformCache.read;
                platformEntry = await readConcrete(platformKey, { kind: "APP_PAGE" }).catch(
                  () => null,
                );
                if (!platformEntry && templateKey !== platformKey) {
                  platformEntry = platformCache.readSeed
                    ? await platformCache
                        .readSeed(templateKey, { kind: "APP_PAGE" })
                        .catch(() => null)
                    : null;
                }
              }
            }
            // CANONICAL REGENERATION scheduling, shared by every arm that needs one — the
            // stale-entry SWR serve below and the no-entry/unusable-shell live render. It
            // rides the pool's own res.revalidate() re-entry (N33 boundary): a
            // mocked-request loopback carrying x-prerender-revalidate, which dispatch
            // verifies and runs NON-minimal as an on-demand revalidation — Next itself
            // writes the fresh entry through the registered cache handler, exactly like
            // `next start`'s response-cache regeneration. One regen per key in flight.
            const scheduleRegen = (): void => {
              if (
                !revalidate ||
                !process.env.__NEXT_PREVIEW_MODE_ID ||
                isServerAction ||
                !isPprReadMethod ||
                pendingRegens.has(platformKey) ||
                pendingRegens.size >= MAX_PENDING_REGENS
              ) {
                return;
              }
              pendingRegens.add(platformKey);
              void revalidate({
                urlPath: req.url ?? resolution.matchedPathname,
                headers: {
                  "x-prerender-revalidate": process.env.__NEXT_PREVIEW_MODE_ID,
                },
                opts: {},
              })
                .catch((error) => {
                  console.error("[pool-server] PPR platform regeneration failed:", error);
                })
                .finally(() => {
                  pendingRegens.delete(platformKey);
                });
            };
            // Dispatch never starts its own revalidation for a soft-stale STORED entry: the
            // x-prerender-revalidate re-entry hard-errors for cache-components routes and its
            // failed render holds the single-flight lock to TTL. Dynamic RSC already enters
            // Next non-minimally. A document does the same below instead of replaying stale bytes,
            // so Next's response cache can win the lock and run its working forceStaticRender
            // regeneration. The no-entry arm keeps the adapter re-entry used by plain ISR.
            const segmentPrefetchPath =
              typeof req.headers[segmentPrefetchHeader] === "string"
                ? req.headers[segmentPrefetchHeader]
                : undefined;
            const rawEntryValue = platformEntry?.value as
              | {
                  kind?: string;
                  html?: unknown;
                  postponed?: unknown;
                  headers?: Record<string, string>;
                  status?: number;
                  segmentData?: Map<string, unknown>;
                }
              | undefined;
            // Defense-in-depth: never direct-serve or inject a stored entry carrying Set-Cookie
            // or Cache-Control private/no-store headers across visitors.
            const entryValue = hasNonSharedCacheHeaders(rawEntryValue?.headers)
              ? undefined
              : rawEntryValue;

            // Segment prefetch served straight from the entry's segmentData (build seed or
            // materialized) — never resumed, mirroring the fs-cache read `next start` does.
            // This includes soft-stale entries: Next returns stale prefetches without scheduling
            // regeneration. getStored() is a non-consuming peek, so serving here preserves the
            // shared lock for the following document/dynamic-RSC request that can actually write.
            if (
              entryValue?.kind === "APP_PAGE" &&
              segmentPrefetchPath !== undefined &&
              entryValue.segmentData instanceof Map &&
              entryValue.segmentData.has(segmentPrefetchPath)
            ) {
              const seg = entryValue.segmentData.get(segmentPrefetchPath) as Buffer | string;
              sendDirectBody(
                req,
                res,
                200,
                {
                  "content-type": "text/x-component",
                  "cache-control": "no-store",
                  vary: RSC_VARY_HEADER,
                  "x-nextjs-postponed": "2",
                  "x-nextjs-prerender": "1",
                  ...(process.env.NEXT_DEPLOYMENT_ID
                    ? { "x-nextjs-deployment-id": process.env.NEXT_DEPLOYMENT_ID }
                    : {}),
                },
                Buffer.isBuffer(seg) ? seg : Buffer.from(String(seg)),
              );
              return;
            }

            const entryPostponed =
              typeof entryValue?.postponed === "string" && entryValue.postponed.length > 0
                ? entryValue.postponed
                : undefined;
            const entryHtml =
              entryValue?.html !== undefined && entryValue.html !== null
                ? Buffer.isBuffer(entryValue.html)
                  ? entryValue.html
                  : Buffer.from(String(entryValue.html))
                : undefined;
            stalePlatformEntry =
              platformEntry?.isStale === true ||
              (incrementalCacheShared && isSharedTerminalShell && shellStale && !platformEntry);
            // A document-only client must still drive Next's response-cache regeneration.
            // Replaying a soft-stale materialized page here bypasses the only valid cache read
            // that can consume the stale signal, so a fetch-tag invalidation never completes.
            const staleDocument = stalePlatformEntry && isPprDocumentRequest;

            // A COMPLETE materialized entry (no postponed state) is a finished document —
            // serve it outright, no resume.
            if (
              !staleDocument &&
              entryValue?.kind === "APP_PAGE" &&
              entryHtml !== undefined &&
              entryPostponed === undefined &&
              isPprDocumentRequest
            ) {
              sendDirectBody(
                req,
                res,
                entryValue.status ?? 200,
                {
                  "content-type": "text/html; charset=utf-8",
                  ...storedDocumentHeaders(entryValue.headers),
                },
                entryHtml,
              );
              return;
            }

            // A DYNAMIC RSC request (rsc: 1, not a prefetch, not a segment prefetch) must
            // NOT take minimal+inject: a resume produces only the dynamic TAIL, but the
            // values the client asserts on live in the STATIC part (resume-data-cache:
            // seed-era dynamic RSC lacked the shell's number on a virgin keyspace). It runs
            // NON-minimal instead — the entrypoint itself does incrementalCache.get on the
            // resolved pathname and threads the entry's postponed RDC into the full dynamic
            // render (app-page-runtime.ts:1352-1391), self-contained over the shared
            // handler, and schedules its own background revalidation when the entry is
            // tag-stale.
            const isDynamicRsc = pprRequestKind === "dynamic-rsc";
            // A STORED entry's postponed token injects even when the SEED is stale — the
            // stored entry passed the handler's own tag check. The disk-shell path keeps
            // the shellUsable gate.
            if (
              !isDynamicRsc &&
              !stalePlatformEntry &&
              (entryPostponed !== undefined || (shellUsable && shellAvailable))
            ) {
              const meta = ((req as any)[NEXT_REQUEST_META] as Record<string, unknown>) ?? {};
              // The materialized entry's token wins over the build token — it carries the
              // regenerated Resume Data Cache.
              meta.postponed = entryPostponed ?? pprInfo.postponedState;
              (req as any)[NEXT_REQUEST_META] = meta;
              pprInvocationHeaders = pprInfo.chainHeaders;
              pprShellInjected = true;

              // Direct handler invocation with requestMeta.postponed returns only the resumed
              // dynamic stream. For document requests, prepend the fallback shell so the
              // client receives the single `[shell][resume]` response required by the PPR
              // protocol. RSC requests consume only the resumed flight stream and must not get
              // HTML prepended.
              // N43: the BUILD-PINNED RSC header name, as every neighbouring check uses. With
              // `req.headers.rsc` hardcoded, an app with a custom RSC header name had the HTML
              // shell prepended to a flight stream — a corrupt payload, not a degraded one.
              if (isPprDocumentRequest) {
                // An entry-backed prefix carries the REGENERATION's headers/status
                // (sanitized); the build-time initialHeaders/initialStatus belong to the
                // disk shell only.
                const entryBacked = entryPostponed !== undefined && entryHtml !== undefined;
                pprResponsePrefix = {
                  ...(entryBacked ? { content: entryHtml } : { filePath: shellPath }),
                  ...(entryBacked
                    ? {
                        headers: sanitizeStoredEntryHeaders(entryValue?.headers),
                        ...(entryValue?.status ? { status: entryValue.status } : {}),
                      }
                    : {
                        ...(pprInfo.initialHeaders
                          ? { headers: sanitizeStoredEntryHeaders(pprInfo.initialHeaders) }
                          : {}),
                        ...(pprInfo.initialStatus ? { status: pprInfo.initialStatus } : {}),
                      }),
                };
              }
            } else if (!incrementalCacheShared && !isDynamicRsc && !staleDocument) {
              // Without a shared incremental handler, the foreground request degrades to the
              // live render and the adapter retains its legacy per-process fill. When a shared
              // handler IS registered, the non-minimal entrypoint's ResponseCache owns both the
              // stale serve and force-static regeneration. Starting this on-demand re-entry too
              // races the working path and makes Cache Components skip nested cache reads.
              //
              // NEVER from a dynamic RSC request (traced live 2026-08-04, rdc): the
              // x-prerender-revalidate re-entry cannot succeed for cache-components routes
              // — patch-fetch skips every fetch-cache read under
              // workStore.isOnDemandRevalidate (patch-fetch.ts:1019), so the render
              // live-fetches under the prerender's abort signal and dies with "uncached or
              // runtime data" — and its doomed read WINS the single-flight revalidate lock,
              // so the entrypoint's own read milliseconds later is told FRESH and its
              // WORKING background revalidation (forceStaticRender,
              // isOnDemandRevalidate=false) never schedules. Dynamic RSC runs non-minimal
              // and the ENTRYPOINT owns regeneration (app-page-runtime.ts:1395-1435). The same
              // ownership applies to documents under incrementalCacheShared: their response-cache
              // read consumes the stale APP_PAGE signal and schedules the force-static render.
              scheduleRegen();
            }
          }

          // Load and invoke the handler directly
          const bufferedBody = bufferedActionBody(req);

          // Root-param routes take precedence over build-shell overlap: Next must own their shell
          // selection. A shell-less route with no unresolved root params can instead complete a
          // minimal render through the capture-and-resume boundary below.
          const pprRouteKind: PprRouteKind = handlerPprRootParams
            ? "root-params"
            : handlerPprInfo
              ? "build-shell"
              : pprCapableCandidates.some((candidate) => pprCapableResumeRoutes.has(candidate))
                ? "runtime-capture"
                : "none";

          // Durable Valkey persistence for fully-keyed shell-less PPR routes (`fallback: null`,
          // e.g. cache-components-allow-otel-spans /novel/server): check Valkey before rendering.
          // Fresh complete entries serve directly; fresh postponed entries inject shell+token for
          // minimal resume; stale entries fall through to non-minimal SWR; cold misses run minimal
          // blocking prerender + Option D and persist the validated pre-resume entry from
          // `onCacheEntryV2` into Valkey under the route's exact `storedKey`.
          const platformCacheWritable =
            !!platformCache?.readStored && !!platformCache?.write && !bypassPlatformCache;
          let persistCapturedEntry:
            | ((
                data: Record<string, unknown>,
                cacheControl?: { revalidate?: number | false; expire?: number },
              ) => Promise<void>)
            | undefined;
          if (
            pprRouteKind === "runtime-capture" &&
            incrementalCacheShared &&
            platformFullyKeyed &&
            platformCacheWritable &&
            pprRequestKind === "capturable-document" &&
            !requiresBlockingMetadata
          ) {
            const concreteReadPath = manifestPathname(
              requestTargetPathname(resolution.invokePath ?? req.url ?? "/"),
            );
            const storedRuntimeEntry = await readStoredForRoute(concreteReadPath, {
              kind: "APP_PAGE",
            }).catch(() => null);
            const rawRv = storedRuntimeEntry?.value as
              | {
                  kind?: string;
                  html?: unknown;
                  postponed?: unknown;
                  headers?: Record<string, string>;
                  status?: number;
                }
              | undefined;
            // Defense-in-depth: never direct-serve or reuse a stored entry that carries
            // Set-Cookie or Cache-Control private/no-store across visitors.
            const rv = hasNonSharedCacheHeaders(rawRv?.headers) ? undefined : rawRv;
            const rvPostponed =
              typeof rv?.postponed === "string" && rv.postponed.length > 0
                ? rv.postponed
                : undefined;
            const rvHtml =
              rv?.html !== undefined && rv.html !== null
                ? Buffer.isBuffer(rv.html)
                  ? rv.html
                  : Buffer.from(String(rv.html))
                : undefined;
            if (storedRuntimeEntry?.isStale === true) {
              stalePlatformEntry = true;
            } else if (
              rv?.kind === "APP_PAGE" &&
              rvHtml !== undefined &&
              rvPostponed === undefined
            ) {
              sendDirectBody(
                req,
                res,
                rv.status ?? 200,
                {
                  "content-type": "text/html; charset=utf-8",
                  "x-nextjs-prerender": "1",
                  ...storedDocumentHeaders(rv.headers),
                },
                rvHtml,
              );
              return;
            } else if (
              rv?.kind === "APP_PAGE" &&
              rvHtml !== undefined &&
              rvPostponed !== undefined
            ) {
              const meta = ((req as any)[NEXT_REQUEST_META] as Record<string, unknown>) ?? {};
              meta.postponed = rvPostponed;
              (req as any)[NEXT_REQUEST_META] = meta;
              pprShellInjected = true;
              pprResponsePrefix = {
                content: rvHtml,
                headers: sanitizeStoredEntryHeaders(rv.headers),
                ...(rv.status ? { status: rv.status } : {}),
              };
            } else {
              const concreteImplicitTag = `_N_T_${stripBasePath(concreteReadPath, basePath)}`;
              persistCapturedEntry = async (data, cacheControl) => {
                const key = await storedKeyForRoute(concreteReadPath);
                const existingTags = nextCacheTags(
                  data.headers as Record<string, unknown> | undefined,
                );
                const tags = existingTags.includes(concreteImplicitTag)
                  ? existingTags
                  : [...existingTags, concreteImplicitTag];
                await platformCache.write!(key, data, {
                  ...(cacheControl ? { cacheControl } : {}),
                  tags,
                });
              };
            }
          }

          const pprDecision = decidePprInvocation({
            routeKind: pprRouteKind,
            requestKind: pprRequestKind,
            sharedCache: incrementalCacheShared,
            entrypointOwnsPprShell,
            partialPrefetching,
            platformFullyKeyed,
            shellInjected: pprShellInjected,
            staleStoredEntry: stalePlatformEntry,
            requiresBlockingMetadata,
            platformCacheWritable,
          });

          // First serve of a fully-keyed platform entry — record it so later
          // serves of the same key replay the stored bytes (see the early-serve above).
          const storeCapture =
            platformFullyKeyed && !platformCacheSeen && platformKey && platformStoreEligible
              ? captureResponseForStore(res, PLATFORM_STORE_MAX_BODY)
              : undefined;

          await runPreparedUseCache(async () => {
            const handler = await handlerLoader.load(handlerPathname);
            // Next 16.5 generates an empty PPR fallback in the background on a
            // cold Flight navigation. For a fully keyed, on-demand route, let
            // Next try its static prefetch first. The real navigation still
            // goes through Next: only a complete entry gets x-nextjs-prerender,
            // and a postponed entry must render its request-specific holes.
            if (
              pprRequestKind === "dynamic-rsc" &&
              pprRouteKind === "runtime-capture" &&
              platformFullyKeyed &&
              platformCacheSeen === false &&
              (entrypointOwnsPprShell || incrementalCacheShared) &&
              !partialPrefetching &&
              !matchedPrerender &&
              !resolution.invokePath &&
              handlerOutputInfo?.type === "APP_PAGE" &&
              pprCapableCandidates.some((candidate) =>
                runtimeStaticTemplates.has(stripBasePath(candidate, basePath)),
              ) &&
              req.headers["next-router-prefetch"] === undefined &&
              req.headers["next-action"] === undefined &&
              req.headers["next-resume"] === undefined &&
              req.headers["x-next-resume-state-length"] === undefined
            ) {
              const budget = Math.min(5000, Math.floor(requestHeadTimeoutMs / 2));
              if (budget > 0) {
                await localHandlerInvoker({
                  handler,
                  req,
                  res,
                  matchedPathname: handlerPathname,
                  routeMatches: resolution.routeMatches,
                  bufferedBody: undefined,
                  invocationHeaders: { "next-router-prefetch": "1" },
                  discardResponse: true,
                  minimalMode: false,
                  handlerTimeoutMs: budget,
                  executionTimeoutMs: budget,
                }).catch(() => {
                  /* A failed fill is a cache miss. */
                });
              }
            }
            const remaining =
              executionDeadlineAt === undefined
                ? undefined
                : Math.max(1, executionDeadlineAt - Date.now());
            await localHandlerInvoker({
              handler,
              req,
              res,
              matchedPathname: handlerPathname,
              routeMatches: resolution.routeMatches,
              bufferedBody,
              ...(resolution.invokePath
                ? {
                    // A dynamic RSC request resolves to the `.rsc` OUTPUT id, but the
                    // invocation path becomes requestMeta.resolvedPathname, and the
                    // entrypoint's RDC branch keys BOTH incrementalCache.get and
                    // prerenderManifest.routes by the PAGE path (app-page-runtime.ts:1373)
                    // — "/index.rsc" misses everything and the render loses the RDC. Strip
                    // the variant suffix for exactly these requests; every other flow keeps
                    // the output id (matrix cache-key semantics depend on it).
                    invocationPath: (() => {
                      if (pprRequestKind !== "dynamic-rsc") return resolution.invokePath;
                      const u = new URL(resolution.invokePath, "http://localhost");
                      const base = rscParentCandidates(u.pathname, rscConfig)[0];
                      return base ? `${base}${u.search}` : resolution.invokePath;
                    })(),
                  }
                : {}),
              // Next compiles an i18n index rewrite to a locale-prefixed concrete prerender, then
              // maps that artifact back to a locale-prefixed dynamic Pages handler. `invokePath`
              // deliberately strips an auto-added default locale, so it cannot recover the
              // handler's catch-all params. Preserve the resolver's concrete output solely for
              // param extraction. This is normal entrypoint metadata in production as well as the
              // NEXT_ENABLE_ADAPTER filesystem-cache harness; it does not alter req.url or caching.
              ...(resolution.matchedPathname !== handlerPathname &&
              !resolution.matchedPathname.includes("[")
                ? {
                    // N9: align the locale prefix with the chosen template first — see
                    // localeAlignedRouteParamPathname. Handing `/en-US` to `/[[...slug]]`
                    // made the locale itself the first catch-all param.
                    // Strip a concrete RSC/segment variant suffix before deriving params:
                    // @next/routing >= 16.3.0-preview.10 no longer supplies routeMatches for
                    // a statically-matched `.rsc` variant (shouldUseDynamicMatch gate), and
                    // parsing "/prerendered.rsc" against /[slug] put the transport suffix IN
                    // THE PARAM ("Slug: prerendered.rsc", baseline v12).
                    routeParamPathname: localeAlignedRouteParamPathname(
                      // A concrete output is already decoded. Parameter extraction
                      // consumes wire segments, so preserve literal percent sequences.
                      (
                        rscParentCandidates(resolution.matchedPathname, rscConfig).at(-1) ??
                        resolution.matchedPathname
                      ).replace(/%(?!2f|23|3f|5c)/gi, "%25"),
                      handlerPathname,
                      i18nLocales,
                    ),
                  }
                : {}),
              ...(resolution.invocationQuery
                ? { invocationQuery: resolution.invocationQuery }
                : {}),
              // App ROUTE handlers read search params from the request URL only — there is no
              // requestMeta channel for them (see mergeInvocationQueryIntoUrl). Every other entry
              // kind receives the rewrite query through requestMeta.query and must keep the public
              // URL byte-exact so req.url / router.asPath / usePathname match `next start`.
              ...(handlerOutputInfo?.type === "APP_ROUTE"
                ? { mergeInvocationQueryIntoUrl: true }
                : {}),
              ...(i18nLocales.length > 0 ? { i18nLocales } : {}),
              ...(pprResponsePrefix ? { responsePrefix: pprResponsePrefix } : {}),
              ...(pprInvocationHeaders ? { invocationHeaders: pprInvocationHeaders } : {}),
              // Minimal mode is the production default: the platform owns caching and PPR joining.
              // The pure PPR decision above selects the exceptional requests that Next must own.
              // Concrete prerenders, classic SSG, and runtime-static generation remain independent
              // rungs because they are not PPR ownership decisions.
              minimalMode: !(
                pprDecision.forceNonMinimal ||
                (requiresBlockingMetadata &&
                  hasDeferredPreludeMetadata(dispatchStaticAsset?.headers)) ||
                (nextOwnsClosedShell && !pprShellInjected) ||
                // Without partial prefetching, Next persists the generated prefix
                // and resumes the open tail separately for each request.
                (generatedPrefix &&
                  !partialPrefetching &&
                  !pprShellInjected &&
                  (entrypointOwnsPprShell || incrementalCacheShared)) ||
                // A verified preview / on-demand-revalidate request always runs non-minimal:
                // next start serves these through the full server, so getStaticProps sees
                // revalidateReason 'on-demand' and the fresh entry persists through the
                // registered cache handler. The minimal rungs exist for platform-cache
                // emulation, which must never intercept an authenticated revalidation.
                bypassPlatformCache ||
                ((emulatePlatformCache || incrementalCacheShared) &&
                  !!dispatchStaticAsset?.prerender &&
                  !dispatchStaticAsset.ppr &&
                  // Prerendered APP_ROUTE entries cache GET/HEAD under a method-agnostic key;
                  // non-read methods (e.g. auto-implemented OPTIONS -> 204) must run in minimal
                  // mode so Next's ResponseCache does not replay the cached GET 200 entry.
                  !(
                    handlerOutputInfo?.type === "APP_ROUTE" &&
                    req.method !== "GET" &&
                    req.method !== "HEAD"
                  )) ||
                // N13: a concrete path served through an SSG/ISR app template has no build
                // artifact of its own (`/rewrite/not-broken` behind `/rewrite/[slug]`).
                // Minimal mode makes the entrypoint re-render it every time and emit NO
                // x-nextjs-cache, so the harness — which stands Next's filesystem cache in
                // for the platform cache — never observes the MISS→HIT transition
                // `next start` reports. PPR keeps its own gate above; Pages Router keeps
                // minimal mode (its fallback-shell emulation owns that lifecycle).
                // `!handlerPprCapable` as well as `!handlerPprInfo`: a PPR template with no
                // build shell is still PPR, and `asset.ppr` is only set on outputs that carry a
                // postponed state, so the concrete `foo` prerender under a PPR `[slug]` looks
                // exactly like a plain SSG instance here. Without this rung, fallback-shells'
                // `without-suspense`/`without-io` routes were flipped non-minimal by THIS clause
                // even after the N16 gate above was narrowed.
                ((emulatePlatformCache || incrementalCacheShared) &&
                  !handlerPprInfo &&
                  !handlerPprCapable &&
                  handlerOutputInfo?.type === "APP_PAGE" &&
                  emulatedSsgTemplates.has(handlerPathname)) ||
                // Runtime-static generation (sub-shell-generation-middleware): a template
                // whose prerender-manifest entry says `fallback: null` is generatable at
                // runtime — `next start` renders a never-prerendered concrete path
                // NON-minimally and MATERIALIZES it (first request writes, second is HIT).
                // A minimal render never writes through the cache handler, so these
                // requests were MISS forever (measured: zero Valkey writes on the lane-4
                // probe). Deliberately narrow: shared cache, an APP_PAGE handler, no
                // concrete build asset (the asset rung above owns that case), and not
                // PPR-capable (PPR templates keep their own rungs).
                (incrementalCacheShared &&
                  !dispatchStaticAsset &&
                  !handlerPprInfo &&
                  !handlerPprCapable &&
                  handlerOutputInfo?.type === "APP_PAGE" &&
                  (runtimeStaticTemplates.has(resolution.matchedPathname) ||
                    runtimeStaticTemplates.has(handlerPathname)))
              ),
              normalizePrerenderCacheControl:
                !!dispatchStaticAsset?.prerender && handlerOutputInfo?.type === "PAGES",
              render404: render404Prepared,
              renderError: renderErrorPrepared,
              handlerTimeoutMs: Math.min(requestHeadTimeoutMs, remaining ?? requestHeadTimeoutMs),
              ...(remaining !== undefined ? { executionTimeoutMs: remaining } : {}),
              // A minimal render with no injected shell can still postpone. The invoker captures
              // that state and performs the canonical POST resume only for the request/route shapes
              // selected by decidePprInvocation; actions and existing resumes are never captured.
              capturePostponedState: !bypassPlatformCache && pprDecision.capturePostponedState,
              ...(persistCapturedEntry ? { onPersistCacheEntry: persistCapturedEntry } : {}),
              buildFallbackBacked: !!pprInfo,
              ...(platformCacheSeen !== undefined ? { platformCacheSeen } : {}),
              ...(revalidate ? { revalidate } : {}),
            });
          });
          if (storeCapture && platformKey) {
            const entry = storeCapture.finish();
            if (entry && entry.status === 200) storePlatformResponse(platformKey, entry);
          }
          return;
        }
      }
    },
  };
}

export function getContentType(pathname: string): string {
  const ext = path.extname(pathname).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".js":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".ico":
      return "image/x-icon";
    case ".rsc":
      return "text/x-component";
    case ".xml":
      return "application/xml";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".webp":
      return "image/webp";
    case ".avif":
      return "image/avif";
    case ".woff2":
      return "font/woff2";
    case ".woff":
      return "font/woff";
    case ".webmanifest":
      return "application/manifest+json";
    case ".wasm":
      return "application/wasm";
    case ".map":
      return "application/json; charset=utf-8";
    case ".pdf":
      return "application/pdf";
    case ".mp4":
      return "video/mp4";
    case "":
      return "text/html; charset=utf-8"; // extensionless routes (/, /about, etc.)
    default:
      return "application/octet-stream";
  }
}

function getStaticAssetContentType(filePath: string, publicPathname: string): string {
  const artifactType = getContentType(filePath);
  if (artifactType !== "application/octet-stream") return artifactType;

  // Next stores prerendered metadata route bodies under opaque artifact names such as `.body`.
  // Their public pathname is the authoritative source of the media type. Keep this deliberately
  // narrow: a generic extensionless public asset may genuinely be binary and must not become HTML.
  if (
    /(?:^|\/)robots\.txt$/.test(publicPathname) ||
    /(?:^|\/)sitemap(?:\/\d+)?\.xml$/.test(publicPathname) ||
    /(?:^|\/)manifest\.(?:json|webmanifest)$/.test(publicPathname) ||
    /(?:^|\/)(?:icon|apple-icon|opengraph-image|twitter-image)(?:-[^/]+)?\.(?:png|svg|ico|jpe?g|gif|webp|avif)$/.test(
      publicPathname,
    )
  ) {
    return getContentType(publicPathname);
  }

  return artifactType;
}

export type Dispatcher = ReturnType<typeof createDispatcher>;
