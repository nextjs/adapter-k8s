// tests/pool-server/cache-privacy.properties.test.ts
//
// Property-based tests for shared-cache privacy isolation:
//  - `hasNonSharedCacheHeaders()` in `src/cache-control.ts`
//  - `storedDocumentHeaders()` defense-in-depth header sanitizer in `src/pool-server/dispatch.ts`
//  - `onCacheEntryV2` privacy persistence guard in `src/pool-server/loopback-invoker.ts`
import { fc, it } from "@fast-check/vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect } from "vitest";
import {
  grantsSharedCacheFreshness,
  hasNonSharedCacheHeaders,
  parseCacheControlDirectives,
} from "../../src/cache-control.js";
import {
  invokeLocalHandlerOverHttp,
  storedDocumentHeaders,
} from "../../src/pool-server/dispatch.js";

function mixCase(s: string, mask: number): string {
  return [...s].map((ch, i) => ((mask >> (i % 16)) & 1 ? ch.toUpperCase() : ch)).join("");
}

const positiveSecs = fc.integer({ min: 1, max: 31_536_000 });
const publicDirectiveArb = fc.oneof(
  fc.constant("public"),
  fc.constant("immutable"),
  fc.constant("must-revalidate"),
  fc.constant("proxy-revalidate"),
  fc.constant("no-transform"),
  positiveSecs.map((n) => `s-maxage=${n}`),
  positiveSecs.map((n) => `max-age=${n}`),
  positiveSecs.map((n) => `stale-while-revalidate=${n}`),
  positiveSecs.map((n) => `stale-if-error=${n}`),
);

// Extension tokens whose names contain "private" or "no-store" as substrings (NOT exact matches).
const extensionTokenContainingSensitiveSubstringArb = fc.oneof(
  fc.constantFrom(
    "x-private",
    "x-private-ext",
    "my-private",
    "private-data",
    "not-private",
    "x-no-store",
    "my-no-store",
    "no-store-v2",
    "x-no-store-ext",
    "semi-private-cache",
  ),
  fc
    .tuple(
      fc.constantFrom("x-", "my-", "app-", "cdn-"),
      fc.constantFrom("private", "no-store"),
      fc.constantFrom("", "-ext", "-flag", "2"),
    )
    .map(([pre, mid, suf]) => `${pre}${mid}${suf}`),
  fc
    .tuple(fc.constantFrom("private", "no-store"), fc.constantFrom("-ext", "-mode", "_v1", "2"))
    .map(([mid, suf]) => `${mid}${suf}`),
);

const tokenValArb = fc.stringMatching(/^[a-zA-Z0-9._-]{1,12}$/);
const quotedSafeContentArb = fc.stringMatching(/^[a-zA-Z0-9 ,._:=/-]{0,20}$/);

const extensionDirectiveArb = fc.oneof(
  extensionTokenContainingSensitiveSubstringArb,
  fc
    .tuple(extensionTokenContainingSensitiveSubstringArb, tokenValArb)
    .map(([name, val]) => `${name}=${val}`),
  fc
    .tuple(extensionTokenContainingSensitiveSubstringArb, quotedSafeContentArb)
    .map(([name, val]) => `${name}="${val}"`),
);

const controlHeaderNameArb = fc.constantFrom(
  "cache-control",
  "cdn-cache-control",
  "surrogate-control",
);

const nonCacheHeaderNameArb = fc
  .stringMatching(/^[a-z][a-z0-9-]{0,14}$/)
  .filter(
    (k) =>
      k !== "set-cookie" &&
      k !== "cache-control" &&
      k !== "cdn-cache-control" &&
      k !== "surrogate-control",
  );

const nonCacheHeaderValueArb = fc.stringMatching(/^[a-zA-Z0-9 _.,;:/=-]{0,24}$/);

const baseHeaderMapArb = fc
  .array(fc.tuple(nonCacheHeaderNameArb, nonCacheHeaderValueArb, fc.nat(65535)), { maxLength: 6 })
  .map((entries) => {
    const out: Record<string, string | string[]> = {};
    for (const [k, v, mask] of entries) {
      out[mixCase(k, mask)] = v;
    }
    return out;
  });

const nonEmptyCookieArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,10}=[a-zA-Z0-9._-]{1,16}$/);

const privateOrNoStoreDirectiveArb = fc.oneof(
  fc.constant("private"),
  fc.constant("no-store"),
  tokenValArb.map((field) => `private="${field}"`),
  fc.tuple(tokenValArb, tokenValArb).map(([f1, f2]) => `private="${f1}, ${f2}"`),
  tokenValArb.map((field) => `private=${field}`),
);

const wsArb = fc.constantFrom("", " ", "  ", "\t", " \t ");

// --- 1. Privacy monotonicity ---

it.prop(
  [
    baseHeaderMapArb,
    fc.oneof(
      nonEmptyCookieArb,
      fc.array(nonEmptyCookieArb, { minLength: 1, maxLength: 4 }),
      // Array containing empty entries alongside at least one non-empty cookie.
      fc
        .tuple(
          fc.array(fc.constantFrom("", "   "), { maxLength: 2 }),
          nonEmptyCookieArb,
          fc.array(fc.constantFrom("", "   "), { maxLength: 2 }),
        )
        .map(([before, cookie, after]) => [...before, cookie, ...after]),
    ),
    fc.nat(65535),
    fc.array(publicDirectiveArb, { minLength: 1, maxLength: 4 }),
  ],
  { numRuns: 200 },
)(
  "adding Set-Cookie (string or non-empty string[], any casing) ALWAYS makes hasNonSharedCacheHeaders return true even alongside public/s-maxage/immutable",
  (baseHeaders, setCookieVal, caseMask, publicDirectives) => {
    const headers: Record<string, unknown> = {
      ...baseHeaders,
      "Cache-Control": [
        "public",
        "s-maxage=3600",
        "max-age=60",
        "immutable",
        ...publicDirectives,
      ].join(", "),
      [mixCase("set-cookie", caseMask)]: setCookieVal,
    };
    expect(hasNonSharedCacheHeaders(headers)).toBe(true);
  },
);

it.prop(
  [
    baseHeaderMapArb,
    controlHeaderNameArb,
    fc.nat(65535),
    fc.array(publicDirectiveArb, { minLength: 1, maxLength: 5 }),
    privateOrNoStoreDirectiveArb,
    fc.nat(65535),
    fc.integer({ min: 0, max: 6 }),
    wsArb,
    wsArb,
    fc.boolean(),
  ],
  { numRuns: 250 },
)(
  'adding private, private="field", or no-store (any casing, whitespace, or position) to Cache-Control, CDN-Cache-Control, or Surrogate-Control ALWAYS makes hasNonSharedCacheHeaders return true',
  (
    baseHeaders,
    headerName,
    headerCaseMask,
    publicDirectives,
    sensitiveDirective,
    dirCaseMask,
    insertAt,
    leadWs,
    trailWs,
    asArray,
  ) => {
    const list = ["public", "s-maxage=3600", "max-age=60", "immutable", ...publicDirectives];
    const casedSensitive = `${leadWs}${mixCase(sensitiveDirective, dirCaseMask)}${trailWs}`;
    const idx = Math.min(insertAt, list.length);
    list.splice(idx, 0, casedSensitive);

    const headers: Record<string, unknown> = {
      ...baseHeaders,
      [mixCase(headerName, headerCaseMask)]: asArray ? list : list.join(", "),
    };
    expect(hasNonSharedCacheHeaders(headers)).toBe(true);
  },
);

// --- 2. No false positives on extension tokens ---

it.prop(
  [
    baseHeaderMapArb,
    controlHeaderNameArb,
    fc.nat(65535),
    fc.array(fc.oneof(publicDirectiveArb, extensionDirectiveArb), { minLength: 1, maxLength: 8 }),
    fc.nat(65535),
    fc.boolean(),
  ],
  { numRuns: 250 },
)(
  "public directives and extension tokens containing 'private' or 'no-store' as substrings never falsely trigger hasNonSharedCacheHeaders",
  (baseHeaders, headerName, headerCaseMask, directives, dirCaseMask, asArray) => {
    const cased = directives.map((d, i) => mixCase(d, dirCaseMask ^ (i * 31)));
    const headers: Record<string, unknown> = {
      ...baseHeaders,
      [mixCase(headerName, headerCaseMask)]: asArray ? cased : cased.join(", "),
    };
    expect(hasNonSharedCacheHeaders(headers)).toBe(false);
  },
);

// --- 3. Quoted-string & array representation invariance ---

const quotedExtensionWithSensitiveBodyArb = fc
  .tuple(
    fc.constantFrom("foo", "x-ext", "community", "note", "x-private-note"),
    fc.constantFrom(
      "private, no-store",
      "no-store, private",
      'private="Set-Cookie"',
      "a, private, b",
      'escaped \\"private\\", no-store',
    ),
  )
  .map(([name, val]) => `${name}="${val}"`);

const rfcDirectiveArb = fc.oneof(
  publicDirectiveArb,
  extensionDirectiveArb,
  quotedExtensionWithSensitiveBodyArb,
  privateOrNoStoreDirectiveArb,
);

it.prop(
  [
    controlHeaderNameArb,
    fc.nat(65535),
    fc.nat(65535),
    fc.array(rfcDirectiveArb, { minLength: 1, maxLength: 6 }),
  ],
  {
    numRuns: 250,
    examples: [
      ["cache-control", 0, 15, ['foo="private, no-store"', "public", "max-age=60"]],
      ["cache-control", 0, 15, ['private="Set-Cookie"', "public", "s-maxage=3600"]],
      ["cdn-cache-control", 3, 27, ['x-note="escaped \\"private\\", no-store"', "max-age=30"]],
      ["surrogate-control", 5, 10, ['foo="bar\\\\"', "private"]],
    ],
  },
)(
  "string[] vs comma-joined string and mixed header-name casing produce identical hasNonSharedCacheHeaders verdicts and obey RFC 9111 quoted-string semantics",
  (headerName, maskA, maskB, directives) => {
    const asJoined = hasNonSharedCacheHeaders({
      [mixCase(headerName, maskA)]: directives.join(", "),
    });
    const asArray = hasNonSharedCacheHeaders({
      [mixCase(headerName, maskB)]: directives,
    });
    expect(asArray).toBe(asJoined);

    // Ground truth from RFC 9111 directive tokenization: true iff any directive's exact name
    // (NOT its quoted value!) is "private" or "no-store".
    const expected = directives.some((member) =>
      parseCacheControlDirectives(member).some(
        (d) => d.name === "private" || d.name === "no-store",
      ),
    );
    expect(asJoined).toBe(expected);
  },
);

it.prop([quotedExtensionWithSensitiveBodyArb, fc.array(publicDirectiveArb, { maxLength: 3 })], {
  numRuns: 150,
})(
  "quoted extension values mentioning 'private' or 'no-store' (e.g. foo=\"private, no-store\") do not trigger hasNonSharedCacheHeaders, whereas private=\"Set-Cookie\" does",
  (quotedExt, pubDirs) => {
    const safeJoined = [quotedExt, ...pubDirs].join(", ");
    expect(hasNonSharedCacheHeaders({ "cache-control": safeJoined })).toBe(false);
    expect(hasNonSharedCacheHeaders({ "cache-control": [quotedExt, ...pubDirs] })).toBe(false);

    const privJoined = [quotedExt, 'private="Set-Cookie"', ...pubDirs].join(", ");
    expect(hasNonSharedCacheHeaders({ "cache-control": privJoined })).toBe(true);
    expect(
      hasNonSharedCacheHeaders({
        "cache-control": [quotedExt, 'private="Set-Cookie"', ...pubDirs],
      }),
    ).toBe(true);
  },
);

// --- 4. storedDocumentHeaders & onCacheEntryV2 defense-in-depth ---

it.prop(
  [
    baseHeaderMapArb,
    fc.option(nonEmptyCookieArb, { nil: undefined }),
    fc.nat(65535),
    fc.option(
      fc.array(fc.oneof(publicDirectiveArb, privateOrNoStoreDirectiveArb), {
        minLength: 1,
        maxLength: 4,
      }),
      { nil: undefined },
    ),
    fc.nat(65535),
  ],
  { numRuns: 200 },
)(
  "storedDocumentHeaders always strips Set-Cookie, x-next-cache-tags, and cache-tag across any casing and never emits shared-cache freshness",
  (baseHeaders, maybeCookie, cookieMask, maybeCc, ccMask) => {
    const input: Record<string, string> = {};
    for (const [k, v] of Object.entries(baseHeaders)) {
      if (typeof v === "string") input[k] = v;
    }
    if (maybeCookie !== undefined) {
      input[mixCase("set-cookie", cookieMask)] = maybeCookie;
    }
    input[mixCase("x-next-cache-tags", cookieMask)] = "tag-a,tag-b";
    input[mixCase("cache-tag", ccMask)] = "build-tag";
    if (maybeCc !== undefined) {
      input[mixCase("cache-control", ccMask)] = maybeCc.join(", ");
    }

    const out = storedDocumentHeaders(input);
    const lowerKeys = Object.keys(out).map((k) => k.toLowerCase());
    expect(lowerKeys).not.toContain("set-cookie");
    expect(lowerKeys).not.toContain("x-next-cache-tags");
    expect(lowerKeys).not.toContain("cache-tag");
    expect(lowerKeys.filter((k) => k === "cache-control")).toHaveLength(1);
    expect(grantsSharedCacheFreshness(out["cache-control"]!)).toBe(false);
  },
);

function makeMockReq(): IncomingMessage {
  return {
    url: "/private-prop-test",
    method: "GET",
    headers: { host: "app.example.com" },
  } as unknown as IncomingMessage;
}

function makeMockRes(): ServerResponse & { _ended: boolean } {
  const res = {
    _ended: false,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead() {
      res.headersSent = true;
      return res;
    },
    setHeader() {
      return res;
    },
    getHeader() {
      return undefined;
    },
    write() {
      return true;
    },
    end() {
      res._ended = true;
      res.writableEnded = true;
    },
    once() {
      return res;
    },
    off() {
      return res;
    },
  };
  return res as unknown as ServerResponse & { _ended: boolean };
}

it.prop(
  [
    fc.oneof(
      fc.tuple(fc.nat(65535), nonEmptyCookieArb).map(([m, c]) => ({
        [mixCase("set-cookie", m)]: c,
      })),
      fc
        .tuple(controlHeaderNameArb, fc.nat(65535), privateOrNoStoreDirectiveArb, fc.nat(65535))
        .map(([h, hm, d, dm]) => ({
          [mixCase(h, hm)]: `public, s-maxage=3600, ${mixCase(d, dm)}`,
        })),
    ),
  ],
  { numRuns: 50 },
)(
  "onCacheEntryV2 never invokes onPersistCacheEntry when response headers carry Set-Cookie, private, or no-store",
  async (taintedHeaders) => {
    let persisted = 0;
    const handler = async (_req: IncomingMessage, res: ServerResponse, ctx: any) => {
      const handled = await ctx?.requestMeta?.onCacheEntryV2?.({
        value: {
          kind: "APP_PAGE",
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", ...taintedHeaders },
          html: "<!DOCTYPE html><main>secret</main>",
        },
        cacheControl: { revalidate: 3600 },
      });
      expect(handled).toBe(false);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("ok");
    };

    await invokeLocalHandlerOverHttp({
      handler: handler as any,
      req: makeMockReq(),
      res: makeMockRes(),
      matchedPathname: "/[slug]",
      routeMatches: { slug: "private-prop-test" },
      bufferedBody: undefined,
      minimalMode: true,
      capturePostponedState: true,
      onPersistCacheEntry: async () => {
        persisted += 1;
      },
    });
    expect(persisted).toBe(0);
  },
);
