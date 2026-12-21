// src/build/dep-staging.ts
import { constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, readdir, realpath, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { targetPlatform, type TargetPlatform } from "../target-platform.js";
import { ADAPTER_MODULE_DIR } from "./config-loader.js";
import {
  ADAPTER_PACKAGE_ROOT,
  assertCanonicalSourceAllowed,
  assertStagedWithin,
  isBlockedOperatorStatePath,
  parseEnvAllowedAssetRoots,
  resolveCanonicalRoots,
  stagedRepoPath,
  assertSafeDirectoryTree,
  type StageFileOptions,
} from "./staging.js";

export type StageFileFn = (
  projectDir: string,
  sourcePath: string,
  destRelativePath: string,
  poolName: string,
  isShared?: boolean,
  stageDirOverride?: string,
  options?: StageFileOptions,
) => Promise<void>;

// Resolve a dependency's directory. The preferred resolution root depends on who OWNS the
// dep:
//   - "adapter" (default): deps the adapter declares (e.g. @next/routing). Strict package
//     managers (pnpm) do not expose the adapter's transitive deps from the app root, so
//     app-first resolution turns a valid install into "cannot find module". App-root is
//     kept as a fallback for hoisted layouts (npm) and for a symlinked adapter checkout.
//   - "app": deps the APP declares (e.g. next). The app's copy is the version its build
//     output requires at runtime; with a symlinked adapter checkout, adapter-first would
//     silently stage the ADAPTER repo's copy — a version skew between build and image.
//     Adapter-root is kept as a fallback for layouts where the app root cannot resolve it.
export function resolveDepDir(
  dep: string,
  projectDir: string,
  owner: "adapter" | "app" = "adapter",
): string | undefined {
  const adapterRoot = path.join(ADAPTER_MODULE_DIR, "index.js"); // adapter package (dist/)
  const appRoot = path.join(projectDir, "package.json"); // app root
  const fromFiles = owner === "app" ? [appRoot, adapterRoot] : [adapterRoot, appRoot];
  for (const fromFile of fromFiles) {
    try {
      return path.dirname(createRequire(fromFile).resolve(`${dep}/package.json`));
    } catch {
      // try the next resolution root
    }
  }
  return undefined;
}

export interface ResolveExternalsOptions {
  /** Project root used to map `.next/node_modules/<pkg>-<hash>` symlinks back to `node_modules/...`. */
  projectDir?: string;
  allowedSourceRoots?: readonly string[];
  /** Optional monorepo root when `node_modules/` is hoisted above `projectDir`. */
  repoRoot?: string;
  /**
   * Staged Docker build context root (e.g. `.k8s-adapter/output/pools/<pool>/context`).
   * When provided, symlinks whose real target lives under `<projectDir|repoRoot>/node_modules/...`
   * are copied/merged ONCE into `<contextDir>/node_modules/...` and referenced from `dest` via
   * an in-context relative symlink preserved by Docker `COPY`. This prevents Node from loading
   * two separate physical copies of externalized packages (e.g. `firebase-admin` loaded both via
   * Turbopack's hashed external and via bare `require("firebase-admin/firestore")` from
   * `@genkit-ai/firebase`, which breaks `instanceof FieldValue` / `@opentelemetry/api` singletons).
   */
  contextDir?: string;
}

async function resolveCanonicalExternalRel(
  realTarget: string,
  roots: string[],
): Promise<string | null> {
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => path.resolve(root));
    const rel = path.relative(realRoot, realTarget);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep);
    if (parts[0] !== "node_modules" || parts.length < 2) continue;
    // Under pnpm's virtual store (`.pnpm/`), map top-level packages whose root
    // `node_modules/<pkg>` symlink points to the same realTarget back to
    // `node_modules/<pkg>`, while keeping version-distinct nested packages isolated.
    if (parts[1] === ".pnpm") {
      const lastNm = parts.lastIndexOf("node_modules");
      if (lastNm > 0 && lastNm < parts.length - 1) {
        const tailRel = parts.slice(lastNm).join(path.sep);
        // A workspace link can point into the repo's store. Only the first
        // visible installation owns the bare path, even if the repo links another.
        for (const candidateRoot of roots) {
          const visible = await realpath(path.join(candidateRoot, tailRel)).catch(() => null);
          if (visible) return visible === realTarget ? tailRel : rel;
        }
      }
    }
    return stagedRepoPath(rel, roots[0]!, root);
  }
  return null;
}

// Resolve and copy .next/node_modules/ — Turbopack creates symlinks to
// real node_modules packages. Docker COPY doesn't follow symlinks outside
// the build context: when `contextDir` is supplied, stage each `node_modules/`
// target once into `<contextDir>/node_modules/...` and point the hashed entry
// at it with an in-context relative symlink so Node's module cache deduplicates
// Turbopack hashed requires with bare requires from `/app/node_modules`.
export async function resolveAndCopyExternals(
  src: string,
  dest: string,
  options?: ResolveExternalsOptions,
): Promise<void> {
  if (!existsSync(src)) return;
  const resolvedProjectDir = path.resolve(options?.projectDir ?? path.resolve(src, "..", ".."));
  const realProjectDir = await realpath(resolvedProjectDir).catch(() => resolvedProjectDir);
  const approvedRoots = new Set<string>([realProjectDir]);
  for (const root of [
    ...(options?.allowedSourceRoots ?? []),
    ...(options?.repoRoot ? [options.repoRoot] : []),
  ]) {
    const resolved = path.resolve(root);
    approvedRoots.add(await realpath(resolved).catch(() => resolved));
  }
  const envRoots = process.env.ADAPTER_K8S_ALLOWED_ASSET_ROOTS;
  if (envRoots) {
    for (const raw of envRoots.split(path.delimiter)) {
      const trimmed = raw.trim();
      if (trimmed && path.isAbsolute(trimmed)) {
        approvedRoots.add(await realpath(trimmed).catch(() => path.resolve(trimmed)));
      }
    }
  }
  const canonicalRoots = [...approvedRoots];

  // Always rebuild — previous builds may have left stale symlinks (or a dangling symlink at
  // dest, which `existsSync` would misreport as absent and cause `mkdir` to fail).
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });

  const roots = [
    ...(options?.projectDir ? [options.projectDir] : []),
    ...(options?.repoRoot && options.repoRoot !== options.projectDir ? [options.repoRoot] : []),
  ];
  const contextDir = options?.contextDir ? path.resolve(options.contextDir) : undefined;

  type SymlinkItem = {
    srcEntry: string;
    destEntry: string;
    realTarget: string;
    isDirectory: boolean;
    canonicalRel: string | null;
    depth: number;
  };
  const symlinkItems: SymlinkItem[] = [];

  const collect = async (srcDir: string, destDir: string): Promise<void> => {
    const entries = await readdir(srcDir);
    for (const entry of entries) {
      const srcEntry = path.join(srcDir, entry);
      const destEntry = path.join(destDir, entry);
      const stat = await lstat(srcEntry);

      if (stat.isSymbolicLink()) {
        // Resolve the symlink to its real target and validate it before staging.
        // N50 (review, Medium): this was a bare `await realpath(...)`, which REJECTS for a
        // dangling link — so a stale `.next/node_modules` entry (a package removed from
        // node_modules after the last build, or a pruned pnpm store) aborted `next build`
        // with an unattributed `ENOENT: no such file or directory, realpath '...'`, and the
        // `existsSync(realTarget)` guard below it was dead code (unreachable). Catch, then
        // fail with the entry name and the fix.
        const realTarget = await realpath(srcEntry).catch(() => null);
        if (realTarget === null || !existsSync(realTarget)) {
          throw new Error(
            `[adapter-k8s] Dangling symlink in the Turbopack externals directory: ` +
              `${srcEntry} does not resolve to an existing target. This usually means ` +
              `node_modules changed after the last build (a removed/upgraded package, a ` +
              `pruned pnpm store, or a switched branch) and ${path.dirname(srcDir)} is stale. ` +
              `Delete the dist directory and re-run \`next build\`.`,
          );
        }
        assertCanonicalSourceAllowed(srcEntry, realTarget, realProjectDir, canonicalRoots);
        const targetStat = statSync(realTarget);
        if (targetStat.isDirectory())
          await assertSafeDirectoryTree(realTarget, realTarget, realProjectDir, canonicalRoots);
        const canonicalRel =
          contextDir && roots.length > 0
            ? await resolveCanonicalExternalRel(realTarget, roots)
            : null;
        symlinkItems.push({
          srcEntry,
          destEntry,
          realTarget,
          isDirectory: targetStat.isDirectory(),
          canonicalRel,
          depth: canonicalRel ? canonicalRel.split(path.sep).length : Number.MAX_SAFE_INTEGER,
        });
      } else if (stat.isDirectory()) {
        // Recurse into scoped package directories (e.g., @opentelemetry/)
        await mkdir(destEntry, { recursive: true });
        await collect(srcEntry, destEntry);
      } else {
        const realFile = await realpath(srcEntry);
        assertCanonicalSourceAllowed(srcEntry, realFile, realProjectDir, canonicalRoots);
        await copyFile(realFile, destEntry, constants.COPYFILE_FICLONE);
      }
    }
  };

  await collect(src, dest);

  // Stage shallower canonical targets (e.g. `node_modules/firebase-admin`) before
  // nested sub-packages (e.g. `node_modules/firebase-admin/node_modules/google-auth-library`)
  // so parent copies populate nested directories first and nested symlinks reuse them.
  symlinkItems.sort((a, b) => a.depth - b.depth || a.destEntry.localeCompare(b.destEntry));

  for (const item of symlinkItems) {
    await mkdir(path.dirname(item.destEntry), { recursive: true });
    if (contextDir && item.canonicalRel) {
      const stagedCanon = path.join(contextDir, item.canonicalRel);
      assertStagedWithin(contextDir, stagedCanon, item.canonicalRel);
      if (item.isDirectory) {
        await mkdir(path.dirname(stagedCanon), { recursive: true });
        await cp(item.realTarget, stagedCanon, {
          recursive: true,
          dereference: true,
          force: false,
          errorOnExist: false,
          mode: constants.COPYFILE_FICLONE,
        });
      } else if (!existsSync(stagedCanon)) {
        await mkdir(path.dirname(stagedCanon), { recursive: true });
        await copyFile(item.realTarget, stagedCanon, constants.COPYFILE_FICLONE);
      }
      const relLink = path.relative(path.dirname(item.destEntry), stagedCanon);
      await symlink(relLink, item.destEntry, item.isDirectory ? "dir" : "file");
    } else if (item.isDirectory) {
      await cp(item.realTarget, item.destEntry, {
        recursive: true,
        dereference: true,
        mode: constants.COPYFILE_FICLONE,
      });
    } else {
      await copyFile(item.realTarget, item.destEntry, constants.COPYFILE_FICLONE);
    }
  }
}

// Sharp's native runtime packages for the emitted pool container platform. The base image is
// Linux/glibc, while its architecture is selected per build. pool-server.cjs externalizes
// sharp, so the staged JS package loads the matching @img binding and libvips packages at
// runtime. Build XchOtaGFu6GdFrcdujVc0 shipped without the amd64 pair
// — every containerized /_next/image failed the sharp load (503 "sharp is
// unavailable") while local runs resolved the binding by walking up to the repo's own
// node_modules, which masked the gap.
const SHARP_RUNTIME_PACKAGES_BY_PLATFORM: Record<TargetPlatform, readonly [string, string]> = {
  "linux/amd64": ["@img/sharp-linux-x64", "@img/sharp-libvips-linux-x64"],
  "linux/arm64": ["@img/sharp-linux-arm64", "@img/sharp-libvips-linux-arm64"],
};

/** Backward-compatible default pair for callers/tests targeting the default amd64 platform. */
export const SHARP_RUNTIME_PACKAGES = SHARP_RUNTIME_PACKAGES_BY_PLATFORM["linux/amd64"];

function sharpRuntimePackagesForPlatform(platform: TargetPlatform): readonly [string, string] {
  return SHARP_RUNTIME_PACKAGES_BY_PLATFORM[platform];
}

// Resolver for sharp and its platform packages. Three resolution shapes must all work
// (they have all shipped): legacy sharp@0.34 has NO exports map (`package.json` resolves),
// the @img/* packages export "./package" but NOT "./package.json", and sharp@0.35 gained
// an exports map with NEITHER subpath — for that one, resolve the package ENTRY and walk
// up to its package.json. APP-FIRST (canary.97 image-cluster post-mortem): the pool
// bundle no longer inlines sharp's JS, so the version that matters is the one the APP's
// next install brought — resolving adapter-first staged a different generation's
// binaries than the app's sharp JS expects and 503'd every /_next/image.
export function resolvePackageDirFromFiles(dep: string, fromFiles: string[]): string | undefined {
  for (const fromFile of fromFiles) {
    const req = createRequire(fromFile);
    for (const subpath of [`${dep}/package`, `${dep}/package.json`]) {
      try {
        return path.dirname(req.resolve(subpath));
      } catch {
        // exports map blocks this subpath — try the next shape
      }
    }
    try {
      // Exports map without any package.json subpath (sharp@0.35): resolve the entry and
      // walk up to the directory whose package.json names this dep.
      let dir = path.dirname(req.resolve(dep));
      for (let i = 0; i < 6; i++) {
        const pkgJson = path.join(dir, "package.json");
        if (existsSync(pkgJson)) {
          try {
            if ((JSON.parse(readFileSync(pkgJson, "utf-8")) as { name?: string }).name === dep) {
              return dir;
            }
          } catch {
            // unreadable package.json — keep walking
          }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {
      // not resolvable from this root at all
    }
  }
  return undefined;
}

export function resolveSharpDepDir(dep: string, projectDir: string): string | undefined {
  const fromFiles = [
    path.join(projectDir, "package.json"), // app root (authoritative version)
    path.join(ADAPTER_MODULE_DIR, "index.js"), // adapter package (dist/) fallback
  ];
  const resolved = resolvePackageDirFromFiles(dep, fromFiles);
  if (resolved) return resolved;
  if (dep !== "sharp") {
    // Check the sibling of EVERY resolvable sharp copy — one root's copy may simply not
    // have this platform package installed while another root's does.
    for (const fromFile of fromFiles) {
      try {
        const sharpDir = resolvePackageDirFromFiles("sharp", [fromFile]);
        if (!sharpDir) continue;
        const sibling = path.join(sharpDir, "..", ...dep.split("/"));
        if (existsSync(path.join(sibling, "package.json"))) return sibling;
      } catch {
        // try the next resolution root
      }
    }
  }
  return undefined;
}

/**
 * Stage a JS package and its transitive PRODUCTION dependency tree into the pool context
 * (BFS over `dependencies`; `optionalDependencies` — the platform-specific @img binaries —
 * are staged separately and platform-filtered). Written for sharp (canary.97 image-cluster
 * post-mortem): the pool bundle marks sharp external, so the container must carry the
 * APP's own sharp JS and everything it requires at runtime.
 */
async function stagePackageTree(
  stageFileFn: StageFileFn,
  projectDir: string,
  rootName: string,
  rootDir: string,
  poolName: string,
  isShared: boolean,
  stageDirOverride?: string,
): Promise<void> {
  const queue: Array<[string, string]> = [[rootName, rootDir]];
  const seen = new Set<string>([rootName]);
  while (queue.length > 0) {
    const [name, dir] = queue.shift()!;
    await stageFileFn(
      projectDir,
      dir,
      `node_modules/${name}`,
      poolName,
      isShared,
      stageDirOverride,
      { trustResolvedPackageRoot: true },
    );
    let deps: string[] = [];
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf-8")) as {
        dependencies?: Record<string, string>;
      };
      deps = Object.keys(pkg.dependencies ?? {});
    } catch {
      continue;
    }
    for (const dep of deps) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      // Resolve the dep relative to its dependent first (nested installs), then the app.
      let depDir = resolvePackageDirFromFiles(dep, [path.join(dir, "package.json")]);
      depDir ??= resolveSharpDepDir(dep, projectDir);
      if (depDir) queue.push([dep, depDir]);
      else {
        console.warn(
          `[adapter-k8s] could not resolve "${dep}" (dependency of "${name}") while staging ` +
            `the sharp runtime tree — /_next/image may fail to load sharp in the container.`,
        );
      }
    }
  }
}

// Turbopack's externals (`.next/node_modules/<name>-<hash>`) are COPIES of resolved
// packages, but at runtime they still require their OWN dependencies by bare specifier,
// resolved from /app/node_modules — which staging never shipped. An instrumentation hook's
// require-in-the-middle could not find `debug`, register() rejected, and the pool sat
// NOT READY forever (full-run v4, cache-components-allow-otel-spans; same class as
// @swc/helpers and scheduler, one layer deeper). Read each external's declared
// dependencies and stage their trees app-first.
export async function stageExternalsDependenciesWith(
  stageFileFn: StageFileFn,
  projectDir: string,
  externalsDir: string,
  poolName: string,
  isShared: boolean = false,
  stageDirOverride?: string,
): Promise<{ staged: string[]; unresolved: string[] }> {
  const staged: string[] = [];
  const unresolved: string[] = [];
  if (!existsSync(externalsDir)) return { staged, unresolved };

  const fromApp = (dep: string): string | undefined => {
    return resolvePackageDirFromFiles(dep, [path.join(projectDir, "package.json")]);
  };

  const packageDirs: string[] = [];
  for (const entry of await readdir(externalsDir)) {
    const abs = path.join(externalsDir, entry);
    if (!statSync(abs).isDirectory()) continue;
    if (entry.startsWith("@")) {
      for (const sub of await readdir(abs)) {
        const subAbs = path.join(abs, sub);
        if (statSync(subAbs).isDirectory()) packageDirs.push(subAbs);
      }
    } else {
      packageDirs.push(abs);
    }
  }

  const seen = new Set<string>();
  for (const dir of packageDirs) {
    let deps: string[];
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf-8")) as {
        dependencies?: Record<string, string>;
      };
      deps = Object.keys(pkg.dependencies ?? {});
    } catch {
      continue;
    }
    for (const dep of deps) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      const depDir = fromApp(dep);
      if (!depDir || !existsSync(depDir)) {
        console.warn(
          `[adapter-k8s] Could not resolve "${dep}" (a dependency of the Turbopack external ` +
            `at ${path.basename(dir)}) from ${projectDir}. The "${poolName}" container may ` +
            `fail at runtime with a module-not-found error.`,
        );
        unresolved.push(dep);
        continue;
      }
      await stagePackageTree(
        stageFileFn,
        projectDir,
        dep,
        depDir,
        poolName,
        isShared,
        stageDirOverride,
      );
      staged.push(dep);
    }
  }
  return { staged, unresolved };
}

// Stage `next`'s OWN declared runtime dependencies beside `next` in the traced context.
//
// Next resolves several packages at RUNTIME rather than bundling them, through mechanisms no
// tracer can follow: the pool's `appReq("next/dist/server/web/sandbox")`, and turbopack's
// externalRequire inside next-server's compiled runtimes. Two CrashLoops on GKE from the same
// gap, found by the cluster topology with upstream's middleware-responses fixture:
//
//   Cannot find module '@swc/helpers/_/_interop_require_default'
//     <- next/dist/shared/lib/constants.js <- next/dist/server/web/sandbox/context.js
//   Cannot find module 'styled-jsx'
//     <- next/dist/compiled/next-server/pages-turbo.runtime.prod.js  (route /_error)
//
// The traced image shipped 8 top-level packages. Naming victims one CrashLoop at a time does
// not converge, so mirror the declaration instead: whatever the app's installed `next` lists
// as a dependency is what Next expects to resolve at runtime. Reading it from the installed
// package (not a hardcoded list) is what stops this rotting as Next's deps move between
// releases. Cost is a few MB against a several-hundred-MB image.
//
// Resolves app-first: these must match the app's own next install, not the adapter's.
export async function stageNextRuntimeDependenciesWith(
  stageFileFn: StageFileFn,
  projectDir: string,
  poolName: string,
  isShared: boolean = false,
  resolveDep?: (dep: string, projectDir: string) => string | undefined,
  options?: { stageDir?: string },
): Promise<{ staged: string[]; unresolved: string[] }> {
  // App-ONLY, deliberately: resolveDepDir's adapter fallback would stage the ADAPTER's next
  // (and its deps) into an app that has none — a version pairing guaranteed not to match the
  // build output. An app without a resolvable next is not buildable anyway.
  const fromDir = (dep: string, dir: string): string | undefined => {
    return resolvePackageDirFromFiles(dep, [path.join(dir, "package.json")]);
  };
  const nextDir = (resolveDep ?? fromDir)("next", projectDir);
  const staged: string[] = [];
  const unresolved: string[] = [];
  if (!nextDir || !existsSync(nextDir)) return { staged, unresolved };

  let deps: string[];
  try {
    const pkg = JSON.parse(readFileSync(path.join(nextDir, "package.json"), "utf-8")) as {
      dependencies?: Record<string, string>;
    };
    deps = Object.keys(pkg.dependencies ?? {});
  } catch {
    // Unreadable next/package.json — the build would already be failing elsewhere.
    return { staged, unresolved };
  }

  // Resolve each dep from next's OWN location first (pnpm nests them there), then the app
  // root (npm/yarn hoist them). That is the same order next itself would resolve them in.
  const resolveRuntimeDep =
    resolveDep ?? ((dep: string, dir: string) => fromDir(dep, nextDir) ?? fromDir(dep, dir));

  // react and react-dom ride along with next's own list: they are next's PEER deps, resolved
  // from the APP at runtime by pages-router externals — and staging react-dom without its
  // dependency tree shipped an image whose /_error could not load react-dom/client ("Cannot
  // find module 'scheduler'", pool never Ready; Phase-2 pilot, app-tree). stagePackageTree
  // below walks each package's dependencies, which is what pulls scheduler in.
  for (const dep of [...deps, "react", "react-dom"]) {
    const dir = resolveRuntimeDep(dep, projectDir);
    if (!dir || !existsSync(dir)) {
      // Warn rather than throw. A pnpm/monorepo layout can hide one, and refusing to build
      // over a package the app may never load would be worse than the CrashLoop it prevents.
      // When it does matter, the pool now fails at startup naming the real missing module.
      console.warn(
        `[adapter-k8s] Could not resolve "${dep}" (a declared dependency of next) from ` +
          `${projectDir}. Next resolves some of these at runtime, so the "${poolName}" pool ` +
          `container may fail to start with a module-not-found error.`,
      );
      unresolved.push(dep);
      continue;
    }
    await stagePackageTree(
      stageFileFn,
      projectDir,
      dep,
      dir,
      poolName,
      isShared,
      options?.stageDir,
    );
    staged.push(dep);
  }
  return { staged, unresolved };
}

// Stage sharp's target-platform native packages into the pool's traced-assets context.
// npm installs platform-specific optional packages for the BUILD host only, so a
// build host often won't have the requested pair at all — in that case fall back to
// reporting the app's resolved sharp version so the caller can emit an npm-install
// step into the pool Dockerfile (running inside the image resolves the correct
// platform packages natively). `staged: false` with no version means sharp is not
// resolvable at all; image optimization will be unavailable in the container.
export async function stageSharpRuntimePackagesWith(
  stageFileFn: StageFileFn,
  projectDir: string,
  poolName: string,
  resolveDep: (dep: string, projectDir: string) => string | undefined = resolveSharpDepDir,
  isShared: boolean = false,
  platform: TargetPlatform = targetPlatform(),
): Promise<{ staged: boolean; sharpVersion?: string }> {
  const runtimePackages = sharpRuntimePackagesForPlatform(platform);
  const resolved = runtimePackages.map((pkg) => ({ pkg, dir: resolveDep(pkg, projectDir) }));
  const sharpJsDir = resolveDep("sharp", projectDir);
  if (
    resolved.every(({ dir }) => dir !== undefined && existsSync(dir)) &&
    sharpJsDir !== undefined &&
    existsSync(sharpJsDir)
  ) {
    for (const { pkg, dir } of resolved) {
      await stageFileFn(projectDir, dir!, `node_modules/${pkg}`, poolName, isShared, undefined, {
        trustResolvedPackageRoot: true,
      });
    }
    // The version-skew killer (canary.97): stage the APP's sharp JS + its runtime dep tree
    // next to the binaries it was installed with. pool-server.cjs marks sharp external.
    await stagePackageTree(stageFileFn, projectDir, "sharp", sharpJsDir, poolName, isShared);
    return { staged: true };
  }
  const sharpPkgJson = sharpJsDir ? path.join(sharpJsDir, "package.json") : undefined;
  if (sharpPkgJson && existsSync(sharpPkgJson)) {
    try {
      const version = (JSON.parse(readFileSync(sharpPkgJson, "utf-8")) as { version?: unknown })
        .version;
      if (typeof version === "string" && version.length > 0) {
        return { staged: false, sharpVersion: version };
      }
    } catch {
      // Unreadable/corrupt sharp package.json — fall through to the warning below.
    }
  }
  console.warn(
    `[adapter-k8s] Could not resolve sharp's ${platform} runtime packages ` +
      `(${runtimePackages.join(", ")}) or a local sharp install — ` +
      `/_next/image optimization will be UNAVAILABLE (503) in the "${poolName}" pool container.`,
  );
  return { staged: false };
}

/**
 * Copy runtime `node_modules` into the shared-image build context, preserving two-level
 * hoisted monorepo resolution when both `repoRoot/node_modules` and `projectDir/node_modules`
 * exist while filtering out self-symlinks and secret/state directories.
 */
export async function stageMonorepoNodeModules(
  projectDir: string,
  repoRoot: string,
  absSharedStageDir: string,
  sharedNodeModulesDest: string,
  allowedSourceRoots?: readonly string[],
): Promise<void> {
  const realProjectDir = await realpath(projectDir).catch(() => path.resolve(projectDir));
  const realStageDir = path.join(realProjectDir, absSharedStageDir);
  const approvedRoots = await resolveCanonicalRoots([
    realProjectDir,
    repoRoot,
    ...(allowedSourceRoots ?? []),
    ADAPTER_PACKAGE_ROOT,
    ...parseEnvAllowedAssetRoots(),
  ]);
  const sharedNodeModulesFilter = (src: string): boolean => {
    const base = path.basename(src);
    if (base.toLowerCase() === ".k8s-adapter" || base === ".git" || /^\.env(?:\.|$)/.test(base)) {
      return false;
    }
    let entryStat: ReturnType<typeof lstatSync>;
    try {
      entryStat = lstatSync(src);
    } catch {
      return false;
    }
    if (entryStat.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = realpathSync(src);
      } catch {
        // Skip dangling symlinks inside node_modules (e.g. removed workspace package).
        return false;
      }
      if (
        realTarget === realProjectDir ||
        realStageDir === realTarget ||
        realStageDir.startsWith(realTarget + path.sep)
      ) {
        return false;
      }
      // Enforce the same CWE-59 canonical source containment and `.k8s-adapter/` block as
      // traced-assets staging so a symlink inside `node_modules/` cannot exfiltrate host
      // files or operator secrets into `shared-context/`.
      assertCanonicalSourceAllowed(src, realTarget, realProjectDir, approvedRoots);
    } else {
      let realEntry: string;
      try {
        realEntry = realpathSync(src);
      } catch {
        return false;
      }
      if (isBlockedOperatorStatePath(realProjectDir, realEntry)) {
        return false;
      }
    }
    return true;
  };
  const repoNodeModules = repoRoot !== projectDir ? path.join(repoRoot, "node_modules") : undefined;
  const hasRepoNodeModules = repoNodeModules !== undefined && existsSync(repoNodeModules);
  const projectNodeModules = path.join(projectDir, "node_modules");
  const hasProjectNodeModules = existsSync(projectNodeModules);

  const listTopLevelPackages = async (
    nmDir: string,
  ): Promise<Array<{ name: string; src: string; isSymlink: boolean }>> => {
    const found: Array<{ name: string; src: string; isSymlink: boolean }> = [];
    for (const entry of await readdir(nmDir)) {
      if (entry === ".bin" || entry === ".cache") continue;
      const entryPath = path.join(nmDir, entry);
      if (!sharedNodeModulesFilter(entryPath)) continue;
      if (entry.startsWith("@")) {
        let isDir = false;
        try {
          isDir = statSync(entryPath).isDirectory();
        } catch {
          continue;
        }
        if (!isDir) continue;
        for (const sub of await readdir(entryPath)) {
          const subPath = path.join(entryPath, sub);
          if (!sharedNodeModulesFilter(subPath)) continue;
          let st: ReturnType<typeof lstatSync>;
          try {
            st = lstatSync(subPath);
          } catch {
            continue;
          }
          found.push({
            name: `${entry}/${sub}`,
            src: subPath,
            isSymlink: st.isSymbolicLink(),
          });
        }
      } else {
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(entryPath);
        } catch {
          continue;
        }
        found.push({ name: entry, src: entryPath, isSymlink: st.isSymbolicLink() });
      }
    }
    return found;
  };

  if (hasRepoNodeModules && hasProjectNodeModules) {
    // Preserve Node's two-level monorepo resolution without flattening conflicting
    // versions together:
    //   1. Copy hoisted repoRoot/node_modules into shared-context/node_modules.
    //   2. For packages shadowed by projectDir/node_modules (different versions between
    //      root and app), preserve the root version inside nested node_modules/ of any
    //      symlinked workspace package or hoisted package whose dependencies reference
    //      the shadowed package — so workspace packages still resolve root dep@1 while
    //      the app resolves projectDir dep@2.
    //   3. Remove each shadowed package directory before copying projectDir/node_modules
    //      so stale files from the root version never mix into the app-local version.
    await cp(repoNodeModules, sharedNodeModulesDest, {
      recursive: true,
      dereference: true,
      mode: constants.COPYFILE_FICLONE,
      filter: sharedNodeModulesFilter,
    });
    const repoPkgs = await listTopLevelPackages(repoNodeModules);
    const projectPkgs = await listTopLevelPackages(projectNodeModules);
    const repoPkgMap = new Map(repoPkgs.map((p) => [p.name, p]));
    const projectPkgNames = new Set(projectPkgs.map((p) => p.name));
    const shadowedNames = new Set([...projectPkgNames].filter((name) => repoPkgMap.has(name)));
    if (shadowedNames.size > 0) {
      for (const repoPkg of repoPkgs) {
        if (projectPkgNames.has(repoPkg.name)) continue;
        const stagedPkgDir = path.join(sharedNodeModulesDest, ...repoPkg.name.split("/"));
        if (!existsSync(stagedPkgDir)) continue;
        let declaredDeps = new Set<string>();
        const pkgJsonPath = path.join(stagedPkgDir, "package.json");
        if (existsSync(pkgJsonPath)) {
          try {
            const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
              dependencies?: Record<string, unknown>;
              optionalDependencies?: Record<string, unknown>;
              peerDependencies?: Record<string, unknown>;
            };
            declaredDeps = new Set([
              ...Object.keys(parsed.dependencies ?? {}),
              ...Object.keys(parsed.optionalDependencies ?? {}),
              ...Object.keys(parsed.peerDependencies ?? {}),
            ]);
          } catch {
            // Unreadable package.json — treat as no declared deps.
          }
        }
        // Symlinked workspace packages may require root-hoisted shadowed deps even
        // without listing every transitive dep in their own package.json; regular
        // hoisted packages preserve shadowed deps they declare.
        const depsToPreserve = repoPkg.isSymlink
          ? [...shadowedNames]
          : [...shadowedNames].filter((dep) => declaredDeps.has(dep));
        for (const dep of depsToPreserve) {
          const nestedDest = path.join(stagedPkgDir, "node_modules", ...dep.split("/"));
          if (existsSync(nestedDest)) continue;
          const rootDepSrc = repoPkgMap.get(dep)!.src;
          await mkdir(path.dirname(nestedDest), { recursive: true });
          await cp(rootDepSrc, nestedDest, {
            recursive: true,
            dereference: true,
            mode: constants.COPYFILE_FICLONE,
            filter: sharedNodeModulesFilter,
          });
        }
      }
      for (const shadowed of shadowedNames) {
        await rm(path.join(sharedNodeModulesDest, ...shadowed.split("/")), {
          recursive: true,
          force: true,
        });
      }
    }
    await cp(projectNodeModules, sharedNodeModulesDest, {
      recursive: true,
      dereference: true,
      mode: constants.COPYFILE_FICLONE,
      filter: sharedNodeModulesFilter,
    });
  } else if (hasRepoNodeModules) {
    await cp(repoNodeModules, sharedNodeModulesDest, {
      recursive: true,
      dereference: true,
      mode: constants.COPYFILE_FICLONE,
      filter: sharedNodeModulesFilter,
    });
  } else if (hasProjectNodeModules) {
    await cp(projectNodeModules, sharedNodeModulesDest, {
      recursive: true,
      dereference: true,
      mode: constants.COPYFILE_FICLONE,
      filter: sharedNodeModulesFilter,
    });
  }
}
