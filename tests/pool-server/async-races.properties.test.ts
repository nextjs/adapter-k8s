import { EventEmitter } from "node:events";
import * as net from "node:net";
import { fc } from "@fast-check/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHandlerLoader } from "../../src/pool-server/handler-loader.js";
import type { ValkeyClient } from "../../src/pool-server/valkey-cache/client.js";
import { createRespClient, RespError } from "../../src/pool-server/valkey-cache/resp-client.js";
import {
  bufferToStream,
  resetLogSuppressionForTests,
} from "../../src/pool-server/valkey-cache/stream-codec.js";
import {
  evaluateEntry,
  MAX_CLOCK_SKEW_MS,
  parseTagState,
  TAG_MANIFEST_EPOCH_FIELD,
  UPDATE_TAGS_SCRIPT,
  type TagManifest,
} from "../../src/pool-server/valkey-cache/tag-manifest.js";
import type { CacheEntry } from "../../src/pool-server/valkey-cache/types.js";
import {
  STORE_USE_CACHE_ENTRY_SCRIPT,
  ValkeyCacheHandler,
} from "../../src/pool-server/valkey-cache/use-cache-handler.js";
import { READ_VALKEY_TIME_SCRIPT } from "../../src/pool-server/valkey-cache/valkey-clock.js";
import type { PoolManifest } from "../../src/types.js";

// Deterministic async-interleaving & fault-injection property tests using fast-check's
// `fc.scheduler()`. Covers:
//   1. ValkeyCacheHandler (local front, preflight, background warms, pendingSets, updateTags, faults)
//   2. RespClient (pipelining, socket faults/EOF/unsolicited replies, AUTH, circuit breaker, quit)
//   3. HandlerLoader (single-flight dedupe, load/loadUpgrade races, transient import/shape errors)

type Arg = string | number | Buffer;

interface HandlerInternals {
  pendingSets: Map<string, Promise<void>>;
  localEntries: Map<
    string,
    {
      tagSignature: string;
      slot: number;
      version: string | null;
      tagExpiresAt: number;
      tags: string[];
      verifiedSoftTags: string[];
      stale: number;
      timestamp: number;
      expire: number;
      revalidate: number;
      value: Buffer;
    }
  >;
  versions: (string | null)[];
  localBytes: number;
  manifestEpoch: string | symbol | undefined;
  updatingTags: number;
  backingAvailable: boolean;
  warming: Map<string, symbol>;
  activeWarmCount: number;
}

function internalsOf(handler: ValkeyCacheHandler): HandlerInternals {
  return handler as unknown as HandlerInternals;
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function makeEntry(
  text: string,
  opts: {
    tags?: string[];
    stale?: number;
    timestamp?: number;
    expire?: number;
    revalidate?: number;
  } = {},
): CacheEntry {
  return {
    value: bufferToStream(Buffer.from(text, "utf8")),
    tags: opts.tags ?? [],
    stale: opts.stale ?? 300,
    timestamp: opts.timestamp ?? 1_700_000_000_000,
    expire: opts.expire ?? 300,
    revalidate: opts.revalidate ?? 60,
  };
}

/**
 * In-memory Valkey implementing the exact scripts and commands used by `ValkeyCacheHandler`,
 * with every network round trip split into two `fc.scheduler()` stages (request reaching Valkey
 * + reply returning to the replica) so arbitrary in-flight reordering and transient faults are
 * explored deterministically.
 */
class ScheduledFakeValkey {
  serverNow: number;
  faultsEnabled = true;
  private faultCursor = 0;
  private readonly hashes = new Map<string, { fields: Map<string, Buffer>; expiresAt: number }>();
  private readonly strings = new Map<string, { value: string; expiresAt: number }>();

  constructor(
    private readonly scheduler: fc.Scheduler,
    private readonly faultPattern: boolean[] = [],
    initialTimeMs = 1_700_000_000_000,
  ) {
    this.serverNow = initialTimeMs;
  }

  private nextFault(): boolean {
    if (!this.faultsEnabled || this.faultPattern.length === 0) return false;
    const fault = this.faultPattern[this.faultCursor % this.faultPattern.length] ?? false;
    this.faultCursor++;
    return fault;
  }

  private async scheduledIo<T>(label: string, exec: () => T): Promise<T> {
    // Stage 1: request reaches Valkey (executes atomically at the scheduled point)
    await this.scheduler.schedule(Promise.resolve(), `valkey:req:${label}`);
    let outcome: { ok: true; value: T } | { ok: false; error: Error };
    if (this.nextFault()) {
      outcome = { ok: false, error: new Error(`injected Valkey fault: ${label}`) };
    } else {
      try {
        outcome = { ok: true, value: exec() };
      } catch (err) {
        outcome = {
          ok: false,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
    }
    // Stage 2: reply arrives back at replica
    await this.scheduler.schedule(Promise.resolve(), `valkey:res:${label}`);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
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

  /** Direct atomic execution (no scheduler wrapper), used both by scheduledIo and peer writes. */
  execEvalSync(script: string, numKeys: number, ...args: Arg[]): unknown {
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
        const effNow = Math.max(this.serverNow, curAt);
        const clientAt = typeof nw.at === "number" ? nw.at : undefined;
        const shift = clientAt !== undefined ? effNow - clientAt : 0;
        if (Math.abs(shift) > MAX_CLOCK_SKEW_MS) clamped++;
        if (nw.stale === null) delete nw.stale;
        if (nw.expired === null) delete nw.expired;
        if (typeof nw.stale === "number") nw.stale += shift;
        if (typeof nw.expired === "number") nw.expired += shift;
        nw.at = effNow;
        if (cur) {
          if (nw.stale === undefined && typeof cur.stale === "number") nw.stale = cur.stale;
          if (nw.expired === undefined && typeof cur.expired === "number") nw.expired = cur.expired;
        }
        hash.fields.set(field, Buffer.from(JSON.stringify(nw), "utf8"));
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
      const storedTimestamp = Math.min(this.serverNow, this.serverNow + entryTimestamp - clientNow);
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
      const stamped = `{"timestamp":${storedTimestamp}${payload.slice(marker.length)}`;
      const vh = this.ensureHash(versionsKey);
      vh.fields.set(slot, Buffer.from(version, "utf8"));
      const eh = this.ensureHash(entryKey);
      eh.fields.set("m", Buffer.from(stamped, "utf8"));
      eh.fields.set("v", valueBuf);
      eh.expiresAt = this.serverNow + ttlSeconds * 1000;
      return Math.abs(this.serverNow - clientNow) > MAX_CLOCK_SKEW_MS ? 1 : 0;
    }

    throw new Error(`Unexpected eval script: ${script.slice(0, 40)}`);
  }

  /** Read the ground-truth shared tag manifest directly from Valkey state. */
  snapshotTagManifest(buildId: string): TagManifest {
    const hash = this.liveHash(`k8s:${buildId}:tags`);
    const manifest = new Map<string, ReturnType<typeof parseTagState> & object>();
    if (!hash) return manifest;
    for (const [field, buf] of hash) {
      if (field === TAG_MANIFEST_EPOCH_FIELD) continue;
      const state = parseTagState(buf.toString("utf8"));
      if (state) manifest.set(field, state);
    }
    return manifest;
  }

  /** Read the ground-truth stored entry body & meta directly from Valkey state. */
  snapshotEntry(
    buildId: string,
    cacheKey: string,
  ): {
    value: string;
    timestamp: number;
    tags: string[];
    expire: number;
    revalidate: number;
  } | null {
    const hash = this.liveHash(`k8s:${buildId}:entry:${cacheKey}`);
    if (!hash) return null;
    const m = hash.get("m");
    const v = hash.get("v");
    if (!m || !v) return null;
    const meta = JSON.parse(m.toString("utf8")) as {
      timestamp: number;
      tags: string[];
      expire: number;
      revalidate: number;
    };
    return {
      value: v.toString("utf8"),
      timestamp: meta.timestamp,
      tags: meta.tags,
      expire: meta.expire,
      revalidate: meta.revalidate,
    };
  }

  readonly client: ValkeyClient = {
    get: (key: string) =>
      this.scheduledIo(`get:${key}`, () => {
        const s = this.strings.get(key);
        if (!s || this.serverNow >= s.expiresAt) return null;
        return s.value;
      }),
    set: (key: string, value: string | Buffer) =>
      this.scheduledIo(`set:${key}`, () => {
        this.strings.set(key, {
          value: Buffer.isBuffer(value) ? value.toString("utf8") : value,
          expiresAt: Number.POSITIVE_INFINITY,
        });
        return "OK";
      }),
    del: (...keys: string[]) =>
      this.scheduledIo(`del:${keys.join(",")}`, () => {
        let n = 0;
        for (const k of keys) {
          if (this.strings.delete(k)) n++;
          if (this.hashes.delete(k)) n++;
        }
        return n;
      }),
    expire: () => this.scheduledIo("expire", () => 1),
    ttl: () => this.scheduledIo("ttl", () => -1),
    hmget: (key: string, ...fields: string[]) =>
      this.scheduledIo(
        `hmget:${key.endsWith(":versions") ? "versions" : fields.slice(0, 2).join(",")}`,
        () => {
          const h = this.liveHash(key);
          return fields.map((f) => h?.get(f)?.toString("utf8") ?? null);
        },
      ),
    hset: (key: string, ...args: Arg[]) =>
      this.scheduledIo(`hset:${key}`, () => {
        const h = this.ensureHash(key);
        for (let i = 0; i + 1 < args.length; i += 2) {
          const v = args[i + 1]!;
          h.fields.set(
            String(args[i]),
            Buffer.isBuffer(v) ? Buffer.from(v) : Buffer.from(String(v)),
          );
        }
        return 1;
      }),
    hgetallBuffer: (key: string) =>
      this.scheduledIo(`hgetall:${key}`, () => {
        const h = this.liveHash(key);
        const out: Record<string, Buffer> = Object.create(null);
        if (h) {
          for (const [k, v] of h) out[k] = Buffer.from(v);
        }
        return out;
      }),
    eval: (script: string, numKeys: number, ...args: Arg[]) => {
      const tag =
        script === READ_VALKEY_TIME_SCRIPT
          ? "time"
          : script === UPDATE_TAGS_SCRIPT
            ? "updateTags"
            : script === STORE_USE_CACHE_ENTRY_SCRIPT
              ? `store:${String(args[0])}`
              : "eval";
      return this.scheduledIo(tag, () => this.execEvalSync(script, numKeys, ...args));
    },
    multi: () => {
      throw new Error("multi not used by ValkeyCacheHandler");
    },
    quit: async () => {},
  };

  /** Direct client bypassing the scheduler, for peer writes and post-quiescence verification. */
  readonly directClient: ValkeyClient = {
    get: async (key) => this.strings.get(key)?.value ?? null,
    set: async (key, value) => {
      this.strings.set(key, {
        value: Buffer.isBuffer(value) ? value.toString("utf8") : value,
        expiresAt: Number.POSITIVE_INFINITY,
      });
      return "OK";
    },
    del: async (...keys) => {
      let n = 0;
      for (const k of keys) {
        if (this.strings.delete(k)) n++;
        if (this.hashes.delete(k)) n++;
      }
      return n;
    },
    expire: async () => 1,
    ttl: async () => -1,
    hmget: async (key, ...fields) => {
      const h = this.liveHash(key);
      return fields.map((f) => h?.get(f)?.toString("utf8") ?? null);
    },
    hset: async (key, ...args) => {
      const h = this.ensureHash(key);
      for (let i = 0; i + 1 < args.length; i += 2) {
        const v = args[i + 1]!;
        h.fields.set(String(args[i]), Buffer.isBuffer(v) ? Buffer.from(v) : Buffer.from(String(v)));
      }
      return 1;
    },
    hgetallBuffer: async (key) => {
      const h = this.liveHash(key);
      const out: Record<string, Buffer> = Object.create(null);
      if (h) {
        for (const [k, v] of h) out[k] = Buffer.from(v);
      }
      return out;
    },
    eval: async (script, numKeys, ...args) => this.execEvalSync(script, numKeys, ...args),
    multi: () => {
      throw new Error("multi not used");
    },
    quit: async () => {},
  };
}

function assertHandlerRuntimeInvariants(handler: ValkeyCacheHandler): void {
  const state = internalsOf(handler);
  expect(state.activeWarmCount).toBeGreaterThanOrEqual(0);
  expect(state.activeWarmCount).toBeLessThanOrEqual(64);
  expect(state.localBytes).toBeGreaterThanOrEqual(0);
  expect(state.updatingTags).toBeGreaterThanOrEqual(0);
}

function assertHandlerQuiescentInvariants(handler: ValkeyCacheHandler): void {
  assertHandlerRuntimeInvariants(handler);
  const state = internalsOf(handler);
  expect(state.activeWarmCount).toBe(0);
  expect(state.warming.size).toBe(0);
  expect(state.pendingSets.size).toBe(0);
  expect(state.updatingTags).toBe(0);
  if (state.localEntries.size === 0) {
    expect(state.localBytes).toBe(0);
  }
}

// Track any unhandled rejections across every test in this file.
let unhandledRejections: unknown[] = [];
const onUnhandledRejection = (reason: unknown) => {
  unhandledRejections.push(reason);
};

beforeEach(() => {
  unhandledRejections = [];
  process.on("unhandledRejection", onUnhandledRejection);
  resetLogSuppressionForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  process.off("unhandledRejection", onUnhandledRejection);
  vi.restoreAllMocks();
  expect(unhandledRejections).toEqual([]);
});

// ============================================================================
// Suite 1: ValkeyCacheHandler deterministic async interleavings & fault injection
// ============================================================================

describe("ValkeyCacheHandler async race & fault properties", () => {
  type Op =
    | { kind: "prepGet"; key: string; softTags: string[] }
    | {
        kind: "prepGetSet";
        key: string;
        tags: string[];
        softTags: string[];
        body: string;
        rejectEntry: boolean;
      }
    | { kind: "unprepGet"; key: string; softTags: string[] }
    | { kind: "updateTags"; tags: string[]; profiled: boolean }
    | { kind: "peerSet"; key: string; tags: string[]; body: string }
    | { kind: "peerUpdateTags"; tags: string[]; profiled: boolean }
    | { kind: "tick"; deltaMs: number };

  const keyArb = fc.constantFrom("k1", "k2");
  const tagArb = fc.constantFrom("t1", "t2");
  const tagsArb = fc.uniqueArray(tagArb, { maxLength: 2 });

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      kind: fc.constant("prepGet" as const),
      key: keyArb,
      softTags: tagsArb,
    }),
    fc.record({
      kind: fc.constant("prepGetSet" as const),
      key: keyArb,
      tags: tagsArb,
      softTags: tagsArb,
      body: fc.constantFrom("vA", "vB", "vC"),
      rejectEntry: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant("unprepGet" as const),
      key: keyArb,
      softTags: tagsArb,
    }),
    fc.record({
      kind: fc.constant("updateTags" as const),
      tags: fc.uniqueArray(tagArb, { minLength: 1, maxLength: 2 }),
      profiled: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant("peerSet" as const),
      key: keyArb,
      tags: tagsArb,
      body: fc.constantFrom("peerA", "peerB"),
    }),
    fc.record({
      kind: fc.constant("peerUpdateTags" as const),
      tags: fc.uniqueArray(tagArb, { minLength: 1, maxLength: 2 }),
      profiled: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant("tick" as const),
      deltaMs: fc.constantFrom(10, 500),
    }),
  );

  it("maintains local-front freshness, warm-count, and pendingSets invariants under arbitrary interleavings and Valkey faults", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 3, maxLength: 5 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
        async (s, ops, faultPattern) => {
          const buildId = "b-race";
          const valkey = new ScheduledFakeValkey(s, faultPattern, 1_700_000_000_000);
          const handler = new ValkeyCacheHandler({
            client: valkey.client,
            buildId,
            now: () => valkey.serverNow,
            pendingSetWaitMs: 50,
          });
          const peer = new ValkeyCacheHandler({
            client: valkey.directClient,
            buildId,
            now: () => valkey.serverNow,
          });

          const allPromises: Promise<unknown>[] = [];

          for (let idx = 0; idx < ops.length; idx++) {
            const op = ops[idx]!;
            const p = s.schedule(Promise.resolve(), `start:${idx}:${op.kind}`).then(async () => {
              assertHandlerRuntimeInvariants(handler);
              switch (op.kind) {
                case "tick": {
                  valkey.serverNow += op.deltaMs;
                  break;
                }
                case "prepGet": {
                  const run = await handler.prepareForInvocation();
                  assertHandlerRuntimeInvariants(handler);
                  const hit = await run(() => handler.get(op.key, op.softTags));
                  if (hit) await readStreamText(hit.value);
                  break;
                }
                case "prepGetSet": {
                  const run = await handler.prepareForInvocation();
                  await run(async () => {
                    await handler.get(op.key, op.softTags);
                    const ts = valkey.serverNow;
                    const pendingEntry = s
                      .schedule(Promise.resolve(), `entry:${idx}:${op.key}`)
                      .then(() => {
                        if (op.rejectEntry) throw new Error("render failed");
                        return makeEntry(`${op.body}@${idx}`, {
                          tags: op.tags,
                          timestamp: ts,
                          expire: 300,
                          revalidate: 60,
                        });
                      });
                    await handler.set(op.key, pendingEntry);
                  });
                  break;
                }
                case "unprepGet": {
                  const hit = await handler.get(op.key, op.softTags);
                  if (hit) await readStreamText(hit.value);
                  break;
                }
                case "updateTags": {
                  valkey.serverNow += 5;
                  await handler.updateTags(op.tags, op.profiled ? { expire: 60 } : undefined);
                  break;
                }
                case "peerSet": {
                  valkey.serverNow += 5;
                  const ts = valkey.serverNow;
                  await peer.set(
                    op.key,
                    Promise.resolve(
                      makeEntry(`${op.body}@${idx}`, {
                        tags: op.tags,
                        timestamp: ts,
                        expire: 300,
                        revalidate: 60,
                      }),
                    ),
                  );
                  break;
                }
                case "peerUpdateTags": {
                  valkey.serverNow += 5;
                  await peer.updateTags(op.tags, op.profiled ? { expire: 60 } : undefined);
                  break;
                }
              }
              assertHandlerRuntimeInvariants(handler);
            });
            allPromises.push(p);
          }

          await s.waitFor(Promise.all(allPromises));
          await s.waitIdle();
          assertHandlerQuiescentInvariants(handler);

          // Now disable faults and run a clean preflight: every surviving local entry MUST be
          // strictly fresh against Valkey's shared tag manifest (never stale or expired).
          valkey.faultsEnabled = false;
          const cleanRun = await s.waitFor(handler.prepareForInvocation());
          await s.waitIdle();
          assertHandlerQuiescentInvariants(handler);

          const manifest = valkey.snapshotTagManifest(buildId);
          const state = internalsOf(handler);
          for (const [key, local] of Array.from(state.localEntries)) {
            const allTags = [...local.tags, ...local.verifiedSoftTags];
            const freshness = evaluateEntry(
              {
                timestamp: local.timestamp,
                revalidate: local.revalidate,
                expire: local.expire,
                tags: allTags,
              },
              manifest,
              valkey.serverNow,
            );
            expect(
              freshness.state,
              `stale/expired entry remained in localEntries for key=${key}`,
            ).toBe("fresh");

            const served = await cleanRun(() => handler.get(key, local.verifiedSoftTags));
            expect(served).toBeDefined();
            if (served) {
              const text = await readStreamText(served.value);
              const backing = valkey.snapshotEntry(buildId, key);
              expect(backing).not.toBeNull();
              expect(text).toBe(backing!.value);
            }
          }
        },
      ),
      { numRuns: 40, interruptAfterTimeLimit: 5_000 },
    );
  }, 15_000);

  it("never rewinds observed entry versions or re-admits a superseded value when concurrent prepareForInvocation calls race a peer write at the same tag epoch", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async (s) => {
        const buildId = "b-ver-aba";
        const valkey = new ScheduledFakeValkey(s, [], 1_700_000_000_000);
        const handler = new ValkeyCacheHandler({
          client: valkey.client,
          buildId,
          now: () => valkey.serverNow,
        });
        const peer = new ValkeyCacheHandler({
          client: valkey.directClient,
          buildId,
          now: () => valkey.serverNow,
        });

        // 1. Seed Valkey with v1 and initialize replica's epoch = "0", versions = [v1].
        await peer.set(
          "k1",
          Promise.resolve(
            makeEntry("v1", {
              tags: ["t1"],
              timestamp: valkey.serverNow,
              expire: 300,
              revalidate: 60,
            }),
          ),
        );
        const initRun = await s.waitFor(handler.prepareForInvocation());
        await s.waitIdle();

        // 2. Start an in-flight get() (which initiates background warmLocalEntry for v1) AND
        //    an in-flight prepareForInvocation() #A, and advance until their initial Valkey
        //    reads are in flight (before the peer writes v2).
        const task0 = initRun(() => handler.get("k1", [])).then(async (res) => {
          if (res) await readStreamText(res.value);
        });
        const taskA = handler.prepareForInvocation().then(async (run) => {
          const res = await run(() => handler.get("k1", []));
          if (res) await readStreamText(res.value);
        });
        await s.waitNext(3);

        // 3. Peer updates k1 to v2 (newer timestamp, new version UUID, SAME tag epoch "0"),
        //    and a newer preflight #C starts strictly AFTER the peer write.
        valkey.serverNow += 1000;
        await peer.set(
          "k1",
          Promise.resolve(
            makeEntry("v2", {
              tags: ["t1"],
              timestamp: valkey.serverNow,
              expire: 300,
              revalidate: 60,
            }),
          ),
        );
        const rawVersions = await valkey.directClient.hmget(
          `k8s:${buildId}:versions`,
          ...Array.from({ length: 128 }, (_, i) => String(i)),
        );
        const v2Slot = rawVersions.findIndex((v) => v !== null);
        const v2Version = v2Slot >= 0 ? rawVersions[v2Slot]! : null;

        let runnerThatObservedV2:
          | Awaited<ReturnType<ValkeyCacheHandler["prepareForInvocation"]>>
          | undefined;
        let committedV2 = false;
        const taskC = handler.prepareForInvocation().then(async (run) => {
          runnerThatObservedV2 = run;
          if (internalsOf(handler).versions[v2Slot] === v2Version) {
            committedV2 = true;
          }
          const res = await run(() => handler.get("k1", []));
          if (res) await readStreamText(res.value);
        });

        await s.waitFor(Promise.all([task0, taskA, taskC]));
        await s.waitIdle();
        assertHandlerQuiescentInvariants(handler);

        // Task C's preflight started AFTER peer wrote v2. Once Task C commits v2, neither
        // `versions` nor `localEntries` may rewind to superseded v1, and Task C's runner
        // must never serve superseded v1 (it serves v2 or misses safely via CAS).
        expect(runnerThatObservedV2).toBeDefined();
        expect(v2Slot).toBeGreaterThanOrEqual(0);
        if (committedV2) {
          expect(
            internalsOf(handler).versions[v2Slot],
            "stale concurrent prepareForInvocation rewound this.versions back to v1 after a newer preflight observed v2",
          ).toBe(v2Version);
          const local = internalsOf(handler).localEntries.get("k1");
          if (local) {
            expect(
              local.value.toString("utf8"),
              "stale v1 was re-admitted into localEntries after a newer preflight already observed v2",
            ).toBe("v2");
          }
        }
        const served = await runnerThatObservedV2!(() => handler.get("k1", []));
        if (served) {
          expect(
            await readStreamText(served.value),
            "runner served superseded v1 after preflight had already observed v2",
          ).toBe("v2");
        }
      }),
      { numRuns: 100, interruptAfterTimeLimit: 5_000 },
    );
  }, 15_000);

  it("fails stale (never fresh) across prepareForInvocation, updateTags, getExpiration, and hasTagUpdates under Valkey faults", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        async (s, faultPattern, corruptEpoch) => {
          const buildId = "b-fail-stale";
          const valkey = new ScheduledFakeValkey(s, faultPattern, 1_700_000_000_000);
          const handler = new ValkeyCacheHandler({
            client: valkey.client,
            buildId,
            now: () => valkey.serverNow,
          });

          // Warm a local entry cleanly first.
          valkey.faultsEnabled = false;
          const run0 = await s.waitFor(handler.prepareForInvocation());
          await s.waitFor(
            run0(async () => {
              await handler.get("k1", ["soft1"]);
              await handler.set(
                "k1",
                Promise.resolve(
                  makeEntry("initial", {
                    tags: ["t1"],
                    timestamp: valkey.serverNow,
                    expire: 300,
                    revalidate: 60,
                  }),
                ),
              );
            }),
          );
          await s.waitIdle();

          if (corruptEpoch) {
            await valkey.directClient.hset(`k8s:${buildId}:tags`, TAG_MANIFEST_EPOCH_FIELD, "NaN");
          }

          // Enable faults (all-true ensures every I/O fails for this check when pattern has faults,
          // or mixed faults to test partial failure paths).
          valkey.faultsEnabled = true;

          // Force guaranteed-failing client wrapper for direct fail-stale checks.
          const failingClient: ValkeyClient = {
            ...valkey.client,
            hmget: () =>
              s.schedule(Promise.resolve(), "fail:hmget").then(() => {
                throw new Error("Valkey down");
              }),
            hgetallBuffer: () =>
              s.schedule(Promise.resolve(), "fail:hgetall").then(() => {
                throw new Error("Valkey down");
              }),
            eval: () =>
              s.schedule(Promise.resolve(), "fail:eval").then(() => {
                throw new Error("Valkey down");
              }),
          };
          const failingHandler = new ValkeyCacheHandler({
            client: failingClient,
            buildId,
            now: () => valkey.serverNow,
          });

          const expP = failingHandler.getExpiration(["t1"]);
          const hasTagsP = failingHandler.hasTagUpdates(["t1"]);
          const prepFailP = failingHandler.prepareForInvocation();
          const updateFailP = failingHandler.updateTags(["t1"]);

          // Also race on the warmed handler under the generated faultPattern.
          const racePrepP = handler.prepareForInvocation();
          const raceUpdateP = handler.updateTags(["t1"]);
          const raceGetP = handler.get("k1", ["soft1"]);

          const [exp, hasTags, failedRun, , raceRun] = await s.waitFor(
            Promise.all([expP, hasTagsP, prepFailP, updateFailP, racePrepP, raceUpdateP, raceGetP]),
          );
          await s.waitIdle();

          // Fail-stale guarantees on failingHandler:
          expect(exp).toBe(valkey.serverNow);
          expect(hasTags).toBe(true);
          expect(internalsOf(failingHandler).localEntries.size).toBe(0);
          expect(await failedRun(() => failingHandler.get("k1", ["soft1"]))).toBeUndefined();

          if (corruptEpoch) {
            // Corrupt epoch MUST discard localEntries and return an unprepared miss runner.
            expect(await raceRun(() => handler.get("k1", ["soft1"]))).toBeUndefined();
          }

          assertHandlerQuiescentInvariants(failingHandler);
          assertHandlerQuiescentInvariants(handler);
        },
      ),
      { numRuns: 50 },
    );
  }, 15_000);

  it("never leaks pendingSets or admits a losing overlapping set() on the same key", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (s, rejectFirst, rejectSecond, secondIsOlder) => {
          const buildId = "b-overlap-set";
          const valkey = new ScheduledFakeValkey(s, [], 1_700_000_000_000);
          const handler = new ValkeyCacheHandler({
            client: valkey.client,
            buildId,
            now: () => valkey.serverNow,
            pendingSetWaitMs: 30,
          });

          const run = await s.waitFor(handler.prepareForInvocation());
          await s.waitIdle();

          const ts1 = valkey.serverNow;
          // Advance serverNow so ts2 is strictly newer (not clamped to ts1) when !secondIsOlder.
          if (!secondIsOlder) valkey.serverNow += 500;
          const ts2 = secondIsOlder ? ts1 - 500 : valkey.serverNow;

          const set1 = run(() =>
            handler.set(
              "same-key",
              s.schedule(Promise.resolve(), "pendingEntry:1").then(() => {
                if (rejectFirst) throw new Error("first render failed");
                return makeEntry("body-1", { tags: ["t1"], timestamp: ts1 });
              }),
            ),
          );
          const set2 = run(() =>
            handler.set(
              "same-key",
              s.schedule(Promise.resolve(), "pendingEntry:2").then(() => {
                if (rejectSecond) throw new Error("second render failed");
                return makeEntry("body-2", { tags: ["t1"], timestamp: ts2 });
              }),
            ),
          );
          const unprepRead = s
            .schedule(Promise.resolve(), "start:unprepRead")
            .then(() => handler.get("same-key", []));

          const [, , readResult] = await s.waitFor(Promise.all([set1, set2, unprepRead]));
          await s.waitIdle();
          if (readResult) await readStreamText(readResult.value);

          assertHandlerQuiescentInvariants(handler);

          // If both succeeded and body-2 was older, STORE_USE_CACHE_ENTRY_SCRIPT returns -1 if
          // body-1 committed first; in all cases, whatever is in localEntries must match Valkey
          // or be absent (never a rejected/losing body).
          const local = internalsOf(handler).localEntries.get("same-key");
          const backing = valkey.snapshotEntry(buildId, "same-key");
          if (local) {
            expect(backing).not.toBeNull();
            expect(local.value.toString("utf8")).toBe(backing!.value);
          }
        },
      ),
      { numRuns: 80 },
    );
  }, 15_000);
});

// ============================================================================
// Suite 2: RespClient deterministic async interleavings & fault injection
// ============================================================================

/** Parse one RESP2 command (array of bulk strings) from the head of `buf`. */
function parseRespCommand(buf: Buffer): { args: string[]; consumed: number } | null {
  if (buf.length === 0 || buf[0] !== 0x2a) return null;
  const lineEnd = buf.indexOf("\r\n");
  if (lineEnd === -1) return null;
  const count = Number(buf.toString("utf8", 1, lineEnd));
  if (!Number.isInteger(count) || count < 1) return null;
  let cursor = lineEnd + 2;
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    if (cursor >= buf.length || buf[cursor] !== 0x24) return null;
    const le = buf.indexOf("\r\n", cursor);
    if (le === -1) return null;
    const len = Number(buf.toString("utf8", cursor + 1, le));
    const start = le + 2;
    if (!Number.isInteger(len) || len < 0 || start + len + 2 > buf.length) return null;
    args.push(buf.toString("utf8", start, start + len));
    cursor = start + len + 2;
  }
  return { args, consumed: cursor };
}

type ServerFault =
  | "ok"
  | "fragmented"
  | "close-before-reply"
  | "error-and-close"
  | "partial-then-eof"
  | "trailing-unsolicited"
  | "resp-error"
  | "protocol-garbage";

class FakeScheduledSocket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  private rxBuf: Buffer = Buffer.alloc(0);

  constructor(
    private readonly scheduler: fc.Scheduler,
    private readonly id: number,
    private readonly onCommand: (args: string[], sock: FakeScheduledSocket) => void,
  ) {
    super();
  }

  setNoDelay(): this {
    return this;
  }

  write(data: Buffer | string): boolean {
    if (this.destroyed) {
      void this.scheduler.schedule(
        Promise.resolve().then(() => {
          this.emit("error", new Error("write after destroy"));
        }),
        `sock${this.id}:writeErr`,
      );
      return false;
    }
    const chunk = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, "utf8");
    this.rxBuf = this.rxBuf.length > 0 ? Buffer.concat([this.rxBuf, chunk]) : chunk;
    for (;;) {
      const parsed = parseRespCommand(this.rxBuf);
      if (!parsed) break;
      this.rxBuf = this.rxBuf.subarray(parsed.consumed);
      this.onCommand(parsed.args, this);
    }
    return true;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    return this;
  }

  emitDataScheduled(buf: Buffer, label: string): void {
    void this.scheduler.schedule(
      Promise.resolve().then(() => {
        if (!this.destroyed) this.emit("data", buf);
      }),
      `sock${this.id}:data:${label}`,
    );
  }

  emitErrorScheduled(err: Error, label: string): void {
    void this.scheduler.schedule(
      Promise.resolve().then(() => {
        if (!this.destroyed) this.emit("error", err);
      }),
      `sock${this.id}:err:${label}`,
    );
  }

  emitCloseScheduled(label: string): void {
    void this.scheduler.schedule(
      Promise.resolve().then(() => {
        if (!this.destroyed) {
          this.destroyed = true;
          this.emit("close");
        }
      }),
      `sock${this.id}:close:${label}`,
    );
  }
}

function respBulk(value: string): Buffer {
  return Buffer.from(`$${Buffer.byteLength(value)}\r\n${value}\r\n`);
}

function installFakeNet(
  scheduler: fc.Scheduler,
  onConnect: (sock: FakeScheduledSocket, connIndex: number) => void,
  onCommand: (args: string[], sock: FakeScheduledSocket, connIndex: number) => void,
): { sockets: FakeScheduledSocket[]; restore: () => void } {
  const origGetBuiltin = (
    process as unknown as { getBuiltinModule: (id: string) => unknown }
  ).getBuiltinModule.bind(process);
  const sockets: FakeScheduledSocket[] = [];
  const fakeNet = {
    isIP: net.isIP,
    connect: () => {
      const connIndex = sockets.length;
      const sock = new FakeScheduledSocket(scheduler, connIndex, (args, s) =>
        onCommand(args, s, connIndex),
      );
      sockets.push(sock);
      onConnect(sock, connIndex);
      return sock;
    },
  };
  const spy = vi
    .spyOn(process as unknown as { getBuiltinModule: (id: string) => unknown }, "getBuiltinModule")
    .mockImplementation((id: string) => (id === "node:net" ? fakeNet : origGetBuiltin(id)));
  return {
    sockets,
    restore: () => spy.mockRestore(),
  };
}

describe("RespClient async race & fault properties", () => {
  type ClientCmd =
    | { kind: "get"; key: string }
    | { kind: "set"; key: string; val: string }
    | { kind: "hmget"; key: string }
    | { kind: "multi"; key: string }
    | { kind: "quit" };

  const cmdArb: fc.Arbitrary<ClientCmd> = fc.oneof(
    fc.record({ kind: fc.constant("get" as const), key: fc.constantFrom("a", "b", "c", "d") }),
    fc.record({
      kind: fc.constant("set" as const),
      key: fc.constantFrom("a", "b"),
      val: fc.constantFrom("x", "y"),
    }),
    fc.record({ kind: fc.constant("hmget" as const), key: fc.constantFrom("h1", "h2") }),
    fc.record({ kind: fc.constant("multi" as const), key: fc.constantFrom("m1", "m2") }),
    fc.constant({ kind: "quit" as const }),
  );

  const faultArb = fc.constantFrom<ServerFault>(
    "ok",
    "fragmented",
    "close-before-reply",
    "error-and-close",
    "partial-then-eof",
    "trailing-unsolicited",
    "resp-error",
    "protocol-garbage",
  );

  it("settles all pipelined commands cleanly without hangs, unhandled rejections, or cross-key reply corruption under arbitrary socket faults", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(cmdArb, { minLength: 2, maxLength: 10 }),
        fc.array(faultArb, { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        async (s, cmds, faults, sendUnsolicitedOnIdle) => {
          let faultIdx = 0;
          const nextFault = (): ServerFault => faults[faultIdx++ % faults.length]!;
          const multiState = new WeakMap<
            FakeScheduledSocket,
            { inMulti: boolean; count: number }
          >();

          const fakeNet = installFakeNet(
            s,
            (sock, connIdx) => {
              void s.schedule(
                Promise.resolve().then(() => {
                  if (!sock.destroyed) sock.emit("connect");
                }),
                `conn${connIdx}:ready`,
              );
              if (sendUnsolicitedOnIdle && connIdx === 0) {
                sock.emitDataScheduled(Buffer.from("+UNSOLICITED\r\n"), "unsolicited");
              }
            },
            (args, sock) => {
              const cmd = args[0]!;
              if (cmd === "QUIT") {
                sock.emitDataScheduled(Buffer.from("+OK\r\n"), "QUIT");
                sock.emitCloseScheduled("after-QUIT");
                return;
              }
              const ms = multiState.get(sock) ?? { inMulti: false, count: 0 };
              if (cmd === "MULTI") {
                ms.inMulti = true;
                ms.count = 0;
                multiState.set(sock, ms);
                sock.emitDataScheduled(Buffer.from("+OK\r\n"), "MULTI");
                return;
              }
              if (cmd === "EXEC") {
                const count = ms.count;
                ms.inMulti = false;
                ms.count = 0;
                const f = nextFault();
                if (f === "close-before-reply") {
                  sock.emitCloseScheduled("EXEC-eof");
                  return;
                }
                const body = `*${count}\r\n` + ":1\r\n".repeat(count);
                sock.emitDataScheduled(Buffer.from(body), "EXEC");
                return;
              }
              if (ms.inMulti) {
                ms.count++;
                sock.emitDataScheduled(Buffer.from("+QUEUED\r\n"), `QUEUED:${cmd}`);
                return;
              }

              const fault = nextFault();
              let reply: Buffer;
              if (cmd === "GET") reply = respBulk(`val:${args[1]}`);
              else if (cmd === "SET") reply = Buffer.from("+OK\r\n");
              else if (cmd === "HMGET")
                reply = Buffer.concat([Buffer.from("*1\r\n"), respBulk(`h:${args[1]}`)]);
              else reply = Buffer.from("+OK\r\n");

              switch (fault) {
                case "ok":
                  sock.emitDataScheduled(reply, `${cmd}:${args[1] ?? ""}`);
                  break;
                case "fragmented": {
                  const mid = Math.max(1, Math.floor(reply.length / 2));
                  sock.emitDataScheduled(reply.subarray(0, mid), `${cmd}:p1`);
                  sock.emitDataScheduled(reply.subarray(mid), `${cmd}:p2`);
                  break;
                }
                case "close-before-reply":
                  sock.emitCloseScheduled(`${cmd}:eof`);
                  break;
                case "error-and-close":
                  sock.emitErrorScheduled(new Error("ECONNRESET"), `${cmd}:rst`);
                  sock.emitCloseScheduled(`${cmd}:rst-close`);
                  break;
                case "partial-then-eof":
                  sock.emitDataScheduled(
                    reply.subarray(0, Math.max(1, reply.length - 2)),
                    `${cmd}:partial`,
                  );
                  sock.emitCloseScheduled(`${cmd}:partial-eof`);
                  break;
                case "trailing-unsolicited":
                  sock.emitDataScheduled(
                    Buffer.concat([reply, Buffer.from("+EXTRA\r\n")]),
                    `${cmd}:trailing`,
                  );
                  break;
                case "resp-error":
                  sock.emitDataScheduled(Buffer.from("-ERR injected\r\n"), `${cmd}:err`);
                  break;
                case "protocol-garbage":
                  sock.emitDataScheduled(Buffer.from("!BADFRAME\r\n"), `${cmd}:garbage`);
                  break;
              }
            },
          );

          const client = createRespClient({
            url: "redis://127.0.0.1:6379",
            circuitBreakerMs: 0,
            commandTimeoutMs: 0,
          });

          try {
            const settledChecks: Promise<void>[] = [];
            for (let i = 0; i < cmds.length; i++) {
              const c = cmds[i]!;
              const p = s.schedule(Promise.resolve(), `client:cmd${i}:${c.kind}`).then(async () => {
                switch (c.kind) {
                  case "get": {
                    try {
                      const got = await client.get(c.key);
                      // No cross-key reply desync: if GET resolves, it MUST carry THIS key's value.
                      expect(got).toBe(`val:${c.key}`);
                    } catch (err) {
                      expect(err).toBeInstanceOf(Error);
                    }
                    break;
                  }
                  case "set": {
                    try {
                      const got = await client.set(c.key, c.val);
                      expect(got).toBe("OK");
                    } catch (err) {
                      expect(err).toBeInstanceOf(Error);
                    }
                    break;
                  }
                  case "hmget": {
                    try {
                      const got = await client.hmget(c.key, "f1");
                      expect(got).toEqual([`h:${c.key}`]);
                    } catch (err) {
                      expect(err).toBeInstanceOf(Error);
                    }
                    break;
                  }
                  case "multi": {
                    try {
                      const got = await client
                        .multi()
                        .hset(c.key, "f", "v")
                        .expire(c.key, 60)
                        .exec();
                      expect(got).toEqual([1, 1]);
                    } catch (err) {
                      expect(err).toBeInstanceOf(Error);
                    }
                    break;
                  }
                  case "quit": {
                    await client.quit();
                    break;
                  }
                }
              });
              settledChecks.push(p);
            }

            await s.waitIdle();
            await client.quit();
            await s.waitIdle();
            await Promise.all(settledChecks);

            // After quit(), all subsequent commands must fail fast with "Valkey client closed".
            await expect(client.get("after-quit")).rejects.toThrow(/Valkey client closed/);
          } finally {
            fakeNet.restore();
          }
        },
      ),
      { numRuns: 80 },
    );
  }, 15_000);

  it("preserves generation isolation during AUTH/reconnect races and respects circuit-breaker open vs idle-close rules", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.constantFrom<"ok" | "wrongpass" | "close-during-auth" | "connect-error">(
          "ok",
          "wrongpass",
          "close-during-auth",
          "connect-error",
        ),
        async (s, useBreaker, firstConnOutcome) => {
          const fakeNet = installFakeNet(
            s,
            (sock, connIdx) => {
              if (connIdx === 0 && firstConnOutcome === "connect-error") {
                sock.emitErrorScheduled(new Error("ECONNREFUSED"), "connect-refused");
                sock.emitCloseScheduled("connect-refused-close");
                return;
              }
              void s.schedule(
                Promise.resolve().then(() => {
                  if (!sock.destroyed) sock.emit("connect");
                }),
                `conn${connIdx}:ready`,
              );
            },
            (args, sock, connIdx) => {
              const cmd = args[0]!;
              if (cmd === "AUTH") {
                if (connIdx === 0 && firstConnOutcome === "wrongpass") {
                  sock.emitDataScheduled(Buffer.from("-WRONGPASS bad secret\r\n"), "auth-fail");
                  // Also emit a late close after WRONGPASS to test N76 generation isolation.
                  sock.emitCloseScheduled("late-close-after-wrongpass");
                  return;
                }
                if (connIdx === 0 && firstConnOutcome === "close-during-auth") {
                  sock.emitErrorScheduled(new Error("ECONNRESET"), "auth-rst");
                  sock.emitCloseScheduled("auth-close");
                  return;
                }
                sock.emitDataScheduled(Buffer.from("+OK\r\n"), `auth-ok-${connIdx}`);
                return;
              }
              if (cmd === "GET") {
                sock.emitDataScheduled(respBulk(`ok:${args[1]}`), `get:${args[1]}`);
                return;
              }
              if (cmd === "QUIT") {
                sock.emitDataScheduled(Buffer.from("+OK\r\n"), "quit");
                sock.emitCloseScheduled("quit-close");
              }
            },
          );

          const client = createRespClient({
            url: "redis://:secret@127.0.0.1:6379",
            circuitBreakerMs: useBreaker ? 60_000 : 0,
            commandTimeoutMs: 0,
          });

          try {
            // Fire two concurrent commands against connection #0.
            const p1 = client.get("k1").then(
              (v) => ({ ok: true as const, v }),
              (e: Error) => ({ ok: false as const, e }),
            );
            const p2 = client.get("k2").then(
              (v) => ({ ok: true as const, v }),
              (e: Error) => ({ ok: false as const, e }),
            );

            await s.waitIdle();
            const [r1, r2] = await Promise.all([p1, p2]);

            if (firstConnOutcome === "ok") {
              expect(r1).toEqual({ ok: true, v: "ok:k1" });
              expect(r2).toEqual({ ok: true, v: "ok:k2" });

              // Benign idle close with EMPTY queue MUST NOT open the circuit breaker (N7).
              fakeNet.sockets[0]!.emitCloseScheduled("idle-reap");
              await s.waitIdle();

              const reconnectP = client.get("k3");
              await s.waitIdle();
              expect(await reconnectP).toBe("ok:k3");
              expect(fakeNet.sockets.length).toBe(2);
            } else {
              expect(r1.ok).toBe(false);
              expect(r2.ok).toBe(false);
              if (firstConnOutcome === "wrongpass") {
                expect(!r1.ok && r1.e).toBeInstanceOf(RespError);
              }

              // Next command: fails fast with circuit breaker if enabled, or reconnects cleanly
              // on a fresh generation (without stale close events tearing down conn #1) if disabled.
              const probeP = client.get("probe");
              await s.waitIdle();
              if (useBreaker) {
                await expect(probeP).rejects.toThrow(/circuit breaker open/i);
                expect(fakeNet.sockets.length).toBe(1);
              } else {
                expect(await probeP).toBe("ok:probe");
                expect(fakeNet.sockets.length).toBe(2);
              }
            }

            const quitP = client.quit();
            await s.waitIdle();
            await quitP;
          } finally {
            fakeNet.restore();
          }
        },
      ),
      { numRuns: 60 },
    );
  }, 15_000);

  it("handles command timeouts racing replies and pipelined peers cleanly over real loopback TCP", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.constantFrom<"reply" | "hang" | "eof">("reply", "hang", "eof"), {
          minLength: 2,
          maxLength: 4,
        }),
        async (s, actions) => {
          let cmdIdx = 0;
          const serverSockets = new Set<net.Socket>();
          const server = net.createServer((socket) => {
            serverSockets.add(socket);
            socket.on("error", () => undefined);
            socket.on("close", () => serverSockets.delete(socket));
            let buf: Buffer = Buffer.alloc(0);
            let stalled = false;
            socket.on("data", (chunk: Buffer) => {
              buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
              for (;;) {
                const parsed = parseRespCommand(buf);
                if (!parsed) break;
                buf = buf.subarray(parsed.consumed);
                if (stalled) continue; // RESP2 is FIFO: once a socket blackholes, later commands stall too
                if (parsed.args[0] === "QUIT") {
                  if (!socket.destroyed) socket.end("+OK\r\n");
                  continue;
                }
                const action = actions[cmdIdx++ % actions.length]!;
                const key = parsed.args[1] ?? "";
                if (action === "reply") {
                  if (!socket.destroyed) socket.write(respBulk(`tcp:${key}`));
                } else if (action === "eof") {
                  stalled = true;
                  socket.destroy();
                } else {
                  // "hang": blackhole this connection so commandTimeoutMs fires
                  stalled = true;
                }
              }
            });
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const { port } = server.address() as net.AddressInfo;

          const client = createRespClient({
            url: `redis://127.0.0.1:${port}`,
            commandTimeoutMs: 25,
            connectTimeoutMs: 200,
            circuitBreakerMs: 0,
          });

          try {
            const results = actions.map((_, i) =>
              s
                .schedule(Promise.resolve(), `tcp:cmd:${i}`)
                .then(() => client.get(`k${i}`))
                .then(
                  (v) => ({ ok: true as const, key: `k${i}`, v }),
                  (e: Error) => ({ ok: false as const, key: `k${i}`, e }),
                ),
            );
            const settled = await s.waitFor(Promise.all(results));
            for (const r of settled) {
              if (r.ok) {
                expect(r.v).toBe(`tcp:${r.key}`);
              } else {
                expect(r.e).toBeInstanceOf(Error);
              }
            }
          } finally {
            await client.quit();
            for (const sock of serverSockets) sock.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }
        },
      ),
      { numRuns: 20 },
    );
  }, 15_000);
});

// ============================================================================
// Suite 3: HandlerLoader deterministic async interleavings & fault injection
// ============================================================================

describe("HandlerLoader async race & fault properties", () => {
  type LoaderOp = { kind: "load"; id: string } | { kind: "loadUpgrade"; id: string };

  const outputIdArb = fc.constantFrom("page", "pageRsc", "ws", "tla", "unknown");

  const loaderOpArb: fc.Arbitrary<LoaderOp> = fc.record({
    kind: fc.constantFrom<"load" | "loadUpgrade">("load", "loadUpgrade"),
    id: outputIdArb,
  });

  function makeManifest(): PoolManifest {
    return {
      buildId: "b-loader",
      poolName: "ssr",
      outputs: {
        // `page` and `pageRsc` intentionally share the same `filePath` to test cross-output single-flight.
        page: {
          id: "page",
          filePath: "shared-page.js",
          pathname: "/page",
          type: "APP_PAGE",
          runtime: "nodejs",
        },
        pageRsc: {
          id: "pageRsc",
          filePath: "shared-page.js",
          pathname: "/page.rsc",
          type: "APP_PAGE",
          runtime: "nodejs",
        },
        ws: {
          id: "ws",
          filePath: "ws-route.js",
          pathname: "/ws",
          type: "APP_ROUTE",
          runtime: "nodejs",
        },
        tla: {
          id: "tla",
          filePath: "tla-route.js",
          pathname: "/tla",
          type: "APP_ROUTE",
          runtime: "nodejs",
        },
      },
    } as unknown as PoolManifest;
  }

  it("deduplicates concurrent load()/loadUpgrade() single-flight, propagates transient errors cleanly, and never permanently poisons the cache", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(loaderOpArb, { minLength: 2, maxLength: 12 }),
        fc.dictionary(
          fc.constantFrom("shared-page.js", "ws-route.js", "tla-route.js"),
          fc.record({
            failCount: fc.integer({ min: 0, max: 2 }),
            syncThrowOnFirst: fc.boolean(),
            rejectTlaOnce: fc.boolean(),
          }),
        ),
        async (s, ops, faultPlan) => {
          const manifest = makeManifest();
          const inFlightByPath = new Map<string, number>();
          const totalCallsByPath = new Map<string, number>();
          const succeededPaths = new Set<string>();
          const handlersByPath = new Map<string, () => string>();
          const upgradesByPath = new Map<string, () => string>();
          const remainingFails = new Map<string, number>();
          const syncThrowPending = new Set<string>();
          const tlaRejectPending = new Set<string>();

          for (const [fp, cfg] of Object.entries(faultPlan)) {
            remainingFails.set(fp, cfg.failCount);
            if (cfg.syncThrowOnFirst && cfg.failCount > 0) syncThrowPending.add(fp);
            if (cfg.rejectTlaOnce) tlaRejectPending.add(fp);
          }

          class FakeResponseCache {
            async handleRevalidate() {
              return null;
            }
          }

          const loadModule = (filePath: string): Promise<Record<string, unknown>> => {
            // Single-flight invariant: never two concurrent imports for the same filePath, and
            // never re-import a filePath that has already succeeded.
            expect(
              inFlightByPath.get(filePath) ?? 0,
              `duplicate concurrent loadModule for ${filePath}`,
            ).toBe(0);
            expect(
              succeededPaths.has(filePath),
              `re-imported already-cached module ${filePath}`,
            ).toBe(false);

            totalCallsByPath.set(filePath, (totalCallsByPath.get(filePath) ?? 0) + 1);

            if (syncThrowPending.has(filePath)) {
              syncThrowPending.delete(filePath);
              remainingFails.set(filePath, Math.max(0, (remainingFails.get(filePath) ?? 1) - 1));
              throw new Error(`sync transient load error: ${filePath}`);
            }

            inFlightByPath.set(filePath, (inFlightByPath.get(filePath) ?? 0) + 1);
            return s
              .schedule(
                Promise.resolve().then(() => {
                  const failsLeft = remainingFails.get(filePath) ?? 0;
                  if (failsLeft > 0) {
                    remainingFails.set(filePath, failsLeft - 1);
                    throw new Error(`async transient load error: ${filePath}`);
                  }
                  const handler = () => `h:${filePath}`;
                  const upgradeHandler =
                    filePath === "ws-route.js" ? () => `u:${filePath}` : undefined;
                  if (filePath === "tla-route.js") {
                    const tlaPromise = s.schedule(
                      Promise.resolve().then(() => {
                        if (tlaRejectPending.has(filePath)) {
                          tlaRejectPending.delete(filePath);
                          throw new Error("transient TLA rejection");
                        }
                        handlersByPath.set(filePath, handler);
                        succeededPaths.add(filePath);
                        return { handler };
                      }),
                      `tla:${filePath}`,
                    );
                    return { default: tlaPromise };
                  }
                  handlersByPath.set(filePath, handler);
                  if (upgradeHandler) upgradesByPath.set(filePath, upgradeHandler);
                  succeededPaths.add(filePath);
                  const routeModule =
                    filePath === "shared-page.js"
                      ? { getResponseCache: () => undefined }
                      : undefined;
                  return {
                    handler,
                    ...(upgradeHandler ? { upgradeHandler } : {}),
                    ...(routeModule ? { routeModule } : {}),
                  };
                }),
                `import:${filePath}`,
              )
              .finally(() => {
                inFlightByPath.set(filePath, (inFlightByPath.get(filePath) ?? 1) - 1);
              });
          };

          const loader = createHandlerLoader(manifest, loadModule, {
            responseCacheCtor: FakeResponseCache as never,
          });

          const wave = ops.map((op, idx) =>
            s.schedule(Promise.resolve(), `op:${idx}:${op.kind}:${op.id}`).then(async () => {
              try {
                if (op.kind === "load") {
                  const fn = await loader.load(op.id);
                  const fp = manifest.outputs[op.id]!.filePath;
                  expect(fn).toBe(handlersByPath.get(fp));
                } else {
                  const ufn = await loader.loadUpgrade(op.id);
                  const fp = manifest.outputs[op.id]!.filePath;
                  expect(ufn).toBe(upgradesByPath.get(fp));
                }
              } catch (err) {
                expect(err).toBeInstanceOf(Error);
                if (op.id === "unknown") {
                  expect((err as Error).message).toMatch(/Unknown output ID/);
                }
              }
            }),
          );

          await s.waitIdle();
          await Promise.all(wave);

          // Drain all remaining faults and verify NO output is permanently poisoned.
          remainingFails.clear();
          syncThrowPending.clear();
          tlaRejectPending.clear();

          const retryAll = Object.keys(manifest.outputs).map(async (id) => {
            const [h1, h2, u1] = await Promise.all([
              loader.load(id),
              loader.load(id),
              loader.loadUpgrade(id),
            ]);
            const fp = manifest.outputs[id]!.filePath;
            expect(h1).toBe(h2);
            expect(h1).toBe(handlersByPath.get(fp));
            expect(u1).toBe(upgradesByPath.get(fp));
          });
          await s.waitIdle();
          await Promise.all(retryAll);

          // Shared filePath outputs (`page` and `pageRsc`) must resolve to the exact same handler.
          expect(await loader.load("page")).toBe(await loader.load("pageRsc"));
        },
      ),
      { numRuns: 80 },
    );
  }, 15_000);

  it("evicts handlerCache before a sibling loadUpgrade() caller's catch handler immediately retries load()", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.boolean(), async (s, upgradeFirst) => {
        const manifest: PoolManifest = {
          buildId: "b-retry-race",
          poolName: "routes",
          outputs: {
            "/ws": {
              id: "/ws",
              filePath: "ws.js",
              pathname: "/ws",
              type: "APP_ROUTE",
              runtime: "nodejs",
            },
          },
        } as unknown as PoolManifest;

        const goodHandler = () => "ok";
        let attempts = 0;
        const loadModule = () => {
          attempts++;
          const attempt = attempts;
          return s.schedule(
            Promise.resolve().then(() => {
              if (attempt === 1) throw new Error("transient import failure");
              return { handler: goodHandler };
            }),
            `import:attempt${attempt}`,
          );
        };

        const loader = createHandlerLoader(manifest, loadModule);

        let retryResult: unknown;
        let retryError: unknown;

        // Start loadUpgrade() and load() concurrently on the same cold route. When the first
        // import fails transiently, immediately retry loader.load("/ws") inside the rejection
        // handler of loadUpgrade().
        const pUpgrade = upgradeFirst
          ? loader.loadUpgrade("/ws").catch(async () => {
              try {
                retryResult = await loader.load("/ws");
              } catch (err) {
                retryError = err;
              }
            })
          : undefined;

        const pLoad = loader.load("/ws").catch(() => undefined);

        const pUpgradeAfter = !upgradeFirst
          ? loader.loadUpgrade("/ws").catch(async () => {
              try {
                retryResult = await loader.load("/ws");
              } catch (err) {
                retryError = err;
              }
            })
          : undefined;

        await s.waitIdle();
        await Promise.all([pUpgrade, pLoad, pUpgradeAfter]);

        expect(
          retryError,
          "immediate retry of loader.load() after loadUpgrade() failure returned stale rejected handlerCache promise",
        ).toBeUndefined();
        expect(retryResult).toBe(goodHandler);
        expect(attempts).toBe(2);
      }),
      { numRuns: 30 },
    );
  }, 15_000);

  it("retries handler-shape resolution via _ENTRIES without re-importing the module", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 4 }), async (s, concurrency) => {
        delete (globalThis as Record<string, unknown>)._ENTRIES;
        try {
          const manifest: PoolManifest = {
            buildId: "b-entries",
            poolName: "edge",
            outputs: {
              "/api/edge": {
                id: "/api/edge",
                filePath: "edge.js",
                pathname: "/api/edge",
                type: "APP_ROUTE",
                runtime: "edge",
              },
            },
          } as unknown as PoolManifest;

          let importCalls = 0;
          const loadModule = () => {
            importCalls++;
            return s.schedule(Promise.resolve({}), `import:edge:${importCalls}`);
          };

          const loader = createHandlerLoader(manifest, loadModule);

          // First wave: _ENTRIES is not populated yet, so all concurrent loads reject with
          // handler-shape error, while loadModule is invoked exactly once.
          const wave1 = Array.from({ length: concurrency }, (_, i) =>
            s
              .schedule(Promise.resolve(), `wave1:${i}`)
              .then(() => loader.load("/api/edge"))
              .then(
                () => ({ ok: true as const }),
                (e: Error) => ({ ok: false as const, msg: e.message }),
              ),
          );
          await s.waitIdle();
          const results1 = await Promise.all(wave1);
          expect(importCalls).toBe(1);
          for (const r of results1) {
            expect(r.ok).toBe(false);
          }

          // Now _ENTRIES completes initialization: retrying load() must succeed WITHOUT re-importing.
          const edgeFn = () => "edge-ok";
          (globalThis as Record<string, unknown>)._ENTRIES = {
            "middleware_app/api/edge/route": { default: edgeFn },
          };

          const wave2 = Array.from({ length: concurrency }, (_, i) =>
            s.schedule(Promise.resolve(), `wave2:${i}`).then(() => loader.load("/api/edge")),
          );
          await s.waitIdle();
          const results2 = await Promise.all(wave2);
          expect(importCalls).toBe(1);
          for (const fn of results2) {
            expect(fn).toBe(edgeFn);
          }
        } finally {
          delete (globalThis as Record<string, unknown>)._ENTRIES;
        }
      }),
      { numRuns: 30 },
    );
  }, 15_000);
});
