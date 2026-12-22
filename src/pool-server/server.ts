// src/pool-server/server.ts
import { isUtf8 } from "node:buffer";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
  dispatchProofBodyMatches,
  INTERNAL_DISPATCH_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_SECRET_HEADER,
  isUntrustedNextRequestHeader,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  requestTargetPathname,
  verifyDispatchProof,
  type DispatchProofRejectionReason,
} from "../routing-common.js";
import { guardStreamErrors } from "./dispatch.js";
import { filterWriteHeadHeadersArg, writeHeadHeaderValue } from "./http-headers.js";
export { filterWriteHeadHeadersArg };
import {
  MIDDLE_CACHE_ASSET_HEADER,
  MIDDLE_CACHE_REQUEST_HEADER,
  middleCacheHandoff,
  acceptMiddleCacheRequest,
} from "./middle-cache.js";
// A leaf: it knows about byte positions in a relayed frame stream and nothing about dispatch, so
// importing it keeps the "no dependency on the dispatcher" property `onUpgrade` is spelled out for.
import { injectTunnelCloseFrame } from "./websocket-frame-cursor.js";
import {
  metricHttpMethod,
  recordDispatchProofRejected,
  recordPoolRequest,
  recordSpanError,
  requestParentContext,
  runtimeTelemetryAttributes,
  setSpanAttributes,
  setSpanHttpStatus,
  withAdapterSpan,
  type TraceHeaderCarrier,
} from "../telemetry.js";

/**
 * LIVENESS. "This process is answering HTTP." Nothing more — do NOT gate traffic on it.
 * Kubernetes should restart the pod when this stops answering.
 */
export const LIVENESS_PATH = "/healthz";

/**
 * READINESS. N32: `/healthz` returned a hardcoded 200 before any routing, handler load, or
 * manifest check, and it was the ONLY path used by both probes and both HealthCheckPolicies —
 * so a build whose `instrumentation.js` `register()` throws, or whose Next output cannot be
 * `import()`ed, kept answering 200 while every app route 500'd, and the blue/green gate read
 * that as a healthy build and gave it 100% of traffic. (The pool's own comments at
 * registerInstrumentationHook already stated the consequence.) `/readyz` answers 503 until the
 * pod has actually reached a serving state: instrumentation registration did not FAIL and at
 * least one route module of this pool imported successfully. Probes and the cutover gate must
 * point HERE; see the deployment/deploy handoff in the review report.
 */
export const READINESS_PATH = "/readyz";

/** Verdict returned by the readiness supplier: `reason` is surfaced in the probe body. */
export interface ReadinessState {
  ready: boolean;
  reason: string;
}

/**
 * A0-DP-2. Log throttle for the proof-rejection branch.
 *
 * The branch is per-request and, when the two tiers disagree about canonicalization, it is taken
 * on EVERY request — so an unthrottled `console.warn` would be one line per request forever. One
 * line the first time each reason appears, then at most one per minute per reason: enough for an
 * operator to see "this build's dispatch proofs are being refused" in the pod log without the
 * volume that makes people filter it out. The counter (telemetry.ts) is the unthrottled signal.
 */
const DISPATCH_PROOF_LOG_INTERVAL_MS = 60_000;
const dispatchProofLoggedAt = new Map<string, number>();

function reportDispatchProofRejected(reason: DispatchProofRejectionReason): void {
  recordDispatchProofRejected(reason);
  const now = Date.now();
  const last = dispatchProofLoggedAt.get(reason);
  if (last !== undefined && now - last < DISPATCH_PROOF_LOG_INTERVAL_MS) return;
  dispatchProofLoggedAt.set(reason, now);
  // Every reason but `malformed`/`mismatch` is AUTHENTICATED (the MAC is checked first, see
  // verifyDispatchProof), so the guidance below can be read at face value rather than as
  // something any in-cluster peer could have staged.
  console.warn(
    `[pool-server] refusing a presented dispatch proof (${reason}); stripping the dispatch ` +
      `headers and re-resolving this request locally. A reason of "mismatch" that persists ` +
      `across every request means the edge and this pool are signing different transcripts, ` +
      `not that a client is probing. "stale" means the request took longer than the freshness ` +
      `window (ADAPTER_K8S_DISPATCH_PROOF_MAX_AGE_MS, default 2x ADAPTER_K8S_HANDLER_TIMEOUT_MS) ` +
      `between being minted and arriving here — INGRESS QUEUEING, e.g. a burst pending while a ` +
      `scale-up brings pods Ready, as often as clock skew; "premature" means this pod's clock is ` +
      `behind the signer's by more than that window. "invalid-utf8" means an authenticated ` +
      `producer emitted malformed dispatch bytes. "body-mismatch" is the only reason that ` +
      `means an active replay rather than a configuration or capacity problem.`,
  );
}

/**
 * A0-DP-5. Where the trust boundary parks the body digest a verified proof DECLARED, for the one
 * caller that later has the bytes to check it against.
 *
 * The trust decision has to be made synchronously, at the header boundary, before any body is
 * read — so the MAC check (which covers the declared digest, making it untamperable in transit)
 * happens here and the CONTENT check happens at the single point that buffers the body. Splitting
 * it this way keeps the alternative from happening: deferring the whole trust decision would leave
 * the dispatch vocabulary on `req.headers` for every unverified body request until the body
 * arrived, and things between here and there already read `x-output-id`.
 */
const DISPATCH_BODY_DIGEST = Symbol.for("adapter-k8s.dispatchProofBodyDigest");
type BodyBoundRequest = IncomingMessage & { [DISPATCH_BODY_DIGEST]?: Buffer | undefined };

/**
 * Decode the routing tier's authenticated dispatch vocabulary after proof verification.
 *
 * Envoy carries ext_proc mutations as UTF-8 `raw_value` bytes. Node's HTTP parser exposes those
 * same bytes as a latin1 string, so a concrete non-ASCII output such as `/🎉` otherwise arrives as
 * `/ð\u009f\u008e\u0089`: the proof still verifies byte-for-byte, but manifest lookup and JSON
 * metadata consume mojibake. Decode only proof-authenticated headers; legacy in-process tests and
 * local resolution already hold ordinary JavaScript strings. Invalid UTF-8 fails closed to local
 * resolution instead of letting a malformed trusted verdict reach dispatch.
 */
function decodeAuthenticatedDispatchHeaders(req: IncomingMessage): boolean {
  for (const name of INTERNAL_DISPATCH_HEADERS) {
    const value = req.headers[name];
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    const decoded: string[] = [];
    for (const item of values) {
      const bytes = Buffer.from(item, "latin1");
      if (!isUtf8(bytes)) return false;
      decoded.push(bytes.toString("utf8"));
    }
    req.headers[name] = Array.isArray(value) ? decoded : decoded[0];
  }
  return true;
}

/**
 * A0-DP-5. Enforce the body binding of an already-verified dispatch proof, once the body is known.
 *
 * Returns false — and revokes trust by stripping the dispatch vocabulary, exactly as an unverified
 * request is treated — when the proof declared a digest the body does not match. That is the
 * replay this closes: on the cross-pool hop the body was unbound, so an observed proof could be
 * re-sent with arbitrary bytes on a POST and the receiving pool would honor `x-mw-evaluated: ran`
 * for a body middleware never saw.
 *
 * A proof that bound no body (ABSENT — every ext_proc-minted one) imposes no constraint here; see
 * the residual note on `verifyDispatchProof`. Idempotent, and a no-op for an untrusted request.
 */
export function enforceDispatchBodyBinding(
  req: IncomingMessage,
  body: Buffer | null | undefined,
): boolean {
  const declared = (req as BodyBoundRequest)[DISPATCH_BODY_DIGEST];
  if (declared === undefined) return true;
  delete (req as BodyBoundRequest)[DISPATCH_BODY_DIGEST];
  if (dispatchProofBodyMatches(declared, body)) return true;
  // P1: revoking trust revokes the revalidation credential the proof vouched for, too.
  for (const h of [...INTERNAL_DISPATCH_HEADERS, ...PRERENDER_REVALIDATE_REQUEST_HEADERS]) {
    delete req.headers[h];
  }
  reportDispatchProofRejected("body-mismatch");
  return false;
}

export interface RequestTrustOptions {
  internalSecret?: string | undefined;
  trustInternalHeaders?: boolean;
  /** Build-derived matcher and RSC headers covered by the per-request dispatch proof. */
  proofHeaderNames?: readonly string[] | undefined;
  /**
   * P1. Keep Next's revalidation credential (PRERENDER_REVALIDATE_REQUEST_HEADERS) on a request
   * that carries no verified proof. ONLY the in-process `revalidate` re-entry (index.ts) sets this:
   * it mints the header itself, from the id in its own image. Every network-facing caller leaves it
   * unset, so a client-supplied credential never reaches the matcher, middleware or dispatch.
   */
  allowPrerenderRevalidate?: boolean;
}

/**
 * Request-only half of the pool trust boundary, shared by ordinary HTTP and Node's separate
 * `upgrade` event. Returns whether proof-gated dispatch headers were accepted.
 */
export function applyIncomingRequestTrustBoundary(
  req: IncomingMessage,
  options: RequestTrustOptions,
): boolean {
  const {
    internalSecret,
    trustInternalHeaders = false,
    proofHeaderNames,
    allowPrerenderRevalidate = false,
  } = options;

  // Establish whether the internal dispatch headers on this request can be trusted. With a
  // secret configured (GKE), trust requires a valid PER-REQUEST PROOF over every routing input
  // this pool is about to act on — the method, the request target, the authority, the forwarding
  // witnesses, the complete dispatch header set, and this build's derived inputs — its
  // middleware-matcher headers and its RSC negotiation headers
  // (routing-common.ts INTERNAL_DISPATCH_PROOF_HEADER / computeDispatchProof). Verified against
  // the RAW wire headers, before the strips below rewrite any of them. The v1 raw-secret header
  // is NEVER honored: it is no longer stamped by any producer, and accepting it would keep the
  // "read one ext_proc response, replay forever" hole open. Trusted pairings are always
  // same-build (per-build secret + N87's secretKeyRef-moves-with-image), so a legacy raw-secret
  // producer and a proof-only pool can never share a credential anyway — cross-build mismatches
  // fail closed to local resolution exactly as before. Without a secret (emulate/tests), fall
  // back to the trustInternalHeaders flag. Both credential headers are always deleted.
  const presentedProof = req.headers[INTERNAL_DISPATCH_PROOF_HEADER];
  // A0-DP-5. Clear any digest a PREVIOUS pass over this same request parked, before the block
  // below can park a new one. This function advertises idempotency (see applyRequestTrustBoundary)
  // and a second pass necessarily finds no proof header — the first pass deleted it — so parking
  // the digest only inside the trusted branch left the first pass's digest in place for a second
  // caller to enforce against a different body view, i.e. a spurious `body-mismatch` on the metric
  // and in the log. Not reachable today (the only re-entrance, `res.revalidate()` in index.ts,
  // builds a fresh mocked request), so this keeps a stated contract true rather than fixing a live
  // bug.
  delete (req as BodyBoundRequest)[DISPATCH_BODY_DIGEST];
  let trusted: boolean;
  // P1: trust established by a VERIFIED proof, as opposed to the legacy no-secret
  // TRUST_INTERNAL_HEADERS flag. Only the former may carry the revalidation credential, because
  // only a proof binds its value (proofCoveredHeaderNames).
  let proofVerified = false;
  if (internalSecret) {
    if (typeof presentedProof !== "string") {
      trusted = false;
    } else {
      const verdict = verifyDispatchProof(
        internalSecret,
        {
          method: req.method,
          target: req.url,
          headers: req.headers,
          proofHeaderNames,
        },
        presentedProof,
      );
      if (verdict.trusted) {
        trusted = decodeAuthenticatedDispatchHeaders(req);
        proofVerified = trusted;
        if (trusted) {
          // A0-DP-5. A declared body digest is an ASSERTION, not yet a check: the body has not been
          // read at this boundary. Park it so the caller that DOES read the body can enforce it
          // (`enforceDispatchBodyBinding`, called from index.ts once readRequestBody returns).
          (req as BodyBoundRequest)[DISPATCH_BODY_DIGEST] = verdict.bodyDigest;
        } else {
          reportDispatchProofRejected("invalid-utf8");
        }
      } else {
        trusted = false;
        // A0-DP-2. Report the rejection with its reason. Only when a proof was actually PRESENTED:
        // no proof at all is the ordinary untrusted path (ext_proc fail-open, a CEL-excluded route,
        // a body request, a client hitting the pool directly) and is not a signal. See telemetry.ts
        // recordDispatchProofRejected for why this branch must never be silent again.
        reportDispatchProofRejected(verdict.reason);
      }
    }
  } else {
    trusted = trustInternalHeaders;
  }
  delete req.headers[INTERNAL_SECRET_HEADER];
  delete req.headers[INTERNAL_DISPATCH_PROOF_HEADER];

  // These are Next's private request controls, not trusted adapter dispatch headers. Keep the
  // list aligned with Next 16's server-ipc INTERNAL_HEADERS and native-headers `x-next-internal-*`
  // prefix; legitimate values are synthesized only after this boundary on private invocations.
  for (const h of Object.keys(req.headers)) {
    if (isUntrustedNextRequestHeader(h)) {
      delete req.headers[h];
    }
  }

  // Strip internal routing headers from untrusted sources. A client must not be able to
  // spoof the dispatch protocol (e.g. x-output-id → dispatch straight to a handler, skipping
  // middleware auth); stripping forces the pool's Phase-1 resolver to run with the real body.
  if (!trusted) {
    for (const h of INTERNAL_DISPATCH_HEADERS) {
      delete req.headers[h];
    }
  }

  // P1 (SECURITY). Next compiles every middleware matcher to skip a request whose
  // `x-prerender-revalidate` equals the build's preview id — which is also every draft-mode
  // browser's `__prerender_bypass` cookie value. Honoring a client-supplied copy would let any
  // draft-mode user skip middleware on this fail-safe path (a request that reached the pool
  // without the routing tier, which strips it there). A proof-carrying request keeps it, because
  // the proof binds its value (proofCoveredHeaderNames always covers it): the routing tier signs it
  // absent, so only a sibling pool relaying its own in-process revalidation can present a value
  // that verifies. See PRERENDER_REVALIDATE_REQUEST_HEADERS.
  if (!proofVerified && !allowPrerenderRevalidate) {
    for (const h of PRERENDER_REVALIDATE_REQUEST_HEADERS) {
      delete req.headers[h];
    }
  }

  // Strip private middleware control headers from incoming requests. The
  // Pages Router's public prefetch hint is deliberately retained.
  for (const h of Object.keys(req.headers)) {
    if (h.startsWith("x-middleware-") && !PUBLIC_MIDDLEWARE_REQUEST_HEADERS.has(h)) {
      delete req.headers[h];
    }
  }

  return trusted;
}

/**
 * Full HTTP trust boundary: apply the shared incoming-request checks, prevent internal response
 * headers from leaking, and guard client-disconnect errors.
 *
 * Exported because both the HTTP server below and Pages `res.revalidate()` re-entry call the same
 * handler. Idempotent: applying it twice strips the same headers and stacks a harmless wrapper.
 */
export function applyRequestTrustBoundary(
  req: IncomingMessage,
  res: ServerResponse,
  options: RequestTrustOptions,
): void {
  acceptMiddleCacheRequest(req);
  applyIncomingRequestTrustBoundary(req, options);

  // Wrap res.writeHead to strip internal headers from responses.
  // Real paths pass headers both ways: via the setHeader-map AND as the headers
  // object argument to writeHead(status[, statusMessage], headers). Strip both.
  const origWriteHead = res.writeHead.bind(res);
  (res as any).writeHead = function (statusCode: number, ...args: any[]) {
    // Strip from the setHeader-map.
    for (const name of res.getHeaderNames()) {
      if (isInternalResponseHeader(name)) {
        res.removeHeader(name);
      }
    }
    // Strip from the headers argument, if present — object, tuple-array, AND
    // flat-array forms (writeHead(status[, statusMessage], headers)); any of them
    // sails past the setHeader-map checks above.
    const headersArgIdx = typeof args[0] === "string" ? 1 : 0;
    if (args[headersArgIdx] !== undefined) {
      args[headersArgIdx] = filterWriteHeadHeadersArg(
        args[headersArgIdx],
        isInternalResponseHeader,
      );
    }
    // Stamp after filtering every application-supplied header representation. Only the
    // static-file branch can populate the WeakMap; middleware/proxy headers cannot.
    const asset = middleCacheHandoff(res);
    if (asset && statusCode === 200) {
      res.setHeader(MIDDLE_CACHE_ASSET_HEADER, asset);
      res.setHeader("content-length", "0");
      if (args[headersArgIdx] !== undefined) {
        args[headersArgIdx] = filterWriteHeadHeadersArg(
          args[headersArgIdx],
          (name) => name.toLowerCase() === "content-length",
        );
      }
    }
    return origWriteHead(statusCode, ...args);
  };

  // Attach the no-op socket-error guard at the single per-request choke point: every
  // downstream write (the index.ts static/public/image fast paths, dispatch, and the
  // 500 fallback in createPoolServer) is then safe from a mid-response client disconnect
  // crashing the process with an unhandled 'error' event. Guard `req` too so a client
  // abort while streaming into a proxy never turns into an uncaught stream error.
  guardStreamErrors(req);
  guardStreamErrors(res);
}

// Internal headers that must not leak to the client.
const INTERNAL_RESPONSE_HEADERS = [
  "x-middleware-next",
  "x-middleware-rewrite",
  "x-middleware-refresh",
  "x-middleware-override-headers",
  "x-middleware-set-cookie",
];

// These two x-middleware-* names are part of the public Pages Router prefetch
// protocol, not middleware control state. The browser sends `prefetch`; a
// dynamic handler answers `skip` so the router discards the speculative result.
const PUBLIC_MIDDLEWARE_REQUEST_HEADERS = new Set(["x-middleware-prefetch"]);
const PUBLIC_MIDDLEWARE_RESPONSE_HEADERS = new Set(["x-middleware-skip"]);

// True for any internal control header that must never reach the client, whether it
// arrives via the setHeader-map or as a key in a headers object passed to writeHead.
function isInternalResponseHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if (PUBLIC_MIDDLEWARE_RESPONSE_HEADERS.has(lower)) return false;
  return (
    lower === "x-next-cache-tags" ||
    lower.startsWith("x-next-internal-") ||
    lower === MIDDLE_CACHE_ASSET_HEADER ||
    lower === MIDDLE_CACHE_REQUEST_HEADER ||
    INTERNAL_RESPONSE_HEADERS.includes(lower) ||
    lower.startsWith("x-middleware-request-") ||
    lower.startsWith("x-middleware-")
  );
}

// Filter banned names out of the headers argument passed to writeHead. Node accepts
// THREE shapes there: an object map, an array of [name, value] tuples, AND a flat
// filterWriteHeadHeadersArg is imported from ./http-headers.js and re-exported above.

export interface PoolServerOptions {
  onRequest: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  /**
   * Node upgrade transport used by Next's generated App Route `upgradeHandler`. An accepting
   * disposition marks the still-open socket as an established WebSocket for graceful shutdown,
   * and says who owns its FRAMING — `accepted-local` for a socket Next's ws stack writes frames
   * into (shutdown may stamp RFC 6455 code 1001 itself), `accepted-tunnel` for one end of a
   * cross-pool byte pipe whose framing nothing here owns (shutdown may stamp 1001 only where the
   * N91 cursor proves the relayed stream sits between frames). N90 in
   * websocket-upgrade.ts `UpgradeDisposition` carries the full derivation; the union is spelled
   * out here rather than imported so this transport keeps no dependency on the dispatcher.
   */
  onUpgrade?: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) =>
    | "accepted-local"
    | "accepted-tunnel"
    | "rejected"
    | Promise<"accepted-local" | "accepted-tunnel" | "rejected">;
  port: number;
  /** Explicit bind host. Production omits this so Kubernetes can reach the pod on every address. */
  host?: string | undefined;
  /**
   * When true, trust x-output-id etc. from the request WITHOUT a secret. Legacy fallback used
   * only when no `internalSecret` is configured (e.g. tests). Ignored once a secret is set.
   */
  trustInternalHeaders?: boolean;
  /**
   * Shared secret proving a request's internal dispatch headers came from the routing
   * extension / cross-pool proxy. Never carried on the wire itself: trusted requests carry
   * a per-request HMAC proof in x-internal-dispatch-proof (routing-common.ts), verified
   * against this value. When set, dispatch headers are trusted ONLY with a valid proof —
   * regardless of trustInternalHeaders — so a client that speaks the dispatch protocol on
   * a CEL-excluded path or during a fail-open outage is still rejected, and anyone able to
   * observe a trusted exchange gains a credential valid for exactly that one request.
   * Absent in emulate/tests.
   */
  internalSecret?: string | undefined;
  /**
   * This build's proof-covered request headers (routing-common.ts `buildProofHeaderNames`: the
   * middleware-matcher inputs plus the RSC negotiation headers) — part of the dispatch proof's
   * covered set, so the pool must verify with the SAME list the routing service and the
   * cross-pool proxy sign with. Absent means "none", correct for a build with neither.
   */
  proofHeaderNames?: readonly string[] | undefined;
  /**
   * Readiness verdict for `/readyz`. When ABSENT the endpoint answers 503
   * ("readiness not wired") — deliberately fail-safe: every real deployment goes through
   * startPoolServer, which supplies one, so an absent supplier means an embedding that has not
   * declared what "serving" means and must not be handed traffic. See READINESS_PATH.
   */
  readiness?: () => ReadinessState;
  /**
   * True when the APP owns a probe pathname (`/healthz`, `/readyz`) as a real route. The probe
   * interception below is skipped for it so the app's route is served instead of being silently
   * shadowed. Previously the check was `req.url === "/healthz"`, which both shadowed such a route
   * AND was defeated by a query string — so the shadowing was inconsistent as well as silent.
   */
  appOwnsProbePath?: (pathname: string) => boolean;
  /** Validated build-time pool name, used only as a bounded telemetry attribute. */
  poolName?: string;
  /** Whether to emit one completion log per request. Mirrors Next's top-level `logging: false`. */
  requestLogging?: boolean;
}

interface ActiveResponseState {
  settled: boolean;
  eventStream: boolean;
  /** Terminal action initiated by the adapter, rather than the handler or peer. */
  terminalAction?: "end-sse" | "force-close";
}

/**
 * One drain outcome per tracked response, and one terminal SIGNAL per tracked socket. The HTTP
 * categories (completed, clientClosed, sseEnded, sseForced, httpForceClosed) are mutually exclusive
 * and never sum past httpAtStart — an operator reading the single "drain complete" line after an
 * incident has to be able to add them up, so a response that receives an SSE EOF and is then
 * destroyed because the EOF never flushed must land in exactly one of them (sseForced), not in two.
 *
 * The WebSocket counters partition differently, and deliberately: peerClosed, signalled and
 * tunnelled are mutually exclusive and sum to webSocketsAtStart minus the handshakes still in
 * flight, while wsForced counts the SEPARATE later act of destroying a socket that outlived the
 * terminal flush window. A socket signalled with 1001 and then destroyed appears in both
 * (signalled=1 wsForced=1) — the 1001 says what the peer was told, wsForced says how the socket
 * ended. tunnelled is the N90/N91 split: a cross-pool tunnel that could NOT be given a 1001,
 * because its client-bound relay was mid-frame at that instant or had already relayed the peer
 * pool's own close frame. A tunnel that was between frames is counted in signalled with every
 * other socket the client heard 1001 from — the counter is about what the peer was told, not about
 * which code path told it — so a rising tunnelled is the population that ends abnormally (ws 1006)
 * and is worth an operator's attention on its own.
 */
interface DrainMetrics {
  httpAtStart: number;
  httpCompleted: number;
  httpClientClosed: number;
  sseEnded: number;
  sseForced: number;
  httpForceClosed: number;
  webSocketsAtStart: number;
  webSocketsPeerClosed: number;
  webSocketsSignalled: number;
  webSocketsTunnelled: number;
  webSocketsForceClosed: number;
}

function isEventStreamContentType(value: unknown): boolean {
  const contentType = Array.isArray(value) ? value.join(",") : String(value ?? "");
  return /^\s*text\/event-stream(?:\s*;|\s*$)/i.test(contentType);
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, Math.max(1, ms));
    timer.unref?.();
  });
}

export function createPoolServer(options: PoolServerOptions) {
  const {
    onRequest,
    onUpgrade,
    port,
    host,
    trustInternalHeaders = false,
    internalSecret,
    proofHeaderNames,
    readiness,
    appOwnsProbePath,
    poolName,
    requestLogging = true,
  } = options;

  // /readyz detail goes to the pod LOG, not the wire: the probe interception runs before any
  // trust check and the Gateway catch-all HTTPRoute forwards every path to this port, so the
  // body is internet-visible. The reason string names internal route-output keys ("route
  // module loaded (/ssr)") and startup state — a free side-channel into the release for any
  // client. Log it once per transition; the probe consumer (kubelet, HealthCheckPolicy,
  // cutover gate) reads only the status code.
  let lastLoggedNotReady: string | undefined;

  // N88. HTTP responses and protocol upgrades have different ownership in Node. Ordinary
  // responses stay attached to the HTTP server; upgraded sockets do not. Track both explicitly so
  // shutdown can let finite responses complete, end SSE with a reconnectable EOF, and close a
  // WebSocket with RFC 6455 code 1001 instead of applying one blunt socket operation to all three.
  const activeResponses = new Map<ServerResponse, ActiveResponseState>();
  // `ownership` starts as "handshake" — still an HTTP exchange, so it gets an HTTP close rather
  // than a WebSocket frame — and becomes "local" or "tunnel" from the upgrade disposition. N90:
  // only "local" sockets may be written into during drain.
  const upgradedSockets = new Map<
    Duplex,
    { ownership: "handshake" | "local" | "tunnel"; serverSignalled: boolean }
  >();
  let draining = false;
  let drainMetrics: DrainMetrics | undefined;
  let stopPromise: Promise<void> | undefined;

  const server: Server = createServer(async (req, res) => {
    // Probes bypass all routing — unless the app itself owns the pathname (see appOwnsProbePath).
    // The pathname is parsed rather than compared to the raw target so `/healthz?x=1` is still a
    // probe, and so a `//healthz` target cannot be mistaken for one.
    let probePath: string;
    try {
      probePath = requestTargetPathname(req.url ?? "/");
    } catch {
      // Reject proxy-style absolute-form and other unsupported targets at the first HTTP
      // boundary. They must not reach a caller that forgets to parse the target again.
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    if (
      (probePath === LIVENESS_PATH || probePath === READINESS_PATH) &&
      !appOwnsProbePath?.(probePath)
    ) {
      if (probePath === LIVENESS_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      const state = draining
        ? { ready: false, reason: "shutting down" }
        : (readiness?.() ?? { ready: false, reason: "readiness state not wired" });
      if (!state.ready && state.reason !== lastLoggedNotReady) {
        lastLoggedNotReady = state.reason;
        console.warn(`[pool-server] /readyz unavailable: ${state.reason}`);
      } else if (state.ready) {
        lastLoggedNotReady = undefined;
      }
      res.writeHead(state.ready ? 200 : 503, {
        "content-type": "application/json",
        // A 503 must never be cached by the LB/CDN or a proxy between it and the kubelet.
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ status: state.ready ? "ok" : "unavailable" }));
      return;
    }

    // server.close() stops NEW TCP connections, but an already-established HTTP/1.1 connection
    // can pipeline another request across the signal boundary. Refuse that new unit of work while
    // allowing the response already in flight on the same connection to finish.
    if (draining) {
      res.writeHead(503, {
        "content-type": "text/plain",
        "cache-control": "no-store",
        connection: "close",
        "retry-after": "1",
      });
      res.end("Service Unavailable");
      return;
    }

    applyRequestTrustBoundary(req, res, {
      internalSecret,
      trustInternalHeaders,
      proofHeaderNames,
    });

    const responseState: ActiveResponseState = { settled: false, eventStream: false };
    activeResponses.set(res, responseState);
    // ServerResponse.getHeader() no longer exposes committed headers on every supported Node
    // version. Capture Content-Type at the public mutation boundary so the terminal drain phase
    // does not need private `_header` parsing or unreliable heuristics based on the pathname.
    const originalSetHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      if (name.toLowerCase() === "content-type") {
        responseState.eventStream = isEventStreamContentType(value);
      }
      return originalSetHeader(name, value);
    }) as ServerResponse["setHeader"];
    const originalRemoveHeader = res.removeHeader.bind(res);
    res.removeHeader = ((name: string) => {
      const result = originalRemoveHeader(name);
      if (name.toLowerCase() === "content-type") responseState.eventStream = false;
      return result;
    }) as ServerResponse["removeHeader"];
    const originalTrackedWriteHead = res.writeHead.bind(res);
    (res as any).writeHead = function (statusCode: number, ...args: unknown[]) {
      const contentType = writeHeadHeaderValue(args, "content-type");
      if (contentType !== undefined) {
        responseState.eventStream = isEventStreamContentType(contentType);
      }
      return originalTrackedWriteHead(statusCode, ...(args as [never]));
    };
    const settleResponse = (finished: boolean) => {
      if (responseState.settled) return;
      responseState.settled = true;
      activeResponses.delete(res);
      if (!drainMetrics) return;
      // Adapter-initiated terminal actions are counted where they are initiated — except the SSE
      // EOF, whose outcome is only known once the response settles. Counting it here keeps a
      // stream that flushed (sseEnded) apart from one still queued when the flush window expired,
      // which the terminal phase counts as sseForced after flipping terminalAction.
      if (responseState.terminalAction === "end-sse") {
        drainMetrics.sseEnded += 1;
        return;
      }
      if (responseState.terminalAction) return;
      if (finished || res.writableFinished) drainMetrics.httpCompleted += 1;
      else drainMetrics.httpClientClosed += 1;
    };
    res.once("finish", () => settleResponse(true));
    res.once("close", () => settleResponse(false));

    const start = performance.now();
    const method = metricHttpMethod(req.method);
    const providerAttributes = runtimeTelemetryAttributes();
    const parentContext = requestParentContext(req.headers as TraceHeaderCarrier, true);
    await withAdapterSpan(
      "adapter-k8s.pool.request",
      parentContext,
      {
        "adapter_k8s.component": "pool-server",
        "http.request.method": method,
        ...providerAttributes,
        ...(poolName ? { "adapter_k8s.pool.name": poolName } : {}),
      },
      async ({ span }) => {
        let requestFailed = false;
        try {
          await onRequest(req, res);
        } catch (err) {
          requestFailed = true;
          recordSpanError(span, err);
          // The full error stays in the server log — the client body must not leak internal
          // error messages (stack fragments, paths, upstream hostnames).
          console.error("Unhandled request error:", err);
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "text/plain" });
            res.end("Internal Server Error");
          } else if (!res.writableEnded) {
            res.end();
          }
        } finally {
          const ms = performance.now() - start;
          const result = requestFailed || res.statusCode >= 500 ? "error" : "ok";
          const metricAttributes = {
            "adapter_k8s.component": "pool-server",
            "adapter_k8s.pool.result": result,
            "http.request.method": method,
            "http.response.status_code": res.statusCode,
            ...providerAttributes,
            ...(poolName ? { "adapter_k8s.pool.name": poolName } : {}),
          };
          setSpanAttributes(span, {
            "adapter_k8s.pool.result": result,
            ...(poolName ? { "adapter_k8s.pool.name": poolName } : {}),
          });
          setSpanHttpStatus(span, res.statusCode);
          recordPoolRequest(ms, metricAttributes);

          if (requestLogging) {
            // Log the pathname only — the raw query string routinely carries tokens and
            // signed parameters (pre-signed URLs, session hints) that must not land in logs.
            const logPath = req.url?.split("?", 1)[0] ?? "";
            console.log(`${req.method} ${logPath} → ${res.statusCode} (${Math.round(ms)}ms)`);
          }
        }
      },
    );
  });

  // Node removes upgraded connections from ordinary HTTP connection management. Keep explicit
  // ownership so a rollout has a bounded, protocol-aware shutdown instead of either leaking the
  // process until SIGKILL or dropping every connection without a close frame.
  if (onUpgrade) {
    server.on("upgrade", (req, socket, head) => {
      if (draining) {
        socket.end(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n" + "Content-Length: 0\r\n\r\n",
        );
        return;
      }

      applyIncomingRequestTrustBoundary(req, {
        internalSecret,
        trustInternalHeaders,
        proofHeaderNames,
      });
      // Strip private middle-cache sidecar handoff headers on WebSocket upgrades too (HTTP
      // requests strip these in acceptMiddleCacheRequest; upgrades never hand off to sidecar).
      delete req.headers[MIDDLE_CACHE_REQUEST_HEADER];
      delete req.headers[MIDDLE_CACHE_ASSET_HEADER];
      const socketState: { ownership: "handshake" | "local" | "tunnel"; serverSignalled: boolean } =
        { ownership: "handshake", serverSignalled: false };
      upgradedSockets.set(socket, socketState);
      socket.once("close", () => {
        upgradedSockets.delete(socket);
        if (drainMetrics && !socketState.serverSignalled) {
          drainMetrics.webSocketsPeerClosed += 1;
        }
      });
      // Client resets are normal for long-lived connections and must never become an uncaught
      // EventEmitter error that terminates the whole pool.
      socket.on("error", () => undefined);

      Promise.resolve(onUpgrade(req, socket, head))
        .then((disposition) => {
          const state = upgradedSockets.get(socket);
          if (state && disposition !== "rejected") {
            state.ownership = disposition === "accepted-tunnel" ? "tunnel" : "local";
          }
          if (disposition === "rejected" && !socket.destroyed && !socket.writableEnded) {
            // The SERVER is ending this handshake. Without the flag a rejection that lands after
            // drain begins is reported as webSocketsPeerClosed — a voluntary peer departure the
            // peer never made — because the close listener treats every unsignalled close as one.
            if (state) state.serverSignalled = true;
            socket.end();
          }
        })
        .catch((error) => {
          console.error("Unhandled WebSocket upgrade error:", error);
          // Mark as server-initiated teardown before destroying so a throwing upgrade during
          // drain is not misreported as a voluntary webSocketsPeerClosed (pool-drain.tla.ts).
          socketState.serverSignalled = true;
          if (!socket.destroyed) socket.destroy();
        });
    });
  }

  // Keep-alive must outlive the proxy tier's upstream idle timeout (Envoy in front of this
  // pool, and Node's default is 5s): when the pool closes an idle socket the proxy just chose
  // for a new request, the client sees an intermittent 502 (and e2e runs see `socket hang up`).
  // 75s mirrors adapter-bun and common ingress defaults; the emitted Envoy/route config must
  // keep its upstream idle timeout STRICTLY below this. headersTimeout must exceed
  // keepAliveTimeout or Node still reaps a kept-alive socket that is merely waiting for the
  // next request line.
  // Strict positive decimal integer ms (<= 24h) so Node and Go middle-cache parse identically.
  const keepAliveRaw = process.env.ADAPTER_K8S_KEEP_ALIVE_TIMEOUT_MS?.trim() ?? "";
  const keepAliveEnv = /^[1-9]\d*$/.test(keepAliveRaw) ? Number(keepAliveRaw) : NaN;
  const keepAliveTimeout =
    Number.isSafeInteger(keepAliveEnv) && keepAliveEnv > 0 && keepAliveEnv <= 86_400_000
      ? keepAliveEnv
      : 75_000;
  server.keepAliveTimeout = keepAliveTimeout;
  server.headersTimeout = keepAliveTimeout + 1_000;

  return {
    start(): Promise<{ port: number }> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        const onListening = () => {
          const addr = server.address();
          if (!addr || typeof addr === "string") {
            reject(new Error("Failed to get server address"));
            return;
          }
          // Next's forwarded Server Action redirects fetch against __NEXT_PRIVATE_ORIGIN. In a
          // multi-replica pool an unset origin resolves through service DNS and can land the
          // internal fetch on a DIFFERENT pod — pin it to this process. Never a wildcard bind
          // address (0.0.0.0/:: are valid binds but invalid fetch targets), and never override
          // an operator-provided value.
          if (!process.env.__NEXT_PRIVATE_ORIGIN) {
            process.env.__NEXT_PRIVATE_ORIGIN = `http://127.0.0.1:${addr.port}`;
          }
          // When started with PORT=0 (ephemeral loopback port), update process.env.PORT to the
          // kernel-assigned port so user code / instrumentation / self-fetches reading
          // process.env.PORT reach this listener instead of dialing http://localhost:0. Gated on
          // port === 0 && process.env.PORT === "0" so unit tests passing { port: 0 } without
          // PORT=0 never observe mutated process env.
          if (port === 0 && process.env.PORT === "0") {
            process.env.PORT = String(addr.port);
          }
          console.log(`Pool server listening on port ${addr.port}`);
          resolve({ port: addr.port });
        };
        if (host) server.listen(port, host, onListening);
        // Port zero is a local/test allocation, never a chart-emitted serving port. Bind it to
        // loopback so the OS cannot choose an IPv6 wildcard socket whose ephemeral port is already
        // occupied by an IPv4 SSH forward (macOS permits both, then 127.0.0.1 reaches the forward).
        else if (port === 0) server.listen(port, "127.0.0.1", onListening);
        else server.listen(port, onListening);
      });
    },

    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },

    /**
     * N41: a shutdown that actually terminates. `close()` above is the strict form — it REJECTS
     * with ERR_SERVER_NOT_RUNNING when the server is already closing (observed as an unhandled
     * rejection on a second SIGTERM) and it never RESOLVES while any connection is open, which
     * for a keep-alive pool means "never" and for a streaming response means "not until the
     * client leaves". `process.exit(0)` after it was therefore unreachable, so every rollout
     * waited out `terminationGracePeriodSeconds` and died to SIGKILL instead.
     *
     * This form always settles: stop accepting, drop idle keep-alive sockets immediately, let
     * active responses use the COMPLETE grace window, then close each surviving protocol
     * honestly. SSE receives a normal EOF (EventSource can reconnect); an incomplete finite body
     * is reset rather than pretending truncated bytes are complete; an established WebSocket this
     * pod OWNS gets RFC 6455 code 1001 before forced teardown, and a cross-pool tunnel gets one
     * only where its relayed frame stream is provably between frames (N90/N91). Errors are
     * swallowed — "already closing" and
     * "never started" are the only outcomes, and neither should stop a caller from exiting.
     */
    async stop(options: { graceMs?: number } = {}): Promise<void> {
      if (stopPromise) return stopPromise;

      stopPromise = (async () => {
        const graceMs = Math.max(1, options.graceMs ?? 60_000);
        const startedAt = Date.now();
        const deadline = startedAt + graceMs;
        draining = true;
        drainMetrics = {
          httpAtStart: activeResponses.size,
          httpCompleted: 0,
          httpClientClosed: 0,
          sseEnded: 0,
          sseForced: 0,
          httpForceClosed: 0,
          webSocketsAtStart: upgradedSockets.size,
          webSocketsPeerClosed: 0,
          webSocketsSignalled: 0,
          webSocketsTunnelled: 0,
          webSocketsForceClosed: 0,
        };

        let serverClosed = false;
        const closed = new Promise<void>((resolve) => {
          // Ignore ERR_SERVER_NOT_RUNNING: stop() is deliberately settle-always and idempotent.
          server.close(() => {
            serverClosed = true;
            resolve();
          });
        });
        const hasFlushingResponse = () => {
          for (const res of activeResponses.keys()) {
            if (res.writableEnded && !res.destroyed) return true;
          }
          return false;
        };

        // An idle keep-alive socket alone is enough to keep close() pending forever, and carries no
        // in-flight work worth preserving. However, Node's closeIdleConnections() treats a socket
        // whose response called res.end() as idle even while buffered body bytes are still draining
        // (`writableEnded && !writableFinished`), which would truncate a slow client's response at
        // T+0ms. Defer closeIdleConnections() whenever an active response is still flushing.
        if (!hasFlushingResponse()) server.closeIdleConnections?.();

        // Wait for every tracked protocol to leave voluntarily. Polling is deliberate and bounded:
        // finish/close can race each other and Node offers no single event spanning HTTP responses,
        // half-read requests, and upgraded sockets.
        while (Date.now() < deadline) {
          if (!hasFlushingResponse()) server.closeIdleConnections?.();
          if (activeResponses.size === 0 && upgradedSockets.size === 0 && serverClosed) break;
          await delay(Math.min(25, Math.max(1, deadline - Date.now())));
        }

        // The deadline belongs to application work, so no finite response is cut at an arbitrary
        // halfway point. Only survivors reach this protocol-aware terminal phase.
        let terminalFlushRequired = false;
        for (const [res, state] of activeResponses) {
          if (res.destroyed) continue;
          if (res.writableEnded) {
            // Handler already called res.end() and bytes are still flushing to the socket. Give
            // that queued tail the 250ms flush window instead of destroying immediately (pool-drain.tla.ts).
            terminalFlushRequired = true;
            continue;
          }
          if (state.eventStream) {
            state.terminalAction = "end-sse";
            // Counted on settle (sseEnded) or in the final destroy loop (sseForced), not here: a
            // client that is not reading leaves this EOF queued past the flush window, and the
            // same stream must not be reported as both cleanly ended and force-closed.
            // Do not invent an SSE data/control event: event IDs and replay semantics belong to
            // the application. A clean HTTP EOF is sufficient for EventSource to reconnect.
            res.end();
            terminalFlushRequired = true;
          } else {
            state.terminalAction = "force-close";
            drainMetrics.httpForceClosed += 1;
            // A normal end would falsely authenticate a partial finite body as complete.
            res.destroy();
          }
        }

        if (upgradedSockets.size > 0) {
          // RFC 6455 close code 1001: endpoint is going away (rollout, rollback, HPA scale-down).
          // Pending handshakes are still HTTP, so only established sockets receive a WS frame.
          const goingAway = Buffer.from([0x88, 0x02, 0x03, 0xe9]);
          for (const [socket, state] of upgradedSockets) {
            try {
              if (!socket.destroyed) {
                state.serverSignalled = true;
                if (state.ownership === "local") {
                  drainMetrics.webSocketsSignalled += 1;
                  socket.write(goingAway);
                } else if (state.ownership === "tunnel") {
                  // N90. A cross-pool tunnel (websocket-upgrade.ts proxyUpgradeToPool) is a byte
                  // pipe whose framing nothing here owns: a frame relayed from the peer pool may
                  // be only partly written into this socket right now, its header already having
                  // promised N more payload bytes. Writing 1001 blindly puts close-frame bytes
                  // INSIDE that payload and corrupts the stream — strictly worse than no close
                  // frame at all.
                  //
                  // N91 (websocket-frame-cursor.ts) makes the position knowable, so ask instead of
                  // assume. Between frames — the ordinary case for an idle tunnel, and the only
                  // case for one that never carried a frame — the client gets a real 1001. Mid
                  // frame, or once the peer's own close frame has already been relayed, nothing is
                  // injected: the pipe stays open through the terminal flush window so a peer pool
                  // that is draining too can emit its 1001 at a real boundary and have it relayed
                  // intact. Either way the forced destroy that follows takes the upstream
                  // connection with it through the tunnel's teardown pair, which is how the peer
                  // pool learns the client is gone.
                  if (injectTunnelCloseFrame(socket, goingAway)) {
                    drainMetrics.webSocketsSignalled += 1;
                  } else {
                    drainMetrics.webSocketsTunnelled += 1;
                  }
                } else {
                  socket.end();
                }
                terminalFlushRequired = true;
              }
            } catch {
              // The peer disappeared between the set iteration and the write.
            }
          }
        }

        // The process signal path has a one-second hard-exit cushion. Spend at most 250ms of it
        // flushing SSE EOF / WebSocket close frames, then make termination deterministic.
        // server.close() does not own upgraded sockets and may resolve while their close frames
        // are still queued. Give terminal protocol bytes their own bounded flush window instead
        // of racing that unrelated callback (a fast callback otherwise wins with a 0ms flush).
        if (terminalFlushRequired) await delay(Math.min(250, graceMs));
        for (const [socket, state] of upgradedSockets) {
          if (!socket.destroyed) {
            state.serverSignalled = true;
            drainMetrics.webSocketsForceClosed += 1;
            socket.destroy();
          }
        }
        for (const [res, state] of activeResponses) {
          if (!res.destroyed) {
            if (state.terminalAction !== "force-close") {
              // An SSE EOF still queued here never reached the client, so it belongs in its own
              // category rather than in httpForced on top of the sseEnded it would otherwise also
              // be credited with. Flipping terminalAction first keeps settleResponse from
              // counting the destroy that follows a second time.
              if (state.terminalAction === "end-sse" || state.eventStream) {
                drainMetrics.sseForced += 1;
              } else {
                drainMetrics.httpForceClosed += 1;
              }
              state.terminalAction = "force-close";
            }
            res.destroy();
          }
        }
        // Catches a connection still receiving headers and therefore not yet represented by a
        // ServerResponse. Node intentionally excludes upgraded sockets; those were handled above.
        server.closeAllConnections?.();
        await Promise.race([closed, delay(250)]);

        const elapsedMs = Date.now() - startedAt;
        console.log(
          `[pool-server] drain complete in ${elapsedMs}ms: ` +
            `http=${drainMetrics.httpAtStart} completed=${drainMetrics.httpCompleted} ` +
            `clientClosed=${drainMetrics.httpClientClosed} sseEnded=${drainMetrics.sseEnded} ` +
            `sseForced=${drainMetrics.sseForced} httpForced=${drainMetrics.httpForceClosed}; ` +
            `webSockets=${drainMetrics.webSocketsAtStart} ` +
            `peerClosed=${drainMetrics.webSocketsPeerClosed} ` +
            `signalled=${drainMetrics.webSocketsSignalled} ` +
            `tunnelled=${drainMetrics.webSocketsTunnelled} ` +
            `wsForced=${drainMetrics.webSocketsForceClosed}`,
        );
      })();

      return stopPromise;
    },

    get server() {
      return server;
    },
  };
}
