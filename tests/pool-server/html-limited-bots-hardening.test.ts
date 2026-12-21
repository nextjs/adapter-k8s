// tests/pool-server/html-limited-bots-hardening.test.ts
//
// Parity and ReDoS-hardening tests for `htmlLimitedBots` / `shouldServeStreamingMetadata` against
// installed Next.js (`next/dist/server/lib/streaming-metadata.js`).
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import {
  compileHtmlLimitedBotsRegex,
  shouldServeStreamingMetadata,
} from "../../src/pool-server/dispatch.js";
import {
  MAX_HTML_LIMITED_BOTS_BYTES,
  unsafeHtmlLimitedBotsPattern,
} from "../../src/routing-common.js";
import { buildRoutingManifest } from "../../src/manifest.js";

const require = createRequire(import.meta.url);
const nextStreamingMetadata = require("next/dist/server/lib/streaming-metadata") as {
  shouldServeStreamingMetadata: (userAgent: string, htmlLimitedBots?: string) => boolean;
};
const { HTML_LIMITED_BOT_UA_RE } = require("next/dist/shared/lib/router/utils/html-bots") as {
  HTML_LIMITED_BOT_UA_RE: RegExp;
};

describe("htmlLimitedBots parity with installed Next.js", () => {
  const parityCases: Array<{ label: string; ua: string }> = [
    { label: "empty UA", ua: "" },
    {
      label: "ordinary Chrome browser",
      ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36",
    },
    {
      label: "headless Googlebot (streams metadata)",
      ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    },
    { label: "Googlebot-Image (HTML-limited via -Google? No, Google-)", ua: "Googlebot-Image/1.0" },
    { label: "Mediapartners-Google", ua: "Mediapartners-Google" },
    { label: "AdsBot-Google", ua: "AdsBot-Google (+http://www.google.com/adsbot.html)" },
    { label: "Google-InspectionTool", ua: "Google-InspectionTool" },
    {
      label: "Discordbot",
      ua: "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    },
    { label: "Twitterbot", ua: "Twitterbot/1.0" },
    { label: "Slackbot", ua: "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)" },
    { label: "bingbot lowercase", ua: "Mozilla/5.0 (compatible; bingbot/2.0)" },
    // ASCII-only /i vs /u Unicode case-folding edge cases:
    // U+212A (KELVIN SIGN) folds to 'k'/'K' under /iu, NOT under /i
    { label: "Unicode U+212A Kelvin sign in Slackbot", ua: "Slac\u212Abot/1.0" },
    { label: "Unicode U+212A Kelvin sign in DuckDuckBot", ua: "Duc\u212ADuc\u212ABot/1.0" },
    { label: "Unicode U+212A Kelvin sign in vkShare", ua: "v\u212AShare/1.0" },
    // U+0130 (LATIN CAPITAL LETTER I WITH DOT ABOVE)
    { label: "Unicode U+0130 İ in Bingbot", ua: "B\u0130ngbot/2.0" },
    { label: "Unicode U+0130 İ in Discordbot", ua: "D\u0130scordbot/2.0" },
    // U+017F (LATIN SMALL LETTER LONG S) folds to 's'/'S' under /iu, NOT under /i
    { label: "Unicode U+017F ſ in Slurp", ua: "\u017Flurp/3.0" },
    { label: "Unicode U+017F ſ in Slackbot", ua: "\u017Flackbot/1.0" },
    { label: "Unicode U+017F ſ in WhatsApp", ua: "What\u017FApp/2.0" },
    // Long User-Agents (> 600 chars, <= 1024 chars, and > 1024 chars)
    { label: "long browser UA (700 chars)", ua: "Mozilla/5.0 " + "x".repeat(688) },
    { label: "long bot UA (700 chars)", ua: "Mozilla/5.0 " + "x".repeat(670) + " Discordbot/2.0" },
    {
      label: "exact 1024-char bot UA",
      ua: "a".repeat(1024 - "Discordbot".length) + "Discordbot",
    },
    {
      label: "oversized 1025-char bot UA (skips bot regex)",
      ua: "a".repeat(1025 - "Discordbot".length) + "Discordbot",
    },
  ];

  it.each(parityCases)("matches installed Next for: $label", ({ ua }) => {
    const expected = nextStreamingMetadata.shouldServeStreamingMetadata(ua);
    expect(shouldServeStreamingMetadata(ua)).toBe(expected);
  });

  it("preserves ASCII-only /i semantics (no /u folding) for custom patterns too", () => {
    for (const [pattern, ua] of [
      ["kbot", "\u212Abot"],
      ["sbot", "\u017Fbot"],
      ["ibot", "\u0130bot"],
    ] as const) {
      expect(shouldServeStreamingMetadata(ua, pattern)).toBe(
        nextStreamingMetadata.shouldServeStreamingMetadata(ua, pattern),
      );
      expect(shouldServeStreamingMetadata(ua, pattern)).toBe(true);
    }
  });

  it("accepts Next's default pattern extended with custom bots", () => {
    const extended = `${HTML_LIMITED_BOT_UA_RE.source}|MyInternalCrawler|PreviewBot`;
    expect(unsafeHtmlLimitedBotsPattern(extended)).toBeNull();
    expect(shouldServeStreamingMetadata("MyInternalCrawler/1.0", extended)).toBe(false);
    expect(shouldServeStreamingMetadata("Discordbot/2.0", extended)).toBe(false);
    expect(shouldServeStreamingMetadata("Googlebot/2.1", extended)).toBe(true);
  });
});

describe("htmlLimitedBots ReDoS and size hardening", () => {
  it("rejects nested quantifiers and quantified alternations and falls back to default without hanging", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const unsafePatterns = [
        "(a+)+bot",
        "(a|aa)+bot",
        "([a-z]+)*bot",
        "Googlebot|(a+)+bot",
        "((x|y))+bot",
        "a*a*a*a*a*b",
        // Quantifier-free sequential alternation: 2^25 ambiguous paths without any quantifier.
        "(a|aa)".repeat(25) + "z",
      ];
      const adversarialUa = "a".repeat(60) + "!";
      for (const pattern of unsafePatterns) {
        expect(unsafeHtmlLimitedBotsPattern(pattern), pattern).not.toBeNull();
        const compiled = compileHtmlLimitedBotsRegex(pattern);
        expect(compiled.source).toBe(HTML_LIMITED_BOT_UA_RE.source);

        const start = performance.now();
        expect(shouldServeStreamingMetadata(adversarialUa, pattern)).toBe(true);
        // Raw RegExp argument is also guarded against ReDoS
        expect(shouldServeStreamingMetadata(adversarialUa, new RegExp(pattern, "i"))).toBe(true);
        expect(performance.now() - start).toBeLessThan(100);
      }
      // Safe non-ambiguous inner alternations remain accepted while unsafe ones are rejected.
      expect(unsafeHtmlLimitedBotsPattern("(?:Preview|Link)Bot|Discordbot")).toBeNull();
      // Fallback still matches default HTML-limited bots while keeping headless Googlebot streaming
      expect(shouldServeStreamingMetadata("Discordbot/2.0", "(a+)+bot")).toBe(false);
      expect(shouldServeStreamingMetadata("Googlebot/2.1", "(a+)+bot")).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects patterns exceeding MAX_HTML_LIMITED_BOTS_BYTES (4096 UTF-8 bytes) and accepts <= 4096 bytes", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const exactAscii = "a".repeat(MAX_HTML_LIMITED_BOTS_BYTES);
      expect(unsafeHtmlLimitedBotsPattern(exactAscii)).toBeNull();

      const overAscii = "a".repeat(MAX_HTML_LIMITED_BOTS_BYTES + 1);
      expect(unsafeHtmlLimitedBotsPattern(overAscii)).toMatch(/4096-byte/);
      expect(compileHtmlLimitedBotsRegex(overAscii).source).toBe(HTML_LIMITED_BOT_UA_RE.source);

      // Multi-byte UTF-8: 2049 chars * 2 bytes = 4098 bytes (> 4096 bytes despite <= 4096 chars)
      const overUtf8 = "é".repeat(2049);
      expect(overUtf8.length).toBeLessThan(MAX_HTML_LIMITED_BOTS_BYTES);
      expect(Buffer.byteLength(overUtf8, "utf8")).toBeGreaterThan(MAX_HTML_LIMITED_BOTS_BYTES);
      expect(unsafeHtmlLimitedBotsPattern(overUtf8)).toMatch(/4096-byte/);
      expect(compileHtmlLimitedBotsRegex(overUtf8).source).toBe(HTML_LIMITED_BOT_UA_RE.source);
    } finally {
      warn.mockRestore();
    }
  });

  it("warns at build time in buildRoutingManifest when htmlLimitedBots is unsafe", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      buildRoutingManifest({
        routing: {
          beforeMiddleware: [],
          middlewareMatchers: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
          rsc: {
            header: "rsc",
            didPostponeHeader: "x-nextjs-postponed",
            contentTypeHeader: "text/x-component",
            varyHeader: "rsc, next-router-state-tree, next-router-prefetch",
            prefetchHeader: "next-router-prefetch",
            segmentPrefetchHeader: "next-router-segment-prefetch",
            stateTreeHeader: "next-router-state-tree",
            urlHeader: "next-url",
            contentType: "text/x-component",
            suffix: ".rsc",
            prefetchSuffix: ".prefetch.rsc",
            dynamicRSCPrerender: false,
          } as unknown as Parameters<typeof buildRoutingManifest>[0]["routing"]["rsc"],
        },
        outputs: {
          pages: [],
          pagesApi: [],
          appPages: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
        },
        pools: new Map([
          ["default", { name: "default", config: { routes: ["/**"] }, outputs: [] }],
        ]),
        buildId: "test-build",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        htmlLimitedBots: "(a+)+bot",
        nextVersion: "16.5.1",
        projectDir: process.cwd(),
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("next.config.htmlLimitedBots"));
    } finally {
      warn.mockRestore();
    }
  });
});
