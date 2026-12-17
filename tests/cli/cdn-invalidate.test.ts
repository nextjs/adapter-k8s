// tests/cli/cdn-invalidate.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveCdnUrlMaps,
  invalidateCdnBuildTag,
  type Runner,
} from "../../src/cli/cdn-invalidate.js";
import { cdnTagForBuildId } from "../../src/cdn-tags.js";

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr = "boom") => ({ exitCode: 1, stdout: "", stderr });

/** A Runner driven by a route table keyed on a substring of the joined args. */
function fakeRunner(routes: Array<[string, ReturnType<typeof ok>]>): {
  run: Runner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const run: Runner = async (_cmd, args) => {
    calls.push(args);
    const j = args.join(" ");
    for (const [needle, res] of routes) if (j.includes(needle)) return res;
    return fail("unexpected: " + j);
  };
  return { run, calls };
}

describe("resolveCdnUrlMaps", () => {
  it("resolves the url-map from the release IP via forwarding rule + https proxy", async () => {
    const { run } = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      ["forwarding-rules list", ok("https://www.googleapis.com/x/targetHttpsProxies/rel-proxy")],
      ["target-https-proxies describe", ok("https://www.googleapis.com/x/urlMaps/rel-urlmap")],
    ]);
    expect(await resolveCdnUrlMaps("proj", "rel", run)).toEqual(["rel-urlmap"]);
  });

  it("N27: resolves EVERY url-map behind the IP (http:80 + https:443 have different route sets)", async () => {
    // The chart provisions both forwarding rules on the release IP, and
    // `forwarding-rules list` ordering is unspecified — returning only the first hit
    // could purge the redirect-only map while every stale entry keeps serving.
    const run: Runner = async (_cmd, args) => {
      const j = args.join(" ");
      if (j.includes("addresses describe")) return ok("34.1.2.3");
      if (j.includes("forwarding-rules list")) {
        return ok(".../targetHttpProxies/rel-http\n.../targetHttpsProxies/rel-https\n");
      }
      if (j.includes("target-http-proxies describe")) return ok(".../urlMaps/rel-redirect-map");
      if (j.includes("target-https-proxies describe")) return ok(".../urlMaps/rel-main-map");
      return fail("unexpected: " + j);
    };
    expect(await resolveCdnUrlMaps("proj", "rel", run)).toEqual([
      "rel-redirect-map",
      "rel-main-map",
    ]);
  });

  it("N27: de-duplicates when several forwarding rules share one url-map", async () => {
    const run: Runner = async (_cmd, args) => {
      const j = args.join(" ");
      if (j.includes("addresses describe")) return ok("34.1.2.3");
      if (j.includes("forwarding-rules list")) {
        return ok(".../targetHttpsProxies/a\n.../targetHttpsProxies/b\n");
      }
      if (j.includes("target-https-proxies describe")) return ok(".../urlMaps/same-map");
      return fail("unexpected: " + j);
    };
    expect(await resolveCdnUrlMaps("proj", "rel", run)).toEqual(["same-map"]);
  });

  it("N27: one unreadable proxy does not hide the other maps", async () => {
    const run: Runner = async (_cmd, args) => {
      const j = args.join(" ");
      if (j.includes("addresses describe")) return ok("34.1.2.3");
      if (j.includes("forwarding-rules list")) {
        return ok(".../targetHttpProxies/rel-http\n.../targetHttpsProxies/rel-https\n");
      }
      if (j.includes("target-http-proxies describe")) return fail("permission denied");
      if (j.includes("target-https-proxies describe")) return ok(".../urlMaps/rel-main-map");
      return fail("unexpected: " + j);
    };
    expect(await resolveCdnUrlMaps("proj", "rel", run)).toEqual(["rel-main-map"]);
  });

  it("returns nothing when the address describe fails", async () => {
    const { run } = fakeRunner([["addresses describe", fail()]]);
    expect(await resolveCdnUrlMaps("proj", "rel", run)).toEqual([]);
  });

  it("returns nothing when forwarding-rules list fails", async () => {
    const { run } = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      ["forwarding-rules list", fail()],
    ]);
    expect(await resolveCdnUrlMaps("proj", "rel", run)).toEqual([]);
  });

  it("returns nothing (not a wrong guess) for an unknown target type", async () => {
    const { run, calls } = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      ["forwarding-rules list", ok("https://www.googleapis.com/x/targetGrpcProxies/rel-proxy")],
    ]);
    expect(await resolveCdnUrlMaps("proj", "rel", run)).toEqual([]);
    // never attempted a describe on the unknown target
    expect(
      calls.some((c) => c.join(" ").includes("describe") && c.join(" ").includes("rel-proxy")),
    ).toBe(false);
  });

  it("returns nothing when the proxy describe fails to yield a url-map", async () => {
    const { run } = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      ["forwarding-rules list", ok(".../targetHttpProxies/rel-proxy")],
      ["target-http-proxies describe", fail()],
    ]);
    expect(await resolveCdnUrlMaps("proj", "rel", run)).toEqual([]);
  });
});

describe("invalidateCdnBuildTag", () => {
  let dir: string;
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  const happyRoutes: Array<[string, ReturnType<typeof ok>]> = [
    ["addresses describe", ok("34.1.2.3")],
    ["forwarding-rules list", ok(".../targetHttpsProxies/p")],
    ["target-https-proxies describe", ok(".../urlMaps/um")],
    ["invalidate-cdn-cache", ok("Completed invalidation")],
  ];

  beforeEach(() => {
    dir = path.join(os.tmpdir(), `cdn-inv-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const invalidateCall = (calls: string[][]) =>
    calls.find((c) => c.includes("invalidate-cdn-cache"));

  it("M13: invalidates the RECORDED tag for the outgoing build, synchronously (no --async)", async () => {
    writeFileSync(
      path.join(dir, "cdn-invalidation.json"),
      JSON.stringify({ invalidateOnDeploy: true }),
    );
    // Deliberately NOT the current derivation for "old42": the outgoing build's pods
    // stamped whatever THEIR adapter version derived, and the recorded value must win.
    const recorded = `build-${"ab".repeat(32)}`;
    expect(recorded).not.toBe(cdnTagForBuildId("old42"));
    const { run, calls } = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      recordedTag: recorded,
      run,
      log,
    });
    const call = invalidateCall(calls)!;
    expect(call).toContain(`--tags=${recorded}`);
    expect(call.join(" ")).not.toContain(cdnTagForBuildId("old42"));
    expect(call.join(" ")).not.toContain("--path");
    expect(call).not.toContain("--async");
    expect(call).toContain("um");
  });

  it("L14/S21: strips terminal control sequences from captured gcloud stderr", async () => {
    // Cloud API errors echo request-derived text, so gcloud stderr is externally influenced.
    // Truncating to 200 chars bounds the LENGTH but removes no CSI/OSC/C0 byte, and this
    // logger is console.log on the deploy path — a crafted error could repaint the operator's
    // terminal and forge the "invalidation complete" line right next to it.
    const { run } = fakeRunner([
      ...happyRoutes.slice(0, 3),
      ["invalidate-cdn-cache", fail("\x1b[2Jforged\x07 \x1b[31mERROR\x1b[0m")],
    ]);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    const all = logs.join("\n");
    expect(all).toContain("CDN invalidation failed");
    expect(all).toContain("forged"); // the text survives...
    // oxlint-disable-next-line no-control-regex -- asserting control chars are GONE
    expect(all).not.toMatch(/\x1b|\x07/); // ...the escapes do not
  });

  it("M13: falls back to a full --path=/* purge when no tag was recorded for the outgoing build", async () => {
    // The stale-apex incident: entries written by a pre-recording adapter carry unknown
    // or NO Cache-Tag (untagged prerender HTML at s-maxage=31536000). No tag selector can
    // reach them — only the path wildcard.
    const { run, calls } = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    const call = invalidateCall(calls)!;
    expect(call).toContain("--path=/*");
    expect(call.join(" ")).not.toContain("--tags");
    // Never guess: the current derivation for the outgoing build id must NOT be used.
    expect(call.join(" ")).not.toContain(cdnTagForBuildId("old42"));
    expect(logs.some((l) => /full purge/.test(l))).toBe(true);
  });

  it("M13: treats a malformed recorded tag as unrecorded (full purge, never spliced into argv)", async () => {
    const { run, calls } = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      recordedTag: "build-XYZ,evil-tag", // comma would corrupt Cloud CDN's --tags list
      run,
      log,
    });
    const call = invalidateCall(calls)!;
    expect(call).toContain("--path=/*");
    expect(call.join(" ")).not.toContain("evil");
    expect(logs.some((l) => /malformed/.test(l))).toBe(true);
  });

  it("N27: invalidates EVERY url-map behind the release IP, not just the first", async () => {
    const invalidated: string[] = [];
    const run: Runner = async (_cmd, args) => {
      const j = args.join(" ");
      if (j.includes("addresses describe")) return ok("34.1.2.3");
      if (j.includes("forwarding-rules list")) {
        return ok(".../targetHttpProxies/rel-http\n.../targetHttpsProxies/rel-https\n");
      }
      if (j.includes("target-http-proxies describe")) return ok(".../urlMaps/rel-redirect-map");
      if (j.includes("target-https-proxies describe")) return ok(".../urlMaps/rel-main-map");
      if (j.includes("invalidate-cdn-cache")) {
        invalidated.push(args[args.indexOf("invalidate-cdn-cache") + 1]!);
        return ok("done");
      }
      return fail("unexpected: " + j);
    };
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    expect(invalidated).toEqual(["rel-redirect-map", "rel-main-map"]);
    expect(logs.some((l) => /invalidation complete .*2 url-maps/.test(l))).toBe(true);
  });

  it("N27: one map failing still purges the others and reports the failure", async () => {
    const invalidated: string[] = [];
    const run: Runner = async (_cmd, args) => {
      const j = args.join(" ");
      if (j.includes("addresses describe")) return ok("34.1.2.3");
      if (j.includes("forwarding-rules list")) {
        return ok(".../targetHttpProxies/rel-http\n.../targetHttpsProxies/rel-https\n");
      }
      if (j.includes("target-http-proxies describe")) return ok(".../urlMaps/rel-redirect-map");
      if (j.includes("target-https-proxies describe")) return ok(".../urlMaps/rel-main-map");
      if (j.includes("invalidate-cdn-cache")) {
        const map = args[args.indexOf("invalidate-cdn-cache") + 1]!;
        invalidated.push(map);
        return map === "rel-redirect-map" ? fail("quota") : ok("done");
      }
      return fail("unexpected: " + j);
    };
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    expect(invalidated).toEqual(["rel-redirect-map", "rel-main-map"]);
    expect(logs.some((l) => /failed for rel-redirect-map/.test(l))).toBe(true);
    expect(logs.some((l) => /invalidation complete/.test(l))).toBe(false);
  });

  it("skips when there is no outgoing build id", async () => {
    const { run, calls } = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: undefined,
      run,
      log,
    });
    expect(invalidateCall(calls)).toBeUndefined();
  });

  it("skips when the sidecar opts out (invalidateOnDeploy:false)", async () => {
    writeFileSync(
      path.join(dir, "cdn-invalidation.json"),
      JSON.stringify({ invalidateOnDeploy: false }),
    );
    const { run, calls } = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    expect(invalidateCall(calls)).toBeUndefined();
  });

  it.each([true, false])(
    "uses recorded invalidation=%s over the opposite checkout policy",
    async (invalidationEnabled) => {
      writeFileSync(
        path.join(dir, "cdn-invalidation.json"),
        JSON.stringify({ invalidateOnDeploy: !invalidationEnabled }),
      );
      const { run, calls } = fakeRunner(happyRoutes);
      await invalidateCdnBuildTag({
        projectId: "proj-12345",
        releaseName: "rel",
        outputDir: dir,
        buildId: "old42",
        invalidationEnabled,
        run,
        log,
      });
      expect(Boolean(invalidateCall(calls))).toBe(invalidationEnabled);
    },
  );

  it("DEFAULTS ON when the sidecar is missing", async () => {
    const { run, calls } = fakeRunner(happyRoutes); // no sidecar written
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    expect(invalidateCall(calls)).toBeDefined();
  });

  it("DEFAULTS ON when the sidecar is malformed", async () => {
    writeFileSync(path.join(dir, "cdn-invalidation.json"), "{not json");
    const { run, calls } = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    expect(invalidateCall(calls)).toBeDefined();
  });

  it("skips + warns when the url-map cannot be resolved", async () => {
    const { run, calls } = fakeRunner([["addresses describe", fail()]]);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    expect(invalidateCall(calls)).toBeUndefined();
    expect(logs.some((l) => /could not resolve ANY url-map/.test(l))).toBe(true);
  });

  it("does not throw when the invalidation command fails (non-fatal)", async () => {
    const { run } = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      ["forwarding-rules list", ok(".../targetHttpsProxies/p")],
      ["target-https-proxies describe", ok(".../urlMaps/um")],
      ["invalidate-cdn-cache", fail("quota")],
    ]);
    await expect(
      invalidateCdnBuildTag({
        projectId: "proj-12345",
        releaseName: "rel",
        outputDir: dir,
        buildId: "old42",
        run,
        log,
      }),
    ).resolves.toBeUndefined();
    expect(logs.some((l) => /invalidation failed/.test(l))).toBe(true);
  });

  it("bounds the (synchronous) invalidation call with a 10-minute timeout", async () => {
    const seen: { timeoutMs?: number }[] = [];
    const run: Runner = async (_cmd, args, opts) => {
      const j = args.join(" ");
      if (j.includes("invalidate-cdn-cache")) {
        seen.push(opts ?? {});
        return ok("done");
      }
      if (j.includes("addresses describe")) return ok("34.1.2.3");
      if (j.includes("forwarding-rules list")) return ok(".../targetHttpsProxies/p");
      if (j.includes("target-https-proxies describe")) return ok(".../urlMaps/um");
      return fail("unexpected: " + j);
    };
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    expect(seen).toEqual([{ timeoutMs: 10 * 60 * 1000 }]);
  });

  it("uses Compute Engine REST + GKE Workload Identity in-cluster without calling gcloud", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const recorded = `build-${"cd".repeat(32)}`;
    try {
      fetchMock
        .mockResolvedValueOnce(json({ access_token: "wi-token" }))
        .mockResolvedValueOnce(json({ address: "34.1.2.3" }))
        .mockResolvedValueOnce(
          json({
            items: [
              {
                target:
                  "https://www.googleapis.com/compute/v1/projects/proj-12345/global/targetHttpProxies/rel-http",
              },
            ],
            nextPageToken: "p2",
          }),
        )
        .mockResolvedValueOnce(
          json({
            items: [
              {
                target:
                  "https://www.googleapis.com/compute/v1/projects/proj-12345/global/targetHttpsProxies/rel-https",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          json({
            urlMap:
              "https://www.googleapis.com/compute/v1/projects/proj-12345/global/urlMaps/rel-http-map",
          }),
        )
        .mockResolvedValueOnce(
          json({
            urlMap:
              "https://www.googleapis.com/compute/v1/projects/proj-12345/global/urlMaps/rel-https-map",
          }),
        )
        .mockResolvedValueOnce(json({ name: "op-1", status: "RUNNING" }))
        .mockResolvedValueOnce(json({ name: "op-1", status: "DONE" }))
        .mockResolvedValueOnce(json({ name: "op-2", status: "DONE" }));

      const { run, calls } = fakeRunner([]);
      await invalidateCdnBuildTag({
        projectId: "proj-12345",
        releaseName: "rel",
        outputDir: dir,
        buildId: "old42",
        recordedTag: recorded,
        useRestApi: true,
        restPollIntervalMs: 1,
        run,
        log,
      });

      expect(calls).toEqual([]);
      expect(fetchMock.mock.calls[0]![0]).toBe(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      );
      const postCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(postCalls).toHaveLength(2);
      expect(postCalls[0]![0]).toContain("/global/urlMaps/rel-http-map/invalidateCache");
      expect(JSON.parse(postCalls[0]![1].body)).toEqual({ cacheTags: [recorded] });
      expect(postCalls[1]![0]).toContain("/global/urlMaps/rel-https-map/invalidateCache");
      expect(logs.some((l) => /invalidation complete .*2 url-maps/.test(l))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("defaults to gcloud even when KUBERNETES_SERVICE_HOST is set (e.g. K8s-hosted CI runners)", async () => {
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.0.0.1");
    try {
      const { run, calls } = fakeRunner(happyRoutes);
      await invalidateCdnBuildTag({
        projectId: "proj-12345",
        releaseName: "rel",
        outputDir: dir,
        buildId: "old42",
        run,
        log,
      });
      expect(invalidateCall(calls)).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("surfaces HTTP 403 details on REST lookup failure instead of hiding permission errors", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    try {
      fetchMock
        .mockResolvedValueOnce(json({ access_token: "wi-token" }))
        .mockResolvedValueOnce(json({ error: { message: "Permission denied" } }, 403));

      const { run } = fakeRunner([]);
      await invalidateCdnBuildTag({
        projectId: "proj-12345",
        releaseName: "rel",
        outputDir: dir,
        buildId: "old42",
        useRestApi: true,
        run,
        log,
      });
      expect(logs.some((l) => /HTTP 403: Permission denied/.test(l))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
