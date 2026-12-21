import { pagesDataRequestPathnameToPagePath } from "../src/pool-server/loopback-invoker.js";
import { encodeGatewayPath } from "../src/emit/templates/gateway.js";
import { ifNoneMatchMatches, staticAssetEtag } from "../src/pool-server/http-cache.js";
import { runBounded } from "../src/pool-image-layout.js";
import { computeTagUpdate, evaluateEntry } from "../src/pool-server/valkey-cache/tag-manifest.js";
import { it } from "@fast-check/vitest";
import fc from "fast-check";
import { expect } from "vitest";
import { parseCacheControlDirectives } from "../src/cache-control.js";
import { gkeVersionAtLeast } from "../src/cli/gke-version.js";
import {
  assertSafeImageReference,
  gcpCertMapEntryName,
  gcpDnsAuthorizationName,
  sanitizeK8sName,
} from "../src/emit/templates/utils.js";
import { drainEntryValue } from "../src/pool-server/valkey-cache/stream-codec.js";
import { buildQueryString, queryFromUrl } from "../src/routing-common.js";

const text = fc.string({ unit: "binary", maxLength: 32 });
it.prop([fc.array(fc.tuple(fc.oneof(text, fc.constant("q")), text))])(
  "routing preserves each query key's ordered values through serialization",
  (pairs) => {
    const url = new URL("https://example.org/");
    url.search = new URLSearchParams(pairs).toString();
    const restored = new URLSearchParams(buildQueryString(queryFromUrl(url)));
    expect(restored.size).toBe(pairs.length);
    for (const key of new Set(url.searchParams.keys())) {
      expect(restored.getAll(key)).toEqual(url.searchParams.getAll(key));
    }
  },
);

it.prop([fc.array(fc.constantFrom(",", '"', "\\", " ", "=", "a"))])(
  "quoted Cache-Control extensions round-trip beside a second directive",
  (chars) => {
    const value = chars.join("");
    expect(parseCacheControlDirectives("X-Test=" + JSON.stringify(value) + ", public")).toEqual([
      { name: "x-test", value },
      { name: "public", value: null },
    ]);
  },
);

it.prop([fc.string({ minLength: 0, maxLength: 128 }), fc.constantFrom("", "-hpa", "-hcp")])(
  "Kubernetes labels reserve room for the full resource suffix",
  (name, suffix) => {
    const label = sanitizeK8sName(name, suffix);
    expect(label).toMatch(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
    expect(label.endsWith(suffix)).toBe(true);
    expect(sanitizeK8sName(label)).toBe(label);
  },
);

it.prop([fc.nat(50), fc.integer({ min: 1, max: 8 }), fc.scheduler()])(
  "pool image work runs exactly once per input within the concurrency limit",
  async (count, limit, scheduler) => {
    const indices = Array.from({ length: count }, (_, i) => i);
    const done: number[] = [];
    let active = 0;
    await scheduler.waitFor(
      runBounded(indices, limit, async (i) => {
        expect(++active).toBeLessThanOrEqual(limit);
        await scheduler.schedule(Promise.resolve(i));
        done.push(i);
        active--;
      }),
    );
    expect(done.sort((a, b) => a - b)).toEqual(indices);
  },
);

it.prop([text, fc.integer({ min: 1, max: 600 }), fc.constantFrom(-1, 0, 1)])(
  "profiled tag invalidation transitions from stale to expired at its deadline",
  (tag, expire, offset) => {
    const entry = { timestamp: 1000, expire: 3600, revalidate: 1800, tags: [tag] };
    const manifest = new Map([[tag, computeTagUpdate(undefined, 2000, { expire })]]);
    const now = 2000 + expire * 1000 + offset;
    expect(evaluateEntry(entry, manifest, now).state).toBe(offset < 0 ? "stale" : "expired");
  },
);

const label = fc.stringMatching(/^[a-z]{1,6}$/);
for (const name of [gcpDnsAuthorizationName, gcpCertMapEntryName]) {
  it.prop([label, label])(
    `${name.name} distinguishes hosts with different label boundaries`,
    (a, b) => {
      expect(name("app", `${a}.${b}.example.org`)).not.toBe(name("app", `${a}-${b}.example.org`));
    },
  );
}

it.prop([fc.bigInt({ min: 1n << 53n, max: 1n << 60n })], { examples: [[1n << 53n]] })(
  "GKE version comparison never accepts a build below the floor",
  (build) => {
    const result = gkeVersionAtLeast(`1.35.2-gke.${build}`, `1.35.2-gke.${build + 1n}`);
    expect(result).not.toBe(true);
  },
);

it.prop(
  [
    fc.array(fc.uint8Array({ minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 10 }),
    fc.integer({ min: 1, max: 12 }),
  ],
  { examples: [[[Uint8Array.of(0, 0), Uint8Array.of(0)], 1]] },
)(
  "cache drains finish independently of the response reader and preserve every chunk",
  async (chunks, cap) => {
    let index = 0;
    const entry = {
      value: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index === chunks.length) controller.close();
          else controller.enqueue(chunks[index++]!);
        },
      }),
      tags: [],
      stale: 300,
      timestamp: 1000,
      expire: 300,
      revalidate: 60,
    };
    const body = Buffer.concat(chunks);
    const drain = drainEntryValue(entry, cap);
    // A synchronous source can drain in microtasks. Always release the other
    // tee branch, even when cancellation waits for the response to be read.
    const result = await Promise.race([
      drain,
      new Promise<"pending">((resolve) => setImmediate(resolve, "pending")),
    ]);
    const response = await new Response(entry.value).arrayBuffer();
    await drain;
    expect(Buffer.from(response)).toEqual(body);
    expect(result).toEqual(body.length > cap ? null : body);
  },
);

it.prop([fc.constantFrom(".", "-"), label])(
  "direct Deployment image references reject the same invalid tag prefixes as the build",
  (prefix, suffix) => {
    expect(() => assertSafeImageReference(`example.org/app:${prefix}${suffix}`)).toThrow(
      /Invalid image reference/,
    );
  },
);

it.prop([
  fc
    .array(fc.stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 5 })
    .filter((segments) => segments[0] !== "fr"),
  fc.boolean(),
])("Pages data protocol paths recover the public page path", (segments, localized) => {
  const page = segments.join("/");
  const dataPath = `/_next/data/build/${localized ? "fr/" : ""}${page}.json`;
  expect(pagesDataRequestPathnameToPagePath(dataPath, ["fr"])).toBe(`/${page}`);
});

it.prop([fc.string({ maxLength: 64 })])(
  "Gateway route paths encode disallowed bytes using valid UTF-8 escapes",
  (path) => {
    const encoded = encodeGatewayPath(path);
    expect(encoded).toMatch(/^(?:[-A-Za-z0-9/._~!$&'()*+,;=:@]|%[0-9A-F]{2})*$/);
    expect(decodeURIComponent(encoded)).toBe(path);
  },
);

it.prop([
  fc.uint8Array({ maxLength: 128 }),
  // RFC 9110 §8.8.3: opaque-tag allows visible ASCII except DQUOTE (%x22) — including `,` and `\`.
  fc.stringMatching(/^[\x21\x23-\x7e]{0,24}$/),
])(
  "weak static ETags match both weak and strong If-None-Match validators and exact alternatives",
  (bytes, other) => {
    const etag = staticAssetEtag(Buffer.from(bytes));
    const strong = etag.replace(/^W\//, "");
    expect(etag).toMatch(/^W\/"[^"]+"$/);
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
    expect(ifNoneMatchMatches(strong, etag)).toBe(true);
    expect(ifNoneMatchMatches(`"${other}", ${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches(`"${other}", ${strong}`, etag)).toBe(true);
  },
);
