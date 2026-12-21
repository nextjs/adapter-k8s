// Track 4: Systematic mutation & trust-boundary audit tests covering the four
// security-critical modules:
//   - src/pool-server/ssrf.ts
//   - src/routing-common.ts
//   - src/pool-server/websocket-upgrade.ts
//   - src/composition-plan/parse.ts
//
// Each describe block pairs (a) boundary/mutation-killing assertions that guard
// existing security invariants with (b) targeted regression tests for newly
// discovered trust-boundary defects.
import { createServer, type IncomingMessage } from "node:http";
import { Duplex, PassThrough } from "node:stream";
import dns from "node:dns/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyIpAddress,
  createPinnedLookup,
  DEFAULT_EXTERNAL_REWRITE_POLICY,
  hostResolvesAllowed,
  hostResolvesToPublicOnly,
  isAddressAllowed,
  PUBLIC_ONLY_POLICY,
  validateExternalRewriteTarget,
} from "../../src/pool-server/ssrf.js";
import {
  computeDispatchProof,
  DISPATCH_PROOF_MAX_AGE_MS,
  DISPATCH_PROOF_MAX_SKEW_MS,
  dispatchProofInputsFromRequest,
  EDGE_STRIPPED_REQUEST_HEADERS,
  fitsPoolHeaderBudget,
  headerBlockBytes,
  hydratePreviewModeConditions,
  INTERNAL_DISPATCH_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_SECRET_HEADER,
  lookupPool,
  matchesMiddleware,
  middlewareMayCoverPath,
  normalizeMatchedPathname,
  parseDispatchProof,
  parseRequestUrl,
  POOL_HEADER_BUDGET_RESERVE_BYTES,
  POOL_MAX_HEADER_BYTES,
  preferConcreteOutput,
  prepareMiddlewareOverrideResponse,
  prepareRequest,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  PREVIEW_MODE_ID_PLACEHOLDER,
  ROUTE_GRAPH_ROUTE_PHASES,
  routeGraphUsesPreviewPlaceholder,
  unsafeConditionPattern,
  unsafeSourceRegexPattern,
  UNTRUSTED_NEXT_REQUEST_HEADERS,
  verifyDispatchProof,
  type MiddlewareMatcher,
} from "../../src/routing-common.js";
import { handleWebSocketUpgrade } from "../../src/pool-server/websocket-upgrade.js";
import { applyIncomingRequestTrustBoundary } from "../../src/pool-server/server.js";
import { parseCompositionPlan } from "../../src/composition-plan/parse.js";

afterEach(() => {
  vi.restoreAllMocks();
});

// =============================================================================
// 1. src/pool-server/ssrf.ts
// =============================================================================
describe("Track 4: ssrf.ts trust boundaries & mutation guards", () => {
  describe("exact IPv4 CIDR off-by-one boundaries", () => {
    it.each([
      // 0.0.0.0/8 unspecified
      ["0.0.0.0", "unspecified"],
      ["0.255.255.255", "unspecified"],
      ["1.0.0.0", "public"],
      // 10.0.0.0/8 private
      ["9.255.255.255", "public"],
      ["10.0.0.0", "private"],
      ["10.255.255.255", "private"],
      ["11.0.0.0", "public"],
      // 100.64.0.0/10 CGNAT private
      ["100.63.255.255", "public"],
      ["100.64.0.0", "private"],
      ["100.127.255.255", "private"],
      ["100.128.0.0", "public"],
      // 127.0.0.0/8 loopback
      ["126.255.255.255", "public"],
      ["127.0.0.0", "loopback"],
      ["127.255.255.255", "loopback"],
      ["128.0.0.0", "public"],
      // 169.254.0.0/16 link-local & 169.254.169.254 metadata
      ["169.253.255.255", "public"],
      ["169.254.0.0", "linkLocal"],
      ["169.254.169.253", "linkLocal"],
      ["169.254.169.254", "metadata"],
      ["169.254.169.255", "linkLocal"],
      ["169.254.255.255", "linkLocal"],
      ["169.255.0.0", "public"],
      // 172.16.0.0/12 private
      ["172.15.255.255", "public"],
      ["172.16.0.0", "private"],
      ["172.31.255.255", "private"],
      ["172.32.0.0", "public"],
      // 192.0.0.0/24 IETF protocol assignments with .9/.10 global exceptions
      ["192.0.0.0", "reserved"],
      ["192.0.0.8", "reserved"],
      ["192.0.0.9", "public"],
      ["192.0.0.10", "public"],
      ["192.0.0.11", "reserved"],
      ["192.0.0.255", "reserved"],
      // 192.168.0.0/16 private
      ["192.167.255.255", "public"],
      ["192.168.0.0", "private"],
      ["192.168.255.255", "private"],
      ["192.169.0.0", "public"],
      // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
      ["223.255.255.255", "public"],
      ["224.0.0.0", "reserved"],
      ["240.0.0.0", "reserved"],
      ["255.255.255.255", "reserved"],
    ] as const)("classifies %s as %s", (ip, expected) => {
      expect(classifyIpAddress(ip)).toBe(expected);
    });
  });

  describe("exact IPv6 CIDR off-by-one boundaries", () => {
    it.each([
      // AWS EC2 IPv6 IMDS exact /128 inside ULA
      ["fd00:ec2::253", "private"],
      ["fd00:ec2::254", "metadata"],
      ["fd00:ec2::255", "private"],
      ["fd00:ec2:0:1::254", "private"],
      // Link-local fe80::/10
      ["fe7f:ffff::1", "reserved"],
      ["fe80::", "linkLocal"],
      ["febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "linkLocal"],
      ["fec0::1", "reserved"],
      // ULA fc00::/7
      ["fbff:ffff::1", "reserved"],
      ["fc00::", "private"],
      ["fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "private"],
      ["fe00::1", "reserved"],
      // Global unicast 2000::/3 and documentation 3fff::/20
      ["1fff:ffff::1", "reserved"],
      ["2000::1", "public"],
      ["3fff::", "reserved"],
      ["3fff:0fff:ffff::1", "reserved"],
      ["3fff:1000::1", "public"],
      ["4000::", "reserved"],
      // 2001::/23 protocol assignments & global exceptions
      ["2001::1", "reserved"], // Teredo 2001:0::/32
      ["2001:1::1", "public"],
      ["2001:1::2", "public"],
      ["2001:1::3", "public"],
      ["2001:1::4", "reserved"],
      ["2001:1:1::1", "reserved"],
      ["2001:2::1", "reserved"],
      ["2001:3::1", "public"],
      ["2001:4:112::1", "public"],
      ["2001:4:113::1", "reserved"],
      ["2001:10::1", "reserved"],
      ["2001:1f::1", "reserved"],
      ["2001:20::1", "public"],
      ["2001:2f::1", "public"],
      ["2001:30::1", "public"],
      ["2001:3f::1", "public"],
      ["2001:40::1", "reserved"],
      ["2001:1ff::1", "reserved"],
      ["2001:200::1", "public"],
      ["2001:db7::1", "public"],
      ["2001:db8::1", "reserved"],
      ["2001:db9::1", "public"],
      // RFC 2765 IPv4-translated ::ffff:0:a.b.c.d
      ["::ffff:0:169.254.169.254", "reserved"],
      ["::ffff:0:8.8.8.8", "reserved"],
      // Non-zero word in IPv4-mapped prefix
      ["0:0:0:0:1:ffff:a9fe:a9fe", "reserved"],
    ] as const)("classifies %s as %s", (ip, expected) => {
      expect(classifyIpAddress(ip)).toBe(expected);
    });
  });

  it("blocks RFC 8215 local-use NAT64 prefix (64:ff9b:1::/48) under default external-rewrite policy", () => {
    // RFC 8215 local-use NAT64 can embed IMDS (169.254.169.254) or loopback (127.0.0.1).
    // Classifying 64:ff9b:1::/48 as "private" allows it under DEFAULT_EXTERNAL_REWRITE_POLICY.
    expect(isAddressAllowed("64:ff9b:1::169.254.169.254", DEFAULT_EXTERNAL_REWRITE_POLICY)).toBe(
      false,
    );
    expect(isAddressAllowed("64:ff9b:1::127.0.0.1", DEFAULT_EXTERNAL_REWRITE_POLICY)).toBe(false);
    expect(validateExternalRewriteTarget(new URL("http://[64:ff9b:1::169.254.169.254]/")).ok).toBe(
      false,
    );
  });

  describe("hostResolvesAllowed & hostResolvesToPublicOnly fail-closed invariants", () => {
    it("fails closed when DNS returns an empty record set", async () => {
      vi.spyOn(dns, "lookup").mockResolvedValue([] as any);
      expect(await hostResolvesAllowed("empty.example", DEFAULT_EXTERNAL_REWRITE_POLICY)).toBe(
        false,
      );
      expect(await hostResolvesToPublicOnly("empty.example")).toBe(false);
    });

    it("fails closed when DNS returns a mix of public and blocked addresses (every, not some)", async () => {
      vi.spyOn(dns, "lookup").mockResolvedValue([
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ] as any);
      expect(await hostResolvesAllowed("mixed.example", DEFAULT_EXTERNAL_REWRITE_POLICY)).toBe(
        false,
      );
      expect(await hostResolvesToPublicOnly("mixed.example")).toBe(false);
    });

    it("fails closed when DNS lookup throws", async () => {
      vi.spyOn(dns, "lookup").mockRejectedValue(new Error("ENOTFOUND"));
      expect(await hostResolvesToPublicOnly("nxdomain.example")).toBe(false);
    });

    it("evaluates bracketed IPv6 literals directly without invoking DNS", async () => {
      const spy = vi.spyOn(dns, "lookup");
      expect(await hostResolvesToPublicOnly("[::1]")).toBe(false);
      expect(await hostResolvesToPublicOnly("[2606:2800:220:1:248:1893:25c8:1946]")).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("createPinnedLookup literal, family, and error branches", () => {
    it("blocks disallowed IP literals and allows permitted ones for both all=false and all=true", async () => {
      const lookup = createPinnedLookup(PUBLIC_ONLY_POLICY);
      await expect(
        new Promise((resolve, reject) =>
          lookup("[fd00:ec2::254]", {}, (err, addr) => (err ? reject(err) : resolve(addr))),
        ),
      ).rejects.toMatchObject({ code: "EAI_FAIL" });

      const single = await new Promise((resolve, reject) =>
        lookup("93.184.216.34", {}, (err, addr, family) =>
          err ? reject(err) : resolve({ addr, family }),
        ),
      );
      expect(single).toEqual({ addr: "93.184.216.34", family: 4 });

      const all = await new Promise((resolve, reject) =>
        lookup("93.184.216.34", { all: true }, (err, addrs) =>
          err ? reject(err) : resolve(addrs),
        ),
      );
      expect(all).toEqual([{ address: "93.184.216.34", family: 4 }]);
    });

    it("respects options.family on IP literal hostnames (rejecting family mismatch)", async () => {
      const lookup = createPinnedLookup(PUBLIC_ONLY_POLICY);
      await expect(
        new Promise((resolve, reject) =>
          lookup("93.184.216.34", { family: 6 }, (err, addr) =>
            err ? reject(err) : resolve(addr),
          ),
        ),
      ).rejects.toMatchObject({ code: "EAI_FAIL" });
    });

    it("supports string family 'IPv4', rejects empty DNS results, and propagates DNS errors", async () => {
      const lookup = createPinnedLookup(PUBLIC_ONLY_POLICY);
      vi.spyOn(dns, "lookup").mockResolvedValueOnce([
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        { address: "93.184.216.34", family: 4 },
      ] as any);
      const v4 = await new Promise((resolve, reject) =>
        lookup("dual.example", { family: "IPv4" as unknown as number }, (err, addr, family) =>
          err ? reject(err) : resolve({ addr, family }),
        ),
      );
      expect(v4).toEqual({ addr: "93.184.216.34", family: 4 });

      vi.spyOn(dns, "lookup").mockResolvedValueOnce([] as any);
      await expect(
        new Promise((resolve, reject) =>
          lookup("empty.example", {}, (err, addr) => (err ? reject(err) : resolve(addr))),
        ),
      ).rejects.toMatchObject({ code: "EAI_FAIL" });

      vi.spyOn(dns, "lookup").mockRejectedValueOnce(
        Object.assign(new Error("dns failure"), { code: "ENOTFOUND" }),
      );
      await expect(
        new Promise((resolve, reject) =>
          lookup("err.example", {}, (err, addr) => (err ? reject(err) : resolve(addr))),
        ),
      ).rejects.toMatchObject({ code: "ENOTFOUND" });
    });
  });

  it("validateExternalRewriteTarget rejects username-only, password-only, and enforces allowLoopback without relaxing metadata", () => {
    expect(validateExternalRewriteTarget(new URL("https://user@example.com/")).ok).toBe(false);
    expect(validateExternalRewriteTarget(new URL("https://:secret@example.com/")).ok).toBe(false);
    const loopPolicy = { mode: "external-rewrite" as const, allowLoopback: true };
    expect(validateExternalRewriteTarget(new URL("http://[::1]:3000/"), loopPolicy).ok).toBe(true);
    expect(validateExternalRewriteTarget(new URL("http://[fd00:ec2::254]/"), loopPolicy).ok).toBe(
      false,
    );
  });
});

// =============================================================================
// 2. src/routing-common.ts
// =============================================================================
describe("Track 4: routing-common.ts trust boundaries & mutation guards", () => {
  it("headerBlockBytes measures UTF-8 bytes and fitsPoolHeaderBudget enforces exact <= boundary", () => {
    const budget = POOL_MAX_HEADER_BYTES - POOL_HEADER_BUDGET_RESERVE_BYTES;
    expect(fitsPoolHeaderBudget(budget)).toBe(true);
    expect(fitsPoolHeaderBudget(budget + 1)).toBe(false);
    // "x" (1) + "🎉" (4 UTF-8 bytes, 2 UTF-16 code units) + ": \r\n" (4) = 9 bytes
    expect(headerBlockBytes([["x", "🎉"]])).toBe(9);
  });

  it("EDGE_STRIPPED_REQUEST_HEADERS is a superset of every internal/untrusted/credential request header", () => {
    const stripped = new Set(EDGE_STRIPPED_REQUEST_HEADERS);
    for (const h of [
      ...INTERNAL_DISPATCH_HEADERS,
      ...UNTRUSTED_NEXT_REQUEST_HEADERS,
      ...PRERENDER_REVALIDATE_REQUEST_HEADERS,
      INTERNAL_SECRET_HEADER,
      INTERNAL_DISPATCH_PROOF_HEADER,
    ]) {
      expect(stripped.has(h), `missing ${h}`).toBe(true);
    }
  });

  describe("dispatch proof parsing & verification boundaries", () => {
    const SECRET = "track4-dispatch-secret";
    const NOW = 1_800_000_000_000;

    it("rejects uppercase hex, 16-digit timestamps, and leading-zero issuedAt tampering", () => {
      const mac = "a".repeat(64);
      expect(parseDispatchProof(`v3.${"9".repeat(15)}.-.${mac}`)).toBeDefined();
      expect(parseDispatchProof(`v3.${"9".repeat(16)}.-.${mac}`)).toBeUndefined();
      expect(parseDispatchProof(`v3.${NOW}.-.${"A".repeat(64)}`)).toBeUndefined();
      expect(parseDispatchProof(`v3.${NOW}.${"A".repeat(64)}.${mac}`)).toBeUndefined();

      const req = { method: "GET", target: "/x", headers: { host: "example.com" } };
      const valid = computeDispatchProof(
        SECRET,
        dispatchProofInputsFromRequest(req, { issuedAtMs: NOW }),
      );
      const [, ts, digest, sig] = valid.split(".") as [string, string, string, string];
      expect(
        verifyDispatchProof(SECRET, req, `v3.0${ts}.${digest}.${sig}`, { nowMs: NOW }),
      ).toEqual({ trusted: false, reason: "mismatch" });
    });

    it("rejects declared body digests on HEAD, lowercase head, and defaulted (undefined) GET", () => {
      for (const method of ["HEAD", "head", undefined]) {
        const req = { method, target: "/doc", headers: { host: "example.com" } };
        const proof = computeDispatchProof(
          SECRET,
          dispatchProofInputsFromRequest(req, {
            issuedAtMs: NOW,
            body: Buffer.from("unexpected"),
          }),
        );
        expect(verifyDispatchProof(SECRET, req, proof, { nowMs: NOW })).toEqual({
          trusted: false,
          reason: "body-unexpected",
        });
      }
    });

    it("binds PRERENDER_REVALIDATE_REQUEST_HEADERS unconditionally even with no buildHeaderNames", () => {
      const baseHeaders = {
        host: "example.com",
        "x-output-id": "/page",
        "x-mw-evaluated": "ran",
      };
      const req = { method: "GET", target: "/page", headers: baseHeaders };
      const proof = computeDispatchProof(
        SECRET,
        dispatchProofInputsFromRequest(req, { issuedAtMs: NOW }),
      );
      for (const header of PRERENDER_REVALIDATE_REQUEST_HEADERS) {
        expect(
          verifyDispatchProof(
            SECRET,
            { ...req, headers: { ...baseHeaders, [header]: "forged-preview-id" } },
            proof,
            { nowMs: NOW },
          ),
        ).toEqual({ trusted: false, reason: "mismatch" });
      }
    });

    it("enforces exact inclusive boundaries on MAX_AGE and MAX_SKEW", () => {
      const req = { method: "POST", target: "/a", headers: { host: "example.com" } };
      const proof = computeDispatchProof(
        SECRET,
        dispatchProofInputsFromRequest(req, { issuedAtMs: NOW }),
      );
      expect(
        verifyDispatchProof(SECRET, req, proof, { nowMs: NOW + DISPATCH_PROOF_MAX_AGE_MS }).trusted,
      ).toBe(true);
      expect(
        verifyDispatchProof(SECRET, req, proof, { nowMs: NOW + DISPATCH_PROOF_MAX_AGE_MS + 1 }),
      ).toEqual({ trusted: false, reason: "stale" });
      expect(
        verifyDispatchProof(SECRET, req, proof, { nowMs: NOW - DISPATCH_PROOF_MAX_SKEW_MS })
          .trusted,
      ).toBe(true);
      expect(
        verifyDispatchProof(SECRET, req, proof, { nowMs: NOW - DISPATCH_PROOF_MAX_SKEW_MS - 1 }),
      ).toEqual({ trusted: false, reason: "premature" });
    });
  });

  describe("preview-mode placeholder redaction & hydration", () => {
    it("escapes regex metacharacters in previewModeId and never matches un-hydrated placeholder", () => {
      const rawMatchers: MiddlewareMatcher[] = [
        {
          regexp: "^/secret$",
          has: [{ type: "cookie", key: "__prerender_bypass", value: PREVIEW_MODE_ID_PLACEHOLDER }],
        },
      ];
      // Un-hydrated: never matches — even via URL query param where %0A decodes to \n
      const rawQueryMatcher: MiddlewareMatcher[] = [
        {
          regexp: "^/secret$",
          has: [{ type: "query", key: "bypass", value: PREVIEW_MODE_ID_PLACEHOLDER }],
        },
      ];
      expect(
        matchesMiddleware(
          rawQueryMatcher,
          new URL(
            `http://example.com/secret?bypass=${encodeURIComponent(PREVIEW_MODE_ID_PLACEHOLDER)}`,
          ),
          new Headers(),
        ),
      ).toBe(false);
      expect(
        matchesMiddleware(
          rawMatchers,
          new URL("http://example.com/secret"),
          new Headers({ cookie: "__prerender_bypass=anything" }),
        ),
      ).toBe(false);

      // Hydrated with regex metacharacters: matches only exact literal, not wildcard
      const hydrated = hydratePreviewModeConditions(rawMatchers, "id.with+regex*(chars)$");
      expect(rawMatchers[0]!.has![0]!.value).toBe(PREVIEW_MODE_ID_PLACEHOLDER); // not mutated
      expect(
        matchesMiddleware(
          hydrated,
          new URL("http://example.com/secret"),
          new Headers({ cookie: "__prerender_bypass=id.with+regex*(chars)$" }),
        ),
      ).toBe(true);
      expect(
        matchesMiddleware(
          hydrated,
          new URL("http://example.com/secret"),
          new Headers({ cookie: "__prerender_bypass=idXwith+regex*(chars)$" }),
        ),
      ).toBe(false);
    });

    it("routeGraphUsesPreviewPlaceholder detects placeholder across every route phase and polarity", () => {
      for (const phase of ROUTE_GRAPH_ROUTE_PHASES) {
        for (const polarity of ["has", "missing"] as const) {
          const graph: Record<string, unknown> = {
            [phase]: [
              { [polarity]: [{ type: "cookie", key: "k", value: PREVIEW_MODE_ID_PLACEHOLDER }] },
            ],
          };
          expect(routeGraphUsesPreviewPlaceholder(graph), `${phase}.${polarity}`).toBe(true);
        }
      }
      expect(routeGraphUsesPreviewPlaceholder(null)).toBe(false);
      expect(
        routeGraphUsesPreviewPlaceholder({
          beforeFiles: [{ has: [{ type: "cookie", key: "k", value: "normal" }] }],
        }),
      ).toBe(false);
    });
  });

  describe("ReDoS guards: unsafeConditionPattern & unsafeSourceRegexPattern", () => {
    it("enforces exact 4096-character limit and rejects named backreferences", () => {
      // Exact 4096-char ceiling: 4096 passes the length check (does not hit 4096-char error),
      // while 4097 triggers the length-limit guard before automaton analysis.
      expect(unsafeConditionPattern("a".repeat(4096)) ?? "").not.toMatch(/4096-character/);
      expect(unsafeConditionPattern("a".repeat(4097))).toMatch(/4096-character/);
      expect(unsafeSourceRegexPattern(`^/${"a".repeat(4093)}$`) ?? "").not.toMatch(
        /4096-character/,
      );
      expect(unsafeSourceRegexPattern(`^/${"a".repeat(4094)}$`)).toMatch(/4096-character/);
      expect(unsafeConditionPattern("(?<g>a)\\k<g>")).not.toBeNull();
      expect(unsafeSourceRegexPattern("^(?<g>a)\\k<g>$")).not.toBeNull();
    });

    it("distinguishes group-prefix '?' from inner quantifiers and catches nested/inline-flag ReDoS", () => {
      expect(unsafeConditionPattern("(?:ab)+")).toBeNull();
      expect(unsafeConditionPattern("(aa?)+")).not.toBeNull();
      expect(unsafeConditionPattern("((a|b))+")).not.toBeNull();
      expect(unsafeConditionPattern("(?:a\\|b)+")).toBeNull();
      expect(unsafeConditionPattern("(?:[|])+")).toBeNull();
      expect(unsafeSourceRegexPattern("^(?i:(a+)+)$")).not.toBeNull();
      expect(unsafeSourceRegexPattern("^(?<slug>(a+)+)$")).not.toBeNull();
    });
  });

  describe("middlewareMayCoverPath with i18n, prepareRequest, and prepareMiddlewareOverrideResponse", () => {
    it("covers unprefixed public URLs when i18n matchers are locale-prefixed, while skipping /_next and /api", () => {
      const matchers: MiddlewareMatcher[] = [{ regexp: "^/(?:en|fr)/admin$" }];
      const opts = { i18n: { locales: ["en", "fr"], defaultLocale: "en" } };
      expect(middlewareMayCoverPath(matchers, new URL("http://ex.com/admin"), opts)).toBe(true);
      expect(middlewareMayCoverPath(matchers, new URL("http://ex.com/_next/admin"), opts)).toBe(
        false,
      );
      expect(middlewareMayCoverPath(matchers, new URL("http://ex.com/api/admin"), opts)).toBe(
        false,
      );
    });

    it("prepareRequest strips spoofed x-middleware-* except x-middleware-prefetch, 400s bad % escapes, and 308s // without open redirect", () => {
      const headers = new Headers({
        "x-middleware-set-cookie": "evil=1",
        "x-middleware-custom": "evil",
        "x-middleware-prefetch": "1",
      });
      const ok = prepareRequest(new URL("http://example.com/page"), headers, { basePath: "" });
      expect(ok.kind).toBe("ok");
      expect(headers.has("x-middleware-set-cookie")).toBe(false);
      expect(headers.has("x-middleware-custom")).toBe(false);
      expect(headers.get("x-middleware-prefetch")).toBe("1");

      expect(
        prepareRequest(new URL("http://example.com/%E0%A4%A"), new Headers(), { basePath: "" }),
      ).toEqual({ kind: "error", status: 400 });

      const collapsed = prepareRequest(
        parseRequestUrl("//evil.example/secret", "example.com"),
        new Headers(),
        { basePath: "" },
      );
      expect(collapsed.kind).toBe("redirect");
      if (collapsed.kind === "redirect") {
        expect(collapsed.status).toBe(308);
        expect(collapsed.url.origin).toBe("http://example.com");
        expect(collapsed.url.pathname).toBe("/evil.example/secret");
      }
    });

    it("prepareMiddlewareOverrideResponse clears all request headers on empty/whitespace override header", () => {
      const reqHeaders = new Headers({ authorization: "Bearer secret", "x-user": "alice" });
      const res = new Response(null, {
        status: 200,
        headers: {
          "x-middleware-override-headers": "   ",
          "x-middleware-request-x-spoof": "1",
          "x-middleware-next": "1",
        },
      });
      const out = prepareMiddlewareOverrideResponse(res, reqHeaders);
      expect([...reqHeaders.keys()]).toEqual([]);
      expect(out.headers.has("x-middleware-override-headers")).toBe(false);
      expect(out.headers.has("x-middleware-request-x-spoof")).toBe(false);
      expect(out.headers.get("x-middleware-next")).toBe("1");
    });
  });

  describe("parseRequestUrl authority validation", () => {
    it("rejects non-origin-form request targets", () => {
      for (const badTarget of ["http://evil.example/x", "https://evil.example/", "*", "relative"]) {
        expect(() => parseRequestUrl(badTarget, "example.com")).toThrow(/origin-form/);
      }
    });

    it.each([
      ["ex\tample.com", "embedded tab silently stripped by WHATWG URL"],
      ["example.com\r\n", "trailing CRLF silently stripped by WHATWG URL"],
      ["example.com\x00", "trailing NUL silently stripped by WHATWG URL"],
      ["example.com ", "trailing space silently stripped by WHATWG URL"],
      ["example.com:", "trailing colon with empty port"],
      ["example.com,evil.com", "comma-folded duplicate Host header"],
    ])("parseRequestUrl rejects malformed Host %j (%s)", (badHost) => {
      expect(() => parseRequestUrl("/admin", badHost)).toThrow(/malformed Host header/);
    });
  });

  describe("Object.prototype property lookups on poolAssignments", () => {
    it("lookupPool, preferConcreteOutput, and normalizeMatchedPathname do not resolve Object.prototype keys", () => {
      const assignments: Record<string, string> = { "/[slug]": "ssr", default: "ssr" };
      expect(lookupPool(assignments, undefined, "toString")).toBe("ssr");
      expect(preferConcreteOutput("toString", "/[slug]", assignments)).toBeUndefined();
      expect(normalizeMatchedPathname("constructor", { "/about": "ssr" })).toBe("constructor");
      // Verify lookupPool never returns a Function from Object.prototype
      expect(typeof lookupPool({ "/about": "ssr" }, undefined, "constructor")).toBe("string");
    });
  });
});

// =============================================================================
// 3. src/pool-server/websocket-upgrade.ts
// =============================================================================
describe("Track 4: websocket-upgrade.ts trust boundaries & mutation guards", () => {
  function captureSocket() {
    const socket = new PassThrough();
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    return { socket, text: () => Buffer.concat(chunks).toString("latin1") };
  }

  function makeReq(
    url = "/ws",
    overrides: Record<string, string | string[] | undefined> = {},
    rawHeadersOverride?: string[],
  ): IncomingMessage {
    const headers: Record<string, string | string[] | undefined> = {
      host: "example.com",
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
      ...overrides,
    };
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) delete headers[k];
    }
    const rawHeaders =
      rawHeadersOverride ??
      Object.entries(headers).flatMap(([k, v]) =>
        Array.isArray(v) ? v.flatMap((entry) => [k, entry]) : [k, v!],
      );
    return {
      method: "GET",
      httpVersion: "1.1",
      url,
      headers,
      rawHeaders,
      socket: { encrypted: false },
    } as unknown as IncomingMessage;
  }

  function makeDeps(
    options: {
      resolution?: Record<string, unknown>;
      upgradeHandler?: ((...args: any[]) => unknown) | undefined;
      allowedOrigins?: string[];
    } = {},
  ) {
    const resolve = vi.fn(
      async () =>
        ({
          kind: "route",
          pool: "default",
          matchedPathname: "/ws",
          routeMatches: {},
          resolvedHeaders: undefined,
          ...options.resolution,
        }) as any,
    );
    const upgradeHandler =
      options.upgradeHandler ?? vi.fn(async () => ({ upgraded: true, statusCode: 101 }));
    return {
      deps: {
        resolve,
        handlerLoader: {
          has: vi.fn(() => true),
          get: vi.fn(() => ({ runtime: "nodejs", type: "APP_ROUTE" })),
          loadUpgrade: vi.fn(async () => upgradeHandler),
        } as any,
        poolName: "default",
        releaseName: "app",
        buildId: "b1",
        webSocketRegistryScope: {},
        ...(options.allowedOrigins !== undefined
          ? { webSocketAllowedOrigins: options.allowedOrigins }
          : {}),
      },
      resolve,
      upgradeHandler,
    };
  }

  describe("RFC 6455 handshake & Origin mutation guards", () => {
    it("rejects non-HTTP/1.1 with 400 and non-GET with 405 Allow: GET", async () => {
      const { deps, resolve } = makeDeps();
      const http10 = makeReq();
      (http10 as any).httpVersion = "1.0";
      const s1 = captureSocket();
      expect(await handleWebSocketUpgrade(deps, http10, s1.socket, Buffer.alloc(0))).toBe(
        "rejected",
      );
      expect(s1.text()).toContain("HTTP/1.1 400");

      const post = makeReq();
      (post as any).method = "POST";
      const s2 = captureSocket();
      expect(await handleWebSocketUpgrade(deps, post, s2.socket, Buffer.alloc(0))).toBe("rejected");
      expect(s2.text()).toContain("HTTP/1.1 405");
      expect(s2.text().toLowerCase()).toContain("allow: get");
      expect(resolve).not.toHaveBeenCalled();
    });

    it("rejects duplicate singular headers in rawHeaders (host, upgrade, key, version, origin)", async () => {
      const { deps, resolve } = makeDeps();
      const basePairs = [
        "host",
        "example.com",
        "connection",
        "Upgrade",
        "upgrade",
        "websocket",
        "sec-websocket-key",
        "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version",
        "13",
      ];
      for (const [dupName, dupVal, expectedStatus] of [
        ["host", "evil.com", 400],
        ["upgrade", "websocket", 400],
        ["sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==", 400],
        ["sec-websocket-version", "13", 426],
        ["origin", "http://example.com", 400],
      ] as const) {
        const extra =
          dupName === "origin"
            ? ["origin", "http://example.com", "origin", "http://evil.com"]
            : [dupName, dupVal];
        const req = makeReq("/ws", {}, [...basePairs, ...extra]);
        const { socket, text } = captureSocket();
        expect(await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0))).toBe("rejected");
        expect(text()).toContain(`HTTP/1.1 ${expectedStatus}`);
      }
      expect(resolve).not.toHaveBeenCalled();
    });

    it("rejects missing/non-upgrade Connection, multi-token Upgrade, bad Sec-WebSocket-Protocol, and bad Sec-WebSocket-Key lengths", async () => {
      const { deps, resolve } = makeDeps();
      for (const overrides of [
        { connection: "keep-alive" },
        { connection: undefined },
        { upgrade: "websocket, h2c" },
        { "sec-websocket-protocol": "" },
        { "sec-websocket-protocol": "chat, " },
        { "sec-websocket-protocol": "bad/token" },
        { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZ==" }, // 21 chars
        { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQE==" }, // 23 chars
      ]) {
        const { socket, text } = captureSocket();
        expect(
          await handleWebSocketUpgrade(deps, makeReq("/ws", overrides), socket, Buffer.alloc(0)),
        ).toBe("rejected");
        expect(text()).toContain("HTTP/1.1 400");
      }
      expect(resolve).not.toHaveBeenCalled();
    });

    it.each([
      "null",
      "http://example.com/",
      "http://example.com:80",
      "http://EXAMPLE.COM",
      "ws://example.com",
      "file://",
      "http://*.example.com",
    ])("rejects non-canonical or unsafe Origin %j with 403", async (badOrigin) => {
      const { deps, resolve } = makeDeps({ allowedOrigins: ["http://example.com"] });
      const { socket, text } = captureSocket();
      expect(
        await handleWebSocketUpgrade(
          deps,
          makeReq("/ws", { origin: badOrigin }),
          socket,
          Buffer.alloc(0),
        ),
      ).toBe("rejected");
      expect(text()).toContain("HTTP/1.1 403");
      expect(resolve).not.toHaveBeenCalled();
    });

    it("enforces generatedUpgradeDisposition outcome consistency and 100..599 status boundaries", async () => {
      for (const badOutcome of [
        { upgraded: true, statusCode: 200 },
        { upgraded: false, statusCode: 101 },
        { upgraded: false, statusCode: 99 },
        { upgraded: false, statusCode: 600 },
        { upgraded: false, statusCode: 401.5 },
      ]) {
        const { deps } = makeDeps({ upgradeHandler: async () => badOutcome });
        const { socket } = captureSocket();
        await expect(
          handleWebSocketUpgrade(deps, makeReq(), socket, Buffer.alloc(0)),
        ).rejects.toThrow(TypeError);
        socket.destroy();
      }
      for (const edgeStatus of [100, 599]) {
        const { deps } = makeDeps({
          upgradeHandler: async () => ({ upgraded: false, statusCode: edgeStatus }),
        });
        const { socket } = captureSocket();
        expect(await handleWebSocketUpgrade(deps, makeReq(), socket, Buffer.alloc(0))).toBe(
          "rejected",
        );
        socket.destroy();
      }
    });

    it("enforces exact 1 MiB MAX_REJECTION_BODY_BYTES boundary on middleware rejection bodies", async () => {
      const exactBody = new Uint8Array(1024 * 1024);
      const okCase = makeDeps({
        resolution: {
          kind: "middleware-response",
          response: new Response(exactBody, { status: 403 }),
        },
      });
      const sOk = captureSocket();
      expect(
        await handleWebSocketUpgrade(okCase.deps, makeReq(), sOk.socket, Buffer.alloc(0)),
      ).toBe("rejected");
      expect(sOk.text()).toContain("Content-Length: 1048576\r\n");

      const tooBigBody = new Uint8Array(1024 * 1024 + 1);
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const bigCase = makeDeps({
          resolution: {
            kind: "middleware-response",
            response: new Response(tooBigBody, { status: 403 }),
          },
        });
        const sBig = captureSocket();
        expect(
          await handleWebSocketUpgrade(bigCase.deps, makeReq(), sBig.socket, Buffer.alloc(0)),
        ).toBe("rejected");
        expect(sBig.socket.destroyed).toBe(true);
        expect(sBig.text()).toBe("");
      } finally {
        errSpy.mockRestore();
      }
    });
  });

  it("rejects Host header containing trailing C0 control bytes (e.g. \\x01, \\x00) with 400", async () => {
    // \x01 is not matched by /\s/, is stripped by WHATWG URL, and is accepted by undici Headers,
    // so the upgrade bypasses validation and reaches upgradeHandler (accepted-local)!
    const { deps, resolve } = makeDeps();
    const req = makeReq("/ws", {
      host: "example.com\x01",
      origin: "http://example.com",
    });
    const { socket, text } = captureSocket();
    expect(await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0))).toBe("rejected");
    expect(text()).toContain("HTTP/1.1 400");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("Connection header nomination on cross-pool upgrade does not strip Host, Origin, X-Forwarded-Proto, or Sec-WebSocket-*", async () => {
    let siblingHeaders: Record<string, string | string[] | undefined> | undefined;
    let siblingTrusted = false;
    let siblingSocket: Duplex | undefined;
    const sibling = createServer();
    sibling.on("upgrade", (req, sock) => {
      siblingSocket = sock;
      siblingTrusted = applyIncomingRequestTrustBoundary(req, {
        internalSecret: "internal-secret",
      });
      siblingHeaders = { ...req.headers };
      sock.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
    });
    await new Promise<void>((resolve) => sibling.listen(0, "127.0.0.1", resolve));
    const port = (sibling.address() as { port: number }).port;

    const { deps } = makeDeps({
      resolution: {
        pool: "chat",
        matchedPathname: "/ws",
        routeMatches: null,
      },
    });
    (deps as any).internalSecret = "internal-secret";
    (deps as any).resolvePoolEndpoint = () => ({ hostname: "127.0.0.1", port });
    const req = makeReq("/ws", {
      host: "app.example.com",
      origin: "https://app.example.com",
      "x-forwarded-proto": "https",
      connection: "Upgrade, host, origin, x-forwarded-proto, sec-websocket-key",
    });
    const { socket } = captureSocket();
    try {
      await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0));
      expect(siblingTrusted).toBe(true);
      expect(siblingHeaders?.["host"]).toBe("app.example.com");
      expect(siblingHeaders?.["origin"]).toBe("https://app.example.com");
      expect(siblingHeaders?.["x-forwarded-proto"]).toBe("https");
      expect(siblingHeaders?.["sec-websocket-key"]).toBe("dGhlIHNhbXBsZSBub25jZQ==");
    } finally {
      socket.destroy();
      siblingSocket?.destroy();
      await new Promise<void>((resolve) => sibling.close(() => resolve()));
    }
  });

  it("strips PRERENDER_REVALIDATE_REQUEST_HEADERS and UNTRUSTED_NEXT_REQUEST_HEADERS on local and cross-pool upgrades", async () => {
    // Local upgrade must strip x-prerender-revalidate and next-resume from req.headers too
    let localSeenHeaders: Record<string, unknown> = {};
    const localCase = makeDeps({
      upgradeHandler: async (_ctx: unknown, { node }: { node: { req: IncomingMessage } }) => {
        localSeenHeaders = { ...node.req.headers };
        return { upgraded: true, statusCode: 101 };
      },
    });
    const localSocket = captureSocket();
    await expect(
      handleWebSocketUpgrade(
        localCase.deps,
        makeReq("/ws", {
          "x-prerender-revalidate": "leaked-preview-id",
          "next-resume": "1",
          "x-nextjs-data": "1",
        }),
        localSocket.socket,
        Buffer.alloc(0),
      ),
    ).resolves.toBe("accepted-local");
    expect(localSeenHeaders["x-prerender-revalidate"]).toBeUndefined();
    expect(localSeenHeaders["next-resume"]).toBeUndefined();
    expect(localSeenHeaders["x-nextjs-data"]).toBeUndefined();
    localSocket.socket.destroy();

    // Cross-pool hop must never forward or sign x-prerender-revalidate / next-resume
    let siblingHeaders: Record<string, string | string[] | undefined> | undefined;
    let siblingSocket: Duplex | undefined;
    const sibling = createServer();
    sibling.on("upgrade", (req, sock) => {
      siblingSocket = sock;
      siblingHeaders = { ...req.headers };
      sock.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
    });
    await new Promise<void>((resolve) => sibling.listen(0, "127.0.0.1", resolve));
    const port = (sibling.address() as { port: number }).port;

    const { deps } = makeDeps({
      resolution: { pool: "chat", matchedPathname: "/ws", routeMatches: null },
    });
    (deps as any).internalSecret = "internal-secret";
    (deps as any).resolvePoolEndpoint = () => ({ hostname: "127.0.0.1", port });
    const req = makeReq("/ws", {
      "x-prerender-revalidate": "leaked-preview-id",
      "next-resume": "1",
      "x-nextjs-data": "1",
    });
    const { socket } = captureSocket();
    try {
      await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0));
      expect(siblingHeaders?.["x-prerender-revalidate"]).toBeUndefined();
      expect(siblingHeaders?.["next-resume"]).toBeUndefined();
      expect(siblingHeaders?.["x-nextjs-data"]).toBeUndefined();
    } finally {
      socket.destroy();
      siblingSocket?.destroy();
      await new Promise<void>((resolve) => sibling.close(() => resolve()));
    }
  });

  it("strips x-prerender-revalidate and untrusted Next control headers from WebSocket rejection responses", async () => {
    const { deps } = makeDeps({
      resolution: {
        kind: "middleware-response",
        response: new Response("denied", {
          status: 403,
          headers: {
            "x-prerender-revalidate": "secret-preview-id",
            "x-nextjs-data": "1",
            "next-resume": "1",
            "x-visible": "ok",
          },
        }),
      },
    });
    const { socket, text } = captureSocket();
    await handleWebSocketUpgrade(deps, makeReq(), socket, Buffer.alloc(0));
    const raw = text().toLowerCase();
    expect(raw).toContain("x-visible: ok");
    expect(raw).not.toContain("x-prerender-revalidate");
    expect(raw).not.toContain("x-nextjs-data");
    expect(raw).not.toContain("next-resume");
  });

  it("preserves IPv6 Host in handlerContext requestMeta.hostname instead of truncating to '['", async () => {
    let seenHostname: unknown;
    const { deps } = makeDeps({
      upgradeHandler: async (ctx: { requestMeta: { hostname: unknown } }) => {
        seenHostname = ctx.requestMeta.hostname;
        return { upgraded: true, statusCode: 101 };
      },
    });
    const req = makeReq("/ws", { host: "[::1]:3000" });
    const { socket } = captureSocket();
    expect(await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0))).toBe("accepted-local");
    expect(seenHostname).toBe("[::1]");
    socket.destroy();
  });
});

// =============================================================================
// 4. src/composition-plan/parse.ts
// =============================================================================
describe("Track 4: composition-plan/parse.ts trust boundaries & mutation guards", () => {
  const FINGERPRINT = `sha256:${"a".repeat(64)}`;

  function basePlan(): Record<string, unknown> {
    return {
      apiVersion: "adapter-k8s.nextjs.org/v1alpha1",
      kind: "CompositionPlan",
      metadata: { releaseName: "test-app", namespace: "test-app", buildId: "build-1" },
      target: {
        fingerprint: FINGERPRINT,
        identity: { kind: "unverified", requireExplicitConfirmation: true },
        access: { kind: "kubeconfig-current-context", requireExplicitConfirmation: true },
        registry: {
          repository: "ghcr.io/org/test-app",
          authentication: { kind: "ambient-credentials" },
          digestLookup: { kind: "oci-distribution" },
        },
      },
      requirements: {
        kubernetes: {
          minimumVersion: "1.33.0",
          resources: [{ apiVersion: "v1", resource: "services", optional: false }],
        },
      },
      operations: {
        resources: { objects: [], readiness: [] },
        network: {
          podCidrs: { kind: "not-required" },
          nodeCidrs: { kind: "kubernetes-node-addresses", addressTypes: ["InternalIP"] },
          missingSourcePolicy: "fail",
        },
        cache: { kind: "none" },
        cdn: { kind: "none" },
        routing: {
          protocol: "envoy-ext-proc-v3",
          failurePolicy: "closed",
          dataplane: { kind: "external-ext-proc", transport: "h2c", readiness: [] },
        },
        cleanup: {
          kubernetes: { strategy: "adapter-release-v1", contributedObjects: [] },
          external: [],
          retained: [],
        },
        diagnostics: [],
        logs: [],
      },
    };
  }

  it("fails closed on UNCONFIGURED_IMAGE_REGISTRY unless allowUnconfiguredRegistry is explicitly true", () => {
    const raw = basePlan();
    ((raw.target as any).registry as any).repository = "REGISTRY";
    expect(() => parseCompositionPlan(raw)).toThrow(/unconfigured/i);
    expect(() => parseCompositionPlan(raw, { allowUnconfiguredRegistry: false })).toThrow(
      /unconfigured/i,
    );
    expect(
      parseCompositionPlan(raw, { allowUnconfiguredRegistry: true }).target.registry.repository,
    ).toBe("REGISTRY");
  });

  it("enforces cross-field target invariants (GKE identity/access match & gcloud-docker-helper host match)", () => {
    const mismatchedGke = basePlan();
    (mismatchedGke.target as any).identity = {
      kind: "gke-resource",
      projectId: "project-a",
      clusterName: "cluster-a",
      location: { kind: "region", name: "us-central1" },
    };
    (mismatchedGke.target as any).access = {
      kind: "gke-get-credentials",
      projectId: "project-a",
      clusterName: "cluster-a",
      location: { kind: "zone", name: "us-central1-a" },
    };
    expect(() => parseCompositionPlan(mismatchedGke)).toThrow(/same GKE cluster/i);

    const mismatchedRegistry = basePlan();
    (mismatchedRegistry.target as any).registry = {
      repository: "us-central1-docker.pkg.dev/my-project/app",
      authentication: { kind: "gcloud-docker-helper", registryHost: "europe-docker.pkg.dev" },
      digestLookup: { kind: "oci-distribution" },
    };
    expect(() => parseCompositionPlan(mismatchedRegistry)).toThrow(/must match repository host/i);
  });

  it("enforces routing protocol invariants and rejects duplicate Gateway NamedAddress (count === 2)", () => {
    // pool-local-v1 cannot set failurePolicy: "open" or external registration
    const openLocal = basePlan();
    (openLocal.operations as any).routing = {
      protocol: "pool-local-v1",
      failurePolicy: "open",
      dataplane: {
        kind: "portable-http-origin",
        service: { name: "origin", namespace: "test-app", port: 3000 },
        targetPool: "default",
        readiness: [],
      },
    };
    expect(() => parseCompositionPlan(openLocal)).toThrow(/expected "closed"/i);

    // gcp-traffic-extension-v1 requires tls transport, not h2c
    const h2cExt = basePlan();
    (h2cExt.operations as any).routing = {
      protocol: "envoy-ext-proc-v3",
      failurePolicy: "closed",
      registration: {
        kind: "gcp-traffic-extension-v1",
        projectId: "sample-project",
        extensionName: "ext-a",
        addressName: "addr-a",
      },
      dataplane: {
        kind: "external-ext-proc",
        transport: "h2c",
        readiness: [
          {
            kind: "gcp-traffic-extension",
            projectId: "sample-project",
            extensionName: "ext-a",
            addressName: "addr-a",
            requireEveryForwardingRule: true,
          },
        ],
      },
    };
    expect(() => parseCompositionPlan(h2cExt)).toThrow(/tls transport/i);

    // Duplicate NamedAddress (addressMatches === 2) must fail !== 1 check
    (h2cExt.operations as any).routing.dataplane.transport = "tls";
    (h2cExt.operations as any).resources.objects = [
      {
        apiVersion: "gateway.networking.k8s.io/v1",
        kind: "Gateway",
        resource: "gateways",
        metadata: { name: "gw-1", namespace: "test-app" },
        body: {
          spec: {
            addresses: [
              { type: "NamedAddress", value: "addr-a" },
              { type: "NamedAddress", value: "addr-a" },
            ],
          },
        },
      },
    ];
    expect(() => parseCompositionPlan(h2cExt)).toThrow(/exactly one Gateway NamedAddress/i);
  });

  it("rejects body identity/status/items overrides and enforces exact depth=64 and array=1024 limits", () => {
    for (const forbiddenKey of ["apiVersion", "kind", "metadata", "status", "items"]) {
      const raw = basePlan();
      (raw.operations as any).resources.objects = [
        {
          apiVersion: "v1",
          kind: "ConfigMap",
          resource: "configmaps",
          metadata: { name: "cm", namespace: "test-app" },
          body: { [forbiddenKey]: forbiddenKey === "items" ? [] : "injected" },
        },
      ];
      expect(() => parseCompositionPlan(raw), forbiddenKey).toThrow();
    }

    const nest = (levels: number): unknown => {
      let node: unknown = "leaf";
      for (let i = 0; i < levels; i++) node = { a: node };
      return node;
    };
    const atLimit = basePlan();
    (atLimit.operations as any).resources.objects = [
      {
        apiVersion: "v1",
        kind: "ConfigMap",
        resource: "configmaps",
        metadata: { name: "cm", namespace: "test-app" },
        body: { data: nest(62) }, // depth 0(body) -> 1(data) -> 63(leaf) <= 64
      },
    ];
    expect(() => parseCompositionPlan(atLimit)).not.toThrow();

    const overLimit = basePlan();
    (overLimit.operations as any).resources.objects = [
      {
        apiVersion: "v1",
        kind: "ConfigMap",
        resource: "configmaps",
        metadata: { name: "cm", namespace: "test-app" },
        body: { data: nest(64) }, // depth 65 > 64
      },
    ];
    expect(() => parseCompositionPlan(overLimit)).toThrow(/depth of 64/i);

    const arrOver = basePlan();
    (arrOver.operations as any).resources.objects = [
      {
        apiVersion: "v1",
        kind: "ConfigMap",
        resource: "configmaps",
        metadata: { name: "cm", namespace: "test-app" },
        body: { data: Array.from({ length: 1025 }, () => "x") },
      },
    ];
    expect(() => parseCompositionPlan(arrOver)).toThrow(/at most 1024/i);
  });

  it("enforces releaseName/namespace ownership invariants on logs, cleanup, and diagnostics", () => {
    const wrongLogRelease = basePlan();
    (wrongLogRelease.operations as any).logs = [
      {
        kind: "kubernetes-pods",
        namespace: "test-app",
        selector: { releaseName: "other-app" },
        containers: "all",
      },
    ];
    expect(() => parseCompositionPlan(wrongLogRelease)).toThrow(/release test-app/i);

    const wrongHelmNs = basePlan();
    (wrongHelmNs.operations as any).cleanup.kubernetes.contributedObjects = [
      {
        ref: { apiVersion: "v1", resource: "configmaps", name: "cm", namespace: "test-app" },
        lifecycle: "helm",
        ownership: {
          releaseLabel: { key: "adapter-k8s.dev/release", value: "test-app" },
          helmRelease: { name: "test-app", namespace: "other-ns" },
        },
      },
    ];
    expect(() => parseCompositionPlan(wrongHelmNs)).toThrow(/helmRelease ownership/i);

    // kubernetes-condition diagnostic must be in release namespace, while gateway-address may be cross-namespace
    const crossNsDiag = basePlan();
    (crossNsDiag.operations as any).diagnostics = [
      {
        kind: "kubernetes-gateway-address",
        gateway: {
          apiVersion: "gateway.networking.k8s.io/v1",
          resource: "gateways",
          name: "shared-gw",
          namespace: "network",
        },
      },
    ];
    expect(() => parseCompositionPlan(crossNsDiag)).not.toThrow();

    (crossNsDiag.operations as any).diagnostics = [
      {
        kind: "kubernetes-condition",
        label: "gw",
        check: {
          kind: "kubernetes-condition",
          object: {
            apiVersion: "gateway.networking.k8s.io/v1",
            resource: "gateways",
            name: "shared-gw",
            namespace: "network",
          },
          conditionsAt: { kind: "object" },
          condition: {
            type: "Accepted",
            status: "True",
            observedGeneration: "must-equal-metadata-generation",
          },
          timeoutSeconds: 60,
        },
      },
    ];
    expect(() => parseCompositionPlan(crossNsDiag)).toThrow(/namespace test-app/i);
  });

  it("enforces flag-injection (leading '-'), explicit confirmation, CIDR, and integer bounds", () => {
    const flagCtx = basePlan();
    (flagCtx.target as any).access = { kind: "kubeconfig-context", context: "--kubeconfig=/tmp/x" };
    expect(() => parseCompositionPlan(flagCtx)).toThrow(/no leading "-"/i);

    const unconfirmed = basePlan();
    (unconfirmed.target as any).identity = {
      kind: "unverified",
      requireExplicitConfirmation: false,
    };
    expect(() => parseCompositionPlan(unconfirmed)).toThrow(/expected true/i);

    const badCidr = basePlan();
    (badCidr.operations as any).network.podCidrs = { kind: "static", cidrs: ["10.0.0.0/08"] };
    expect(() => parseCompositionPlan(badCidr)).toThrow(/CIDR/i);

    const dupCidr = basePlan();
    (dupCidr.operations as any).network.podCidrs = {
      kind: "static",
      cidrs: ["10.0.0.0/8", "10.0.0.0/8"],
    };
    expect(() => parseCompositionPlan(dupCidr)).toThrow(/duplicate CIDR/i);

    const badPort = basePlan();
    (badPort.operations as any).resources.readiness = [
      {
        kind: "kubernetes-service-endpoints",
        service: { name: "app-svc", namespace: "test-app", port: 65536 },
        minimumReady: 1,
      },
    ];
    expect(() => parseCompositionPlan(badPort)).toThrow(/1 to 65535/);
  });

  it("parseKubernetesManifest rejects resource='secrets' and enforces Service name rules on resource='services' even when kind disagrees", () => {
    const raw = basePlan();
    (raw.operations as any).resources.objects = [
      {
        apiVersion: "v1",
        kind: "ConfigMap",
        resource: "secrets",
        metadata: { name: "sneaky", namespace: "test-app" },
      },
    ];
    expect(() => parseCompositionPlan(raw)).toThrow(/secret/i);

    const badSvcResource = basePlan();
    (badSvcResource.operations as any).resources.objects = [
      {
        apiVersion: "v1",
        kind: "ConfigMap",
        resource: "services",
        metadata: { name: "1invalid-svc", namespace: "test-app" },
      },
    ];
    expect(() => parseCompositionPlan(badSvcResource)).toThrow(/invalid Service name/i);
  });

  it("parseVersion / minimumVersion rejects control characters and unbounded suffixes", () => {
    const ctrl = basePlan();
    ((ctrl.requirements as any).kubernetes as any).minimumVersion =
      '1.33.0-\x00\r\x1b[31m"$(whoami)';
    expect(() => parseCompositionPlan(ctrl)).toThrow();

    const huge = basePlan();
    ((huge.requirements as any).kubernetes as any).minimumVersion = `1.33.0+${"a".repeat(500)}`;
    expect(() => parseCompositionPlan(huge)).toThrow();
  });
});
