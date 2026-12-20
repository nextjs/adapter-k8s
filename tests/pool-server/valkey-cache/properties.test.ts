import { fc, it } from "@fast-check/vitest";
import { expect, vi } from "vitest";
import { buildSeedSources } from "../../../src/pool-server/valkey-cache/build-seed-index.js";
import { capTags } from "../../../src/pool-server/valkey-cache/incremental-cache-handler.js";
import {
  bufferToStream,
  maxCacheEntryBytes,
} from "../../../src/pool-server/valkey-cache/stream-codec.js";
import {
  chunkManifestTags,
  computeTagUpdate,
  filterManifestTags,
  parseTagState,
  TAG_MANIFEST_EPOCH_FIELD,
} from "../../../src/pool-server/valkey-cache/tag-manifest.js";

const tag = fc.oneof(
  fc.constant(TAG_MANIFEST_EPOCH_FIELD),
  fc.string({ unit: "binary" }),
  fc
    .tuple(fc.constantFrom("_N_T_", "_N_RP_", ""), fc.integer({ min: 245, max: 1025 }))
    .map(([prefix, length]) => prefix + "苹".repeat(length)),
);

it.prop([fc.array(tag)], { examples: [[[TAG_MANIFEST_EPOCH_FIELD]]] })(
  "all stored tags remain addressable by manifest invalidation",
  (input) => {
    const stored = capTags(input);
    expect(filterManifestTags(stored)).toEqual(stored);
    expect(capTags(stored)).toEqual(stored);
  },
);

it.prop([fc.integer({ min: 0, max: 800 }), fc.string()])(
  "manifest batches preserve the first occurrence of every tag across batch boundaries",
  (count, prefix) => {
    const tags = Array.from({ length: count }, (_, i) => prefix + i);
    const batches = chunkManifestTags(filterManifestTags(tags.concat(tags)));
    expect(batches.flat()).toEqual(tags);
    for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(256);
  },
);

it.prop([fc.double({ noNaN: true, noDefaultInfinity: true })], { examples: [[Number.MAX_VALUE]] })(
  "profiled tag watermarks survive a JSON round trip",
  (expire) => {
    const event = computeTagUpdate({ expired: 123 }, 1000, { expire });
    expect(parseTagState(JSON.stringify(event))).toEqual(event);
  },
);

it.prop([fc.double({ noNaN: true, noDefaultInfinity: true })], {
  examples: [[0.5], [Number.MAX_VALUE]],
})("the configured byte cap resolves to a positive safe integer", (limit) => {
  vi.stubEnv("ADAPTER_K8S_MAX_CACHE_ENTRY_BYTES", String(limit));
  try {
    const cap = maxCacheEntryBytes();
    expect(Number.isSafeInteger(cap)).toBe(true);
    expect(cap).toBeGreaterThan(0);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.prop([fc.uint8Array({ minLength: 1 }), fc.nat()])(
  "a reader mutating its chunk cannot modify a subsequent cache hit",
  async (bytes, index) => {
    const buffer = Buffer.from(bytes);
    const reader = bufferToStream(buffer).getReader();
    const first = await reader.read();
    const offset = index % bytes.length;
    first.value![offset] = bytes[offset]! ^ 255;
    const second = await new Response(bufferToStream(buffer)).arrayBuffer();
    expect(new Uint8Array(second)).toEqual(bytes);
  },
);

it.prop([fc.stringMatching(/^[a-z]{1,16}$/), fc.boolean()])(
  "only the output directory identifies an App Router seed, even for nested server/app URLs",
  (slug, reverse) => {
    const pathname = `/server/app/${slug}`;
    const html = { pathname, filePath: `.next/server/app${pathname}.html`, prerender: true };
    const rsc = {
      pathname: `${pathname}.rsc`,
      filePath: `.next/server/app${pathname}.rsc`,
      prerender: true,
    };
    const assets = reverse ? [rsc, html] : [html, rsc];
    expect(buildSeedSources(assets).get(pathname)?.rscPath).toBe(rsc.filePath);
    const pages = { ...html, filePath: `.next/server/pages${pathname}.html` };
    expect(buildSeedSources([pages]).has(pathname)).toBe(false);
  },
);
