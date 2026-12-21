// src/pool-server/proxy.ts
import { request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream";
// The pool-server bundle is esbuild-bundled, so cross-importing the emit-side sanitizer
// is fine — and REQUIRED: this module previously carried a local copy that stripped
// trailing hyphens BEFORE truncating to 63 chars, so a >63-char name with a hyphen at
// the cut kept its trailing hyphen → invalid DNS hostname → cross-pool proxy dial
// failure. The emit version truncates first, then strips, so it can't regress that.
import { sanitizeK8sName } from "../emit/templates/utils.js";
import {
  INTERNAL_DISPATCH_HEADERS,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_EXECUTION_DEADLINE_HEADER,
  INTERNAL_SECRET_HEADER,
  computeDispatchProof,
  dispatchProofInputsFromRequest,
  encodeNodeOutgoingDispatchHeaders,
} from "../routing-common.js";
import { stripHopByHopHeaders, stripRequestHopByHopHeaders } from "./http-headers.js";
import type { ResolveResult } from "./resolve.js";
import {
  createPinnedLookup,
  DEFAULT_EXTERNAL_REWRITE_POLICY,
  validateExternalRewriteTarget,
  type ExternalRewritePolicy,
} from "./ssrf.js";

export const NEXT_REQUEST_META = Symbol.for("NextInternalRequestMeta");

// The request body buffered under Next's request-meta symbol (set by the action-body
// buffering upstream), if any.
export function bufferedActionBody(req: IncomingMessage): Buffer | undefined {
  return (req as IncomingMessage & { [NEXT_REQUEST_META]?: { actionBody?: Buffer } })[
    NEXT_REQUEST_META
  ]?.actionBody;
}

// Marker for a deliberate upstream teardown after the CLIENT hung up. The teardown
// surfaces as an 'error' event on the proxied request; without the marker it was
// reported as `cross-pool proxy failed: socket hang up` at error level — a client
// closing a tab is not an upstream failure and must not page anyone.
export class ClientAbortError extends Error {
  constructor() {
    super("client disconnected before the proxied response completed");
    this.name = "ClientAbortError";
  }
}

export class DeadlineExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeadlineExceededError";
  }
}

// Cancel an upstream request when the client connection dies before the response
// completes — otherwise a wedged/slow upstream keeps running into a dead socket.
// Guarded because unit-test response doubles don't implement the EventEmitter surface.
export function abortOnClientClose(res: ServerResponse, abort: () => void): void {
  if (typeof (res as { on?: unknown }).on === "function") {
    res.on("close", () => {
      if (!res.writableEnded) abort();
    });
  }
}

/**
 * S19. Absolute cap on a proxied exchange, connect through response body — as opposed to
 * PROXY_TIMEOUT_MS, which is an IDLE timeout a slow-drip upstream never trips. Generous
 * (10 min) because a legitimate streamed response may run long; the point is that it is
 * FINITE, so sockets and request state cannot accumulate without bound.
 */
export const PROXY_ABSOLUTE_DEADLINE_MS = 600_000;

// N37: one default time-to-response-head budget for local handlers and cross-pool hops. Separate
// 60s/30s defaults made the same route succeed or 502 depending only on which pool received it.
// The server-wide `requestTimeout` measures
// request RECEIPT and not handler runtime — so a handler that never answered held a listening
// loopback server, an ephemeral port, its pendingWaitUntil set and the client socket for as long
// as the process lived. This bounds TIME TO THE RESPONSE HEAD only, and is disarmed once the
// entrypoint answers: the same discipline proxyToPool applies to its own idle timeout, and for the
// same reason — capping the streaming phase would kill SSE and long PPR resumes that a same-pool
// route is expected to serve. Generous by default (a blocking SSG render on a cold pod is
// legitimately slow); the point is that it is finite.
export const REQUEST_HEAD_TIMEOUT_MS = Math.max(
  1_000,
  parseInt(process.env.ADAPTER_K8S_HANDLER_TIMEOUT_MS ?? "", 10) || 60_000,
);
export const PROXY_TIMEOUT_MS = REQUEST_HEAD_TIMEOUT_MS;

// Restate honest framing headers on a forwarded request: drop any client-supplied
// content-length/transfer-encoding, then set content-length from the ACTUAL buffered
// body when there is one. Forwarding the client's declared length without the bytes
// (forged `Content-Length: 100` on a GET) makes the receiving server await a body
// that never arrives — hanging the invocation until the 300s requestTimeout, an
// unauthenticated resource pin. Delete case-insensitively (Node lowercases incoming
// names, but invocation headers may not be).
export function restateFramingHeaders(
  headers: Record<string, string | string[] | undefined>,
  bufferedBody: Buffer | undefined,
  method: string | undefined,
  setExplicitEmpty: boolean,
): void {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding") {
      delete headers[key];
    }
  }
  if (bufferedBody && bufferedBody.length > 0) {
    headers["content-length"] = String(bufferedBody.length);
  } else if (setExplicitEmpty && method !== "GET" && method !== "HEAD") {
    // Body was consumed but empty — send an explicit empty body.
    headers["content-length"] = "0";
  }
}

export async function proxyExternalRewrite(
  req: IncomingMessage,
  res: ServerResponse,
  target: URL,
  options: {
    externalRewritePolicy?: ExternalRewritePolicy | undefined;
    proxyTimeoutMs: number;
  },
): Promise<void> {
  const rewritePolicy = options.externalRewritePolicy ?? DEFAULT_EXTERNAL_REWRITE_POLICY;
  const validated = validateExternalRewriteTarget(target, rewritePolicy);
  if (!validated.ok) {
    console.error(
      `[pool-server] external rewrite to ${target.origin}${target.pathname} blocked: ${validated.reason}`,
    );
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("Bad Gateway");
    }
    return;
  }
  const pinnedLookup = createPinnedLookup(rewritePolicy);
  const proxyMod =
    target.protocol === "https:" ? await import("node:https") : await import("node:http");
  return new Promise<void>((resolve) => {
    let deadlineExceeded = false;
    const bufferedBody = bufferedActionBody(req);

    // Hop-by-hop headers (and anything the client's Connection header
    // nominated) describe the client↔pool connection — strip them before
    // forwarding; Node sets its own connection semantics on this request.
    // Then the same forged-framing guard as the loopback invocation: a
    // client-declared content-length with no body would make the upstream
    // await bytes that never arrive (hang until its own timeout).
    const forwardHeaders: Record<string, string | string[] | undefined> = {
      ...stripRequestHopByHopHeaders(req.headers),
      host: target.host,
    };
    for (const name of PRERENDER_REVALIDATE_REQUEST_HEADERS) delete forwardHeaders[name];
    restateFramingHeaders(forwardHeaders, bufferedBody, req.method, bufferedBody !== undefined);

    // agent: false prevents reusing an idle http(s).globalAgent keep-alive socket
    // opened by unrelated code in this process (Node's Agent.getName() ignores
    // options.lookup, so pooling would bypass createPinnedLookup on DNS hostnames).
    const proxyReq = proxyMod.request(
      {
        hostname: validated.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: target.pathname + target.search,
        method: req.method,
        headers: forwardHeaders,
        agent: false,
        lookup: pinnedLookup,
      },
      (proxyRes) => {
        clearTimeout(responseHeadDeadline);
        res.writeHead(proxyRes.statusCode ?? 502, stripHopByHopHeaders(proxyRes.headers));
        // pipeline handles errors on either end (e.g. client disconnect) and
        // cleans up both streams, unlike a bare .pipe().
        pipeline(proxyRes, res, () => resolve());
      },
    );

    const responseHeadDeadline = setTimeout(() => {
      deadlineExceeded = true;
      proxyReq.destroy(new DeadlineExceededError(`external rewrite to ${target.origin} timed out`));
    }, options.proxyTimeoutMs);
    responseHeadDeadline.unref?.();

    // S19 (AVAILABILITY). `timeout` above is an IDLE timeout — an upstream that emits
    // one byte just inside each interval holds a client socket, an upstream socket and
    // this request's state indefinitely, and repeating it exhausts file descriptors and
    // memory. The image fetch grew an absolute deadline for exactly this shape (N35);
    // the proxy path did not. Bound the WHOLE exchange, connect through body.
    const absoluteDeadline = setTimeout(() => {
      deadlineExceeded = true;
      proxyReq.destroy(
        new Error(
          `external rewrite to ${target.origin} exceeded the ${PROXY_ABSOLUTE_DEADLINE_MS}ms absolute deadline`,
        ),
      );
    }, PROXY_ABSOLUTE_DEADLINE_MS);
    // Never hold the event loop open on its own account.
    absoluteDeadline.unref?.();
    // Cleared on the PROXY request's close, which covers both normal completion and
    // an abort. Deliberately not also on `res` close: if the client hangs up while the
    // upstream keeps trickling, letting the deadline fire is the point.
    proxyReq.on("close", () => clearTimeout(absoluteDeadline));

    proxyReq.on("error", (err) => {
      clearTimeout(responseHeadDeadline);
      // A client abort is our own deliberate teardown, not an upstream failure —
      // log it at info level and skip the 502 (the client is gone anyway).
      if (err instanceof ClientAbortError) {
        console.log(
          `[pool-server] external rewrite to ${target.origin}${target.pathname} aborted: client disconnected`,
        );
        resolve();
        return;
      }
      // The dial error stays in the server log — the client body must not leak
      // upstream error detail (connection failures reveal internal topology/targets).
      console.error(
        `[pool-server] external rewrite to ${target.origin}${target.pathname} failed:`,
        err,
      );
      if (!res.headersSent) {
        res.writeHead(deadlineExceeded ? 504 : 502, { "content-type": "text/plain" });
        res.end(deadlineExceeded ? "Gateway Timeout" : "Bad Gateway");
      }
      resolve();
    });

    // Client disconnected before the upstream answered — cancel the upstream
    // request rather than letting it run to completion into a dead socket.
    abortOnClientClose(res, () => proxyReq.destroy(new ClientAbortError()));

    if (bufferedBody !== undefined) {
      proxyReq.end(bufferedBody);
    } else if (req.method !== "GET" && req.method !== "HEAD") {
      pipeline(req, proxyReq, () => undefined);
    } else {
      proxyReq.end();
    }
  });
}

export function proxyToPool(
  req: IncomingMessage,
  res: ServerResponse,
  resolution: Extract<ResolveResult, { kind: "route" }>,
  releaseName: string,
  buildId: string,
  internalSecret?: string,
  proxyTimeoutMs: number = PROXY_TIMEOUT_MS,
  executionDeadlineAt?: number,
  proofHeaderNames?: readonly string[] | undefined,
): Promise<void> {
  return new Promise((resolve) => {
    let deadlineExceeded = false;
    const targetHost = sanitizeK8sName(`${releaseName}-${resolution.pool}-${buildId}`);
    const bufferedBody = bufferedActionBody(req);

    // Hop-by-hop headers (and anything the client's Connection header nominated) are
    // stripped before forwarding — they describe the client↔pool connection, and Node
    // sets its own connection semantics on the outbound request. Always preserve the
    // public Host header afterwards: a client sending `Connection: host` must not strip
    // it, or computeDispatchProof signs `host` absent while Node's http.request injects
    // `Host: <targetHost>:3000` on the wire — breaking HMAC verification and leaking the
    // internal Kubernetes Service hostname to the receiving pool.
    const forwardHeaders: Record<string, string | string[] | undefined> = {
      ...stripRequestHopByHopHeaders(req.headers),
      ...(req.headers.host !== undefined ? { host: req.headers.host } : {}),
    };
    // S15 (SECURITY). Strip the entire internal dispatch vocabulary and credentials from
    // `req.headers` BEFORE stamping what this hop actually asserts. `req.headers` was
    // replaced wholesale with the middleware's final request-header set, and the request
    // below carries a fresh dispatch proof — so anything left behind would arrive at the
    // sibling pool as TRUSTED input (including optional fields like `x-route-matches` or
    // `x-invoke-path` when this hop deliberately omits them).
    for (const h of [
      ...INTERNAL_DISPATCH_HEADERS,
      INTERNAL_SECRET_HEADER,
      INTERNAL_DISPATCH_PROOF_HEADER,
    ]) {
      delete forwardHeaders[h];
    }
    forwardHeaders["x-output-id"] = resolution.matchedPathname;
    forwardHeaders["x-matched-pathname"] = resolution.matchedPathname;
    // Omit `x-route-matches` on non-dynamic routes (`routeMatches === null`), matching
    // ext_proc (`handler.ts:777`). Stamping `""` caused `parseDispatchRouteMatches("")`
    // on the receiving pool to fail `JSON.parse("")` and discard the entire trusted
    // dispatch verdict, re-running middleware a second time on every static cross-pool hop.
    if (resolution.routeMatches) {
      forwardHeaders["x-route-matches"] = JSON.stringify(resolution.routeMatches);
    }
    // Rewrite invocation target (path+query with repeated destination keys restored). The
    // public req.url is forwarded as-is above — and stays the entrypoint's req.url — so
    // without these the target pool's dispatch has no rewrite target at all: the handler
    // would run with the ORIGINAL route's params and the rewrite-added query would be
    // silently dropped (same wire vocabulary the ext_proc routing service stamps).
    if (resolution.responseStatus !== undefined) {
      forwardHeaders["x-mw-response-status"] = String(resolution.responseStatus);
    }
    if (resolution.invokePath) forwardHeaders["x-invoke-path"] = resolution.invokePath;
    if (resolution.invocationQuery) {
      forwardHeaders["x-invoke-query"] = JSON.stringify(resolution.invocationQuery);
    }
    if (executionDeadlineAt !== undefined) {
      forwardHeaders[INTERNAL_EXECUTION_DEADLINE_HEADER] = String(executionDeadlineAt);
    }
    // This pool already ran the middleware stage in its Phase-1 resolve before deciding
    // to proxy; assert it so the target pool trusts the skip instead of re-running
    // middleware (which would double-apply cookies/redirects). Without this, the target's
    // x-mw-evaluated gate would fall through to a second evaluation.
    forwardHeaders["x-mw-evaluated"] = "ran";

    // The trust credential is a per-request PROOF, never the raw secret (routing-common.ts
    // INTERNAL_DISPATCH_PROOF_HEADER): computed over the exact dispatch set this hop asserts plus
    // the forwarded method/URL, authority, forwarding witnesses and matcher inputs, so a proof
    // observed in transit authenticates only this request. Signed over `forwardHeaders` — the
    // FINAL outbound state, after the eviction above and including the `host`/`x-forwarded-*`
    // values this hop actually relays — so the sibling pool recomputes the identical transcript
    // from what it receives.
    //
    // A0-DP-5 (SECURITY). This is the one hop that CAN bind the body, and it must: the credential
    // authenticated the header tuple only, so an observer of a POST hop could replay the proof with
    // an arbitrary body and the sibling pool would honor `x-mw-evaluated: ran` for bytes middleware
    // never saw. `bufferedActionBody` is populated for every non-GET/HEAD request on the serving
    // path (index.ts buffers the body before routing), so this binds real bytes in practice; the
    // streaming fallback below has no digest to offer and binds ABSENT. The mint time is bound too,
    // which is what bounds a replay in time rather than merely per-tuple.
    //
    // A0-DP-2. Authored dispatch values are encoded below by viewing their UTF-8 bytes as latin1
    // code units. Node writes those code units byte-for-byte, so semantic Unicode values cross the
    // HTTP/1 hop intact. The proof signs that final outgoing record, not the pre-encoded strings.

    // Same forged-framing guard as the loopback invocation: the target pool would
    // otherwise await body bytes that never arrive (hang until requestTimeout).
    // BEFORE signing, deliberately: this rewrites `content-length`, which a middleware `matcher`
    // can pull into the covered set, and the proof's contract is that it signs the FINAL outbound
    // header state. Signing first left the client's declared length in the transcript and the
    // restated one on the wire.
    restateFramingHeaders(forwardHeaders, bufferedBody, req.method, bufferedBody !== undefined);

    // This hop authors semantic JavaScript strings, while Node's HTTP client writes header values
    // as latin1 bytes. Present each asserted dispatch value through the latin1 view of its UTF-8
    // bytes before signing so the sibling verifies exactly what reaches the wire.
    encodeNodeOutgoingDispatchHeaders(forwardHeaders);

    if (internalSecret) {
      forwardHeaders[INTERNAL_DISPATCH_PROOF_HEADER] = computeDispatchProof(
        internalSecret,
        dispatchProofInputsFromRequest(
          {
            method: req.method,
            target: req.url,
            headers: forwardHeaders,
            proofHeaderNames,
          },
          { body: bufferedBody },
        ),
      );
    }
    // This pool's Phase-1 routing verdict (next.config headers() + middleware response
    // headers) is deliberately NOT forwarded in the x-resolved-headers slot: the
    // resolvedHeaders on this resolution already installed the writeHead merge wrapper
    // on the OUTER res (dispatch() line above), which applies them to the relayed
    // response. Forwarding them too made the target pool's dispatcher merge them a
    // second time — the client received middleware's Set-Cookie twice. The pool that
    // ran the resolve is the single application point.

    const proxyReq = httpRequest(
      {
        hostname: targetHost,
        port: 3000,
        path: req.url,
        method: req.method,
        headers: forwardHeaders,
      },
      (proxyRes) => {
        clearTimeout(responseHeadDeadline);
        res.writeHead(proxyRes.statusCode ?? 502, stripHopByHopHeaders(proxyRes.headers));
        // pipeline handles errors on either end (e.g. client disconnect) and cleans up
        // both streams, unlike a bare .pipe().
        pipeline(proxyRes, res, () => resolve());
      },
    );

    // A socket idle timeout is not a deadline: DNS/connect and informational traffic can reset
    // it. This wall-clock timer starts before dialing and is cleared only by final headers.
    const responseHeadDeadline = setTimeout(() => {
      deadlineExceeded = true;
      proxyReq.destroy(
        new DeadlineExceededError(
          `cross-pool proxy to pool "${resolution.pool}" exceeded its response-head deadline`,
        ),
      );
    }, proxyTimeoutMs);
    responseHeadDeadline.unref?.();

    proxyReq.on("error", (err) => {
      clearTimeout(responseHeadDeadline);
      // A client abort is our own deliberate teardown, not a pool failure — log it at
      // info level and skip the 502 (the client is gone anyway).
      if (err instanceof ClientAbortError) {
        console.log(
          `[pool-server] cross-pool proxy to pool "${resolution.pool}" aborted: client disconnected`,
        );
        resolve();
        return;
      }
      // Pool name + dial error stay in the server log — the client body must not leak
      // pool topology or internal hostnames.
      console.error(
        `[pool-server] cross-pool proxy to pool "${resolution.pool}" (${targetHost}) failed:`,
        err,
      );
      if (!res.headersSent) {
        res.writeHead(deadlineExceeded ? 504 : 502, { "content-type": "text/plain" });
        res.end(deadlineExceeded ? "Gateway Timeout" : "Bad Gateway");
      }
      resolve();
    });

    // Client disconnected before the target pool answered — cancel the upstream request.
    abortOnClientClose(res, () => proxyReq.destroy(new ClientAbortError()));

    if (bufferedBody) {
      proxyReq.end(bufferedBody);
    } else if (req.method !== "GET" && req.method !== "HEAD") {
      // GET/HEAD carry no body: piping the raw stream would wait for bytes that
      // (with a forged content-length) never arrive — hang. End immediately instead.
      pipeline(req, proxyReq, () => undefined);
    } else {
      proxyReq.end();
    }
  });
}
