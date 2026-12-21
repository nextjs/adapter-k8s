import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  __etagHashStatsForTests,
  __resetEtagCacheForTests,
  ifNoneMatchMatches,
  staticAssetEtag,
  readSmallAsset,
  getCachedStaticAssetEtag,
  STATIC_STREAM_THRESHOLD_BYTES,
  staticAssetEtagForFileAsync,
} from "../../src/pool-server/http-cache.js";

let tempDir: string | undefined;
afterEach(() => {
  __resetEtagCacheForTests();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe("static asset HTTP validators", () => {
  it("uses stable content identity rather than replica-local file metadata", () => {
    expect(staticAssetEtag(Buffer.from("same bytes"))).toBe(
      staticAssetEtag(Buffer.from("same bytes")),
    );
    expect(staticAssetEtag(Buffer.from("same bytes"))).not.toBe(
      staticAssetEtag(Buffer.from("different bytes")),
    );
  });

  it('emits weak W/"..." content-derived validators matching both weak and strong If-None-Match', () => {
    const etag = staticAssetEtag(Buffer.from("worker"));
    expect(etag).toMatch(/^W\/"[^"]+"$/);
    const strong = etag.replace(/^W\//, "");
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
    expect(ifNoneMatchMatches(strong, etag)).toBe(true);
    expect(ifNoneMatchMatches(`"other", ${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches(`"other", ${strong}`, etag)).toBe(true);
    expect(ifNoneMatchMatches("*", etag)).toBe(true);
    expect(ifNoneMatchMatches('"other"', etag)).toBe(false);
  });
});

describe("staticAssetEtagForFileAsync", () => {
  it("computes the same weak validator through a bounded file stream", async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "stream-etag-"));
    const filePath = path.join(tempDir, "asset.bin");
    const content = Buffer.alloc(1024 * 1024 + 1, 0x5a);
    writeFileSync(filePath, content);
    const stat = statSync(filePath);
    const computed = await staticAssetEtagForFileAsync(filePath, stat);
    expect(computed).toMatch(/^W\/"[^"]+"$/);
    expect(computed).toBe(staticAssetEtag(content));
    // A second call is served from the stable per-file cache.
    await expect(staticAssetEtagForFileAsync(filePath, stat)).resolves.toBe(
      staticAssetEtag(content),
    );
  });

  it("bounds concurrent distinct cold hashes and sheds excess validator work", async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "stream-etag-fanout-"));
    const { maxActive, maxPending } = __etagHashStatsForTests();
    const calls = Array.from({ length: maxPending + 1 }, (_, index) => {
      const filePath = path.join(tempDir!, `asset-${index}.bin`);
      writeFileSync(filePath, String(index));
      return staticAssetEtagForFileAsync(filePath, statSync(filePath));
    });
    const during = __etagHashStatsForTests();
    expect(during.active).toBe(maxActive);
    expect(during.pending).toBe(maxPending);
    expect(during.queued).toBe(maxPending - maxActive);

    const results = await Promise.all(calls);
    expect(results.filter((etag) => etag === null)).toHaveLength(1);
    expect(results.filter((etag) => etag !== null)).toHaveLength(maxPending);
    expect(__etagHashStatsForTests()).toMatchObject({ active: 0, queued: 0, pending: 0 });
  });
});

describe("small disk reads", () => {
  it("shares the inclusive threshold read, retaining only its ETag after completion", async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "small-asset-"));
    const file = path.join(tempDir, "chunk.js");
    const content = Buffer.alloc(STATIC_STREAM_THRESHOLD_BYTES, 3);
    writeFileSync(file, content);
    const stat = statSync(file);
    const first = readSmallAsset(file, stat);
    expect(first).toBeDefined();
    expect(readSmallAsset(file, stat)).toBe(first);
    expect((await first)!.equals(content)).toBe(true);
    expect(getCachedStaticAssetEtag(file, stat)).toBe(staticAssetEtag(content));
    expect(readSmallAsset(file, { size: stat.size + 1, mtimeMs: stat.mtimeMs })).toBeUndefined();
    rmSync(file);
    await expect(readSmallAsset(file, stat)).rejects.toMatchObject({ code: "ENOENT" });
    writeFileSync(file, content);
    expect((await readSmallAsset(file, stat))!.equals(content)).toBe(true);
  });

  it("sheds distinct reads to streaming while still joining an admitted file", async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "small-fanout-"));
    const files = Array.from({ length: 5 }, (_, i) => path.join(tempDir!, String(i)));
    for (const f of files) writeFileSync(f, "x");
    const reads = files.map((f) => readSmallAsset(f, statSync(f)));
    expect(reads.filter(Boolean)).toHaveLength(4);
    expect(readSmallAsset(files[0]!, statSync(files[0]!))).toBe(reads[0]);
    await Promise.all(reads);
    expect((await readSmallAsset(files[4]!, statSync(files[4]!)))?.toString()).toBe("x");
  });
});
