// tests/pool-server/next-internal-headers.test.ts
//
// Automated drift guard: scans installed `next/dist/**/*.js` (excluding `esm/` and vendored
// non-`next-server` packages under `compiled/`) for every `x-next-*` header literal AND checks
// Next's `server-ipc/utils.js` `INTERNAL_HEADERS`, asserting that every header is either stripped
// at both adapter ingress boundaries (pool-server + routing-service) or explicitly allowlisted
// with a documented justification.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { applyIncomingRequestTrustBoundary } from "../../src/pool-server/server.js";
import {
  createRequestHandler,
  edgeStrippedHeadersForRequest,
} from "../../src/routing-service/handler.js";
import type { RoutingManifest } from "../../src/types.js";

const require = createRequire(import.meta.url);

/**
 * Headers discovered in `next/dist` that are intentionally NOT stripped on untrusted pool ingress.
 * Every entry MUST have a documented security justification. Any new `x-next-*` header added by a
 * future Next.js release will fail this suite until explicitly audited and either stripped or
 * justified here.
 */
const ALLOWLISTED_NEXT_HEADERS: Record<string, string> = {
  "x-next-revalidated-tags":
    "Sent by Next action-handler.js on loopback Server Action redirects alongside x-next-revalidate-tag-token; ignored by Next server-utils.js unless x-next-revalidate-tag-token matches previewModeId.",
  "x-next-revalidate-tag-token":
    "Cryptographic previewModeId token verified by Next server-utils.js before honoring x-next-revalidated-tags on Server Action loopback redirects.",
};

function walkNextDistJs(dir: string, acc: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      // Skip ESM duplicate builds and third-party vendored bundles under compiled/ (keep next-server).
      if (ent.name === "esm") continue;
      const rel = full.replaceAll("\\", "/");
      if (rel.includes("/dist/compiled/") && !rel.includes("/dist/compiled/next-server")) continue;
      walkNextDistJs(full, acc);
    } else if (ent.name.endsWith(".js")) {
      acc.push(full);
    }
  }
  return acc;
}

function scanNextDistXNextHeaders(): Set<string> {
  const nextPkgPath = require.resolve("next/package.json");
  const distDir = path.join(path.dirname(nextPkgPath), "dist");
  const found = new Set<string>();
  const pattern = /["'`](x-next-[a-z0-9-]+)["'`]/gi;
  for (const file of walkNextDistJs(distDir)) {
    const content = readFileSync(file, "utf8");
    for (const match of content.matchAll(pattern)) {
      found.add(match[1]!.toLowerCase());
    }
  }
  return found;
}

function strippedByBothIngressTiers(headerName: string): {
  poolStripped: boolean;
  edgeStripped: boolean;
} {
  const concrete = headerName.endsWith("-") ? `${headerName}probe` : headerName;
  const req = {
    method: "GET",
    url: "/",
    headers: {
      host: "example.com",
      [concrete]: "spoofed-value",
    },
  } as unknown as IncomingMessage;
  applyIncomingRequestTrustBoundary(req, { internalSecret: "test-secret" });
  const poolStripped = req.headers[concrete] === undefined;

  const edgeRemoved = edgeStrippedHeadersForRequest([
    { key: ":method", value: "GET" },
    { key: ":path", value: "/" },
    { key: ":authority", value: "example.com" },
    { key: concrete, value: "spoofed-value" },
  ]);
  const edgeStripped = edgeRemoved.includes(concrete);
  return { poolStripped, edgeStripped };
}

describe("Next.js x-next-* and INTERNAL_HEADERS ingress drift guard", () => {
  it("strips or explicitly allowlists every x-next-* literal in installed next/dist", () => {
    const discovered = scanNextDistXNextHeaders();
    expect(discovered.size).toBeGreaterThan(0);

    const unguarded: string[] = [];
    for (const header of [...discovered].sort()) {
      if (Object.hasOwn(ALLOWLISTED_NEXT_HEADERS, header)) {
        expect(ALLOWLISTED_NEXT_HEADERS[header]!.trim().length).toBeGreaterThan(0);
        continue;
      }
      const { poolStripped, edgeStripped } = strippedByBothIngressTiers(header);
      if (!poolStripped || !edgeStripped) {
        unguarded.push(`${header} (pool=${poolStripped}, edge=${edgeStripped})`);
      }
    }
    expect(unguarded).toEqual([]);

    // Prevent stale allowlist entries if upstream removes a header.
    for (const allowed of Object.keys(ALLOWLISTED_NEXT_HEADERS)) {
      expect(discovered.has(allowed)).toBe(true);
    }
  });

  it("strips every header in installed Next server-ipc INTERNAL_HEADERS at both ingress tiers", () => {
    const { INTERNAL_HEADERS } = require("next/dist/server/lib/server-ipc/utils") as {
      INTERNAL_HEADERS: string[];
    };
    expect(Array.isArray(INTERNAL_HEADERS)).toBe(true);
    expect(INTERNAL_HEADERS.length).toBeGreaterThan(0);

    const unguarded: string[] = [];
    for (const header of INTERNAL_HEADERS) {
      const { poolStripped, edgeStripped } = strippedByBothIngressTiers(header.toLowerCase());
      if (!poolStripped || !edgeStripped) {
        unguarded.push(`${header} (pool=${poolStripped}, edge=${edgeStripped})`);
      }
    }
    expect(unguarded).toEqual([]);
  });

  it("strips spoofed x-next-* and dynamic x-next-internal-* headers before routing/middleware see them", async () => {
    const spoofedHeaders = [
      "x-next-resume-state-length",
      "x-next-cache-tags",
      "x-next-prelude-metadata",
      "x-next-error-status",
      "x-next-internal-go-token",
      "x-next-internal-go-rewrite-host",
      "x-next-internal-future-probe",
      "x-nextjs-switchyard-connection",
    ];

    const seenByMiddleware: Record<string, string | null> = {};
    const manifest = {
      routeGraph: {
        caseSensitive: true,
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
      },
      pathnames: ["/"],
      i18n: null,
      buildId: "test-build",
      builtAt: "2026-01-01T00:00:00.000Z",
      basePath: "",
      trailingSlash: false,
      middleware: {
        filePath: "middleware.js",
        runtime: "nodejs",
        matchers: [{ regexp: "^/.*$", originalSource: "/:path*" }],
      },
      poolAssignments: { "/": "default" },
      pprRoutes: {},
      nextVersion: "16.5.1",
    } as unknown as RoutingManifest;

    const handler = createRequestHandler(manifest, {
      default: async (ctx: {
        request: { headers: Record<string, string | string[] | undefined> };
      }) => {
        for (const name of spoofedHeaders) {
          const val = ctx.request.headers[name];
          seenByMiddleware[name] = typeof val === "string" ? val : null;
        }
        return { response: new Response(null, { headers: { "x-middleware-next": "1" } }) };
      },
    });

    const resp = await handler([
      { key: ":method", value: "GET" },
      { key: ":path", value: "/" },
      { key: ":authority", value: "example.com" },
      { key: ":scheme", value: "http" },
      ...spoofedHeaders.map((key) => ({ key, value: "attacker-value" })),
    ]);

    for (const name of spoofedHeaders) {
      expect(seenByMiddleware[name]).toBeNull();
    }
    const removeHeaders = resp.requestHeaders?.response?.headerMutation?.removeHeaders ?? [];
    for (const name of spoofedHeaders) {
      expect(removeHeaders).toContain(name);
    }
  });
});
