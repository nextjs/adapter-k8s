// src/build/contexts.ts
import { constants, existsSync, readFileSync } from "node:fs";
import { cp, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import {
  generateDockerfile,
  generateLayeredPoolDockerfile,
  generatePoolBaseDockerfile,
  generatePoolDockerfile,
  generateRoutingServiceDockerfile,
} from "../emit/dockerfiles.js";
import { generateDockerignore } from "../emit/dockerignore.js";
import {
  assertStagedNativeArtifactsTargetPlatform,
  pruneForeignSharpPackages,
} from "../native-artifacts.js";
import {
  factorSharedPoolFiles,
  SHARED_POOL_IMAGE_LAYOUT,
  type PoolImageLayout,
} from "../pool-image-layout.js";
import { pruneNextRuntimePackage, pruneRuntimeSourceMaps } from "../runtime-image-prune.js";
import type { TargetPlatform } from "../target-platform.js";
import type {
  BuildCompleteContext,
  K8sAdapterConfig,
  PoolDefinition,
  RoutingManifest,
  StaticAssetEntry,
} from "../types.js";
import { OUTPUT_DIR, readAdapterBundle, writeOutputFile } from "./config-loader.js";
import {
  ADAPTER_PACKAGE_ROOT,
  assertCanonicalSourceAllowed,
  assertSafeDirectoryTree,
  parseEnvAllowedAssetRoots,
  resolveCanonicalRoots,
} from "./staging.js";
import {
  resolveAndCopyExternals,
  resolveDepDir,
  resolveSharpDepDir,
  stageExternalsDependenciesWith,
  stageMonorepoNodeModules,
  stageNextRuntimeDependenciesWith,
  stageSharpRuntimePackagesWith,
  type StageFileFn,
} from "./dep-staging.js";

export type StageOutputAssetsFn = (
  output: { assets?: unknown; outputs?: unknown; wasmAssets?: unknown },
  poolName: string,
  isShared: boolean,
  stageDirOverride?: string,
) => Promise<void>;

export type StageStaticRuntimeFilesFn = (
  poolName: string,
  stageDirOverride?: string,
  includeFilePath?: (filePath: string) => boolean,
) => Promise<void>;

// ONE pool-manifest shape for all three branches. N50 (review, Medium): the
// SKIP_STAGING branch built a different one (`o.id ?? o.pathname`, `runtime ?? "nodejs"`,
// and no `filter(o => !!o.filePath)`), so `path.relative(projectDir, undefined)` threw a
// bare TypeError for any pool output without a filePath — a case the other two branches
// defend against — and local emulation validated a manifest shape production never sees.
export function formatPoolManifestJson(
  projectDir: string,
  buildId: string,
  poolName: string,
  pool: PoolDefinition,
): string {
  return JSON.stringify(
    {
      buildId,
      poolName,
      outputs: Object.fromEntries(
        pool.outputs
          .filter((o) => !!o.filePath)
          .map((o) => [
            o.pathname,
            {
              id: o.id,
              filePath: path.relative(projectDir, o.filePath),
              pathname: o.pathname,
              type: o.type,
              runtime: "runtime" in o && typeof o.runtime === "string" ? o.runtime : undefined,
            },
          ]),
      ),
    },
    null,
    2,
  );
}

/**
 * Emit the runtime container's `package.json`: preserve the app's manifest fields (name,
 * dependencies, etc.) while pinning `"type": "commonjs"`. The image executes compiled
 * `<dist>/server/**\/*.js` (CommonJS) plus `pool-server.cjs` / `routing-service.cjs` — under
 * `"type": "module"`, Node would load those `.js` outputs as ESM and fail to require handlers.
 */
export function formatRuntimePackageJson(projectDir: string): string {
  const appPkgPath = path.join(projectDir, "package.json");
  let appPkg: Record<string, unknown> = {};
  if (existsSync(appPkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(appPkgPath, "utf-8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        appPkg = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed or unreadable package.json — fall back to a minimal CJS manifest.
    }
  }
  return JSON.stringify({ ...appPkg, type: "commonjs" }, null, 2);
}

export interface StagePoolContextsOptions {
  projectDir: string;
  repoRoot: string;
  allowedSourceRoots?: readonly string[];
  distDir: string;
  distDirRel: string;
  absOutputDir: string;
  buildId: string;
  cfg: K8sAdapterConfig;
  containerStrategy: "shared-image" | "traced-assets";
  imageTargetPlatform: TargetPlatform;
  skipStaging: boolean;
  keepRuntimeSourceMaps: boolean;
  incrementalCacheHandler: boolean;
  adapterCacheHandlerPath: string;
  pools: Map<string, PoolDefinition>;
  outputs: BuildCompleteContext["outputs"];
  routingManifest: RoutingManifest;
  staticManifest: StaticAssetEntry[];
  stageFile: StageFileFn;
  stageOutputAssets: StageOutputAssetsFn;
  stageStaticRuntimeFiles: StageStaticRuntimeFilesFn;
}

export async function stagePoolContexts(
  options: StagePoolContextsOptions,
): Promise<{ poolImageLayout: PoolImageLayout | undefined }> {
  const {
    projectDir,
    repoRoot,
    allowedSourceRoots,
    distDir,
    distDirRel,
    absOutputDir,
    buildId,
    cfg,
    containerStrategy,
    imageTargetPlatform,
    skipStaging,
    keepRuntimeSourceMaps,
    incrementalCacheHandler,
    adapterCacheHandlerPath,
    pools,
    outputs,
    routingManifest,
    staticManifest,
    stageFile,
    stageOutputAssets,
    stageStaticRuntimeFiles,
  } = options;

  const effectiveAllowedSourceRoots = allowedSourceRoots ?? [projectDir, repoRoot];
  let poolImageLayout: PoolImageLayout | undefined;
  let prunedSharpPackages = 0;
  let prunedSharpBytes = 0;
  let prunedNextFiles = 0;
  let prunedNextBytes = 0;

  const pruneSharpContext = async (context: string): Promise<void> => {
    const pruned = await pruneForeignSharpPackages(context, imageTargetPlatform);
    prunedSharpPackages += pruned.packages;
    prunedSharpBytes += pruned.bytes;
  };

  // Files EVERY emitted app image needs, whatever the container strategy. N50
  // (review #30): the shared-image branch omitted all of these while writing a
  // static-assets.json into the same context that references every public file by
  // `public/<name>` — so every public asset 404'd from a shared image, and the
  // `@next/routing` / sharp gaps were the same crash-at-runtime shapes the traced-assets
  // branch already guarded against.
  const stageCommonRuntimeFiles = async (poolName: string, isShared: boolean) => {
    // @next/routing (the pool server's local route resolution — the fail-safe path).
    // Resolve adapter-first (it is the adapter's own dependency); a silent skip ships an
    // image that crashes with "Cannot find module '@next/routing'".
    const nextRoutingDir = resolveDepDir("@next/routing", projectDir);
    if (!nextRoutingDir || !existsSync(nextRoutingDir)) {
      throw new Error(
        `[adapter-k8s] Could not resolve @next/routing from ${projectDir}. It is required ` +
          `at runtime by the pool server. Ensure @next/routing is installed and resolvable ` +
          `from your app (it is a dependency of @next-community/adapter-k8s).`,
      );
    }
    await stageFile(
      projectDir,
      nextRoutingDir,
      "node_modules/@next/routing",
      poolName,
      isShared,
      undefined,
      { trustResolvedPackageRoot: true },
    );

    // The registered incremental cache handler. Next resolves `next.config.cacheHandler`
    // at runtime relative to the app root, so the image must carry it at the same
    // project-relative path or the pool crashes with module-not-found on startup.
    if (incrementalCacheHandler) {
      if (!existsSync(adapterCacheHandlerPath)) {
        throw new Error(
          `[adapter-k8s] next.config.cacheHandler points at ${adapterCacheHandlerPath}, ` +
            `which does not exist — the emitted image would crash on startup with ` +
            `"Cannot find module". Re-run the build (the adapter writes it in ` +
            `modifyConfig) and do not delete .k8s-adapter/ mid-build.`,
        );
      }
      await stageFile(
        projectDir,
        adapterCacheHandlerPath,
        ".k8s-adapter/cache-handler.cjs",
        poolName,
        isShared,
        undefined,
        { allowAdapterCacheHandler: true },
      );
    }

    // next's declared runtime dependencies (see stageNextRuntimeDependencies) — the ones
    // Next resolves rather than bundles. Without them pools CrashLoop on edge middleware
    // and on the Pages Router server runtime.
    await stageNextRuntimeDependenciesWith(stageFile, projectDir, poolName, isShared);

    // sharp's native target-platform packages (see stageSharpRuntimePackages) — the
    // externalized JS package requires its matching platform binding at runtime.
    return stageSharpRuntimePackagesWith(
      stageFile,
      projectDir,
      poolName,
      resolveSharpDepDir,
      isShared,
      imageTargetPlatform,
    );
  };

  if (skipStaging) {
    // Only write pool manifests — skip Docker context staging (saves thousands of inodes)
    for (const [poolName, pool] of pools) {
      await writeOutputFile(
        projectDir,
        `pool-manifest-${poolName}.json`,
        formatPoolManifestJson(projectDir, buildId, poolName, pool),
      );
    }
  } else if (containerStrategy === "shared-image") {
    // Remove stale traced-assets strategy outputs (preserving routing-service/).
    await rm(path.join(absOutputDir, "pools"), { recursive: true, force: true });
    await rm(path.join(absOutputDir, "pool-base"), { recursive: true, force: true });

    const sharedStageDir = "shared-context";
    const absSharedStageDir = path.join(OUTPUT_DIR(), sharedStageDir);
    const absSharedStageDirFull = path.join(projectDir, absSharedStageDir);

    // Wipe the context first — see the N50 note in the traced-assets branch: `cp` MERGES,
    // so without this a file deleted from the source keeps shipping inside the image.
    await rm(absSharedStageDirFull, { recursive: true, force: true });

    // Stage everything for shared image. `<distDir>/cache` is excluded from the dist
    // copy: the build caches (webpack/turbopack, images) are pure layer bloat. The
    // `cache/fetch-cache` subtree is NOT bloat — it is `next start`'s warm-start
    // content and the FETCH seed layer reads it (build-seed-index.ts fetchCacheSeed);
    // without it a post-revalidateTag FETCH read is a MISS, patch-fetch re-fetches
    // under the prerender's abort signal, and the cache-components background
    // revalidation dies under load (rdc stale-forever, traced 2026-08-04). It is
    // staged separately below at `.k8s-adapter/fetch-cache-seed` because the pod
    // mounts a writable emptyDir over `/app/.next/cache` that would shadow it at its
    // runtime location; the pool server restores it at boot
    // (pool-server/fetch-cache-seed.ts).
    const distCacheDir = path.join(distDir, "cache");
    // Enforce the same CWE-59 canonical source containment and `.k8s-adapter/` secret block
    // as traced-assets before `cp(..., { dereference: true })` runs on distDir / fetch-cache.
    const realProjectDir = await realpath(path.resolve(projectDir)).catch(() =>
      path.resolve(projectDir),
    );
    const approvedRoots = await resolveCanonicalRoots([
      realProjectDir,
      repoRoot,
      ...effectiveAllowedSourceRoots,
      ADAPTER_PACKAGE_ROOT,
      ...parseEnvAllowedAssetRoots(),
    ]);
    const realDistDir = await realpath(distDir).catch(() => path.resolve(distDir));
    const realDistCacheDir = path.join(realDistDir, "cache");
    const distSyntheticSymlinksDir = path.join(distDir, "adapter", "synthetic_symlinks");
    const realDistSyntheticSymlinksDir = path.join(realDistDir, "adapter", "synthetic_symlinks");
    assertCanonicalSourceAllowed(distDir, realDistDir, realProjectDir, approvedRoots);
    await assertSafeDirectoryTree(
      realDistDir,
      realDistDir,
      realProjectDir,
      approvedRoots,
      false,
      new Set(),
      new Set(),
      (entryPath) =>
        entryPath === realDistCacheDir ||
        entryPath.startsWith(realDistCacheDir + path.sep) ||
        entryPath === realDistSyntheticSymlinksDir ||
        entryPath.startsWith(realDistSyntheticSymlinksDir + path.sep),
    );
    await cp(distDir, path.join(absSharedStageDirFull, distDirRel), {
      recursive: true,
      dereference: true,
      mode: constants.COPYFILE_FICLONE,
      filter: (src) =>
        src !== distCacheDir &&
        !src.startsWith(distCacheDir + path.sep) &&
        src !== distSyntheticSymlinksDir &&
        !src.startsWith(distSyntheticSymlinksDir + path.sep),
    });
    const sharedFetchCacheDir = path.join(distCacheDir, "fetch-cache");
    if (existsSync(sharedFetchCacheDir)) {
      const realFetchCacheDir = await realpath(sharedFetchCacheDir).catch(() =>
        path.resolve(sharedFetchCacheDir),
      );
      assertCanonicalSourceAllowed(
        sharedFetchCacheDir,
        realFetchCacheDir,
        realProjectDir,
        approvedRoots,
      );
      await assertSafeDirectoryTree(
        realFetchCacheDir,
        realFetchCacheDir,
        realProjectDir,
        approvedRoots,
      );
      await cp(
        sharedFetchCacheDir,
        path.join(absSharedStageDirFull, ".k8s-adapter", "fetch-cache-seed"),
        { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE },
      );
    }

    // Copy runtime node_modules (preserving two-level monorepo resolution when applicable).
    const sharedNodeModulesDest = path.join(absSharedStageDirFull, "node_modules");
    await stageMonorepoNodeModules(
      projectDir,
      repoRoot,
      absSharedStageDir,
      sharedNodeModulesDest,
      effectiveAllowedSourceRoots,
    );

    const sharedNextDir = path.join(sharedNodeModulesDest, "next");
    if (!existsSync(sharedNextDir)) {
      const nextPkgDir = resolveDepDir("next", projectDir, "app");
      if (!nextPkgDir || !existsSync(nextPkgDir)) {
        throw new Error(
          `[adapter-k8s] Could not resolve the "next" package from ${projectDir}. The pool ` +
            `server requires next/dist/server/setup-node-env at runtime (AsyncLocalStorage ` +
            `initialization). Ensure "next" is installed and resolvable from your app.`,
        );
      }
      await stageFile(projectDir, nextPkgDir, "node_modules/next", "shared", true, undefined, {
        trustResolvedPackageRoot: true,
      });
    }
    if (existsSync(sharedNextDir)) {
      const prunedNext = await pruneNextRuntimePackage(sharedNextDir, {
        keepSourceMaps: keepRuntimeSourceMaps,
      });
      prunedNextFiles += prunedNext.files;
      prunedNextBytes += prunedNext.bytes;
    }
    // The app's package.json, with `type` forced to commonjs (see formatRuntimePackageJson).
    await writeOutputFile(
      projectDir,
      "package.json",
      formatRuntimePackageJson(projectDir),
      absSharedStageDir,
    );

    const sharpStaging = await stageCommonRuntimeFiles("shared", true);
    // Only the entries the wholesale distDir `cp` above did NOT place. That copy already put
    // every distDir-resident manifest entry — `static/**`, and each prerender's `.html` /
    // `.segments` / `.meta` — at exactly the destination stageFile computes, and stageFile
    // overwrites a non-identical destination instead of skipping it, so staging them again
    // copies the whole corpus twice. On the 94k-route builds this staging exists to make
    // cheap, that is the hot path. `public/` (never inside distDir) and any out-of-dist entry
    // still need staging; `<distDir>/cache` is excluded from the cp, so anything under it
    // stays eligible here.
    const distDirStagedPrefix = distDirRel + path.sep;
    const distCacheStagedPrefix = path.join(distDirRel, "cache") + path.sep;
    await stageStaticRuntimeFiles("shared", absSharedStageDirFull, (filePath) => {
      const normalized = path.normalize(filePath);
      if (!normalized.startsWith(distDirStagedPrefix)) return true;
      return normalized.startsWith(distCacheStagedPrefix);
    });
    await pruneSharpContext(absSharedStageDirFull);

    // Keep .env secrets out of the shared image (built from this context).
    await writeOutputFile(projectDir, ".dockerignore", generateDockerignore(), absSharedStageDir);

    await writeOutputFile(
      projectDir,
      "pool-server.cjs",
      readAdapterBundle("pool-server.cjs"),
      absSharedStageDir,
    );
    if (cfg.retention?.enabled) {
      await writeOutputFile(
        projectDir,
        "retention-cleanup.cjs",
        readAdapterBundle("retention-cleanup.cjs"),
        absSharedStageDir,
      );
    }

    await writeOutputFile(
      projectDir,
      "config/routing-manifest.json",
      JSON.stringify(routingManifest, null, 2),
      absSharedStageDir,
    );
    await writeOutputFile(
      projectDir,
      "config/static-assets.json",
      JSON.stringify(staticManifest, null, 2),
      absSharedStageDir,
    );
    if (cfg.middleCache?.enabled) {
      await writeOutputFile(
        projectDir,
        "config/middle-cache.go",
        readAdapterBundle("middle-cache.go"),
        absSharedStageDir,
      );
    }

    for (const [poolName, pool] of pools) {
      await writeOutputFile(
        projectDir,
        `config/pool-manifest-${poolName}.json`,
        formatPoolManifestJson(projectDir, buildId, poolName, pool),
        absSharedStageDir,
      );
    }

    await writeOutputFile(
      projectDir,
      "Dockerfile",
      // Base image version comes from DEFAULT_EMITTED_NODE_VERSION (dockerfiles.ts). Node 24
      // is required by the manifest's scoped regexp compatibility modifiers.
      generateDockerfile({
        middleCache: cfg.middleCache?.enabled === true,
        containerStrategy: "shared-image",
        buildId,
        targetPlatform: imageTargetPlatform,
        ...(!sharpStaging.staged && sharpStaging.sharpVersion
          ? { installSharpVersion: sharpStaging.sharpVersion }
          : {}),
      }),
      absSharedStageDir,
    );
  } else {
    // Remove stale shared-image context and any removed pool directories (preserving
    // routing-service/).
    await rm(path.join(absOutputDir, "shared-context"), { recursive: true, force: true });
    const poolsRoot = path.join(absOutputDir, "pools");
    if (existsSync(poolsRoot)) {
      for (const existingPool of await readdir(poolsRoot)) {
        if (!pools.has(existingPool)) {
          await rm(path.join(poolsRoot, existingPool), { recursive: true, force: true });
        }
      }
    }
    const poolSharpStaging: Array<{ staged: boolean; sharpVersion?: string }> = [];
    const poolBaseDir = path.join(OUTPUT_DIR(), "pool-base");
    await rm(path.join(projectDir, poolBaseDir), { recursive: true, force: true });
    for (const [poolName, pool] of pools) {
      const poolDir = path.join(OUTPUT_DIR(), "pools", poolName);
      const poolStageDir = path.join(poolDir, "context");

      // N50 (review #32, reproduced): WIPE the build context before staging. Invariant 5
      // wiped only `output/chart`; the pool `context/` dirs persisted across builds and
      // `stageFile` copies with `cp(..., { recursive: true })`, which MERGES. Measured
      // consequences: a chunk deleted from the source stayed in the context (and in the
      // image); the same for `<dist>/server/app/**` of routes that no longer exist,
      // `node_modules/next` across a Next upgrade, and `public/` — a deleted public file
      // kept shipping and stayed reachable by the pool's filesystem path. The
      // routing-service branch below already did this, with a comment about exactly this
      // hazard; the pool branch now mirrors the chart-dir invariant.
      await rm(path.join(projectDir, poolStageDir), { recursive: true, force: true });

      // Copy required files into context
      for (const output of pool.outputs) {
        if (!output.filePath) continue;
        const relPath = path.relative(projectDir, output.filePath);
        await stageFile(projectDir, output.filePath, relPath, poolName);
        await stageOutputAssets(output as Parameters<StageOutputAssetsFn>[0], poolName, false);
      }

      // The build's fetch-cache (`<distDir>/cache/fetch-cache`) — `next start`'s
      // filesystem cache STARTS with these entries and the FETCH seed layer mirrors
      // them (build-seed-index.ts fetchCacheSeed): without the files in the image, a
      // post-revalidateTag FETCH read is a MISS, upstream patch-fetch re-fetches under
      // the prerender's abort signal, and the cache-components background revalidation
      // dies under load (rdc stale-forever, traced 2026-08-04). Only fetch-cache — the
      // sibling `cache/` dirs (webpack/turbopack, images) are real bloat. Staged OUT of
      // its runtime location because the pod mounts a writable emptyDir over
      // `/app/.next/cache` that shadows image content; the pool server restores it at
      // boot (pool-server/fetch-cache-seed.ts).
      const fetchCacheDir = path.join(distDir, "cache", "fetch-cache");
      if (existsSync(fetchCacheDir)) {
        await stageFile(
          projectDir,
          fetchCacheDir,
          path.join(".k8s-adapter", "fetch-cache-seed"),
          poolName,
        );
      }

      if (outputs.middleware?.filePath) {
        const relPath = path.relative(projectDir, outputs.middleware.filePath);
        await stageFile(projectDir, outputs.middleware.filePath, relPath, poolName);
        // Middleware's traced assets AND its wasmAssets (see stageOutputAssets).
        await stageOutputAssets(outputs.middleware, poolName, false);
      }

      // Stage <distDir>/server/chunks/ — required by Turbopack runtime for
      // middleware and handler chunk loading
      const chunksDir = path.join(distDir, "server", "chunks");
      if (existsSync(chunksDir)) {
        await stageFile(projectDir, chunksDir, path.join(distDirRel, "server", "chunks"), poolName);
      }

      // Stage <distDir>/node_modules/ — Turbopack's resolved external modules
      // (hashed names like @opentelemetry/api-6ec0324a2d0bd38c)
      // These are symlinks pointing outside the dist dir — Docker COPY can't follow them.
      // Resolve each symlink and copy the real content.
      const nextNodeModules = path.join(distDir, "node_modules");
      if (existsSync(nextNodeModules)) {
        const dest = path.join(projectDir, poolStageDir, distDirRel, "node_modules");
        await resolveAndCopyExternals(nextNodeModules, dest, {
          repoRoot,
          contextDir: path.join(projectDir, poolStageDir),
          projectDir,
          allowedSourceRoots: effectiveAllowedSourceRoots,
        });
        // …and each external's OWN dependency tree from the app's node_modules — the
        // copies still resolve bare specifiers at runtime (see stageExternalsDependencies).
        await stageExternalsDependenciesWith(stageFile, projectDir, nextNodeModules, poolName);
      }

      // Stage next/setup-node-env (required for AsyncLocalStorage initialization).
      // N50 (review, Low): `<projectDir>/node_modules/next` under an existsSync guard
      // silently staged NOTHING in a hoisted workspace (npm/yarn put `next` at the
      // workspace root), which is a "Cannot find module 'next/...'" crash in the pool.
      // Resolve via createRequire like @next/routing — but app-first: `next` is the
      // app's dependency and the app's version is the one its build output needs.
      const nextPkgDir = resolveDepDir("next", projectDir, "app");
      if (!nextPkgDir || !existsSync(nextPkgDir)) {
        throw new Error(
          `[adapter-k8s] Could not resolve the "next" package from ${projectDir}. The pool ` +
            `server requires next/dist/server/setup-node-env at runtime (AsyncLocalStorage ` +
            `initialization). Ensure "next" is installed and resolvable from your app.`,
        );
      }
      await stageFile(projectDir, nextPkgDir, "node_modules/next", poolName, false, undefined, {
        trustResolvedPackageRoot: true,
      });
      const prunedNext = await pruneNextRuntimePackage(
        path.join(projectDir, poolStageDir, "node_modules", "next"),
        { keepSourceMaps: keepRuntimeSourceMaps },
      );
      prunedNextFiles += prunedNext.files;
      prunedNextBytes += prunedNext.bytes;

      const sharpStaging = await stageCommonRuntimeFiles(poolName, false);
      poolSharpStaging.push(sharpStaging);
      await pruneSharpContext(path.join(projectDir, poolStageDir));

      // Keep .env secrets out of the pool image. The Dockerfile's
      // `COPY context/ .` runs from this pool dir (the docker build
      // context), so the .dockerignore lives here alongside the Dockerfile.
      await writeOutputFile(projectDir, ".dockerignore", generateDockerignore(), poolDir);

      // Shared context files
      await writeOutputFile(
        projectDir,
        "package.json",
        formatRuntimePackageJson(projectDir),
        poolStageDir,
      );
      await writeOutputFile(
        projectDir,
        "pool-server.cjs",
        readAdapterBundle("pool-server.cjs"),
        poolStageDir,
      );
      if (cfg.retention?.enabled) {
        await writeOutputFile(
          projectDir,
          "retention-cleanup.cjs",
          readAdapterBundle("retention-cleanup.cjs"),
          poolStageDir,
        );
      }

      await writeOutputFile(
        projectDir,
        `config/pool-manifest-${poolName}.json`,
        formatPoolManifestJson(projectDir, buildId, poolName, pool),
        poolStageDir,
      );
      await writeOutputFile(
        projectDir,
        "config/routing-manifest.json",
        JSON.stringify(routingManifest, null, 2),
        poolStageDir,
      );
      await writeOutputFile(
        projectDir,
        "config/static-assets.json",
        JSON.stringify(staticManifest, null, 2),
        poolStageDir,
      );
      if (cfg.middleCache?.enabled) {
        await writeOutputFile(
          projectDir,
          "config/middle-cache.go",
          readAdapterBundle("middle-cache.go"),
          poolStageDir,
        );
      }

      await writeOutputFile(
        projectDir,
        `Dockerfile`,
        generatePoolDockerfile({
          middleCache: cfg.middleCache?.enabled === true,
          poolName,
          buildId,
          targetPlatform: imageTargetPlatform,
          // Build host lacked the target's sharp packages — install in-image instead,
          // pinned to the app's sharp so the native ABI matches its staged JS.
          ...(!sharpStaging.staged && sharpStaging.sharpVersion
            ? { installSharpVersion: sharpStaging.sharpVersion }
            : {}),
        }),
        poolDir,
      );
    }

    // Stage <distDir>/server/route-cache/ alongside staticManifest files. Next 16.5+
    // (`useScopedBuildArtifacts`) writes build prerenders AND generic source shells
    // (`fallback: null` under `partialPrefetching`) under `server/route-cache/`; because
    // `build-complete.ts` omits `fallback.filePath` when `fallback === null`, `staticManifest`
    // does not carry generic source shells, yet `app-page-runtime.js` reads them on disk
    // during fallback prerender upgrades (otherwise falling through to `doRender` with opaque
    // fallback params and throwing `NEXT_STATIC_GEN_BAILOUT`). Skip `server/route-cache/` in
    // `stageStaticRuntimeFiles` when the directory is staged wholesale so files are not copied
    // twice.
    const routeCacheDir = path.join(distDir, "server", "route-cache");
    const routeCacheRel = path.join(distDirRel, "server", "route-cache");
    const routeCachePrefix = routeCacheRel + path.sep;
    const hasRouteCacheDir = existsSync(routeCacheDir);
    const stagePoolStaticCorpus = async (
      targetPoolName: string,
      stageDirOverride?: string,
    ): Promise<void> => {
      if (hasRouteCacheDir) {
        await stageFile(
          projectDir,
          routeCacheDir,
          routeCacheRel,
          targetPoolName,
          false,
          stageDirOverride,
        );
      }
      await stageStaticRuntimeFiles(
        targetPoolName,
        stageDirOverride,
        hasRouteCacheDir
          ? (filePath) => !path.normalize(filePath).startsWith(routeCachePrefix)
          : undefined,
      );
    };

    if (pools.size === 1) {
      const poolName = pools.keys().next().value as string;
      await stagePoolStaticCorpus(poolName);
    } else if (pools.size > 1) {
      const sharpDecisions = new Set(
        poolSharpStaging.map((staging) =>
          staging.staged
            ? "staged"
            : staging.sharpVersion
              ? `install:${staging.sharpVersion}`
              : "unavailable",
        ),
      );
      if (sharpDecisions.size > 1) {
        for (const poolName of pools.keys()) await stagePoolStaticCorpus(poolName);
        console.warn(
          `[adapter-k8s] Pool staging produced different sharp requirements ` +
            `(${[...sharpDecisions].join(", ")}); keeping standalone pool images so each ` +
            `pool retains its own native-runtime setup.`,
        );
      } else {
        const sharpDecision = [...sharpDecisions][0]!;
        const installSharpVersion = sharpDecision.startsWith("install:")
          ? sharpDecision.slice("install:".length)
          : undefined;
        const poolContexts = [...pools.keys()].map((poolName) =>
          path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"),
        );

        const baseContext = path.join(projectDir, poolBaseDir);
        const shared = await factorSharedPoolFiles(poolContexts, baseContext);
        const sharedContentContext = path.join(baseContext, "content");
        await stagePoolStaticCorpus("pool-base", sharedContentContext);
        await writeOutputFile(projectDir, ".dockerignore", generateDockerignore(), poolBaseDir);
        await writeOutputFile(
          projectDir,
          "Dockerfile",
          generatePoolBaseDockerfile({
            middleCache: cfg.middleCache?.enabled === true,
            buildId,
            targetPlatform: imageTargetPlatform,
            ...(installSharpVersion ? { installSharpVersion } : {}),
          }),
          poolBaseDir,
        );
        for (const poolName of pools.keys()) {
          await writeOutputFile(
            projectDir,
            "Dockerfile",
            generateLayeredPoolDockerfile({ poolName, buildId }),
            path.join(OUTPUT_DIR(), "pools", poolName),
          );
        }
        poolImageLayout = SHARED_POOL_IMAGE_LAYOUT;
        const eliminatedBytes = shared.sharedBytes * (pools.size - 1);
        console.log(
          `[adapter-k8s] Shared ${shared.sharedFiles.toLocaleString()} identical files ` +
            `(${(shared.sharedBytes / 1024 / 1024).toFixed(1)} MiB) across ${pools.size} ` +
            `pool images; removed ${(eliminatedBytes / 1024 / 1024).toFixed(1)} MiB of ` +
            `repeated build context data.`,
        );
      }
    }
  }

  if (prunedSharpPackages > 0) {
    console.log(
      `[adapter-k8s] Removed ${prunedSharpPackages} target-incompatible Sharp package(s) ` +
        `(${(prunedSharpBytes / 1024 / 1024).toFixed(1)} MiB) from Linux image contexts.`,
    );
  }
  if (prunedNextFiles > 0) {
    console.log(
      `[adapter-k8s] Removed ${prunedNextFiles.toLocaleString()} build-only Next.js file(s) ` +
        `(${(prunedNextBytes / 1024 / 1024).toFixed(1)} MiB) from runtime image contexts.`,
    );
  }

  return { poolImageLayout };
}

export interface StageRoutingServiceContextOptions {
  projectDir: string;
  repoRoot?: string;
  allowedSourceRoots?: readonly string[];
  distDir: string;
  distDirRel: string;
  buildId: string;
  imageTargetPlatform: TargetPlatform;
  outputs: BuildCompleteContext["outputs"];
  routingManifest: RoutingManifest;
  stageFile: StageFileFn;
  stageOutputAssets: StageOutputAssetsFn;
}

export async function stageRoutingServiceContext(
  options: StageRoutingServiceContextOptions,
): Promise<void> {
  const {
    projectDir,
    repoRoot = projectDir,
    allowedSourceRoots,
    distDir,
    distDirRel,
    buildId,
    imageTargetPlatform,
    outputs,
    routingManifest,
    stageFile,
    stageOutputAssets,
  } = options;
  const effectiveAllowedSourceRoots = allowedSourceRoots ?? [projectDir, repoRoot];

  const routingServiceDir = path.join(OUTPUT_DIR(), "routing-service");

  await writeOutputFile(
    projectDir,
    "Dockerfile",
    generateRoutingServiceDockerfile({ buildId }),
    routingServiceDir,
  );

  const routingServiceContextDir = path.join(routingServiceDir, "context");
  const routingServiceContextRoot = path.join(projectDir, routingServiceContextDir);

  // Same wipe-before-stage rule as the pool contexts (N50, review #32): this dir
  // persists across builds and `cp` merges.
  await rm(routingServiceContextRoot, {
    recursive: true,
    force: true,
  });

  // Stage runtime dependencies for routing service (externals not bundled by esbuild)
  // connectrpc/protobuf-es and the generated Envoy protos are bundled into
  // routing-service.cjs; only @next/routing is external.
  const routingServiceDeps = ["@next/routing"];
  for (const dep of routingServiceDeps) {
    // Resolve adapter-first (@next/routing is the adapter's own dependency). A silent
    // skip here ships a routing-service image that crashloops with "Cannot find module
    // '@next/routing'" — exactly how it failed undetected. Fail the build loudly.
    const depDir = resolveDepDir(dep, projectDir);
    if (!depDir || !existsSync(depDir)) {
      throw new Error(
        `[adapter-k8s] Could not resolve ${dep} for the routing service from ${projectDir}. ` +
          `It is required at runtime by the routing service (ext_proc). Ensure it is installed ` +
          `and resolvable from your app.`,
      );
    }
    await stageFile(
      projectDir,
      depDir,
      `node_modules/${dep}`,
      "routing-service",
      false,
      routingServiceContextRoot,
      { trustResolvedPackageRoot: true },
    );
  }

  // Keep .env secrets out of the routing-service image. `docker build`
  // uses the routing-service dir as its context, so the .dockerignore lives
  // there alongside the Dockerfile.
  await writeOutputFile(projectDir, ".dockerignore", generateDockerignore(), routingServiceDir);

  // Stage middleware module + its chunk dependencies through the unified stageFile()
  // helper so containment (assertStagedWithin), reserved-path protection, and staging
  // failure reporting match the pool contexts.
  if (outputs.middleware?.filePath && existsSync(outputs.middleware.filePath)) {
    const mwRelPath = path.relative(projectDir, outputs.middleware.filePath);
    await stageFile(
      projectDir,
      outputs.middleware.filePath,
      mwRelPath,
      "routing-service",
      false,
      routingServiceContextRoot,
    );
    // Stage middleware's traced assets AND its wasmAssets (files and directories).
    // N50 (review #31): wasmAssets were never staged anywhere, and this tier is the one
    // that runs middleware at the edge — with ext_proc failing CLOSED whenever the app
    // has middleware, a bundle that cannot load its WASM is a 500 on every request.
    await stageOutputAssets(
      outputs.middleware,
      "routing-service",
      false,
      routingServiceContextRoot,
    );
    // next's declared runtime dependencies, same rule as the pool contexts: the routing
    // container executes middleware.js, whose externalized `next` resolves @swc/helpers
    // (and friends) at RUNTIME — invisibly to tracing. Without them a NODE-runtime
    // middleware CrashLooped the routing service on startup ("Cannot find module
    // '@swc/helpers/_/_interop_require_default'"), which timed out EVERY deploy of such
    // an app at the rollout gate — the full run's node-middleware cluster (~10 suites).
    await stageNextRuntimeDependenciesWith(
      stageFile,
      projectDir,
      "routing-service",
      false,
      undefined,
      {
        stageDir: routingServiceContextRoot,
      },
    );

    // Stage <distDir>/node_modules/ — Turbopack's resolved external modules
    const nextNodeModules = path.join(distDir, "node_modules");
    const nextNodeModulesDest = path.join(routingServiceContextRoot, distDirRel, "node_modules");
    if (existsSync(nextNodeModules)) {
      await resolveAndCopyExternals(nextNodeModules, nextNodeModulesDest, {
        repoRoot,
        contextDir: routingServiceContextRoot,
        projectDir,
        allowedSourceRoots: effectiveAllowedSourceRoots,
      });
      // Same externals-dependency rule as the pool contexts (node middleware may pull
      // in instrumentation-adjacent externals through its bundle).
      await stageExternalsDependenciesWith(
        stageFile,
        projectDir,
        nextNodeModules,
        "routing-service",
        false,
        routingServiceContextRoot,
      );
    }
    // Stage <distDir>/server/chunks/ for Turbopack runtime chunk loading
    const chunksDir = path.join(distDir, "server", "chunks");
    if (existsSync(chunksDir)) {
      await stageFile(
        projectDir,
        chunksDir,
        path.join(distDirRel, "server", "chunks"),
        "routing-service",
        false,
        routingServiceContextRoot,
      );
    }
  }

  // Prune target-incompatible Sharp packages from routing-service context as well so
  // every runtime context is pruned before assertStagedNativeArtifactsTargetPlatform.
  await pruneForeignSharpPackages(routingServiceContextRoot, imageTargetPlatform);

  // Write adapter-owned runtime files AFTER mwAssets so traced middleware assets can
  // never clobber package.json (must stay CJS for compiled middleware), the runtime
  // bundle, or config/routing-manifest.json.
  await writeOutputFile(
    projectDir,
    "package.json",
    formatRuntimePackageJson(projectDir),
    routingServiceContextDir,
  );
  await writeOutputFile(
    projectDir,
    "routing-service.cjs",
    readAdapterBundle("routing-service.cjs"),
    routingServiceContextDir,
  );
  await writeOutputFile(
    projectDir,
    "config/routing-manifest.json",
    JSON.stringify(routingManifest, null, 2),
    routingServiceContextDir,
  );
}

export async function finalizeRuntimeContexts(options: {
  projectDir: string;
  distDirRel: string;
  containerStrategy: "shared-image" | "traced-assets";
  poolImageLayout: PoolImageLayout | undefined;
  poolNames: string[];
  keepRuntimeSourceMaps: boolean;
  imageTargetPlatform: TargetPlatform;
}): Promise<void> {
  const {
    projectDir,
    distDirRel,
    containerStrategy,
    poolImageLayout,
    poolNames,
    keepRuntimeSourceMaps,
    imageTargetPlatform,
  } = options;

  let prunedServerSourceMapFiles = 0;
  let prunedServerSourceMapBytes = 0;

  const runtimeContexts =
    containerStrategy === "shared-image"
      ? [path.join(projectDir, OUTPUT_DIR(), "shared-context")]
      : [
          ...(poolImageLayout === SHARED_POOL_IMAGE_LAYOUT
            ? [path.join(projectDir, OUTPUT_DIR(), "pool-base")]
            : []),
          ...poolNames.map((poolName) =>
            path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"),
          ),
        ];
  const routingContext = path.join(projectDir, OUTPUT_DIR(), "routing-service", "context");
  if (existsSync(routingContext)) runtimeContexts.push(routingContext);
  if (!keepRuntimeSourceMaps) {
    for (const context of runtimeContexts) {
      // pool-base is a layered Docker context whose content/ directory is copied to /app;
      // the other layouts stage the runtime tree directly at their context root.
      const serverDirectories = [
        path.join(context, distDirRel, "server"),
        path.join(context, "content", distDirRel, "server"),
      ];
      for (const serverDirectory of serverDirectories) {
        if (!existsSync(serverDirectory)) continue;
        const pruned = await pruneRuntimeSourceMaps(serverDirectory);
        prunedServerSourceMapFiles += pruned.files;
        prunedServerSourceMapBytes += pruned.bytes;
      }
    }
  }
  if (prunedServerSourceMapFiles > 0) {
    console.log(
      `[adapter-k8s] Removed ${prunedServerSourceMapFiles.toLocaleString()} server source ` +
        `map file(s) (${(prunedServerSourceMapBytes / 1024 / 1024).toFixed(1)} MiB) from ` +
        `runtime image contexts. Set ADAPTER_K8S_KEEP_RUNTIME_SOURCE_MAPS=1 to retain them.`,
    );
  }
  // next build traces bytes produced for the BUILD host. Docker's --platform flag does
  // not rewrite a Prisma engine or arbitrary .node addon already copied into the context,
  // so reject detectable foreign binaries before an image can reach the cluster.
  await assertStagedNativeArtifactsTargetPlatform(runtimeContexts, imageTargetPlatform);
}
