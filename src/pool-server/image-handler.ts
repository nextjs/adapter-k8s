// src/pool-server/image-handler.ts
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { cdnCacheTag } from "../cdn-tags.js";
import { createImageCache } from "../next-runtime/image-cache.js";
import {
  createImageOptimizer,
  imageVariantKey,
  type ImageConfig,
  type OptimizedImage,
  type PreviousImageCacheEntry,
} from "../next-runtime/image-optimizer.js";
import {
  middlewareMayCoverPath,
  stripBasePath,
  type MiddlewareMatcher,
} from "../routing-common.js";
import type { RoutingManifest } from "../types.js";
import { readWebBodyWithLimit } from "./body-limit.js";
import { getContentType } from "./dispatch.js";
import { hostResolvesToPublicOnly, pinnedPublicLookup } from "./ssrf.js";

// N35: ONE cap for every image the optimizer buffers, whatever the source. There were two, and
// they disagreed: the external fetch used MAX_BODY_BYTES (25 MiB, the REQUEST body cap) while the
// loopback self-fetch used a local 20 MiB constant — so the same oversize source was a 413 or a
// 25 MiB allocation depending on which side of `isAbsolute` it arrived on. Both bound the same
// resource (one pod-memory buffer that sharp then decodes), so they are the same number.
const MAX_IMAGE_BYTES = Math.max(
  1,
  parseInt(process.env.ADAPTER_K8S_MAX_IMAGE_BYTES ?? "", 10) || 20 * 1024 * 1024,
);

// N35: an ABSOLUTE deadline for the whole external-image fetch, redirect hops included. The
// per-hop `{ timeout: 15_000 }` below is an IDLE timeout that every arriving byte resets, so a
// host trickling one byte every 14 s pinned the socket, the growing `chunks[]` (up to the cap
// above) and the client connection indefinitely — and ×4, because each redirect hop got a fresh
// idle timer. Upstream's failure mode for a slow upstream is 504, which is what this maps to.
const IMAGE_FETCH_DEADLINE_MS = Math.max(
  1000,
  parseInt(process.env.ADAPTER_K8S_IMAGE_FETCH_DEADLINE_MS ?? "", 10) || 15_000,
);

// --- Image optimizer SSRF / path-traversal guards -------------------------------

/**
 * S16 → S32 (AVAILABILITY). Admission control for `/_next/image`, taken BEFORE the source is
 * read rather than before the encode.
 *
 * S16 put a 4-slot semaphore in front of sharp, because `/_next/image` had no process-wide
 * budget at all and a single client can walk the whole variant space (every public image ×
 * every configured width × every Accept) without ever repeating a key, so nothing upstream
 * throttles it either. S32 is the correction to that fix: the source read/fetch happened FIRST
 * (`imageBuffer` was assigned before the acquire), so what S16 actually bounded was concurrent
 * *encodes* — resident source memory stayed bounded only by queue depth × MAX_IMAGE_BYTES,
 * every waiter parked on the semaphore holding its own full copy, with the 5 s shed deadline as
 * the only cap on how long. On a pod whose default memory limit is 512 MiB that is still an OOM
 * path, merely a slower one, and an OOMKill under traffic is read by the blue/green gate as a
 * healthy pod dying — an unauthenticated way to fail a deploy, not just to degrade one. Same
 * reasoning as the N34 request-body budget, and this budget is deliberately built in its shape.
 *
 * So admission now covers source acquisition AND encode as ONE gate — a queued request holds
 * nothing but its request state — with two knobs, because a slot count alone does not bound
 * bytes:
 *   • MAX_CONCURRENT_IMAGE_OPTIMIZATIONS — how many sources may be in flight at once, which is
 *     what bounds concurrent libvips working sets.
 *   • MAX_INFLIGHT_IMAGE_BYTES — a process-wide byte budget over those sources. Admission
 *     reserves the WORST CASE (MAX_IMAGE_BYTES), because the size of a source is unknowable
 *     before reading it, and trues the reservation down (or up) to the real size once the bytes
 *     are in hand. Without this knob the memory bound would be slots × MAX_IMAGE_BYTES
 *     (4 × 20 MiB by default) with no way to tighten it independently of concurrency.
 *
 * Still a semaphore, not a queue-forever: waiters have a deadline, and a request that cannot be
 * admitted in time is shed with 503 *before it has read anything*. The failure mode stays "some
 * image requests are refused under load" rather than "the pod OOMs and takes every route down
 * with it".
 *
 * One consequence of gating the read rather than the encode: the passthrough answers — allowed
 * SVG, BYPASS_TYPES, animated sources — now need admission too, where under S16 they were served
 * without ever touching the semaphore. That is the point rather than a side effect. They buffer
 * a full source exactly like an encoded one does, so they were the cheapest way to drive the
 * unbounded path; the cost is that a saturated pod can now shed a request `next start` would
 * answer, which is the same trade the encode semaphore already made.
 *
 * Admission is released when the optimization completes, NOT when the response finishes writing
 * (which is what the N34 body budget does, deliberately, for the request bodies it charges).
 * The difference is which resource is scarce: N34 holds a byte charge because the buffer it
 * charged for stays resident for the whole response, whereas holding a CONCURRENCY slot across
 * the response write would let four slow readers pin the entire optimizer while holding no
 * source memory at all. What outlives release here is the encoded derivative, a fraction of the
 * source it came from.
 */
const MAX_CONCURRENT_IMAGE_OPTIMIZATIONS = Math.max(
  1,
  parseInt(process.env.ADAPTER_K8S_MAX_CONCURRENT_IMAGE_OPTIMIZATIONS ?? "", 10) || 4,
);
// The budget can never be smaller than one maximal source, or a single legitimate request could
// never be admitted at all (the same floor MAX_INFLIGHT_BODY_BYTES applies to MAX_BODY_BYTES).
const MAX_INFLIGHT_IMAGE_BYTES = Math.max(
  MAX_IMAGE_BYTES,
  parseInt(process.env.ADAPTER_K8S_MAX_INFLIGHT_IMAGE_BYTES ?? "", 10) || 67_108_864, // 64 MiB
);
const IMAGE_ADMISSION_DEADLINE_MS = Math.max(
  1,
  parseInt(process.env.ADAPTER_K8S_IMAGE_ADMISSION_DEADLINE_MS ?? "", 10) || 5_000,
);
let activeImageOptimizations = 0;
let reservedImageBytes = 0;
const imageAdmissionWaiters: Array<() => void> = [];
// Counters, not gauges: the shed count is the signal that the pod is refusing image work, and
// the join count is what proves the single-flight below is actually collapsing duplicates. Both
// are read by tests (asserting on admission accounting is reliable where heap assertions are
// not) and both are cheap enough to keep in production.
let admittedImageOptimizations = 0;
let shedImageOptimizations = 0;
let joinedImageOptimizations = 0;

interface ImageAdmission {
  /**
   * Replace this admission's worst-case reservation with the number of source bytes actually
   * held. Called as soon as the source is in hand. Every external, self-fetch and local-file path
   * is now capped before or while it reads, so this can only reduce the worst-case reservation.
   */
  settleSourceBytes(bytes: number): void;
  release(): void;
}

// Admit from the head, and stop at the first waiter that does not fit rather than scanning past
// it for one that does: strict FIFO is what keeps a request for a large source from being
// starved indefinitely by a stream of small ones. Called on every release AND on every true-up,
// since a true-up can free budget without freeing a slot.
function pumpImageAdmissionQueue(): void {
  while (
    imageAdmissionWaiters.length > 0 &&
    activeImageOptimizations < MAX_CONCURRENT_IMAGE_OPTIMIZATIONS &&
    reservedImageBytes + MAX_IMAGE_BYTES <= MAX_INFLIGHT_IMAGE_BYTES
  ) {
    imageAdmissionWaiters.shift()!();
  }
}

function grantImageAdmission(): ImageAdmission {
  activeImageOptimizations++;
  admittedImageOptimizations++;
  let charged = MAX_IMAGE_BYTES;
  reservedImageBytes += charged;
  let released = false;
  return {
    settleSourceBytes(bytes: number): void {
      if (released) return;
      reservedImageBytes += bytes - charged;
      charged = bytes;
      pumpImageAdmissionQueue();
    },
    release(): void {
      if (released) return;
      released = true;
      activeImageOptimizations--;
      reservedImageBytes -= charged;
      pumpImageAdmissionQueue();
    },
  };
}

async function acquireImageAdmission(): Promise<ImageAdmission | null> {
  if (
    imageAdmissionWaiters.length === 0 &&
    activeImageOptimizations < MAX_CONCURRENT_IMAGE_OPTIMIZATIONS &&
    reservedImageBytes + MAX_IMAGE_BYTES <= MAX_INFLIGHT_IMAGE_BYTES
  ) {
    return grantImageAdmission();
  }
  return new Promise<ImageAdmission | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = imageAdmissionWaiters.indexOf(admit);
      if (idx !== -1) imageAdmissionWaiters.splice(idx, 1);
      shedImageOptimizations++;
      resolve(null);
    }, IMAGE_ADMISSION_DEADLINE_MS);
    timer.unref?.();
    function admit(): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(grantImageAdmission());
    }
    imageAdmissionWaiters.push(admit);
  });
}

/**
 * What one unit of shared optimizer work produces. It is a VALUE rather than a write to `res`
 * because S32(b) lets N requests share it: everything that depends on the individual request
 * (If-None-Match → 304, HEAD, and the error body) is applied by each caller afterwards.
 */
type ImageOptimizationOutcome =
  | {
      kind: "image";
      image: OptimizedImage;
      isStatic: boolean;
      cacheStatus?: "MISS" | "HIT" | "STALE";
    }
  | { kind: "error"; status: number; body: string };

/**
 * S32(b). Single-flight on a PRE-I/O key, so concurrent identical requests share one fetch and
 * one encode instead of N of each.
 *
 * The key is the request shape known before any I/O: normalized `?url=`, width, quality and the
 * NEGOTIATED output mime. Deliberately not source identity (ETag/Last-Modified/final redirected
 * URL): those are known only after fetching — they are unavailable before that read — so a key
 * built from them cannot dedupe the fetch, which is the expensive half. It is upstream's model
 * too: `ImageOptimizerCache.getCacheKey` is URL-based and uses source validators as
 * *revalidation* metadata, not as key material.
 *
 * Sharing is safe because the work is client-independent by construction: the local branch reads
 * from disk, and a middleware-covered or route-served source is self-fetched over loopback with
 * NONE of the client's headers (see the self-fetch below), so two clients requesting the same
 * key already received byte-identical output before this existed. The window is only the
 * in-flight one — nothing is retained after the promise settles, so a source that changes
 * between requests behaves exactly as it did.
 */
const inflightImageOptimizations = new Map<string, Promise<ImageOptimizationOutcome>>();

function runOrJoinImageOptimization(
  key: string,
  run: () => Promise<ImageOptimizationOutcome>,
): Promise<ImageOptimizationOutcome> {
  const joined = inflightImageOptimizations.get(key);
  if (joined) {
    joinedImageOptimizations++;
    return joined;
  }
  // The map entry is cleared on BOTH outcomes, so a rejection cannot poison the key for the
  // life of the process: the next request re-runs the work. Every waiter awaits this same
  // promise, which is also why a rejection here is never an unhandled one.
  const started = run().finally(() => {
    inflightImageOptimizations.delete(key);
  });
  inflightImageOptimizations.set(key, started);
  return started;
}

/**
 * The S32 admission/single-flight accounting, exported for tests. Asserting on this is the
 * reliable way to pin a memory bound — a heap assertion is flaky, and a test that only counted
 * encodes would pass while a duplicated FETCH (the expensive half) went unnoticed.
 */
export function imageOptimizerAdmissionStats(): {
  active: number;
  queued: number;
  reservedBytes: number;
  admitted: number;
  shed: number;
  joined: number;
  inflightKeys: number;
} {
  return {
    active: activeImageOptimizations,
    queued: imageAdmissionWaiters.length,
    reservedBytes: reservedImageBytes,
    admitted: admittedImageOptimizations,
    shed: shedImageOptimizations,
    joined: joinedImageOptimizations,
    inflightKeys: inflightImageOptimizations.size,
  };
}

/**
 * S26. Origin + pathname only, with a marker when a query string was dropped. Keeps the log
 * useful for debugging (which source failed) without printing credentials or letting a decoded
 * newline forge a log line.
 */
export function redactImageUrlForLog(url: string): string {
  try {
    const parsed = new URL(url, "http://n");
    const base = url.startsWith("/") ? parsed.pathname : `${parsed.origin}${parsed.pathname}`;
    return parsed.search ? `${base}?<redacted>` : base;
  } catch {
    return "<unparseable url>";
  }
}

// `next start` sends NO Content-Type on ANY /_next/image error — next-server answers the
// validateParams 400 with `res.body(msg).send()` and every ImageError through the same
// path, so the wire is `400 Bad Request` + `Transfer-Encoding: chunked` + the body and
// nothing else (measured with curl against `next start` 2026-07-25). The adapter used to
// stamp `content-type: text/plain` on all of them.
//
// Dropping it is safe HERE and only here because every body routed through this helper is a
// FIXED string: the three error paths that used to interpolate the request's own `?url=`
// value (`Image not found: <url>`, `Failed to fetch external image: <url>`, and the
// unbounded 3 kB echo the missing length cap allowed) were replaced with upstream's
// non-reflecting wording in the same pass. Do not reintroduce request-controlled text in an
// error body without also restoring a Content-Type.
function sendImageError(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {});
  res.end(body);
}

// Fetch an external image while following redirects MANUALLY, re-validating every hop
// against the allowlist and the public-address check. `fetch`'s default redirect:"follow"
// would let an allowlisted host 302 to an internal/metadata address, bypassing the SSRF
// guards — so we intercept each Location and re-run the same checks before following it.
type FetchedImage = {
  ok: boolean;
  status: number;
  contentType: string;
  // The upstream's own Cache-Control. Next raises the optimizer response's max-age to the
  // upstream's when it is longer than images.minimumCacheTTL, so it has to travel back.
  cacheControl: string | null;
  etag: string | null;
  body: Buffer;
};

// Why a discriminated KIND rather than the human string this used to return: the string was
// interpolated straight into the 400 body (`Bad Request: image fetch timed out`), which both
// leaked an internal reason to the client and made every upstream failure a 400 where
// `next start` distinguishes 400 / 413 / 504 / 508 / the upstream's own status. The kind is
// mapped to (status, upstream body) at the one call site; the reason is logged, not sent.
type ImageFetchErrorKind =
  | "not-allowed"
  | "timed-out"
  | "too-many-redirects"
  | "too-large"
  | "fetch-failed"
  | "redirect-without-location";

// Fetch an allowlisted external image with SSRF protections: allowlist check,
// public-only pinned DNS, manual redirect re-validation, and a hard byte cap so
// a hostile origin can't stream an unbounded body into pod memory.
async function fetchExternalImageSafely(
  initial: URL,
  config: ImageConfig,
  isAllowed: (target: URL) => boolean,
): Promise<FetchedImage | { error: ImageFetchErrorKind }> {
  const maxRedirects = config.maximumRedirects;
  const { request: httpsRequest } = await import("node:https");
  const { request: httpRequest2 } = await import("node:http");
  let target = initial;
  // N35: one absolute deadline for the WHOLE fetch, redirect chain included (see
  // IMAGE_FETCH_DEADLINE_MS). Every wait below is bounded by whatever is left of it.
  const deadline = Date.now() + IMAGE_FETCH_DEADLINE_MS;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (Date.now() >= deadline) return { error: "timed-out" };
    if (!isAllowed(target)) return { error: "not-allowed" };
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      return { error: "not-allowed" };
    }
    // Pre-check keeps a fast, clear rejection; the pinned lookup below is the
    // actual guarantee for the connection that happens.
    // S16: inside the deadline. This await sat OUTSIDE it, so c-ares retry time against an
    // allowlisted domain with dead nameservers added unbounded latency per hop on top of
    // IMAGE_FETCH_DEADLINE_MS — the one wait in this function the "one absolute deadline for
    // the WHOLE fetch" comment did not actually cover.
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    let dnsVerdict: boolean | "deadline";
    try {
      dnsVerdict =
        config.dangerouslyAllowLocalIP ||
        (await Promise.race([
          hostResolvesToPublicOnly(target.hostname),
          new Promise<"deadline">((resolve) => {
            dnsTimer = setTimeout(() => resolve("deadline"), Math.max(0, deadline - Date.now()));
            dnsTimer.unref?.();
          }),
        ]));
    } finally {
      if (dnsTimer !== undefined) clearTimeout(dnsTimer);
    }
    if (dnsVerdict === "deadline") return { error: "timed-out" };
    if (!dnsVerdict) {
      return { error: "not-allowed" };
    }

    const request = target.protocol === "https:" ? httpsRequest : httpRequest2;
    const result = await new Promise<
      FetchedImage | { error: ImageFetchErrorKind } | { redirect: string }
    >((resolve) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        resolve({ error: "timed-out" });
        return;
      }
      const req = request(
        target.toString(),
        // The idle timeout is KEPT as well — it is the cheaper signal for a dead peer — but it
        // is now capped by whatever remains of the absolute deadline, so it can never outlive it.
        {
          // agent: false ensures every remote image fetch dials fresh through pinnedPublicLookup
          // rather than reusing a globalAgent keep-alive socket opened by unrelated process code.
          agent: false,
          lookup: config.dangerouslyAllowLocalIP ? undefined : pinnedPublicLookup,
          timeout: Math.min(15_000, remaining),
        },
        (imgRes) => {
          const status = imgRes.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            const location = imgRes.headers.location;
            // Discarded bodies must close before this hop releases its deadline.
            // Draining would let a streaming redirect outlive image admission.
            imgRes.destroy();
            if (!location) return settle({ error: "redirect-without-location" });
            return settle({ redirect: location });
          }
          const chunks: Buffer[] = [];
          let total = 0;
          imgRes.on("data", (c: Buffer) => {
            total += c.length;
            if (total > Math.min(MAX_IMAGE_BYTES, config.maximumResponseBody)) {
              imgRes.destroy();
              settle({ error: "too-large" });
              return;
            }
            chunks.push(c);
          });
          imgRes.on("end", () =>
            settle({
              ok: status >= 200 && status < 300,
              status,
              contentType: imgRes.headers["content-type"] ?? "image/jpeg",
              cacheControl: imgRes.headers["cache-control"] ?? null,
              etag: imgRes.headers.etag ?? null,
              body: Buffer.concat(chunks),
            }),
          );
          imgRes.on("error", () => settle({ error: "fetch-failed" }));
        },
      );
      // The absolute deadline fires regardless of how much the peer is trickling: destroy the
      // socket (which also stops `chunks` growing) and report the timeout once.
      const deadlineTimer = setTimeout(() => {
        req.destroy();
        settle({ error: "timed-out" });
      }, remaining);
      // `deadlineTimer.unref` keeps a pending fetch from holding the event loop open in tests.
      deadlineTimer.unref?.();
      let settled = false;
      function settle(
        value: FetchedImage | { error: ImageFetchErrorKind } | { redirect: string },
      ): void {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        resolve(value);
      }
      req.on("timeout", () => {
        req.destroy();
        settle({ error: "timed-out" });
      });
      req.on("error", () => settle({ error: "fetch-failed" }));
      req.end();
    });

    if ("redirect" in result) {
      if (hop === maxRedirects) return { error: "too-many-redirects" };
      try {
        target = new URL(result.redirect, target);
      } catch {
        // Upstream's guard is `URL.canParse(location, href)`; an unparseable Location makes
        // it fall through to the `!res.ok` branch, i.e. the same "upstream response is
        // invalid" verdict a missing Location gets.
        return { error: "redirect-without-location" };
      }
      continue; // re-validate the new target at the top of the loop
    }
    return result;
  }
  return { error: "too-many-redirects" };
}

// Upstream's status + body for each way an external fetch can fail
// (`fetchExternalImage`, measured where reachable — e.g. an allowlisted host answering 404
// gives `404 "url" parameter is valid but upstream response is invalid`, and a private-IP
// target gives `400 "url" parameter is not allowed`). ImageError coerces any status < 400
// to 500, which is why a redirect with an unusable Location lands on 500.
const IMAGE_FETCH_ERROR_RESPONSE: Record<ImageFetchErrorKind, { status: number; body: string }> = {
  "not-allowed": { status: 400, body: '"url" parameter is not allowed' },
  "timed-out": {
    status: 504,
    body: '"url" parameter is valid but upstream response timed out',
  },
  "too-many-redirects": {
    status: 508,
    body: '"url" parameter is valid but upstream response is invalid',
  },
  "too-large": {
    status: 413,
    body: '"url" parameter is valid but upstream response is invalid',
  },
  "fetch-failed": {
    status: 500,
    body: '"url" parameter is valid but upstream response is invalid',
  },
  "redirect-without-location": {
    status: 500,
    body: '"url" parameter is valid but upstream response is invalid',
  },
};

export interface CreateImageHandlerOptions {
  projectDir: string;
  distDir: string;
  buildId: string;
  basePath: string;
  routingManifest: RoutingManifest;
  hasMiddleware: boolean;
  middlewareMatchers: MiddlewareMatcher[] | undefined;
  getBoundPort: () => number;
  resolveWithinRoot: (root: string, relPath: string) => string | null;
}

export interface ImageRequestHandler {
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    onForceCacheControl: (value: "no-store") => void,
  ): Promise<void>;
  drainPendingWork(): Promise<void>;
}

/**
 * Create the `/_next/image` request handler with adapter SSRF, traversal, admission,
 * single-flight, and cache safeguards around Next's image optimizer.
 */
export function createImageRequestHandler(options: CreateImageHandlerOptions): ImageRequestHandler {
  const {
    projectDir,
    distDir,
    buildId,
    basePath,
    routingManifest,
    hasMiddleware,
    middlewareMatchers,
    getBoundPort,
    resolveWithinRoot,
  } = options;

  // Allowlist for external /_next/image sources (SSRF guard).
  const imageRuntime = createImageOptimizer(projectDir, distDir);
  const imageConfig = imageRuntime.config.images;
  let imageCache: ReturnType<typeof createImageCache> | undefined;
  const imageCacheWork = new Set<Promise<unknown>>();

  const getImageCache = async () => {
    const pending = (imageCache ??= createImageCache({
      projectDir,
      distDir,
      buildId,
      config: imageRuntime.config,
    }));
    try {
      return await pending;
    } catch (err) {
      // Clear ONLY the failed promise so transient cache init errors never poison all
      // subsequent image requests for the lifetime of the pod.
      if (imageCache === pending) imageCache = undefined;
      throw err;
    }
  };

  return {
    async handle(req, res, url, onForceCacheControl): Promise<void> {
      if (imageConfig.unoptimized || imageConfig.loader !== "default") {
        sendImageError(res, 404, "Not Found");
        return;
      }
      const params = imageRuntime.validate(req, url.searchParams);
      if ("errorMessage" in params) {
        sendImageError(res, 400, params.errorMessage);
        return;
      }
      const imageUrl = params.href;
      const urlParam = params.isAbsolute
        ? { isAbsolute: true as const, target: new URL(params.href), url: params.href }
        : {
            isAbsolute: false as const,
            pathname: decodeURIComponent(new URL(params.href, "http://n").pathname),
            url: params.href,
          };
      const imageByteLimit = Math.min(MAX_IMAGE_BYTES, imageConfig.maximumResponseBody);
      const sourcePath = urlParam.isAbsolute ? null : urlParam.pathname;
      const publicSourcePath =
        sourcePath === null
          ? null
          : basePath && sourcePath !== basePath && !sourcePath.startsWith(`${basePath}/`)
            ? `${basePath}${sourcePath}`
            : sourcePath;
      // Cache hits must not skip source middleware. Coverage is intentionally path-only,
      // including conditional matchers whose headers differ between requests (S3).
      const sourceCoveredByMiddleware =
        publicSourcePath !== null &&
        hasMiddleware &&
        middlewareMayCoverPath(middlewareMatchers, new URL(`${url.origin}${publicSourcePath}`), {
          i18n: routingManifest.i18n,
          basePath,
          trailingSlash: routingManifest.trailingSlash,
        });
      // A CDN hit must not skip source middleware either. This verdict is applied
      // by the inner writeHead wrapper, after routing headers have been merged.
      if (sourceCoveredByMiddleware) onForceCacheControl("no-store");
      const filesystemSourcePath = sourcePath === null ? "" : stripBasePath(sourcePath, basePath);
      const isStaticSource =
        filesystemSourcePath.startsWith("/_next/static/media/") ||
        filesystemSourcePath.startsWith("/_next/static/immutable/media/");

      // The optimizer pipeline as ONE unit of work: acquire the source, sniff it, negotiate the
      // output format, encode. It takes its admission (S32) as an argument because the source
      // read below is the thing being bounded, and it RETURNS an outcome instead of writing to
      // `res` because up to N requests share this one run (runOrJoinImageOptimization).
      //
      // It reads the leader request's `accept` — sound, and not an accident of who arrived
      // first: the single-flight key pins the validated output MIME type, which is the
      // only thing negotiation consults the header for, so every request sharing a key
      // negotiates the same output.
      const optimizeImage = async (
        admission: ImageAdmission,
        previousCacheEntry?: PreviousImageCacheEntry,
      ): Promise<ImageOptimizationOutcome> => {
        // Resolve the image: internal (relative) or external (absolute URL)
        let imageBuffer: Buffer;
        let contentType: string;
        let selfFetchContentType: string | null = null;
        // The upstream's own Cache-Control, when there is an upstream (a route-served or
        // external image). Next raises the response's max-age to it when it asks for
        // longer than images.minimumCacheTTL.
        let upstreamCacheControl: string | null = null;
        let upstreamEtag: string | null = null;

        // Upstream's own `isAbsolute`, decided once by ImageOptimizerCache.validateParams, rather than a
        // second `startsWith("/")` test that could drift from the one that validated it.
        if (!urlParam.isAbsolute) {
          // Internal image: read from filesystem. The path is the url's DECODED PATHNAME
          // (ImageOptimizerCache.validateParams), not the raw url — which is upstream's derivation and
          // the reason `?url=/test.png%23a`, `?url=/test.png%3F` and a trailing `%0A` all
          // resolve to public/test.png the way `next start` does instead of 400ing on a
          // literal `public/test.png#a` miss. resolveWithinRoot below stays the traversal
          // guard, and still has work to do: WHATWG normalization collapses `..` AND
          // `%2e%2e` dot segments (both are "double-dot path segments" to the parser, so
          // `/%2e%2e/x` becomes `/x` — measured), but an ENCODED SEPARATOR does not decode
          // until afterwards, so `/..%2f..%2fpackage.json` reaches here intact and must be
          // refused. Pinned by test in tests/pool-server/index.image.test.ts.
          const decodedImagePath = urlParam.pathname;
          const filesystemImagePath = stripBasePath(decodedImagePath, basePath);
          const publicImagePath =
            basePath &&
            decodedImagePath !== basePath &&
            !decodedImagePath.startsWith(`${basePath}/`)
              ? `${basePath}${decodedImagePath}`
              : decodedImagePath;
          const publicRoot = path.join(projectDir, "public");
          const staticRoot = path.join(distDir, "static");
          const publicFile = resolveWithinRoot(publicRoot, filesystemImagePath);
          const staticFile = filesystemImagePath.startsWith("/_next/static/")
            ? resolveWithinRoot(staticRoot, filesystemImagePath.slice("/_next/static/".length))
            : null;

          // A null result means the path escaped its root (or contained NUL). For NUL bytes,
          // match `next start` parity ("The requested resource isn't a valid image.") rather than
          // hitting fs APIs with NUL or reporting a traversal wording.
          if (filesystemImagePath.includes("\0")) {
            return {
              kind: "error",
              status: 400,
              body: "The requested resource isn't a valid image.",
            };
          }
          if (
            publicFile === null ||
            (filesystemImagePath.startsWith("/_next/static/") && staticFile === null)
          ) {
            // No exact upstream counterpart: upstream NORMALIZES `..` away in
            // `new URL(url, "http://n")` and then simply misses the file, answering
            // `400 The requested resource isn't a valid image.`. This adapter refuses the
            // traversal outright instead of normalizing it, so it borrows upstream's
            // closest 400 wording rather than inventing one.
            return { kind: "error", status: 400, body: '"url" parameter is not allowed' };
          }

          // S3 (SECURITY + PARITY). Does middleware cover the SOURCE pathname? If so the disk
          // read below would serve bytes middleware was supposed to gate: the sibling fast
          // paths (`/_next/static/`, `/_next/data/`) both refuse to short-circuit a covered
          // path, and this one did not — so `GET /_next/image?url=/gated.png` returned
          // `public/gated.png` even when middleware on `/gated.png` denies the request, and
          // sendImageResponse then made those bytes CDN-cacheable.
          //
          // It is also what `next start` does: upstream's fetchInternalImage
          // (next/server/image-optimizer.ts) resolves a relative source through
          // `this.routerServerHandler` — the FULL request pipeline, middleware included — not
          // a filesystem read. Falling through to the loopback self-fetch below is exactly
          // that re-entry, and it already exists for sources that miss on disk.
          //
          // Path-only coverage (middlewareMayCoverPath) is deliberate: the optimizer's own
          // response is cacheable, so a conditionally-covered source must take the re-entry
          // for every request, not just the ones whose has/missing match (see S2).

          let localImageFile: string | null = null;
          let localImageSize = 0;
          if (!sourceCoveredByMiddleware && existsSync(publicFile)) {
            const publicStat = statSync(publicFile);
            if (!publicStat.isDirectory()) {
              localImageFile = publicFile;
              localImageSize = publicStat.size;
            }
          }
          if (
            !localImageFile &&
            !sourceCoveredByMiddleware &&
            staticFile &&
            existsSync(staticFile)
          ) {
            const staticStat = statSync(staticFile);
            if (!staticStat.isDirectory()) {
              localImageFile = staticFile;
              localImageSize = staticStat.size;
            }
          }

          if (localImageFile) {
            // S42 (AVAILABILITY). Admission reserves MAX_IMAGE_BYTES before source I/O, but the
            // old local fast paths allocated the whole file and only trued-up accounting after
            // the fact. A build-authored oversized public or .next/static image therefore
            // bypassed both the per-image cap and the process-wide reservation. Stat first and
            // refuse it before readFileSync can allocate or block on those bytes.
            if (localImageSize > imageByteLimit) {
              return {
                kind: "error",
                status: 413,
                body: '"url" parameter is valid but internal response is invalid',
              };
            }
            imageBuffer = readFileSync(localImageFile);
          } else {
            // Fetch from ourselves (same-origin relative image, e.g. served by a route).
            // Bound it: a 5s timeout so a slow/hung origin can't pin the request, and the
            // SHARED MAX_IMAGE_BYTES cap (N35) so an oversized body can't exhaust memory —
            // the same number the external path enforces, which it previously did not.
            //
            // The re-entry URL is the RAW validated `url` param, not the decoded pathname:
            // upstream's fetchInternalImage hands the raw url to the full request pipeline,
            // so `?url=%2Fapi%2Fog%3Ftitle%3DX` must reach the route as /api/og?title=X —
            // the decoded pathname has the query stripped and re-decodes `%23`/`%3F` into
            // characters that re-parse as fragment/query separators. basePath is prefixed
            // exactly when the decoded-pathname check above decided it was missing.
            const loopbackUrl =
              publicImagePath === decodedImagePath ? urlParam.url : `${basePath}${urlParam.url}`;
            const selfUrl = `http://127.0.0.1:${getBoundPort()}${loopbackUrl}`;
            const imgRes = await fetch(selfUrl, {
              signal: AbortSignal.timeout(5000),
              // The EXTERNAL path re-validates every redirect hop against the SSRF
              // allowlist; this loopback fetch has no such machinery. Refuse redirects
              // outright rather than let a same-origin route bounce the optimizer to
              // an unvetted target (or back into the optimizer itself).
              redirect: "manual",
            });
            if (imgRes.status >= 300 && imgRes.status < 400) {
              void imgRes.body?.cancel().catch(() => {});
              // Adapter-specific, so the adapter's own wording stays: upstream's internal
              // fetch is in-process and has no redirect to refuse, and 502 says what
              // happened (an upstream we would not follow) better than upstream's generic
              // 500. Only the Content-Type is dropped, for consistency with every other
              // optimizer error.
              return {
                kind: "error",
                status: 502,
                body: "Failed to fetch image: redirect not followed",
              };
            }
            // Deliberately NO `!imgRes.ok` rejection: upstream's `fetchInternalImage` only
            // checks that a status exists and that the body is non-empty, so a route
            // answering 404/500 flows on to the byte sniff and comes back as
            // `400 The requested resource isn't a valid image.` — measured for a missing
            // local file (`?url=/does-not-exist.png`) and for a `%00` in the path, both of
            // which this adapter used to answer with a 404 whose body ECHOED the url.
            // Next’s byte validation below, not this branch, is what keeps an error
            // page's bytes from ever being served back.
            const declaredLen = parseInt(imgRes.headers.get("content-length") ?? "", 10);
            if (Number.isFinite(declaredLen) && declaredLen > imageByteLimit) {
              void imgRes.body?.cancel().catch(() => {});
              return {
                kind: "error",
                status: 413,
                body: '"url" parameter is valid but internal response is invalid',
              };
            }
            const streamedBody = await readWebBodyWithLimit(imgRes.body, imageByteLimit);
            if (streamedBody === null) {
              return {
                kind: "error",
                status: 413,
                body: '"url" parameter is valid but internal response is invalid',
              };
            }
            if (streamedBody.length === 0) {
              // Upstream's `mocked.res.buffers.length === 0` branch.
              return {
                kind: "error",
                status: 400,
                body: '"url" parameter is valid but internal response is invalid',
              };
            }
            imageBuffer = streamedBody;
            // A route-served image has no meaningful extension (e.g. /api/tiny-png) —
            // the response's own Content-Type is the fallback, not an extension guess.
            selfFetchContentType = imgRes.headers.get("content-type");
            upstreamCacheControl = imgRes.headers.get("cache-control");
            upstreamEtag = imgRes.headers.get("etag");
          }
          contentType = selfFetchContentType ?? getContentType(filesystemImagePath);
        } else {
          // External image: only fetch allowlisted http(s) hosts, and only after
          // confirming the host resolves to a public address (SSRF / DNS-rebind guard).
          // The URL was parsed, protocol-checked and allowlist-checked by
          // ImageOptimizerCache.validateParams above; fetchExternalImageSafely re-checks the allowlist
          // (and the public-address rule) for the initial target AND every redirect hop.
          const fetched = await fetchExternalImageSafely(
            urlParam.target,
            imageConfig,
            imageRuntime.isRemoteAllowed,
          );
          if ("error" in fetched) {
            // The reason is logged, never sent — see IMAGE_FETCH_ERROR_RESPONSE.
            console.error(`[pool-server] /_next/image upstream fetch failed: ${fetched.error}`);
            const mapped = IMAGE_FETCH_ERROR_RESPONSE[fetched.error];
            return { kind: "error", status: mapped.status, body: mapped.body };
          }
          if (!fetched.ok) {
            // Upstream forwards the UPSTREAM's status here (an allowlisted host answering
            // 404 gives a 404, measured), and ImageError coerces anything < 400 to 500.
            console.error(
              `[pool-server] /_next/image upstream responded ${fetched.status} for an ` +
                `allowlisted external image`,
            );
            return {
              kind: "error",
              status: fetched.status >= 400 ? fetched.status : 500,
              body: '"url" parameter is valid but upstream response is invalid',
            };
          }
          imageBuffer = fetched.body;
          contentType = fetched.contentType;
          upstreamCacheControl = fetched.cacheControl;
          upstreamEtag = fetched.etag;
        }

        // S32: the source is resident from here on, so replace the worst-case reservation with
        // what it actually costs. One call for every branch above — a disk read, a loopback
        // self-fetch and an external fetch all end up holding exactly one buffer.
        admission.settleSourceBytes(imageBuffer.length);

        try {
          const image = await imageRuntime.optimize(
            imageBuffer,
            contentType,
            upstreamCacheControl,
            upstreamEtag,
            params,
            previousCacheEntry,
          );
          return { kind: "image", image, isStatic: isStaticSource };
        } catch (error) {
          if (error instanceof imageRuntime.upstream.ImageError) {
            return { kind: "error", status: error.statusCode, body: error.message };
          }
          throw error;
        }
      };

      const optimizeKey = JSON.stringify([distDir, imageVariantKey(params)]);

      let outcome: ImageOptimizationOutcome;
      try {
        outcome = await runOrJoinImageOptimization(optimizeKey, async () => {
          if (sourceCoveredByMiddleware) {
            // S32(a): admission BEFORE the source read for uncached middleware-covered images.
            const admission = await acquireImageAdmission();
            if (!admission) {
              return { kind: "error", status: 503, body: "Image optimization unavailable" };
            }
            try {
              return await optimizeImage(admission);
            } catch (error) {
              if (error instanceof imageRuntime.upstream.ImageError) {
                return { kind: "error", status: error.statusCode, body: error.message };
              }
              throw error;
            } finally {
              admission.release();
            }
          }

          // Move admission INSIDE the miss/SWR loader so cache HITs never acquire admission
          // and are never shed with 503 when upstream fetches/encodes are saturated.
          const pendingWaitUntil = new Set<Promise<unknown>>();
          let loaderAdmission: ImageAdmission | undefined;
          let released = false;
          const releaseLoaderAdmission = () => {
            if (released || !loaderAdmission) return;
            released = true;
            loaderAdmission.release();
          };
          let loaderCompleted = false;
          let cacheGetSettled = false;
          const maybeReleaseAdmission = () => {
            if (cacheGetSettled && loaderCompleted && pendingWaitUntil.size === 0) {
              releaseLoaderAdmission();
            }
          };

          try {
            const cache = await getImageCache();
            const cached = await cache.get(
              params,
              async (previous) => {
                const admission = await acquireImageAdmission();
                if (!admission) {
                  throw new imageRuntime.upstream.ImageError(503, "Image optimization unavailable");
                }
                loaderAdmission = admission;
                try {
                  const generated = await optimizeImage(admission, previous);
                  if (generated.kind === "error") {
                    throw new imageRuntime.upstream.ImageError(generated.status, generated.body);
                  }
                  return generated.image;
                } finally {
                  loaderCompleted = true;
                  maybeReleaseAdmission();
                }
              },
              (work) => {
                // Track EVERY background promise (cache writes & SWR refreshes) in a per-invocation
                // Set and in global imageCacheWork; release admission idempotently once all settle.
                const tracked = Promise.resolve(work)
                  .catch(() => undefined)
                  .finally(() => {
                    pendingWaitUntil.delete(tracked);
                    imageCacheWork.delete(tracked);
                    maybeReleaseAdmission();
                  });
                pendingWaitUntil.add(tracked);
                imageCacheWork.add(tracked);
              },
            );
            return {
              kind: "image",
              image: cached.image,
              isStatic: isStaticSource,
              cacheStatus: cached.status,
            };
          } catch (error) {
            if (error instanceof imageRuntime.upstream.ImageError) {
              return { kind: "error", status: error.statusCode, body: error.message };
            }
            throw error;
          } finally {
            cacheGetSettled = true;
            if (!loaderAdmission && pendingWaitUntil.size === 0) {
              // Cache HIT or cache init failure — no admission was ever acquired.
            } else {
              maybeReleaseAdmission();
            }
          }
        });
      } catch {
        console.error("[pool-server] Image optimization failed");
        if (!res.headersSent) {
          sendImageError(res, 500, "Image optimization failed");
        }
        return;
      }
      if (outcome.kind === "error") {
        sendImageError(res, outcome.status, outcome.body);
        return;
      }
      // Everything request-SPECIFIC happens here, outside the shared work: If-None-Match → 304,
      // HEAD, and the Content-Disposition filename (derived from `?url=`, which is in the key).
      // The writeHead wrapper still forces middleware-covered images to no-cache (S3/M13).
      const policy = outcome.isStatic
        ? "public, max-age=315360000, immutable"
        : `public, max-age=${outcome.image.maxAge}, must-revalidate`;
      for (const [key, value] of Object.entries(cdnCacheTag(policy, buildId)))
        res.setHeader(key, value);
      imageRuntime.send(req, res, imageUrl, outcome.image, outcome.isStatic, outcome.cacheStatus);
    },

    async drainPendingWork(): Promise<void> {
      await Promise.allSettled(imageCacheWork);
    },
  };
}
