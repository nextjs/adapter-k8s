import { describe, expect, it } from "vitest";
import {
  classifyPprRequest,
  decidePprInvocation,
  shouldServeStreamingMetadata,
  type PprInvocationDecisionInput,
} from "../../src/pool-server/dispatch.js";

describe("classifyPprRequest", () => {
  const classify = (over: Partial<Parameters<typeof classifyPprRequest>[0]> = {}) =>
    classifyPprRequest({
      method: "GET",
      rsc: undefined,
      routerPrefetch: undefined,
      segmentPrefetch: undefined,
      nextAction: undefined,
      resumeStateLength: undefined,
      resume: undefined,
      ...over,
    });

  it("classifies a segment header before document negotiation", () => {
    expect(classify({ segmentPrefetch: "/__PAGE__" })).toBe("segment-prefetch");
  });

  it("separates dynamic RSC, full-page prefetch, and document requests", () => {
    expect(classify({ rsc: "1" })).toBe("dynamic-rsc");
    expect(classify({ rsc: "1", routerPrefetch: "1" })).toBe("other");
    expect(classify()).toBe("capturable-document");
    expect(classify({ resume: "1" })).toBe("noncapturable-document");
  });
});

const base: PprInvocationDecisionInput = {
  routeKind: "none",
  requestKind: "capturable-document",
  sharedCache: false,
  entrypointOwnsPprShell: false,
  partialPrefetching: false,
  platformFullyKeyed: false,
  shellInjected: false,
  staleStoredEntry: false,
};

describe("decidePprInvocation", () => {
  const cases: Array<{
    name: string;
    input: Partial<PprInvocationDecisionInput>;
    forceNonMinimal: boolean;
    capturePostponedState: boolean;
  }> = [
    {
      name: "leaves non-PPR documents minimal",
      input: {},
      forceNonMinimal: false,
      capturePostponedState: false,
    },
    {
      name: "uses an injected build shell in minimal mode",
      input: { routeKind: "build-shell", sharedCache: true, shellInjected: true },
      forceNonMinimal: false,
      capturePostponedState: false,
    },
    {
      name: "captures when a shared-cache build shell cannot be injected",
      input: { routeKind: "build-shell", sharedCache: true },
      forceNonMinimal: false,
      capturePostponedState: true,
    },
    {
      name: "lets Next regenerate a stale stored build-shell entry",
      input: { routeKind: "build-shell", sharedCache: true, staleStoredEntry: true },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "lets Next handle a non-document build-shell request",
      input: { routeKind: "build-shell", requestKind: "other", sharedCache: true },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "lets Next select a root-param shell with shared cache",
      input: { routeKind: "root-params", sharedCache: true },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "does not invent a root-param owner without a cache",
      input: { routeKind: "root-params" },
      forceNonMinimal: false,
      capturePostponedState: false,
    },
    {
      name: "captures a shell-less runtime PPR document",
      input: { routeKind: "runtime-capture" },
      forceNonMinimal: false,
      capturePostponedState: true,
    },
    {
      name: "lets Next own actions or existing resumes on shell-less runtime PPR",
      input: { routeKind: "runtime-capture", requestKind: "noncapturable-document" },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "lets Next own dynamic RSC on shell-less runtime PPR",
      input: { routeKind: "runtime-capture", requestKind: "dynamic-rsc" },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "persists a fully keyed partial-prefetch entry through shared cache",
      input: {
        routeKind: "runtime-capture",
        sharedCache: true,
        partialPrefetching: true,
        platformFullyKeyed: true,
      },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "persists a fully keyed runtime-capture entry through shared cache even with partialPrefetching=false",
      input: {
        routeKind: "runtime-capture",
        sharedCache: true,
        partialPrefetching: false,
        platformFullyKeyed: true,
      },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "captures and persists a cold fully-keyed runtime-capture document when platformCache.write is wired",
      input: {
        routeKind: "runtime-capture",
        sharedCache: true,
        partialPrefetching: true,
        platformFullyKeyed: true,
        platformCacheWritable: true,
      },
      forceNonMinimal: false,
      capturePostponedState: true,
    },
    {
      name: "resumes a fresh persisted runtime-capture shell in minimal mode without re-capturing",
      input: {
        routeKind: "runtime-capture",
        sharedCache: true,
        partialPrefetching: true,
        platformFullyKeyed: true,
        platformCacheWritable: true,
        shellInjected: true,
      },
      forceNonMinimal: false,
      capturePostponedState: false,
    },
    {
      name: "hands a stale persisted runtime-capture entry to Next non-minimally for SWR regeneration",
      input: {
        routeKind: "runtime-capture",
        sharedCache: true,
        partialPrefetching: true,
        platformFullyKeyed: true,
        platformCacheWritable: true,
        staleStoredEntry: true,
      },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "keeps non-fully-keyed runtime-capture minimal with shared cache and partialPrefetching=false",
      input: {
        routeKind: "runtime-capture",
        sharedCache: true,
        partialPrefetching: false,
        platformFullyKeyed: false,
      },
      forceNonMinimal: false,
      capturePostponedState: true,
    },
    {
      name: "hands build-shell PPR documents to Next when blocking metadata is required",
      input: {
        routeKind: "build-shell",
        requiresBlockingMetadata: true,
      },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "hands runtime-capture PPR documents to Next when blocking metadata is required",
      input: {
        routeKind: "runtime-capture",
        requiresBlockingMetadata: true,
      },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "hands root-param PPR documents to Next when blocking metadata is required",
      input: {
        routeKind: "root-params",
        requiresBlockingMetadata: true,
      },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "leaves non-PPR documents minimal even when blocking metadata is requested",
      input: {
        routeKind: "none",
        requiresBlockingMetadata: true,
      },
      forceNonMinimal: false,
      capturePostponedState: false,
    },
    {
      name: "lets Next own partial-prefetch build shells without shared cache",
      input: { routeKind: "build-shell", partialPrefetching: true },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
    {
      name: "lets the filesystem-cache harness own a build shell",
      input: { routeKind: "build-shell", entrypointOwnsPprShell: true },
      forceNonMinimal: true,
      capturePostponedState: false,
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, () => {
      expect(decidePprInvocation({ ...base, ...testCase.input })).toEqual({
        forceNonMinimal: testCase.forceNonMinimal,
        capturePostponedState: testCase.capturePostponedState,
      });
    });
  }
});

describe("shouldServeStreamingMetadata", () => {
  it("streams metadata for absent/empty UAs and ordinary browsers", () => {
    expect(shouldServeStreamingMetadata(undefined)).toBe(true);
    expect(shouldServeStreamingMetadata("")).toBe(true);
    expect(
      shouldServeStreamingMetadata(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0",
      ),
    ).toBe(true);
  });

  it("streams metadata for headless-browser Googlebot but blocks HTML-limited default bots", () => {
    expect(
      shouldServeStreamingMetadata(
        "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      ),
    ).toBe(true);
    expect(shouldServeStreamingMetadata("Mediapartners-Google")).toBe(false);
    expect(shouldServeStreamingMetadata("Google-InspectionTool")).toBe(false);
    expect(
      shouldServeStreamingMetadata("Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com)"),
    ).toBe(false);
    expect(shouldServeStreamingMetadata("Discordbot/2.0")).toBe(false);
  });

  it("respects custom htmlLimitedBots regex patterns including wildcard", () => {
    expect(shouldServeStreamingMetadata("MyCustomBot/1.0", "MyCustomBot")).toBe(false);
    expect(shouldServeStreamingMetadata("mycustombot/1.0", "MyCustomBot")).toBe(false);
    // Custom pattern replaces the default list.
    expect(shouldServeStreamingMetadata("Discordbot/2.0", "MyCustomBot")).toBe(true);
    expect(shouldServeStreamingMetadata("Mozilla/5.0 Chrome/130.0", ".*")).toBe(false);
    // Empty UA still streams even under wildcard.
    expect(shouldServeStreamingMetadata("", ".*")).toBe(true);
  });

  it("skips bot regex evaluation for oversized User-Agent strings (>1024 bytes)", () => {
    const oversized = "Discordbot/" + "a".repeat(1025);
    expect(shouldServeStreamingMetadata(oversized)).toBe(true);
    expect(shouldServeStreamingMetadata(oversized, ".*")).toBe(true);
  });

  it("falls back safely when htmlLimitedBots is an invalid regex", () => {
    expect(shouldServeStreamingMetadata("Discordbot/2.0", "[invalid")).toBe(false);
    expect(shouldServeStreamingMetadata("Mozilla/5.0 Chrome/130.0", "[invalid")).toBe(true);
  });
});
