// src/pool-server/http-headers.ts
//
// Shared HTTP header helpers for the pool server:
//   - RFC 9110 §7.6.1 hop-by-hop header sets and strippers (request & response boundaries)
//   - Unified parsers/filters for Node's `ServerResponse.writeHead(status[, message], headers)`
//     argument shapes (plain object, tuple array `[name, value][]`, and flat `rawHeaders` array
//     `[name1, value1, name2, value2]`).
import type { IncomingMessage } from "node:http";

/**
 * Core RFC 9110 §7.6.1 hop-by-hop headers describing a single transport-level connection.
 * Forwarding an upstream's `connection`/`transfer-encoding`/etc. to our client mis-describes
 * framing WE own (and a `connection: close` from the target would tear down client keep-alive).
 */
export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "transfer-encoding",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
]);

/**
 * Extended hop-by-hop set including proxy-specific headers, used at WebSocket upgrade
 * boundaries where proxy auth/connection fields must also be stripped.
 */
export const HOP_BY_HOP_PROXY_HEADERS: ReadonlySet<string> = new Set([
  ...HOP_BY_HOP_HEADERS,
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
]);

/** WebSocket upgrade response hop-by-hop set (also strips `content-length`). */
export const HOP_BY_HOP_UPGRADE_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  ...HOP_BY_HOP_PROXY_HEADERS,
  "content-length",
]);

/**
 * End-to-end, forwarding-witness, framing, and Next.js request headers that RFC 9110 §7.6.1
 * `Connection` header nomination must NEVER strip on a proxy hop. Classic hop-by-hop abuse
 * (`Connection: host, origin, cookie, x-forwarded-proto, next-action`) would otherwise let a
 * client strip auth/origin/forwarding/action headers before reaching an upstream or retained pod.
 */
export const PROTECTED_REQUEST_HEADERS_FROM_NOMINATION: ReadonlySet<string> = new Set([
  "host",
  "origin",
  "referer",
  "cookie",
  "authorization",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-for",
  "x-forwarded-port",
  "forwarded",
  "next-action",
  "x-deployment-id",
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-url",
  "content-type",
  "content-length",
  "content-encoding",
]);

/** Parse header names nominated as connection-scoped via RFC 9110 §7.6.1 `Connection`. */
export function parseConnectionNominatedHeaders(
  connection: string | string[] | null | undefined,
): Set<string> {
  const nominated = new Set<string>();
  const values = Array.isArray(connection) ? connection : connection ? [connection] : [];
  for (const value of values) {
    for (const token of value.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) nominated.add(name);
    }
  }
  return nominated;
}

/**
 * Strip RFC 9110 §7.6.1 hop-by-hop headers (including any headers nominated by the upstream's
 * `Connection` header) from an upstream response header map.
 */
export function stripHopByHopHeaders(
  headers: IncomingMessage["headers"],
): Record<string, string | string[]> {
  const connectionValues: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.toLowerCase() !== "connection") continue;
    if (Array.isArray(value)) connectionValues.push(...value);
    else connectionValues.push(value);
  }
  const nominated = parseConnectionNominatedHeaders(connectionValues);
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || nominated.has(lower)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Strip hop-by-hop headers (plus any headers nominated by the incoming `Connection` header)
 * from a client request before opening a new outbound pool↔upstream connection.
 */
export function stripRequestHopByHopHeaders(
  headers: IncomingMessage["headers"],
): Record<string, string | string[] | undefined> {
  const connectionValues: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.toLowerCase() !== "connection") continue;
    if (Array.isArray(value)) connectionValues.push(...value);
    else connectionValues.push(value);
  }
  const nominated = parseConnectionNominatedHeaders(connectionValues);
  const out: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || nominated.has(lower)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Delete a header from a plain headers object regardless of the casing it was written with
 * (build-time manifest headers keep their original casing; Node lowercases live ones).
 */
export function deleteHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
}

/**
 * Visit every `(name, value)` pair in any Node `writeHead` headers argument shape:
 *   - plain object `{ [name]: value }`
 *   - tuple array `[[name, value], ...]`
 *   - flat `rawHeaders`-style array `[name1, value1, name2, value2, ...]`
 */
export function forEachWriteHeadHeader(
  headersArg: unknown,
  visitor: (name: string, value: unknown) => void,
): void {
  if (Array.isArray(headersArg)) {
    if (headersArg.length > 0 && !Array.isArray(headersArg[0])) {
      for (let i = 0; i + 1 < headersArg.length; i += 2) {
        visitor(String(headersArg[i]), headersArg[i + 1]);
      }
    } else {
      for (const entry of headersArg) {
        if (Array.isArray(entry) && entry.length >= 2) {
          visitor(String(entry[0]), entry[1]);
        }
      }
    }
  } else if (headersArg && typeof headersArg === "object") {
    for (const [name, value] of Object.entries(headersArg as Record<string, unknown>)) {
      visitor(name, value);
    }
  }
}

/**
 * Filter banned header names out of any Node `writeHead` headers argument shape (object,
 * tuple array, or flat `[name1, value1, ...]` array). A tuple-only filter silently fails on
 * the flat form — `String(entry[0])` is the first character of the header name, letting banned
 * headers sail through to the client (verified leak: `writeHead(200, ["x-middleware-rewrite", …])`).
 */
export function filterWriteHeadHeadersArg(
  headersArg: unknown,
  isBanned: (name: string) => boolean,
): unknown {
  if (Array.isArray(headersArg)) {
    if (headersArg.length > 0 && !Array.isArray(headersArg[0])) {
      // Flat form: even offsets are names, odd offsets are values — filter pairwise.
      const filtered: unknown[] = [];
      for (let i = 0; i + 1 < headersArg.length; i += 2) {
        if (!isBanned(String(headersArg[i]))) filtered.push(headersArg[i], headersArg[i + 1]);
      }
      return filtered;
    }
    return headersArg.filter((entry) => !isBanned(String((entry as [unknown])[0])));
  }
  if (headersArg && typeof headersArg === "object") {
    for (const key of Object.keys(headersArg)) {
      if (isBanned(key)) {
        delete (headersArg as Record<string, unknown>)[key];
      }
    }
  }
  return headersArg;
}

/** Read the first matching header value (case-insensitive) from `writeHead` rest args. */
export function writeHeadHeaderValue(args: unknown[], wantedName: string): unknown {
  const headersArg = args[typeof args[0] === "string" ? 1 : 0];
  const wantedLower = wantedName.toLowerCase();
  let found: unknown = undefined;
  let matched = false;
  forEachWriteHeadHeader(headersArg, (name, value) => {
    if (!matched && name.toLowerCase() === wantedLower) {
      found = value;
      matched = true;
    }
  });
  return found;
}

/** Expand any `writeHead` headers argument into normalized `[name, value]` string pairs. */
export function writeHeadHeadersToPairs(headersArg: unknown): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  forEachWriteHeadHeader(headersArg, (name, value) => {
    if (Array.isArray(value)) {
      for (const item of value) pairs.push([name, String(item)]);
    } else if (value !== undefined) {
      pairs.push([name, String(value)]);
    }
  });
  return pairs;
}

/** Collect all values for a case-insensitive header name from a `writeHead` headers argument. */
export function collectWriteHeadHeaderValues(headersArg: unknown, wantedLower: string): string[] {
  const found: string[] = [];
  forEachWriteHeadHeader(headersArg, (name, value) => {
    if (name.toLowerCase() !== wantedLower || value === undefined) return;
    found.push(Array.isArray(value) ? value.join(", ") : String(value));
  });
  return found;
}

/** Record headers from a `writeHead` headers argument into a mutable lowercase/object map. */
export function recordWriteHeadHeaders(
  target: Record<string, string | string[]>,
  headersArg: unknown,
): void {
  if (Array.isArray(headersArg)) {
    forEachWriteHeadHeader(headersArg, (rawName, rawVal) => {
      const name = rawName.toLowerCase();
      const val = String(rawVal);
      const existing = target[name];
      if (existing === undefined) target[name] = val;
      else if (Array.isArray(existing)) existing.push(val);
      else target[name] = [existing, val];
    });
  } else if (headersArg && typeof headersArg === "object") {
    for (const [rawName, rawVal] of Object.entries(headersArg as Record<string, unknown>)) {
      if (rawVal === undefined) continue;
      const name = rawName.toLowerCase();
      target[name] = Array.isArray(rawVal) ? rawVal.map(String) : String(rawVal);
    }
  }
}
