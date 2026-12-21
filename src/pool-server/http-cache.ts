import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";

/**
 * Above this size static bodies are streamed instead of buffered. Below it the buffered path
 * stays one syscall and avoids stream setup for the small files that dominate a build.
 */
export const STATIC_STREAM_THRESHOLD_BYTES = 512 * 1024;

export function staticAssetEtag(content: Buffer): string {
  // Weak content-derived identity (`W/"..."`, matching `next start`'s `serve-static.ts`) lets
  // mutable static artifacts such as generated service workers use `max-age=0, must-revalidate`
  // without downloading an unchanged body on every update check. Emit a weak ETag because
  // Envoy's compression sidecar strips strong ETags per RFC 9110 §8.8.3.3 when compressing
  // responses while preserving weak ETags (`W/"..."`), so strong ETags broke `304 Not Modified`
  // revalidation on compressed mutable assets (`sw.js`, `public/` JS/CSS/SVG/JSON/HTML).
  // `ifNoneMatchMatches` performs RFC 9110 §13.1.2 weak comparison. Do not derive this from
  // mtime: staged image layers can change timestamps without changing the asset, while the bytes
  // are the cache validator shared by every pool replica.
  return `W/"${createHash("sha1").update(content).digest("base64url")}"`;
}

/**
 * Weak comparison for RFC 9110 §13.1.2 `If-None-Match` (`"*"` or a comma-delimited list of
 * entity-tags `[W/]"..."`). Commas are legal characters inside an opaque-tag, so splitting on
 * `,` without quote awareness would let `"a,*,b"` falsely match `*` (spurious 304). `W/*` is
 * likewise invalid and never matches.
 */
export function ifNoneMatchMatches(value: string | undefined, etag: string): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const targetOpaque = etag.replace(/^W\//, "");
  let i = 0;
  while (i < trimmed.length) {
    while (
      i < trimmed.length &&
      (trimmed[i] === " " || trimmed[i] === "\t" || trimmed[i] === ",")
    ) {
      i++;
    }
    if (i >= trimmed.length) break;

    if (trimmed.startsWith("W/", i)) i += 2;
    if (trimmed[i] !== '"') {
      // Unquoted or malformed member (e.g. `W/*` or bare token): skip to next comma.
      const nextComma = trimmed.indexOf(",", i);
      if (nextComma === -1) break;
      i = nextComma + 1;
      continue;
    }

    const start = i;
    i++;
    // RFC 9110 §8.8.3: `opaque-tag = DQUOTE *etagc DQUOTE` where `\` (%x5C) is an ordinary
    // literal character with no quoted-pair escaping. Treating `\"` as an escaped quote
    // swallows the closing DQUOTE of a valid tag ending in `\` and breaks parsing of the
    // remaining list members.
    const end = trimmed.indexOf('"', i);
    if (end === -1) break; // unterminated quoted entity-tag
    const candidate = trimmed.slice(start, end + 1);
    i = end + 1;
    while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i++;
    if (i < trimmed.length && trimmed[i] !== ",") {
      // Trailing garbage after closing quote: skip to next comma rather than matching.
      const nextComma = trimmed.indexOf(",", i);
      if (nextComma === -1) break;
      i = nextComma + 1;
      continue;
    }
    if (candidate === targetOpaque) return true;
    if (i < trimmed.length && trimmed[i] === ",") i++;
  }
  return false;
}

/**
 * S14 (AVAILABILITY). Per-path ETag memoization, keyed on identity that changes when the file
 * does (absolute path + size + mtimeMs).
 *
 * Every static/public serve used to `readFileSync` the whole file AND re-hash all of it with
 * SHA-1, on every request — including HEAD, and including the conditional requests these
 * responses invite: they are stamped `public, max-age=0, must-revalidate`, so Cloud CDN
 * revalidates with essentially every client request. A 50 MiB asset therefore cost a full
 * synchronous read plus a full hash per request on a 512 MiB pod, blocking the event loop for
 * the duration. Image content is immutable within a build, so the digest only has to be
 * computed once per file per process.
 *
 * Bounded so a large public/ directory cannot itself become the leak: entries are small
 * (a path plus a base64 digest) and insertion order is maintained as an LRU.
 */
const MAX_MEMOIZED_ETAGS = 4096;
const etagCache = new Map<string, string>();
const pendingEtagCache = new Map<string, Promise<string>>();
const MAX_CONCURRENT_ETAG_HASHES = 4;
const MAX_PENDING_ETAG_HASHES = 64;
let activeEtagHashes = 0;
const etagHashQueue: Array<() => void> = [];

function etagCacheKey(filePath: string, stat: { size: number; mtimeMs: number }): string {
  return `${filePath}:${stat.size}:${stat.mtimeMs}`;
}

function rememberEtag(key: string, etag: string): void {
  etagCache.delete(key);
  while (etagCache.size >= MAX_MEMOIZED_ETAGS) {
    const oldest = etagCache.keys().next().value;
    if (oldest === undefined) break;
    etagCache.delete(oldest);
  }
  etagCache.set(key, etag);
}

function cachedEtag(key: string): string | undefined {
  const cached = etagCache.get(key);
  if (cached === undefined) return undefined;
  // Map iteration order is the LRU order. Touch on every hit.
  etagCache.delete(key);
  etagCache.set(key, cached);
  return cached;
}

/**
 * Zero-I/O cache lookup for a previously computed static asset ETag. Used by HEAD fast paths
 * without `If-None-Match` so probing a cold artifact never reads or hashes its body.
 */
export function getCachedStaticAssetEtag(
  filePath: string,
  stat: { size: number; mtimeMs: number },
): string | undefined {
  return cachedEtag(etagCacheKey(filePath, stat));
}

// Share only in-flight reads, never retain bodies alongside the digest LRU. Fall
// back to streaming under fan-out so a wave of distinct files cannot schedule
// unbounded whole-file allocations. Callers treat the shared bytes as immutable.
const pendingSmallReads = new Map<string, Promise<Buffer>>();
export function readSmallAsset(
  filePath: string,
  stat: { size: number; mtimeMs: number },
): Promise<Buffer> | undefined {
  if (stat.size > STATIC_STREAM_THRESHOLD_BYTES) return;
  const key = etagCacheKey(filePath, stat);
  const pending = pendingSmallReads.get(key);
  if (pending) return pending;
  if (pendingSmallReads.size >= MAX_CONCURRENT_ETAG_HASHES) return;
  const read = readFile(filePath)
    .then((body) => {
      if (!etagCache.has(key)) rememberEtag(key, staticAssetEtag(body));
      return body;
    })
    .finally(() => pendingSmallReads.delete(key));
  pendingSmallReads.set(key, read);
  return read;
}

function pumpEtagHashQueue(): void {
  while (activeEtagHashes < MAX_CONCURRENT_ETAG_HASHES && etagHashQueue.length > 0) {
    etagHashQueue.shift()!();
  }
}

function hashFileWithAdmission(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const start = (): void => {
      activeEtagHashes++;
      const hash = createHash("sha1");
      let settled = false;
      const settle = (error: Error | null, etag?: string): void => {
        if (settled) return;
        settled = true;
        activeEtagHashes--;
        pumpEtagHashQueue();
        if (error) reject(error);
        else resolve(etag!);
      };
      try {
        const stream = createReadStream(filePath);
        stream.on("data", (chunk: Buffer) => hash.update(chunk));
        stream.once("error", (error) => settle(error));
        stream.once("end", () => settle(null, `W/"${hash.digest("base64url")}"`));
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    };

    if (activeEtagHashes < MAX_CONCURRENT_ETAG_HASHES) start();
    else etagHashQueue.push(start);
  });
}

/**
 * The manifest dispatch path needs the same weak, content-derived per-file ETag without first
 * allocating the whole asset or synchronously hashing it on the event loop. Hash one bounded
 * stream, share that work across concurrent first requests, then reuse the digest for the process
 * lifetime. Distinct cold assets are bounded too: at most four descriptors/hash streams run and at
 * most 64 unique hashes may be active or queued. Beyond that, return null so dispatch can safely
 * serve without a validator instead of turning an asset fan-out into descriptor/memory exhaustion.
 */
export async function staticAssetEtagForFileAsync(
  filePath: string,
  stat: { size: number; mtimeMs: number },
): Promise<string | null> {
  const key = etagCacheKey(filePath, stat);
  const cached = cachedEtag(key);
  if (cached !== undefined) return cached;
  const pending = pendingEtagCache.get(key);
  if (pending) return pending;
  if (pendingEtagCache.size >= MAX_PENDING_ETAG_HASHES) return null;

  const computation = hashFileWithAdmission(filePath);
  pendingEtagCache.set(key, computation);
  try {
    const etag = await computation;
    rememberEtag(key, etag);
    return etag;
  } finally {
    if (pendingEtagCache.get(key) === computation) pendingEtagCache.delete(key);
  }
}

/** Test seam — the cache is process-global, so a test that asserts recompute must reset it. */
export function __resetEtagCacheForTests(): void {
  if (activeEtagHashes !== 0 || etagHashQueue.length !== 0 || pendingEtagCache.size !== 0) {
    throw new Error("cannot reset ETag caches while hashes are active or queued");
  }
  etagCache.clear();
}

export function __etagHashStatsForTests(): {
  active: number;
  queued: number;
  pending: number;
  maxActive: number;
  maxPending: number;
} {
  return {
    active: activeEtagHashes,
    queued: etagHashQueue.length,
    pending: pendingEtagCache.size,
    maxActive: MAX_CONCURRENT_ETAG_HASHES,
    maxPending: MAX_PENDING_ETAG_HASHES,
  };
}
