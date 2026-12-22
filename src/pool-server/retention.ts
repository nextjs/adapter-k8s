import { guardStreamErrors, REQUEST_HEAD_TIMEOUT_MS } from "./dispatch.js";
import {
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { EDGE_STRIPPED_REQUEST_HEADERS } from "../routing-common.js";
import {
  HOP_BY_HOP_PROXY_HEADERS,
  PROTECTED_REQUEST_HEADERS_FROM_NOMINATION,
  parseConnectionNominatedHeaders,
} from "./http-headers.js";

// Absolute post-header cap matching dispatch's PROXY_ABSOLUTE_DEADLINE_MS so a trickling
// retained pod cannot pin sockets/FDs indefinitely.
const RETENTION_ABSOLUTE_DEADLINE_MS = 300_000;

// End-to-end response headers that an upstream `Connection` nomination must not strip.
const PROTECTED_RESPONSE_HEADERS_FROM_NOMINATION: ReadonlySet<string> = new Set([
  "set-cookie",
  "content-type",
  "content-length",
  "content-encoding",
  "location",
  "vary",
  "content-security-policy",
  "strict-transport-security",
  "x-frame-options",
  "x-content-type-options",
]);

// Cache-control, CDN-precedence (RFC 9213 `CDN-Cache-Control`, Cloudflare, Fastly/Akamai
// `Surrogate-Control`/`Edge-Control`), freshness, tag, and validator headers that must never
// leak from a retained build onto the active build's public cache key.
const RETAINED_RESPONSE_STRIPPED_CACHE_HEADERS: ReadonlySet<string> = new Set([
  "cache-control",
  "cache-tag",
  "x-next-cache-tags",
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "surrogate-control",
  "edge-control",
  "expires",
  "age",
  "etag",
  "last-modified",
]);

function cleanHeaders(
  headers: IncomingHttpHeaders,
  protectedFromNomination: ReadonlySet<string>,
): IncomingHttpHeaders {
  const connectionValues: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.toLowerCase() !== "connection") continue;
    if (Array.isArray(value)) connectionValues.push(...value);
    else connectionValues.push(value);
  }
  const nominated = parseConnectionNominatedHeaders(connectionValues);
  const result: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    // Always strip true RFC 9110 §7.6.1 / proxy hop-by-hop headers (including transfer-encoding,
    // because Node's HTTP parser already decoded the inbound hop's framing). For Connection-
    // nominated headers, refuse to strip protected end-to-end / forwarding / action headers.
    if (
      HOP_BY_HOP_PROXY_HEADERS.has(lower) ||
      (nominated.has(lower) && !protectedFromNomination.has(lower))
    ) {
      continue;
    }
    result[lower] = value;
  }
  return result;
}

/** One streaming attempt. Never replay a POST, even if the origin resets before headers. */
export function proxyRetainedBuild(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  timeoutMs = REQUEST_HEAD_TIMEOUT_MS,
  absoluteDeadlineMs = RETENTION_ABSOLUTE_DEADLINE_MS,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let upstreamRes: IncomingMessage | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(absoluteTimer);
      resolve();
    };

    const headers = cleanHeaders(req.headers, PROTECTED_REQUEST_HEADERS_FROM_NOMINATION);
    // The shared egress list (P1: it also carries Next's revalidation credential, which a
    // retained pool running an older adapter would still honor).
    for (const name of [
      ...EDGE_STRIPPED_REQUEST_HEADERS,
      "x-adapter-middle-cache",
      "x-adapter-asset",
    ])
      delete headers[name];

    const upstream = request(
      origin,
      { path: req.url ?? "/", method: req.method, headers, agent: false },
      (response) => {
        if (settled || res.destroyed || res.writableEnded) {
          response.destroy();
          finish();
          return;
        }
        upstreamRes = response;
        clearTimeout(timer);
        // An old response must not populate the active build's CDN key, supply validators for
        // conditional revalidation, or inherit cache tags. Strip all CDN-precedence cache and
        // validator headers case-insensitively alongside forcing `cache-control: no-store`.
        const responseHeaders = cleanHeaders(
          response.headers,
          PROTECTED_RESPONSE_HEADERS_FROM_NOMINATION,
        );
        for (const key of Object.keys(responseHeaders)) {
          const lower = key.toLowerCase();
          if (
            RETAINED_RESPONSE_STRIPPED_CACHE_HEADERS.has(lower) ||
            lower.endsWith("-cache-control")
          ) {
            delete responseHeaders[key];
          }
        }
        res.writeHead(response.statusCode ?? 502, {
          ...responseHeaders,
          "cache-control": "no-store",
        });
        response.on("error", (error) => {
          res.destroy(error);
          finish();
        });
        response.once("end", finish);
        response.pipe(res);
      },
    );

    const timer = setTimeout(() => {
      timedOut = true;
      upstream.destroy(new Error("Retained build timed out"));
    }, timeoutMs);
    timer.unref?.();

    const absoluteTimer = setTimeout(() => {
      timedOut = true;
      const err = new Error("Retained build response exceeded absolute deadline");
      upstreamRes?.destroy(err);
      upstream.destroy(err);
      if (res.headersSent && !res.writableEnded) res.destroy(err);
    }, absoluteDeadlineMs);
    absoluteTimer.unref?.();

    upstream.on("error", () => {
      clearTimeout(timer);
      clearTimeout(absoluteTimer);
      if (settled) return;
      if (res.headersSent) res.destroy();
      else if (!res.destroyed && !res.writableEnded) {
        res.writeHead(timedOut ? 504 : 502, { "cache-control": "no-store" });
        res.end(timedOut ? "Retained build timed out" : "Retained build unavailable");
      }
      finish();
    });
    res.once("close", () => {
      upstreamRes?.destroy();
      upstream.destroy();
      finish();
    });
    // Guard incoming request stream errors without using destructive `pipeline(req, upstream)`
    // (which would tear down `req` before a 502/504 could finish cleanly).
    guardStreamErrors(req);
    req.on("error", () => upstream.destroy());
    req.on("aborted", () => upstream.destroy());
    req.pipe(upstream);
  });
}
