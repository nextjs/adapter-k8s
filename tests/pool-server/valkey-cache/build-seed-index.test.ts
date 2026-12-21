// Unit tests for the build-seed index (see the module header for why it exists — the
// dynamicParams:false invariant 500 measured live on GKE 2026-07-30).
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSeedSources,
  createBuildSeedLookup,
} from "../../../src/pool-server/valkey-cache/build-seed-index.js";

let appRoot: string;

const asset = (over: Record<string, unknown>) => ({
  cacheControl: "public, max-age=0, must-revalidate",
  prerender: true,
  ...over,
});

beforeEach(() => {
  appRoot = mkdtempSync(path.join(os.tmpdir(), "seed-index-"));
});
afterEach(() => {
  rmSync(appRoot, { recursive: true, force: true });
});

function stage(rel: string, content: string | Buffer) {
  const abs = path.join(appRoot, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function writeManifest(assets: unknown[]) {
  stage("config/static-assets.json", JSON.stringify(assets));
}

describe("buildSeedSources", () => {
  it("indexes an app document prerender with its .rsc sibling and tags", () => {
    const sources = buildSeedSources([
      asset({
        pathname: "/blog/tim",
        filePath: ".next/server/app/blog/tim.html",
        headers: { "X-Next-Cache-Tags": ["_N_T_/blog/tim", "_N_T_/blog"], vary: "rsc" },
      }),
      asset({ pathname: "/blog/tim.rsc", filePath: ".next/server/app/blog/tim.rsc" }),
    ] as never);
    const source = sources.get("/blog/tim")!;
    expect(source.rscPath).toBe(".next/server/app/blog/tim.rsc");
    expect(source.tags).toEqual(["_N_T_/blog/tim", "_N_T_/blog"]);
    // The tag transport header must not leak into the served response headers.
    expect(Object.keys(source.headers)).toEqual(["vary"]);
  });

  it("registers the root prerender under both '/' and '/index'", () => {
    const sources = buildSeedSources([
      asset({ pathname: "/", filePath: ".next/server/app/index.html" }),
      asset({ pathname: "/.rsc", filePath: ".next/server/app/index.rsc" }),
    ] as never);
    expect(sources.get("/")).toBeDefined();
    expect(sources.get("/index")).toBe(sources.get("/"));
  });

  it("excludes PPR artifacts — their shells belong to the resume machinery", () => {
    const sources = buildSeedSources([
      asset({ pathname: "/ppr-page", filePath: ".next/server/app/ppr-page.html", ppr: true }),
    ] as never);
    expect(sources.size).toBe(0);
  });

  it("excludes non-prerender and non-app records", () => {
    const sources = buildSeedSources([
      asset({ pathname: "/pages-thing", filePath: ".next/server/pages/pages-thing.html" }),
      asset({ pathname: "/style.css", filePath: ".next/static/style.css", prerender: false }),
    ] as never);
    expect(sources.size).toBe(0);
  });

  it("indexes Next 16.5+ server/route-cache/APP_PAGE entries by exact scoped key without cross-owner collisions", () => {
    const hashA = createHash("sha256").update("/(group-a)/static/page").digest("hex");
    const hashB = createHash("sha256").update("/(group-b)/static/page").digest("hex");
    const keyA = `/route-cache/APP_PAGE/${hashA}/$/static`;
    const keyB = `/route-cache/APP_PAGE/${hashB}/$/static`;

    const sources = buildSeedSources([
      asset({
        pathname: "/static",
        filePath: `.next/server/route-cache/APP_PAGE/${hashA}/$/static.html`,
        headers: { "x-next-cache-tags": "_N_T_/group-a", "x-owner": "a" },
      }),
      asset({
        pathname: "/static.rsc",
        filePath: `.next/server/route-cache/APP_PAGE/${hashA}/$/static.rsc`,
      }),
      asset({
        pathname: "/static.segments/_tree.segment.rsc",
        filePath: `.next/server/route-cache/APP_PAGE/${hashA}/$/static.segments/_tree.segment.rsc`,
      }),
      asset({
        pathname: "/static",
        filePath: `.next/server/route-cache/APP_PAGE/${hashB}/$/static.html`,
        headers: { "x-next-cache-tags": "_N_T_/group-b", "x-owner": "b" },
      }),
      asset({
        pathname: "/static.rsc",
        filePath: `.next/server/route-cache/APP_PAGE/${hashB}/$/static.rsc`,
      }),
      asset({
        pathname: "/ppr-scoped",
        filePath: `.next/server/route-cache/APP_PAGE/${hashA}/$/ppr-scoped.html`,
        ppr: true,
      }),
    ] as never);

    expect(sources.size).toBe(2);
    expect(sources.has("/static")).toBe(false);
    expect(sources.get(keyA)).toEqual({
      htmlPath: `.next/server/route-cache/APP_PAGE/${hashA}/$/static.html`,
      rscPath: `.next/server/route-cache/APP_PAGE/${hashA}/$/static.rsc`,
      status: 200,
      headers: { "x-owner": "a" },
      tags: ["_N_T_/group-a"],
    });
    expect(sources.get(keyB)).toEqual({
      htmlPath: `.next/server/route-cache/APP_PAGE/${hashB}/$/static.html`,
      rscPath: `.next/server/route-cache/APP_PAGE/${hashB}/$/static.rsc`,
      status: 200,
      headers: { "x-owner": "b" },
      tags: ["_N_T_/group-b"],
    });
  });
});

describe("createBuildSeedLookup", () => {
  it.each(["PAGES", "APP_ROUTE", "IMAGE"])(
    "declines a manifest APP_PAGE when reading %s",
    async (kind) => {
      writeManifest([
        asset({ pathname: "/page", filePath: ".next/server/app/page.html" }),
        asset({ pathname: "/page.rsc", filePath: ".next/server/app/page.rsc" }),
      ]);
      stage(".next/server/app/page.html", "document");
      stage(".next/server/app/page.rsc", "flight");
      const lookup = createBuildSeedLookup({ appRoot });
      expect(await lookup("/page", { kind })).toBeNull();
    },
  );

  it("returns an APP_PAGE entry with html, rscData, and the artifact mtime", async () => {
    writeManifest([
      asset({
        pathname: "/blog/tim",
        filePath: ".next/server/app/blog/tim.html",
        headers: { "x-next-cache-tags": "_N_T_/blog/tim" },
        status: 200,
      }),
      asset({ pathname: "/blog/tim.rsc", filePath: ".next/server/app/blog/tim.rsc" }),
    ]);
    stage(".next/server/app/blog/tim.html", "<html>built</html>");
    stage(".next/server/app/blog/tim.rsc", Buffer.from("rsc-payload"));

    const lookup = createBuildSeedLookup({ appRoot });
    const seed = await lookup("/blog/tim");
    expect(seed).not.toBeNull();
    expect(seed!.value.kind).toBe("APP_PAGE");
    expect(seed!.value.html).toContain("built");
    expect(Buffer.isBuffer(seed!.value.rscData)).toBe(true);
    expect(seed!.tags).toEqual(["_N_T_/blog/tim"]);
    expect(seed!.lastModified).toBeGreaterThan(0);
  });

  it("declines a prerender with no .rsc sibling rather than emit a half-usable entry", async () => {
    writeManifest([asset({ pathname: "/no-rsc", filePath: ".next/server/app/no-rsc.html" })]);
    stage(".next/server/app/no-rsc.html", "<html>x</html>");
    const lookup = createBuildSeedLookup({ appRoot });
    expect(await lookup("/no-rsc")).toBeNull();
  });

  it("misses for unknown keys and survives a missing manifest", async () => {
    const lookup = createBuildSeedLookup({ appRoot });
    expect(await lookup("/anything")).toBeNull();
  });
});

describe("filesystem-mirror seeds (PPR shells, segments — sub-shell-generation family)", () => {
  // `next start`'s FileSystemCache serves ROUTE-KEYED fallback shells straight from
  // `.next/server/app/<key>.html` + `.meta` (postponed state, headers, segmentPaths). With a
  // custom handler those keys always missed and PPR routes rendered fully dynamically under
  // the production config — the k3d full-run PPR cluster (sub-shell-generation 6/7 failing:
  // "Root Layout: (runtime)" where "(buildtime)" is expected). Mirror the fs-cache read for
  // keys the static-assets manifest doesn't carry.
  it("serves a route-keyed PPR fallback shell with its postponed state and NO rscData", async () => {
    writeManifest([]);
    stage(".next/server/app/[lang]/[slug].html", "<html>shell</html>");
    stage(
      ".next/server/app/[lang]/[slug].meta",
      JSON.stringify({
        status: 200,
        postponed: "POSTPONED_STATE_TOKEN",
        headers: { "x-next-cache-tags": "_N_T_/layout,_N_T_/[lang]/[slug]/page" },
      }),
    );
    const lookup = createBuildSeedLookup({ appRoot });

    const entry = await lookup("/[lang]/[slug]", { kind: "APP_PAGE", isRoutePPREnabled: true });

    expect(entry).not.toBeNull();
    expect(entry!.value.kind).toBe("APP_PAGE");
    expect(String(entry!.value.html)).toContain("shell");
    expect(entry!.value.postponed).toBe("POSTPONED_STATE_TOKEN");
    // fs-cache reads rscData only when there is no postponed state (file-system-cache.js:167).
    expect(entry!.value.rscData).toBeUndefined();
    expect(entry!.tags).toContain("_N_T_/layout");
  });

  it("collects segmentData from the .segments directory like the fs cache", async () => {
    // Filenames mirror a REAL build artifact (`<key>.segments/_tree.segment.rsc`,
    // nested `<key>.segments/<path>/__PAGE__.segment.rsc` — RSC_SEGMENT_SUFFIX is
    // `.segment.rsc`, NOT `.rsc`). An earlier version of this test staged `.rsc` names
    // copied from the implementation's wrong assumption and masked the bug: every real
    // segment file was silently missed.
    writeManifest([]);
    stage(".next/server/app/[lang]/[slug].html", "<html>shell</html>");
    stage(
      ".next/server/app/[lang]/[slug].meta",
      JSON.stringify({
        status: 200,
        postponed: "P",
        segmentPaths: ["/_tree", "/[lang]/[slug]/__PAGE__"],
      }),
    );
    stage(".next/server/app/[lang]/[slug].segments/_tree.segment.rsc", "tree-segment");
    stage(
      ".next/server/app/[lang]/[slug].segments/[lang]/[slug]/__PAGE__.segment.rsc",
      "page-segment",
    );
    const lookup = createBuildSeedLookup({ appRoot });

    const entry = await lookup("/[lang]/[slug]", { kind: "APP_PAGE", isRoutePPREnabled: true });

    expect(entry).not.toBeNull();
    const segs = entry!.value.segmentData as Map<string, Buffer>;
    expect(segs).toBeInstanceOf(Map);
    expect(String(segs.get("/_tree"))).toBe("tree-segment");
    expect(String(segs.get("/[lang]/[slug]/__PAGE__"))).toBe("page-segment");
    // A segmentPath whose file is absent is skipped (dynamic, no prefetch) — not an error.
    expect(segs.has("/missing")).toBe(false);
  });

  it("DECLINES a fallback read with no postponed state and no .rsc (measured divergence)", async () => {
    // FileSystemCache.get would return the bare fallback HTML here (`!isFallback` gate).
    // We deliberately diverge: serving these entries hands Next's runtime the build's
    // GENERIC fallback shell and param regions render empty — measured A/B on
    // cache-components-prerender-matrix, 3/60 -> 21/60 failing when the fs-cache gate was
    // mirrored faithfully (2026-08-02). Declining makes Next render the document fresh.
    writeManifest([]);
    stage(".next/server/app/[slug].html", "<html>fallback</html>");
    stage(".next/server/app/[slug].meta", JSON.stringify({ status: 200, headers: {} }));
    const lookup = createBuildSeedLookup({ appRoot });

    const entry = await lookup("/[slug]", {
      kind: "APP_PAGE",
      isFallback: true,
      isRoutePPREnabled: true,
    });

    expect(entry).toBeNull();
  });

  it("reads rscData for a non-postponed app page found only on disk", async () => {
    writeManifest([]);
    stage(".next/server/app/plain.html", "<html>plain</html>");
    stage(".next/server/app/plain.meta", JSON.stringify({ status: 200, headers: {} }));
    stage(".next/server/app/plain.rsc", "flight-bytes");
    const lookup = createBuildSeedLookup({ appRoot });

    const entry = await lookup("/plain", { kind: "APP_PAGE" });

    expect(entry).not.toBeNull();
    expect(String(entry!.value.rscData)).toBe("flight-bytes");
  });

  it("declines a non-postponed page whose .rsc is missing (half-usable) and unknown keys", async () => {
    writeManifest([]);
    stage(".next/server/app/broken.html", "<html>x</html>");
    const lookup = createBuildSeedLookup({ appRoot });

    expect(await lookup("/broken", { kind: "APP_PAGE" })).toBeNull();
    expect(await lookup("/nope", { kind: "APP_PAGE" })).toBeNull();
  });

  it("fetch-cache seeds mirror next start's warm-start FETCH reads (rdc revalidation parity)", async () => {
    // next start's FileSystemCache reads `.next/cache/fetch-cache/<key>` for kind FETCH
    // (file-system-cache.ts:146-188) — the BUILD's fetch entries are its warm-start content.
    // Without this mirror, a post-revalidateTag FETCH read is a MISS, and upstream
    // patch-fetch then re-fetches WITH the prerender's abort signal attached (a stale HIT
    // re-fetches signal-DETACHED — patch-fetch.ts:1073-1104, `signal: isStale ? undefined :
    // signal`), so under load the cache-components background revalidation dies with
    // "uncached or runtime data during prerendering" and a profiled revalidateTag serves
    // stale forever (both rdc consistency tests, traced 2026-08-04).
    writeManifest([]);
    const fetchValue = {
      kind: "FETCH",
      data: { headers: {}, body: "YmFrZWQ=", status: 200, url: "https://api.example/random" },
      revalidate: 31536000,
      tags: ["test"],
    };
    stage(".next/cache/fetch-cache/0123abcdef", JSON.stringify(fetchValue));
    const lookup = createBuildSeedLookup({ appRoot });

    const entry = await lookup("0123abcdef", { kind: "FETCH" });

    expect(entry).not.toBeNull();
    expect(entry!.value.kind).toBe("FETCH");
    expect((entry!.value as { data?: { body?: string } }).data?.body).toBe("YmFrZWQ=");
    expect(entry!.tags).toEqual(["test"]);
    expect(entry!.lastModified).toBeGreaterThan(0);
  });

  it("FETCH: declines unsafe keys — the key becomes a filename under .next/cache", async () => {
    writeManifest([]);
    stage("secret-outside-cache", JSON.stringify({ kind: "FETCH", data: {} }));
    const lookup = createBuildSeedLookup({ appRoot });
    expect(await lookup("../../secret-outside-cache", { kind: "FETCH" })).toBeNull();
    expect(await lookup("a/b", { kind: "FETCH" })).toBeNull();
  });

  it("FETCH: misses on absent, malformed, or non-FETCH entries; never falls through to the page mirror", async () => {
    writeManifest([]);
    stage(".next/cache/fetch-cache/badjson", "{not json");
    stage(".next/cache/fetch-cache/wrongkind", JSON.stringify({ kind: "APP_PAGE" }));
    // A page artifact that would satisfy the fs-mirror must NOT answer a FETCH read.
    stage(".next/server/app/collide.html", "<html>page</html>");
    stage(".next/server/app/collide.rsc", "rsc");
    stage(".next/server/app/collide.meta", JSON.stringify({ status: 200, headers: {} }));
    const lookup = createBuildSeedLookup({ appRoot });

    expect(await lookup("absent", { kind: "FETCH" })).toBeNull();
    expect(await lookup("badjson", { kind: "FETCH" })).toBeNull();
    expect(await lookup("wrongkind", { kind: "FETCH" })).toBeNull();
    expect(await lookup("/collide", { kind: "FETCH" })).toBeNull();
  });

  it.each([".next", "custom/dist"])(
    "manifest-based seeds take precedence in %s",
    async (distDir) => {
      writeManifest([
        asset({
          pathname: "/covered",
          filePath: `${distDir}/server/app/covered.html`,
          headers: { "x-next-cache-tags": "manifest-tag" },
        }),
        asset({ pathname: "/covered.rsc", filePath: `${distDir}/server/app/covered.rsc` }),
      ]);
      stage(`${distDir}/server/app/covered.html`, "<html>covered</html>");
      stage(`${distDir}/server/app/covered.rsc`, "rsc");
      stage(
        `${distDir}/server/app/covered.meta`,
        JSON.stringify({ headers: { "x-next-cache-tags": "disk-tag" } }),
      );
      const lookup = createBuildSeedLookup({ appRoot, distDir });

      const entry = await lookup("/covered", { kind: "APP_PAGE" });
      expect(entry!.tags).toContain("manifest-tag");
      expect(entry!.tags).not.toContain("disk-tag");
    },
  );

  it("rejects path-traversal keys in fsMirrorSeed (including .., empty, backslash, null byte, and segmentPaths)", async () => {
    writeManifest([]);
    // Stage a valid-looking HTML+RSC pair OUTSIDE .next/server/app (in .next/server/pages).
    stage(".next/server/pages/secret.html", "<html>secret</html>");
    stage(".next/server/pages/secret.rsc", "rsc-secret");
    stage(".next/server/app/legit.html", "<html>legit</html>");
    stage(".next/server/app/legit.rsc", "rsc-legit");
    stage(
      ".next/server/app/legit.meta",
      JSON.stringify({
        status: 200,
        headers: {},
        segmentPaths: ["/../../pages/secret", "/_tree"],
      }),
    );
    stage(".next/server/app/legit.segments/_tree.segment.rsc", "tree-ok");
    stage(".next/server/pages/secret.segment.rsc", "escaped-seg");

    const lookup = createBuildSeedLookup({ appRoot });
    expect(await lookup("/../pages/secret", { kind: "APP_PAGE" })).toBeNull();
    expect(await lookup("/sub/../../pages/secret", { kind: "APP_PAGE" })).toBeNull();
    expect(await lookup("", { kind: "APP_PAGE" })).toBeNull();
    expect(await lookup("/legit\0.html", { kind: "APP_PAGE" })).toBeNull();
    expect(await lookup("/..\\pages\\secret", { kind: "APP_PAGE" })).toBeNull();

    // Legit page loads its contained segment while skipping the escaping segmentPath.
    const legit = await lookup("/legit", { kind: "APP_PAGE" });
    expect(legit).not.toBeNull();
    const segMap = (legit!.value as { segmentData?: Map<string, Buffer> }).segmentData;
    expect(segMap?.has("/_tree")).toBe(true);
    expect(segMap?.has("/../../pages/secret")).toBe(false);
  });

  it("blocks double-decoded %252e%252e traversal through ValkeyIncrementalCacheHandler.get", async () => {
    const { ValkeyIncrementalCacheHandler } =
      await import("../../../src/pool-server/valkey-cache/incremental-cache-handler.js");
    const { decodeNextPathname } = await import("../../../src/next-runtime/pathname.js");
    writeManifest([]);
    stage(".next/server/pages/secret.html", "<html>secret</html>");
    stage(".next/server/pages/secret.rsc", "rsc-secret");
    stage(
      ".next/server/pages/secret.meta",
      JSON.stringify({ status: 200, postponed: "P", headers: {} }),
    );

    const fakeClient = {
      get: async () => null,
      set: async () => "OK",
      del: async () => 0,
      hmget: async () => [],
      hgetall: async () => ({}),
      hgetallBuffer: async () => ({}),
      hset: async () => 0,
      expire: async () => 1,
      ttl: async () => -2,
      eval: async () => [Date.now(), 0],
      multi: () => ({ exec: async () => [] }),
      quit: async () => {},
    } as never;

    const handler = new ValkeyIncrementalCacheHandler({
      client: fakeClient,
      buildId: "test123",
      seedLookup: createBuildSeedLookup({ appRoot }),
    });

    // Simulate dispatch decoding `/sub/%252e%252e/pages/secret` -> `/sub/%2e%2e/pages/secret`,
    // then Next passing that key into ValkeyIncrementalCacheHandler.get() where
    // canonicalPathCacheKey decodes `%2e%2e` -> `..`.
    const onceDecoded = decodeNextPathname("/sub/%252e%252e/%252e%252e/pages/secret");
    expect(onceDecoded).toBe("/sub/%2e%2e/%2e%2e/pages/secret");
    expect(await handler.get(onceDecoded, { kind: "APP_PAGE" })).toBeNull();
    // Dispatch paths (getPeek / getSeed) also reject traversal and do not double-decode percent keys.
    expect(await handler.getPeek("/sub/../../pages/secret", { kind: "APP_PAGE" })).toBeNull();
    expect(await handler.getSeed("/sub/../../pages/secret", { kind: "APP_PAGE" })).toBeNull();
    expect(await handler.getPeek("/a%20b", { kind: "APP_PAGE" })).toBeNull();
  });
});

describe("Next 16.5+ scoped /route-cache/<kind>/<sha256>/$/<key> seeds", () => {
  const hashOf = (sourceRoute: string) => createHash("sha256").update(sourceRoute).digest("hex");

  const scopedKeyFor = (kind: string, sourceRoute: string, pathname: string) =>
    `/route-cache/${kind}/${hashOf(sourceRoute)}/$/${pathname.replace(/^\/+/, "")}`;

  it("unwraps scoped /$/static via manifest and preserves cacheControl", async () => {
    const key = scopedKeyFor("APP_PAGE", "/static/page", "static");
    writeManifest([
      asset({
        pathname: "/static",
        filePath: ".next/server/app/static.html",
        headers: { "x-next-cache-tags": "_N_T_/static", "content-type": "text/html" },
        status: 200,
      }),
      asset({ pathname: "/static.rsc", filePath: ".next/server/app/static.rsc" }),
    ]);
    stage(".next/server/app/static.html", "<html>static</html>");
    stage(".next/server/app/static.rsc", Buffer.from("static-rsc"));
    stage(
      ".next/server/app/static.meta",
      JSON.stringify({
        status: 200,
        headers: { "x-next-cache-tags": "_N_T_/static" },
        cacheControl: { revalidate: 60, expire: 3600 },
        routeCache: {
          key,
          owner: { kind: "APP_PAGE", sourceRoute: "/static/page" },
          isFallback: false,
        },
      }),
    );

    const lookup = createBuildSeedLookup({ appRoot });
    const entry = await lookup(key, { kind: "APP_PAGE", isFallback: false });

    expect(entry).not.toBeNull();
    expect(entry!.value.kind).toBe("APP_PAGE");
    expect(entry!.value.html).toBe("<html>static</html>");
    expect(Buffer.isBuffer(entry!.value.rscData)).toBe(true);
    expect(String(entry!.value.rscData)).toBe("static-rsc");
    expect(entry!.tags).toEqual(["_N_T_/static"]);
    expect(entry!.lastModified).toBeGreaterThan(0);
    expect(entry!.cacheControl).toEqual({ revalidate: 60, expire: 3600 });
  });

  it("unwraps scoped /$/index against root '/' manifest entry and index.meta", async () => {
    const key = scopedKeyFor("APP_PAGE", "/page", "index");
    writeManifest([
      asset({
        pathname: "/",
        filePath: ".next/server/app/index.html",
        headers: { "x-next-cache-tags": "_N_T_/index" },
      }),
      asset({ pathname: "/.rsc", filePath: ".next/server/app/index.rsc" }),
    ]);
    stage(".next/server/app/index.html", "<html>home</html>");
    stage(".next/server/app/index.rsc", Buffer.from("home-rsc"));
    stage(
      ".next/server/app/index.meta",
      JSON.stringify({
        status: 200,
        headers: { "x-next-cache-tags": "_N_T_/index" },
        cacheControl: { revalidate: false },
        routeCache: {
          key,
          owner: { kind: "APP_PAGE", sourceRoute: "/page" },
          isFallback: false,
        },
      }),
    );

    const lookup = createBuildSeedLookup({ appRoot });
    const entry = await lookup(key, { kind: "APP_PAGE", isFallback: false });

    expect(entry).not.toBeNull();
    expect(entry!.value.html).toBe("<html>home</html>");
    expect(String(entry!.value.rscData)).toBe("home-rsc");
    expect(entry!.tags).toEqual(["_N_T_/index"]);
    expect(entry!.cacheControl).toEqual({ revalidate: false });
  });

  it("unwraps scoped decoded non-ASCII /$/🎉 via fs-mirror and preserves cacheControl", async () => {
    const key = scopedKeyFor("APP_PAGE", "/🎉/page", "🎉");
    writeManifest([]);
    stage(".next/server/app/🎉.html", "<html>party</html>");
    stage(".next/server/app/🎉.rsc", Buffer.from("party-rsc"));
    stage(
      ".next/server/app/🎉.meta",
      JSON.stringify({
        status: 200,
        headers: { "x-next-cache-tags": "_N_T_/%F0%9F%8E%89" },
        cacheControl: { revalidate: 120 },
        routeCache: {
          key,
          owner: { kind: "APP_PAGE", sourceRoute: "/🎉/page" },
          isFallback: false,
        },
      }),
    );

    const lookup = createBuildSeedLookup({ appRoot });
    const entry = await lookup(key, { kind: "APP_PAGE", isFallback: false });

    expect(entry).not.toBeNull();
    expect(entry!.value.html).toBe("<html>party</html>");
    expect(String(entry!.value.rscData)).toBe("party-rsc");
    expect(entry!.tags).toEqual(["_N_T_/%F0%9F%8E%89"]);
    expect(entry!.lastModified).toBeGreaterThan(0);
    expect(entry!.cacheControl).toEqual({ revalidate: 120 });
  });

  it("unwraps scoped PPR fallback /$/[slug]/early-span with segmentData, postponed, and cacheControl", async () => {
    const key = scopedKeyFor("APP_PAGE", "/[slug]/early-span/page", "[slug]/early-span");
    writeManifest([]);
    stage(".next/server/app/[slug]/early-span.html", "<html>ppr-shell</html>");
    stage(
      ".next/server/app/[slug]/early-span.meta",
      JSON.stringify({
        status: 200,
        postponed: "POSTPONED_EARLY_SPAN",
        segmentPaths: ["/_tree", "/[slug]/early-span/__PAGE__"],
        headers: { "x-next-cache-tags": "_N_T_/layout,_N_T_/[slug]/early-span/page" },
        cacheControl: { revalidate: 300, expire: 86400 },
        routeCache: {
          key,
          owner: { kind: "APP_PAGE", sourceRoute: "/[slug]/early-span/page" },
          isFallback: true,
        },
      }),
    );
    stage(".next/server/app/[slug]/early-span.segments/_tree.segment.rsc", "tree-seg");
    stage(
      ".next/server/app/[slug]/early-span.segments/[slug]/early-span/__PAGE__.segment.rsc",
      "page-seg",
    );

    const lookup = createBuildSeedLookup({ appRoot });
    const entry = await lookup(key, {
      kind: "APP_PAGE",
      isFallback: true,
      isRoutePPREnabled: true,
    });

    expect(entry).not.toBeNull();
    expect(entry!.value.kind).toBe("APP_PAGE");
    expect(entry!.value.html).toBe("<html>ppr-shell</html>");
    expect(entry!.value.postponed).toBe("POSTPONED_EARLY_SPAN");
    expect(entry!.value.rscData).toBeUndefined();
    const segs = entry!.value.segmentData as Map<string, Buffer>;
    expect(segs).toBeInstanceOf(Map);
    expect(String(segs.get("/_tree"))).toBe("tree-seg");
    expect(String(segs.get("/[slug]/early-span/__PAGE__"))).toBe("page-seg");
    expect(entry!.tags).toEqual(["_N_T_/layout", "_N_T_/[slug]/early-span/page"]);
    expect(entry!.lastModified).toBeGreaterThan(0);
    expect(entry!.cacheControl).toEqual({ revalidate: 300, expire: 86400 });

    // PPR ordinary response lookups also read postponed fallback shells with isFallback: false.
    const ordinaryPpr = await lookup(key, {
      kind: "APP_PAGE",
      isFallback: false,
      isRoutePPREnabled: true,
    });
    expect(ordinaryPpr).not.toBeNull();
    expect(ordinaryPpr!.value.postponed).toBe("POSTPONED_EARLY_SPAN");
  });

  it("fails closed on mismatched meta.routeCache.key, mismatched owner hash, missing .meta, incompatible isFallback, and path traversal", async () => {
    const ownerAKey = scopedKeyFor("APP_PAGE", "/(group-a)/page", "shared");
    const ownerBKey = scopedKeyFor("APP_PAGE", "/(group-b)/page", "shared");
    writeManifest([
      asset({ pathname: "/shared", filePath: ".next/server/app/shared.html" }),
      asset({ pathname: "/shared.rsc", filePath: ".next/server/app/shared.rsc" }),
      asset({ pathname: "/no-meta", filePath: ".next/server/app/no-meta.html" }),
      asset({ pathname: "/no-meta.rsc", filePath: ".next/server/app/no-meta.rsc" }),
    ]);
    stage(".next/server/app/shared.html", "<html>group-a</html>");
    stage(".next/server/app/shared.rsc", Buffer.from("rsc-a"));
    stage(
      ".next/server/app/shared.meta",
      JSON.stringify({
        status: 200,
        headers: {},
        routeCache: {
          key: ownerAKey,
          owner: { kind: "APP_PAGE", sourceRoute: "/(group-a)/page" },
          isFallback: false,
        },
      }),
    );

    // Artifact without .meta
    stage(".next/server/app/no-meta.html", "<html>no-meta</html>");
    stage(".next/server/app/no-meta.rsc", Buffer.from("rsc-no-meta"));

    // Artifact whose meta.routeCache.owner disagrees with the key hash
    const badOwnerKey = scopedKeyFor("APP_PAGE", "/expected/page", "bad-owner");
    stage(".next/server/app/bad-owner.html", "<html>bad</html>");
    stage(".next/server/app/bad-owner.rsc", Buffer.from("rsc-bad"));
    stage(
      ".next/server/app/bad-owner.meta",
      JSON.stringify({
        status: 200,
        headers: {},
        routeCache: {
          key: badOwnerKey,
          owner: { kind: "APP_PAGE", sourceRoute: "/other/page" },
          isFallback: false,
        },
      }),
    );

    // Secret outside server/app for traversal test
    const traversalKey = `/route-cache/APP_PAGE/${hashOf("/secret/page")}/$/../pages/secret`;
    stage(".next/server/pages/secret.html", "<html>secret</html>");
    stage(".next/server/pages/secret.rsc", Buffer.from("rsc-secret"));
    stage(
      ".next/server/pages/secret.meta",
      JSON.stringify({
        status: 200,
        headers: {},
        routeCache: { key: traversalKey, isFallback: false },
      }),
    );

    const lookup = createBuildSeedLookup({ appRoot });

    // 1. Mismatched route owner key fails closed (must not serve group-a to group-b).
    expect(await lookup(ownerBKey, { kind: "APP_PAGE", isFallback: false })).toBeNull();
    // 2. Missing .meta fails closed even when manifest has the HTML+RSC.
    expect(
      await lookup(scopedKeyFor("APP_PAGE", "/no-meta/page", "no-meta"), {
        kind: "APP_PAGE",
        isFallback: false,
      }),
    ).toBeNull();
    // 3. Mismatched isFallback (without PPR postponed) fails closed.
    expect(await lookup(ownerAKey, { kind: "APP_PAGE", isFallback: true })).toBeNull();
    expect(
      await lookup(ownerAKey, { kind: "APP_PAGE", isFallback: true, isRoutePPREnabled: true }),
    ).toBeNull();
    // 4. Mismatched owner.sourceRoute hash fails closed.
    expect(await lookup(badOwnerKey, { kind: "APP_PAGE", isFallback: false })).toBeNull();
    // 5. Path traversal (.., ., null byte, backslash) fails closed.
    expect(await lookup(traversalKey, { kind: "APP_PAGE", isFallback: false })).toBeNull();
    expect(
      await lookup(`/route-cache/APP_PAGE/${hashOf("/x")}/$/./shared`, {
        kind: "APP_PAGE",
        isFallback: false,
      }),
    ).toBeNull();
    expect(
      await lookup(`/route-cache/APP_PAGE/${hashOf("/x")}/$/shared\0`, {
        kind: "APP_PAGE",
        isFallback: false,
      }),
    ).toBeNull();
    expect(
      await lookup(`/route-cache/APP_PAGE/${hashOf("/x")}/$/..\\pages\\secret`, {
        kind: "APP_PAGE",
        isFallback: false,
      }),
    ).toBeNull();
    // 6. Owner A itself succeeds with matching isFallback: false.
    const valid = await lookup(ownerAKey, { kind: "APP_PAGE", isFallback: false });
    expect(valid).not.toBeNull();
    expect(valid!.value.html).toBe("<html>group-a</html>");
  });

  it("serves primary Next 16.5.1 server/route-cache/APP_PAGE layout via static-assets manifest AND via fsMirrorSeed without manifest", async () => {
    const hash = hashOf("/static/page");
    const key = scopedKeyFor("APP_PAGE", "/static/page", "static");
    const base = `.next/server/route-cache/APP_PAGE/${hash}/$/static`;

    stage(`${base}.html`, "<html>scoped-static</html>");
    stage(`${base}.rsc`, Buffer.from("scoped-static-rsc"));
    stage(
      `${base}.meta`,
      JSON.stringify({
        status: 200,
        headers: { "x-next-cache-tags": "_N_T_/static-disk", "x-from": "meta" },
        cacheControl: { revalidate: 90, expire: 7200 },
        routeCache: {
          key,
          owner: { kind: "APP_PAGE", sourceRoute: "/static/page" },
          isFallback: false,
        },
      }),
    );

    // 1. Without manifest (fsMirrorSeed fallback reads directly from server/route-cache/...)
    const lookupNoManifest = createBuildSeedLookup({ appRoot });
    const fsEntry = await lookupNoManifest(key, { kind: "APP_PAGE", isFallback: false });
    expect(fsEntry).not.toBeNull();
    expect(fsEntry!.value.kind).toBe("APP_PAGE");
    expect(fsEntry!.value.html).toBe("<html>scoped-static</html>");
    expect(String(fsEntry!.value.rscData)).toBe("scoped-static-rsc");
    expect(fsEntry!.tags).toEqual(["_N_T_/static-disk"]);
    expect(fsEntry!.cacheControl).toEqual({ revalidate: 90, expire: 7200 });
    expect(fsEntry!.lastModified).toBeGreaterThan(0);

    // 2. With static-assets.json manifest (buildSeedSources serves scoped entry with manifest tags,
    // stripping content-type so RSC hits keep text/x-component)
    writeManifest([
      asset({
        pathname: "/static",
        filePath: `${base}.html`,
        headers: {
          "x-next-cache-tags": "_N_T_/static-manifest",
          "content-type": "text/html; charset=utf-8",
          "x-custom": "ok",
        },
        status: 200,
      }),
      asset({ pathname: "/static.rsc", filePath: `${base}.rsc` }),
    ]);
    const lookupWithManifest = createBuildSeedLookup({ appRoot });
    const manifestEntry = await lookupWithManifest(key, { kind: "APP_PAGE", isFallback: false });
    expect(manifestEntry).not.toBeNull();
    expect(manifestEntry!.value.kind).toBe("APP_PAGE");
    expect(manifestEntry!.value.html).toBe("<html>scoped-static</html>");
    expect(String(manifestEntry!.value.rscData)).toBe("scoped-static-rsc");
    expect(manifestEntry!.tags).toEqual(["_N_T_/static-manifest"]);
    expect(manifestEntry!.value.headers).toEqual({ "x-custom": "ok" });
    expect(manifestEntry!.cacheControl).toEqual({ revalidate: 90, expire: 7200 });
    expect(manifestEntry!.lastModified).toBeGreaterThan(0);
  });

  it("loads segmentData and strips content-type for fully static Next 16.5+ routes with segmentPaths", async () => {
    const hash = hashOf("/fully-static/page");
    const key = scopedKeyFor("APP_PAGE", "/fully-static/page", "fully-static");
    const base = `.next/server/route-cache/APP_PAGE/${hash}/$/fully-static`;

    stage(`${base}.html`, "<html>fully-static</html>");
    stage(`${base}.rsc`, Buffer.from("fully-static-rsc"));
    stage(
      `${base}.meta`,
      JSON.stringify({
        status: 200,
        segmentPaths: ["/_tree", "/_full"],
        headers: {
          "x-next-cache-tags": "_N_T_/fully-static",
          "content-type": "text/html; charset=utf-8",
          "x-nextjs-stale-time": "300",
        },
        cacheControl: { revalidate: false },
        routeCache: {
          key,
          owner: { kind: "APP_PAGE", sourceRoute: "/fully-static/page" },
          isFallback: false,
        },
      }),
    );
    stage(`${base}.segments/_tree.segment.rsc`, "tree-segment");
    stage(`${base}.segments/_full.segment.rsc`, "full-segment");
    writeManifest([
      asset({
        pathname: "/fully-static",
        filePath: `${base}.html`,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
      asset({ pathname: "/fully-static.rsc", filePath: `${base}.rsc` }),
    ]);

    const lookup = createBuildSeedLookup({ appRoot });
    const entry = await lookup(key, { kind: "APP_PAGE", isFallback: false });
    expect(entry).not.toBeNull();
    expect(entry!.value.html).toBe("<html>fully-static</html>");
    expect(String(entry!.value.rscData)).toBe("fully-static-rsc");
    expect(entry!.value.headers).toEqual({ "x-nextjs-stale-time": "300" });
    const segs = entry!.value.segmentData as Map<string, Buffer>;
    expect(segs).toBeInstanceOf(Map);
    expect(String(segs.get("/_tree"))).toBe("tree-segment");
    expect(String(segs.get("/_full"))).toBe("full-segment");
  });

  it("serves primary Next 16.5.1 PPR fallback layout under server/route-cache/APP_PAGE with postponed and segments", async () => {
    const hash = hashOf("/[slug]/early-span/page");
    const key = scopedKeyFor("APP_PAGE", "/[slug]/early-span/page", "[slug]/early-span");
    const base = `.next/server/route-cache/APP_PAGE/${hash}/$/[slug]/early-span`;

    writeManifest([
      asset({
        pathname: "/[slug]/early-span",
        filePath: `${base}.html`,
        ppr: true,
      }),
    ]);
    stage(`${base}.html`, "<html>scoped-ppr-shell</html>");
    stage(
      `${base}.meta`,
      JSON.stringify({
        status: 200,
        postponed: "POSTPONED_SCOPED_1651",
        segmentPaths: ["/_tree", "/[slug]/early-span/__PAGE__"],
        headers: { "x-next-cache-tags": "_N_T_/layout,_N_T_/[slug]/early-span/page" },
        cacheControl: { revalidate: 300, expire: 86400 },
        routeCache: {
          key,
          owner: { kind: "APP_PAGE", sourceRoute: "/[slug]/early-span/page" },
          isFallback: true,
        },
      }),
    );
    stage(`${base}.segments/_tree.segment.rsc`, "scoped-tree-seg");
    stage(`${base}.segments/[slug]/early-span/__PAGE__.segment.rsc`, "scoped-page-seg");

    const lookup = createBuildSeedLookup({ appRoot });

    // Fallback read (isFallback: true)
    const fallbackEntry = await lookup(key, {
      kind: "APP_PAGE",
      isFallback: true,
      isRoutePPREnabled: true,
    });
    expect(fallbackEntry).not.toBeNull();
    expect(fallbackEntry!.value.kind).toBe("APP_PAGE");
    expect(fallbackEntry!.value.html).toBe("<html>scoped-ppr-shell</html>");
    expect(fallbackEntry!.value.postponed).toBe("POSTPONED_SCOPED_1651");
    expect(fallbackEntry!.value.rscData).toBeUndefined();
    const segs = fallbackEntry!.value.segmentData as Map<string, Buffer>;
    expect(segs).toBeInstanceOf(Map);
    expect(String(segs.get("/_tree"))).toBe("scoped-tree-seg");
    expect(String(segs.get("/[slug]/early-span/__PAGE__"))).toBe("scoped-page-seg");
    expect(fallbackEntry!.tags).toEqual(["_N_T_/layout", "_N_T_/[slug]/early-span/page"]);
    expect(fallbackEntry!.cacheControl).toEqual({ revalidate: 300, expire: 86400 });

    // Ordinary PPR read (isFallback: false, isRoutePPREnabled: true)
    const ordinaryPpr = await lookup(key, {
      kind: "APP_PAGE",
      isFallback: false,
      isRoutePPREnabled: true,
    });
    expect(ordinaryPpr).not.toBeNull();
    expect(ordinaryPpr!.value.html).toBe("<html>scoped-ppr-shell</html>");
    expect(ordinaryPpr!.value.postponed).toBe("POSTPONED_SCOPED_1651");
    expect(ordinaryPpr!.value.rscData).toBeUndefined();
    expect(String((ordinaryPpr!.value.segmentData as Map<string, Buffer>).get("/_tree"))).toBe(
      "scoped-tree-seg",
    );
  });

  it("isolates two route owners sharing /static under server/route-cache/APP_PAGE in both manifest and fsMirrorSeed", async () => {
    const hashA = hashOf("/(group-a)/static/page");
    const hashB = hashOf("/(group-b)/static/page");
    const keyA = scopedKeyFor("APP_PAGE", "/(group-a)/static/page", "static");
    const keyB = scopedKeyFor("APP_PAGE", "/(group-b)/static/page", "static");
    const baseA = `.next/server/route-cache/APP_PAGE/${hashA}/$/static`;
    const baseB = `.next/server/route-cache/APP_PAGE/${hashB}/$/static`;

    stage(`${baseA}.html`, "<html>owner-A</html>");
    stage(`${baseA}.rsc`, Buffer.from("rsc-A"));
    stage(
      `${baseA}.meta`,
      JSON.stringify({
        status: 200,
        headers: { "x-next-cache-tags": "_N_T_/owner-a" },
        routeCache: {
          key: keyA,
          owner: { kind: "APP_PAGE", sourceRoute: "/(group-a)/static/page" },
          isFallback: false,
        },
      }),
    );

    stage(`${baseB}.html`, "<html>owner-B</html>");
    stage(`${baseB}.rsc`, Buffer.from("rsc-B"));
    stage(
      `${baseB}.meta`,
      JSON.stringify({
        status: 200,
        headers: { "x-next-cache-tags": "_N_T_/owner-b" },
        routeCache: {
          key: keyB,
          owner: { kind: "APP_PAGE", sourceRoute: "/(group-b)/static/page" },
          isFallback: false,
        },
      }),
    );

    writeManifest([
      asset({
        pathname: "/static",
        filePath: `${baseA}.html`,
        headers: { "x-next-cache-tags": "_N_T_/owner-a" },
      }),
      asset({ pathname: "/static.rsc", filePath: `${baseA}.rsc` }),
      asset({
        pathname: "/static",
        filePath: `${baseB}.html`,
        headers: { "x-next-cache-tags": "_N_T_/owner-b" },
      }),
      asset({ pathname: "/static.rsc", filePath: `${baseB}.rsc` }),
    ]);

    const lookup = createBuildSeedLookup({ appRoot });
    const entryA = await lookup(keyA, { kind: "APP_PAGE", isFallback: false });
    const entryB = await lookup(keyB, { kind: "APP_PAGE", isFallback: false });

    expect(entryA).not.toBeNull();
    expect(entryA!.value.html).toBe("<html>owner-A</html>");
    expect(String(entryA!.value.rscData)).toBe("rsc-A");
    expect(entryA!.tags).toEqual(["_N_T_/owner-a"]);

    expect(entryB).not.toBeNull();
    expect(entryB!.value.html).toBe("<html>owner-B</html>");
    expect(String(entryB!.value.rscData)).toBe("rsc-B");
    expect(entryB!.tags).toEqual(["_N_T_/owner-b"]);

    // An unscoped lookup for "/static" must not bypass scoped ownership.
    expect(await lookup("/static", { kind: "APP_PAGE" })).toBeNull();
    // A third unknown owner sharing "/static" must fail closed.
    const keyC = scopedKeyFor("APP_PAGE", "/(group-c)/static/page", "static");
    expect(await lookup(keyC, { kind: "APP_PAGE", isFallback: false })).toBeNull();
  });

  it("enforces fail-closed checks on primary server/route-cache/APP_PAGE artifacts (missing .meta, wrong key, wrong owner hash, traversal)", async () => {
    const noMetaHash = hashOf("/no-meta/page");
    const noMetaKey = scopedKeyFor("APP_PAGE", "/no-meta/page", "no-meta");
    const noMetaBase = `.next/server/route-cache/APP_PAGE/${noMetaHash}/$/no-meta`;
    stage(`${noMetaBase}.html`, "<html>no-meta</html>");
    stage(`${noMetaBase}.rsc`, Buffer.from("rsc-no-meta"));

    const wrongKeyHash = hashOf("/wrong-key/page");
    const wrongKey = scopedKeyFor("APP_PAGE", "/wrong-key/page", "wrong-key");
    const wrongKeyBase = `.next/server/route-cache/APP_PAGE/${wrongKeyHash}/$/wrong-key`;
    stage(`${wrongKeyBase}.html`, "<html>wrong-key</html>");
    stage(`${wrongKeyBase}.rsc`, Buffer.from("rsc-wrong-key"));
    stage(
      `${wrongKeyBase}.meta`,
      JSON.stringify({
        status: 200,
        headers: {},
        routeCache: {
          key: scopedKeyFor("APP_PAGE", "/other/page", "wrong-key"),
          owner: { kind: "APP_PAGE", sourceRoute: "/wrong-key/page" },
          isFallback: false,
        },
      }),
    );

    const wrongOwnerHash = hashOf("/expected-owner/page");
    const wrongOwnerKey = scopedKeyFor("APP_PAGE", "/expected-owner/page", "wrong-owner");
    const wrongOwnerBase = `.next/server/route-cache/APP_PAGE/${wrongOwnerHash}/$/wrong-owner`;
    stage(`${wrongOwnerBase}.html`, "<html>wrong-owner</html>");
    stage(`${wrongOwnerBase}.rsc`, Buffer.from("rsc-wrong-owner"));
    stage(
      `${wrongOwnerBase}.meta`,
      JSON.stringify({
        status: 200,
        headers: {},
        routeCache: {
          key: wrongOwnerKey,
          owner: { kind: "APP_PAGE", sourceRoute: "/different-owner/page" },
          isFallback: false,
        },
      }),
    );

    writeManifest([
      asset({ pathname: "/no-meta", filePath: `${noMetaBase}.html` }),
      asset({ pathname: "/no-meta.rsc", filePath: `${noMetaBase}.rsc` }),
      asset({ pathname: "/wrong-key", filePath: `${wrongKeyBase}.html` }),
      asset({ pathname: "/wrong-key.rsc", filePath: `${wrongKeyBase}.rsc` }),
      asset({ pathname: "/wrong-owner", filePath: `${wrongOwnerBase}.html` }),
      asset({ pathname: "/wrong-owner.rsc", filePath: `${wrongOwnerBase}.rsc` }),
    ]);

    const lookup = createBuildSeedLookup({ appRoot });
    expect(await lookup(noMetaKey, { kind: "APP_PAGE", isFallback: false })).toBeNull();
    expect(await lookup(wrongKey, { kind: "APP_PAGE", isFallback: false })).toBeNull();
    expect(await lookup(wrongOwnerKey, { kind: "APP_PAGE", isFallback: false })).toBeNull();
    expect(
      await lookup(`/route-cache/APP_PAGE/${noMetaHash}/$/../../../pages/secret`, {
        kind: "APP_PAGE",
        isFallback: false,
      }),
    ).toBeNull();
  });
});
