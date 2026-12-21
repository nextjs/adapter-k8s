import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createValkeyClient,
  type ValkeyClient,
} from "../../../src/pool-server/valkey-cache/client.js";
import { bufferToStream } from "../../../src/pool-server/valkey-cache/stream-codec.js";
import { ValkeyCacheHandler } from "../../../src/pool-server/valkey-cache/use-cache-handler.js";
import { cacheKeys } from "../../../src/pool-server/valkey-cache/keyspace.js";
import { ValkeyIncrementalCacheHandler } from "../../../src/pool-server/valkey-cache/incremental-cache-handler.js";

// Integration test against a real ephemeral Valkey (Docker). Skipped when Docker is unavailable.

function docker(args: string[]): string {
  return (
    execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) || ""
  ).trim();
}

let dockerAvailable = false;
try {
  docker(["ps"]);
  dockerAvailable = true;
} catch {
  dockerAvailable = false;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A representative APP_PAGE (PPR shell) entry: html + rscData Buffer + tags header + segmentData Map.
function appPageEntry(html: string, tag?: string) {
  return {
    kind: "APP_PAGE",
    html,
    rscData: Buffer.from(`rsc:${html}`),
    status: 200,
    postponed: "postponed-token",
    headers: { "x-next-cache-tags": tag },
    segmentData: new Map([["/_index", Buffer.from(`seg:${html}`)]]),
  } as Record<string, unknown>;
}

describe.skipIf(!dockerAvailable)("ValkeyIncrementalCacheHandler (integration)", () => {
  const containerName = `adapter-k8s-inc-test-${process.pid}`;
  let url = "";
  const clients: ValkeyClient[] = [];
  const newClient = () => {
    const c = createValkeyClient({ url });
    clients.push(c);
    return c;
  };

  beforeAll(async () => {
    docker([
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      "-p",
      "127.0.0.1::6379",
      "valkey/valkey:8-alpine",
    ]);
    const port = Number(
      docker(["port", containerName, "6379/tcp"]).split("\n")[0]!.split(":").pop(),
    );
    url = `redis://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) {
      try {
        if (docker(["exec", containerName, "valkey-cli", "ping"]) === "PONG") break;
      } catch {
        /* not ready */
      }
      await sleep(200);
    }
  }, 60_000);

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.quit().catch(() => undefined)));
    try {
      docker(["rm", "-f", containerName]);
    } catch {
      /* already gone */
    }
  });

  it("does not resurrect a tagged build seed after its invalidation field ages out", async () => {
    const scope = { namespace: "prod", releaseName: "old-seed" };
    const client = newClient();
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const handler = new ValkeyIncrementalCacheHandler({
      client,
      scope,
      buildId: "blue",
      seedBuiltAt: new Date(old).toISOString(),
      seedLookup: async () => ({
        value: appPageEntry("old-seed", "product"),
        tags: ["product"],
        lastModified: Date.now(),
      }),
    });
    const { tagsKey } = cacheKeys("blue", scope);
    await handler.revalidateTag("product", { expire: 0 });
    await client.eval("return redis.call('DEL', KEYS[1], KEYS[2])", 2, tagsKey, tagsKey + ":age");
    expect(await handler.getSeed("/old", { kind: "APP_PAGE" })).toBeNull();
  });

  it("propagates invalidation across rollback and standby without sharing page bodies", async () => {
    const scope = { namespace: "prod", releaseName: "shop" };
    const build = (buildId: string, release = scope) => {
      const options = { client: newClient(), scope: release, buildId };
      return {
        use: new ValkeyCacheHandler(options),
        pages: new ValkeyIncrementalCacheHandler({
          ...options,
          seedLookup: async () => ({
            value: appPageEntry(buildId + "-seed", "product"),
            tags: ["product"],
            lastModified: Date.now() - 1000,
          }),
        }),
      };
    };
    const blue = build("blue");
    const green = build("green");
    const control = build("blue", { ...scope, namespace: "staging" });
    const builds = [
      ["blue", blue],
      ["green", green],
      ["control", control],
    ] as const;
    for (const [name, handler] of builds) {
      await handler.pages.set("/item", appPageEntry(name, "product"), {});
    }
    for (const [name, handler] of builds) {
      expect((await handler.pages.get("/item", {}))?.value).toMatchObject({ html: name });
    }
    const prepared = async () =>
      (await blue.use.prepareForInvocation())(() => blue.use.get("item", []));
    await (
      await blue.use.prepareForInvocation()
    )(() =>
      blue.use.set(
        "item",
        Promise.resolve({
          value: bufferToStream(Buffer.from("blue")),
          tags: ["product"],
          timestamp: Date.now(),
          expire: 300,
          revalidate: 60,
          stale: 300,
        }),
      ),
    );
    expect(await prepared()).toBeDefined();
    expect(await green.use.get("item", [])).toBeUndefined();
    expect(await blue.pages.getSeed("/seed", { kind: "APP_PAGE" })).not.toBeNull();
    await green.pages.revalidateTag("product", { expire: 0 });
    expect(await prepared()).toBeUndefined();
    for (const reader of [blue, build("blue"), green]) {
      expect(await reader.pages.get("/item", { kind: "APP_PAGE" })).toBeNull();
      expect(await reader.pages.getSeed("/seed", { kind: "APP_PAGE" })).toBeNull();
      expect(await reader.use.hasTagUpdates(["product"])).toBe(true);
      expect(await reader.use.hasTagUpdates(["other"])).toBe(false);
    }
    expect((await control.pages.get("/item", {}))?.value).toMatchObject({ html: "control" });
    await green.pages.set("/item", appPageEntry("regenerated", "product"), {});
    expect((await green.pages.get("/item", {}))?.value).toMatchObject({ html: "regenerated" });
    await blue.use.updateTags(["product"]);
    expect(await green.pages.get("/item", { kind: "APP_PAGE" })).toBeNull();
  });

  it("orders release tag events and regenerations even when Valkey TIME never advances", async () => {
    const client = newClient();
    // Freeze only TIME inside the scripts. Keep real Valkey execution, command ordering,
    // serialization, and the read/write paths of both APIs. A sleep could hide this race.
    const run = client.eval.bind(client);
    client.eval = (script, ...args) =>
      run(script.replace("redis.call('TIME')", "{1700000000, 0}"), ...args);
    const now = () => 1_700_000_000_000;
    const scope = { namespace: "prod", releaseName: "ties" };
    const options = { client, scope, now, buildId: "blue" };
    const pages = new ValkeyIncrementalCacheHandler(options);
    const use = new ValkeyCacheHandler(options);
    const peer = new ValkeyCacheHandler({ ...options, buildId: "green" });
    const save = async () => {
      await pages.set("/item", appPageEntry("page", "product"), {});
      await (
        await use.prepareForInvocation()
      )(() =>
        use.set(
          "item",
          Promise.resolve({
            value: bufferToStream(Buffer.from("value")),
            tags: ["product"],
            timestamp: now(),
            expire: 300,
            revalidate: 60,
            stale: 300,
          }),
        ),
      );
    };
    const local = async () => (await use.prepareForInvocation())(() => use.get("item", []));
    await save();
    expect(await local()).toBeDefined();
    await peer.updateTags(["product"]);
    expect(await pages.getStored("/item")).toBeNull();
    expect(await use.get("item", [])).toBeUndefined();
    expect(await local()).toBeUndefined();

    // A replacement committed after the event survives. A second event with exactly
    // the same tag and time must evict even the already-warm local entry.
    await save();
    await peer.updateTags(["unrelated"]);
    expect((await pages.getStored("/item"))?.value).toMatchObject({ html: "page" });
    expect(await use.get("item", [])).toBeDefined();
    expect(await local()).toBeDefined();
    await peer.updateTags(["product"]);
    expect(await local()).toBeUndefined();
    expect(await use.get("item", [])).toBeUndefined();

    // A profile without expiry preserves the previous hard watermark AND its epoch.
    await save();
    await peer.updateTags(["product"], {});
    expect((await pages.getStored("/item"))?.isStale).toBe(true);
    expect((await use.get("item", []))?.revalidate).toBe(-1);
    await save();
    expect((await pages.getStored("/item"))?.isStale).toBeUndefined();
    expect((await use.get("item", []))?.revalidate).toBe(60);
  });

  it("refuses late writes from a render that crossed a release invalidation", async () => {
    const scope = { namespace: "prod", releaseName: "inflight" };
    const opts = { client: newClient(), scope, buildId: "blue" };
    const use = new ValkeyCacheHandler(opts);
    const pages = new ValkeyIncrementalCacheHandler(opts);
    const peer = new ValkeyCacheHandler({ ...opts, client: newClient(), buildId: "green" });
    const held = await use.prepareForInvocation();
    const write = async (html: string) => {
      await pages.set("/item", appPageEntry(html, "product"), {});
      await use.set(
        "item",
        Promise.resolve({
          value: bufferToStream(Buffer.from(html)),
          tags: ["product"],
          timestamp: Date.now(),
          expire: 300,
          revalidate: 60,
          stale: 300,
        }),
      );
    };
    await peer.updateTags(["product"]);
    await held(() => write("late"));
    expect(await pages.getStored("/item")).toBeNull();
    expect(await use.get("item", [])).toBeUndefined();
    await (
      await use.prepareForInvocation()
    )(() => write("fresh"));
    await held(() => write("late"));
    expect((await pages.getStored("/item"))?.value).toMatchObject({ html: "fresh" });
    const item = await use.get("item", []);
    expect(item).toBeDefined();
    expect(await new Response(item!.value).text()).toBe("fresh");
  });

  it("prunes expired release fields without deleting a renewed tag", async () => {
    const client = newClient();
    const scope = { namespace: "prod", releaseName: "prune" };
    const handler = new ValkeyCacheHandler({ client, scope, buildId: "v1" });
    const { tagsKey } = cacheKeys("v1", scope);
    await handler.updateTags(["old", "renewed", "recent"]);
    await client.eval(
      "return redis.call('ZADD', KEYS[1], 1, 'old', 1, 'renewed')",
      1,
      tagsKey + ":age",
    );
    await handler.updateTags(["renewed"]);
    expect(await handler.hasTagUpdates(["old"])).toBe(false);
    expect(await handler.hasTagUpdates(["renewed"])).toBe(true);
    expect(await handler.hasTagUpdates(["recent"])).toBe(true);
    expect(await client.ttl(tagsKey + ":age")).toBeGreaterThan(0);
  });

  it("round-trips an APP_PAGE shell entry, preserving binary members", async () => {
    const h = new ValkeyIncrementalCacheHandler({
      client: newClient(),
      buildId: "b1",
      now: () => 1000,
    });
    await h.set("/shell", appPageEntry("SHELL-A", "prod"), {});
    const got = await h.get("/shell", {});
    expect(got).not.toBeNull();
    const v = got!.value as Record<string, unknown>;
    expect(v.kind).toBe("APP_PAGE");
    expect(v.html).toBe("SHELL-A");
    expect(Buffer.isBuffer(v.rscData)).toBe(true);
    expect((v.rscData as Buffer).toString()).toBe("rsc:SHELL-A");
    expect(v.postponed).toBe("postponed-token");
    expect(v.segmentData instanceof Map).toBe(true);
    expect(((v.segmentData as Map<string, Buffer>).get("/_index") as Buffer).toString()).toBe(
      "seg:SHELL-A",
    );
  });

  it("namespaces by build id", async () => {
    const a = new ValkeyIncrementalCacheHandler({
      client: newClient(),
      buildId: "bA",
      now: () => 1000,
    });
    const b = new ValkeyIncrementalCacheHandler({
      client: newClient(),
      buildId: "bB",
      now: () => 1000,
    });
    await a.set("/p", appPageEntry("A", "t"), {});
    expect(await a.get("/p", {})).not.toBeNull();
    expect(await b.get("/p", {})).toBeNull();
  });

  it("CROSS-REPLICA: revalidateTag on A drops the shell on B (closes the shell gap)", async () => {
    // N78: the manifest is stamped from Valkey's own TIME, so the injected clock tracks the real
    // clock (`Date.now() + offset`) instead of a literal 1970 value that the script would rebase.
    // The offset exercises skew. Both writes use Valkey TIME, so only the delay below puts the
    // invalidation in a later millisecond for Next's strict watermark comparison.
    const offset = { ms: -5000 };
    const clientA = newClient();
    const a = new ValkeyIncrementalCacheHandler({
      client: clientA,
      buildId: "shared",
      now: () => Date.now() + offset.ms,
    });
    const b = new ValkeyIncrementalCacheHandler({
      client: newClient(),
      buildId: "shared",
      now: () => Date.now() + offset.ms,
    });

    await a.set("/page", appPageEntry("v1", "catalog"), {});
    expect(await b.get("/page", {})).not.toBeNull(); // B sees A's shell

    offset.ms = 0;
    await sleep(5);
    await a.revalidateTag("catalog"); // hard revalidate on A, stamped from the server clock
    expect((await clientA.hmget("k8s:shared:tags", "catalog"))[0]).toMatch(/"expired":/);

    // B, reading the shared manifest live, drops the stale shell → Next regenerates.
    offset.ms = 1000;
    expect(await b.get("/page", {})).toBeNull();
  });

  it("orders a regenerated write after the hard invalidation on the Valkey clock", async () => {
    const client = newClient();
    const writer = new ValkeyIncrementalCacheHandler({
      client,
      buildId: "server-order",
      // Reproduce a pod whose wall clock trails Valkey. Before the write was server-stamped, the
      // regenerated value inherited this old timestamp and its first read deleted it again.
      now: () => Date.now() - 5 * 60_000,
    });
    await writer.revalidateTag("_N_T_/page");
    await writer.set("/page", appPageEntry("fresh", "_N_T_/page"), {});

    const reader = new ValkeyIncrementalCacheHandler({
      client: newClient(),
      buildId: "server-order",
      now: () => Date.now(),
    });
    expect(await reader.get("/page", {})).not.toBeNull();
  });

  it("stamps only the top-level timestamp when application data contains the private marker", async () => {
    const client = newClient();
    const h = new ValkeyIncrementalCacheHandler({ client, buildId: "marker-collision" });
    const marker = "__adapter_k8s_valkey_time__";
    await h.set(
      "/page",
      { kind: "PAGES", html: "page", pageData: { lastModified: marker } },
      { revalidate: 60 },
    );

    const raw = await client.get("k8s:marker-collision:inc:/page");
    expect(raw).not.toBeNull();
    const stored = JSON.parse(raw!) as {
      lastModified: number;
      value: { pageData: { lastModified: string } };
    };
    expect(stored.lastModified).toEqual(expect.any(Number));
    expect(stored.value.pageData.lastModified).toBe(marker);
  });

  it("N79: a 300-char IMPLICIT path tag is stored AND can still invalidate the entry", async () => {
    // The end-to-end consequence of the old flat 256-char cap, against real Valkey: the entry was
    // stored with `tags: []` (measured), so `revalidatePath`/`revalidateTag` could never reach it
    // and it lived out the full 30-day DURABLE_TTL_SECONDS. `revalidate: false` here is exactly the
    // shape that gets that retention (a static page / PPR shell).
    const client = newClient();
    const offset = { ms: -5000 };
    const h = new ValkeyIncrementalCacheHandler({
      client,
      buildId: "n79-int",
      now: () => Date.now() + offset.ms,
    });
    // `_N_T_` + a 300-char pathname — the shape `getImplicitTags` produces, and what a 63-char
    // Cyrillic path expands to (348 chars measured) once `encodeCacheTag` percent-encodes it.
    const implicit = `_N_T_/${"a".repeat(299)}`;
    await h.set("/long", appPageEntry("LONG", implicit), { cacheControl: { revalidate: false } });
    const stored = JSON.parse((await client.get("k8s:n79-int:inc:/long"))!) as { tags: string[] };
    expect(stored.tags).toEqual([implicit]);
    expect(await h.get("/long", {})).not.toBeNull();

    offset.ms = 0;
    // Client offset no longer ages the entry. Both Lua scripts use Valkey TIME.
    await sleep(5);
    await h.revalidateTag(implicit); // what revalidatePath ultimately calls
    offset.ms = 1000;
    expect(await h.get("/long", {})).toBeNull();
  });

  it("N79: the private _N_RP_* markers survive an entry with more than 128 tags", async () => {
    const client = newClient();
    const h = new ValkeyIncrementalCacheHandler({
      client,
      buildId: "n79-rp",
      now: () => Date.now(),
    });
    const tags = [...Array.from({ length: 130 }, (_, i) => `t-${i}`), "_N_RP_lang", "_N_RP_region"];
    await h.set("/coarse", appPageEntry("COARSE"), { tags });
    const stored = JSON.parse((await client.get("k8s:n79-rp:inc:/coarse"))!) as { tags: string[] };
    expect(stored.tags).toContain("_N_RP_lang");
    expect(stored.tags).toContain("_N_RP_region");
    // And the freshness HMGET over that whole list still works against a real server.
    expect(await h.get("/coarse", {})).not.toBeNull();
  });

  it("caches a null value (404) as a real entry, not a delete", async () => {
    const h = new ValkeyIncrementalCacheHandler({
      client: newClient(),
      buildId: "nullc",
      now: () => 1000,
    });
    await h.set("/missing", null, {});
    const got = await h.get("/missing", {});
    expect(got).not.toBeNull(); // the negative result IS cached (shared across replicas)
    expect(got!.value).toBeNull();
  });

  it("uses the FETCH value's own revalidate for retention (not the ctx default)", async () => {
    const client = newClient();
    const h = new ValkeyIncrementalCacheHandler({ client, buildId: "fetchttl", now: () => 1000 });
    const fetchEntry = {
      kind: "FETCH",
      data: { headers: {}, body: "x", status: 200, url: "https://e" },
      revalidate: 3600,
      tags: [],
    } as Record<string, unknown>;
    await h.set("/api/f", fetchEntry, {}); // no ctx.revalidate → must read data.revalidate
    const ttl = await client.ttl("k8s:fetchttl:inc:/api/f");
    expect(ttl).toBeGreaterThan(3600); // 3600 + retention margin, not the ~61s ctx fallback
  });

  it("gives a never-revalidate (static) entry a durable TTL, not the ~61s floor", async () => {
    const client = newClient();
    const h = new ValkeyIncrementalCacheHandler({ client, buildId: "durable", now: () => 1000 });
    // No ctx.revalidate / expire, and cacheControl.revalidate:false → "never time-revalidate".
    await h.set("/static", appPageEntry("STATIC", "prod"), { cacheControl: { revalidate: false } });
    const ttl = await client.ttl("k8s:durable:inc:/static");
    expect(ttl).toBeGreaterThan(24 * 60 * 60); // durable (days), not the 61s numeric-revalidate floor
  });

  it("SWR: a stale (profiled) tag keeps serving the entry, signalling background revalidation", async () => {
    // N80: for a route WITH a numeric revalidate window the signal is a real `lastModified` shifted
    // just past that window (→ `isStale = true`, serve stale + revalidate behind the request), not
    // `-1` (→ `isStale = -1`, which response-cache implements as "block on a fresh render").
    // Entry writes and manifest updates use the same server clock. Keep them in distinct
    // milliseconds because Next's predicate is deliberately `staleAt > entryTimestamp`.
    const client = newClient();
    const offset = { ms: 0 };
    const h = new ValkeyIncrementalCacheHandler({
      client,
      buildId: "swr",
      now: () => Date.now() + offset.ms,
    });
    await h.set("/isr", appPageEntry("isr", "news"), {
      cacheControl: { revalidate: 60, expire: 300 },
    });
    await sleep(5);
    await h.revalidateTag("news", { expire: 300 }); // stale=now, expired=now+300s (future)
    // The manifest write is best-effort by design; assert it landed so a swallowed failure can't
    // masquerade as "the entry wasn't stale".
    expect((await client.hmget("k8s:swr:tags", "news"))[0]).toMatch(/"stale":/);
    offset.ms = 2000;
    const now = Date.now() + offset.ms;
    const got = await h.get("/isr", {});
    expect(got).not.toBeNull();
    expect(got!.lastModified).not.toBe(-1);
    expect(60 * 1000 + got!.lastModified!).toBeLessThan(now); // revalidateAfter < now
    expect(300 * 1000 + got!.lastModified!).toBeGreaterThanOrEqual(now); // still inside expire
  });

  it("SWR falls back to -1 for a route with no numeric revalidate (PPR shell / static)", async () => {
    // `calculateRevalidate` returns `false` there, so `revalidateAfter` is `false` and nothing but
    // -1 can force a revalidation — blocking is the only expressible answer (N80).
    const client = newClient();
    const offset = { ms: 0 };
    const h = new ValkeyIncrementalCacheHandler({
      client,
      buildId: "swr-static",
      now: () => Date.now() + offset.ms,
    });
    await h.set("/shell", appPageEntry("shell", "news"), { cacheControl: { revalidate: false } });
    await sleep(5);
    await h.revalidateTag("news", { expire: 300 });
    expect((await client.hmget("k8s:swr-static:tags", "news"))[0]).toMatch(/"stale":/);
    offset.ms = 2000;
    expect((await h.get("/shell", {}))?.lastModified).toBe(-1);
  });
});
