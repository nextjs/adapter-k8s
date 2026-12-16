// tests/preview-mode-id.test.ts
//
// P1 (SECURITY). Next compiles every middleware matcher with
// `missing: [{type: "header", key: "x-prerender-revalidate", value: <previewModeId>}]`, and the
// preview id is also every draft-mode browser's `__prerender_bypass` cookie. The adapter used to
// copy that value into the routing-manifest ConfigMap (and the GitOps bundle) and honored a
// client-supplied copy at both tiers, so anyone who read the ConfigMap, the repo, or their own
// draft-mode cookie could skip middleware. These tests pin the three halves of the fix: the build
// redacts it (and refuses to emit it anywhere), only the pool restores it, and no public ingress
// honors the header.
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { buildRoutingManifest } from "../src/manifest.js";
import {
  EDGE_STRIPPED_REQUEST_HEADERS,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
  PREVIEW_MODE_ID_PLACEHOLDER,
  buildProofHeaderNames,
  proofCoveredHeaderNames,
  routeGraphUsesPreviewPlaceholder,
  hydratePreviewModeConditions,
  matchesMiddleware,
  type MiddlewareMatcher,
} from "../src/routing-common.js";
import {
  applyIncomingRequestTrustBoundary,
  createPoolServer,
  enforceDispatchBodyBinding,
} from "../src/pool-server/server.js";
import { mockAppPage, mockOutputs, mockRouting } from "./helpers/mock-outputs.js";
import { signDispatch } from "./helpers/dispatch-proof.js";
import type { PoolDefinition } from "../src/types.js";

const PREVIEW_ID = "0123456789abcdef0123456789abcdef";
const SIGNING_KEY = "a".repeat(64);
const ENCRYPTION_KEY = "b".repeat(64);

// The exact matcher shape Next 16 emits for `matcher: "/todos/:path*"`.
const nextMatcher = (value: string) => ({
  source: "/todos/:path*",
  sourceRegex: "^\\/todos(?:\\/(.*))?[\\/#\\?]?$",
  missing: [{ type: "header" as const, key: "x-prerender-revalidate", value }],
});

describe("routing manifest preview-id redaction", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function build(opts: { matcherValue?: string; routing?: ReturnType<typeof mockRouting> } = {}) {
    dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-preview-id-"));
    mkdirSync(path.join(dir, ".next"), { recursive: true });
    writeFileSync(
      path.join(dir, ".next", "prerender-manifest.json"),
      JSON.stringify({
        preview: {
          previewModeId: PREVIEW_ID,
          previewModeSigningKey: SIGNING_KEY,
          previewModeEncryptionKey: ENCRYPTION_KEY,
        },
      }),
    );
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/todos" })],
      middleware: {
        pathname: "/_middleware",
        filePath: path.join(dir, ".next/server/middleware.js"),
        config: { matchers: [nextMatcher(opts.matcherValue ?? PREVIEW_ID)] },
      } as any,
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    return buildRoutingManifest({
      routing: opts.routing ?? mockRouting(),
      outputs,
      pools,
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.5.0",
      projectDir: dir,
    } as any);
  }

  // Build against an existing dir whose prerender manifest the test controls (or omits).
  function buildAt(projectDir: string) {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/todos" })],
      middleware: {
        pathname: "/_middleware",
        filePath: path.join(projectDir, ".next/server/middleware.js"),
        config: { matchers: [nextMatcher(PREVIEW_ID)] },
      } as any,
    });
    return buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools: new Map(),
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.5.0",
      projectDir,
    } as any);
  }

  it("replaces the preview id in middleware matchers with the unmatchable placeholder", () => {
    const manifest = build();
    expect(manifest.middleware?.matchers?.[0]?.missing).toEqual([
      { type: "header", key: "x-prerender-revalidate", value: PREVIEW_MODE_ID_PLACEHOLDER },
    ]);
    const serialized = JSON.stringify(manifest);
    for (const secret of [PREVIEW_ID, SIGNING_KEY, ENCRYPTION_KEY]) {
      expect(serialized).not.toContain(secret);
    }
  });

  // A literal value on Next's preview-condition keys is indistinguishable from a stale or
  // mismatched id, so the build refuses it rather than guess (conditions on any other key are
  // carried verbatim — see manifest.test.ts).
  it("refuses any literal value left on x-prerender-revalidate after redaction", () => {
    expect(() => build({ matcherValue: "something-else" })).toThrow(/still carry a literal/);
  });

  // Next gates `fallback: false` dynamic routes on a draft-mode cookie equal to the id
  // (build-complete.js fallbackFalseHasCondition). A real 16.3.8 Pages `getStaticPaths` build
  // tripped the leak guard before the route graph was redacted too.
  it("redacts the fallback:false draft-mode cookie condition in the route graph", () => {
    const routing = mockRouting();
    routing.dynamicRoutes = [
      {
        source: "/blog/[slug]",
        sourceRegex: "^/blog/(?<nxtPslug>[^/]+?)(?:/)?$",
        destination: "/blog/[slug]?nxtPslug=$nxtPslug",
        has: [
          { type: "cookie", key: "__prerender_bypass", value: PREVIEW_ID },
          { type: "cookie", key: "__next_preview_data" },
        ],
      } as any,
    ];
    const manifest = build({ routing });
    expect((manifest.routeGraph as any).dynamicRoutes[0].has).toEqual([
      { type: "cookie", key: "__prerender_bypass", value: PREVIEW_MODE_ID_PLACEHOLDER },
      { type: "cookie", key: "__next_preview_data" },
    ]);
    expect(routeGraphUsesPreviewPlaceholder(manifest.routeGraph)).toBe(true);
    expect(JSON.stringify(manifest)).not.toContain(PREVIEW_ID);
  });

  it("fails loudly on an unreadable prerender manifest instead of skipping redaction", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-preview-id-"));
    mkdirSync(path.join(dir, ".next"), { recursive: true });
    writeFileSync(path.join(dir, ".next", "prerender-manifest.json"), "{not json");
    const outputs = mockOutputs({ appPages: [mockAppPage({ pathname: "/" })] });
    expect(() =>
      buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools: new Map(),
        buildId: "b",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.5.0",
        projectDir: dir,
      } as any),
    ).toThrow(/prerender-manifest\.json/);
  });

  // Council R2: the secret-substring guard trusts prerender-manifest.json to name the id. When it
  // names a different id (stale file), none, or is absent, the routes still carry the real one.
  for (const [label, preview] of [
    ["a stale id from another build", { previewModeId: "f".repeat(32) }],
    ["an empty preview block", {}],
  ] as const) {
    it(`fails the build when prerender-manifest.json has ${label}`, () => {
      dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-preview-id-"));
      mkdirSync(path.join(dir, ".next"), { recursive: true });
      writeFileSync(
        path.join(dir, ".next", "prerender-manifest.json"),
        JSON.stringify({ preview }),
      );
      expect(() => buildAt(dir)).toThrow(/still carry a literal header condition/);
    });
  }

  it("fails the build when prerender-manifest.json is missing but the routes carry the id", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-preview-id-"));
    expect(() => buildAt(dir)).toThrow(/x-prerender-revalidate/);
  });

  it("fails the build if a preview secret survives anywhere else in the manifest", () => {
    const routing = mockRouting();
    // A field redaction does not reach (here a route destination) must still stop the build.
    routing.beforeFiles = [
      { source: "/leak", sourceRegex: "^/leak$", destination: `/todos?id=${PREVIEW_ID}` } as any,
    ];
    expect(() => build({ routing })).toThrow(/preview-mode secrets/);
  });
});

describe("preview-id matcher semantics", () => {
  const redacted: MiddlewareMatcher[] = [
    {
      regexp: "^\\/todos(?:\\/(.*))?[\\/#\\?]?$",
      missing: [
        { type: "header", key: "x-prerender-revalidate", value: PREVIEW_MODE_ID_PLACEHOLDER },
      ],
    },
  ];
  const url = new URL("https://app.example.com/todos/1");
  const withHeader = (value: string) => new Headers({ "x-prerender-revalidate": value });

  it("un-hydrated (routing tier): no header value can make the matcher miss", () => {
    for (const value of [PREVIEW_ID, "__ADAPTER_K8S_PREVIEW_MODE_ID__", "", "(?!)"]) {
      expect(matchesMiddleware(redacted, url, withHeader(value))).toBe(true);
    }
  });

  it("hydrated (pool): the build's own id skips middleware exactly as under next start", () => {
    const hydrated = hydratePreviewModeConditions(redacted, PREVIEW_ID);
    expect(matchesMiddleware(hydrated, url, withHeader(PREVIEW_ID))).toBe(false);
    expect(matchesMiddleware(hydrated, url, withHeader("wrong"))).toBe(true);
    expect(matchesMiddleware(hydrated, url, new Headers())).toBe(true);
    // The input is not mutated: the routing tier's copy stays redacted.
    expect(redacted[0]!.missing![0]!.value).toBe(PREVIEW_MODE_ID_PLACEHOLDER);
  });

  it("hydration without an id leaves the fail-safe placeholder in place", () => {
    expect(hydratePreviewModeConditions(redacted, undefined)).toBe(redacted);
  });

  it("binds the revalidation headers in every proof, with or without middleware", () => {
    // Intrinsic coverage: no caller's build list can forget them.
    for (const h of PRERENDER_REVALIDATE_REQUEST_HEADERS) {
      expect(proofCoveredHeaderNames([])).toContain(h);
      expect(proofCoveredHeaderNames(undefined)).toContain(h);
    }
    // ...and never via the matcher-derived list, whose consumers sign client wire bytes.
    const names = buildProofHeaderNames({
      middleware: { filePath: "m.js", matchers: redacted },
    } as any);
    for (const h of PRERENDER_REVALIDATE_REQUEST_HEADERS) expect(names).not.toContain(h);
  });

  // @next/routing's matchesCondition falls back to literal equality; the placeholder's newline
  // keeps that unreachable, because no header or cookie value on the wire can carry one.
  it("the placeholder cannot be sent as a header or cookie value", () => {
    expect(
      () => new Headers({ cookie: `__prerender_bypass=${PREVIEW_MODE_ID_PLACEHOLDER}` }),
    ).toThrow();
    expect(() => new Headers({ "x-prerender-revalidate": PREVIEW_MODE_ID_PLACEHOLDER })).toThrow();
  });

  it("the routing tier's strip list carries the revalidation headers", () => {
    for (const h of PRERENDER_REVALIDATE_REQUEST_HEADERS) {
      expect(EDGE_STRIPPED_REQUEST_HEADERS).toContain(h);
    }
  });
});

describe("pool trust boundary and the revalidation credential", () => {
  let server: ReturnType<typeof createPoolServer> | null = null;
  afterEach(async () => {
    if (server) await server.close();
    server = null;
  });

  async function seenHeaders(headers: (port: number) => Record<string, string>) {
    let seen: IncomingMessage["headers"] = {};
    server = createPoolServer({
      onRequest: (req: IncomingMessage, res: ServerResponse) => {
        seen = { ...req.headers };
        res.writeHead(200);
        res.end("ok");
      },
      port: 0,
      internalSecret: "the-secret",
    });
    const { port } = await server.start();
    await fetch(`http://127.0.0.1:${port}/todos/1`, { headers: headers(port) });
    return seen;
  }

  it("strips a client-supplied x-prerender-revalidate from an unsigned request", async () => {
    const seen = await seenHeaders(() => ({
      "x-prerender-revalidate": PREVIEW_ID,
      "x-prerender-revalidate-if-generated": "1",
    }));
    expect(seen["x-prerender-revalidate"]).toBeUndefined();
    expect(seen["x-prerender-revalidate-if-generated"]).toBeUndefined();
  });

  it("keeps it on a hop whose proof SIGNED it (a sibling pool relaying its own revalidation)", async () => {
    const seen = await seenHeaders((port) =>
      signDispatch(
        "the-secret",
        "GET",
        "/todos/1",
        { "x-output-id": "/todos/[id]", "x-prerender-revalidate": PREVIEW_ID },
        { authority: `127.0.0.1:${port}` },
      ),
    );
    expect(seen["x-output-id"]).toBe("/todos/[id]");
    expect(seen["x-prerender-revalidate"]).toBe(PREVIEW_ID);
  });

  // Council R1: a proof minted WITHOUT the header (every edge-minted proof) must not vouch for one
  // appended afterwards — the transcript binds it absent, so the proof fails and the request is
  // handled as untrusted.
  for (const [name, value] of [
    ["x-prerender-revalidate", PREVIEW_ID],
    ["x-prerender-revalidate-if-generated", "1"],
  ] as const) {
    it(`rejects a valid proof once ${name} is appended after signing`, async () => {
      const seen = await seenHeaders((port) => ({
        ...signDispatch(
          "the-secret",
          "GET",
          "/todos/1",
          { "x-output-id": "/todos/[id]" },
          { authority: `127.0.0.1:${port}` },
        ),
        [name]: value,
      }));
      expect(seen["x-output-id"]).toBeUndefined();
      expect(seen[name]).toBeUndefined();
    });
  }

  it("drops it when the body binding revokes a verified proof", () => {
    const body = Buffer.from("signed-body");
    const req = {
      method: "POST",
      url: "/todos/1",
      headers: signDispatch(
        "the-secret",
        "POST",
        "/todos/1",
        { "x-output-id": "/todos/[id]", "x-prerender-revalidate": PREVIEW_ID },
        { authority: "127.0.0.1", body },
      ),
    } as unknown as IncomingMessage;
    req.headers.host = "127.0.0.1";
    expect(applyIncomingRequestTrustBoundary(req, { internalSecret: "the-secret" })).toBe(true);
    expect(req.headers["x-prerender-revalidate"]).toBe(PREVIEW_ID);
    expect(enforceDispatchBodyBinding(req, Buffer.from("swapped-body"))).toBe(false);
    expect(req.headers["x-prerender-revalidate"]).toBeUndefined();
    expect(req.headers["x-output-id"]).toBeUndefined();
  });

  it("never keeps it on the legacy no-secret trust flag", () => {
    const req = {
      method: "GET",
      url: "/todos/1",
      headers: { host: "127.0.0.1", "x-prerender-revalidate": PREVIEW_ID },
    } as unknown as IncomingMessage;
    applyIncomingRequestTrustBoundary(req, { trustInternalHeaders: true });
    expect(req.headers["x-prerender-revalidate"]).toBeUndefined();
  });

  it("keeps it only for the in-process revalidate door that opts in", () => {
    const make = () =>
      ({
        method: "GET",
        url: "/todos/1",
        headers: { host: "127.0.0.1", "x-prerender-revalidate": PREVIEW_ID },
      }) as unknown as IncomingMessage;
    const plain = make();
    applyIncomingRequestTrustBoundary(plain, { internalSecret: "the-secret" });
    expect(plain.headers["x-prerender-revalidate"]).toBeUndefined();

    const loopback = make();
    applyIncomingRequestTrustBoundary(loopback, {
      internalSecret: "the-secret",
      allowPrerenderRevalidate: true,
    });
    expect(loopback.headers["x-prerender-revalidate"]).toBe(PREVIEW_ID);
  });
});
