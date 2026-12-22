import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { cacheKeys, type CacheScope } from "./keyspace.js";
import type { ValkeyClient } from "./client.js";
import { capTags, DURABLE_TTL_SECONDS } from "./incremental-cache-handler.js";
import { sampleValkeyClock } from "./valkey-clock.js";
import {
  bufferToStream,
  drainEntryValue,
  logErrorRateLimited,
  maxCacheEntryBytes,
  wallClockNow,
  warnOnce,
} from "./stream-codec.js";
import {
  entryEpochKeys,
  entryEpochScript,
  renderEpochArgs,
  renderHost,
  renderStoreKey,
  type RenderSnapshot,
  updateManifest,
  evaluateEntry,
  filterManifestTags,
  maxExpiration,
  MAX_CLOCK_SKEW_MS,
  parseTagState,
  TAG_MANIFEST_EPOCH_FIELD,
  warnOnClockSkewClamp,
  type TagManifest,
  type TagState,
  type Freshness,
} from "./tag-manifest.js";
import type { CacheEntry, CacheHandler, Timestamp } from "./types.js";

/** JSON metadata stored alongside the buffered value. */
interface StoredMeta {
  tags: string[];
  stale: number;
  timestamp: number;
  tagEpoch?: number;
  expire: number;
  revalidate: number;
}

interface StoredRead {
  meta: StoredMeta;
  localTimestamp: number;
  tagExpiresAt: number;
  manifest: TagManifest;
  value: Buffer;
  freshness: Freshness;
}

// Keep preflight independent of the number of keys the application has written.
// A collision only invalidates an unrelated local hit. Never reuse a timestamp as
// the version since two successful writes can have the same computation start.
// Capture the random nonce once at module load (before Next's setup-node-env patches
// `node:crypto.randomUUID` as SyncIO, which would abort Cache Components prerenders
// if called inside `set()`).
const PROCESS_VERSION_NONCE = randomUUID();
let nextHandlerInstanceId = 0;
const VERSION_FIELDS = Array.from({ length: 128 }, (_, i) => String(i));
function versionSlot(key: string): number {
  return createHash("sha256").update(key).digest()[0]! % VERSION_FIELDS.length;
}
// On an epoch change, recheck at most one bounded HMGET of locally relevant
// fields, independent of both manifest cardinality and the number of local keys.
const MAX_PREFLIGHT_TAGS = 256;
const MAX_PREFLIGHT_TAG_BYTES = 64 * 1024;

// The entry's tag order is fixed. Record only nonempty states and their indices.
// Using the original server watermarks avoids comparing timestamps across clocks
// and preserves unchanged future expirations without another clock sample.
function tagSignature(tags: string[], manifest: TagManifest): string {
  let hash: ReturnType<typeof createHash> | undefined;
  tags.forEach((tag, i) => {
    const state = manifest.get(tag);
    if (state) {
      hash ??= createHash("sha256");
      hash.update(
        JSON.stringify([
          i,
          state.stale,
          state.expired,
          state.at,
          state.staleEpoch,
          state.expiredEpoch,
        ]),
      );
    }
  });
  return hash?.digest("base64") ?? "";
}

interface LocalEntry {
  tagSignature: string;
  slot: number;
  version: string | null;
  /** Earliest applicable tag expiry, translated to this replica's clock. */
  tagExpiresAt: number;
  tags: string[];
  /** Implicit tags whose shared manifest state was checked before this backing entry was warmed. */
  verifiedSoftTags: string[];
  stale: number;
  timestamp: number;
  expire: number;
  revalidate: number;
  value: Buffer;
}

const SERVER_TIMESTAMP_MARKER = "__adapter_k8s_valkey_time__";

/**
 * Store a V2 entry with its computation-start timestamp translated into Valkey's clock domain.
 * The translation must preserve the elapsed render time: stamping completion time would let an
 * invalidation that arrived during a long computation lose to the completed write.
 *
 * ARGV is `[meta, value, ttlSeconds, entryTimestamp, clientNow, slot, version]`. Meta keeps the marker first so
 * the exact-prefix replacement cannot collide with application tags or future fields.
 */
export const STORE_USE_CACHE_ENTRY_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local payload = ARGV[1]
local marker = '{"timestamp":"${SERVER_TIMESTAMP_MARKER}"'
if string.sub(payload, 1, string.len(marker)) ~= marker then
  return redis.error_reply('use-cache entry timestamp marker missing')
end
local clientNow = tonumber(ARGV[5])
local entryTimestamp = tonumber(ARGV[4])
if not clientNow or not entryTimestamp
  or clientNow ~= clientNow or entryTimestamp ~= entryTimestamp
  or clientNow == math.huge or clientNow == -math.huge
  or entryTimestamp == math.huge or entryTimestamp == -math.huge then
  return redis.error_reply('use-cache entry timestamp arguments invalid')
end
local storedTimestamp = math.min(now, now + entryTimestamp - clientNow)
if storedTimestamp ~= storedTimestamp or storedTimestamp == math.huge or storedTimestamp == -math.huge then
  return redis.error_reply('use-cache entry timestamp arguments invalid')
end
-- Cross-replica computations can finish in reverse order. Compare both start
-- times in Valkey's clock domain, atomically with the body and TTL update.
local previous = redis.call('HGET', KEYS[1], 'm')
if previous then
  local ok, meta = pcall(cjson.decode, previous)
  if ok and type(meta) == 'table' and type(meta.timestamp) == 'number'
    and meta.timestamp <= now + ${MAX_CLOCK_SKEW_MS} and meta.timestamp > storedTimestamp then
    return -1
  end
end
${entryEpochScript(3, 8, "storedTimestamp")}
local stamped = '{"timestamp":' .. storedTimestamp .. epochField .. string.sub(payload, string.len(marker) + 1)
redis.call('HSET', KEYS[2], ARGV[6], ARGV[7])
redis.call('EXPIRE', KEYS[2], ${DURABLE_TTL_SECONDS})
redis.call('HSET', KEYS[1], 'm', stamped, 'v', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
if math.abs(now - clientNow) > ${MAX_CLOCK_SKEW_MS} then return 1 end
return 0
`;

/** Extra seconds of Valkey key retention beyond the entry's own `expire` window. */
const RETENTION_MARGIN_SECONDS = 60;

/** Same default bound as Next's built-in `use cache` handler. This is a staging front, not a
 * second durable cache: Valkey remains the backing store and shared invalidation authority. */
const LOCAL_FRONT_MAX_BYTES = 50 * 1024 * 1024;
/** Metadata-heavy/empty entries still consume Map/object memory even when their body is tiny. */
const LOCAL_FRONT_MAX_ENTRIES = 10_000;
/** A cache-key burst must not turn a miss into an unbounded fan-out of Valkey commands. */
const LOCAL_FRONT_MAX_CONCURRENT_WARMS = 64;
/** Conservative fixed allowance for the Map slot, object, arrays, and Buffer wrapper. */
const LOCAL_ENTRY_OVERHEAD_BYTES = 256;

/**
 * Bound on how long `get` waits for an in-flight same-key `set` before proceeding as a miss
 * (L10). The interface contract wants `get` to wait for an in-flight `set`, but the gate only
 * releases when `set`'s `finally` runs — which awaits an unbounded entry-promise/stream drain.
 * A hung `set` would otherwise block every concurrent same-key `get` (and its render) forever.
 */
const PENDING_SET_WAIT_MS = 5_000;

const EMPTY_MANIFEST: TagManifest = new Map();

/** Future tag expiry does not change the manifest epoch when its deadline arrives. Retain the
 * earliest watermark newer than this entry; older watermarks cannot invalidate a later render. */
function nextTagExpiration(timestamp: number, manifest: TagManifest): number {
  let deadline = Number.POSITIVE_INFINITY;
  for (const state of manifest.values()) {
    if (state.expired !== undefined && state.expired > timestamp) {
      deadline = Math.min(deadline, state.expired);
    }
  }
  return deadline;
}

interface PreparedInvocation {
  epoch: string | undefined;
  /** Implicit tags Next supplied while reading a key in this invocation. A successful matching
   * set can then safely write through to the local front instead of forcing another render. */
  softTagsByCacheKey: Map<string, string[]>;
}

/** Closure returned by preflight and used to scope only the matching Next invocation. */
export type PreparedUseCacheRunner = <T>(callback: () => T) => T;

/**
 * Parse and validate the stored meta field (L5). A corrupt meta — wrong JSON, non-finite
 * lifetimes, a non-array tag list — degrades to a cache miss, never a synthesized entry.
 */
function parseStoredMeta(raw: string): StoredMeta | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const m = parsed as Record<string, unknown>;
  if (
    !Number.isFinite(m.timestamp) ||
    (m.tagEpoch !== undefined && !Number.isSafeInteger(m.tagEpoch)) ||
    !Number.isFinite(m.expire) ||
    !Number.isFinite(m.revalidate) ||
    !Number.isFinite(m.stale)
  ) {
    return undefined;
  }
  if (!Array.isArray(m.tags) || !m.tags.every((tag) => typeof tag === "string")) return undefined;
  return m as unknown as StoredMeta;
}

export interface ValkeyCacheHandlerOptions {
  client: ValkeyClient;
  /** Namespaces bodies so blue-green builds never share rendered output. */
  buildId: string;
  scope?: CacheScope | undefined;
  /** Injectable clock (tests). Defaults to `Date.now`. */
  now?: () => number;
  /** How long `get` waits for an in-flight same-key `set` before proceeding as a miss (L10).
   * Defaults to PENDING_SET_WAIT_MS; injectable for tests. */
  pendingSetWaitMs?: number;
  /** When Next's stage is unknown, keep reads free of blocking I/O. */
  isStagedRender?: () => boolean;
}

/**
 * Valkey-backed implementation of Next 16.3's `use cache` V2 `CacheHandler`.
 *
 * Behaviourally identical to Next's production default handler (`default.js`) — time-based
 * revalidation is a synchronous miss, while a profiled tag invalidation can return a stale entry
 * for background revalidation — except the entry store and tag manifest live in Valkey, shared
 * across every pool replica. That sharing is the whole point: `updateTags` on one replica
 * invalidates `get` on all the others, which a per-process manifest cannot do.
 *
 * All Valkey I/O is defensive: a connection failure degrades to a cache miss / no-op so a
 * cache outage never breaks rendering.
 */
export class ValkeyCacheHandler implements CacheHandler {
  private readonly client: ValkeyClient;
  private readonly now: () => number;
  private readonly prefix: string;
  private readonly tagsKey: string;
  private readonly pendingSetWaitMs: number;
  private readonly isStagedRender: () => boolean;
  private readonly versionPrefix: string;
  private versionSeq = 0;
  /** In-process gate so a concurrent `get` waits for an in-flight `set` (interface contract). */
  private readonly pendingSets = new Map<string, Promise<void>>();
  /** Gates whose local-front admission was fenced by another overlapping `set()` winning in Valkey
   * while this gate was in flight (prevents an older write's post-eval admission from landing after
   * a newer overlapping write committed to Valkey). */
  private readonly supersededGates = new WeakSet<Promise<void>>();
  /** Cache Components decides whether work belongs to the static or runtime stage at an async-I/O
   * boundary. A Valkey round trip inside `get` therefore changes rendered output even on a HIT.
   * The bounded local front keeps reads microtask-fast after the pool has refreshed the shared tag
   * manifest outside Next's render. A cold front deliberately reports a miss and warms in the
   * background; recomputing once is correct, while moving static content into the runtime stage is
   * not (cached-navigation fallback params then leak across client segment-cache entries). */
  private readonly localEntries = new Map<string, LocalEntry>();
  private versions: (string | null)[] = [];
  private localBytes = 0;
  // A unique symbol fences in-flight reads and writes during local invalidation.
  private manifestEpoch: string | symbol | undefined;
  /** Monotonic CAS counter incremented whenever `prepareForInvocation` commits or discards
   * `(manifestEpoch, versions)`. Prevents a slow concurrent preflight at the same tag epoch from
   * rewinding `this.versions` back to a superseded entry version and re-enabling a stale warm. */
  private preflightVersion = 0;
  private updatingTags = 0;
  private backingAvailable = true;
  /** Per-key warm ownership tokens and in-flight promises so a concurrent set() or invalidation
   * supersedes only matching keys, non-staged callers can await an active warm, and deleted tokens
   * still count toward the 64-concurrent-warm Valkey read bound until their promises settle. */
  private readonly warming = new Map<string, { token: symbol; promise: Promise<void> }>();
  private activeWarmCount = 0;
  private readonly preparedInvocations = new AsyncLocalStorage<PreparedInvocation>();

  constructor(options: ValkeyCacheHandlerOptions) {
    this.client = options.client;
    // N8: never Date.now — patched to throw inside tracked static renders (see wallClockNow).
    this.now = options.now ?? wallClockNow;
    // N82: validate at the point of consumption — this is where the build id becomes keyspace.
    const keys = cacheKeys(options.buildId, options.scope);
    this.prefix = keys.prefix;
    this.tagsKey = keys.tagsKey;
    this.pendingSetWaitMs = options.pendingSetWaitMs ?? PENDING_SET_WAIT_MS;
    this.isStagedRender = options.isStagedRender ?? (() => true);
    this.versionPrefix = `${PROCESS_VERSION_NONCE}:${++nextHandlerInstanceId}`;
  }

  private entryKey(cacheKey: string): string {
    return `${this.prefix}entry:${cacheKey}`;
  }

  private clearLocalEntries(): void {
    this.localEntries.clear();
    this.localBytes = 0;
    this.warming.clear();
  }

  private localEntrySize(cacheKey: string, entry: LocalEntry): number {
    let size =
      LOCAL_ENTRY_OVERHEAD_BYTES +
      Buffer.byteLength(cacheKey) +
      entry.value.byteLength +
      entry.tagSignature.length;
    for (const tag of entry.tags) size += Buffer.byteLength(tag) + 8;
    for (const tag of entry.verifiedSoftTags) size += Buffer.byteLength(tag) + 8;
    return size;
  }

  private removeLocalEntry(cacheKey: string): void {
    const current = this.localEntries.get(cacheKey);
    if (!current) return;
    this.localEntries.delete(cacheKey);
    this.localBytes -= this.localEntrySize(cacheKey, current);
  }

  private putLocalEntry(cacheKey: string, entry: LocalEntry): void {
    const current = this.localEntries.get(cacheKey);
    if (current && current.timestamp > entry.timestamp) {
      // Allow same-version updates that expand verifiedSoftTags (e.g. a shared coarse key read
      // from another route, or re-warming when Valkey clock RTT jitter shifts the local sample).
      const expandsSoftTags =
        current.version === entry.version &&
        entry.verifiedSoftTags.some((tag) => !current.verifiedSoftTags.includes(tag));
      if (!expandsSoftTags) return;
    }
    this.removeLocalEntry(cacheKey);
    const entrySize = this.localEntrySize(cacheKey, entry);
    if (entrySize > LOCAL_FRONT_MAX_BYTES) return;
    // Detach pooled/oversized backing slabs (RESP inbound slices or Node's 8 KiB Buffer pool)
    // using Buffer.allocUnsafeSlow so cached values retain only their exact byte length.
    let storedEntry = entry;
    if (entry.value.buffer.byteLength > entry.value.byteLength) {
      const detached = Buffer.allocUnsafeSlow(entry.value.byteLength);
      entry.value.copy(detached);
      storedEntry = { ...entry, value: detached };
    }
    this.localEntries.set(cacheKey, storedEntry);
    this.localBytes += entrySize;
    while (
      this.localBytes > LOCAL_FRONT_MAX_BYTES ||
      this.localEntries.size > LOCAL_FRONT_MAX_ENTRIES
    ) {
      const oldest = this.localEntries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.removeLocalEntry(oldest);
    }
  }

  private readLocalEntry(cacheKey: string, softTags: string[]): CacheEntry | undefined {
    const entry = this.localEntries.get(cacheKey);
    if (!entry) return undefined;
    // A cache key can be reused with different implicit path tags. Never transfer one backing
    // read's tag verdict to another set: the new combination takes one safe miss and warms itself.
    if (softTags.some((tag) => !entry.verifiedSoftTags.includes(tag))) return undefined;
    // Epoch changes recheck locally verified tags. A previously scheduled expiry must also
    // be checked locally: time passing does not produce another tag update or epoch change.
    const now = this.now();
    const freshness = evaluateEntry({ ...entry, tags: [] }, EMPTY_MANIFEST, now);
    if (now >= entry.tagExpiresAt || freshness.state === "expired") {
      this.removeLocalEntry(cacheKey);
      return undefined;
    }
    // Map insertion order is the eviction order; refresh it on every hit.
    this.localEntries.delete(cacheKey);
    this.localEntries.set(cacheKey, entry);
    return {
      value: bufferToStream(entry.value),
      tags: [...entry.tags],
      stale: entry.stale,
      timestamp: entry.timestamp,
      expire: entry.expire,
      revalidate: freshness.state === "fresh" ? freshness.revalidate : -1,
    };
  }

  private softTagsForSet(invocation: PreparedInvocation, cacheKey: string): string[] {
    const exact = invocation.softTagsByCacheKey.get(cacheKey);
    if (exact) return exact;
    // Next's root-param `use cache` path calls `get(coarseKey, implicitTags)` on a cold miss
    // and then writes `set(coarseKey + rootParamSuffix, fullEntry)`. Inherit implicit tags from
    // the longest matching coarse-key prefix recorded during this invocation so the specific
    // entry is admitted with its verified soft tags instead of `[]`.
    let matchedKey: string | undefined;
    let matchedTags: string[] | undefined;
    for (const [key, tags] of invocation.softTagsByCacheKey) {
      if (
        cacheKey.startsWith(key) &&
        (matchedKey === undefined || key.length > matchedKey.length)
      ) {
        matchedKey = key;
        matchedTags = tags;
      }
    }
    return matchedTags ?? [];
  }

  private warmLocalEntry(cacheKey: string, softTags: string[]): Promise<void> | undefined {
    const invocation = this.preparedInvocations.getStore();
    if (
      !invocation ||
      invocation.epoch === undefined ||
      invocation.epoch !== this.manifestEpoch ||
      !this.backingAvailable ||
      this.pendingSets.has(cacheKey)
    ) {
      return;
    }
    const existingWarm = this.warming.get(cacheKey);
    if (existingWarm) return existingWarm.promise;
    if (this.activeWarmCount >= LOCAL_FRONT_MAX_CONCURRENT_WARMS) return;
    const epoch = invocation.epoch;
    const token = Symbol("warm");
    this.activeWarmCount++;
    const slot = versionSlot(cacheKey);
    const version = this.versions[slot] ?? null;
    // When re-warming an existing same-version local entry for a new route's implicit tags,
    // verify the union of soft tags so alternating routes do not thrash each other out.
    const existingLocal = this.localEntries.get(cacheKey);
    const targetSoftTags =
      existingLocal && existingLocal.version === version
        ? capTags([...existingLocal.verifiedSoftTags, ...softTags])
        : capTags(softTags);
    const promise = this.readStored(cacheKey, targetSoftTags)
      .then((read) => {
        // A stale backing entry is useful to unprepared callers for SWR, but the staged front must
        // not turn it fresh by dropping the per-tag manifest. The current request is already a
        // miss and will regenerate it.
        if (
          !read ||
          read.freshness.state !== "fresh" ||
          this.manifestEpoch !== epoch ||
          this.versions[slot] !== version ||
          this.warming.get(cacheKey)?.token !== token ||
          this.pendingSets.has(cacheKey)
        ) {
          return;
        }
        this.putLocalEntry(cacheKey, {
          tagSignature: tagSignature([...read.meta.tags, ...targetSoftTags], read.manifest),
          slot,
          version,
          tags: read.meta.tags,
          verifiedSoftTags: targetSoftTags,
          stale: read.meta.stale,
          timestamp: read.localTimestamp,
          tagExpiresAt: read.tagExpiresAt,
          expire: read.meta.expire,
          revalidate: read.freshness.revalidate,
          value: read.value,
        });
      })
      .catch((error) => {
        logErrorRateLimited(
          "use-cache-warm",
          "[valkey-cache] `use cache` background warm failed; the current request already recomputed the entry",
          error,
        );
      })
      .finally(() => {
        if (this.warming.get(cacheKey)?.token === token) {
          this.warming.delete(cacheKey);
        }
        this.activeWarmCount--;
      });
    this.warming.set(cacheKey, { token, promise });
    return promise;
  }

  private async recheckLocalTags(): Promise<(entry: LocalEntry) => boolean> {
    // Prefer recently used entries if not all tags fit. Snapshot fields before
    // awaiting Redis. Entries admitted while waiting must also prove coverage.
    const checked = new Set<string>();
    let bytes = 0;
    for (const entry of Array.from(this.localEntries.values()).reverse()) {
      for (const tag of [...entry.tags, ...entry.verifiedSoftTags]) {
        if (checked.has(tag)) continue;
        const size = Buffer.byteLength(tag);
        if (checked.size >= MAX_PREFLIGHT_TAGS || bytes + size > MAX_PREFLIGHT_TAG_BYTES) continue;
        bytes += size;
        checked.add(tag);
      }
      if (checked.size >= MAX_PREFLIGHT_TAGS) break;
    }
    const manifest = await this.tagStates([...checked]);
    return (entry) => {
      const tags = [...entry.tags, ...entry.verifiedSoftTags];
      return (
        tags.every((tag) => checked.has(tag)) && tagSignature(tags, manifest) === entry.tagSignature
      );
    };
  }

  /**
   * Refresh the shared tag manifest before entering Next's render boundary.
   *
   * Next invokes `CacheHandler.get()` while deciding staged-render ownership. Even a successful
   * network-backed read resolves too late and turns a static Cache Component into runtime data.
   * The pool awaits this method before any cache-dependent fast path. It reads the manifest epoch
   * and a fixed-size snapshot of entry versions. On a tag epoch change only entries with
   * unchanged explicit and implicit tag states can survive. All checks precede staged reads.
   */
  async prepareForInvocation(): Promise<PreparedUseCacheRunner> {
    const initial = this.manifestEpoch;
    const initialPreflightVersion = this.preflightVersion;
    if (this.updatingTags) return this.runner(undefined);
    let preparedEpoch: string | undefined;
    try {
      const [[rawEpoch], versions] = await Promise.all([
        this.client.hmget(this.tagsKey, TAG_MANIFEST_EPOCH_FIELD),
        this.client.hmget(this.prefix + "versions", ...VERSION_FIELDS),
      ]);
      const epoch = rawEpoch ?? "0";
      if (!/^(?:0|[1-9]\d*)$/.test(epoch)) {
        throw new Error("invalid Valkey tag-manifest epoch");
      }
      const stillValid =
        epoch !== initial && initial !== undefined && this.localEntries.size
          ? await this.recheckLocalTags()
          : undefined;
      // Publish both snapshots together. A concurrent update, newer preflight,
      // or outage must not let this request reinstate obsolete tag verdicts or
      // rewind `this.versions` at the same tag epoch.
      if (initial !== this.manifestEpoch || initialPreflightVersion !== this.preflightVersion) {
        const sameSnapshot =
          this.manifestEpoch === epoch &&
          versions.every((version, i) => this.versions[i] === version);
        return this.runner(sameSnapshot ? epoch : undefined);
      }
      if (initial === undefined) this.clearLocalEntries();
      else if (epoch !== initial) this.warming.clear();
      // Tag epochs do not change when a peer replaces an entry. Drop every
      // superseded value before render. Refill a small bounded batch here so
      // alternating replicas do not continually regenerate the same hot key.
      const previousVersions = this.versions;
      this.versions = versions;
      for (const key of Array.from(this.warming.keys())) {
        const slot = versionSlot(key);
        if (previousVersions[slot] !== versions[slot]) {
          this.warming.delete(key);
        }
      }
      const refresh: [string, string[]][] = [];
      for (const [key, entry] of this.localEntries) {
        if (stillValid && !stillValid(entry)) {
          this.removeLocalEntry(key);
          continue;
        }
        if (entry.version === versions[entry.slot]) continue;
        this.removeLocalEntry(key);
        if (refresh.length < 8) refresh.push([key, entry.verifiedSoftTags]);
      }
      this.manifestEpoch = epoch;
      this.preflightVersion++;
      preparedEpoch = epoch;
      this.backingAvailable = true;
      if (refresh.length)
        await this.preparedInvocations.run({ epoch, softTagsByCacheKey: new Map() }, () =>
          Promise.all(refresh.map(([key, tags]) => this.warmLocalEntry(key, tags))),
        );
    } catch (error) {
      // Fail stale, not fresh: if the invalidation authority cannot be read, discard every local
      // value and let this request recompute. The render still stays staged correctly because its
      // subsequent `get` is an immediate local miss.
      this.clearLocalEntries();
      this.manifestEpoch = undefined;
      this.preflightVersion++;
      this.backingAvailable = false;
      logErrorRateLimited(
        "use-cache-prepare",
        "[valkey-cache] shared tag refresh failed before handler invocation; discarding local `use cache` entries",
        error,
      );
    }
    return this.runner(preparedEpoch);
  }

  private runner(epoch: string | undefined): PreparedUseCacheRunner {
    const invocation: PreparedInvocation = {
      epoch,
      softTagsByCacheKey: new Map(),
    };
    return <T>(callback: () => T): T => {
      const run = () => this.preparedInvocations.run(invocation, callback);
      if (!this.tagsKey.startsWith("k8s-v2:")) return run();
      const store = (renderHost[renderStoreKey] ??= new AsyncLocalStorage<RenderSnapshot>());
      return store.run({ tagsKey: this.tagsKey, epoch }, run);
    };
  }

  private async readStored(
    cacheKey: string,
    softTags: string[] = [],
  ): Promise<StoredRead | undefined> {
    const key = this.entryKey(cacheKey);
    const data = await this.client.hgetallBuffer(key);
    const metaBuf = data?.m;
    if (!metaBuf) return undefined;
    const value = data.v;
    if (!value) return undefined;
    const meta = parseStoredMeta(metaBuf.toString("utf8"));
    if (!meta) return undefined;
    const tags = [...meta.tags, ...softTags];
    const manifest = await this.tagStates(tags);
    const clock = await sampleValkeyClock(this.client, this.now);
    const freshness = evaluateEntry({ ...meta, tags }, manifest, clock.serverNow);
    if (freshness.state === "expired") {
      // Keep the expired value until its bounded TTL or a writer replaces it. A blind DEL here
      // can land after a concurrent HSET and remove the fresh replacement.
      return undefined;
    }
    return {
      meta,
      manifest,
      localTimestamp: clock.toLocal(meta.timestamp),
      tagExpiresAt: clock.toLocal(nextTagExpiration(meta.timestamp, manifest)),
      value,
      freshness,
    };
  }

  private cacheEntry(read: StoredRead): CacheEntry {
    return {
      value: bufferToStream(read.value),
      tags: read.meta.tags,
      stale: read.meta.stale,
      timestamp: read.localTimestamp,
      expire: read.meta.expire,
      revalidate: read.freshness.state === "fresh" ? read.freshness.revalidate : -1,
    };
  }

  async get(cacheKey: string, softTags: string[]): Promise<CacheEntry | undefined> {
    const invocation = this.preparedInvocations.getStore();
    if (invocation) {
      if (invocation.epoch === undefined || invocation.epoch !== this.manifestEpoch) {
        return undefined;
      }
      const previousSoftTags = invocation.softTagsByCacheKey.get(cacheKey) ?? [];
      invocation.softTagsByCacheKey.set(cacheKey, capTags([...previousSoftTags, ...softTags]));
      const local = this.readLocalEntry(cacheKey, softTags);
      if (local) return local;
      if (this.isStagedRender()) {
        // Awaiting Valkey here would move otherwise-static content to the runtime stage.
        this.warmLocalEntry(cacheKey, softTags);
        return undefined;
      }
    }

    // Contract: if a `set` for this key is in flight on this replica, wait for it — but only
    // up to a bound (L10): a hung `set` must not block this render forever; the read simply
    // proceeds and misses, and Next regenerates.
    const pending = this.pendingSets.get(cacheKey);
    if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.pendingSetWaitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }

    if (invocation) {
      // Outside staged rendering a cold replica can wait for the shared result. Use the
      // same guarded admission as a background warm so a concurrent invalidation wins.
      if (invocation.epoch !== this.manifestEpoch) return undefined;
      const local = this.readLocalEntry(cacheKey, softTags);
      if (local) return local;
      await this.warmLocalEntry(cacheKey, softTags);
      if (invocation.epoch !== this.manifestEpoch) return undefined;
      return this.readLocalEntry(cacheKey, softTags);
    }

    try {
      const read = await this.readStored(cacheKey, softTags);
      if (!read) return undefined;
      return this.cacheEntry(read);
    } catch (error) {
      // N81: fail open to a miss — but SAY SO. This catch was bare, so a PERMANENT read failure
      // (NOAUTH, WRONGTYPE, a cluster -MOVED, an exhausted breaker, an invalid URL) produced ZERO
      // log lines while every `use cache` entry was recomputed on every request, forever. Measured
      // before the fix: four handler operations against a dead Valkey emitted 0 log lines.
      logErrorRateLimited(
        "use-cache-get",
        "[valkey-cache] `use cache` read failed; treating it as a miss (the pool is rendering uncached)",
        error,
      );
      return undefined;
    }
  }

  async set(cacheKey: string, pendingEntry: Promise<CacheEntry>): Promise<void> {
    // A writer supersedes any local value and any in-flight warm for THIS cacheKey without
    // invalidating unrelated keys writing concurrently.
    this.removeLocalEntry(cacheKey);
    this.warming.delete(cacheKey);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pendingSets.set(cacheKey, gate);
    const key = this.entryKey(cacheKey);
    let stored = false;
    try {
      const entry = await pendingEntry;
      // H4: a NON-FINITE lifetime/timestamp/stale would produce NaN/Infinity in JSON or EXPIRE,
      // which Valkey rejects or stores corrupt metadata for. Refuse those: uncacheable -> miss.
      if (
        !Number.isFinite(entry.expire) ||
        !Number.isFinite(entry.revalidate) ||
        !Number.isFinite(entry.timestamp) ||
        !Number.isFinite(entry.stale)
      ) {
        warnOnce(
          "nonfinite-lifetime-v2",
          "[valkey-cache] refusing to cache a `use cache` entry with a non-finite expire/revalidate/timestamp/stale; treating it as uncacheable",
        );
        return;
      }
      // N84: `revalidate <= 0` is STORABLE. This guard used to reject it, which broke nested
      // caches in exactly the situation the cache exists for: `get` above returns
      // `revalidate: -1` for a stale entry (matching Next's default handler), the `use cache`
      // wrapper propagates the MINIMUM revalidate of every inner entry into the enclosing store
      // (`use-cache-wrapper.ts` `propagateCacheLifeAndTagsToRevalidateStore`), and this handler
      // then refused to store the OUTER entry — so nested caches stopped caching for as long as
      // any inner entry was stale. It also meant a `cacheLife({ revalidate: 0 })` entry was never
      // cached at all. Measured before the fix: `stored entry with revalidate=-1? false`,
      // `revalidate=0? false`. Next's own default handler stores both and skips only
      // `expire === 0`; `expire < 0` is its eviction sentinel, so both are non-entries here.
      // The TTL arithmetic below already floors at 1s, so a non-positive revalidate cannot reach
      // EXPIRE. The old message also said "non-finite" about a perfectly finite `-1`.
      if (entry.expire <= 0) return;
      const buf = await drainEntryValue(entry, maxCacheEntryBytes());
      if (buf === null) return; // partial/errored/over-cap stream → miss, don't cache
      const meta = {
        timestamp: SERVER_TIMESTAMP_MARKER,
        // N5: cap the stored tag list like the incremental handler does — `entry.tags` was
        // stored verbatim, so an over-limit list bloated every entry meta and freshness HMGET.
        tags: capTags(entry.tags),
        stale: entry.stale,
        expire: entry.expire,
        revalidate: entry.revalidate,
      } satisfies Omit<StoredMeta, "timestamp"> & { timestamp: string };
      // M7: Next hands INFINITE_CACHE-scale expires (~136 years) to this handler; cap the key
      // TTL at the same durable bound the incremental handler uses. A cold key is just a miss +
      // recompute — freshness logic is TTL-independent.
      const ttl = Math.min(
        Math.max(entry.expire, entry.revalidate, 1) + RETENTION_MARGIN_SECONDS,
        DURABLE_TTL_SECONDS,
      );
      const clientNow = this.now();
      const slot = versionSlot(cacheKey);
      const version = `${this.versionPrefix}:${++this.versionSeq}`;
      const before = this.versions[slot];
      const keys = [key, this.prefix + "versions", ...entryEpochKeys(this.tagsKey)];
      const clamped = await this.client.eval(
        STORE_USE_CACHE_ENTRY_SCRIPT,
        keys.length,
        ...keys,
        JSON.stringify(meta),
        buf,
        String(Math.ceil(ttl)),
        String(entry.timestamp),
        String(clientNow),
        String(slot),
        version,
        ...renderEpochArgs(this.tagsKey),
      );
      // A newer shared entry or invalidation won. Never admit the losing body to the local front.
      if (clamped === -1) return;
      stored = true;
      warnOnClockSkewClamp(clamped);
      // If an overlapping `set()` replaced our gate while this write was in flight and committed
      // (or is still admitting) an older entry locally before our newer write won in Valkey, evict
      // any already-admitted local entry and fence the active gate from admitting afterward.
      const activeGate = this.pendingSets.get(cacheKey);
      if (activeGate !== gate) {
        if (activeGate) this.supersededGates.add(activeGate);
        this.removeLocalEntry(cacheKey);
        this.warming.delete(cacheKey);
        return;
      }
      const invocation = this.preparedInvocations.getStore();
      if (
        invocation &&
        invocation.epoch !== undefined &&
        invocation.epoch === this.manifestEpoch &&
        this.backingAvailable &&
        this.pendingSets.get(cacheKey) === gate &&
        !this.supersededGates.has(gate)
      ) {
        // Preflight records only the epoch, not individual tag watermarks. Check explicit and
        // implicit tags before admitting a write, just as a backing warm does. This I/O belongs
        // to set(), never the staged get() callback, and does not download the stored body again.
        const softTags = this.softTagsForSet(invocation, cacheKey);
        const tags = [...meta.tags, ...softTags];
        const manifest = await this.tagStates(tags);
        // The clock sample below can be later than the actual commit. Do not admit a
        // body locally when a peer has touched one of its tags since this preflight.
        const tagEpoch = Number(invocation.epoch);
        for (const state of manifest.values()) {
          if ((state.expiredEpoch ?? 0) > tagEpoch || (state.staleEpoch ?? 0) > tagEpoch) return;
        }
        const clock = await sampleValkeyClock(this.client, this.now);
        // Mirror STORE_USE_CACHE_ENTRY_SCRIPT's `math.min(now, now + entryTimestamp - clientNow)`
        // clamp anchored to `clientNow` (not `clock.localNow`) so neither backward clock steps
        // nor the EVAL + HMGET + TIME RTT can admit an entry with a timestamp newer than Valkey's
        // stored timestamp (which would block subsequent same-version soft-tag re-warms).
        const clampedLocalTimestamp = Math.min(clientNow, entry.timestamp);
        const serverTimestamp = clock.serverNow - clock.localNow + clampedLocalTimestamp;
        const freshness = evaluateEntry(
          { ...entry, timestamp: serverTimestamp, tags, tagEpoch },
          manifest,
          clock.serverNow,
        );
        if (
          freshness.state === "fresh" &&
          (this.versions[slot] === before || this.versions[slot] === version) &&
          invocation.epoch !== undefined &&
          invocation.epoch === this.manifestEpoch &&
          this.backingAvailable &&
          this.pendingSets.get(cacheKey) === gate &&
          !this.supersededGates.has(gate)
        ) {
          this.putLocalEntry(cacheKey, {
            tagSignature: tagSignature(tags, manifest),
            slot,
            version,
            tags: meta.tags,
            verifiedSoftTags: softTags,
            stale: entry.stale,
            timestamp: clock.toLocal(serverTimestamp),
            tagExpiresAt: clock.toLocal(nextTagExpiration(serverTimestamp, manifest)),
            expire: entry.expire,
            revalidate: entry.revalidate,
            value: buf,
          });
        }
      }
    } catch (error) {
      // The store script is atomic. A transport failure can be ambiguous after commit, so never
      // issue a cleanup DEL that could race a later writer and remove its successful value.
      // N81: and it must be observable (see the matching comment in `get`). A rejected entry
      // promise (a failed render) lands here too, which is why this is rate-limited rather than
      // per-occurrence.
      logErrorRateLimited(
        stored ? "use-cache-admit" : "use-cache-set",
        stored
          ? "[valkey-cache] local `use cache` admission failed; the entry remains stored in Valkey"
          : "[valkey-cache] `use cache` write failed; the entry was not cached (the pool will recompute it)",
        error,
      );
    } finally {
      // Only clear the gate if it's still ours — an overlapping `set` may have replaced it, and
      // deleting a newer set's gate would let a concurrent `get` skip the required wait.
      if (this.pendingSets.get(cacheKey) === gate) this.pendingSets.delete(cacheKey);
      release();
    }
  }

  async refreshTags(): Promise<void> {
    // Next calls this inside the render lifecycle, where Valkey I/O would change staged-render
    // ownership. The pool performs the real refresh in `prepareForInvocation` before it enters
    // Next. Direct consumers that do not use that preflight still read the manifest live in
    // `get`/`getExpiration`, preserving the original fail-safe behavior.
  }

  async getExpiration(tags: string[]): Promise<Timestamp> {
    // Next defines Infinity as "this handler already checked the implicit tags passed to get".
    // That keeps the staged callback synchronous without weakening invalidation: a local entry is
    // admitted only after those exact soft tags were checked, and every update bumps the epoch.
    if (this.preparedInvocations.getStore()) return Number.POSITIVE_INFINITY;
    try {
      const manifest = await this.tagStates(tags);
      const expiration = maxExpiration(tags, manifest);
      if (expiration === 0) return 0;
      const clock = await sampleValkeyClock(this.client, this.now);
      return clock.toLocal(expiration);
    } catch (error) {
      // Fail stale, not fresh: Next compares this local-domain value with locally returned entry
      // timestamps. A manifest/clock outage therefore regenerates instead of serving invalid data.
      logErrorRateLimited(
        "getExpiration",
        "[valkey-cache] getExpiration failed to read the shared clock/tag manifest; treating entries as stale",
        error,
      );
      return this.now();
    }
  }

  async updateTags(tags: string[], durations?: { expire?: number }): Promise<void> {
    // N83: same filter the classic handler and `capTags` use — an empty-string tag must not become
    // a real manifest field, and the EVAL argv must be bounded.
    const filtered = filterManifestTags(tags);
    if (filtered.length === 0) return;
    // Immediately retire old invocations and in-flight warms. Keep admitted
    // entries quarantined until preflight rechecks them, just as on peers.
    this.updatingTags++;
    this.warming.clear();
    this.manifestEpoch = Symbol("tag update");
    try {
      const now = this.now();
      // Apply each tag's new state atomically with LAST-EVENT-WINS semantics: the server-side
      // script only applies a field when the incoming event (stamped with the server's clock)
      // is >= the stored one, and merges it PER DIMENSION into the stored state (M12). This
      // eliminates the read-modify-write race where two replicas revalidating the same tag
      // interleave (Redis runs the whole script atomically), and keeps a profiled update from
      // erasing a stored hard-expire watermark — the merge Next's in-memory handler gets for
      // free from being single-process. Passing `undefined` as the base lets the script own
      // the merge; the event carries only the watermarks this call SETS.
      await updateManifest(this.client, this.tagsKey, filtered, now, durations);
    } catch (error) {
      this.clearLocalEntries();
      // Best-effort: a failed manifest write means a revalidation is missed, not a crash — but
      // it must be OBSERVABLE (M1): a Valkey outage here otherwise silently serves stale entries
      // indefinitely. Rate-limited so the outage doesn't emit one log line per request.
      logErrorRateLimited(
        "updateTags",
        "[valkey-cache] updateTags failed to write the shared tag manifest; invalidation may be lost",
        error,
      );
    } finally {
      this.updatingTags--;
    }
  }

  /**
   * Whether any requested tag has shared invalidation state. This is called by the dispatcher's
   * build-seed/PPR-shell gate before Next starts rendering, so a bounded per-request HMGET is safe.
   * A read failure withholds the build artifact rather than serving a potentially stale shell.
   */
  async hasTagUpdates(tags: string[]): Promise<boolean> {
    try {
      const filtered = filterManifestTags(tags);
      if (filtered.length === 0) return false;
      const manifest = await this.tagStates(filtered);
      return manifest.size > 0;
    } catch (error) {
      logErrorRateLimited(
        "use-cache-shell-tags",
        "[valkey-cache] failed to check build artifact tags; treating the seed or shell as stale",
        error,
      );
      return true;
    }
  }

  /**
   * Tag states for an unprepared consumer, read live from the shared Valkey manifest.
   * Production requests instead verify the local front in `prepareForInvocation`, before
   * entering Next's staged render, so their cache-handler callbacks never perform network I/O.
   */
  private async tagStates(tags: string[]): Promise<TagManifest> {
    if (tags.length === 0) return EMPTY_MANIFEST;
    const values = await this.client.hmget(this.tagsKey, ...tags);
    const manifest = new Map<string, TagState>();
    tags.forEach((tag, i) => {
      const raw = values[i];
      if (raw) {
        // Corrupt fields degrade to "no state" (a corrupt `at` becomes 0); never throw (L5).
        const state = parseTagState(raw);
        if (state) manifest.set(tag, state);
      }
    });
    return manifest;
  }
}
