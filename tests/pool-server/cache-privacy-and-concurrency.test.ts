// Cache privacy isolation & deterministic concurrent `use cache` read barrier tests:
//  1. Cross-visitor privacy isolation across ValkeyIncrementalCacheHandler, `onCacheEntryV2`
//     persistence (loopback-invoker.ts), and direct stored-entry serve (dispatch.ts):
//     `Set-Cookie` and `Cache-Control: private` / `no-store` responses generated for an
//     authenticated visitor (Alice) must NEVER be persisted to Valkey or replayed to another
//     visitor (Bob / unauthenticated).
//  2. Deterministic Promise-barrier concurrency tests for `ValkeyCacheHandler` (zero `sleep()`):
//     two overlapping `get()` calls for the exact same key — both unprepared direct Valkey reads,
//     prepared cold-front warm reads, and reads gated on an in-flight `set()` — must each
//     receive independent, unlocked, intact `ReadableStream` bodies without tee/locking errors
//     or deadlocks.
import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hasNonSharedCacheHeaders } from "../../src/cache-control.js";
import { createDispatcher } from "../../src/pool-server/dispatch.js";
import type { ResolveResult } from "../../src/pool-server/resolve.js";
import type { ValkeyClient } from "../../src/pool-server/valkey-cache/client.js";
import {
  STORE_INCREMENTAL_ENTRY_SCRIPT,
  ValkeyIncrementalCacheHandler,
} from "../../src/pool-server/valkey-cache/incremental-cache-handler.js";
import type { ValkeyMulti } from "../../src/pool-server/valkey-cache/resp-client.js";
import { bufferToStream } from "../../src/pool-server/valkey-cache/stream-codec.js";
import { TAG_MANIFEST_EPOCH_FIELD } from "../../src/pool-server/valkey-cache/tag-manifest.js";
import type { CacheEntry } from "../../src/pool-server/valkey-cache/types.js";
import {
  STORE_USE_CACHE_ENTRY_SCRIPT,
  ValkeyCacheHandler,
} from "../../src/pool-server/valkey-cache/use-cache-handler.js";
import { READ_VALKEY_TIME_SCRIPT } from "../../src/pool-server/valkey-cache/valkey-clock.js";

type Arg = string | number | Buffer;
type NodeHandler = (req: IncomingMessage, res: ServerResponse, ctx: any) => unknown;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class InMemoryValkeyClient implements ValkeyClient {
  readonly strings = new Map<string, string>();
  readonly hashes = new Map<string, Record<string, Buffer>>();
  readonly tagFields = new Map<string, string>();
  serverNow = 1_700_000_000_000;
  manifestEpoch = 0;

  /** Optional deterministic hook invoked on every `hgetallBuffer(key)` call. */
  onHgetallBuffer?: (key: string) => Promise<void> | void;

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null;
  }

  async set(key: string, value: string | Buffer, ...args: Arg[]): Promise<string | null> {
    if (args.some((arg) => String(arg).toUpperCase() === "NX") && this.strings.has(key)) {
      return null;
    }
    this.strings.set(key, String(value));
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      if (this.strings.delete(key)) removed++;
      if (this.hashes.delete(key)) removed++;
    }
    return removed;
  }

  async expire(): Promise<number> {
    return 1;
  }

  async ttl(): Promise<number> {
    return -1;
  }

  async eval(...args: Arg[]): Promise<unknown> {
    const script = String(args[0]);
    if (script === READ_VALKEY_TIME_SCRIPT) return this.serverNow;

    if (script === STORE_INCREMENTAL_ENTRY_SCRIPT) {
      const key = String(args[2]);
      const numKeys = Number(args[1]);
      const payload = String(args[2 + numKeys]);
      const stamped = payload.replace(
        '{"lastModified":"__adapter_k8s_valkey_time__"',
        `{"lastModified":${this.serverNow}`,
      );
      this.strings.set(key, stamped);
      return 0;
    }

    if (script === STORE_USE_CACHE_ENTRY_SCRIPT) {
      const numKeys = Number(args[1]);
      const entryKey = String(args[2]);
      const versionsKey = String(args[3]);
      const argBase = 2 + numKeys;
      const meta = JSON.parse(String(args[argBase])) as Record<string, unknown>;
      const valueBuf = Buffer.isBuffer(args[argBase + 1])
        ? (args[argBase + 1] as Buffer)
        : Buffer.from(String(args[argBase + 1]));
      const entryTimestamp = Number(args[argBase + 3]);
      const clientNow = Number(args[argBase + 4]);
      const slot = String(args[argBase + 5]);
      const version = String(args[argBase + 6]);
      meta.timestamp = Math.min(this.serverNow, this.serverNow + entryTimestamp - clientNow);
      await this.hset(versionsKey, slot, version);
      await this.hset(entryKey, "m", JSON.stringify(meta), "v", valueBuf);
      return 0;
    }

    return 0;
  }

  async hset(key: string, ...fieldValues: Arg[]): Promise<number> {
    const existing = this.hashes.get(key) ?? {};
    for (let i = 0; i + 1 < fieldValues.length; i += 2) {
      const field = String(fieldValues[i]);
      const val = fieldValues[i + 1]!;
      existing[field] = Buffer.isBuffer(val) ? val : Buffer.from(String(val));
    }
    this.hashes.set(key, existing);
    return fieldValues.length / 2;
  }

  async hmget(key: string, ...fields: string[]): Promise<(string | null)[]> {
    if (fields.length === 1 && fields[0] === TAG_MANIFEST_EPOCH_FIELD) {
      return [String(this.manifestEpoch)];
    }
    const hash = this.hashes.get(key);
    return fields.map((field) => {
      if (hash && hash[field] !== undefined) return hash[field]!.toString("utf8");
      return this.tagFields.get(field) ?? null;
    });
  }

  async hgetallBuffer(key: string): Promise<Record<string, Buffer>> {
    await this.onHgetallBuffer?.(key);
    const entry = this.hashes.get(key);
    if (!entry) return {};
    // Return fresh Buffer copies matching a real RESP socket read.
    const copy: Record<string, Buffer> = {};
    for (const [field, buf] of Object.entries(entry)) {
      copy[field] = Buffer.from(buf);
    }
    return copy;
  }

  multi(): ValkeyMulti {
    throw new Error("multi() unused in this test");
  }

  async quit(): Promise<void> {}
}

function mockReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url,
    method: "GET",
    headers: { host: "app.example.com", ...headers },
    pipe: vi.fn(),
  } as unknown as IncomingMessage;
}

function mockRes(): ServerResponse & {
  _status: number;
  _headers: Record<string, string | string[]>;
  _body: string;
  _ended: boolean;
} {
  const res = {
    _status: 200,
    _headers: {} as Record<string, string | string[]>,
    _body: "",
    _ended: false,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status: number, headers?: Record<string, string | string[]>) {
      res._status = status;
      res.headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          res._headers[k.toLowerCase()] = v;
        }
      }
      return res;
    },
    setHeader(key: string, value: string | string[]) {
      res._headers[key.toLowerCase()] = value;
      return res;
    },
    getHeader(key: string) {
      return res._headers[key.toLowerCase()];
    },
    write(chunk: Buffer | string) {
      res._body += chunk.toString();
      return true;
    },
    end(body?: Buffer | string) {
      if (body) res._body += body.toString();
      res._ended = true;
      res.writableEnded = true;
    },
  };
  return res as unknown as ServerResponse & typeof res;
}

function handlerLoaderFor(pathname: string, handler: NodeHandler) {
  return {
    load: vi.fn().mockResolvedValue(handler),
    has: vi.fn((p: string) => p === pathname),
    get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE", filePath: "x.js" }),
  } as any;
}

function routeResolution(matchedPathname: string, slug: string): ResolveResult {
  return {
    kind: "route",
    pool: "ssr",
    matchedPathname,
    routeMatches: { slug },
    resolvedHeaders: undefined,
  };
}

describe("hasNonSharedCacheHeaders helper", () => {
  it("flags Set-Cookie and Cache-Control private/no-store without false positives", () => {
    expect(hasNonSharedCacheHeaders(undefined)).toBe(false);
    expect(hasNonSharedCacheHeaders({})).toBe(false);
    expect(hasNonSharedCacheHeaders({ "cache-control": "public, s-maxage=60" })).toBe(false);
    expect(hasNonSharedCacheHeaders({ "cache-control": "x-no-store, x-private" })).toBe(false);
    expect(hasNonSharedCacheHeaders({ "set-cookie": [] })).toBe(false);

    expect(hasNonSharedCacheHeaders({ "Set-Cookie": "session=alice; Path=/" })).toBe(true);
    expect(hasNonSharedCacheHeaders({ "set-cookie": ["a=1", "b=2"] })).toBe(true);
    expect(hasNonSharedCacheHeaders({ "Cache-Control": "private, no-store" })).toBe(true);
    expect(hasNonSharedCacheHeaders({ "cache-control": "private, max-age=60" })).toBe(true);
    expect(hasNonSharedCacheHeaders({ "cache-control": 'private="set-cookie", max-age=60' })).toBe(
      true,
    );
    expect(hasNonSharedCacheHeaders({ "cache-control": ["public", "no-store"] })).toBe(true);
    expect(hasNonSharedCacheHeaders({ "CDN-Cache-Control": "private" })).toBe(true);
    expect(hasNonSharedCacheHeaders({ "Surrogate-Control": "no-store" })).toBe(true);
  });
});

describe("cross-visitor cache privacy isolation", () => {
  const FULLY_KEYED = {
    "/[slug]/account": { rootParams: [] as string[], allowQuery: ["nxtPslug"] },
  };

  function wireValkeyPlatformCache(valkey: InMemoryValkeyClient) {
    const incremental = new ValkeyIncrementalCacheHandler({
      client: valkey,
      buildId: "privacy-build",
      now: () => valkey.serverNow,
    });
    const writeSpy = vi.fn(
      async (
        key: string,
        data: Record<string, unknown>,
        ctx?: {
          revalidate?: number | false;
          cacheControl?: { revalidate?: number | false; expire?: number };
          tags?: string[];
        },
      ) => {
        await incremental.set(key, data, ctx);
      },
    );
    return {
      incremental,
      writeSpy,
      platformCache: {
        read: (key: string, ctx?: { kind?: string }) => incremental.getPeek(key, ctx),
        readStored: (key: string, ctx?: { kind?: string; softTags?: string[] }) =>
          incremental.getStored(key, ctx),
        readSeed: (key: string, ctx?: { kind?: string }) => incremental.getSeed(key, ctx),
        write: writeSpy,
      },
    };
  }

  it.each([
    {
      name: "Set-Cookie response header",
      headers: { "Set-Cookie": "session=alice; HttpOnly; Path=/" },
      verifyVisitor1Header: (headers: Record<string, string | string[]>) => {
        expect(headers["set-cookie"]).toEqual(["session=alice; HttpOnly; Path=/"]);
      },
    },
    {
      name: "Cache-Control: private, no-store",
      headers: { "Cache-Control": "private, no-store" },
      verifyVisitor1Header: (headers: Record<string, string | string[]>) => {
        expect(headers["cache-control"]).toBe("private, no-store");
      },
    },
    {
      name: "Cache-Control: private, max-age=60",
      headers: { "cache-control": "private, max-age=60" },
      verifyVisitor1Header: (headers: Record<string, string | string[]>) => {
        expect(headers["cache-control"]).toBe("private, max-age=60");
      },
    },
  ])(
    "never persists or replays an onCacheEntryV2 entry carrying $name from Alice to Bob",
    async ({ headers, verifyVisitor1Header }) => {
      const valkey = new InMemoryValkeyClient();
      const { writeSpy, platformCache } = wireValkeyPlatformCache(valkey);
      let renderCount = 0;

      const handler: NodeHandler = async (req, res, ctx) => {
        renderCount += 1;
        const cookie = String(req.headers.cookie ?? "");
        const auth = String(req.headers.authorization ?? "");
        const isAlice = cookie.includes("session=alice") && auth === "Bearer secret";
        const body = isAlice
          ? "<!DOCTYPE html><main>Alice Private</main>"
          : "<!DOCTYPE html><main>Bob Public</main>";
        const entryHeaders = isAlice
          ? { "content-type": "text/html; charset=utf-8", ...headers }
          : { "content-type": "text/html; charset=utf-8", "cache-control": "public, s-maxage=60" };

        const handled = await ctx?.requestMeta?.onCacheEntryV2?.(
          {
            value: {
              kind: "APP_PAGE",
              status: 200,
              headers: entryHeaders,
              html: {
                isDynamic: false,
                toUnchunkedString: () => body,
              },
            },
            cacheControl: { revalidate: 3600 },
          },
          { url: "https://app.example.com/me/account" },
        );
        if (handled) return;
        res.writeHead(200, entryHeaders);
        res.end(body);
      };

      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/[slug]/account", handler),
        poolName: "ssr",
        buildId: "privacy-build",
        staticAssets: [],
        pprCapableRoutes: FULLY_KEYED,
        incrementalCacheShared: true,
        platformCache,
      });

      // Request 1 (Alice, authenticated with Cookie + Authorization):
      const aliceRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/me/account", {
          cookie: "session=alice",
          authorization: "Bearer secret",
        }),
        aliceRes,
        routeResolution("/[slug]/account", "me"),
      );
      expect(aliceRes._status).toBe(200);
      expect(aliceRes._body).toBe("<!DOCTYPE html><main>Alice Private</main>");
      verifyVisitor1Header(aliceRes._headers);
      // Must NEVER have persisted Alice's private / Set-Cookie entry into Valkey.
      expect(writeSpy).not.toHaveBeenCalled();
      expect(valkey.strings.size).toBe(0);

      // Request 2 (Bob / unauthenticated): must render fresh and NEVER receive Alice's HTML or cookie.
      const bobRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/me/account"),
        bobRes,
        routeResolution("/[slug]/account", "me"),
      );
      expect(renderCount).toBe(2);
      expect(bobRes._status).toBe(200);
      expect(bobRes._body).toBe("<!DOCTYPE html><main>Bob Public</main>");
      expect(bobRes._body).not.toContain("Alice");
      expect(bobRes._headers["set-cookie"]).toBeUndefined();
    },
  );

  it("refuses to direct-serve a pre-existing Valkey entry tainted with Set-Cookie or Cache-Control: private", async () => {
    for (const taintedHeaders of [
      { "Set-Cookie": "session=alice; Path=/" },
      { "Cache-Control": "private, no-store" },
    ]) {
      const poisonedEntry = {
        lastModified: Date.now(),
        value: {
          kind: "APP_PAGE",
          status: 200,
          html: "<!DOCTYPE html><main>LEAKED-ALICE</main>",
          headers: taintedHeaders,
        },
      };

      let handlerInvocations = 0;
      const handler: NodeHandler = (_req, res) => {
        handlerInvocations += 1;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!DOCTYPE html><main>FRESH-BOB</main>");
      };

      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/[slug]/account", handler),
        poolName: "ssr",
        buildId: "privacy-build",
        staticAssets: [],
        pprCapableRoutes: FULLY_KEYED,
        incrementalCacheShared: true,
        platformCache: {
          read: vi.fn(async () => poisonedEntry),
          readStored: vi.fn(async () => poisonedEntry),
          readSeed: vi.fn(async () => null),
          write: vi.fn(async () => undefined),
        },
      });

      const bobRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/me/account"),
        bobRes,
        routeResolution("/[slug]/account", "me"),
      );

      expect(handlerInvocations).toBe(1);
      expect(bobRes._body).toBe("<!DOCTYPE html><main>FRESH-BOB</main>");
      expect(bobRes._body).not.toContain("LEAKED-ALICE");
      expect(bobRes._headers["set-cookie"]).toBeUndefined();
    }
  });

  it("never persists a postponed PPR shell carrying Set-Cookie and never injects a tainted stored PPR shell", async () => {
    const valkey = new InMemoryValkeyClient();
    const { writeSpy, platformCache } = wireValkeyPlatformCache(valkey);

    const handler: NodeHandler = async (req, res, ctx) => {
      if (req.headers["next-resume"] === "1" && req.method === "POST") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<resumed>");
        return;
      }
      const handled = await ctx?.requestMeta?.onCacheEntryV2?.(
        {
          value: {
            kind: "APP_PAGE",
            postponed: "SECRET-STATE",
            status: 200,
            headers: { "Set-Cookie": "session=alice; HttpOnly" },
            html: {
              isDynamic: false,
              toUnchunkedString: () => "<!DOCTYPE html><shell>Alice</shell>",
            },
          },
          cacheControl: { revalidate: 3600 },
        },
        { url: "https://app.example.com/me/account" },
      );
      expect(handled).toBe(false);
      res.writeHead(200, {
        "content-type": "text/html",
        "x-nextjs-postponed": "1",
        "set-cookie": "session=alice; HttpOnly",
      });
      res.end("<!DOCTYPE html><shell>Alice</shell>");
    };

    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/[slug]/account", handler),
      poolName: "ssr",
      buildId: "privacy-build",
      staticAssets: [],
      pprCapableRoutes: FULLY_KEYED,
      incrementalCacheShared: true,
      platformCache,
    });

    const res1 = mockRes();
    await dispatcher.dispatch(
      mockReq("/me/account", { cookie: "session=alice", authorization: "Bearer secret" }),
      res1,
      routeResolution("/[slug]/account", "me"),
    );
    expect(res1._status).toBe(200);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(valkey.strings.size).toBe(0);
  });

  it("blocks private/no-store/Set-Cookie HTTP responses in ValkeyIncrementalCacheHandler.set while allowing public and FETCH entries", async () => {
    const valkey = new InMemoryValkeyClient();
    const handler = new ValkeyIncrementalCacheHandler({
      client: valkey,
      buildId: "privacy-build",
      now: () => valkey.serverNow,
    });

    // Private / Set-Cookie page & route entries must be dropped before hitting Valkey.
    await handler.set("/cookie-page", {
      kind: "APP_PAGE",
      html: "<html>alice</html>",
      headers: { "Set-Cookie": "sid=alice; HttpOnly" },
    });
    await handler.set("/private-page", {
      kind: "PAGES",
      html: "<html>private</html>",
      headers: { "Cache-Control": "private, no-store" },
    });
    await handler.set("/private-route", {
      kind: "APP_ROUTE",
      body: Buffer.from("secret"),
      headers: { "cache-control": "private, max-age=30" },
    });
    expect(valkey.strings.size).toBe(0);
    expect(await handler.get("/cookie-page")).toBeNull();
    expect(await handler.get("/private-page")).toBeNull();
    expect(await handler.get("/private-route")).toBeNull();

    // Public APP_PAGE entry still persists and reads back cleanly.
    await handler.set(
      "/public-page",
      {
        kind: "APP_PAGE",
        html: "<html>public</html>",
        headers: { "cache-control": "public, s-maxage=60" },
      },
      { revalidate: 60 },
    );
    const publicHit = await handler.get("/public-page");
    expect((publicHit?.value as { html?: string })?.html).toBe("<html>public</html>");

    // Explicit upstream `fetch()` cache entry (`kind: "FETCH"`) still persists normally.
    await handler.set(
      "fetch-hash-key",
      {
        kind: "FETCH",
        data: {
          headers: { "cache-control": "private" },
          body: Buffer.from("upstream-data").toString("base64"),
          status: 200,
          url: "https://api.example.com/data",
        },
        revalidate: 60,
      },
      { revalidate: 60 },
    );
    const fetchHit = await handler.get("fetch-hash-key", { kind: "FETCH" });
    expect(fetchHit?.value).toBeTruthy();
  });
});

async function drainReadableStreamInterleaved(
  streamA: ReadableStream<Uint8Array>,
  streamB: ReadableStream<Uint8Array>,
): Promise<[Buffer, Buffer]> {
  const readerA = streamA.getReader();
  const readerB = streamB.getReader();
  const chunksA: Buffer[] = [];
  const chunksB: Buffer[] = [];
  let doneA = false;
  let doneB = false;
  try {
    while (!doneA || !doneB) {
      if (!doneA) {
        const resA = await readerA.read();
        if (resA.done) doneA = true;
        else if (resA.value) chunksA.push(Buffer.from(resA.value));
      }
      if (!doneB) {
        const resB = await readerB.read();
        if (resB.done) doneB = true;
        else if (resB.value) chunksB.push(Buffer.from(resB.value));
      }
    }
  } finally {
    readerA.releaseLock();
    readerB.releaseLock();
  }
  return [Buffer.concat(chunksA), Buffer.concat(chunksB)];
}

describe("deterministic concurrent `use cache` read barrier", () => {
  const PAYLOAD = Buffer.from("use-cache-entry-payload-".repeat(2048), "utf8");

  function makeEntry(timestamp: number): CacheEntry {
    return {
      value: bufferToStream(PAYLOAD),
      tags: ["shared-tag"],
      stale: 60,
      timestamp,
      expire: 3600,
      revalidate: 300,
    };
  }

  it("delivers independent intact ReadableStreams when two unprepared get() calls overlap on a barrier", async () => {
    const valkey = new InMemoryValkeyClient();
    const handler = new ValkeyCacheHandler({
      client: valkey,
      buildId: "concurrency-build",
      now: () => valkey.serverNow,
    });

    await handler.set("shared-key", Promise.resolve(makeEntry(valkey.serverNow)));

    // Deterministic barrier: hold Request 1 inside `hgetallBuffer` until Request 2 enters
    // `hgetallBuffer` for the exact same Valkey key, then release both together (zero sleep!).
    const firstEntered = deferred<string>();
    const secondEntered = deferred<string>();
    const releaseBoth = deferred<void>();
    let inFlight = 0;

    valkey.onHgetallBuffer = async (key) => {
      inFlight += 1;
      if (inFlight === 1) firstEntered.resolve(key);
      else if (inFlight === 2) secondEntered.resolve(key);
      await releaseBoth.promise;
    };

    const req1 = handler.get("shared-key", []);
    const key1 = await firstEntered.promise;

    const req2 = handler.get("shared-key", []);
    const key2 = await secondEntered.promise;

    expect(key2).toBe(key1);
    expect(inFlight).toBe(2);

    releaseBoth.resolve();
    const [entry1, entry2] = await Promise.all([req1, req2]);

    expect(entry1).toBeDefined();
    expect(entry2).toBeDefined();
    expect(entry1!.value).not.toBe(entry2!.value);
    expect(entry1!.value.locked).toBe(false);
    expect(entry2!.value.locked).toBe(false);

    // Read both streams interleaved to prove zero cross-request locking or tee corruption.
    const [body1, body2] = await drainReadableStreamInterleaved(entry1!.value, entry2!.value);
    expect(body1.equals(PAYLOAD)).toBe(true);
    expect(body2.equals(PAYLOAD)).toBe(true);
  });

  it("delivers independent intact ReadableStreams when two prepared non-staged requests share a cold-front warm", async () => {
    const valkey = new InMemoryValkeyClient();
    const writer = new ValkeyCacheHandler({
      client: valkey,
      buildId: "concurrency-build",
      now: () => valkey.serverNow,
    });
    await writer.set("shared-cold-key", Promise.resolve(makeEntry(valkey.serverNow)));

    // Second replica starts with a cold local front and non-staged rendering.
    const reader = new ValkeyCacheHandler({
      client: valkey,
      buildId: "concurrency-build",
      now: () => valkey.serverNow,
      isStagedRender: () => false,
    });
    const run1 = await reader.prepareForInvocation();
    const run2 = await reader.prepareForInvocation();

    const warmStarted = deferred<void>();
    const releaseWarm = deferred<void>();
    let hgetallCalls = 0;
    valkey.onHgetallBuffer = async () => {
      hgetallCalls += 1;
      warmStarted.resolve();
      await releaseWarm.promise;
    };

    let req2SettledEarly = false;
    const req1 = run1(() => reader.get("shared-cold-key", ["_N_T_/shared"]));
    await warmStarted.promise;

    const req2 = run2(() => reader.get("shared-cold-key", ["_N_T_/shared"])).then((result) => {
      req2SettledEarly = true;
      return result;
    });

    // Yield microtasks so req2 enters `warmLocalEntry` and attaches to req1's in-flight warm.
    await Promise.resolve();
    await Promise.resolve();
    expect(req2SettledEarly).toBe(false);
    expect(hgetallCalls).toBe(1);

    releaseWarm.resolve();
    const [entry1, entry2] = await Promise.all([req1, req2]);

    expect(entry1).toBeDefined();
    expect(entry2).toBeDefined();
    expect(entry1!.value).not.toBe(entry2!.value);
    expect(entry1!.value.locked).toBe(false);
    expect(entry2!.value.locked).toBe(false);

    const [body1, body2] = await drainReadableStreamInterleaved(entry1!.value, entry2!.value);
    expect(body1.equals(PAYLOAD)).toBe(true);
    expect(body2.equals(PAYLOAD)).toBe(true);
  });

  it("wakes concurrent get() callers waiting on an in-flight set() with independent ReadableStreams", async () => {
    const valkey = new InMemoryValkeyClient();
    const handler = new ValkeyCacheHandler({
      client: valkey,
      buildId: "concurrency-build",
      now: () => valkey.serverNow,
    });

    const entryGate = deferred<CacheEntry>();
    const setPromise = handler.set("pending-key", entryGate.promise);

    let settledBeforeRelease = false;
    const req1 = handler.get("pending-key", []).then((res) => {
      settledBeforeRelease = true;
      return res;
    });
    const req2 = handler.get("pending-key", []).then((res) => {
      settledBeforeRelease = true;
      return res;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(settledBeforeRelease).toBe(false);

    entryGate.resolve(makeEntry(valkey.serverNow));
    await setPromise;

    const [entry1, entry2] = await Promise.all([req1, req2]);
    expect(entry1).toBeDefined();
    expect(entry2).toBeDefined();
    expect(entry1!.value).not.toBe(entry2!.value);

    const [body1, body2] = await drainReadableStreamInterleaved(entry1!.value, entry2!.value);
    expect(body1.equals(PAYLOAD)).toBe(true);
    expect(body2.equals(PAYLOAD)).toBe(true);
  });
});
