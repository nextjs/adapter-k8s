// Valkey-backed classic incremental `CacheHandler` — the store Next uses for prerendered pages:
// PPR shells (APP_PAGE), ISR pages (PAGES), and route/redirect responses. This is a SEPARATE
// interface from the V2 `use cache` handler (that one is registered via the global symbol and
// handles `use cache` entries); this one is registered via `next.config.cacheHandler` and handles
// the incremental page cache.
//
// Sharing this across replicas is what closes the two remaining cross-replica gaps:
//   - a `use cache` value baked into a STATIC PPR shell now revalidates cross-replica (the shell
//     entry + its tag invalidation live in Valkey, not each pod's local file-system cache);
//   - classic ISR (`export const revalidate`) revalidates cross-replica too — a free side effect.
//
// It reuses the SAME shared Valkey tag manifest as the V2 handler (same keyspace), so a single
// `revalidateTag` is honored consistently by both. Like the V2 handler, it owns its own staleness:
// `get` returns null when the entry's tags have been revalidated since it was stored (Next then
// regenerates), so the per-process `tags-manifest.external` check Next also runs is irrelevant here.
import { hasNonSharedCacheHeaders } from "../../cache-control.js";
import { nextCacheTags } from "../../next-cache-tags.js";
import { decodeNextPathname } from "../../next-runtime/pathname.js";
import { cacheKeys, type CacheScope } from "./keyspace.js";
import type { ValkeyClient } from "./client.js";
import { sampleValkeyClock } from "./valkey-clock.js";
import { logErrorRateLimited, maxCacheEntryBytes, wallClockNow, warnOnce } from "./stream-codec.js";
import {
  areTagsExpired,
  areTagsStale,
  entryEpochKeys,
  entryEpochScript,
  renderEpochArgs,
  updateManifest,
  filterManifestTags,
  isManifestTag,
  isRootParamTag,
  MAX_CLOCK_SKEW_MS,
  parseTagState,
  warnOnClockSkewClamp,
  type TagState,
} from "./tag-manifest.js";
import { taggedSeedAgeExpired } from "./seed-age.js";

const SERVER_LAST_MODIFIED_MARKER = "__adapter_k8s_valkey_time__";

/**
 * Store a classic incremental-cache entry and stamp its creation time from Valkey's clock in the
 * same atomic operation. Tag invalidations are ordered by that clock too. Using the pod clock here
 * made a regeneration written by a slow-clock replica look older than the invalidation it had just
 * consumed, so the first read deleted the fresh entry and every subsequent request failed to find
 * either it or the now-invalid build seed.
 *
 * The payload stays byte-for-byte JSON produced by Node except for one private marker. Decoding and
 * re-encoding it through Lua cjson is unsafe: cjson cannot distinguish an empty JSON array from an
 * empty object, and an empty tag list or headers object would change shape. The exact marker occurs
 * only in the top-level field we create below; strings inside the cached value are JSON-escaped.
 * ARGV is `[payload, ttlSeconds, clientNow]`. The return value is a clock-skew flag for the existing
 * warning path.
 */
export const STORE_INCREMENTAL_ENTRY_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local payload = ARGV[1]
local marker = '{"lastModified":"${SERVER_LAST_MODIFIED_MARKER}"'
if string.sub(payload, 1, string.len(marker)) ~= marker then
  return redis.error_reply('incremental entry timestamp marker missing')
end
${entryEpochScript(2, 4)}
local stamped = '{"lastModified":' .. now .. epochField .. string.sub(payload, string.len(marker) + 1)
redis.call('SET', KEYS[1], stamped, 'EX', ARGV[2])
local clientNow = tonumber(ARGV[3])
if clientNow and math.abs(now - clientNow) > ${MAX_CLOCK_SKEW_MS} then return 1 end
return 0
`;
const RETENTION_MARGIN_SECONDS = 60;
// Retention for entries with no time-based lifetime (`revalidate: false` / static / PPR shells that
// never time-revalidate). Next's semantics are "cache until a tag revalidates it", so these must NOT
// fall to the ~61s numeric-revalidate floor (which would make them cold-miss every minute). Bounded
// (not infinite) so a failed blue/green teardown can't leak build-namespaced keys forever; a build
// living past this simply re-renders the entry once, then re-caches it. Exported: the V2 `use cache`
// handler caps its key TTL at the same bound (M7).
export const DURABLE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

/**
 * Total budget for one entry's stored tag list (N79). A byte budget, not a count: the point of the
 * bound is to keep entry meta and the freshness HMGET argv bounded, and 128 tags of 1024 chars is
 * a bigger list than 500 tags of 40. 64 KiB is far above anything Next generates (a handful of
 * implicit tags plus the app's declared ones) and far below "unbounded".
 *
 * N79 follow-up (review): the budget is spent in UTF-8 BYTES (`Buffer.byteLength`), not in
 * `String#length`. What lands in the entry JSON and in the freshness `HMGET` argv is the encoded
 * form, so a non-ASCII tag costs 2–4 bytes per UTF-16 unit — an explicit `cacheTag()` of Cyrillic
 * or CJK text counts up to 3x what `.length` reports, and a list "within budget" by `.length`
 * could be ~3x over it on the wire. (Per-tag LIMITS still use `.length`: `maxTagLength` mirrors
 * upstream's own `NEXT_CACHE_*_MAX_LENGTH` checks, which are `.length`-based.)
 */
const MAX_TAG_BYTES_PER_ENTRY = 64 * 1024;
/**
 * Defensive count cap on the private root-param markers, which are otherwise never dropped. Next
 * emits one per root layout param (a handful); this only stops a hand-written
 * `x-next-cache-tags: _N_RP_a,_N_RP_b,…` from making the "never drop" rule unbounded. It is also
 * what makes the budget relaxation below a BOUNDED relaxation.
 */
const MAX_ROOT_PARAM_TAGS = 256;

/** One tag's cost against the budget: its UTF-8 bytes plus one separator byte. */
function tagCostBytes(tag: string): number {
  return Buffer.byteLength(tag, "utf8") + 1;
}

/**
 * Bound a tag list for storage (L9/N5/N79): drop malformed tags and bound the total bytes, keeping
 * declared order. Shared by both handlers.
 *
 * N79 — this used to apply a flat 256-char limit and a flat 128-tag cap, and both were wrong for
 * tags NEXT ITSELF generates:
 *
 *   • The 256-char limit is `NEXT_CACHE_TAG_MAX_LENGTH`, which upstream applies only to EXPLICIT
 *     `cacheTag()` values. Implicit path tags are `_N_T_` + `encodeCacheTag(pathname)`, which
 *     percent-encodes every non-ASCII byte and is bounded by `NEXT_CACHE_SOFT_TAG_MAX_LENGTH`
 *     (1024). A measured 63-char Cyrillic pathname expands to a 348-char tag; a 300-char ASCII
 *     path is a 305-char tag. Probed against real Valkey: such an entry was stored with `tags: []`
 *     — so NOTHING, not `revalidatePath` and not `revalidateTag`, could ever invalidate it, for
 *     the 30 days of `DURABLE_TTL_SECONDS` (`revalidate: false` and PPR shells take exactly that
 *     path). Fixed by applying each tag's real upstream limit (`maxTagLength`).
 *
 *   • The 128-count cap kept declared order, and Next appends the private `_N_RP_*` root-param
 *     markers LAST (`use-cache-wrapper.ts`, `rootParamTags` spread after `fullEntry.tags`). So an
 *     entry with ≥128 tags lost exactly those markers — measured: 132 tags in, 128 stored, both
 *     `_N_RP_*` gone — and the reader then finds `paramNames.size === 0` and serves the COARSE
 *     redirect entry's body (a single `0x00` byte) as the cache hit. Fixed by never dropping a
 *     root-param tag and by bounding total bytes instead of truncating the tail.
 *
 * A tag still over its own upstream limit after all that is dropped: upstream cannot target it
 * either (`revalidatePath` refuses a path longer than `NEXT_CACHE_SOFT_TAG_MAX_LENGTH`), so
 * storing it would only cost bytes.
 *
 * N79 follow-up (review) — the budget is now a real UPPER BOUND, which it was not: reserved
 * `_N_RP_*` markers were pushed unconditionally, so once the reserved set alone exceeded the
 * budget, `remainingBudget` went negative and the returned list simply blew past the advertised
 * cap (with `.length` used as the cost, a non-ASCII list blew past it even without any markers).
 *
 * The deliberate resolution when the RESERVED set alone is over budget: raise the budget to fit
 * exactly the reserved markers (leaving nothing for ordinary tags) and warn once — NEVER silently
 * truncate them. Dropping an `_N_RP_*` marker is the bug this whole path exists to prevent: the
 * reader then finds `paramNames.size === 0` and serves a coarse redirect entry's `0x00`
 * placeholder byte as a cache hit. So the honest bound is
 *   `max(MAX_TAG_BYTES_PER_ENTRY, reserved bytes)`
 * with `reserved bytes` itself bounded by `MAX_ROOT_PARAM_TAGS` markers of at most
 * `NEXT_CACHE_SOFT_TAG_MAX_LENGTH` UTF-16 units each (≤ 256 × (3·1024 + 1) ≈ 768 KiB worst case,
 * and ~4 KiB for anything Next actually emits — one marker per root layout param, ASCII names).
 * Bounded and loud beats silently correct-looking.
 */
export function capTags(raw: readonly string[]): string[] {
  const wellFormed: string[] = [];
  const seen = new Set<string>();
  let rootParamCount = 0;
  for (const tag of raw) {
    if (!isManifestTag(tag)) continue;
    if (seen.has(tag)) continue;
    if (isRootParamTag(tag) && ++rootParamCount > MAX_ROOT_PARAM_TAGS) {
      // The one case where a marker IS dropped. Never silent: this is the shape that made the
      // reader serve a coarse entry's placeholder body as a hit.
      warnOnce(
        "cap-tags-root-param-count",
        `[valkey-cache] an entry declared more than ${MAX_ROOT_PARAM_TAGS} private root-param ` +
          `tags (_N_RP_*); the excess is dropped. Next emits one per root layout param, so this ` +
          `indicates a forged x-next-cache-tags header.`,
      );
      continue;
    }
    seen.add(tag);
    wellFormed.push(tag);
  }
  // Reserve the root-param markers' bytes up front: they are load-bearing metadata (see
  // `isRootParamTag`) and must survive even when the rest of the list is over budget.
  let reservedBytes = 0;
  for (const tag of wellFormed) if (isRootParamTag(tag)) reservedBytes += tagCostBytes(tag);
  let budget = MAX_TAG_BYTES_PER_ENTRY;
  if (reservedBytes > budget) {
    warnOnce(
      "cap-tags-reserved-over-budget",
      `[valkey-cache] an entry's private root-param tags (_N_RP_*) alone need ${reservedBytes} ` +
        `bytes, over the ${MAX_TAG_BYTES_PER_ENTRY}-byte per-entry tag budget. Keeping them all ` +
        `and raising this entry's budget to ${reservedBytes} bytes: dropping one would make the ` +
        `reader serve a coarse entry's placeholder body as a cache hit. No ordinary tag is stored ` +
        `for this entry.`,
    );
    budget = reservedBytes;
  }
  budget -= reservedBytes;
  const tags: string[] = [];
  for (const tag of wellFormed) {
    if (isRootParamTag(tag)) {
      tags.push(tag);
      continue;
    }
    const cost = tagCostBytes(tag);
    // Skip (don't stop): a long tag must not shadow the shorter ones declared after it.
    if (cost > budget) continue;
    budget -= cost;
    tags.push(tag);
  }
  return tags;
}

export { assertSafeBuildId } from "./keyspace.js";

// Minimal structural mirror of Next's classic CacheHandler contract (avoids a compile-time
// dependency on Next internals). `value` is an `IncrementalCacheValue`; we serialize its binary
// members (Buffers, the segmentData Map) to base64 for JSON storage.
interface CacheHandlerValue {
  cacheControl?: { revalidate?: number | false; expire?: number };
  lastModified?: number;
  value: unknown | null;
  /** getStored()-only: the entry is soft-stale by tag or age —
   * serve it AND regenerate behind it. Never set on the app-path get(): Next's own
   * incremental-cache layer computes age staleness from lastModified there. */
  isStale?: boolean;
}
interface GetCtx {
  kind?: string;
  revalidate?: number | false;
  softTags?: string[];
  tags?: string[];
  /** Threaded to the seed lookup — the fs-mirror layer needs the fs-cache read semantics. */
  isFallback?: boolean;
  isRoutePPREnabled?: boolean;
}
interface SetCtx {
  tags?: string[];
  cacheControl?: { revalidate?: number | false; expire?: number };
  revalidate?: number | false;
}

interface StoredEntry {
  /** Serialized IncrementalCacheValue (binary members base64-encoded). */
  value: unknown;
  tags: string[];
  lastModified: number;
  tagEpoch?: number;
  /** Retention hint (seconds) for the Valkey key TTL; not the staleness source. */
  ttlSeconds: number;
  /** N80: the route's own `revalidate` window in seconds (`false` = never time-revalidate), kept
   * so a stale-by-tag read can be signalled as SWR rather than as a blocking re-render. */
  revalidateSeconds?: number | false;
  /** N80: the route's `expire` window in seconds, if it has one. */
  expireSeconds?: number;
}

/** Next's generated adapter entrypoint can key a page by its encoded wire pathname even when
 * requestMeta.resolvedPathname is decoded (observed on 16.3.0-canary.97: `/🎉` became
 * `/%F0%9F%8E%89`). Build seeds and revalidatePath use manifest pathnames, so the two spellings
 * otherwise become disjoint cache entries. `decodeNextPathname` mirrors Next's segment decoder:
 * it exposes UTF-8 text without collapsing encoded and double-encoded path delimiters into one
 * identity. Only pathname-like keys participate; FETCH/image keys are opaque hashes and never
 * start with `/`. */
function canonicalPathCacheKey(cacheKey: string): string {
  if (!cacheKey.startsWith("/")) return cacheKey;
  return decodeNextPathname(cacheKey);
}

/**
 * N80: the `lastModified` to report for an entry that a PROFILED (soft) tag revalidation marked
 * stale. This must not be `-1`.
 *
 * `-1` is not "revalidate in the background" — `incremental-cache/index.ts` maps it to
 * `isStale = -1`, and `response-cache/index.ts` implements that as "do NOT early-resolve with the
 * stale value", i.e. the user waits for a full render. `FileSystemCache` never returns `-1` for a
 * merely-stale tag: it returns `null` for an EXPIRED tag and the untouched entry otherwise, letting
 * `index.ts` set `isStale = true` (serve stale + revalidate in the background). Measured before this
 * fix: `after profiled revalidateTag: lastModified = -1` — so `revalidateTag(tag, profile)` blocked
 * here while being instant-with-SWR under `next start`, breaking parity.
 *
 * The way to say "stale, serve it, revalidate behind the request" through this interface is a real
 * `lastModified` that sits just past the route's revalidate window but still inside its expire
 * window: `index.ts` computes `revalidateAfter = revalidate*1000 + lastModified` and sets
 * `isStale = true` when that is in the past, and only escalates to `-1` when
 * `expire*1000 + lastModified` is also past. `-1` remains the answer when SWR is not expressible:
 * a route with no numeric `revalidate` (`revalidate: false`, PPR shells) has `revalidateAfter ===
 * false`, so nothing but `-1` can force a revalidation, and an `expire` window too short to hold
 * the shift genuinely IS past expiry.
 */
function staleByTagLastModified(
  entry: StoredEntry,
  now: number,
  currentRevalidate?: number | false,
  allowNegative = false,
): number {
  const revalidate =
    typeof currentRevalidate === "number" && Number.isFinite(currentRevalidate)
      ? currentRevalidate
      : entry.revalidateSeconds;
  if (typeof revalidate !== "number" || !Number.isFinite(revalidate)) return -1;
  // One second past the revalidate boundary: `revalidateAfter` lands at `now - 1000 < now`.
  const shifted = now - revalidate * 1000 - 1000;
  if (!Number.isFinite(shifted)) return -1;
  // FETCH has no `lastModified === -1` special case in Next's IncrementalCache. A
  // `revalidate:false` read uses INFINITE_CACHE, whose window is longer than the current epoch;
  // preserve the negative timestamp so Next's ordinary age calculation still sees it as stale.
  if (shifted <= 0 && !allowNegative) return -1;
  const expire = entry.expireSeconds;
  if (
    !allowNegative &&
    typeof expire === "number" &&
    Number.isFinite(expire) &&
    expire * 1000 + shifted < now
  ) {
    return -1;
  }
  return shifted;
}

/**
 * Parse and validate a stored incremental entry (L5). A corrupt entry — wrong JSON, non-finite
 * `lastModified`/`ttlSeconds`, a non-array tag list, or a missing `value` member (`null` is a
 * REAL cached value, but it must be present) — degrades to a miss so Next regenerates.
 */
function parseStoredEntry(raw: string): StoredEntry | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const e = parsed as Record<string, unknown>;
  if (!Number.isFinite(e.lastModified)) return undefined;
  if (e.tagEpoch !== undefined && !Number.isSafeInteger(e.tagEpoch)) return undefined;
  if (!Array.isArray(e.tags) || !e.tags.every((tag) => typeof tag === "string")) return undefined;
  if (typeof e.ttlSeconds !== "number" || !Number.isFinite(e.ttlSeconds) || e.ttlSeconds <= 0) {
    return undefined;
  }
  if (!("value" in e)) return undefined;
  // N80: the cache-control window is advisory (it only shapes the stale-by-tag `lastModified`), so
  // a corrupt/absent value degrades to "unknown" rather than to a miss — but it must never reach
  // the arithmetic as NaN.
  if (
    "revalidateSeconds" in e &&
    e.revalidateSeconds !== false &&
    !Number.isFinite(e.revalidateSeconds)
  ) {
    delete e.revalidateSeconds;
  }
  if ("expireSeconds" in e && !Number.isFinite(e.expireSeconds)) delete e.expireSeconds;
  return e as unknown as StoredEntry;
}

/** A build-time prerender usable as a cache entry when Valkey has no stored value. */
export interface SeedEntry {
  lastModified: number;
  tags: string[];
  value: Record<string, unknown>;
  cacheControl?: { revalidate?: number | false; expire?: number };
}

export interface ValkeyIncrementalCacheOptions {
  client: ValkeyClient;
  buildId: string;
  scope?: CacheScope | undefined;
  /** Stable build timestamp from the routing manifest, when available. */
  seedBuiltAt?: string | undefined;
  now?: () => number;
  /**
   * Build-seed fallback (see build-seed-index.ts). `next start`'s filesystem cache STARTS
   * FULL — the build outputs are its initial content — while a custom handler starts empty.
   * Next assumes the full model: `dynamicParams: false` refuses to render dynamically and
   * throws "invariant: cache entry required but not generated" on a miss (500'd live on GKE,
   * 2026-07-30), and first requests to any prerendered page re-render instead of serving the
   * artifact. On a Valkey MISS this consults the on-disk build prerender, restoring the
   * warm-start model; stored entries always win, and `set` still writes to Valkey so
   * regeneration owns the key from then on.
   */
  seedLookup?: (
    cacheKey: string,
    ctx?: { kind?: string; isFallback?: boolean; isRoutePPREnabled?: boolean },
  ) => Promise<SeedEntry | null>;
}

// ---- binary (de)serialization: Buffers ↔ base64, the segmentData Map ↔ an object ----

function estimateEncodedBytes(value: unknown, limit: number): number {
  if (value === null || value === undefined) return 4;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8") + 2;
  if (Buffer.isBuffer(value)) return Math.ceil((value.byteLength * 4) / 3) + 12;
  if (value instanceof Map) {
    let total = 16;
    for (const [k, v] of value) {
      total += Buffer.byteLength(String(k), "utf8") + 4 + estimateEncodedBytes(v, limit - total);
      if (total > limit) return total;
    }
    return total;
  }
  if (Array.isArray(value)) {
    let total = 2;
    for (const item of value) {
      total += estimateEncodedBytes(item, limit - total) + 1;
      if (total > limit) return total;
    }
    return total;
  }
  if (typeof value === "object") {
    let total = 2;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      total += Buffer.byteLength(k, "utf8") + 4 + estimateEncodedBytes(v, limit - total);
      if (total > limit) return total;
    }
    return total;
  }
  return 8;
}

function encodeValue(value: Record<string, unknown> | null): unknown {
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = { ...value };
  if (Buffer.isBuffer(value.rscData)) out.rscData = { __b64: value.rscData.toString("base64") };
  if (Buffer.isBuffer(value.body)) out.body = { __b64: value.body.toString("base64") };
  // IMAGE entries (kind === "IMAGE", used when images.customCacheHandler is on) carry a raw Buffer.
  if (Buffer.isBuffer(value.buffer)) out.buffer = { __b64: value.buffer.toString("base64") };
  if (value.segmentData instanceof Map) {
    // Null-prototype object so a segment key named "__proto__" is serialized as an own
    // property rather than invoking Object.prototype.__proto__ and being dropped.
    const seg: Record<string, string> = Object.create(null);
    for (const [k, v] of value.segmentData as Map<string, Buffer>) seg[k] = v.toString("base64");
    out.segmentData = { __segmap: seg };
  }
  return out;
}

function decodeValue(value: unknown): { ok: true; value: unknown } | { ok: false } {
  if (!value || typeof value !== "object") return { ok: true, value };
  const v = value as Record<string, unknown>;
  const out: Record<string, unknown> = { ...v };
  const decodeB64Field = (field: "rscData" | "body" | "buffer"): boolean => {
    const raw = v[field];
    if (raw && typeof raw === "object" && !Array.isArray(raw) && "__b64" in (raw as object)) {
      const encoded = (raw as { __b64?: unknown }).__b64;
      if (typeof encoded !== "string") return false;
      out[field] = Buffer.from(encoded, "base64");
    }
    return true;
  };
  if (!decodeB64Field("rscData") || !decodeB64Field("body") || !decodeB64Field("buffer")) {
    return { ok: false };
  }
  if (
    v.segmentData &&
    typeof v.segmentData === "object" &&
    !Array.isArray(v.segmentData) &&
    "__segmap" in (v.segmentData as object)
  ) {
    const seg = (v.segmentData as { __segmap?: unknown }).__segmap;
    if (!seg || typeof seg !== "object" || Array.isArray(seg)) return { ok: false };
    const map = new Map<string, Buffer>();
    for (const [k, s] of Object.entries(seg as Record<string, unknown>)) {
      if (typeof s !== "string") return { ok: false };
      map.set(k, Buffer.from(s, "base64"));
    }
    out.segmentData = map;
  }
  return { ok: true, value: out };
}

function tagsFromFetchValue(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const tags = (value as { tags?: unknown }).tags;
  return Array.isArray(tags)
    ? capTags(tags.filter((tag): tag is string => typeof tag === "string"))
    : [];
}

function extractTags(value: Record<string, unknown> | null, ctx: SetCtx): string[] {
  const raw = ctx.tags?.length
    ? ctx.tags
    : nextCacheTags(value?.headers as Record<string, unknown> | undefined);
  // Bound the stored list (L9/N79): each tag against its own upstream length limit, the whole
  // list against a byte budget, and Next's private `_N_RP_*` markers never dropped.
  return capTags(raw);
}

/**
 * Valkey-backed classic incremental cache handler. Registered via `next.config.cacheHandler`.
 * All Valkey I/O is defensive — a cache outage degrades to a miss (Next regenerates), never a crash.
 */
export class ValkeyIncrementalCacheHandler {
  private readonly client: ValkeyClient;
  private readonly now: () => number;
  private readonly prefix: string;
  private readonly tagsKey: string;
  private readonly seedLookup: ValkeyIncrementalCacheOptions["seedLookup"];
  private readonly seedBuiltAt: number | undefined;

  constructor(options: ValkeyIncrementalCacheOptions) {
    this.client = options.client;
    // N8: never Date.now — patched to throw inside tracked static renders (see wallClockNow).
    this.now = options.now ?? wallClockNow;
    // N82: validate at the point of consumption — this is where the build id becomes keyspace.
    const keys = cacheKeys(options.buildId, options.scope);
    this.prefix = keys.prefix;
    this.tagsKey = keys.tagsKey;
    this.seedLookup = options.seedLookup;
    this.seedBuiltAt =
      options.seedBuiltAt === undefined ? undefined : Date.parse(options.seedBuiltAt);
  }

  private entryKey(cacheKey: string): string {
    return `${this.prefix}inc:${cacheKey}`;
  }

  private fetchTagsKey(cacheKey: string): string {
    return `${this.prefix}inc-fetch-tags:${cacheKey}`;
  }

  /**
   * FileSystemCache keeps a FETCH value's `tags` field aligned with the current read context.
   * Rewriting our serialized entry from `get()` would be unsafe: a late read could overwrite a
   * concurrent regeneration's value and timestamp. Keep that mutable metadata in a companion key
   * instead. Its last-writer-wins behavior matches FileSystemCache while the cached body remains
   * untouched.
   */
  private async reconcileFetchTags(
    cacheKey: string,
    value: unknown,
    fallbackTags: string[],
    requestTags: string[] | undefined,
    ttlSeconds: number,
  ): Promise<unknown> {
    if (!value || typeof value !== "object") return value;
    let storedTags = tagsFromFetchValue(value);
    if (storedTags.length === 0) storedTags = fallbackTags;

    try {
      const raw = await this.client.get(this.fetchTagsKey(cacheKey));
      if (raw) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = undefined;
        }
        if (Array.isArray(parsed) && parsed.every((tag) => typeof tag === "string"))
          storedTags = capTags(parsed);
      }
    } catch (error) {
      logErrorRateLimited(
        "fetch-tag-metadata-read",
        "[valkey-cache] FETCH tag metadata could not be read; using the cached value's existing tags",
        error,
      );
    }

    const currentTags = requestTags === undefined ? undefined : capTags(requestTags);
    if (currentTags && !currentTags.every((tag) => storedTags.includes(tag))) {
      storedTags = currentTags;
      try {
        await this.client.set(
          this.fetchTagsKey(cacheKey),
          JSON.stringify(storedTags),
          "EX",
          Math.max(1, Math.ceil(ttlSeconds)),
        );
      } catch (error) {
        // The current request still receives correct metadata. Only persistence is lost.
        logErrorRateLimited(
          "fetch-tag-metadata-write",
          "[valkey-cache] FETCH tag metadata could not be persisted; the cached body remains usable",
          error,
        );
      }
    }

    return { ...(value as Record<string, unknown>), tags: storedTags };
  }

  /**
   * Valkey had nothing for this key: consult the build seed. Tag semantics mirror the stored
   * path — a HARD-invalidated tag (updateTag / expireTag, or revalidateTag's expire:0 form)
   * kills the seed exactly as it deletes a stored entry, and a soft-stale tag serves the seed
   * while signalling stale so Next revalidates behind the request. Age-based ISR staleness
   * needs nothing here: Next compares `lastModified` (the build artifact's mtime) against the
   * route's revalidate window itself, which is precisely `next start` serving a stale
   * filesystem entry and regenerating in the background.
   */
  private async seedFallback(
    cacheKey: string,
    ctx: GetCtx,
    peek: boolean,
  ): Promise<CacheHandlerValue | null> {
    if (!this.seedLookup) return null;
    try {
      const seed = await this.seedLookup(cacheKey, {
        ...(ctx.kind !== undefined ? { kind: ctx.kind } : {}),
        ...(ctx.isFallback !== undefined ? { isFallback: ctx.isFallback } : {}),
        ...(ctx.isRoutePPREnabled !== undefined
          ? { isRoutePPREnabled: ctx.isRoutePPREnabled }
          : {}),
      });
      if (!seed) return null;
      const value =
        ctx.kind === "FETCH"
          ? await this.reconcileFetchTags(
              cacheKey,
              seed.value,
              seed.tags,
              ctx.tags,
              DURABLE_TTL_SECONDS,
            )
          : seed.value;
      const tags =
        ctx.kind === "FETCH"
          ? [...capTags(ctx.tags ?? []), ...capTags(ctx.softTags ?? [])]
          : [...seed.tags, ...(ctx.softTags ?? ctx.tags ?? [])];
      // Bound a tagged build artifact's trust lifetime to the shared tag-manifest retention
      // window. Prefer the routing manifest's build timestamp when supplied (reproducible
      // container builders such as Kaniko `--reproducible` or BuildKit `rewrite-timestamp`
      // clamp layer file mtimes to epoch 0, which must not falsely expire a fresh build);
      // fall back to the seed file mtime only when no manifest build timestamp was provided.
      const seedAgeTimestamp =
        this.seedBuiltAt === undefined ? seed.lastModified : this.seedBuiltAt;
      if (taggedSeedAgeExpired(tags, seedAgeTimestamp, this.now())) return null;
      const manifest = await this.tagStates(tags);
      // Skip the Valkey TIME round trip when the seed has no tags to evaluate against the
      // shared manifest — local wall clock suffices for age checks and keeps untagged seeds
      // working even when Valkey is briefly unreachable.
      let serverNow: number;
      let localNow: number;
      if (tags.length === 0) {
        localNow = this.now();
        serverNow = localNow;
      } else {
        const clock = await sampleValkeyClock(this.client, this.now);
        serverNow = clock.serverNow;
        localNow = clock.localNow;
      }
      // A seed may predate an event from another build, even one that landed before pod startup.
      // Its filesystem mtime belongs to the build host's clock, so compare runtime events against
      // zero instead of mixing that third clock domain with Valkey's timestamps.
      if (areTagsExpired(tags, 0, manifest, serverNow)) return null;
      const staleByTag = areTagsStale(tags, 0, manifest);
      const seedRevalidate =
        ctx.kind === "FETCH" && typeof seed.value.revalidate === "number"
          ? seed.value.revalidate
          : undefined;
      const effectiveFetchRevalidate =
        ctx.kind === "FETCH" && typeof ctx.revalidate === "number"
          ? ctx.revalidate
          : seedRevalidate;
      const staleByAge =
        effectiveFetchRevalidate !== undefined &&
        localNow >= seed.lastModified + effectiveFetchRevalidate * 1000;
      // Dispatch reads report staleness separately because no Next incremental-cache layer sits
      // above them to interpret an adjusted lastModified timestamp.
      if (peek) {
        return {
          lastModified: seed.lastModified,
          value: value as CacheHandlerValue["value"],
          ...(staleByTag || staleByAge ? { isStale: true } : {}),
        };
      }
      const signalStale = staleByTag || (ctx.kind === "FETCH" && staleByAge);
      const effectiveSeedRevalidate =
        ctx.kind === "FETCH" ? seedRevalidate : seed.cacheControl?.revalidate;
      const effectiveSeedExpire = ctx.kind === "FETCH" ? undefined : seed.cacheControl?.expire;
      const result: CacheHandlerValue = {
        ...(ctx.kind !== "FETCH" && seed.cacheControl !== undefined
          ? { cacheControl: seed.cacheControl }
          : {}),
        lastModified: signalStale
          ? staleByTagLastModified(
              {
                lastModified: seed.lastModified,
                ...(effectiveSeedRevalidate !== undefined
                  ? { revalidateSeconds: effectiveSeedRevalidate }
                  : {}),
                ...(effectiveSeedExpire !== undefined
                  ? { expireSeconds: effectiveSeedExpire }
                  : {}),
              } as StoredEntry,
              localNow,
              ctx.kind === "FETCH" ? ctx.revalidate : (effectiveSeedRevalidate ?? ctx.revalidate),
              ctx.kind === "FETCH",
            )
          : seed.lastModified,
        value: value as CacheHandlerValue["value"],
      };
      return result;
    } catch (error) {
      logErrorRateLimited(
        "cache-seed",
        "[valkey-cache] build-seed fallback failed; treating it as a miss",
        error,
      );
      return null;
    }
  }

  /** Dispatch reads (getStored/getSeed/getPeek) accept already-decoded manifest pathnames.
   * Only Next's get/set boundary decodes wire keys. Decoding here again would alias a literal
   * percent sequence such as `/posts/%41` with `/posts/A` and replay another route's page.
   * get() without the seed fallback: STORED entries only (a post-deploy write or null). */
  async getStored(cacheKey: string, ctx: GetCtx = {}): Promise<CacheHandlerValue | null> {
    return this.getImpl(cacheKey, ctx, { skipSeed: true, peek: true });
  }

  /** The complement of getStored(): SEED entries only (build artifacts), never a stored
   * write. The dispatch template-shell rung reads through this — a stored entry answering
   * a TEMPLATE key would share one sibling's materialized page across the whole route.
   * Serving-only like every dispatch read (see getPeek). */
  async getSeed(cacheKey: string, ctx: GetCtx = {}): Promise<CacheHandlerValue | null> {
    return this.seedFallback(cacheKey, ctx, true);
  }

  /** Dispatch serving read. Staleness is reported through `isStale` with the true timestamp. */
  async getPeek(cacheKey: string, ctx: GetCtx = {}): Promise<CacheHandlerValue | null> {
    return this.getImpl(cacheKey, ctx, { skipSeed: false, peek: true });
  }

  async get(cacheKey: string, ctx: GetCtx = {}): Promise<CacheHandlerValue | null> {
    cacheKey = canonicalPathCacheKey(cacheKey);
    return this.getImpl(cacheKey, ctx, { skipSeed: false, peek: false });
  }

  private async getImpl(
    cacheKey: string,
    ctx: GetCtx,
    { skipSeed, peek }: { skipSeed: boolean; peek: boolean },
  ): Promise<CacheHandlerValue | null> {
    try {
      const raw = await this.client.get(this.entryKey(cacheKey));
      if (!raw) return skipSeed ? null : this.seedFallback(cacheKey, ctx, peek);
      const entry = parseStoredEntry(raw);
      if (!entry) return skipSeed ? null : this.seedFallback(cacheKey, ctx, peek); // corrupt entry → seed, else miss (L5)

      const decoded = decodeValue(entry.value);
      if (!decoded.ok) return skipSeed ? null : this.seedFallback(cacheKey, ctx, peek);
      let value = decoded.value;
      if (ctx.kind === "FETCH") {
        value = await this.reconcileFetchTags(
          cacheKey,
          value,
          entry.tags,
          ctx.tags,
          entry.ttlSeconds,
        );
      }
      // FETCH freshness follows FileSystemCache: current hard + soft request tags are the source
      // of truth. Other entry kinds own their tags in the stored response metadata.
      const tags =
        ctx.kind === "FETCH"
          ? [...capTags(ctx.tags ?? []), ...capTags(ctx.softTags ?? [])]
          : [...entry.tags, ...(ctx.softTags ?? ctx.tags ?? [])];
      const manifest = await this.tagStates(tags);
      const clock = await sampleValkeyClock(this.client, this.now);
      if (areTagsExpired(tags, entry.lastModified, manifest, clock.serverNow, entry.tagEpoch)) {
        // Leave the expired value for its bounded TTL. A blind DEL after this read can race a
        // concurrent regeneration and delete the fresh replacement.
        return null; // hard-revalidated → miss → Next regenerates + calls set
      }
      // A stale (SWR) tag must make Next serve this value and revalidate BEHIND the request —
      // never block on a fresh render (N80, see `staleByTagLastModified`).
      //
      const staleByTag = areTagsStale(tags, entry.lastModified, manifest, entry.tagEpoch);
      const effectiveFetchRevalidate =
        ctx.kind === "FETCH" && typeof ctx.revalidate === "number"
          ? ctx.revalidate
          : entry.revalidateSeconds;
      const staleByAge =
        typeof effectiveFetchRevalidate === "number" &&
        clock.serverNow >= entry.lastModified + effectiveFetchRevalidate * 1000;
      const localLastModified = clock.toLocal(entry.lastModified);
      if (peek) {
        // Age staleness is computed here because no Next incremental-cache layer sits above
        // dispatch's serving-only callers.
        return {
          lastModified: localLastModified,
          value,
          ...(staleByTag || staleByAge ? { isStale: true } : {}),
        };
      }
      // Every stale reader gets the signal. Next's ResponseCache batcher still deduplicates work
      // within a process; duplicate cross-replica regeneration is safer than suppressing the only
      // reader that can schedule it.
      const signalStale = staleByTag || (ctx.kind === "FETCH" && staleByAge);
      const result = {
        // A peer may remember a different route lifetime. Next uses the returned
        // policy for both revalidation and hard expiry of this specific entry.
        ...(ctx.kind !== "FETCH" && entry.revalidateSeconds !== undefined
          ? {
              cacheControl: {
                revalidate: entry.revalidateSeconds,
                ...(entry.expireSeconds !== undefined ? { expire: entry.expireSeconds } : {}),
              },
            }
          : {}),
        lastModified: signalStale
          ? staleByTagLastModified(
              entry,
              clock.localNow,
              ctx.kind === "FETCH" ? ctx.revalidate : (entry.revalidateSeconds ?? ctx.revalidate),
              ctx.kind === "FETCH",
            )
          : localLastModified,
        value,
      };
      return result;
    } catch (error) {
      // N81: fail open to a miss (Next regenerates) — but SAY SO. This catch was bare, so a
      // PERMANENT read failure (NOAUTH, WRONGTYPE, a cluster -MOVED, an exhausted breaker, an
      // invalid URL) produced ZERO log lines while the pool re-rendered everything from scratch
      // forever. Measured before the fix: four handler operations against a dead Valkey emitted 0
      // log lines. M1's own rationale in stream-codec.ts says an outage "must still be OBSERVABLE".
      logErrorRateLimited(
        "cache-get",
        "[valkey-cache] incremental cache read failed; treating it as a miss (the pool is rendering uncached)",
        error,
      );
      return null;
    }
  }

  async set(
    cacheKey: string,
    data: Record<string, unknown> | null,
    ctx: SetCtx = {},
  ): Promise<void> {
    cacheKey = canonicalPathCacheKey(cacheKey);
    try {
      // Never persist private, non-storable, or Set-Cookie HTTP responses into the shared
      // cross-replica Valkey cache. FETCH entries cache explicit upstream fetch() calls and carry
      // upstream headers under `data.data.headers`, not top-level response headers.
      if (
        data &&
        typeof data === "object" &&
        data.kind !== "FETCH" &&
        hasNonSharedCacheHeaders((data as { headers?: Record<string, unknown> }).headers)
      ) {
        return;
      }
      // `null` is a real cached value (Next stores it for not-found / 404 responses) — keep it as an
      // entry so the negative result is shared across replicas, don't delete.
      const tags = extractTags(data, ctx);
      // FETCH entries carry their revalidate on the value (SetIncrementalFetchCacheContext has no
      // `revalidate`); everything else carries it on ctx. Fall back to ctx for both.
      const dataRevalidate =
        data?.kind === "FETCH" && typeof (data as { revalidate?: unknown }).revalidate === "number"
          ? (data as { revalidate: number }).revalidate
          : undefined;
      const revalidate =
        typeof dataRevalidate === "number"
          ? dataRevalidate
          : typeof ctx.revalidate === "number"
            ? ctx.revalidate
            : typeof ctx.cacheControl?.revalidate === "number"
              ? ctx.cacheControl.revalidate
              : undefined;
      // N6: a non-finite numeric lifetime (`revalidate: Infinity` / NaN — `typeof` says
      // "number" for both) must be rejected BEFORE capping with DURABLE_TTL_SECONDS, otherwise
      // `Math.min(Infinity, DURABLE_TTL_SECONDS)` would mask an invalid non-finite lifetime.
      if (
        (typeof revalidate === "number" && !Number.isFinite(revalidate)) ||
        (typeof ctx.cacheControl?.expire === "number" && !Number.isFinite(ctx.cacheControl.expire))
      ) {
        warnOnce(
          "nonfinite-lifetime",
          "[valkey-cache] refusing to cache an incremental entry with a non-finite revalidate/expire; treating it as uncacheable",
        );
        return;
      }
      // A numeric revalidate or expire gives a time-based TTL; their ABSENCE (e.g. `revalidate:false`
      // → undefined here) means "never time-revalidate" → durable retention, not the 1s+margin floor.
      // Cap numeric lifetimes at DURABLE_TTL_SECONDS (matching V2 M7) so Next's INFINITE_CACHE
      // (~136 years) never leaves orphaned build-namespaced keys alive past 30 days.
      const hasNumericLifetime =
        typeof revalidate === "number" || typeof ctx.cacheControl?.expire === "number";
      const ttlSeconds = hasNumericLifetime
        ? Math.min(
            Math.max(revalidate ?? 0, ctx.cacheControl?.expire ?? 0, 1) + RETENTION_MARGIN_SECONDS,
            DURABLE_TTL_SECONDS,
          )
        : DURABLE_TTL_SECONDS;
      const limit = maxCacheEntryBytes();
      if (estimateEncodedBytes(data, limit) > limit) {
        warnOnce(
          "oversize-entry",
          `[valkey-cache] an incremental cache entry exceeded ADAPTER_K8S_MAX_CACHE_ENTRY_BYTES; it was not cached (further occurrences logged once per process)`,
        );
        return;
      }
      const clientNow = this.now();
      const entry = {
        // Keep the marker FIRST: the Lua write asserts and replaces the exact JSON prefix, so
        // application data carrying an identical nested field can never be mistaken for it.
        lastModified: SERVER_LAST_MODIFIED_MARKER,
        value: encodeValue(data),
        tags,
        ttlSeconds: Math.ceil(ttlSeconds),
        // N80: remember the route's own cache-control window so a stale-by-tag read can express
        // stale-while-revalidate instead of forcing a blocking render.
        revalidateSeconds: typeof revalidate === "number" ? revalidate : false,
        ...(typeof ctx.cacheControl?.expire === "number"
          ? { expireSeconds: ctx.cacheControl.expire }
          : {}),
      } satisfies Omit<StoredEntry, "lastModified"> & { lastModified: string };
      const serialized = JSON.stringify(entry);
      // M6: skip (and log once) when the serialized entry exceeds the configured cap — an
      // oversized page/shell must not be pushed through the socket into Valkey unboundedly.
      if (Buffer.byteLength(serialized, "utf8") > limit) {
        warnOnce(
          "oversize-entry",
          `[valkey-cache] an incremental cache entry exceeded ADAPTER_K8S_MAX_CACHE_ENTRY_BYTES; it was not cached (further occurrences logged once per process)`,
        );
        return;
      }
      const keys = [this.entryKey(cacheKey), ...entryEpochKeys(this.tagsKey)];
      const clamped = await this.client.eval(
        STORE_INCREMENTAL_ENTRY_SCRIPT,
        keys.length,
        ...keys,
        serialized,
        String(entry.ttlSeconds),
        String(clientNow),
        ...renderEpochArgs(this.tagsKey),
      );
      if (clamped === -1) return; // Do not update FETCH tag metadata for a rejected render.
      warnOnClockSkewClamp(clamped);
      if (data?.kind === "FETCH") {
        const valueTags = tagsFromFetchValue(data);
        const fetchTags =
          ctx.tags !== undefined ? capTags(ctx.tags) : valueTags.length > 0 ? valueTags : tags;
        try {
          await this.client.set(
            this.fetchTagsKey(cacheKey),
            JSON.stringify(fetchTags),
            "EX",
            entry.ttlSeconds,
          );
        } catch (error) {
          // The primary entry is already committed atomically. Losing companion metadata must not
          // misreport that body write as failed or delete it.
          logErrorRateLimited(
            "fetch-tag-metadata-write",
            "[valkey-cache] FETCH tag metadata could not be persisted; the cached body remains usable",
            error,
          );
        }
      }
    } catch (error) {
      // Cache write failure must not break the response — but it must be observable (N81, see
      // the matching comment in `get`).
      logErrorRateLimited(
        "cache-set",
        "[valkey-cache] incremental cache write failed; the entry was not cached (the pool will re-render it)",
        error,
      );
    }
  }

  async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    // N83: one shared filter for both handlers, so a tag that can be stored is a tag that can be
    // revalidated (and an empty-string tag never becomes a manifest field).
    const list = filterManifestTags(Array.isArray(tags) ? tags : [tags]);
    if (list.length === 0) return;
    try {
      const now = this.now();
      await updateManifest(this.client, this.tagsKey, list, now, durations);
    } catch (error) {
      // Best-effort; a missed manifest write means a revalidation is skipped, not a crash — but
      // it must be OBSERVABLE (M1). Rate-limited so a Valkey outage doesn't spam per-request logs.
      logErrorRateLimited(
        "revalidateTag",
        "[valkey-cache] revalidateTag failed to write the shared tag manifest; invalidation may be lost",
        error,
      );
    }
  }

  resetRequestCache(): void {
    // No per-request in-memory state to reset (every read hits the shared store live).
  }

  private async tagStates(tags: string[]): Promise<Map<string, TagState>> {
    const manifest = new Map<string, TagState>();
    if (tags.length === 0) return manifest;
    const values = await this.client.hmget(this.tagsKey, ...tags);
    tags.forEach((tag, i) => {
      const rawState = values[i];
      if (rawState) {
        // Corrupt fields degrade to "no state" (a corrupt `at` becomes 0); never throw (L5).
        const state = parseTagState(rawState);
        if (state) manifest.set(tag, state);
      }
    });
    return manifest;
  }
}
