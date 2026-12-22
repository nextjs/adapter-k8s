import { replaySteps } from "../../verification/model-mutations/replay.js";
import { fc, it } from "@fast-check/vitest";
import { expect } from "vitest";
import type { ValkeyClient } from "../../../src/pool-server/valkey-cache/client.js";
import {
  STORE_INCREMENTAL_ENTRY_SCRIPT,
  ValkeyIncrementalCacheHandler,
} from "../../../src/pool-server/valkey-cache/incremental-cache-handler.js";
import { bufferToStream } from "../../../src/pool-server/valkey-cache/stream-codec.js";
import {
  MAX_CLOCK_SKEW_MS,
  TAG_MANIFEST_CLOCK_FIELD,
  TAG_MANIFEST_EPOCH_FIELD,
  UPDATE_TAGS_SCRIPT,
} from "../../../src/pool-server/valkey-cache/tag-manifest.js";
import {
  STORE_USE_CACHE_ENTRY_SCRIPT,
  ValkeyCacheHandler,
} from "../../../src/pool-server/valkey-cache/use-cache-handler.js";
import { READ_VALKEY_TIME_SCRIPT } from "../../../src/pool-server/valkey-cache/valkey-clock.js";

/**
 * In-memory Valkey mock implementing the exact Lua scripts and commands used by
 * ValkeyCacheHandler and ValkeyIncrementalCacheHandler, with a controllable server clock.
 */
class FakeValkey {
  rejectedEpochWrites = 0;
  serverNow: number;
  private strings = new Map<string, { value: string; expiresAt: number }>();
  private hashes = new Map<string, { fields: Map<string, Buffer>; expiresAt: number }>();

  constructor(initialTimeMs = 1_700_000_000_000) {
    this.serverNow = initialTimeMs;
  }

  private liveString(key: string): string | null {
    const entry = this.strings.get(key);
    if (!entry) return null;
    if (this.serverNow >= entry.expiresAt) {
      this.strings.delete(key);
      return null;
    }
    return entry.value;
  }

  private liveHash(key: string): Map<string, Buffer> | null {
    const entry = this.hashes.get(key);
    if (!entry) return null;
    if (this.serverNow >= entry.expiresAt) {
      this.hashes.delete(key);
      return null;
    }
    return entry.fields;
  }

  private ensureHash(key: string): { fields: Map<string, Buffer>; expiresAt: number } {
    const existing = this.hashes.get(key);
    if (existing && this.serverNow < existing.expiresAt) return existing;
    const created = { fields: new Map<string, Buffer>(), expiresAt: Number.POSITIVE_INFINITY };
    this.hashes.set(key, created);
    return created;
  }

  readonly client: ValkeyClient = {
    get: async (key: string) => this.liveString(key),
    set: async (key: string, value: string | Buffer, ...args: Array<string | number | Buffer>) => {
      const ttlSeconds = args[0] === "EX" && args[1] !== undefined ? Number(args[1]) : undefined;
      const expiresAt =
        ttlSeconds !== undefined ? this.serverNow + ttlSeconds * 1000 : Number.POSITIVE_INFINITY;
      this.strings.set(key, {
        value: Buffer.isBuffer(value) ? value.toString("utf8") : value,
        expiresAt,
      });
      return "OK";
    },
    del: async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) {
        if (this.strings.delete(k)) n++;
        if (this.hashes.delete(k)) n++;
      }
      return n;
    },
    hset: async (key: string, ...fieldValues: Array<string | Buffer>) => {
      const h = this.ensureHash(key);
      let added = 0;
      for (let i = 0; i + 1 < fieldValues.length; i += 2) {
        const f = String(fieldValues[i]);
        const v = fieldValues[i + 1]!;
        if (!h.fields.has(f)) added++;
        h.fields.set(f, Buffer.isBuffer(v) ? Buffer.from(v) : Buffer.from(String(v), "utf8"));
      }
      return added;
    },
    hmget: async (key: string, ...fields: string[]) => {
      const h = this.liveHash(key);
      return fields.map((f) => {
        const v = h?.get(f);
        return v ? v.toString("utf8") : null;
      });
    },
    hgetallBuffer: async (key: string) => {
      const h = this.liveHash(key);
      if (!h || h.size === 0) return {};
      const out: Record<string, Buffer> = Object.create(null);
      for (const [k, v] of h) out[k] = Buffer.from(v);
      return out;
    },
    expire: async (key: string, seconds: number) => {
      const s = this.strings.get(key);
      if (s && this.serverNow < s.expiresAt) {
        s.expiresAt = this.serverNow + seconds * 1000;
        return 1;
      }
      const h = this.hashes.get(key);
      if (h && this.serverNow < h.expiresAt) {
        h.expiresAt = this.serverNow + seconds * 1000;
        return 1;
      }
      return 0;
    },
    ttl: async () => -1,
    multi: () => {
      throw new Error("multi not used");
    },
    eval: async (script: string, numKeys: number, ...args: Array<string | Buffer>) => {
      const keys = args.slice(0, numKeys).map(String);
      const argv = args.slice(numKeys);

      if (script === READ_VALKEY_TIME_SCRIPT) {
        return this.serverNow;
      }

      if (script === UPDATE_TAGS_SCRIPT) {
        const tagsKey = keys[0]!;
        const ttlSeconds = Number(argv[argv.length - 1]);
        const pairCount = argv.length - 1;
        const hash = this.ensureHash(tagsKey);
        const manifestClock = Number(
          hash.fields.get(TAG_MANIFEST_CLOCK_FIELD)?.toString("utf8") ?? "0",
        );
        let maxEffNow = Math.max(this.serverNow, manifestClock);
        let clamped = 0;
        for (let i = 0; i < pairCount; i += 2) {
          const field = String(argv[i]);
          const incomingStr = String(argv[i + 1]);
          const nw = JSON.parse(incomingStr) as Record<string, unknown>;
          const existingBuf = hash.fields.get(field);
          let cur: Record<string, unknown> | null = null;
          let curAt = 0;
          if (existingBuf) {
            try {
              const decoded = JSON.parse(existingBuf.toString("utf8"));
              if (decoded && typeof decoded === "object") {
                cur = decoded as Record<string, unknown>;
                curAt = typeof cur.at === "number" ? cur.at : 0;
              }
            } catch {
              // ignore corrupt
            }
          }
          const effNow = Math.max(maxEffNow, curAt);
          if (effNow > maxEffNow) maxEffNow = effNow;
          const clientAt = typeof nw.at === "number" ? nw.at : undefined;
          const shift = clientAt !== undefined ? effNow - clientAt : 0;
          if (shift > MAX_CLOCK_SKEW_MS || shift < -MAX_CLOCK_SKEW_MS) clamped++;
          if (nw.stale === null) delete nw.stale;
          if (nw.expired === null) delete nw.expired;
          if (typeof nw.stale === "number") nw.stale += shift;
          if (typeof nw.expired === "number") nw.expired += shift;
          nw.at = effNow;
          if (cur) {
            if (nw.stale === undefined && typeof cur.stale === "number") nw.stale = cur.stale;
            if (nw.expired === undefined && typeof cur.expired === "number")
              nw.expired = cur.expired;
          }
          hash.fields.set(field, Buffer.from(JSON.stringify(nw), "utf8"));
        }
        if (maxEffNow > manifestClock) {
          hash.fields.set(TAG_MANIFEST_CLOCK_FIELD, Buffer.from(String(maxEffNow), "utf8"));
        }
        const curEpoch = Number(hash.fields.get(TAG_MANIFEST_EPOCH_FIELD)?.toString("utf8") ?? "0");
        hash.fields.set(TAG_MANIFEST_EPOCH_FIELD, Buffer.from(String(curEpoch + 1), "utf8"));
        if (ttlSeconds > 0) hash.expiresAt = this.serverNow + ttlSeconds * 1000;
        return clamped;
      }

      if (script === STORE_USE_CACHE_ENTRY_SCRIPT) {
        const entryKey = keys[0]!;
        const versionsKey = keys[1]!;
        const payload = String(argv[0]);
        const valueBuf = Buffer.isBuffer(argv[1])
          ? Buffer.from(argv[1])
          : Buffer.from(String(argv[1]), "utf8");
        const ttlSeconds = Number(argv[2]);
        const entryTimestamp = Number(argv[3]);
        const clientNow = Number(argv[4]);
        const slot = String(argv[5]);
        const version = String(argv[6]);
        const marker = '{"timestamp":"__adapter_k8s_valkey_time__"';
        if (!payload.startsWith(marker)) {
          throw new Error("use-cache entry timestamp marker missing");
        }
        const storedTimestamp = Math.min(
          this.serverNow,
          this.serverNow + entryTimestamp - clientNow,
        );
        const existingHash = this.liveHash(entryKey);
        const prevBuf = existingHash?.get("m");
        if (prevBuf) {
          const prev = JSON.parse(prevBuf.toString("utf8")) as { timestamp?: unknown };
          if (
            typeof prev.timestamp === "number" &&
            prev.timestamp <= this.serverNow + MAX_CLOCK_SKEW_MS &&
            prev.timestamp > storedTimestamp
          ) {
            return -1;
          }
        }
        // Release-scoped writes carry a third key and optionally the epoch
        // captured at preflight. Mirror entryEpochScript before touching either hash.
        const epoch = keys[2]
          ? (this.liveHash(keys[2])?.get(TAG_MANIFEST_EPOCH_FIELD)?.toString() ?? "0")
          : undefined;
        if (epoch !== undefined && argv[7] !== undefined && argv[7] !== epoch) {
          this.rejectedEpochWrites++;
          return -1;
        }
        const epochField = epoch === undefined ? "" : `,"tagEpoch":${epoch}`;
        const stamped = `{"timestamp":${storedTimestamp}${epochField}${payload.slice(marker.length)}`;
        const vh = this.ensureHash(versionsKey);
        vh.fields.set(slot, Buffer.from(version, "utf8"));
        const eh = this.ensureHash(entryKey);
        eh.fields.set("m", Buffer.from(stamped, "utf8"));
        eh.fields.set("v", valueBuf);
        eh.expiresAt = this.serverNow + ttlSeconds * 1000;
        return Math.abs(this.serverNow - clientNow) > MAX_CLOCK_SKEW_MS ? 1 : 0;
      }

      if (script === STORE_INCREMENTAL_ENTRY_SCRIPT) {
        const entryKey = keys[0]!;
        const payload = String(argv[0]);
        const ttlSeconds = Number(argv[1]);
        const clientNow = Number(argv[2]);
        const marker = '{"lastModified":"__adapter_k8s_valkey_time__"';
        if (!payload.startsWith(marker)) {
          throw new Error("incremental entry timestamp marker missing");
        }
        const stamped = `{"lastModified":${this.serverNow}${payload.slice(marker.length)}`;
        this.strings.set(entryKey, {
          value: stamped,
          expiresAt: this.serverNow + ttlSeconds * 1000,
        });
        return Math.abs(this.serverNow - clientNow) > MAX_CLOCK_SKEW_MS ? 1 : 0;
      }

      throw new Error(`Unexpected eval script: ${script.slice(0, 40)}`);
    },
    quit: async () => {},
  };
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface ModelEntry {
  body: string;
  tags: string[];
  serverTimestamp: number;
  revalidate: number;
  expire: number;
}

it("TLA replay: valkey-coherence fences a slow prepared render across peer invalidation", async () => {
  const steps = replaySteps("valkey-coherence");
  const valkey = new FakeValkey();
  const opts = {
    client: valkey.client,
    buildId: "b1",
    scope: { namespace: "apps", releaseName: "rel" },
    now: () => valkey.serverNow,
  };
  const writer = new ValkeyCacheHandler(opts);
  const peer = new ValkeyCacheHandler(opts);
  const commit = (body: string) =>
    writer.set(
      "key",
      Promise.resolve({
        value: bufferToStream(Buffer.from(body)),
        tags: ["tag"],
        timestamp: valkey.serverNow,
        stale: 0,
        expire: 600,
        revalidate: 300,
      }),
    );
  steps.take("r1StartPreparedRender");
  const run = await writer.prepareForInvocation();
  await run(async () => {
    steps.take("hardRevalidate");
    await peer.updateTags(["tag"]);
    steps.take("r1CommitRender");
    await commit("obsolete");
  });
  steps.done();
  expect(valkey.rejectedEpochWrites).toBe(1);
  expect(await peer.get("key", [])).toBeUndefined();
  // Identical wall time, current epoch. An always-rejecting fake must fail too.
  const retry = await writer.prepareForInvocation();
  await retry(() => commit("replacement"));
  expect(await peer.get("key", [])).toBeDefined();
});

interface ModelTagState {
  stale?: number;
  expired?: number;
}

interface UseCacheModel {
  serverNow: number;
  entries: Map<string, ModelEntry>;
  tags: Map<string, ModelTagState>;
}

interface UseCacheReal {
  valkey: FakeValkey;
  replicas: [ValkeyCacheHandler, ValkeyCacheHandler];
  skews: [number, number];
}

function modelEvaluate(
  entry: ModelEntry,
  softTags: string[],
  model: UseCacheModel,
): "fresh" | "stale" | "expired" {
  const now = model.serverNow;
  if (now > entry.serverTimestamp + entry.expire * 1000) return "expired";
  const allTags = [...entry.tags, ...softTags];
  let isStale = false;
  for (const t of allTags) {
    const state = model.tags.get(t);
    if (!state) continue;
    if (
      state.expired !== undefined &&
      state.expired > entry.serverTimestamp &&
      state.expired <= now
    ) {
      return "expired";
    }
    if (state.stale !== undefined && state.stale > entry.serverTimestamp) {
      isStale = true;
    }
  }
  if (entry.revalidate <= 0 || now > entry.serverTimestamp + entry.revalidate * 1000) {
    return "expired";
  }
  return isStale ? "stale" : "fresh";
}

const KEYS = ["k0", "k1"] as const;
const TAGS = ["t0", "t1", "t2"] as const;

class SetEntryCmd implements fc.AsyncCommand<UseCacheModel, UseCacheReal> {
  constructor(
    readonly replicaIdx: 0 | 1,
    readonly key: string,
    readonly body: string,
    readonly tags: string[],
    readonly revalidate: number,
    readonly expire: number,
    readonly renderDurationMs: number,
  ) {}

  check() {
    return true;
  }

  async run(m: UseCacheModel, r: UseCacheReal) {
    const handler = r.replicas[this.replicaIdx];
    const localNow = r.valkey.serverNow + r.skews[this.replicaIdx];
    const entryTimestamp = localNow - this.renderDurationMs;
    const serverTimestamp = Math.min(m.serverNow, m.serverNow - this.renderDurationMs);

    await handler.set(
      this.key,
      Promise.resolve({
        value: bufferToStream(Buffer.from(this.body, "utf8")),
        tags: this.tags,
        stale: 0,
        timestamp: entryTimestamp,
        expire: this.expire,
        revalidate: this.revalidate,
      }),
    );

    const prev = m.entries.get(this.key);
    if (!prev || prev.serverTimestamp <= serverTimestamp) {
      m.entries.set(this.key, {
        body: this.body,
        tags: [...new Set(this.tags)],
        serverTimestamp,
        revalidate: this.revalidate,
        expire: this.expire,
      });
    }
  }

  toString() {
    return `Set(r${this.replicaIdx}, ${this.key}, ${JSON.stringify(this.body)}, tags=${JSON.stringify(this.tags)}, rev=${this.revalidate}, exp=${this.expire}, dur=${this.renderDurationMs})`;
  }
}

class GetUnpreparedCmd implements fc.AsyncCommand<UseCacheModel, UseCacheReal> {
  constructor(
    readonly replicaIdx: 0 | 1,
    readonly key: string,
    readonly softTags: string[],
  ) {}

  check() {
    return true;
  }

  async run(m: UseCacheModel, r: UseCacheReal) {
    const got = await r.replicas[this.replicaIdx].get(this.key, this.softTags);
    const expected = m.entries.get(this.key);
    if (!expected) {
      expect(got).toBeUndefined();
      return;
    }
    const state = modelEvaluate(expected, this.softTags, m);
    if (state === "expired") {
      expect(got).toBeUndefined();
    } else {
      expect(got).toBeDefined();
      expect(await readStreamText(got!.value)).toBe(expected.body);
      if (state === "stale") {
        expect(got!.revalidate).toBe(-1);
      } else {
        expect(got!.revalidate).toBe(expected.revalidate);
      }
    }
  }

  toString() {
    return `GetUnprepared(r${this.replicaIdx}, ${this.key}, soft=${JSON.stringify(this.softTags)})`;
  }
}

class GetPreparedCmd implements fc.AsyncCommand<UseCacheModel, UseCacheReal> {
  constructor(
    readonly replicaIdx: 0 | 1,
    readonly key: string,
    readonly softTags: string[],
  ) {}

  check() {
    return true;
  }

  async run(m: UseCacheModel, r: UseCacheReal) {
    const handler = r.replicas[this.replicaIdx];
    const runPrepared = await handler.prepareForInvocation();
    const got = await runPrepared(() => handler.get(this.key, this.softTags));
    const expected = m.entries.get(this.key);
    if (!expected || modelEvaluate(expected, this.softTags, m) !== "fresh") {
      // Prepared local front MUST NEVER serve an expired or stale entry!
      expect(got).toBeUndefined();
    } else if (got !== undefined) {
      // If it did hit locally, the body MUST match the latest winning write.
      expect(await readStreamText(got.value)).toBe(expected.body);
    }
    // Drain microtasks so background warmLocalEntry finishes before next command.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  toString() {
    return `GetPrepared(r${this.replicaIdx}, ${this.key}, soft=${JSON.stringify(this.softTags)})`;
  }
}

class SetPreparedCmd implements fc.AsyncCommand<UseCacheModel, UseCacheReal> {
  constructor(
    readonly replicaIdx: 0 | 1,
    readonly key: string,
    readonly body: string,
    readonly tags: string[],
    readonly softTags: string[],
    readonly revalidate: number,
    readonly expire: number,
    readonly renderDurationMs: number,
  ) {}

  check() {
    return true;
  }

  async run(m: UseCacheModel, r: UseCacheReal) {
    const handler = r.replicas[this.replicaIdx];
    const localNow = r.valkey.serverNow + r.skews[this.replicaIdx];
    const entryTimestamp = localNow - this.renderDurationMs;
    const serverTimestamp = Math.min(m.serverNow, m.serverNow - this.renderDurationMs);
    const runPrepared = await handler.prepareForInvocation();
    await runPrepared(async () => {
      await handler.get(this.key, this.softTags);
      await handler.set(
        this.key,
        Promise.resolve({
          value: bufferToStream(Buffer.from(this.body, "utf8")),
          tags: this.tags,
          stale: 0,
          timestamp: entryTimestamp,
          expire: this.expire,
          revalidate: this.revalidate,
        }),
      );
    });
    const prev = m.entries.get(this.key);
    if (!prev || prev.serverTimestamp <= serverTimestamp) {
      m.entries.set(this.key, {
        body: this.body,
        tags: [...new Set(this.tags)],
        serverTimestamp,
        revalidate: this.revalidate,
        expire: this.expire,
      });
    }
  }

  toString() {
    return `SetPrepared(r${this.replicaIdx}, ${this.key}, ${JSON.stringify(this.body)}, tags=${JSON.stringify(this.tags)}, soft=${JSON.stringify(this.softTags)}, rev=${this.revalidate}, exp=${this.expire}, dur=${this.renderDurationMs})`;
  }
}

class UpdateTagsCmd implements fc.AsyncCommand<UseCacheModel, UseCacheReal> {
  constructor(
    readonly replicaIdx: 0 | 1,
    readonly tags: string[],
    readonly mode: "hard" | "profiled-short" | "profiled-no-expire",
  ) {}

  check() {
    return true;
  }

  async run(m: UseCacheModel, r: UseCacheReal) {
    const durations =
      this.mode === "hard" ? undefined : this.mode === "profiled-short" ? { expire: 5 } : {};
    await r.replicas[this.replicaIdx].updateTags(this.tags, durations);
    for (const tag of new Set(this.tags)) {
      const cur = m.tags.get(tag) ?? {};
      if (this.mode === "hard") {
        cur.expired = m.serverNow;
      } else if (this.mode === "profiled-short") {
        cur.stale = m.serverNow;
        cur.expired = m.serverNow + 5_000;
      } else {
        cur.stale = m.serverNow;
      }
      m.tags.set(tag, cur);
    }
  }

  toString() {
    return `UpdateTags(r${this.replicaIdx}, ${JSON.stringify(this.tags)}, ${this.mode})`;
  }
}

class AdvanceClockCmd implements fc.AsyncCommand<UseCacheModel, UseCacheReal> {
  constructor(readonly deltaMs: number) {}

  check() {
    return true;
  }

  async run(m: UseCacheModel, r: UseCacheReal) {
    m.serverNow += this.deltaMs;
    r.valkey.serverNow += this.deltaMs;
  }

  toString() {
    return `AdvanceClock(+${this.deltaMs}ms)`;
  }
}

const useCacheCommandsArb = fc.commands(
  [
    fc
      .tuple(
        fc.constantFrom<0 | 1>(0, 1),
        fc.constantFrom(...KEYS),
        fc.string({ minLength: 1, maxLength: 12 }),
        fc.uniqueArray(fc.constantFrom(...TAGS), { maxLength: 3 }),
        fc.integer({ min: 5, max: 30 }),
        fc.integer({ min: 30, max: 120 }),
        fc.integer({ min: 0, max: 2_000 }),
      )
      .map(
        ([r, k, body, tags, rev, exp, dur]) =>
          new SetEntryCmd(r, k, body, tags, rev, Math.max(exp, rev), dur),
      ),
    fc
      .tuple(
        fc.constantFrom<0 | 1>(0, 1),
        fc.constantFrom(...KEYS),
        fc.uniqueArray(fc.constantFrom(...TAGS), { maxLength: 2 }),
      )
      .map(([r, k, soft]) => new GetUnpreparedCmd(r, k, soft)),
    fc
      .tuple(
        fc.constantFrom<0 | 1>(0, 1),
        fc.constantFrom(...KEYS),
        fc.string({ minLength: 1, maxLength: 12 }),
        fc.uniqueArray(fc.constantFrom(...TAGS), { maxLength: 3 }),
        fc.uniqueArray(fc.constantFrom(...TAGS), { maxLength: 2 }),
        fc.constantFrom(5, 10),
        fc.constantFrom(30, 60),
        fc.oneof(fc.constantFrom(-5_000, -1_000, 0), fc.integer({ min: 0, max: 2_000 })),
      )
      .map(
        ([r, k, body, tags, soft, rev, exp, dur]) =>
          new SetPreparedCmd(r, k, body, tags, soft, rev, Math.max(exp, rev), dur),
      ),
    fc
      .tuple(
        fc.constantFrom<0 | 1>(0, 1),
        fc.constantFrom(...KEYS),
        fc.uniqueArray(fc.constantFrom(...TAGS), { maxLength: 2 }),
      )
      .map(([r, k, soft]) => new GetPreparedCmd(r, k, soft)),
    fc
      .tuple(
        fc.constantFrom<0 | 1>(0, 1),
        fc.uniqueArray(fc.constantFrom(...TAGS), { minLength: 1, maxLength: 2 }),
        fc.constantFrom<"hard" | "profiled-short" | "profiled-no-expire">(
          "hard",
          "profiled-short",
          "profiled-no-expire",
        ),
      )
      .map(([r, tags, mode]) => new UpdateTagsCmd(r, tags, mode)),
    fc
      .oneof(fc.constantFrom(5_001, 10_001, 30_001), fc.integer({ min: 1, max: 10_000 }))
      .map((d) => new AdvanceClockCmd(d)),
  ],
  { maxCommands: 25 },
);

it.prop(
  [
    fc.integer({ min: -120_000, max: 120_000 }),
    fc.integer({ min: -120_000, max: 120_000 }),
    useCacheCommandsArb,
  ],
  { numRuns: 500 },
)(
  "ValkeyCacheHandler maintains cross-replica freshness and invalidation coherence under clock skew",
  async (skewA, skewB, cmds) => {
    const start = 1_700_000_000_000;
    const valkey = new FakeValkey(start);
    const replicaA = new ValkeyCacheHandler({
      client: valkey.client,
      buildId: "b1",
      now: () => valkey.serverNow + skewA,
    });
    const replicaB = new ValkeyCacheHandler({
      client: valkey.client,
      buildId: "b1",
      now: () => valkey.serverNow + skewB,
    });
    await fc.asyncModelRun(
      () => ({
        model: { serverNow: start, entries: new Map(), tags: new Map() },
        real: { valkey, replicas: [replicaA, replicaB], skews: [skewA, skewB] },
      }),
      cmds,
    );
  },
);

it.prop([
  fc.uniqueArray(
    fc.oneof(
      fc.constantFrom("__proto__", "constructor", "toString", "_tree", "_head"),
      fc.string({ minLength: 1, maxLength: 16 }),
    ),
    { minLength: 1, maxLength: 6 },
  ),
  fc.uint8Array({ maxLength: 32 }),
  fc.uint8Array({ maxLength: 32 }),
])(
  "ValkeyIncrementalCacheHandler round-trips Buffer fields and segmentData Map keys including prototype keys",
  async (segmentKeys, bodyBytes, rscBytes) => {
    const valkey = new FakeValkey(1_700_000_000_000);
    const handler = new ValkeyIncrementalCacheHandler({
      client: valkey.client,
      buildId: "b1",
      now: () => valkey.serverNow,
    });
    const segMap = new Map<string, Buffer>();
    segmentKeys.forEach((k, i) => segMap.set(k, Buffer.from(`seg-${i}`)));

    await handler.set(
      "/page",
      {
        kind: "APP_PAGE",
        html: "<h1>hi</h1>",
        body: Buffer.from(bodyBytes),
        rscData: Buffer.from(rscBytes),
        segmentData: segMap,
        headers: {},
      },
      { revalidate: 60 },
    );

    const got = await handler.get("/page");
    expect(got).not.toBeNull();
    const val = got!.value as Record<string, unknown>;
    expect(Buffer.isBuffer(val.body)).toBe(true);
    expect(Buffer.from(val.body as Buffer).equals(Buffer.from(bodyBytes))).toBe(true);
    expect(Buffer.isBuffer(val.rscData)).toBe(true);
    expect(Buffer.from(val.rscData as Buffer).equals(Buffer.from(rscBytes))).toBe(true);
    expect(val.segmentData).toBeInstanceOf(Map);
    const gotMap = val.segmentData as Map<string, Buffer>;
    expect(gotMap.size).toBe(segMap.size);
    for (const [k, expectedBuf] of segMap) {
      expect(gotMap.get(k)?.equals(expectedBuf)).toBe(true);
    }
  },
);

it.prop([
  fc.integer({ min: -120_000, max: 120_000 }),
  fc.integer({ min: -120_000, max: 120_000 }),
  fc.integer({ min: 5, max: 300 }),
  fc.constantFrom<"hard" | "profiled">("hard", "profiled"),
])(
  "ValkeyIncrementalCacheHandler propagates hard and profiled tag invalidations across skewed replicas",
  async (skewA, skewB, revalidateSec, mode) => {
    const valkey = new FakeValkey(1_700_000_000_000);
    const replicaA = new ValkeyIncrementalCacheHandler({
      client: valkey.client,
      buildId: "b1",
      now: () => valkey.serverNow + skewA,
    });
    const replicaB = new ValkeyIncrementalCacheHandler({
      client: valkey.client,
      buildId: "b1",
      now: () => valkey.serverNow + skewB,
    });

    await replicaA.set(
      "/item",
      { kind: "APP_PAGE", html: "<p>v1</p>", headers: { "x-next-cache-tags": "items" } },
      { revalidate: revalidateSec },
    );

    // Immediately readable on replica B as fresh.
    const freshPeek = await replicaB.getPeek("/item");
    expect(freshPeek).not.toBeNull();
    expect(freshPeek!.isStale).toBeUndefined();

    // Advance 1ms and invalidate on replica B.
    valkey.serverNow += 1;
    await replicaB.revalidateTag("items", mode === "hard" ? undefined : { expire: 60 });

    if (mode === "hard") {
      expect(await replicaA.get("/item")).toBeNull();
      expect(await replicaA.getPeek("/item")).toBeNull();
    } else {
      const stalePeek = await replicaA.getPeek("/item");
      expect(stalePeek).not.toBeNull();
      expect(stalePeek!.isStale).toBe(true);
      const staleGet = await replicaA.get("/item");
      expect(staleGet).not.toBeNull();
      // SWR lastModified must be strictly in the past relative to revalidateSec and NOT -1.
      const localNowA = valkey.serverNow + skewA;
      expect(staleGet!.lastModified).toBeGreaterThan(0);
      expect(staleGet!.lastModified! + revalidateSec * 1000).toBeLessThan(localNowA);
    }
  },
);
