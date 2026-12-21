// tests/next-runtime/image-png.test.ts
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import {
  MAX_PNG_ANIMATION_CHUNKS,
  MAX_PNG_DIMENSION,
  MAX_PNG_PRE_IDAT_CHUNKS,
  validatePngBuffer,
} from "../../src/next-runtime/image-png.js";
import { createImageOptimizer } from "../../src/next-runtime/image-optimizer.js";
import { createImageRequestHandler } from "../../src/pool-server/image-handler.js";
import type { RoutingManifest } from "../../src/types.js";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function rawChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  return out;
}

function makeIhdr(width: number, height: number): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = 8; // bit depth
  data[9] = 2; // RGB
  return rawChunk("IHDR", data);
}

describe("validatePngBuffer", () => {
  it("passes non-PNG buffers immediately", () => {
    expect(validatePngBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ ok: true });
    expect(validatePngBuffer(Buffer.alloc(0))).toEqual({ ok: true });
  });

  it("passes normal PNGs and exact limit boundaries", async () => {
    const realPng = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } },
    })
      .png()
      .toBuffer();
    expect(validatePngBuffer(realPng)).toEqual({ ok: true });

    // Boundary: 65_535 x 65_535 dimensions + exactly 1000 pre-IDAT chunks
    const textChunk = rawChunk("tEXt", Buffer.from("k\0v"));
    const atLimit = Buffer.concat([
      PNG_SIG,
      makeIhdr(MAX_PNG_DIMENSION, MAX_PNG_DIMENSION),
      ...Array.from({ length: MAX_PNG_PRE_IDAT_CHUNKS }, () => textChunk),
      rawChunk("IDAT", Buffer.from([0])),
      rawChunk("IEND"),
    ]);
    expect(validatePngBuffer(atLimit)).toEqual({ ok: true });
  });

  it("rejects IHDR dimension bombs (> 65_535 px or 0 px)", () => {
    const wide = Buffer.concat([PNG_SIG, makeIhdr(MAX_PNG_DIMENSION + 1, 10), rawChunk("IEND")]);
    expect(validatePngBuffer(wide)).toMatchObject({ ok: false, reason: "dimensions-exceed-limit" });

    const tall = Buffer.concat([PNG_SIG, makeIhdr(10, MAX_PNG_DIMENSION + 1), rawChunk("IEND")]);
    expect(validatePngBuffer(tall)).toMatchObject({ ok: false, reason: "dimensions-exceed-limit" });

    const zero = Buffer.concat([PNG_SIG, makeIhdr(0, 10), rawChunk("IEND")]);
    expect(validatePngBuffer(zero)).toMatchObject({ ok: false, reason: "dimensions-exceed-limit" });
  });

  it("rejects excessive pre-IDAT chunks (> 1000) while allowing post-IDAT chunks", () => {
    const textChunk = rawChunk("tEXt", Buffer.from("k\0v"));
    const preFlood = Buffer.concat([
      PNG_SIG,
      makeIhdr(16, 16),
      ...Array.from({ length: MAX_PNG_PRE_IDAT_CHUNKS + 1 }, () => textChunk),
      rawChunk("IDAT", Buffer.from([0])),
      rawChunk("IEND"),
    ]);
    expect(validatePngBuffer(preFlood)).toMatchObject({
      ok: false,
      reason: "too-many-pre-idat-chunks",
    });

    // Post-IDAT chunks (e.g., many IDAT segments) do not trip the pre-IDAT limit
    const idatChunk = rawChunk("IDAT", Buffer.from([0]));
    const postMany = Buffer.concat([
      PNG_SIG,
      makeIhdr(16, 16),
      ...Array.from({ length: MAX_PNG_PRE_IDAT_CHUNKS + 50 }, () => idatChunk),
      rawChunk("IEND"),
    ]);
    expect(validatePngBuffer(postMany)).toEqual({ ok: true });
  });

  it("rejects excessive APNG animation chunks (> 100_000 fcTL/fdAT)", () => {
    const fdat = rawChunk("fdAT");
    const atLimit = Buffer.concat([
      PNG_SIG,
      makeIhdr(16, 16),
      rawChunk("IDAT", Buffer.from([0])),
      ...Array.from({ length: MAX_PNG_ANIMATION_CHUNKS }, () => fdat),
      rawChunk("IEND"),
    ]);
    expect(validatePngBuffer(atLimit)).toEqual({ ok: true });

    const overLimit = Buffer.concat([
      PNG_SIG,
      makeIhdr(16, 16),
      rawChunk("IDAT", Buffer.from([0])),
      ...Array.from({ length: MAX_PNG_ANIMATION_CHUNKS + 1 }, () => fdat),
      rawChunk("IEND"),
    ]);
    expect(validatePngBuffer(overLimit)).toMatchObject({
      ok: false,
      reason: "too-many-animation-chunks",
    });
  });

  it("handles truncated or overflowing chunk lengths cleanly without throwing", () => {
    const bogus = Buffer.alloc(24);
    PNG_SIG.copy(bogus, 0);
    bogus.writeUInt32BE(0xffffffff, 8);
    bogus.write("tEXt", 12, "ascii");
    expect(validatePngBuffer(bogus)).toEqual({ ok: true });
  });

  it("causes createImageOptimizer().optimize() to reject PNG bombs with ImageError 400", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const optimizer = createImageOptimizer(repoRoot, path.join(repoRoot, ".next-nonexistent"));

    const bomb = Buffer.concat([
      PNG_SIG,
      makeIhdr(70_000, 70_000),
      rawChunk("IDAT", Buffer.from([0])),
      rawChunk("IEND"),
    ]);

    await expect(
      optimizer.optimize(bomb, "image/png", null, null, {
        href: "/bomb.png",
        isAbsolute: false,
        isStatic: false,
        width: 32,
        quality: 75,
        mimeType: "image/png",
        sizes: [32],
        minimumCacheTTL: 60,
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "The requested resource isn't a valid image.",
    });
  });

  it("rejects a PNG dimension bomb end-to-end through createImageRequestHandler with HTTP 400", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const distDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-png-bomb-"));
    try {
      mkdirSync(path.join(distDir, "static"), { recursive: true });
      const bomb = Buffer.concat([
        PNG_SIG,
        makeIhdr(70_000, 70_000),
        rawChunk("IDAT", Buffer.from([0])),
        rawChunk("IEND"),
      ]);
      writeFileSync(path.join(distDir, "static", "bomb.png"), bomb);

      const handler = createImageRequestHandler({
        projectDir: repoRoot,
        distDir,
        buildId: "test-build",
        basePath: "",
        routingManifest: {
          routeGraph: {
            caseSensitive: true,
            beforeMiddleware: [],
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
            },
          },
          pathnames: [],
          i18n: null,
          buildId: "test-build",
          builtAt: "2026-01-01T00:00:00.000Z",
          basePath: "",
          trailingSlash: false,
          middleware: null,
          poolAssignments: {},
          pprRoutes: {},
          nextVersion: "16.5.1",
        } as unknown as RoutingManifest,
        hasMiddleware: false,
        middlewareMatchers: undefined,
        getBoundPort: () => 0,
        resolveWithinRoot: (root, rel) => {
          const resolved = path.resolve(root, `.${rel.startsWith("/") ? rel : `/${rel}`}`);
          return resolved === root || resolved.startsWith(root + path.sep) ? resolved : null;
        },
      });

      let status = 0;
      let body = "";
      let headersSent = false;
      const req = {
        method: "GET",
        url: "/_next/image?url=%2F_next%2Fstatic%2Fbomb.png&w=64&q=75",
        headers: { accept: "image/png" },
      } as unknown as IncomingMessage;
      const res = {
        get headersSent() {
          return headersSent;
        },
        setHeader() {},
        writeHead(code: number) {
          status = code;
          headersSent = true;
        },
        end(chunk?: unknown) {
          if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        },
      } as unknown as ServerResponse;

      await handler.handle(req, res, new URL(`http://127.0.0.1${req.url}`), () => {});
      await handler.drainPendingWork();
      expect(status).toBe(400);
      expect(body).toBe("The requested resource isn't a valid image.");
    } finally {
      rmSync(distDir, { recursive: true, force: true });
    }
  });
});
