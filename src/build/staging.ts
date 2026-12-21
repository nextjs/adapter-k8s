// src/build/staging.ts
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { StaticAssetEntry } from "../types.js";
import { ADAPTER_MODULE_DIR, OUTPUT_DIR } from "./config-loader.js";

export interface StagingFailure {
  source: string;
  dest: string;
  message: string;
}

export interface StageFileOptions {
  /**
   * Set ONLY by adapter/dep-staging callers when copying a package directory explicitly resolved
   * via `createRequire.resolve("<pkg>/package.json")`. Still validates every nested symlink inside
   * that package directory and blocks `.k8s-adapter/` operator state/secrets.
   */
  trustResolvedPackageRoot?: boolean;
  /**
   * Permit staging `.k8s-adapter/cache-handler.cjs` (the adapter-generated incremental cache
   * handler). Every other path under `.k8s-adapter/` (including `internal-secret.key`, deploy
   * state, rendered secrets, and chart outputs) stays blocked.
   */
  allowAdapterCacheHandler?: boolean;
}

export interface BuildStagerOptions {
  repoRoot?: string;
  /** Additional canonical source roots permitted for traced assets (e.g. monorepo `repoRoot`). */
  allowedSourceRoots?: readonly string[];
  /** Next build output directory (defaults to `<projectDir>/.next`). */
  distDir?: string;
}

const EXTERNAL_ASSET_DIR = ".adapter-k8s-external";
export const ADAPTER_PACKAGE_ROOT = path.resolve(ADAPTER_MODULE_DIR, "..");

function isPathWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/**
 * Operator state under any `.k8s-adapter/` directory (including monorepo sibling apps and
 * `repoRoot`) holds secret key material (`internal-secret.key`), rendered inline Secret
 * manifests, and deploy state. Never allow traced assets or symlinks to copy anything from a
 * `.k8s-adapter` directory into pushed images — except this project's own adapter-generated
 * `.k8s-adapter/cache-handler.cjs` runtime bundle when opted in.
 */
export function isBlockedOperatorStatePath(
  realProjectDir: string,
  realSource: string,
  allowAdapterCacheHandler = false,
): boolean {
  const projectStateDir = path.join(realProjectDir, ".k8s-adapter");
  if (allowAdapterCacheHandler && realSource === path.join(projectStateDir, "cache-handler.cjs")) {
    return false;
  }
  return realSource.split(path.sep).some((segment) => segment.toLowerCase() === ".k8s-adapter");
}

function knownPackageStoreRoots(): string[] {
  const home = os.homedir();
  const candidates = [
    process.env.PNPM_HOME,
    process.env.npm_config_store_dir,
    process.env.YARN_CACHE_FOLDER,
    process.env.COREPACK_HOME,
    path.join(home, ".local", "share", "pnpm"),
    path.join(home, ".pnpm-store"),
    path.join(home, "Library", "pnpm"),
    path.join(home, ".cache", "pnpm"),
    path.join(home, ".cache", "yarn"),
    path.join(home, ".yarn"),
    path.join(home, ".npm"),
  ];
  return candidates
    .filter((entry): entry is string => Boolean(entry && path.isAbsolute(entry)))
    .map((entry) => {
      const resolved = path.resolve(entry);
      // Canonicalize store roots when they exist so symlinked parent paths (e.g. macOS
      // `/var -> /private/var` or a symlinked PNPM_HOME) match `realpath(absSource)`.
      try {
        return realpathSync(resolved);
      } catch {
        return resolved;
      }
    });
}

function isInsideKnownPackageStore(canonicalPath: string): boolean {
  return knownPackageStoreRoots().some((storeRoot) => isPathWithin(storeRoot, canonicalPath));
}

function isInsideApprovedNodeModules(absPath: string, approvedRoots: readonly string[]): boolean {
  const resolved = path.resolve(absPath);
  // First check the fast lexical path when projectDir/repoRoot is already canonical.
  for (const root of approvedRoots) {
    if (!isPathWithin(root, resolved)) continue;
    const rel = path.relative(root, resolved);
    if (rel.split(path.sep).includes("node_modules")) return true;
  }
  // When projectDir or a parent traverses a symlink (e.g. macOS `/var -> /private/var` or a
  // symlinked workspace), `approvedRoots` holds canonical paths while `absPath` may still carry
  // the symlinked prefix. Canonicalize the parent directory of each `node_modules` segment
  // (without following the leaf package symlink itself) so legitimate package-store links under
  // an approved `node_modules/` are accepted while symlinked escape dirs outside the project
  // remain rejected.
  const segments = resolved.split(path.sep);
  for (let i = 1; i < segments.length; i++) {
    if (segments[i] !== "node_modules") continue;
    const nmParent = segments.slice(0, i).join(path.sep) || path.sep;
    let realNmParent = nmParent;
    try {
      realNmParent = realpathSync(nmParent);
    } catch {
      // keep lexical parent if nonexistent
    }
    if (approvedRoots.some((root) => isPathWithin(root, realNmParent))) {
      return true;
    }
  }
  return false;
}

export function parseEnvAllowedAssetRoots(): string[] {
  const raw = process.env.ADAPTER_K8S_ALLOWED_ASSET_ROOTS;
  if (!raw) return [];
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
}

/**
 * Extract canonical existing directories declared in Next 16.5+'s
 * `experimental.turbopackAdditionalRoots` (`Record<string, string | { path: string; ignoreIfMissing?: boolean }>`).
 * Relative paths are resolved against `projectDir`, missing/non-directory paths are skipped,
 * duplicates are removed, and `.k8s-adapter/` operator state paths remain blocked.
 */
export function resolveTurbopackAdditionalRoots(nextConfig: unknown, projectDir: string): string[] {
  const experimental = (nextConfig as { experimental?: unknown } | null | undefined)?.experimental;
  const rawRoots = (experimental as { turbopackAdditionalRoots?: unknown } | null | undefined)
    ?.turbopackAdditionalRoots;
  if (!rawRoots || typeof rawRoots !== "object" || Array.isArray(rawRoots)) return [];

  const resolvedProjectDir = path.resolve(projectDir);
  let realProjectDir = resolvedProjectDir;
  try {
    realProjectDir = realpathSync(resolvedProjectDir);
  } catch {
    // keep lexical projectDir if nonexistent
  }

  const out = new Set<string>();
  for (const entry of Object.values(rawRoots as Record<string, unknown>)) {
    let rawPath: string | undefined;
    if (typeof entry === "string") {
      rawPath = entry;
    } else if (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as { path?: unknown }).path === "string"
    ) {
      rawPath = (entry as { path: string }).path;
    }
    if (!rawPath) continue;
    const trimmed = rawPath.trim();
    if (!trimmed) continue;

    const resolved = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(resolvedProjectDir, trimmed);
    if (!existsSync(resolved)) continue;
    try {
      if (!statSync(resolved).isDirectory()) continue;
      const canonical = realpathSync(resolved);
      if (isBlockedOperatorStatePath(realProjectDir, canonical)) continue;
      out.add(canonical);
    } catch {
      // Skip unreadable or transiently removed roots.
    }
  }
  return [...out];
}

export async function resolveCanonicalRoots(roots: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const root of roots) {
    const resolved = path.resolve(root);
    const canonical = await realpath(resolved).catch(() => resolved);
    out.add(canonical);
  }
  return [...out];
}

/**
 * Verify that `realSource` is safe to copy into a Docker build context (CWE-59):
 * 1. Never allow `.k8s-adapter/` operator state/secrets (e.g. `internal-secret.key`).
 * 2. Require canonical `realSource` to reside within approved project/repo/adapter/allowlisted
 *    roots — or, for symlinks inside an approved `node_modules/` tree (pnpm/yarn stores),
 *    within a canonical package-store directory.
 */
export function assertCanonicalSourceAllowed(
  absSource: string,
  realSource: string,
  realProjectDir: string,
  approvedRoots: readonly string[],
  options?: StageFileOptions,
): void {
  if (isBlockedOperatorStatePath(realProjectDir, realSource, options?.allowAdapterCacheHandler)) {
    throw new Error(
      `[adapter-k8s] Refusing to stage operator state or secret file "${absSource}" ` +
        `(canonical: "${realSource}") into a Docker build context. Files under .k8s-adapter/ ` +
        `must never be packaged into runtime images.`,
    );
  }
  if (options?.trustResolvedPackageRoot) return;
  if (approvedRoots.some((root) => isPathWithin(root, realSource))) return;
  if (
    isInsideApprovedNodeModules(absSource, approvedRoots) &&
    isInsideKnownPackageStore(realSource)
  ) {
    return;
  }
  throw new Error(
    `[adapter-k8s] Refusing to stage "${absSource}" (canonical: "${realSource}"): target ` +
      `resolves outside the approved project and tracing roots. Symlinks or traced assets ` +
      `pointing to arbitrary build-host files cannot be packaged into runtime images. Set ` +
      `ADAPTER_K8S_ALLOWED_ASSET_ROOTS only for explicitly trusted external directories.`,
  );
}

/**
 * Recursively validate every entry (and every symlink target) inside a directory before
 * `cp(..., { recursive: true, dereference: true })` runs, so a nested symlink can never escape
 * approved roots or exfiltrate `.k8s-adapter/` secrets into pushed images.
 */
export async function assertSafeDirectoryTree(
  dirPath: string,
  realDirRoot: string,
  realProjectDir: string,
  approvedRoots: readonly string[],
  allowAdapterCacheHandler = false,
  visited: Set<string> = new Set(),
  ancestorStack: ReadonlySet<string> = new Set(),
  skipEntry?: (entryPath: string) => boolean,
): Promise<void> {
  if (ancestorStack.has(realDirRoot)) {
    throw new Error(
      `[adapter-k8s] Refusing to stage cyclic directory symlink "${dirPath}" ` +
        `(canonical: "${realDirRoot}"): target points to an ancestor directory and ` +
        `would recurse indefinitely when dereferenced.`,
    );
  }
  if (visited.has(realDirRoot)) return;
  visited.add(realDirRoot);
  const nextAncestors = new Set(ancestorStack);
  nextAncestors.add(realDirRoot);
  const treeRoots = approvedRoots.includes(realDirRoot)
    ? approvedRoots
    : [...approvedRoots, realDirRoot];
  const entries = await readdir(dirPath);
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry);
    if (skipEntry?.(entryPath)) continue;
    const entryLstat = await lstat(entryPath);
    if (entryLstat.isSymbolicLink()) {
      const realTarget = await realpath(entryPath).catch(() => null);
      if (realTarget === null) {
        throw new Error(
          `[adapter-k8s] Refusing to stage dangling symlink "${entryPath}" inside "${dirPath}".`,
        );
      }
      assertCanonicalSourceAllowed(entryPath, realTarget, realProjectDir, treeRoots, {
        allowAdapterCacheHandler,
      });
      const targetStat = statSync(realTarget);
      if (targetStat.isDirectory()) {
        if (nextAncestors.has(realTarget)) {
          throw new Error(
            `[adapter-k8s] Refusing to stage cyclic directory symlink "${entryPath}" ` +
              `(canonical: "${realTarget}"): target points to an ancestor directory and ` +
              `would recurse indefinitely when dereferenced.`,
          );
        }
        await assertSafeDirectoryTree(
          realTarget,
          realTarget,
          realProjectDir,
          treeRoots,
          allowAdapterCacheHandler,
          visited,
          nextAncestors,
          skipEntry,
        );
      }
    } else if (entryLstat.isDirectory()) {
      const realSub = await realpath(entryPath).catch(() => entryPath);
      if (isBlockedOperatorStatePath(realProjectDir, realSub, allowAdapterCacheHandler)) {
        throw new Error(
          `[adapter-k8s] Refusing to stage operator state directory "${entryPath}" into a Docker build context.`,
        );
      }
      await assertSafeDirectoryTree(
        entryPath,
        realSub,
        realProjectDir,
        treeRoots,
        allowAdapterCacheHandler,
        visited,
        nextAncestors,
        skipEntry,
      );
    } else {
      const realEntry = await realpath(entryPath).catch(() => entryPath);
      if (isBlockedOperatorStatePath(realProjectDir, realEntry, allowAdapterCacheHandler)) {
        throw new Error(
          `[adapter-k8s] Refusing to stage operator state or secret file "${entryPath}" into a Docker build context.`,
        );
      }
    }
  }
}

function escapesContext(relPath: string): boolean {
  const normalized = path.normalize(relPath);
  return (
    path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(".." + path.sep)
  );
}

// The staged destination must stay inside the build context. See the N50 note on
// assetDestPath: without this assertion a `../`-prefixed traced-asset key either put the
// file outside `context/` (silently absent from the image) or overwrote repo files.
export function assertStagedWithin(
  stageDir: string,
  absDest: string,
  destRelativePath: string,
): void {
  // Normalize both paths before prefix comparison so a caller-supplied trailing slash on
  // `stageDir` (e.g. `stageDirOverride = "/tmp/ctx/"`) does not produce a double separator
  // and falsely reject every valid in-context destination.
  const normalizedStageDir = path.resolve(stageDir);
  const normalizedAbsDest = path.resolve(absDest);
  if (
    normalizedAbsDest !== normalizedStageDir &&
    !normalizedAbsDest.startsWith(normalizedStageDir + path.sep)
  ) {
    throw new Error(
      `[adapter-k8s] Refusing to stage outside the Docker build context: ` +
        `"${destRelativePath}" resolves to ${normalizedAbsDest}, which is not under ${normalizedStageDir}. ` +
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
  const normalized = path.normalize(relDest).split(path.sep).join("/").replace(/\/+$/, "");
  return (
    // Never let a traced asset (especially a directory keyed as `.`, `./`, or `""`) land on
    // the context root itself — `cp(..., stageDir)` would merge directly over `package.json`,
    // `pool-server.cjs`, and `config/*`.
    normalized === "." ||
    normalized === "" ||
    normalized === "config" ||
    normalized.startsWith("config/") ||
    RESERVED_CONTEXT_FILES.has(normalized)
  );
}

/**
 * Sibling files a prerendered document needs at RUNTIME that the static-assets manifest
 * does not carry: the `.meta` next to a `server/{app,pages,route-cache}` html prerender
 * (postponed state + segmentPaths + Next 16.5+ `routeCache` owner metadata — what the
 * fs-mirror seed and scoped route-cache verification read). The staging loop copies exactly
 * the manifest's filePaths, so pool images shipped `.html` + `.segments` with ZERO `.meta`
 * files and every PPR fs-mirror seed silently missed in containers (measured:
 * resume-data-cache pods) while local runs — cwd = the real build dir — worked.
 */
export function prerenderSiblingFiles(asset: { filePath: string; prerender?: boolean }): string[] {
  if (!asset.prerender) return [];
  if (!/(^|[/\\])server[/\\](?:app|pages|route-cache)[/\\]/.test(asset.filePath)) return [];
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
  private readonly extraAllowedSourceRoots: readonly string[];

  private readonly repoRoot: string | undefined;
  private readonly distDir: string | undefined;
  constructor(options?: BuildStagerOptions) {
    this.repoRoot = options?.repoRoot;
    this.extraAllowedSourceRoots = options?.allowedSourceRoots ?? [];
    this.distDir = options?.distDir;
  }

  private syntheticSymlinksDir(projectDir: string): string {
    const baseDistDir = this.distDir
      ? path.isAbsolute(this.distDir)
        ? path.resolve(this.distDir)
        : path.resolve(projectDir, this.distDir)
      : path.resolve(projectDir, ".next");
    return path.join(baseDistDir, "adapter", "synthetic_symlinks");
  }

  private isSyntheticSymlinkSourceLexical(projectDir: string, absSource: string): boolean {
    const syntheticDir = this.syntheticSymlinksDir(projectDir);
    const resolvedSource = path.resolve(absSource);
    if (resolvedSource.startsWith(syntheticDir + path.sep)) return true;
    try {
      const realSyntheticDir = realpathSync(syntheticDir);
      const realParent = realpathSync(path.dirname(resolvedSource));
      return realParent === realSyntheticDir || realParent.startsWith(realSyntheticDir + path.sep);
    } catch {
      return false;
    }
  }

  private async isInsideSyntheticSymlinksDir(
    projectDir: string,
    absSource: string,
  ): Promise<boolean> {
    const syntheticDir = this.syntheticSymlinksDir(projectDir);
    const resolvedSource = path.resolve(absSource);
    if (resolvedSource.startsWith(syntheticDir + path.sep)) return true;
    const realSyntheticDir = await realpath(syntheticDir).catch(() => null);
    if (!realSyntheticDir) return false;
    const realParent = await realpath(path.dirname(resolvedSource)).catch(() => null);
    if (!realParent) return false;
    return realParent === realSyntheticDir || realParent.startsWith(realSyntheticDir + path.sep);
  }

  private async approvedSourceRoots(projectDir: string): Promise<{
    realProjectDir: string;
    approvedRoots: string[];
  }> {
    const resolvedProject = path.resolve(projectDir);
    const realProjectDir = await realpath(resolvedProject).catch(() => resolvedProject);
    const approvedRoots = await resolveCanonicalRoots([
      realProjectDir,
      ADAPTER_PACKAGE_ROOT,
      ...this.extraAllowedSourceRoots,
      ...parseEnvAllowedAssetRoots(),
    ]);
    return { realProjectDir, approvedRoots };
  }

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
  assetDestPath(
    projectDir: string,
    repoRootRelativeKey: string,
    absAsset: string,
    repoRoot = this.repoRoot ?? projectDir,
  ): string {
    const normalizedProjectDir = path.resolve(projectDir);
    const abs = path.isAbsolute(absAsset)
      ? path.resolve(absAsset)
      : path.resolve(normalizedProjectDir, absAsset);
    // Next 16.5+ emits cross-root synthetic symlinks under `<distDir>/adapter/synthetic_symlinks/<hash>`
    // whose destination in the staged context is the `repoRootRelativeKey` (e.g.
    // `.next/node_modules/sibling-<hash>`), NOT the temporary content-addressed source path.
    if (this.isSyntheticSymlinkSourceLexical(normalizedProjectDir, abs)) {
      const resolvedKey = path.resolve(repoRoot, repoRootRelativeKey);
      if (
        resolvedKey === normalizedProjectDir ||
        resolvedKey.startsWith(normalizedProjectDir + path.sep)
      ) {
        return path.relative(normalizedProjectDir, resolvedKey);
      }
      if (!escapesContext(repoRootRelativeKey)) {
        return stagedRepoPath(path.normalize(repoRootRelativeKey), projectDir, repoRoot);
      }
    }
    if (abs === normalizedProjectDir || abs.startsWith(normalizedProjectDir + path.sep)) {
      return path.relative(normalizedProjectDir, abs);
    }
    if (!escapesContext(repoRootRelativeKey))
      return stagedRepoPath(path.normalize(repoRootRelativeKey), projectDir, repoRoot);

    // The key escapes the build context. Rebase it into a path that stays inside:
    //   - anything under a `node_modules/` segment is re-rooted at the LAST such segment, so
    //     `../../pnpm-store/v3/node_modules/foo/index.js` → `node_modules/foo/index.js` and
    //     Node's upward walk from the staged entrypoint still resolves it;
    //   - anything else is flattened under `.adapter-k8s-external/`, which at least ships the
    //     bytes inside the image instead of silently dropping them (or clobbering the repo).
    const segments = path.normalize(repoRootRelativeKey).split(path.sep);
    const lastNodeModules = segments.lastIndexOf("node_modules");
    let rebased =
      lastNodeModules === -1
        ? path.join(
            EXTERNAL_ASSET_DIR,
            ...segments.filter((s) => s !== ".." && s !== "." && s !== ""),
          )
        : path.join(...segments.slice(lastNodeModules));
    // If rebasing an outside-root `node_modules/<pkg>/...` asset would collide with a
    // different app-local installation of `<pkg>`, relocate the external copy under
    // `node_modules/.adapter-hoisted/` so the app's own package keeps the bare lookup path
    // (same shadowing rule as `stagedRepoPath` for in-repo hoisted packages).
    if (lastNodeModules !== -1 && rebased.startsWith("node_modules" + path.sep)) {
      const rebasedParts = rebased.split(path.sep);
      if (rebasedParts[1] !== ".pnpm") {
        const pkgLen = rebasedParts[1]?.startsWith("@") ? 3 : 2;
        if (rebasedParts.length >= pkgLen) {
          const packagePath = rebasedParts.slice(0, pkgLen).join(path.sep);
          const localPkg = path.join(normalizedProjectDir, packagePath);
          if (existsSync(localPkg)) {
            const realLocal = (() => {
              try {
                return realpathSync(localPkg);
              } catch {
                return localPkg;
              }
            })();
            const realAbs = (() => {
              try {
                return realpathSync(abs);
              } catch {
                return abs;
              }
            })();
            if (!isPathWithin(realLocal, realAbs)) {
              rebased = path.join("node_modules", ".adapter-hoisted", rebased);
            }
          }
        }
      }
    }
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
    options?: StageFileOptions,
  ): Promise<void> {
    const absSource = path.isAbsolute(sourcePath)
      ? sourcePath
      : path.resolve(projectDir, sourcePath);

    const stageDir = path.resolve(
      stageDirOverride ??
        (isShared
          ? path.join(projectDir, OUTPUT_DIR(), "shared-context")
          : path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context")),
    );

    // path.join normalizes, so `..` segments are resolved here — assert containment on the
    // RESULT (a `../`-keyed asset throws rather than escaping).
    const absDest = path.join(stageDir, destRelativePath);
    assertStagedWithin(stageDir, absDest, destRelativePath);

    if (this.stagedPaths.has(absDest)) return;

    // Next 16.5+ synthetic symlinks (`<distDir>/adapter/synthetic_symlinks/<name>`) carry a
    // relative link target computed for the STAGED destination (e.g.
    // `../../next_additional_roots/@pkg/...`), so they are intentionally dangling on the build
    // host. Inspect via lstat BEFORE existsSync and recreate the relative symlink in-context
    // after verifying it stays strictly inside `stageDir` and never targets `.k8s-adapter/`.
    if (await this.isInsideSyntheticSymlinksDir(projectDir, absSource)) {
      const linkStat = await lstat(absSource).catch(() => null);
      if (linkStat?.isSymbolicLink()) {
        const linkTarget = await readlink(absSource);
        if (!linkTarget || linkTarget.includes("\0") || path.isAbsolute(linkTarget)) {
          throw new Error(
            `[adapter-k8s] Refusing to stage synthetic symlink "${absSource}": link target ` +
              `${JSON.stringify(linkTarget)} must be a non-empty relative path.`,
          );
        }
        const resolvedLinkDest = path.resolve(path.dirname(absDest), linkTarget);
        assertStagedWithin(stageDir, resolvedLinkDest, linkTarget);
        if (resolvedLinkDest === stageDir) {
          throw new Error(
            `[adapter-k8s] Refusing to stage synthetic symlink "${absSource}": link target ` +
              `${JSON.stringify(linkTarget)} resolves to the build context root rather than a ` +
              `contained path inside ${stageDir}.`,
          );
        }
        const hasBlockedSegment = (candidate: string) =>
          candidate.split(/[/\\]/).some((segment) => segment.toLowerCase() === ".k8s-adapter");
        const relTargetInStage = path.relative(stageDir, resolvedLinkDest);
        if (hasBlockedSegment(linkTarget) || hasBlockedSegment(relTargetInStage)) {
          throw new Error(
            `[adapter-k8s] Refusing to stage synthetic symlink "${absSource}" targeting ` +
              `operator state path ${JSON.stringify(linkTarget)}.`,
          );
        }
        try {
          await mkdir(path.dirname(absDest), { recursive: true });
          await rm(absDest, { recursive: true, force: true });
          await symlink(linkTarget, absDest);
          this.stagedPaths.add(absDest);
        } catch (err) {
          this.stagingFailures.push({
            source: sourcePath,
            dest: destRelativePath,
            message: (err as Error).message,
          });
        }
        return;
      }
    }

    if (!existsSync(absSource)) return;

    const realSource = await realpath(absSource).catch(() => absSource);
    const { realProjectDir, approvedRoots } = await this.approvedSourceRoots(projectDir);
    // Security containment (CWE-59): verify canonical source stays within approved project/repo
    // roots and never stages `.k8s-adapter/` operator state/secrets. Throws immediately rather
    // than collecting into stagingFailures so provenance violations always fail closed.
    assertCanonicalSourceAllowed(absSource, realSource, realProjectDir, approvedRoots, options);

    // If destination already exists, check if it's the same as source
    if (existsSync(absDest)) {
      const realDest = await realpath(absDest).catch(() => absDest);
      if (realSource === realDest) return;
    }

    // Final guard: ensure dest is not inside source (prevents ERR_FS_CP_EINVAL)
    if (absDest.startsWith(realSource + path.sep) || absDest === realSource) {
      return;
    }

    const sourceStat = statSync(realSource);
    if (sourceStat.isDirectory()) {
      // Validate every nested entry & symlink target BEFORE `cp(..., { dereference: true })` runs.
      await assertSafeDirectoryTree(
        realSource,
        realSource,
        realProjectDir,
        approvedRoots,
        options?.allowAdapterCacheHandler ?? false,
      );
    }

    try {
      await mkdir(path.dirname(absDest), { recursive: true });

      if (sourceStat.isDirectory()) {
        // dereference: true is required to pull in symlinked node_modules content
        await cp(realSource, absDest, {
          recursive: true,
          dereference: true,
          mode: constants.COPYFILE_FICLONE,
        });
      } else {
        await copyFile(realSource, absDest, constants.COPYFILE_FICLONE);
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
        await this.stageFile(projectDir, absAsset, relDest, poolName, isShared, stageDirOverride, {
          allowAdapterCacheHandler: true,
        });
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

// Flattening the app and repo roots into one context can collapse two different
// installations. Keep the app's package on the bare lookup path and move the
// shadowed repo package (including its nested dependencies) as a unit. NFT and
// Turbopack must agree here, otherwise a partial trace can seed the wrong version.
export function stagedRepoPath(rel: string, projectDir: string, repoRoot: string): string {
  if (projectDir === repoRoot || !rel.startsWith("node_modules" + path.sep)) return rel;
  const parts = rel.split(path.sep);
  if (parts[1] === ".pnpm") return rel;
  const packagePath = parts.slice(0, parts[1]?.startsWith("@") ? 3 : 2).join(path.sep);
  const local = path.join(projectDir, packagePath);
  const hoisted = path.join(repoRoot, packagePath);
  if (existsSync(local) && existsSync(hoisted) && realpathSync(local) !== realpathSync(hoisted)) {
    return path.join("node_modules", ".adapter-hoisted", rel);
  }
  return rel;
}
