// src/pool-server/loopback-invoker.ts
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { splitCookiesString } from "next/dist/server/web/utils.js";
import { hasNonSharedCacheHeaders } from "../cache-control.js";
import { decodeNextPathname } from "../next-runtime/pathname.js";
import {
  INTERNAL_DISPATCH_HEADERS,
  parseForwardedProtocol,
  parseRequestUrl,
  queryFromUrl,
  requestTargetPathname,
} from "../routing-common.js";
import { withSuppressedTracing } from "../telemetry.js";
import type { HandlerLoader } from "./handler-loader.js";
import {
  ClientAbortError,
  DeadlineExceededError,
  NEXT_REQUEST_META,
  REQUEST_HEAD_TIMEOUT_MS,
  abortOnClientClose,
  restateFramingHeaders,
} from "./proxy.js";

export const PRERENDER_DEPLOY_CACHE_CONTROL = "public, max-age=0, must-revalidate";
export const HANDLER_TIMEOUT_MS = REQUEST_HEAD_TIMEOUT_MS;
const LOCAL_INVOCATION_HEADER = "x-adapter-k8s-local-invocation";

type LocalLoopbackHandler = (req: IncomingMessage, res: ServerResponse) => void;

interface LocalLoopbackInvocation {
  asyncResource: AsyncResource;
  handler: LocalLoopbackHandler;
}

interface LocalHandlerLoopback {
  handlers: Map<string, LocalLoopbackInvocation>;
  port: number;
}

let localHandlerLoopbackPromise: Promise<LocalHandlerLoopback> | undefined;
// Bodyless reads cannot leave a partially-consumed request parser behind. Reuse their connection
// to remove the remaining TCP handshake from ordinary page/RSC traffic, while mutation and PPR
// resume invocations keep a private agent below. Bound idle sockets so burst concurrency cannot
// turn into a permanent per-process fd floor.
const localReadLoopbackAgent = new Agent({ keepAlive: true, maxFreeSockets: 64 });

/**
 * One loopback listener per pool process. Generated Next entrypoints require real Node
 * IncomingMessage/ServerResponse objects, but allocating and closing a TCP listener for every
 * render adds measurable fixed latency. An opaque header selects the per-invocation closure; the
 * listener removes it before user code runs. Connections carrying a body remain invocation-scoped:
 * generated action entrypoints may attach parser state, and sharing one of those sockets across
 * renders broke Server Actions. Proven-bodyless GET/HEAD requests may use the bounded read agent.
 */
function localHandlerLoopback(): Promise<LocalHandlerLoopback> {
  localHandlerLoopbackPromise ??= new Promise<LocalHandlerLoopback>((resolve, reject) => {
    const handlers = new Map<string, LocalLoopbackInvocation>();
    const server = createServer((req, res) => {
      const rawInvocationId = req.headers[LOCAL_INVOCATION_HEADER];
      delete req.headers[LOCAL_INVOCATION_HEADER];
      const invocationId = Array.isArray(rawInvocationId) ? rawInvocationId[0] : rawInvocationId;
      const invocation = invocationId ? handlers.get(invocationId) : undefined;
      if (!invocation) {
        res.writeHead(404, { connection: "close", "content-type": "text/plain; charset=utf-8" });
        res.end("Unknown local invocation");
        return;
      }
      // A persistent server's async resources outlive the request that created the listener.
      // Re-enter the invocation's captured context so Next/Otel/AsyncLocalStorage state cannot
      // become pinned to that first request and leak into every later render in this process.
      invocation.asyncResource.runInAsyncScope(invocation.handler, undefined, req, res);
    });
    // This listener and its clients live in the same process. Let the agents own idle
    // connection lifetime: reads retain at most 64 free sockets; mutation/PPR agents are
    // destroyed after their invocation. Node's default server idle timer raced reuse at
    // six-second probe gaps during live cutovers, resetting requests before their handler
    // ran (ECONNRESET -> 500). Removing that timer avoids the race without replaying handlers
    // or imposing an inactivity timeout on legitimate response streams.
    server.keepAliveTimeout = 0;
    const startupError = (error: Error): void => {
      localHandlerLoopbackPromise = undefined;
      reject(error);
    };
    server.once("error", startupError);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        startupError(new Error("Failed to allocate shared loopback port"));
        return;
      }
      server.off("error", startupError);
      server.on("error", (error) => {
        console.error("[pool-server] shared loopback listener failed:", error);
      });
      server.unref();
      resolve({ handlers, port: address.port });
    });
  });
  return localHandlerLoopbackPromise;
}

function toNodeHeaders(req: IncomingMessage): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "undefined") continue;
    headers[key] = value;
  }
  return headers;
}

// Convert a web `Headers` to a Node headers object, preserving multiple Set-Cookie
// values as an array. `Headers.entries()` collapses repeated Set-Cookie into a single
// comma-joined string, which would drop all but the last cookie once written to a client.
export function webHeadersToNodeHeaders(webHeaders: Headers): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of webHeaders.entries()) {
    const lower = key.toLowerCase();
    if (lower === "set-cookie") continue;
    // N39: Next transports cache tags between an entrypoint and the incremental cache in this
    // header. It is internal bookkeeping, it exposes route/tag structure, and `next start` removes
    // it before the public response. writeInnerResponse and the manifest serve each deleted it
    // with an explicit "never forward it to clients" comment, but EVERY web-`Response` boundary —
    // edge routes, `Response`-returning handlers, render404/renderError, rule/middleware redirects
    // and middleware-authored bodies — passed it through. One rule, at the single conversion point
    // all of them share.
    if (lower === "x-next-cache-tags") continue;
    headers[key] = value;
  }
  const setCookies = webHeaders
    .getSetCookie()
    .flatMap((maybeCompoundCookie) => splitCookiesString(maybeCompoundCookie));
  if (setCookies.length > 0) headers["set-cookie"] = setCookies;
  return headers;
}

// The client's real scheme as witnessed by x-forwarded-proto, or undefined when the header is
// absent or carries anything other than one of the two real schemes (e.g. a spoofed
// `javascript:`). Exported so websocket-upgrade.ts derives the handshake's same-origin authority
// from the same witness this file uses — an https site behind the TLS-terminating load balancer
// must compare a browser's `Origin: https://…` against `https://…`, not against the plain-http
// scheme of the pool's own socket.
//
// S25. The LEFTMOST value wins, and pinning that down is the whole reason the parse is
// centralized here. Both supported topologies OVERWRITE, so a single element is what actually
// arrives and every reading of it is byte-identical; element order only decides what happens in a
// topology that APPENDS, and there the leftmost element is the client-facing one:
//   • RFC 7239 §4 — the standardized form of this field, and the equivalent MDN points at —
//     orders its element list client-first, so the `proto` of the connection the client actually
//     made is the FIRST element. De-facto `x-forwarded-proto` follows the `X-Forwarded-For`
//     convention it was cloned from, which is client-first for the same reason: each proxy
//     appends what it saw on the connection IT received. The hop that terminates TLS is the
//     OUTERMOST one, so it contributes the LEFTMOST element, while an appending intermediary
//     between it and this pool saw the already-decrypted plaintext leg and contributes the
//     rightmost. "The last hop to write it" and "the trusted edge" are therefore opposite ends of
//     an appended chain — reading the rightmost element derives `http` for an https site behind a
//     TLS-terminating outer LB, which is a 403 on every browser `wss://` handshake against the
//     app's own origin (webSocketRequestAuthority), an `http://` initURL, and a same-origin
//     middleware redirect emitted absolute with the wrong scheme.
//   • Leftmost is also what the ecosystem reads and what operators configure against: Express's
//     `req.protocol` takes the substring before the first comma.
//
// What a leftmost read gives up is a client PREPENDING an element of its own in an appending
// topology (client sends `https`, a hop appends `http`, leftmost → https). That buys an attacker
// nothing reachable. The value is load-bearing only for this request's own derived scheme, and
// the single security decision it feeds — websocket-upgrade.ts's same-origin `Origin` check —
// exists to stop a hostile WEB PAGE, which cannot put a request header on a WebSocket handshake
// at all (the browser WebSocket API admits no custom headers) and cannot get one past CORS
// preflight elsewhere. A non-browser client is not constrained by `Origin` in the first place, so
// moving the scheme gains it nothing either. An unreachable spoof does not justify a permanent
// 403 for a legitimate topology, so the fail-safe direction here is the ecosystem's ordering.
//
// Both EMITTED topologies overwrite, which is why any of this is only a requirement on
// operator-supplied ingress (docs/targets.md):
//   • Generic provider (Envoy Gateway / the emitted Envoy in front of the pool): Envoy's HCM
//     documents that downstream `x-forwarded-proto` headers are trusted only when
//     `xff_num_trusted_hops` is non-zero, and that when it is zero the downstream
//     `x-forwarded-proto` and `:scheme` are SET from whether the downstream connection is TLS.
//     Nothing the adapter emits configures that knob (see client-traffic-policy.ts: the only
//     ClientTrafficPolicy knob emitted is escapedSlashesAction) and integration/envoy.yaml sets
//     no XFF knob either, so the zero default applies and Envoy overwrites with a single value.
//   • GKE / GXLB: the load-balancer header documentation is explicit that X-Forwarded-For is
//     appended to and specifies X-Forwarded-Proto as a single `[http | https]` value, but it does
//     NOT state overwrite-vs-append for it. That is the same gap routing-common.ts's
//     PROOF_COVERED_CONTEXT_HEADERS operational note already records for this header.
//
// A garbage leftmost element yields undefined rather than falling further right: junk in the
// client-facing position means there is no witness, and an https site must not be derived from a
// hop that only ever saw the plaintext leg. Empty elements are skipped (no hop writes an empty
// scheme). Comparison is case-insensitive because URI schemes are (RFC 3986 §3.1) and treating
// `HTTPS` as unknown silently downgrades the derived scheme; it grants nothing extra, since a
// client that can write `HTTPS` can write `https`. The proof binds the RAW wire bytes
// (routing-common.ts), so none of this parsing is part of the covered value.
//
// One asymmetry no reading here can fix, which docs/targets.md states as the operator
// requirement instead: Next's own base-server derives `isHttps` from
// `xForwardedProto === "https"` — an EXACT single value (node_modules/next/dist/server/
// base-server.js) — so on ANY comma-joined chain Next itself reads http regardless of which
// element this picks. A multi-valued chain is a misconfigured ingress for the whole app, not
// just for this witness.
export function validatedForwardedProtocol(req: IncomingMessage): "http" | "https" | undefined {
  return parseForwardedProtocol(req.headers["x-forwarded-proto"]);
}

// Effective public scheme of a request that reached this pool. TLS terminates at the load
// balancer (GXLB) which stamps x-forwarded-proto, so the pool's own socket is always plain
// http — the forwarded value is the only witness of the client's real scheme.
export function requestProtocol(req: IncomingMessage): "http" | "https" {
  return validatedForwardedProtocol(req) ?? "http";
}

// Write a chunk to the client, bailing out if the socket has gone away. Returns false
// when streaming should stop (socket destroyed/ended), true when it's safe to continue.
export async function writeChunkSafely(res: ServerResponse, chunk: Buffer): Promise<boolean> {
  if (res.writableEnded || res.destroyed) return false;
  let flushed: boolean;
  try {
    flushed = res.write(chunk);
  } catch {
    return false;
  }
  if (!flushed) {
    // Wait for drain, but stop waiting if the socket closes/errors first (else we hang).
    await new Promise<void>((resolve) => {
      const done = () => {
        res.off("drain", done);
        res.off("close", done);
        res.off("error", done);
        resolve();
      };
      res.once("drain", done);
      res.once("close", done);
      res.once("error", done);
    });
  }
  return !res.writableEnded && !res.destroyed;
}

// Exported for unit tests (PPR shell/resume set-cookie merge is pinned there).
export function mergeResponseHeaders(
  prefix: Record<string, string | string[]> | undefined,
  response: IncomingMessage["headers"],
): Record<string, string | string[] | undefined> {
  const merged: Record<string, string | string[] | undefined> = {};
  // HTTP field names are case-insensitive. PPR shell metadata preserves the casing emitted at
  // build time, while Node normalizes the resume response to lowercase. A plain object spread
  // therefore sends both `Link` and `link`, doubling React's configured header budget and possibly
  // overflowing Node's HTTP parser. Normalize at the shell/resume boundary and let the live resume
  // value replace the persisted copy, matching a normal single-render response.
  for (const headers of [prefix, response]) {
    if (!headers) continue;
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase();
      // Set-Cookie is the one header that must never be folded: the PPR shell and the
      // resume stream are two responses merged into one client answer, and each may
      // carry its own cookies. Wholesale replacement (the normal rule above) silently
      // drops the shell's cookies — append instead.
      if (lower === "set-cookie" && merged["set-cookie"] !== undefined) {
        const existing = merged["set-cookie"];
        const combined = Array.isArray(existing) ? [...existing] : [existing!];
        if (Array.isArray(value)) combined.push(...value);
        else if (value !== undefined) combined.push(value);
        merged["set-cookie"] = combined;
      } else {
        merged[lower] = value;
      }
    }
  }
  return merged;
}

async function writeInnerResponse(
  outerRes: ServerResponse,
  innerRes: IncomingMessage,
  forceStatus?: number,
  prefix?: {
    body: Buffer;
    headers?: Record<string, string | string[]>;
    status?: number;
  },
  normalizePrerenderCacheControl = false,
  // Option D: a pending canonical-resume response whose body is APPENDED after the inner
  // (shell) body. Headers were already sent with the shell, so the tail's headers are
  // discarded; a failed/errored tail (null or status >= 400) degrades to shell-only.
  resumeSuffix?: Promise<IncomingMessage | null>,
  // A build-time fallback artifact backs this route (pprRoutes membership) — feeds the
  // x-vercel-cache verdict when the entrypoint owns the serve (see the classifier below).
  buildFallbackBacked = false,
  // Seen-key registry verdict — a repeat serve of a known platform cache key is HIT
  // regardless of how the bytes were produced.
  platformCacheSeen?: boolean,
): Promise<void> {
  // A direct adapter entrypoint can produce either of two valid shapes from postponed state:
  // a resume tail (which needs the persisted shell prepended), or a complete HTML document (the
  // partial-fallback chain already replayed its prelude). Peek at the first chunk before committing
  // headers so we do not concatenate two documents for the latter shape.
  //
  // N36: peek ONLY when there is a shell to decide about. This wait used to be unconditional,
  // which withheld the response head until the handler produced its first BODY byte — measured
  // 1213 ms to headers for a handler that flushes at 0 ms and writes at 1200 ms, where
  // `next start` sends the head at +14 ms (so an EventSource/SSE consumer connects immediately
  // instead of hanging until the first event). Nothing else in this function needs the chunk:
  // `handlerRenderedDocument` is already gated on `!!prefix`.
  const iterator = innerRes[Symbol.asyncIterator]();
  let firstChunk: Buffer | undefined;
  if (prefix) {
    const first = await iterator.next();
    firstChunk = first.done ? undefined : Buffer.from(first.value as Buffer);
  }
  const handlerRenderedDocument =
    !!prefix &&
    !!firstChunk &&
    /^\s*(?:<!doctype\s+html(?:\s[^>]*)?>|<html(?:\s|>))/i.test(
      firstChunk.toString("utf8", 0, Math.min(firstChunk.length, 256)),
    );
  const effectivePrefix = handlerRenderedDocument ? undefined : prefix;
  const headers = mergeResponseHeaders(effectivePrefix?.headers, innerRes.headers);
  // The same HTTP field must not be forwarded twice. On a shared-cache MISS, Next's generated
  // app-page template appends the freshly captured cache-entry headers onto a response whose
  // streaming render already set them (React's onHeaders `link` preload budget being the
  // observable victim: the loopback response carries two identical `link` fields, which Node
  // folds into one comma-joined value of double the length — blowing the app's configured
  // reactMaxHeadersLength budget at the client). Collapse EXACT-duplicate repeats using the
  // raw (unfolded) header list; distinct values and set-cookie are never touched.
  const rawHeaders = innerRes.rawHeaders ?? [];
  const seenRawValues = new Map<string, string[]>();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toLowerCase();
    const values = seenRawValues.get(name) ?? [];
    values.push(rawHeaders[i + 1]!);
    seenRawValues.set(name, values);
  }
  for (const [name, values] of seenRawValues) {
    if (name === "set-cookie" || values.length < 2) continue;
    if (values.every((v) => v === values[0])) headers[name] = values[0]!;
  }
  // Next uses this header to transport cache tags between its entrypoint and incremental cache.
  // It is internal bookkeeping, can expose route/tag structure, and `next start` removes it before
  // the public response. The adapter owns that server boundary, so never forward it to clients.
  delete headers["x-next-cache-tags"];
  // Platform cache status (plans/prerender-matrix-catchup.md Phase 1). The pool IS the
  // platform in the deploy harness and in production, and upstream's prerender-matrix suite
  // asserts `x-vercel-cache` with these semantics: PRERENDER = a BUILD fallback artifact
  // answered a never-seen key (the prepended shell); HIT = a stored entry answered (Next's
  // cache said HIT/STALE — STALE still served stored bytes); MISS = blocking generation
  // with no servable fallback (an Option-D live resume is exactly that: no build artifact
  // existed, the document rendered per-request). An entrypoint-supplied verdict wins.
  if (headers["x-vercel-cache"] === undefined) {
    const nextCache = String(headers["x-nextjs-cache"] ?? "");
    headers["x-vercel-cache"] = platformCacheSeen
      ? // Repeat serve of a known platform key: HIT even when the entry contributes zero
        // bytes and the document re-renders (the matrix's empty-entry sharing contract).
        "HIT"
      : effectivePrefix
        ? "PRERENDER"
        : nextCache === "HIT" || nextCache === "STALE"
          ? "HIT"
          : (nextCache === "MISS" || headers["x-nextjs-postponed"] !== undefined) &&
              buildFallbackBacked
            ? // A BUILD fallback artifact answered this serve. Two measured shapes: Next
              // reports x-nextjs-cache MISS (it rendered over the fallback and cached just
              // now), or — fresh-key shell+resume — the response carries only
              // `x-nextjs-postponed: 1` with no cache verdict at all. Both are PRERENDER
              // by the platform contract. Cached entries keep HIT:
              // the HIT/STALE arm above runs first.
              "PRERENDER"
            : "MISS";
  }
  // The combined response is shell bytes followed by resume bytes, so neither
  // component's content length describes the final body.
  if (effectivePrefix || resumeSuffix) delete headers["content-length"];
  // Entrypoints emit origin-oriented s-maxage/private cache directives for
  // incremental responses. In adapter deploy mode the platform cache owns ISR,
  // while the browser-facing response must always revalidate. Next marks this
  // response class explicitly, so avoid altering SSR, APIs, or user headers.
  // `x-nextjs-prerender` marks the same class: a cache-miss render of a prerenderable
  // route carries it WITHOUT `x-nextjs-cache`, and its `cache-control: s-maxage=31536000`
  // previously passed through untagged — Cloud CDN stored it for a year and tag-based
  // cutover invalidation could never purge it (M13 stale-apex incident, stamping side).
  // Only CDN-storable directives are rewritten: a prerender-marked response the entry
  // already declared uncacheable (PPR documents are `private, no-cache, no-store`) keeps
  // that stricter verdict — this guard exists to stop long-lived leaks, not to loosen.
  const innerCacheControl = String(headers["cache-control"] ?? "");
  const uncacheableAlready = /\b(?:no-store|no-cache|private)\b/i.test(innerCacheControl);
  const prerenderLeaksCacheable =
    headers["x-nextjs-prerender"] !== undefined && !uncacheableAlready;
  // N30 (SECURITY/CACHE): `x-nextjs-postponed` marks the same leak class and was NOT in this
  // guard. A postponed response is an UNFINISHED shell whose dynamic holes stream per request,
  // and it need carry neither `x-nextjs-cache` nor `x-nextjs-prerender` — so a minimal-mode
  // entrypoint's `s-maxage=31536000` passed straight through, untagged, and Cloud CDN kept an
  // incomplete document for a year that no cutover tag invalidation could purge (M13 class).
  // `next start` answers a PPR document `private, no-cache, no-store, max-age=0,
  // must-revalidate` (measured). Same one-directional rule as the prerender guard above: a
  // response the entry already declared uncacheable keeps its stricter verdict.
  const postponedLeaksCacheable =
    headers["x-nextjs-postponed"] !== undefined && !uncacheableAlready;
  if (
    normalizePrerenderCacheControl ||
    headers["x-nextjs-cache"] !== undefined ||
    prerenderLeaksCacheable ||
    postponedLeaksCacheable
  ) {
    headers["cache-control"] = PRERENDER_DEPLOY_CACHE_CONTROL;
    delete headers["cache-tag"];
  }
  outerRes.writeHead(forceStatus ?? effectivePrefix?.status ?? innerRes.statusCode ?? 200, headers);
  // N36: writeHead alone does not put the head on the wire — Node holds the header bytes until
  // the first body write, so a stream whose first chunk is seconds away still had its head
  // withheld even after the peek was removed. In `next start` the app's own `res.flushHeaders()`
  // acts on the socket response directly; here the app flushed the LOOPBACK response, so the
  // adapter has to carry that flush across the boundary. (No-op when a prefix body follows
  // immediately below, and harmless for fixed-length responses beyond one extra small segment.)
  if (typeof (outerRes as { flushHeaders?: unknown }).flushHeaders === "function") {
    outerRes.flushHeaders();
  }
  if (effectivePrefix && !(await writeChunkSafely(outerRes, effectivePrefix.body))) {
    innerRes.destroy();
    return;
  }
  if (firstChunk && !(await writeChunkSafely(outerRes, firstChunk))) {
    innerRes.destroy();
    return;
  }
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    const canContinue = await writeChunkSafely(outerRes, next.value as Buffer);
    if (!canContinue) {
      // Client is gone — stop reading the inner response and let it be discarded.
      innerRes.destroy();
      return;
    }
  }
  if (resumeSuffix) {
    const tail = await resumeSuffix.catch(() => null);
    if (tail && (tail.statusCode ?? 500) < 400) {
      for await (const chunk of tail) {
        if (!(await writeChunkSafely(outerRes, chunk as Buffer))) {
          tail.destroy();
          return;
        }
      }
    } else if (tail) {
      // Error tail: never forward the body, but drain it so the loopback socket closes.
      tail.resume();
    }
  }
  if (!outerRes.writableEnded) outerRes.end();
}

export type Render404 = (
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl?: { pathname?: string | null; query?: Record<string, unknown> },
  setHeaders?: boolean,
) => Promise<void>;

export type RenderError = (
  req: IncomingMessage,
  res: ServerResponse,
  error: Error,
) => Promise<void>;

export type Revalidate = (config: {
  urlPath: string;
  headers: Record<string, string | string[]>;
  opts: { unstable_onlyGenerated?: boolean };
}) => Promise<void>;

export async function writeWebResponseToNode(
  res: ServerResponse,
  response: Response,
  forceStatus?: number,
  method?: string,
): Promise<void> {
  res.writeHead(forceStatus ?? response.status, webHeadersToNodeHeaders(response.headers));
  // HEAD responses must never stream or drain a producer body: Node silently discards `res.write()`
  // bytes on HEAD and returns true, so iterating `reader.read()` would keep an interval/SSE
  // producer running until completion (or forever). Cancel immediately so the producer stops.
  const effectiveMethod = (
    method ?? (res as { req?: { method?: string } }).req?.method
  )?.toUpperCase();
  if (effectiveMethod === "HEAD") {
    if (response.body) void response.body.cancel().catch(() => undefined);
    if (!res.writableEnded) res.end();
    return;
  }
  if (response.body) {
    const reader = response.body.getReader();
    let completed = false;
    // Cancel the ReadableStream immediately on client disconnect (e.g. hard TCP RST) even while
    // `reader.read()` is awaiting the next chunk — otherwise an idle SSE/streaming producer stays
    // alive until it happens to enqueue another chunk.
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
        const { done, value } = await reader.read();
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
}

export async function invokeLocalHandlerOverHttp({
  handler,
  req,
  res,
  matchedPathname,
  routeMatches,
  bufferedBody,
  invocationPath,
  routeParamPathname,
  invocationQuery,
  mergeInvocationQueryIntoUrl = false,
  responsePrefix,
  invocationHeaders,
  discardResponse,
  minimalMode = false,
  normalizePrerenderCacheControl = false,
  forceStatus,
  invokeStatus,
  render404,
  renderError,
  revalidate,
  i18nLocales,
  handlerTimeoutMs = HANDLER_TIMEOUT_MS,
  executionTimeoutMs,
  capturePostponedState = false,
  onPersistCacheEntry,
  buildFallbackBacked = false,
  platformCacheSeen,
}: {
  handler: HandlerLoader extends { load(outputId: string): Promise<infer T> } ? T : never;
  req: IncomingMessage;
  res: ServerResponse;
  matchedPathname: string;
  routeMatches: Record<string, string> | null;
  bufferedBody: Buffer | undefined;
  /** Concrete internal rewrite target. The loopback request keeps the public URL; this target is
   * supplied through documented request metadata for route params/query resolution. */
  invocationPath?: string;
  /** Concrete route selected by routing before it is mapped back to an executable dynamic output.
   * This may retain an i18n prefix that invocationPath intentionally removes from handler URL
   * metadata. Use it only to recover dynamic params from the output template. */
  routeParamPathname?: string;
  /** Query resolved by @next/routing, excluding internal capture placeholders. */
  invocationQuery?: Record<string, string | string[]>;
  /** App ROUTE handlers only: fold the rewrite's invocation query onto the PUBLIC request URL.
   * `NextRequestAdapter.fromNodeNextRequest` builds `request.nextUrl` purely from the request
   * URL, so this is the only channel a route handler has for rewrite-added search params. */
  mergeInvocationQueryIntoUrl?: boolean;
  /** Build-time PPR shell prepended to the handler's resumed render stream. */
  responsePrefix?: {
    filePath?: string;
    /** In-memory shell bytes (a materialized platform-cache entry) — wins over filePath. */
    content?: Buffer;
    headers?: Record<string, string | string[]>;
    status?: number;
  };
  /** Headers prescribed by the build output's internal invocation chain (for example next-resume). */
  invocationHeaders?: Record<string, string>;
  /** Drain the entrypoint response without forwarding it. Used only by the explicitly E2E-gated
   * platform-cache simulation to let a segment prefetch schedule a background shell fill. */
  discardResponse?: boolean;
  /** Next direct-entrypoint runtime mode. False is reserved for the E2E filesystem stand-in. */
  minimalMode?: boolean;
  /** The adapter knows this Pages response is backed by a prerender even when the generated direct
   * entrypoint omits x-nextjs-cache. Keep mutable ISR in Valkey, not Cloud CDN. */
  normalizePrerenderCacheControl?: boolean;
  /** Override the response status regardless of what the handler set — used to make a not-found
   * render return 404 even when the underlying page handler (e.g. Pages Router `/404`) renders 200. */
  forceStatus?: number;
  /** Status supplied to Next's internal error entrypoint through documented request metadata. */
  invokeStatus?: number;
  /** Adapter-provided 404 renderer used when a Pages handler returns `notFound: true`. */
  render404?: Render404;
  /** Adapter-provided error renderer used when an entrypoint throws before sending a response. */
  renderError?: RenderError;
  /** In-process on-demand revalidation, matching Next's documented requestMeta contract. */
  revalidate?: Revalidate;
  /** Pages i18n locale prefixes are protocol routing state, not dynamic page params. */
  i18nLocales?: string[];
  /** N37: bound on time-to-response-head for this invocation. See HANDLER_TIMEOUT_MS. */
  handlerTimeoutMs?: number;
  /** Next output maxDuration. Unlike the head timeout, this remains active while streaming. */
  executionTimeoutMs?: number;
  /**
   * Option D: for a shell-less PPR-capable route running minimal, swap the inert onCacheEntryV2 stub for a
   * capturing one (same signature, still returns false — the callback's PRESENCE is part of
   * the measured baseline and must never vary, only its body). If the render then postpones
   * (`x-nextjs-postponed: 1`), the pool performs the platform half itself: POST the captured
   * state back to the same entrypoint with `next-resume: 1` (the canonical resume contract,
   * app-page.ts:384-406 — gated on header+method, NOT on minimal mode) and append the resumed
   * stream after the shell. Runtime discrimination: a render that does not postpone is never
   * touched, which is what the build-time signal could not provide (rev 3).
   */
  capturePostponedState?: boolean;
  /**
   * Optional persistence sink for minimal-mode `onCacheEntryV2` callbacks on fully-keyed
   * shell-less PPR routes (`fallback: null`). Invoked ONLY with validated, cacheable,
   * pre-resume `APP_PAGE` entries (non-error, `revalidate !== 0`, non-dynamic static HTML).
   * Failing open: errors are logged and never abort the foreground response.
   */
  onPersistCacheEntry?: (
    data: Record<string, unknown>,
    cacheControl?: { revalidate?: number | false; expire?: number },
  ) => Promise<void>;
  /** pprRoutes membership: a build fallback artifact backs this route (x-vercel-cache). */
  buildFallbackBacked?: boolean;
  /** Seen-key registry verdict: this platform cache key was served before (→ HIT). */
  platformCacheSeen?: boolean;
}): Promise<void> {
  // Option D applies only to MINIMAL invocations: a non-minimal render is resumed inline by
  // Next itself (app-page.ts:2038), so capturing there would only risk a duplicate resume.
  const captureActive = capturePostponedState && minimalMode;
  const loopback = await localHandlerLoopback();
  await new Promise<void>((resolve, reject) => {
    // Option D: the postponed state of a live minimal-mode render, observed (never consumed)
    // through the documented onCacheEntryV2 callback. Written at most once per invocation.
    let capturedPostponed: string | undefined;
    const pendingWaitUntil = new Set<Promise<void>>();
    const trackWaitUntil = (waitable: Promise<unknown>): void => {
      const observed: Promise<void> = Promise.resolve(waitable)
        .then(() => undefined)
        .catch((error): void => {
          console.error(`[pool-server] background work failed for ${matchedPathname}:`, error);
        })
        .finally(() => {
          pendingWaitUntil.delete(observed);
        });
      pendingWaitUntil.add(observed);
    };
    const settleWaitUntil = async (): Promise<void> => {
      // A settled callback can enqueue another callback, so drain to a fixed point. The response
      // has already been streamed to the client; this only keeps the invocation/server lifecycle
      // alive until Next's cache writes, revalidations, and after() work have completed.
      while (pendingWaitUntil.size > 0) {
        // Snapshot the Set: callbacks may delete themselves and enqueue more work while this
        // batch settles; the outer loop deliberately picks up the next fixed-point batch.
        // oxlint-disable-next-line unicorn/no-useless-spread
        await Promise.all([...pendingWaitUntil]);
      }
    };
    const invocationId = randomUUID();
    const invocationAsyncResource = new AsyncResource("adapter-k8s:local-handler");
    const method = req.method?.toUpperCase() ?? "GET";
    const bodylessRead =
      method === "GET" &&
      bufferedBody === undefined &&
      req.headers["content-length"] === undefined &&
      req.headers["transfer-encoding"] === undefined &&
      req.headers["next-action"] === undefined &&
      !captureActive;
    // Generated action entrypoints can attach request-body state to a socket. A global agent here
    // caused a successful multipart action to poison the following render and hang until timeout.
    // Reuse is therefore limited to provably bodyless GET reads. HEAD keeps a non-keep-alive
    // private agent because HTTP/1.1 HEAD clients finish as soon as headers arrive — closing the
    // loopback socket signals a streaming handler to stop via `res.on("close")` and prevents
    // returning a still-busy socket to `localReadLoopbackAgent`. PPR capture also stays private so
    // its shell and POST resume share one connection without exposing it to another invocation.
    const invocationAgent = bodylessRead
      ? localReadLoopbackAgent
      : new Agent({ keepAlive: method !== "HEAD" });
    const innerResponseClosures = new Set<Promise<void>>();
    let finished = false;
    const unregister = (): void => {
      if (loopback.handlers.delete(invocationId)) invocationAsyncResource.emitDestroy();
      if (!bodylessRead) invocationAgent.destroy();
    };
    const finishResolve = (): void => {
      if (finished) return;
      finished = true;
      unregister();
      resolve();
    };
    const finishReject = (error: unknown): void => {
      if (finished) return;
      finished = true;
      unregister();
      reject(error);
    };
    const waitForInnerResponses = async (): Promise<void> => {
      if (innerResponseClosures.size > 0) {
        await Promise.all(innerResponseClosures);
      }
    };
    loopback.handlers.set(invocationId, {
      asyncResource: invocationAsyncResource,
      handler: (innerReq, innerRes) => {
        let markClosed!: () => void;
        const closed = new Promise<void>((resolveClosed) => {
          markClosed = resolveClosed;
        });
        innerResponseClosures.add(closed);
        innerRes.once("close", () => {
          innerResponseClosures.delete(closed);
          markClosed();
        });
        void (async () => {
          try {
            // BaseServer sets the render response status before entering an error page. App Router
            // entrypoints read res.statusCode when deciding whether to emit default noindex metadata;
            // requestMeta.invokeStatus alone is not consumed by that direct-entrypoint path.
            if (invokeStatus !== undefined) innerRes.statusCode = invokeStatus;
            // The PPR resume token is set on the OUTER req's meta symbol by the caller
            // (see the pprRoutes branch below). The loopback createServer only carries req/res
            // streaming — `ctx` here is a direct JS argument, so we thread `postponed` through it
            // rather than relying on the symbol surviving the hop (it does not). The generated
            // app-page handler calls setRequestMeta(req, ctx.requestMeta) then reads
            // getRequestMeta(req, 'postponed') and resumes the dynamic holes onto the prebuilt
            // shell, streamed. Spike-proven: injecting just `postponed` streams a correct resume
            // (no minimal mode / resolvedPathname needed). See the PPR/cache-components design doc.
            const outerMeta =
              ((req as IncomingMessage & { [NEXT_REQUEST_META]?: { postponed?: string } })[
                NEXT_REQUEST_META
              ] as { postponed?: string } | undefined) ?? {};
            // The scheme must come from the validated x-forwarded-proto witness: TLS terminates
            // at the load balancer, so hardcoding `http://` here made every absolute redirect a
            // generated App Route entry derives from request.url/nextUrl (initURL below) escape
            // to `http://` on an https deployment (live 307 form-redirect regression).
            const publicRequestUrl = parseRequestUrl(req.url ?? "/", req.headers.host);
            const publicProto = requestProtocol(req);
            if (publicProto !== "http") publicRequestUrl.protocol = `${publicProto}:`;
            const publicRequestPathname = publicRequestUrl.pathname;
            const concreteInvocationPath = manifestPathname(
              invocationPath
                ? requestTargetPathname(invocationPath)
                : (pagesDataRequestPathnameToPagePath(publicRequestPathname, i18nLocales) ??
                    publicRequestPathname),
            );
            const params = extractRouteParams(
              matchedPathname,
              routeMatches,
              routeParamPathname ?? concreteInvocationPath,
            );
            let invocationMeta: Record<string, unknown> = {
              // Always provide the concrete decoded/interpolated target. Direct dynamic requests do
              // not have an `invocationPath`, but the entrypoint still needs this to match the right
              // prerender/fallback record rather than treating the route template as the request.
              resolvedPathname: concreteInvocationPath,
              // Generated App Route handlers use initURL to construct request.nextUrl. Preserve the
              // public host and port for ordinary requests; falling back to bare http://localhost
              // makes an absolute 307/308 form redirect escape to port 80. Server Actions are
              // intentionally excluded: their generated entrypoint owns a separate worker-forwarding
              // URL protocol, and injecting initURL there turns single-pass action redirects into an
              // extra network request (and breaks cross-worker action forwarding).
              ...(req.headers["next-action"] === undefined
                ? { initURL: publicRequestUrl.toString() }
                : {}),
              ...(invocationQuery ? { query: invocationQuery } : {}),
              ...(invokeStatus !== undefined ? { invokeStatus } : {}),
            };
            if (params) invocationMeta.params = params;
            if (publicRequestPathname.includes("/_next/data/")) {
              invocationMeta.isNextDataReq = true;
            }
            if (invocationPath) {
              const target = parseRequestUrl(invocationPath, req.headers.host);
              const targetPathname = manifestPathname(target.pathname);
              // Shared with both resolvers (routing-common.ts) — this was a byte-identical
              // third copy of the repeated-key accumulation, the same duplication class that
              // let Phase 2's output resolution drift from Phase 1's.
              const query = queryFromUrl(target);
              invocationMeta = {
                ...invocationMeta,
                query: invocationQuery ?? query,
                // `matchedPathname`/`outputId` carry the executable route template. The documented
                // request-meta contract instead defines `resolvedPathname` as decoded and with
                // dynamic params interpolated, so it must carry the concrete invocation target.
                resolvedPathname: targetPathname,
                rewrittenPathname: targetPathname,
              };
            }
            const maybeResult = await (handler as any)(innerReq, innerRes, {
              waitUntil(waitable: Promise<unknown>) {
                trackWaitUntil(waitable);
              },
              requestMeta: {
                relativeProjectDir: ".",
                hostname: req.headers.host?.split(":")[0] ?? "127.0.0.1",
                minimalMode,
                outputId: matchedPathname,
                matchedPathname,
                routeMatches,
                ...invocationMeta,
                ...(outerMeta.postponed ? { postponed: outerMeta.postponed } : {}),
                // Cache Components entrypoints use the presence of the documented V2 callback to
                // select adapter/minimal-mode cache semantics (including RDC generation). Returning
                // false means the adapter observed the entry but did not write the HTTP response.
                // Option D: for eligible shell-less PPR routes the same callback also OBSERVES the
                // entry's postponed state (capture only — still returns false, and the callback is
                // present either way so Next's presence-keyed branches cannot vary by eligibility).
                onCacheEntryV2: captureActive
                  ? async (entry: unknown) => {
                      const cacheEntry = entry as
                        | {
                            value?: {
                              kind?: unknown;
                              html?: unknown;
                              rscData?: unknown;
                              postponed?: unknown;
                              headers?: Record<string, string | string[]>;
                              status?: unknown;
                              segmentData?: unknown;
                            };
                            cacheControl?: { revalidate?: number | false; expire?: number };
                          }
                        | undefined;
                      const value = cacheEntry?.value;
                      if (typeof value?.postponed === "string" && value.postponed.length > 0) {
                        capturedPostponed = value.postponed;
                      }
                      // Persist validated pre-resume APP_PAGE entries into the shared incremental
                      // cache (Valkey). Next invokes onCacheEntryV2 before any per-request resume,
                      // so cookies, Authorization, and dynamic holes are never baked into `value`.
                      // Skip informational (1xx) and server-error (5xx) responses (status < 200 ||
                      // status >= 500; writing a 1xx status onto the loopback response would also
                      // stall Node's HTTP/1.1 client waiting for a final response), uncacheable
                      // entries (revalidate === 0), private/no-store/Set-Cookie responses (must
                      // never enter shared Valkey or replay to another visitor), and live dynamic
                      // streams (isDynamic === true) so we never consume a single-use
                      // ReadableStream before Next sends it to `innerRes`.
                      if (
                        onPersistCacheEntry &&
                        value?.kind === "APP_PAGE" &&
                        (typeof value.status !== "number" ||
                          (value.status >= 200 && value.status < 500)) &&
                        cacheEntry?.cacheControl?.revalidate !== 0 &&
                        !hasNonSharedCacheHeaders(value.headers)
                      ) {
                        const rawHtml = value.html as
                          | string
                          | Buffer
                          | {
                              isDynamic?: boolean;
                              toUnchunkedString?: (stream?: boolean) => string | Promise<string>;
                            }
                          | undefined;
                        let htmlString: string | undefined;
                        if (typeof rawHtml === "string") {
                          htmlString = rawHtml;
                        } else if (Buffer.isBuffer(rawHtml)) {
                          htmlString = rawHtml.toString("utf8");
                        } else if (
                          rawHtml &&
                          typeof rawHtml.toUnchunkedString === "function" &&
                          rawHtml.isDynamic !== true
                        ) {
                          htmlString = await rawHtml.toUnchunkedString(false);
                        }
                        if (htmlString !== undefined) {
                          const incrementalValue: Record<string, unknown> = {
                            kind: "APP_PAGE",
                            html: htmlString,
                            ...(value.rscData !== undefined ? { rscData: value.rscData } : {}),
                            ...(typeof value.postponed === "string" && value.postponed.length > 0
                              ? { postponed: value.postponed }
                              : {}),
                            ...(value.headers !== undefined ? { headers: value.headers } : {}),
                            ...(typeof value.status === "number" ? { status: value.status } : {}),
                            ...(value.segmentData !== undefined
                              ? { segmentData: value.segmentData }
                              : {}),
                          };
                          try {
                            await onPersistCacheEntry(incrementalValue, cacheEntry?.cacheControl);
                          } catch (error) {
                            console.error(
                              `[pool-server] failed to persist onCacheEntryV2 entry for ${matchedPathname}:`,
                              error,
                            );
                          }
                          // Deliver the prerendered shell/document directly and return `true`
                          // (matching Next's onCacheEntryV2 deploy contract at app-page-runtime:1478).
                          // Returning `false` on a complete minimal-mode prerender lets Next fall
                          // through to `body.unshift(createPPRBoundarySentinel())` at line 1635,
                          // prepending a spurious `<!-- PPR_BOUNDARY_SENTINEL -->` before
                          // `<!DOCTYPE html>` and breaking static-completeness assertions
                          // (`ensure-static-navigation-runtime`, `param-matching-ensure-static`).
                          if (!innerRes.headersSent && !innerRes.writableEnded) {
                            if (typeof value.status === "number")
                              innerRes.statusCode = value.status;
                            if (value.headers) {
                              for (const [k, v] of Object.entries(value.headers)) {
                                if (v === undefined) continue;
                                const lower = k.toLowerCase();
                                if (
                                  lower === "x-next-cache-tags" ||
                                  lower === "content-length" ||
                                  lower === "transfer-encoding"
                                ) {
                                  continue;
                                }
                                innerRes.setHeader(k, v);
                              }
                            }
                            if (!innerRes.getHeader("content-type")) {
                              innerRes.setHeader("content-type", "text/html; charset=utf-8");
                            }
                            if (capturedPostponed) {
                              innerRes.setHeader("x-nextjs-postponed", "1");
                              innerRes.setHeader(
                                "cache-control",
                                "private, no-cache, no-store, max-age=0, must-revalidate",
                              );
                            }
                            innerRes.end(req.method === "HEAD" ? undefined : htmlString);
                            return true;
                          }
                        }
                      }
                      return false;
                    }
                  : async () => false,
                ...(render404 ? { render404 } : {}),
                ...(revalidate ? { revalidate } : {}),
              },
            });

            if (maybeResult instanceof Response) {
              await writeWebResponseToNode(innerRes, maybeResult, undefined, innerReq.method);
              return;
            }
            // Node entrypoints own the response lifecycle. A Pages API handler may return while
            // an outbound stream is still piping into `res`; ending here truncates that body to
            // empty. The loopback client naturally completes when the entrypoint finishes `res`.
          } catch (error) {
            console.error(`[pool-server] handler error for ${matchedPathname}:`, error);
            if (!innerRes.headersSent) {
              if (renderError) {
                await renderError(
                  innerReq,
                  innerRes,
                  error instanceof Error ? error : new Error(String(error)),
                );
                return;
              }
              innerRes.statusCode = 500;
              innerRes.end("Internal Server Error");
            } else if (!innerRes.writableEnded) {
              // Destroy rather than end cleanly on mid-stream throw so the client/loopback
              // observes an interrupted stream instead of a silently truncated 200 OK.
              innerRes.destroy(error instanceof Error ? error : new Error(String(error)));
            }
            finishReject(error instanceof Error ? error : new Error(String(error)));
          }
        })();
      },
    });

    const reqHeaders = toNodeHeaders(req);
    // Dispatch headers are consumed by the pool and must never enter the generated app handler.
    // Besides preserving the trust boundary, this keeps decoded Unicode control values away
    // from Node's latin1-only loopback HTTP client.
    for (const header of INTERNAL_DISPATCH_HEADERS) delete reqHeaders[header];
    Object.assign(reqHeaders, invocationHeaders);
    reqHeaders[LOCAL_INVOCATION_HEADER] = invocationId;
    // Matrix B-cluster: canary's ResponseCache grew a minimal-mode LRU keyed
    // (pathname + invocationID) — the platform stamps a unique `x-invocation-id` per
    // invocation (route-module.ts:1153) so reuse is scoped to ONE request; without it the
    // cache falls back to TTL mode and replays minimal renders byte-identically across
    // requests (measured: the empty-shell "frozen badge" bake). Always overwrite: the id
    // is a cache-scoping key, so a client-supplied value must never survive. The Option-D
    // resume invocation clones these headers and deliberately SHARES the id — the resume
    // is the same logical invocation.
    if (minimalMode) {
      reqHeaders["x-invocation-id"] = randomUUID();
    }
    // We forward a fixed-length buffered body (or none), so restate the framing:
    // Node's HTTP parser rejects a request carrying BOTH transfer-encoding and
    // content-length (spurious 400 before the handler runs), and a forged
    // content-length with no body (e.g. `Content-Length: 100` on a GET) makes the
    // loopback server await bytes that never arrive — hanging the invocation until
    // the 300s requestTimeout, an unauthenticated resource pin.
    restateFramingHeaders(reqHeaders, bufferedBody, req.method, true);

    // The loopback request URL is the PUBLIC request URL, verbatim. This mirrors Next's own
    // boundary into a generated entrypoint: `BaseServer.renderToResponseWithComponentsImpl`
    // sets `request.url = initURL.pathname + initURL.search` — the URL the CLIENT asked for,
    // reconstructed from requestMeta.initURL — immediately before calling the entry, and
    // carries the rewrite target only through requestMeta (`query`, `params`, and the
    // `resolvedPathname`/`rewrittenPathname` the entry recomputes). Passing the rewrite
    // DESTINATION here instead leaked it into everything user code sees, because generated
    // entries derive `req.url`/`request.nextUrl`/`resolvedAsPath` from
    // `new URL(innerReq.url, initURL)`: `/blog-post-2` (rewritten to
    // `/blog/post-2?hello=world`) rendered `req.url` and `router.asPath` as
    // `/blog/post-2?hello=world`, `/rewrite-source/foo` as `/rewrite-target?path=foo`, and
    // `usePathname()` on a rewritten App page returned the destination. Empirically pinned
    // against `next start` (Next 16.2.10, upstream getserversideprops/getinitialprops/
    // app-dir-hooks fixtures): the public URL is `req.url`/`asPath`/`usePathname`, while the
    // destination surfaces only as `resolvedUrl` and as merged `query`/`params`.
    let loopbackPath = req.url ?? "/";
    if (mergeInvocationQueryIntoUrl && invocationPath && invocationQuery) {
      // App ROUTE (route.ts) entries are the single exception: their request has no
      // requestMeta channel for search params (NextRequestAdapter reads the URL only), so a
      // rewrite-added query has nowhere else to travel. Fold it onto the PUBLIC pathname —
      // the identical treatment the edge App Route path in this file already applies. This is
      // a deliberate, bounded divergence from `next start` (which drops these params); route
      // handlers expose no asPath/usePathname/resolvedUrl, so nothing observable regresses.
      const queryStart = loopbackPath.indexOf("?");
      const rawPath = queryStart === -1 ? loopbackPath : loopbackPath.slice(0, queryStart);
      const params = new URLSearchParams(
        queryStart === -1 ? "" : loopbackPath.slice(queryStart + 1),
      );
      for (const [key, value] of Object.entries(invocationQuery)) {
        params.delete(key);
        for (const item of Array.isArray(value) ? value : [value]) params.append(key, item);
      }
      const search = params.toString();
      loopbackPath = search ? `${rawPath}?${search}` : rawPath;
    }

    // N37: arm the invocation deadline. It covers everything up to the entrypoint's response
    // HEAD — including the loopback dial — and is disarmed the moment those headers arrive, so
    // a legitimately long stream is untouched. On expiry the loopback request is destroyed
    // (which releases this invocation's slot in the shared listener through the error path
    // below) and the client gets a 504 if nothing has been written yet.
    let invocationTimedOut = false;
    let executionTimedOut = false;
    let activeClientRes: IncomingMessage | undefined;
    let activeResumeReq: ReturnType<typeof httpRequest> | undefined;
    let activeResumeRes: IncomingMessage | undefined;
    const destroyActiveResume = (err?: Error) => {
      activeResumeReq?.destroy(err);
      activeResumeRes?.destroy(err);
    };
    const invocationDeadline = setTimeout(() => {
      invocationTimedOut = true;
      console.error(
        `[pool-server] handler for ${matchedPathname} did not respond within ` +
          `${handlerTimeoutMs}ms — aborting the invocation`,
      );
      clientReq.destroy(new Error(`handler invocation timed out after ${handlerTimeoutMs}ms`));
    }, handlerTimeoutMs);
    invocationDeadline.unref?.();

    // Suppress OTel HTTP client auto-instrumentation on the internal adapter-to-handler loopback
    // hop so user traces do not gain a spurious `http GET http://127.0.0.1:<port>/...` client span.
    const clientReq = withSuppressedTracing(() =>
      httpRequest(
        {
          hostname: "127.0.0.1",
          port: loopback.port,
          method: req.method,
          path: loopbackPath,
          headers: reqHeaders,
          agent: invocationAgent,
        },
        (clientRes) => {
          activeClientRes = clientRes;
          clearTimeout(invocationDeadline);
          const closeThenSettle = (onError: (error: unknown) => void): void => {
            // App Router wires after() through res.on("close"). Wait for each loopback response
            // to close so that callback can register its waitUntil promise, then drain the
            // complete batch. Draining before the close event races the callback and silently
            // loses after(). The process-level listener itself deliberately remains open.
            void waitForInnerResponses()
              .then(settleWaitUntil)
              .then(finishResolve)
              .catch(onError)
              .finally(() => {
                if (executionDeadline) clearTimeout(executionDeadline);
              });
          };
          if (discardResponse) {
            void (async () => {
              for await (const _chunk of clientRes) {
                // Drain the response so the loopback connection can close cleanly.
              }
            })()
              .then(() => closeThenSettle(finishReject))
              .catch(finishReject);
            return;
          }
          // Option D: the render postponed and the state was captured — start the canonical
          // resume NOW, in parallel with streaming the shell (the App Hosting model). POST,
          // same loopback URL, `next-resume: 1`, raw state as the body (app-page.ts:384-406).
          // Failure resolves null: the client gets the shell alone, never an error tail.
          let resumeSuffix: Promise<IncomingMessage | null> | undefined;
          if (
            captureActive &&
            clientRes.headers["x-nextjs-postponed"] === "1" &&
            capturedPostponed
          ) {
            const stateBody = Buffer.from(capturedPostponed, "utf8");
            const resumeHeaders = { ...reqHeaders, "next-resume": "1" };
            restateFramingHeaders(resumeHeaders, stateBody, "POST", true);
            resumeSuffix = new Promise<IncomingMessage | null>((resolveResume) => {
              const resumeDeadline = setTimeout(() => {
                console.error(
                  `[pool-server] PPR resume for ${matchedPathname} did not respond within ` +
                    `${handlerTimeoutMs}ms — serving the shell alone`,
                );
                resumeReq.destroy();
                resolveResume(null);
              }, handlerTimeoutMs);
              resumeDeadline.unref?.();
              const resumeReq = withSuppressedTracing(() =>
                httpRequest(
                  {
                    hostname: "127.0.0.1",
                    port: loopback.port,
                    method: "POST",
                    path: loopbackPath,
                    headers: resumeHeaders,
                    agent: invocationAgent,
                  },
                  (resumeRes) => {
                    clearTimeout(resumeDeadline);
                    activeResumeRes = resumeRes;
                    resolveResume(resumeRes);
                  },
                ),
              );
              activeResumeReq = resumeReq;
              resumeReq.once("error", () => {
                clearTimeout(resumeDeadline);
                resolveResume(null);
              });
              resumeReq.end(stateBody);
            });
          }
          void writeInnerResponse(
            res,
            clientRes,
            forceStatus,
            responsePrefix
              ? {
                  body: responsePrefix.content ?? readFileSync(responsePrefix.filePath!),
                  ...(responsePrefix.headers ? { headers: responsePrefix.headers } : {}),
                  ...(responsePrefix.status ? { status: responsePrefix.status } : {}),
                }
              : undefined,
            normalizePrerenderCacheControl,
            resumeSuffix,
            buildFallbackBacked,
            platformCacheSeen,
          )
            .then(() => closeThenSettle(finishReject))
            .catch((error) => {
              if (executionDeadline) clearTimeout(executionDeadline);
              destroyActiveResume(error instanceof Error ? error : new Error(String(error)));
              if (executionTimedOut || error instanceof ClientAbortError) finishResolve();
              else finishReject(error);
            });
        },
      ),
    );

    const executionDeadline =
      executionTimeoutMs !== undefined
        ? setTimeout(() => {
            executionTimedOut = true;
            console.error(
              `[pool-server] handler for ${matchedPathname} exceeded maxDuration after ` +
                `${executionTimeoutMs}ms — aborting the invocation`,
            );
            const error = new DeadlineExceededError(
              `handler execution timed out after ${executionTimeoutMs}ms`,
            );
            activeClientRes?.destroy(error);
            destroyActiveResume(error);
            clientReq.destroy(error);
            if (!discardResponse && !res.headersSent) {
              res.writeHead(504, { "content-type": "text/plain; charset=utf-8" });
              res.end("Gateway Timeout");
            } else if (!discardResponse && !res.writableEnded) {
              res.destroy(error);
            }
            finishResolve();
          }, executionTimeoutMs)
        : undefined;
    executionDeadline?.unref?.();

    clientReq.once("error", (error) => {
      clearTimeout(invocationDeadline);
      // Cleared on EVERY exit from this handler, including the timed-out branch below: a
      // head-timeout abort used to leave the (unref'd) execution timer armed, and when it
      // fired minutes later it logged a bogus "exceeded maxDuration" for a request that
      // had already 504'd and re-destroyed the settled invocation. Clearing a timer that
      // already fired (executionTimedOut) is a no-op.
      if (executionDeadline) clearTimeout(executionDeadline);
      destroyActiveResume(error instanceof Error ? error : new Error(String(error)));
      // Client disconnect is clean cancellation, not an entrypoint crash — settle quietly.
      if (error instanceof ClientAbortError) {
        finishResolve();
        return;
      }
      // N37: a deadline abort is the adapter's own teardown, not an entrypoint crash — answer
      // 504 and settle, rather than rejecting into the generic 500 path. `discardResponse`
      // invocations share the outer `res` with a response already sent to the client, so they
      // must never write; they just release the socket and the port.
      if (invocationTimedOut || executionTimedOut) {
        if (!discardResponse && !res.headersSent) {
          res.writeHead(504, { "content-type": "text/plain; charset=utf-8" });
          res.end("Gateway Timeout");
        } else if (!discardResponse && !res.writableEnded) {
          res.end();
        }
        finishResolve();
        return;
      }
      finishReject(error);
    });

    // If the outer client goes away while the handler is still computing, cancel the
    // loopback request instead of letting the invocation run to completion into a
    // dead socket. Skipped for discardResponse: that invocation is deliberately
    // detached background work (E2E PPR shell fill) that shares the outer res
    // object and must outlive the client response.
    if (!discardResponse) {
      abortOnClientClose(res, () => {
        const abortErr = new ClientAbortError();
        destroyActiveResume(abortErr);
        clientReq.destroy(abortErr);
      });
    }

    if (bufferedBody && bufferedBody.length > 0) {
      clientReq.end(bufferedBody);
    } else {
      clientReq.end();
    }
  });
}

export function extractRouteParams(
  matchedPathname: string,
  routeMatches: Record<string, string> | null,
  concretePathname?: string,
): Record<string, string | string[]> | undefined {
  const params: Record<string, string | string[]> = {};
  for (const match of matchedPathname.matchAll(/\[\[?\.\.\.([^\]]+)\]\]?|\[([^\]]+)\]/g)) {
    const name = match[1] ?? match[2];
    if (!name) continue;
    const value =
      routeMatches?.[name] ?? routeMatches?.[`nxtP${name}`] ?? routeMatches?.[`nxtI${name}`];
    // `x-route-matches` is JSON from the trusted routing tier, not a runtime-enforced TypeScript
    // value. A buggy or skewed tier can therefore send an array/object here. Never coerce it
    // into a handler param, and never let a catch-all call `.split()` on it: an invalid routing
    // hint is a bounded missing param, not a reason for the pool to answer 500.
    if (typeof value !== "string" || /^\$nxt[PI]/.test(value)) continue;
    if (match[1]) {
      const segments = value.split("/");
      // With `trailingSlash: true`, @next/routing can preserve the terminal slash in a
      // catch-all capture (for example `a/b/`). It is a pathname delimiter, not an
      // additional empty route parameter. Keep interior empty segments untouched so this
      // normalization remains limited to the routing artifact we actually observed.
      while (segments.at(-1) === "") segments.pop();
      if (segments.length === 0) continue;
      params[name] = segments.map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });
    } else {
      // @next/routing transports dynamic captures in URL-encoded form. Generated entrypoints
      // expect requestMeta.params to contain the decoded segment, including an encoded slash as
      // one ordinary dynamic-param value. Catch-alls already decode each segment above; applying
      // the same single decode here prevents `%2F` becoming `%252F` during cache-key generation.
      try {
        params[name] = decodeURIComponent(value);
      } catch {
        params[name] = value;
      }
    }
  }

  // @next/routing may match a partially specialized PPR output such as
  // `/with-root-param/en/posts/[id].rsc`. Its routeMatches contains `id`, but the
  // executable handler template also needs the already-specialized root param `lang`.
  // Recover only missing values from the concrete invocation pathname.
  if (concretePathname && matchedPathname.includes("[")) {
    const names: { name: string; catchAll: boolean; optional?: boolean }[] = [];
    let pattern = "";
    const templatePathname = matchedPathname.endsWith(".rsc")
      ? matchedPathname.slice(0, -".rsc".length)
      : matchedPathname;
    for (const rawSegment of templatePathname.split("/").slice(1)) {
      // Interception markers select a route-tree branch but do not consume a public URL segment.
      // `/[locale]/(.)[username]/p/[id].rsc` therefore matches `/en/foo/p/1`; treating `(.)` or
      // the `.rsc` output suffix as pathname text prevents recovery of the otherwise-missing
      // `locale` param and makes the generated App entrypoint throw an invariant error.
      const segment = rawSegment.replace(/^(?:\(\.{1,3}\))+/, "");
      const optionalCatchAll = /^\[\[\.\.\.(.+)\]\]$/.exec(segment);
      const catchAll = /^\[\.\.\.(.+)\]$/.exec(segment);
      const dynamic = /^\[(.+)\]$/.exec(segment);
      if (optionalCatchAll) {
        names.push({ name: optionalCatchAll[1]!, catchAll: true, optional: true });
        pattern += "(?:/(.*))?";
      } else if (catchAll) {
        names.push({ name: catchAll[1]!, catchAll: true });
        pattern += "/(.+)";
      } else if (dynamic) {
        names.push({ name: dynamic[1]!, catchAll: false });
        pattern += "/([^/]+)";
      } else {
        pattern += "/" + segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    const concreteMatch = new RegExp(`^${pattern}/?$`).exec(concretePathname);
    if (concreteMatch) {
      names.forEach(({ name, catchAll, optional }, index) => {
        if (params[name] !== undefined) return;
        const raw = concreteMatch[index + 1];
        if (raw === undefined || raw === "") return;
        // A partially specialized fallback pathname can retain an omitted optional
        // catch-all's template. Recover concrete parent params without turning that
        // template into request data (adapter-vercel #126). Only filter synthesized
        // values: explicit routeMatches above and encoded client values stay intact.
        if (optional && raw.replace(/\/+$/, "") === `[[...${name}]]`) return;
        const decode = (value: string) => {
          try {
            return decodeURIComponent(value);
          } catch {
            return value;
          }
        };
        if (catchAll) {
          const segments = raw.split("/");
          // The optional terminal slash belongs to the pathname, not the catch-all value.
          // This fallback is used when @next/routing's internal alias normalizes a param name
          // (for example `product-params` -> `nxtPproductparams`) and cannot be read by name.
          while (segments.at(-1) === "") segments.pop();
          if (segments.length > 0) params[name] = segments.map(decode);
        } else {
          params[name] = decode(raw);
        }
      });
    }
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

export function manifestPathname(pathname: string): string {
  return decodeNextPathname(pathname);
}

export function manifestPathnameCandidates(pathname: string): string[] {
  const decoded = manifestPathname(pathname);
  return decoded === pathname ? [pathname] : [pathname, decoded];
}

/**
 * Convert the public Pages Router data protocol URL back to the page pathname used by the
 * entrypoint's request metadata. Keep `req.url` itself untouched: Pages needs to observe
 * `/_next/data/...` to negotiate JSON, while `resolvedPathname` and dynamic-param recovery must
 * describe the public page. In particular, treating `/_next/data/<id>/index.json` as the concrete
 * path for a root `[[...slug]]` route leaks the protocol segments into `params.slug`.
 */
export function pagesDataRequestPathnameToPagePath(
  pathname: string,
  i18nLocales: string[] = [],
): string | null {
  const marker = "/_next/data/";
  const markerIndex = pathname.indexOf(marker);
  if (markerIndex < 0) return null;

  const basePath = pathname.slice(0, markerIndex);
  const buildAndDataPath = pathname.slice(markerIndex + marker.length);
  const separatorIndex = buildAndDataPath.indexOf("/");
  if (separatorIndex < 1) return null;

  const dataPath = buildAndDataPath.slice(separatorIndex + 1);
  if (!dataPath.endsWith(".json")) return null;

  let pagePath = dataPath.slice(0, -".json".length);
  if (pagePath === "index") return basePath || "/";

  // Pages' i18n data protocol includes the locale before the actual page path
  // (`/_next/data/<id>/fr/about.json`). The generated entrypoint infers locale from the untouched
  // public URL; requestMeta.resolvedPathname must describe `/about`, otherwise a root optional
  // catch-all incorrectly receives `{ slug: ["fr"] }` during locale navigation.
  const [firstSegment, ...remainingSegments] = pagePath.split("/");
  if (i18nLocales.some((locale) => locale.toLowerCase() === firstSegment?.toLowerCase())) {
    pagePath = remainingSegments.join("/") || "index";
  }

  if (pagePath === "index") return basePath || "/";
  // `${basePath}/${pagePath}` always contains the leading "/", so it is never falsy.
  return `${basePath}/${pagePath}`;
}

export type LocalHandlerInvoker = typeof invokeLocalHandlerOverHttp;
