import { fc, it } from "@fast-check/vitest";
import { expect } from "vitest";
import {
  enforceSharedCachePolicyHeaders,
  grantsSharedCacheFreshness,
  parseCacheControlDirectives,
} from "../../src/cache-control.js";
import { cdnCacheTag, cdnTagForBuildId, RECORDED_CDN_TAG_PATTERN } from "../../src/cdn-tags.js";
import { readWebBodyWithLimit } from "../../src/pool-server/body-limit.js";
import {
  createPprRouteMatcher,
  explicitCacheControlWins,
} from "../../src/pool-server/cache-policy.js";
import { ifNoneMatchMatches, staticAssetEtag } from "../../src/pool-server/http-cache.js";
import {
  filterWriteHeadHeadersArg,
  HOP_BY_HOP_HEADERS,
  recordWriteHeadHeaders,
  stripRequestHopByHopHeaders,
  writeHeadHeaderValue,
} from "../../src/pool-server/http-headers.js";
import { mergeResponseHeaders } from "../../src/pool-server/loopback-invoker.js";

const etagSafeChar = fc.constantFrom("a", "b", "0", "1", ",", " ", "*", "W", "/", "-", "_");
const opaqueTagBody = fc
  .array(etagSafeChar, { minLength: 1, maxLength: 16 })
  .map((c) => c.join(""));

it.prop([fc.uint8Array({ maxLength: 64 }), opaqueTagBody, opaqueTagBody], {
  examples: [
    [Uint8Array.of(1), "a,", ",b"],
    [Uint8Array.of(1), "foo,", ",bar"],
  ],
})(
  "If-None-Match does not match commas or wildcards embedded inside another quoted ETag",
  (bytes, prefix, suffix) => {
    const etag = staticAssetEtag(Buffer.from(bytes));
    const strongEtag = etag.replace(/^W\//, "");
    const singleWildcardContainer = `"${prefix},*,${suffix}"`;
    expect(ifNoneMatchMatches(singleWildcardContainer, etag)).toBe(false);
    // Weak wildcard `W/*` is invalid per RFC 9110 §13.1.2 and must not match.
    expect(ifNoneMatchMatches("W/*", etag)).toBe(false);
    // Exact (weak) and strong ETag forms still match alongside a quoted ETag containing commas.
    expect(ifNoneMatchMatches(`"${prefix},${suffix}", ${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches(`"${prefix},${suffix}", ${strongEtag}`, etag)).toBe(true);
  },
);

const headerToken = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
const headerValue = fc.stringMatching(/^[a-zA-Z0-9 _.,;:/=-]{0,24}$/);

function mixCase(s: string, mask: number): string {
  return [...s].map((ch, i) => ((mask >> (i % 16)) & 1 ? ch.toUpperCase() : ch)).join("");
}

it.prop([
  fc.array(fc.tuple(headerToken, headerValue, fc.nat(65535)), { maxLength: 10 }),
  fc.array(headerToken, { maxLength: 4 }),
])(
  "filterWriteHeadHeadersArg removes banned headers identically across object, tuple, and flat rawHeaders shapes",
  (entries, bannedList) => {
    const banned = new Set(bannedList.map((n) => n.toLowerCase()));
    const isBanned = (name: string) => banned.has(name.toLowerCase());

    // Build deduplicated object entries (last wins) to compare all 3 shapes fairly.
    const unique = new Map<string, [string, string]>();
    for (const [name, val, mask] of entries) {
      unique.set(name.toLowerCase(), [mixCase(name, mask), val]);
    }
    const pairs = [...unique.values()];
    const expectedKept = pairs.filter(([name]) => !isBanned(name));

    const objArg = Object.fromEntries(pairs);
    const filteredObj = filterWriteHeadHeadersArg(objArg, isBanned) as Record<string, string>;
    expect(Object.entries(filteredObj)).toEqual(expectedKept);

    const tupleArg = pairs.map(([k, v]) => [k, v]);
    expect(filterWriteHeadHeadersArg(tupleArg, isBanned)).toEqual(expectedKept);

    const flatArg = pairs.flatMap(([k, v]) => [k, v]);
    expect(filterWriteHeadHeadersArg(flatArg, isBanned)).toEqual(
      expectedKept.flatMap(([k, v]) => [k, v]),
    );
  },
);

it.prop([
  fc.array(fc.tuple(headerToken, headerValue, fc.nat(65535)), { minLength: 1, maxLength: 8 }),
])(
  "recordWriteHeadHeaders normalizes header names to lowercase consistently for plain objects and array forms",
  (entries) => {
    const unique = new Map<string, [string, string]>();
    for (const [name, val, mask] of entries) {
      unique.set(name.toLowerCase(), [mixCase(name, mask), val]);
    }
    const pairs = [...unique.values()];

    const fromObj: Record<string, string | string[]> = {};
    recordWriteHeadHeaders(fromObj, Object.fromEntries(pairs));

    const fromTuples: Record<string, string | string[]> = {};
    recordWriteHeadHeaders(
      fromTuples,
      pairs.map(([k, v]) => [k, v]),
    );

    const fromFlat: Record<string, string | string[]> = {};
    recordWriteHeadHeaders(
      fromFlat,
      pairs.flatMap(([k, v]) => [k, v]),
    );

    expect(fromObj).toEqual(fromTuples);
    expect(fromFlat).toEqual(fromTuples);
    for (const key of Object.keys(fromObj)) {
      expect(key).toBe(key.toLowerCase());
    }
  },
);

it.prop([headerToken, headerValue, fc.nat(65535), fc.nat(65535)])(
  "writeHeadHeaderValue matches header names case-insensitively on both the headers argument and wantedName",
  (name, value, maskHeader, maskWanted) => {
    const casedName = mixCase(name, maskHeader);
    const casedWanted = mixCase(name, maskWanted);
    expect(writeHeadHeaderValue([{ [casedName]: value }], casedWanted)).toBe(value);
    expect(writeHeadHeaderValue(["OK", [[casedName, value]]], casedWanted)).toBe(value);
    expect(writeHeadHeaderValue([[casedName, value]], casedWanted)).toBe(value);
  },
);

it.prop([
  fc.array(fc.tuple(headerToken, headerValue), { maxLength: 6 }),
  fc.array(headerToken, { minLength: 1, maxLength: 4 }),
  fc.nat(65535),
])(
  "stripRequestHopByHopHeaders removes Connection-nominated headers regardless of Connection header casing",
  (extra, nominated, caseMask) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of extra) headers[k] = v;
    for (const n of nominated) headers[mixCase(n, caseMask)] = "secret";
    headers[mixCase("connection", caseMask)] = nominated
      .map((n) => mixCase(n, caseMask))
      .join(", ");

    const stripped = stripRequestHopByHopHeaders(headers);
    const nominatedLower = new Set(nominated.map((n) => n.toLowerCase()));
    for (const key of Object.keys(stripped)) {
      const lower = key.toLowerCase();
      expect(HOP_BY_HOP_HEADERS.has(lower)).toBe(false);
      expect(nominatedLower.has(lower)).toBe(false);
    }
  },
);

it.prop([
  fc.array(fc.stringMatching(/^[a-z0-9=; -]{1,20}$/), { maxLength: 4 }),
  fc.array(fc.stringMatching(/^[a-z0-9=; -]{1,20}$/), { maxLength: 4 }),
  fc.uniqueArray(
    fc.tuple(
      headerToken.filter((k) => k !== "set-cookie"),
      headerValue,
      fc.nat(65535),
    ),
    {
      selector: ([k]) => k.toLowerCase(),
      maxLength: 5,
    },
  ),
])(
  "mergeResponseHeaders preserves all Set-Cookie values from shell and resume while deduplicating other headers case-insensitively",
  (shellCookies, resumeCookies, others) => {
    const prefix: Record<string, string | string[]> = {};
    const response: Record<string, string | string[]> = {};
    for (const [name, val, mask] of others) {
      prefix[mixCase(name, mask)] = `shell-${val}`;
      response[name.toLowerCase()] = `resume-${val}`;
    }
    if (shellCookies.length > 0) prefix["Set-Cookie"] = shellCookies;
    if (resumeCookies.length > 0) response["set-cookie"] = resumeCookies;

    const merged = mergeResponseHeaders(prefix, response);
    for (const key of Object.keys(merged)) {
      expect(key).toBe(key.toLowerCase());
    }
    const allCookies = [...shellCookies, ...resumeCookies];
    if (allCookies.length > 0) {
      const got = merged["set-cookie"];
      expect(Array.isArray(got) ? got : [got]).toEqual(allCookies);
    }
    for (const [name, val] of others) {
      expect(merged[name.toLowerCase()]).toBe(`resume-${val}`);
    }
  },
);

const positiveSecs = fc.integer({ min: 1, max: 31_536_000 });
const vetoDirective = fc.constantFrom("no-store", "no-cache", "private");
const freshnessDirective = fc.oneof(
  positiveSecs.map((n) => `max-age=${n}`),
  positiveSecs.map((n) => `s-maxage=${n}`),
  positiveSecs.map((n) => `stale-while-revalidate=${n}`),
  positiveSecs.map((n) => `stale-if-error=${n}`),
);

it.prop([
  fc.array(freshnessDirective, { minLength: 1, maxLength: 4 }),
  vetoDirective,
  fc.nat(65535),
])(
  "unqualified no-store, no-cache, or private always vetoes shared cache freshness regardless of order or casing",
  (grants, veto, mask) => {
    const combined = [...grants, mixCase(veto, mask)].join(", ");
    expect(grantsSharedCacheFreshness(combined)).toBe(false);
    expect(grantsSharedCacheFreshness([...grants].reverse().join(", "))).toBe(true);
  },
);

it.prop([
  positiveSecs,
  fc.constantFrom("no-store", "no-cache", "private", "s-maxage", "max-age", "immutable"),
])(
  "extension directives prefixed with x- never trigger standard Cache-Control semantics",
  (secs, standard) => {
    expect(grantsSharedCacheFreshness(`public, max-age=${secs}, x-${standard}`)).toBe(true);
    expect(grantsSharedCacheFreshness(`public, x-${standard}=${secs}`)).toBe(false);
    if (standard === "immutable") {
      const tagged = cdnCacheTag(`public, max-age=${secs}, x-immutable`, "build-1");
      expect(tagged["cache-tag"]).toMatch(RECORDED_CDN_TAG_PATTERN);
    }
  },
);

it.prop([
  fc.record({
    cc: fc.option(fc.oneof(freshnessDirective, fc.constant("public, max-age=0"), vetoDirective), {
      nil: undefined,
    }),
    cdnCc: fc.option(fc.oneof(freshnessDirective, fc.constant("no-store")), { nil: undefined }),
    surrogate: fc.option(fc.oneof(freshnessDirective, fc.constant("no-store")), { nil: undefined }),
    expires: fc.option(fc.constant("Wed, 21 Oct 2030 07:28:00 GMT"), { nil: undefined }),
  }),
  fc.constantFrom("no-store" as const, "no-cache" as const),
  fc.nat(65535),
])(
  "enforceSharedCachePolicyHeaders is idempotent and leaves no header granting shared freshness",
  (spec, policy, mask) => {
    const headers: Record<string, string> = {};
    if (spec.cc !== undefined) headers[mixCase("cache-control", mask)] = spec.cc;
    if (spec.cdnCc !== undefined) headers[mixCase("cdn-cache-control", mask)] = spec.cdnCc;
    if (spec.surrogate !== undefined) headers[mixCase("surrogate-control", mask)] = spec.surrogate;
    if (spec.expires !== undefined) headers[mixCase("expires", mask)] = spec.expires;

    const once = enforceSharedCachePolicyHeaders({ ...headers }, policy);
    const twice = enforceSharedCachePolicyHeaders({ ...once }, policy);
    expect(twice).toEqual(once);

    for (const [k, v] of Object.entries(once)) {
      const lower = k.toLowerCase();
      expect(lower).not.toBe("expires");
      if (
        lower === "cache-control" ||
        lower === "cdn-cache-control" ||
        lower === "surrogate-control"
      ) {
        expect(grantsSharedCacheFreshness(v)).toBe(false);
      }
    }
  },
);

it.prop([fc.string({ minLength: 1, maxLength: 128 }), fc.string({ minLength: 1, maxLength: 128 })])(
  "cdnTagForBuildId always matches RECORDED_CDN_TAG_PATTERN and distinguishes distinct build ids",
  (a, b) => {
    const tagA = cdnTagForBuildId(a);
    expect(tagA).toMatch(RECORDED_CDN_TAG_PATTERN);
    if (a !== b) expect(tagA).not.toBe(cdnTagForBuildId(b));
  },
);

it.prop([
  fc.constantFrom("no-store" as const, "no-cache" as const),
  fc.option(
    fc.oneof(freshnessDirective, fc.constant("no-store"), fc.constant("private, max-age=0")),
    {
      nil: null,
    },
  ),
  fc.array(fc.oneof(freshnessDirective, fc.constant("no-store"), fc.constant("public")), {
    maxLength: 3,
  }),
])(
  "explicitCacheControlWins never overrides forced no-store, never grants shared freshness, and never weakens response no-store",
  (forced, resolvedCacheControl, responseCacheControls) => {
    const wins = explicitCacheControlWins({
      forced,
      resolvedCacheControl,
      responseCacheControls,
    });
    if (forced === "no-store") expect(wins).toBe(false);
    if (wins) {
      expect(resolvedCacheControl).not.toBeNull();
      expect(grantsSharedCacheFreshness(resolvedCacheControl!)).toBe(false);
      const responseHasNoStore = responseCacheControls.some((cc) =>
        parseCacheControlDirectives(cc).some((d) => d.name === "no-store" && d.value === null),
      );
      if (responseHasNoStore) {
        expect(
          parseCacheControlDirectives(resolvedCacheControl!).some(
            (d) => d.name === "no-store" && d.value === null,
          ),
        ).toBe(true);
      }
    }
  },
);

const slugSegment = fc.stringMatching(/^[a-z0-9-]{1,12}$/);

it.prop(
  [
    fc.constantFrom("(.)", "(..)", "(..)(..)", "(...)"),
    slugSegment,
    fc.option(slugSegment, { nil: undefined }),
    fc.constantFrom("", "/app"),
    fc.boolean(),
  ],
  { examples: [["(.)", "photo", undefined, "", false]] },
)(
  "createPprRouteMatcher matches both static and dynamic interception PPR templates against concrete request paths",
  (marker, leaf, parent, basePath, trailingSlash) => {
    const template = parent ? `/${parent}/${marker}${leaf}` : `/${marker}${leaf}`;
    const concrete = parent ? `/${parent}/${leaf}` : `/${leaf}`;
    const matcher = createPprRouteMatcher({
      pprRoutes: { [template]: {} },
      basePath,
      i18nLocales: ["en", "fr"],
      rscConfig: { header: "rsc", suffix: ".rsc" },
    });
    const reqPath = `${basePath}${concrete}${trailingSlash ? "/" : ""}`;
    expect(matcher(reqPath)).toBe(true);
    expect(matcher(`${basePath}/fr${concrete}${trailingSlash ? "/" : ""}`)).toBe(true);
    expect(matcher(`${concrete}.rsc`)).toBe(true);
  },
);

it.prop([
  fc.array(fc.uint8Array({ minLength: 0, maxLength: 16 }), { maxLength: 12 }),
  fc.integer({ min: 0, max: 64 }),
])(
  "readWebBodyWithLimit returns exact concatenated bytes iff total size does not exceed maxBytes",
  async (chunks, maxBytes) => {
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i >= chunks.length) controller.close();
        else controller.enqueue(chunks[i++]!);
      },
    });
    const expected = Buffer.concat(chunks);
    const result = await readWebBodyWithLimit(stream, maxBytes);
    if (expected.length > maxBytes) {
      expect(result).toBeNull();
    } else {
      expect(result).toEqual(expected);
    }
  },
);
