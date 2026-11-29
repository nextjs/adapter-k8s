// src/build/staging.ts
import { constants, existsSync, statSync } from "node:fs";
import { copyFile, cp, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { StaticAssetEntry } from "../types.js";
import { OUTPUT_DIR } from "./config-loader.js";

export interface StagingFailure {
  source: string;
  dest: string;
  message: string;
}

const EXTERNAL_ASSET_DIR = ".adapter-k8s-external";

function escapesContext(relPath: string): boolean {
  const normalized = path.normalize(relPath);
  return (
    path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(".." + path.sep)
  );
}

// The staged destination must stay inside the build context. See the N50 note on
// assetDestPath: without this assertion a `../`-prefixed traced-asset key either put the
// file outside `context/` (silently absent from the image) or overwrote repo files.
function assertStagedWithin(stageDir: string, absDest: string, destRelativePath: string): void {
  if (absDest !== stageDir && !absDest.startsWith(stageDir + path.sep)) {
    throw new Error(
      `[adapter-k8s] Refusing to stage outside the Docker build context: ` +
        `"${destRelativePath}" resolves to ${absDest}, which is not under ${stageDir}. ` +
        `A traced-asset key containing ".." (a dependency above the tracing root — a ` +
        `file:/link: dependency, a pnpm store outside the tree, or a narrow ` +
        `outputFileTracingRoot) would either be missing from the image or overwrite files ` +
        `in your repository. Hoist the dependency into the app's node_modules, or widen ` +
        `outputFileTracingRoot so the asset is traced under the root.`,
    );
  }
}

/**
 * `config/` inside a build context is the ADAPTER'S reserved namespace — the fresh
 * routing/pool/static manifests are written there by this build, and the routing image's
 * manifest-match guard treats that copy as the build's identity. A TRACED asset must never
 * land there: `adapter-k8s emulate` leaves scratch copies of those very files in
 * projectDir/config/, Next's tracer sweeps them into the NODE middleware's asset set, and
 * the asset loops would clobber the fresh manifests with days-old ones. Measured on GKE
 * 2026-07-30: eight consecutive deploys refused by the guard, staged manifest two days
 * older than its build.
 */
const RESERVED_CONTEXT_FILES = new Set([
  "package.json",
  "pool-server.cjs",
  "routing-service.cjs",
  "retention-cleanup.cjs",
  "Dockerfile",
  ".dockerignore",
]);

export function isReservedContextDest(relDest: string): boolean {
  const normalized = path.normalize(relDest).split(path.sep).join("/");
  return (
    normalized === "config" ||
    normalized.startsWith("config/") ||
    RESERVED_CONTEXT_FILES.has(normalized)
  );
}

/**
 * Sibling files a prerendered document needs at RUNTIME that the static-assets manifest
 * does not carry: the `.meta` next to a `server/{app,pages}` html prerender (postponed
 * state + segmentPaths — what the fs-mirror seed reads). The staging loop copies exactly
 * the manifest's filePaths, so pool images shipped `.html` + `.segments` with ZERO `.meta`
 * files and every PPR fs-mirror seed silently missed in containers (measured:
 * resume-data-cache pods) while local runs — cwd = the real build dir — worked.
 */
export function prerenderSiblingFiles(asset: { filePath: string; prerender?: boolean }): string[] {
  if (!asset.prerender) return [];
  if (!/(^|[/\\])server[/\\](app|pages)[/\\]/.test(asset.filePath)) return [];
  if (!asset.filePath.endsWith(".html")) return [];
  return [`${asset.filePath.slice(0, -".html".length)}.meta`];
}

/**
 * Per-build Docker context file stager. Encapsulates deduplication (`stagedPaths`),
 * failure collection (`stagingFailures`), and warning deduplication (`rebasedAssetWarnings`)
 * so concurrent or sequential builds in the same process never share mutable staging state.
 */
export class BuildStager {
  // Track staged paths per build to avoid redundant work and loops
  readonly stagedPaths = new Set<string>();

  // N50 (review, Medium): copy failures used to be swallowed as a `console.warn` buried in
  // `next build` output — an EACCES/ENOSPC mid-copy shipped an image missing a page handler
  // with an exit code of 0. Failures are collected here and thrown as a group at the end of
  // onBuildComplete, so the build fails with the full list instead of one line per file.
  readonly stagingFailures: StagingFailure[] = [];

  private readonly rebasedAssetWarnings = new Set<string>();

  reset(): void {
    this.stagedPaths.clear();
    this.stagingFailures.length = 0;
    this.rebasedAssetWarnings.clear();
  }

  // Traced-asset keys are relative to ctx.repoRoot (the tracing root), which differs from
  // ctx.projectDir in a monorepo/workspace. Entrypoints are staged relative to projectDir,
  // so an asset that lives *under* projectDir must be re-based to a projectDir-relative
  // destination — otherwise Node's upward node_modules walk from the (projectDir-relative)
  // entrypoint can't reach it. Assets outside projectDir but INSIDE repoRoot (hoisted to
  // repoRoot/node_modules, which is already the common layout) keep their repoRoot-relative
  // key, which lands them where the upward walk expects. Sibling-workspace-package assets
  // remain a known gap (warned about at build time). When repoRoot === projectDir this is a
  // no-op.
  //
  // N50 (review #9, reproduced). Next keys traced assets as `path.relative(repoRoot, file)`,
  // so a traced file ABOVE the lockfile-detected root yields a `../`-prefixed key — real
  // triggers: a `file:`/`link:` dependency, a linked `next` checkout, a pnpm store outside the
  // tree, a narrow `outputFileTracingRoot`. This function returned that key verbatim and
  // `stageFile` did a bare `path.join(stageDir, key)`, with two observed outcomes:
  //   (a) the asset lands OUTSIDE `context/`, so `COPY context/ .` misses it and the image
  //       silently lacks a runtime dependency (exactly the sharp-incident shape); and
  //   (b) with enough `../` segments, `cp -r` OVERWRITES FILES IN THE REPO. Measured:
  //       stageFile(projectDir, evil, "../../../../../../package.json") replaced
  //       `<repo>/package.json` with the source file's contents.
  // Escaping keys are now rebased into a synthetic in-context path (never `..`), and
  // stageFile asserts containment as a backstop.
  assetDestPath(projectDir: string, repoRootRelativeKey: string, absAsset: string): string {
    const normalizedProjectDir = path.resolve(projectDir);
    const abs = path.isAbsolute(absAsset)
      ? path.resolve(absAsset)
      : path.resolve(normalizedProjectDir, absAsset);
    if (abs === normalizedProjectDir || abs.startsWith(normalizedProjectDir + path.sep)) {
      return path.relative(normalizedProjectDir, abs);
    }
    if (!escapesContext(repoRootRelativeKey)) return path.normalize(repoRootRelativeKey);

    // The key escapes the build context. Rebase it into a path that stays inside:
    //   - anything under a `node_modules/` segment is re-rooted at the LAST such segment, so
    //     `../../pnpm-store/v3/node_modules/foo/index.js` → `node_modules/foo/index.js` and
    //     Node's upward walk from the staged entrypoint still resolves it;
    //   - anything else is flattened under `.adapter-k8s-external/`, which at least ships the
    //     bytes inside the image instead of silently dropping them (or clobbering the repo).
    const segments = path.normalize(repoRootRelativeKey).split(path.sep);
    const lastNodeModules = segments.lastIndexOf("node_modules");
    const rebased =
      lastNodeModules === -1
        ? path.join(
            EXTERNAL_ASSET_DIR,
            ...segments.filter((s) => s !== ".." && s !== "." && s !== ""),
          )
        : path.join(...segments.slice(lastNodeModules));
    if (!this.rebasedAssetWarnings.has(repoRootRelativeKey)) {
      this.rebasedAssetWarnings.add(repoRootRelativeKey);
      console.warn(
        `[adapter-k8s] Traced asset "${repoRootRelativeKey}" resolves ABOVE the tracing root ` +
          `(${absAsset}) — staging it as "${rebased}" so it stays inside the Docker build ` +
          `context. Runtime resolution is not guaranteed for such assets: prefer hoisting the ` +
          `dependency into the app's node_modules, or widen outputFileTracingRoot.`,
      );
    }
    return rebased;
  }

  assertNoStagingFailures(): void {
    if (this.stagingFailures.length === 0) return;
    const details = this.stagingFailures
      .map(({ source, dest, message }) => `  - ${source} -> ${dest}: ${message}`)
      .join("\n");
    const count = this.stagingFailures.length;
    this.stagingFailures.length = 0;
    throw new Error(
      `[adapter-k8s] ${count} file(s) could not be staged into the Docker build context(s). ` +
        `The emitted image would be missing them at runtime (module-not-found / 404 per route), ` +
        `so the build fails here instead:\n${details}`,
    );
  }

  async stageFile(
    projectDir: string,
    sourcePath: string,
    destRelativePath: string,
    poolName: string,
    isShared: boolean = false,
    stageDirOverride?: string,
  ): Promise<void> {
    const absSource = path.isAbsolute(sourcePath)
      ? sourcePath
      : path.resolve(projectDir, sourcePath);

    const stageDir =
      stageDirOverride ??
      (isShared
        ? path.join(projectDir, OUTPUT_DIR(), "shared-context")
        : path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"));

    // path.join normalizes, so `..` segments are resolved here — assert containment on the
    // RESULT (a `../`-keyed asset throws rather than escaping).
    const absDest = path.join(stageDir, destRelativePath);
    assertStagedWithin(stageDir, absDest, destRelativePath);

    if (this.stagedPaths.has(absDest)) return;
    if (!existsSync(absSource)) return;

    const realSource = await realpath(absSource).catch(() => absSource);
    // If destination already exists, check if it's the same as source
    if (existsSync(absDest)) {
      const realDest = await realpath(absDest).catch(() => absDest);
      if (realSource === realDest) return;
    }

    // Final guard: ensure dest is not inside source (prevents ERR_FS_CP_EINVAL)
    if (absDest.startsWith(realSource + path.sep) || absDest === realSource) {
      return;
    }

    try {
      await mkdir(path.dirname(absDest), { recursive: true });

      const sourceStat = statSync(absSource);
      if (sourceStat.isDirectory()) {
        // dereference: true is required to pull in symlinked node_modules content
        await cp(absSource, absDest, {
          recursive: true,
          dereference: true,
          mode: constants.COPYFILE_FICLONE,
        });
      } else {
        await copyFile(absSource, absDest, constants.COPYFILE_FICLONE);
      }
      // Mark done only AFTER a successful copy. Marking it up front meant a FAILED
      // destination was permanently recorded as staged, so a later call for the same dest
      // (from a different source, e.g. the same chunk reached via another output) was skipped
      // and the file never made it into the image.
      this.stagedPaths.add(absDest);
    } catch (err) {
      this.stagingFailures.push({
        source: sourcePath,
        dest: destRelativePath,
        message: (err as Error).message,
      });
    }
  }

  // Stage an output's traced assets AND its wasmAssets. N50 (review #31): Next emits
  // WASM for edge functions in a SEPARATE field (`output.wasmAssets`, build-complete.ts)
  // and staging only ever read `assets`/`outputs`. Because ext_proc fails CLOSED whenever
  // the app has middleware, an edge middleware bundle that cannot load its WASM is a 500
  // on every request — so the omission is an outage, not a degradation.
  async stageOutputAssets(
    projectDir: string,
    output: { assets?: unknown; outputs?: unknown; wasmAssets?: unknown },
    poolName: string,
    isShared: boolean,
    stageDirOverride?: string,
  ): Promise<void> {
    const groups = [output.assets ?? (output as { outputs?: unknown }).outputs, output.wasmAssets];
    for (const group of groups) {
      if (!group || typeof group !== "object") continue;
      for (const [relAsset, absAsset] of Object.entries(group as Record<string, unknown>)) {
        if (typeof absAsset !== "string") continue;
        const relDest = this.assetDestPath(projectDir, relAsset, absAsset);
        if (isReservedContextDest(relDest)) continue; // see isReservedContextDest
        await this.stageFile(projectDir, absAsset, relDest, poolName, isShared, stageDirOverride);
      }
    }
  }

  // Build-emitted static files and prerenders are route-independent content. They must be
  // visible in every pool because a public/static pathname can arrive at any route owner,
  // but copying a large corpus into every pool only to hash it back into the shared OCI base
  // makes staging scale as `static files × pools`. Defer these files until the image-layout
  // decision is known: compatible multi-pool builds stage them directly into the shared
  // content layer once; standalone layouts retain the historical per-pool copies.
  async stageStaticRuntimeFiles(
    projectDir: string,
    staticManifest: StaticAssetEntry[],
    poolName: string,
    stageDirOverride?: string,
    includeFilePath?: (filePath: string) => boolean,
  ): Promise<void> {
    for (const asset of staticManifest) {
      // A caller whose context already holds part of the corpus filters those entries out.
      // stageFile does not dedupe against a bulk `cp`: stagedPaths only records its own
      // copies, and its exists-check skips a destination only when the realpaths MATCH, so an
      // already-present copy is overwritten rather than left alone.
      if (includeFilePath && !includeFilePath(asset.filePath)) continue;
      const absPath = path.resolve(projectDir, asset.filePath);
      await this.stageFile(projectDir, absPath, asset.filePath, poolName, false, stageDirOverride);
      // Runtime sibling files the manifest doesn't carry (`.meta` — see
      // prerenderSiblingFiles). stageFile skips missing sources, so a prerender without one
      // costs nothing.
      for (const sibling of prerenderSiblingFiles(asset)) {
        await this.stageFile(
          projectDir,
          path.resolve(projectDir, sibling),
          sibling,
          poolName,
          false,
          stageDirOverride,
        );
      }
    }
  }
}
