// tests/next-runtime/security-guards.properties.test.ts
//
// Property-based security tests for:
//  - `wrapFetchWithActionRedirectGuard` (`src/next-runtime/action-redirect-guard.ts`, GHSA-4f2j-f7g9-g3gf)
//  - `unsafeHtmlLimitedBotsPattern` (`src/routing-common.ts`) and `compileHtmlLimitedBotsRegex` /
//    `shouldServeStreamingMetadata` (`src/pool-server/dispatch.ts`)
import { fc, it } from "@fast-check/vitest";
import { expect, vi } from "vitest";
import {
  MAX_ACTION_REDIRECTS,
  wrapFetchWithActionRedirectGuard,
} from "../../src/next-runtime/action-redirect-guard.js";
import {
  compileHtmlLimitedBotsRegex,
  shouldServeStreamingMetadata,
} from "../../src/pool-server/dispatch.js";
import {
  MAX_HTML_LIMITED_BOTS_BYTES,
  unsafeHtmlLimitedBotsPattern,
} from "../../src/routing-common.js";

const REDIRECT_STATUS_ARB = fc.constantFrom(301, 302, 303, 307, 308);
const PATH_SEG_ARB = fc.stringMatching(/^[a-z0-9._-]{1,10}$/);
const ORIGIN_HOST = "app.test";
const BASE_ORIGIN = `https://${ORIGIN_HOST}`;

const locationArb = fc.oneof(
  // Same-origin relative paths
  fc.array(PATH_SEG_ARB, { minLength: 1, maxLength: 3 }).map((s) => "/" + s.join("/")),
  PATH_SEG_ARB.map((s) => `./${s}?ok=1`),
  PATH_SEG_ARB.map((s) => `${BASE_ORIGIN}/${s}`),
  // Protocol-relative & backslash-relative cross-origin tricks
  PATH_SEG_ARB.map((s) => `//evil.test/${s}`),
  PATH_SEG_ARB.map((s) => `\\\\evil.test/${s}`),
  PATH_SEG_ARB.map((s) => `/\\evil.test/${s}`),
  // Credential / userinfo tricks (both cross-origin and same-origin embedded credentials)
  PATH_SEG_ARB.map((s) => `https://${ORIGIN_HOST}@evil.test/${s}`),
  PATH_SEG_ARB.map((s) => `https://user:pass@${ORIGIN_HOST}@evil.test/${s}`),
  PATH_SEG_ARB.map((s) => `https://${ORIGIN_HOST}\\@evil.test/${s}`),
  PATH_SEG_ARB.map((s) => `https://evil.test\\@${ORIGIN_HOST}/${s}`),
  PATH_SEG_ARB.map((s) => `https://user:pass@${ORIGIN_HOST}/${s}`),
  // Non-HTTP(S) schemes
  fc.constantFrom(
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "ftp://app.test/file",
    "blob:https://app.test/1234",
  ),
  // Different scheme or port
  PATH_SEG_ARB.map((s) => `http://${ORIGIN_HOST}/${s}`),
  PATH_SEG_ARB.map((s) => `https://${ORIGIN_HOST}:8443/${s}`),
  PATH_SEG_ARB.map((s) => `https://sub.${ORIGIN_HOST}/${s}`),
  // Malformed / edge locations
  fc.constantFrom("", "http://[::1", "https://evil.test:99999/x"),
);

function extractUrlString(input: Parameters<typeof fetch>[0]): string {
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return String(input);
}

// --- 1. Action redirect guard properties ---

it.prop(
  [
    fc.array(fc.tuple(REDIRECT_STATUS_ARB, locationArb), { minLength: 0, maxLength: 10 }),
    fc.constantFrom("string" as const, "url" as const, "request" as const),
  ],
  {
    numRuns: 200,
    examples: [
      [[[307, `https://user:pass@${ORIGIN_HOST}/secret`]], "request"],
      [[[302, `https://${ORIGIN_HOST}@evil.test/steal`]], "url"],
      [[[307, `https://${ORIGIN_HOST}\\@evil.test/x`]], "string"],
      [[[302, "//evil.test/x"]], "url"],
      [Array.from({ length: 8 }, (_, i): [302, string] => [302, `/hop-${i + 1}`]), "url"],
    ],
  },
)(
  "internal Server Action fetches NEVER send a request to a different origin, NEVER exceed 5 followed redirects, and never crash on credential URLs",
  async (chain, inputKind) => {
    const requestedUrls: URL[] = [];
    const fakeBaseFetch: typeof fetch = async (input, init) => {
      // Every guarded hop must force redirect: "manual" on baseFetch.
      expect(init?.redirect).toBe("manual");
      const url = new URL(extractUrlString(input));
      const idx = requestedUrls.length;
      requestedUrls.push(url);
      if (idx < chain.length) {
        const [status, loc] = chain[idx]!;
        return new Response(`hop-${idx}`, {
          status,
          headers: loc ? { location: loc } : {},
        });
      }
      return new Response("final-ok", { status: 200 });
    };

    const guarded = wrapFetchWithActionRedirectGuard(fakeBaseFetch);
    const startUrl = `${BASE_ORIGIN}/action-start`;
    const input: Parameters<typeof fetch>[0] =
      inputKind === "url"
        ? new URL(startUrl)
        : inputKind === "request"
          ? new Request(startUrl, { method: "GET" })
          : startUrl;

    const response = await guarded(input, {
      method: "GET",
      headers: {
        "x-next-revalidate-tag-token": "secret-preview-id",
        cookie: "session=alice",
      },
      next: { internal: 1 },
    } as RequestInit);

    // Every single outbound request MUST stay strictly on the initial origin and HTTP(S).
    expect(requestedUrls.length).toBeGreaterThanOrEqual(1);
    expect(requestedUrls.length).toBeLessThanOrEqual(MAX_ACTION_REDIRECTS + 1);
    for (const u of requestedUrls) {
      expect(u.origin).toBe(BASE_ORIGIN);
      expect(u.protocol === "http:" || u.protocol === "https:").toBe(true);
    }

    // Response is always returned cleanly.
    expect(response).toBeInstanceOf(Response);
  },
);

it.prop(
  [
    fc.oneof(
      fc.constant(undefined),
      fc.constant({}),
      fc.constant({ method: "GET" }),
      fc.constant({ method: "POST", next: { internal: 1 } }),
      fc.constant({ method: "GET", redirect: "manual", next: { internal: 1 } }),
      fc.constant({ method: "GET", redirect: "follow", next: { internal: 1 } }),
      fc.constant({ method: "GET", next: { internal: 0 } }),
      fc.constant({ method: "GET", next: { revalidate: 60 } }),
    ),
    locationArb,
  ],
  { numRuns: 150 },
)(
  "wrapFetchWithActionRedirectGuard passes non-internal, non-GET, and explicit-redirect fetches directly to baseFetch untouched",
  async (init, location) => {
    const observedCalls: Array<{
      input: Parameters<typeof fetch>[0];
      init: RequestInit | undefined;
    }> = [];
    const sentinelResponse = new Response("untouched", {
      status: 302,
      headers: location ? { location } : {},
    });
    const fakeBaseFetch: typeof fetch = async (input, callInit) => {
      observedCalls.push({ input, init: callInit });
      return sentinelResponse;
    };

    const guarded = wrapFetchWithActionRedirectGuard(fakeBaseFetch);
    const input = new URL(`${BASE_ORIGIN}/ordinary`);
    const res = await guarded(input, init as RequestInit | undefined);

    expect(observedCalls).toHaveLength(1);
    expect(observedCalls[0]!.input).toBe(input);
    expect(observedCalls[0]!.init).toBe(init);
    expect(res).toBe(sentinelResponse);
  },
);

// --- 2. htmlLimitedBots guard properties ---

const regexMetaAlphabet = [
  "a",
  "b",
  "k",
  "s",
  "i",
  "(",
  ")",
  "(?:",
  "(?=",
  "(?!",
  "(?<g>",
  "(?i:",
  "[",
  "]",
  "[^",
  "*",
  "+",
  "?",
  "{",
  "}",
  "{1,3}",
  "|",
  "\\",
  "\\1",
  "\\k<g>",
  ".",
  "^",
  "$",
  "-",
  "\\w",
] as const;

const nastyRegexArb = fc.oneof(
  fc.string({ maxLength: 160 }),
  fc.array(fc.constantFrom(...regexMetaAlphabet), { maxLength: 40 }).map((parts) => parts.join("")),
  // Deeply nested groups
  fc.integer({ min: 1, max: 35 }).map((depth) => "(".repeat(depth) + "bot" + ")".repeat(depth)),
  // Exponential nested-quantifier and quantifier-free sequential-alternation hazards
  fc.constantFrom(
    "(a+)+bot",
    "(a|aa)+bot",
    "([a-z]+)*bot",
    "a*a*a*a*a*b",
    "(a|a)".repeat(26) + "b",
    "(a|ab)".repeat(24) + "c",
  ),
  // Multi-byte UTF-8 straddling the 4096-byte boundary
  fc
    .tuple(fc.constantFrom("a", "é", "€", "😀"), fc.integer({ min: -16, max: 16 }))
    .map(([ch, delta]) => {
      const unitBytes = Buffer.byteLength(ch, "utf8");
      const count = Math.max(0, Math.floor(MAX_HTML_LIMITED_BOTS_BYTES / unitBytes) + delta);
      return ch.repeat(count);
    }),
);

it.prop([nastyRegexArb], {
  numRuns: 120,
  examples: [
    ["(a|a)".repeat(26) + "b"],
    ["(a|ab)".repeat(24) + "c"],
    ["é".repeat(2048)], // exact 4096 UTF-8 bytes
    ["é".repeat(2049)], // 4098 UTF-8 bytes (> 4096 despite 2049 chars)
    ["😀".repeat(1024)], // exact 4096 UTF-8 bytes
    ["😀".repeat(1025)], // 4100 UTF-8 bytes (> 4096 despite 1025 chars)
    ["[unclosed("],
  ],
})(
  "unsafeHtmlLimitedBotsPattern and compileHtmlLimitedBotsRegex never throw, never hang, enforce the 4096-byte UTF-8 cap, and reject exponential patterns",
  (pattern) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const start = performance.now();
      const verdict = unsafeHtmlLimitedBotsPattern(pattern);
      const compiled = compileHtmlLimitedBotsRegex(pattern);
      const elapsedMs = performance.now() - start;

      expect(verdict === null || typeof verdict === "string").toBe(true);
      expect(compiled).toBeInstanceOf(RegExp);
      expect(compiled.ignoreCase).toBe(true);
      expect(compiled.unicode).toBe(false);
      // Generous bound to avoid parallel-CI flakes while still catching hangs (redos-detector
      // itself is deterministic-step-bounded at maxSteps=10_000).
      expect(elapsedMs).toBeLessThan(2_000);

      // UTF-8 byte-length cap is strictly enforced regardless of char length.
      if (Buffer.byteLength(pattern, "utf8") > MAX_HTML_LIMITED_BOTS_BYTES) {
        expect(verdict).not.toBeNull();
      }

      // Any pattern accepted by unsafeHtmlLimitedBotsPattern must compile cleanly with "i" and
      // evaluate promptly against an adversarial User-Agent without hanging.
      if (verdict === null) {
        const direct = new RegExp(pattern, "i");
        expect(direct.unicode).toBe(false);
        const evalStart = performance.now();
        direct.test("a".repeat(40) + "!");
        expect(performance.now() - evalStart).toBeLessThan(100);
      }
    } finally {
      warn.mockRestore();
    }
  },
);

it.prop(
  [
    fc.constantFrom(
      { ascii: "k", foldTrap: "\u212a" }, // U+212A Kelvin sign folds to 'k'/'K' under /iu only
      { ascii: "s", foldTrap: "\u017f" }, // U+017F Latin small letter long s folds to 's'/'S' under /iu only
      { ascii: "i", foldTrap: "\u0130" }, // U+0130 Latin capital I with dot above
    ),
    fc.stringMatching(/^[a-z0-9-]{1,10}$/),
    fc.stringMatching(/^[a-z0-9-]{1,10}$/),
  ],
  { numRuns: 150 },
)(
  "compileHtmlLimitedBotsRegex preserves ASCII-only /i matching and never applies /u Unicode case-folding for Kelvin, long-s, or dotted-I",
  ({ ascii, foldTrap }, prefix, suffix) => {
    const pattern = `${prefix}${ascii}${suffix}`;
    expect(unsafeHtmlLimitedBotsPattern(pattern)).toBeNull();

    const compiled = compileHtmlLimitedBotsRegex(pattern);
    expect(compiled.ignoreCase).toBe(true);
    expect(compiled.unicode).toBe(false);

    // Exact ASCII (lower and upper) matches -> HTML-limited bot -> streaming metadata disabled (false).
    expect(shouldServeStreamingMetadata(`${prefix}${ascii}${suffix}/1.0`, pattern)).toBe(false);
    expect(
      shouldServeStreamingMetadata(`${prefix}${ascii.toUpperCase()}${suffix}/1.0`, pattern),
    ).toBe(false);

    // Unicode /iu fold trap must NOT match -> ordinary browser -> streaming metadata enabled (true).
    const trapUa = `${prefix}${foldTrap}${suffix}/1.0`;
    expect(shouldServeStreamingMetadata(trapUa, pattern)).toBe(true);
  },
);
