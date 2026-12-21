import { fc, it } from "@fast-check/vitest";
import { createRequire } from "node:module";
import path from "node:path";
import { expect } from "vitest";
import { escapeCelString } from "../src/cel.js";
import { classifyIntoPools } from "../src/classify.js";
import { nextCacheTags } from "../src/next-cache-tags.js";
import { normalizeNextDistDir, resolveNextDistDir } from "../src/next-runtime/dist-dir.js";
import { decodeNextPathname } from "../src/next-runtime/pathname.js";
import { parseDispatchHeaderMap } from "../src/pool-server/dispatch-metadata.js";
import {
  coalesceWireHeaderBytes,
  computeDispatchProof,
  computeLegacyRscCacheBustingParam,
  computeRscCacheBustingParam,
  DISPATCH_PROOF_MAX_AGE_MS,
  DISPATCH_PROOF_MAX_SKEW_MS,
  dispatchProofBodyMatches,
  dispatchProofInputsFromRequest,
  encodeNodeOutgoingDispatchHeaders,
  filterInternalQuery,
  matchesMiddleware,
  NODE_SINGLETON_REQUEST_HEADERS,
  parseForwardedProtocol,
  parseRequestUrl,
  sanitizeRouteMatches,
  serializeHeaderMap,
  validateRscCacheBustingParam,
  verifyDispatchProof,
} from "../src/routing-common.js";
import type { AdapterOutput, AdapterOutputs, K8sAdapterConfig } from "../src/types.js";

const require = createRequire(import.meta.url);
const { parse: parseNextCookie } = require("next/dist/compiled/cookie") as {
  parse(header: string): Record<string, string | undefined>;
};

const httpMethod = fc.constantFrom("GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "get", "post");
const secretArb = fc.string({ minLength: 8, maxLength: 64 });
const hostArb = fc.stringMatching(/^[a-zA-Z0-9-]{1,12}\.[a-zA-Z]{2,6}(:[1-9][0-9]{0,3})?$/);
const targetArb = fc
  .array(fc.stringMatching(/^[A-Za-z0-9._~%-]{1,10}$/), { maxLength: 4 })
  .map((segs) => "/" + segs.join("/"));
const headerToken = fc.stringMatching(/^[a-z][a-z0-9_-]{0,14}$/);
const asciiHeaderVal = fc.stringMatching(/^[A-Za-z0-9 ._:/;=-]{0,24}$/);

it.prop(
  [
    secretArb,
    httpMethod,
    targetArb,
    hostArb,
    fc.integer({ min: 1_000_000, max: 1_900_000_000_000 }),
    fc.option(
      fc.uint8Array({ maxLength: 64 }).map((b) => Buffer.from(b)),
      { nil: undefined },
    ),
    fc.array(fc.oneof(headerToken, fc.constantFrom("constructor", "__proto__", "toString")), {
      maxLength: 5,
    }),
    fc.string({ maxLength: 24 }),
  ],
  {
    examples: [
      [
        "secret-key",
        "GET",
        "/hello",
        "Example.COM",
        1_700_000_000_000,
        undefined,
        ["constructor", "__proto__"],
        "café",
      ],
    ],
  },
)(
  "dispatch proofs round-trip through Node header encoding, resist tampering, and tolerate prototype-property matcher header names",
  (secret, method, target, authority, issuedAtMs, maybeBody, rawProofHeaders, unicodeVal) => {
    const upperMethod = method.toUpperCase();
    const body = upperMethod === "GET" || upperMethod === "HEAD" ? undefined : maybeBody;
    const proofHeaderNames = [...new Set(rawProofHeaders.map((h) => h.toLowerCase()))].sort();

    const headers: Record<string, string | string[] | undefined> = {
      host: authority,
      "x-output-id": `/route/${unicodeVal}`,
      "x-mw-evaluated": "ran",
      "x-forwarded-proto": "https",
    };
    encodeNodeOutgoingDispatchHeaders(headers);

    const request = { method, target, headers, proofHeaderNames };
    const proof = computeDispatchProof(
      secret,
      dispatchProofInputsFromRequest(request, { issuedAtMs, body }),
    );

    const verdict = verifyDispatchProof(secret, request, proof, { nowMs: issuedAtMs });
    expect(verdict.trusted).toBe(true);
    if (verdict.trusted) {
      expect(dispatchProofBodyMatches(verdict.bodyDigest, body)).toBe(true);
      if (body !== undefined) {
        const flipped = Buffer.concat([body, Buffer.from([0x01])]);
        expect(dispatchProofBodyMatches(verdict.bodyDigest, flipped)).toBe(false);
      }
    }

    // Authority comparison is ASCII case-insensitive.
    const upperHostVerdict = verifyDispatchProof(
      secret,
      { ...request, headers: { ...headers, host: authority.toUpperCase() } },
      proof,
      { nowMs: issuedAtMs },
    );
    expect(upperHostVerdict.trusted).toBe(true);

    // Tampering with target, method, secret, or a covered header fails verification.
    expect(
      verifyDispatchProof(secret, { ...request, target: `${target}/tampered` }, proof, {
        nowMs: issuedAtMs,
      }),
    ).toEqual({ trusted: false, reason: "mismatch" });
    expect(verifyDispatchProof(`${secret}!`, request, proof, { nowMs: issuedAtMs })).toEqual({
      trusted: false,
      reason: "mismatch",
    });

    // Freshness boundaries (verified only after valid MAC).
    expect(
      verifyDispatchProof(secret, request, proof, {
        nowMs: issuedAtMs + DISPATCH_PROOF_MAX_AGE_MS + 1,
      }),
    ).toEqual({ trusted: false, reason: "stale" });
    expect(
      verifyDispatchProof(secret, request, proof, {
        nowMs: issuedAtMs - DISPATCH_PROOF_MAX_SKEW_MS - 1,
      }),
    ).toEqual({ trusted: false, reason: "premature" });

    // Forged MAC never leaks stale/premature/body-unexpected oracle labels.
    const forgedMac = proof.slice(0, -1) + (proof.endsWith("0") ? "1" : "0");
    expect(
      verifyDispatchProof(secret, request, forgedMac, {
        nowMs: issuedAtMs + DISPATCH_PROOF_MAX_AGE_MS + 999_999,
      }),
    ).toEqual({ trusted: false, reason: "mismatch" });
  },
);

it.prop([
  fc.oneof(
    fc.constantFrom(...NODE_SINGLETON_REQUEST_HEADERS),
    fc.constant("cookie"),
    headerToken.filter((n) => !NODE_SINGLETON_REQUEST_HEADERS.has(n) && n !== "cookie"),
  ),
  fc.array(
    fc.uint8Array({ minLength: 0, maxLength: 16 }).map((b) => Buffer.from(b)),
    {
      minLength: 1,
      maxLength: 5,
    },
  ),
])(
  "coalesceWireHeaderBytes follows Node's singleton, cookie, and comma-join byte rules",
  (name, values) => {
    const out = coalesceWireHeaderBytes(name, values);
    expect(out).toBeDefined();
    if (NODE_SINGLETON_REQUEST_HEADERS.has(name.toLowerCase())) {
      expect(out).toEqual(values[0]);
    } else {
      const sep = Buffer.from(name.toLowerCase() === "cookie" ? "; " : ", ", "latin1");
      const expected = Buffer.concat(values.flatMap((v, idx) => (idx === 0 ? [v] : [sep, v])));
      expect(out).toEqual(expected);
    }
  },
);

it.prop(
  [
    fc.array(
      fc.tuple(
        fc.oneof(headerToken, fc.constantFrom("__proto__", "constructor")),
        asciiHeaderVal.map((s) => s.trim()),
      ),
      { minLength: 1, maxLength: 8 },
    ),
    fc.array(
      fc
        .stringMatching(/^[a-z0-9]{1,8}=[a-z0-9]{1,8}$/)
        .map((kv) => `${kv}; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Path=/`),
      { maxLength: 3 },
    ),
  ],
  {
    examples: [[[["__proto__", "value"]], []]],
  },
)(
  "serializeHeaderMap and parseDispatchHeaderMap round-trip arbitrary headers including Set-Cookie with commas and __proto__",
  (pairs, cookies) => {
    const original = new Headers();
    for (const [k, v] of pairs) {
      if (k === "set-cookie") continue;
      original.set(k, v);
    }
    for (const c of cookies) original.append("set-cookie", c);

    const serialized = serializeHeaderMap(original);
    const hasNonCookie = [...original.entries()].some(([k]) => k !== "set-cookie");
    if (!hasNonCookie && cookies.length === 0) {
      expect(serialized).toBeNull();
      return;
    }
    expect(serialized).not.toBeNull();
    const restored = parseDispatchHeaderMap(serialized);
    expect(restored.ok).toBe(true);
    if (!restored.ok || !restored.value) return;

    for (const [k, v] of original.entries()) {
      if (k === "set-cookie") continue;
      expect(restored.value.get(k)).toBe(v);
    }
    expect(restored.value.getSetCookie()).toEqual(cookies);
  },
);

it.prop([
  fc.stringMatching(/^[a-z0-9-]{1,12}\.[a-z]{2,6}$/),
  fc.constantFrom("//evil.example/x", "/\\evil.example/x", "///evil.example", "/a/b?c=1"),
])(
  "parseRequestUrl never lets a request target override the validated Host authority",
  (host, target) => {
    const url = parseRequestUrl(target, host);
    expect(url.host).toBe(host);
  },
);

it.prop([
  fc.stringMatching(/^[a-z0-9-]{1,10}\.[a-z]{2,5}$/),
  fc.constantFrom("?", "#", "?x=1", "#frag", "/path", "\\path", "@", ":@"),
])(
  "parseRequestUrl rejects malformed Host headers carrying delimiters, query, fragment, or userinfo",
  (host, bad) => {
    const malformed = bad === "@" || bad === ":@" ? `${bad}${host}` : `${host}${bad}`;
    expect(() => parseRequestUrl("/ok", malformed)).toThrow(/malformed Host header/);
  },
);

it.prop([
  fc.array(fc.stringMatching(/^[a-z0-9._-]{0,10}$/), { minLength: 1, maxLength: 5 }),
  fc.constantFrom("2F", "2f", "23", "3F", "5C"),
])(
  "decodeNextPathname preserves segment boundaries and never aliases %XX with %25XX",
  (segments, hex) => {
    const base = "/" + segments.join("/");
    const onceEncoded = `${base}/a%${hex}b`;
    const doubleEncoded = `${base}/a%25${hex}b`;
    const d1 = decodeNextPathname(onceEncoded);
    const d2 = decodeNextPathname(doubleEncoded);
    expect(d1).not.toBe(d2);
    expect(d1.split("/").length).toBe(onceEncoded.split("/").length);
    expect(d2.split("/").length).toBe(doubleEncoded.split("/").length);
  },
);

it.prop([fc.string({ maxLength: 64 })])(
  "decodeNextPathname never throws on arbitrary wire pathnames",
  (raw) => {
    expect(typeof decodeNextPathname(raw)).toBe("string");
  },
);

const safeDirSegment = fc
  .stringMatching(/^[a-zA-Z0-9._-]{1,10}$/)
  .filter((s) => s !== "." && s !== "..");

it.prop(
  [
    fc.oneof(
      fc.constantFrom(
        ".",
        "./",
        ".//",
        "././",
        "a/..",
        "a/../",
        "a/b/../..",
        "a/b/../../",
        "..",
        "../x",
      ),
      fc.array(safeDirSegment, { minLength: 1, maxLength: 3 }).map((segs) => segs.join("/") + "/"),
      fc.array(safeDirSegment, { minLength: 1, maxLength: 3 }).map((segs) => segs.join("\\")),
    ),
  ],
  { examples: [["./"], ["a/../"], [".next/"]] },
)(
  "normalizeNextDistDir rejects root-resolving paths like ./ and always produces a clean strict subdirectory inside projectDir",
  (candidate) => {
    const projectDir = "/workspace/project";
    const resolvedByPosix = path.posix.resolve(projectDir, candidate.replaceAll("\\", "/"));
    const staysStrictlyInside = resolvedByPosix.startsWith(projectDir + "/");

    if (!staysStrictlyInside) {
      expect(() => normalizeNextDistDir(candidate)).toThrow(/distDir/);
      return;
    }
    const normalized = normalizeNextDistDir(candidate);
    expect(normalized).not.toBe(".");
    expect(normalized).not.toBe("./");
    expect(normalized.endsWith("/")).toBe(false);
    expect(normalized.includes("\\")).toBe(false);
    const resolved = resolveNextDistDir(projectDir, candidate);
    expect(resolved.absolute.startsWith(projectDir + path.sep)).toBe(true);
  },
);

it.prop([fc.string({ maxLength: 64 })])(
  "escapeCelString rejects control characters and emits single-quote-safe CEL literals otherwise",
  (input) => {
    // eslint-disable-next-line no-control-regex
    const hasControl = /[\x00-\x1f\x7f]/.test(input);
    if (hasControl) {
      expect(() => escapeCelString(input)).toThrow(/control characters/);
      return;
    }
    const escaped = escapeCelString(input);
    // eslint-disable-next-line no-control-regex
    expect(/[\x00-\x1f\x7f]/.test(escaped)).toBe(false);
    // Every single quote in the output must be preceded by an odd number of backslashes.
    for (let i = 0; i < escaped.length; i++) {
      if (escaped[i] === "'") {
        let bs = 0;
        for (let j = i - 1; j >= 0 && escaped[j] === "\\"; j--) bs++;
        expect(bs % 2).toBe(1);
      }
    }
  },
);

it.prop([
  fc.array(fc.stringMatching(/^[a-z0-9-]{1,8}$/), { minLength: 1, maxLength: 6 }),
  fc.constantFrom("[slug]", "[...rest]", "[[...opt]]", "(.)[user]", "(..)(..)[id]"),
])(
  "classifyIntoPools partitions all outputs disjointly and treats Next dynamic/interception segments literally",
  (names, dynSeg) => {
    const uniqueNames = [...new Set(names)];
    const dynPath = `/items/${dynSeg}`;
    const singleCharPath = "/items/s";
    const makeAppPage = (
      id: string,
      pathname: string,
      filePath: string,
    ): AdapterOutput["APP_PAGE"] =>
      ({
        id,
        pathname,
        filePath,
        type: "APP_PAGE",
        sourcePage: pathname,
        runtime: "nodejs",
        assets: {},
        assetsHashes: {},
        config: {},
      }) as AdapterOutput["APP_PAGE"];
    const appPages: AdapterOutput["APP_PAGE"][] = [
      makeAppPage("dyn", dynPath, "/tmp/dyn.js"),
      makeAppPage("lit", singleCharPath, "/tmp/lit.js"),
      ...uniqueNames.map((n, idx) => makeAppPage(`p-${idx}`, `/p/${n}`, `/tmp/${n}.js`)),
    ];
    const outputs: AdapterOutputs = {
      pages: [],
      pagesApi: [],
      appPages,
      appRoutes: [],
      prerenders: [],
      staticFiles: [],
    };
    const config: K8sAdapterConfig = {
      pools: {
        dynamic: { routes: [dynPath] },
        rest: { routes: ["**"] },
      },
    };
    const pools = classifyIntoPools(outputs, config);
    const dynamicIds = pools.get("dynamic")!.outputs.map((o) => o.id);
    const restIds = pools.get("rest")!.outputs.map((o) => o.id);

    expect(dynamicIds).toEqual(["dyn"]);
    expect(restIds).toContain("lit");
    const allAssigned = [...dynamicIds, ...restIds];
    expect(new Set(allAssigned).size).toBe(appPages.length);
    expect(allAssigned.length).toBe(appPages.length);
  },
);

it.prop([
  fc.constantFrom("1" as const, "2" as const, "3" as const, "0" as const, undefined),
  fc.option(fc.stringMatching(/^[a-z0-9/_-]{1,16}$/), { nil: undefined }),
  fc.option(fc.stringMatching(/^[a-z0-9[\],"_-]{0,20}$/), { nil: undefined }),
  fc.option(fc.stringMatching(/^\/[a-z0-9/_-]{0,16}$/), { nil: undefined }),
  fc.boolean(),
])(
  "validateRscCacheBustingParam accepts both modern and legacy hashes and rejects mismatched _rsc values",
  (prefetch, segmentPrefetch, stateTree, nextUrl, useLegacy) => {
    const expected = useLegacy
      ? computeLegacyRscCacheBustingParam(
          prefetch === "0" ? undefined : prefetch,
          segmentPrefetch,
          stateTree,
          nextUrl,
        )
      : computeRscCacheBustingParam(
          prefetch === "0" ? undefined : prefetch,
          segmentPrefetch,
          stateTree,
          nextUrl,
        );

    const headerMap: Record<string, string | undefined> = {
      rsc: "1",
      "next-router-prefetch": prefetch,
      "next-router-segment-prefetch": segmentPrefetch,
      "next-router-state-tree": stateTree,
      "next-url": nextUrl,
    };
    const header = (name: string) => headerMap[name];

    const validParams = new URLSearchParams();
    validParams.set("_rsc", expected);
    const ok = validateRscCacheBustingParam({ header, searchParams: validParams });
    expect(ok.isRscRequest).toBe(true);
    expect(ok.validated).toBe(true);

    // Absent _rsc is always unvalidated.
    const missing = validateRscCacheBustingParam({ header, searchParams: new URLSearchParams() });
    expect(missing.validated).toBe(false);

    // Mutated _rsc is unvalidated.
    const badParams = new URLSearchParams([["_rsc", expected + "X"]]);
    expect(validateRscCacheBustingParam({ header, searchParams: badParams }).validated).toBe(false);
  },
);

it.prop([
  fc.array(fc.constantFrom("", " ", "  "), { maxLength: 3 }),
  fc.constantFrom("http", "https", "HTTP", "HTTPS", "Http", "Https"),
  fc.array(fc.constantFrom("http", "https", "ftp", "javascript", ""), { maxLength: 3 }),
])(
  "parseForwardedProtocol always selects the leftmost non-empty valid scheme",
  (leadingEmpty, first, trailing) => {
    const chain = [...leadingEmpty, first, ...trailing].join(",");
    expect(parseForwardedProtocol(chain)).toBe(first.toLowerCase());
    expect(parseForwardedProtocol([...leadingEmpty, first, ...trailing])).toBe(first.toLowerCase());
  },
);

it.prop([
  fc.array(fc.stringMatching(/^[a-z0-9_:/-]{1,16}$/), { maxLength: 8 }),
  fc.uniqueArray(fc.constantFrom("x-next-cache-tags", "X-Next-Cache-Tags", "X-NEXT-CACHE-TAGS"), {
    minLength: 1,
    maxLength: 3,
  }),
])(
  "nextCacheTags extracts every trimmed non-empty tag across case variants and array values",
  (tags, keys) => {
    const headers: Record<string, unknown> = {};
    const expected: string[] = [];
    for (const [idx, key] of keys.entries()) {
      const slice = tags.filter((_, i) => i % keys.length === idx);
      headers[key] = idx % 2 === 0 ? slice.join(" , ") : slice.map((t) => ` ${t} `);
      expected.push(...slice);
    }
    expect(nextCacheTags(headers).sort()).toEqual(expected.sort());
  },
);

it.prop([
  fc.dictionary(fc.stringMatching(/^[a-zA-Z0-9_]{1,10}$/), fc.stringMatching(/^[a-z0-9$-]{1,12}$/)),
  fc.array(fc.stringMatching(/^[a-z]{1,6}$/), { maxLength: 4 }),
])(
  "sanitizeRouteMatches and filterInternalQuery strip all $nxtP sentinels and internal keys",
  (userEntries, sentinelNames) => {
    const combined: Record<string, string> = { ...userEntries };
    for (const name of sentinelNames) {
      combined[`nxtP${name}`] = `$nxtP${name}`;
      combined[`pos_${name}`] = `$nxtP${name}`;
    }
    const sanitized = sanitizeRouteMatches(combined);
    if (sanitized) {
      for (const value of Object.values(sanitized)) {
        expect(value.startsWith("$nxtP")).toBe(false);
      }
    }
    const filtered = filterInternalQuery({ ...combined, _rsc: "abc" });
    expect(filtered).toBeDefined();
    for (const [k, v] of Object.entries(filtered!)) {
      expect(k.startsWith("nxtP")).toBe(false);
      expect(k).not.toBe("_rsc");
      expect(String(v).startsWith("$nxtP")).toBe(false);
    }
  },
);

const cookieNameArb = fc.stringMatching(/^[a-z]{1,8}$/);
const cookiePartArb = fc.oneof(
  cookieNameArb, // valueless segment without '='
  fc
    .tuple(cookieNameArb, fc.stringMatching(/^[a-z0-9=_-]{0,12}$/), fc.boolean(), fc.boolean())
    .map(([k, v, spaceEq, quoted]) => {
      const val = quoted ? `"${v}"` : v;
      return spaceEq ? `${k} = ${val}` : `${k}=${val}`;
    }),
);

it.prop([fc.array(cookiePartArb, { minLength: 1, maxLength: 6 }), cookieNameArb], {
  examples: [
    [["session", "session=real"], "session"],
    [["session = real"], "session"],
  ],
})(
  "matchesMiddleware cookie conditions agree with Next's own cookie parser across valueless segments and spacing",
  (parts, targetKey) => {
    const cookieHeader = parts.join("; ");
    const parsedByNext = parseNextCookie(cookieHeader);
    const nextValue = Object.hasOwn(parsedByNext, targetKey) ? parsedByNext[targetKey] : undefined;
    const expectedPresent = Boolean(nextValue);

    const url = new URL("https://example.org/protected");
    const headers = new Headers({ cookie: cookieHeader });
    const hasMatch = matchesMiddleware(
      [{ regexp: "^/protected$", has: [{ type: "cookie", key: targetKey }] }],
      url,
      headers,
    );
    const missingMatch = matchesMiddleware(
      [{ regexp: "^/protected$", missing: [{ type: "cookie", key: targetKey }] }],
      url,
      headers,
    );
    expect(hasMatch).toBe(expectedPresent);
    expect(missingMatch).toBe(!expectedPresent);
  },
);
