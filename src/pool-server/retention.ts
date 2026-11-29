import { guardStreamErrors, REQUEST_HEAD_TIMEOUT_MS } from "./dispatch.js";
import {
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  INTERNAL_DISPATCH_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_SECRET_HEADER,
  UNTRUSTED_NEXT_REQUEST_HEADERS,
} from "../routing-common.js";

// Absolute post-header cap matching dispatch's PROXY_ABSOLUTE_DEADLINE_MS so a trickling
// retained pod cannot pin sockets/FDs indefinitely.
const RETENTION_ABSOLUTE_DEADLINE_MS = 300_000;

const hopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
function clean(headers: IncomingHttpHeaders) {
  const result = { ...headers };
  const nominated = String(headers.connection ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase());
  for (const name of [...hopHeaders, ...nominated]) delete result[name];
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

    const headers = clean(req.headers);
    for (const name of [
      ...INTERNAL_DISPATCH_HEADERS,
      ...UNTRUSTED_NEXT_REQUEST_HEADERS,
      INTERNAL_DISPATCH_PROOF_HEADER,
      INTERNAL_SECRET_HEADER,
      "x-adapter-middle-cache",
      "x-adapter-asset",
    ])
      delete headers[name];

    const upstream = request(
      origin,
      { path: req.url, method: req.method, headers, agent: false },
      (response) => {
        upstreamRes = response;
        clearTimeout(timer);
        // An old response must not populate the active build's CDN key or inherit its cache
        // tags. Strip cache-tag / x-next-cache-tags alongside forcing `cache-control: no-store`.
        const responseHeaders = clean(response.headers);
        delete responseHeaders["cache-tag"];
        delete responseHeaders["x-next-cache-tags"];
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
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(timedOut ? 504 : 502, { "cache-control": "no-store" });
        res.end(timedOut ? "Retained build timed out" : "Retained build unavailable");
      }
      finish();
    });
    res.on("close", () => {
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
