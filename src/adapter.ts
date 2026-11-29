// src/adapter.ts
import { writeFile, mkdir, copyFile, cp, rm, realpath, readdir } from "node:fs/promises";
import { constants, existsSync, statSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { NextAdapter, K8sAdapterConfig, BuildCompleteContext } from "./types.js";
import { genericConfigOf, gkeConfigOf, providerGatewayHosts } from "./types.js";
import { resolveProvider } from "./providers/index.js";
import { compileTarget } from "./target/index.js";
import { resolveConfiguredTarget } from "./target/legacy.js";
import { fingerprintCompositionPlan } from "./composition-plan/index.js";
import { assertSupportedNextVersion } from "./next-runtime/version.js";
import { stateFileName } from "./cli/infrastructure-validation.js";
import { targetPlatform, type TargetPlatform } from "./target-platform.js";
import { classifyIntoPools } from "./classify.js";
import { buildRoutingManifest } from "./manifest.js";
import { generateHelmChart, SECRET_CHART_FILES } from "./emit/helm.js";
import {
  assertProbePathsUnowned,
  assertSafeBuildId,
  findBuildIdNameCollision,
  findEmittedNameCollision,
} from "./emit/templates/utils.js";
import { renderRetentionInventory } from "./emit/templates/retention.js";
import { generateBuildMetadata } from "./emit/metadata.js";
import { buildStaticManifest } from "./emit/static-assets.js";
import { collectPublicPathnames } from "./pool-server/public-files.js";
import { generateCelExpression } from "./cel.js";
import { generateExtensionChain, determineFailureMode } from "./extension-chain.js";
import {
  OUTPUT_DIR,
  adapterBundlePath,
  assertDockerTagSafeBuildId,
  createAdapterConfigLoader,
  deriveReleaseName,
  effectiveBuildId,
  normalizeDeploymentHost,
  readJsonFile,
  readValidatedBuildInfrastructure,
  writeOutputFile,
} from "./build/config-loader.js";
import { deriveInternalSecret, ensureStateDirGitignored } from "./build/secrets.js";
import {
  SHARP_RUNTIME_PACKAGES,
  resolveAndCopyExternals,
  resolveSharpDepDir,
  stageExternalsDependenciesWith,
  stageNextRuntimeDependenciesWith,
  stageSharpRuntimePackagesWith,
} from "./build/dep-staging.js";
import {
  finalizeRuntimeContexts,
  stagePoolContexts,
  stageRoutingServiceContext,
} from "./build/contexts.js";

export {
  SHARP_RUNTIME_PACKAGES,
  deriveInternalSecret,
  effectiveBuildId,
  ensureStateDirGitignored,
  resolveAndCopyExternals,
  resolveSharpDepDir,
};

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
const EXTERNAL_ASSET_DIR = ".adapter-k8s-external";
const rebasedAssetWarnings = new Set<string>();

function escapesContext(relPath: string): boolean {
  const normalized = path.normalize(relPath);
  return (
    path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(".." + path.sep)
  );
}

export function assetDestPath(
  projectDir: string,
  repoRootRelativeKey: string,
  absAsset: string,
): string {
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
  if (!rebasedAssetWarnings.has(repoRootRelativeKey)) {
    rebasedAssetWarnings.add(repoRootRelativeKey);
    console.warn(
      `[adapter-k8s] Traced asset "${repoRootRelativeKey}" resolves ABOVE the tracing root ` +
        `(${absAsset}) — staging it as "${rebased}" so it stays inside the Docker build ` +
        `context. Runtime resolution is not guaranteed for such assets: prefer hoisting the ` +
        `dependency into the app's node_modules, or widen outputFileTracingRoot.`,
    );
  }
  return rebased;
}

// Track staged paths per build to avoid redundant work and loops
export const stagedPaths = new Set<string>();

// N50 (review, Medium): copy failures used to be swallowed as a `console.warn` buried in
// `next build` output — an EACCES/ENOSPC mid-copy shipped an image missing a page handler
// with an exit code of 0. Failures are collected here and thrown as a group at the end of
// onBuildComplete, so the build fails with the full list instead of one line per file.
export const stagingFailures: Array<{ source: string; dest: string; message: string }> = [];

export function assertNoStagingFailures(): void {
  if (stagingFailures.length === 0) return;
  const details = stagingFailures
    .map(({ source, dest, message }) => `  - ${source} -> ${dest}: ${message}`)
    .join("\n");
  const count = stagingFailures.length;
  stagingFailures.length = 0;
  throw new Error(
    `[adapter-k8s] ${count} file(s) could not be staged into the Docker build context(s). ` +
      `The emitted image would be missing them at runtime (module-not-found / 404 per route), ` +
      `so the build fails here instead:\n${details}`,
  );
}

// The staged destination must stay inside the build context. See the N50 note on
// assetDestPath: without this assertion a `../`-prefixed traced-asset key either put the
// file outside `context/` (silently absent from the image) or overwrote repo files.
function assertStagedWithin(stageDir: string, absDest: string, destRelativePath: string) {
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

function isReservedContextDest(relDest: string): boolean {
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

export async function stageFile(
  projectDir: string,
  sourcePath: string,
  destRelativePath: string,
  poolName: string,
  isShared: boolean = false,
  stageDirOverride?: string,
): Promise<void> {
  const absSource = path.isAbsolute(sourcePath) ? sourcePath : path.resolve(projectDir, sourcePath);

  const stageDir =
    stageDirOverride ??
    (isShared
      ? path.join(projectDir, OUTPUT_DIR(), "shared-context")
      : path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"));

  // path.join normalizes, so `..` segments are resolved here — assert containment on the
  // RESULT (a `../`-keyed asset throws rather than escaping).
  const absDest = path.join(stageDir, destRelativePath);
  assertStagedWithin(stageDir, absDest, destRelativePath);

  if (stagedPaths.has(absDest)) return;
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
    stagedPaths.add(absDest);
  } catch (err) {
    stagingFailures.push({
      source: sourcePath,
      dest: destRelativePath,
      message: (err as Error).message,
    });
  }
}

export async function stageExternalsDependencies(
  projectDir: string,
  externalsDir: string,
  poolName: string,
  isShared: boolean = false,
  stageDirOverride?: string,
): Promise<{ staged: string[]; unresolved: string[] }> {
  return stageExternalsDependenciesWith(
    stageFile,
    projectDir,
    externalsDir,
    poolName,
    isShared,
    stageDirOverride,
  );
}

export async function stageNextRuntimeDependencies(
  projectDir: string,
  poolName: string,
  isShared: boolean = false,
  resolveDep?: (dep: string, projectDir: string) => string | undefined,
  options?: { stageDir?: string },
): Promise<{ staged: string[]; unresolved: string[] }> {
  return stageNextRuntimeDependenciesWith(
    stageFile,
    projectDir,
    poolName,
    isShared,
    resolveDep,
    options,
  );
}

export async function stageSharpRuntimePackages(
  projectDir: string,
  poolName: string,
  resolveDep: (dep: string, projectDir: string) => string | undefined = resolveSharpDepDir,
  isShared: boolean = false,
  platform: TargetPlatform = targetPlatform(),
): Promise<{ staged: boolean; sharpVersion?: string }> {
  return stageSharpRuntimePackagesWith(
    stageFile,
    projectDir,
    poolName,
    resolveDep,
    isShared,
    platform,
  );
}

export function createK8sAdapter(userConfig?: K8sAdapterConfig): NextAdapter {
  const configLoader = createAdapterConfigLoader(userConfig);
  const ensureConfig = (projectDir: string): Promise<K8sAdapterConfig> =>
    configLoader.ensureConfig(projectDir);

  const adapter: NextAdapter = {
    name: "k8s",

    async modifyConfig(nextConfig, ctx) {
      if (ctx.nextVersion !== undefined) {
        assertSupportedNextVersion(ctx.nextVersion, "Next.js build configuration");
      }
      // Next can invoke `next build apps/site` from a workspace root. The adapter contract's
      // projectDir is the application root; cwd belongs to the caller and may be another package.
      // The fallback keeps direct unit harnesses written against the early canary API working.
      const projectDir = path.resolve(ctx.projectDir ?? process.cwd());
      const cfg = await ensureConfig(projectDir);

      // N14: `deploymentId` (Next's skew protection) makes Next return a CONSTANT build id
      // — literally `build-TfctsWXpff2fKS` for every build, forever (see getBuildId in
      // next/src/build/index.ts: with skew protection the deployment-id header identifies
      // the version instead). This adapter keys blue/green on the build id: Deployment /
      // Service / HPA / HealthCheckPolicy names, the routing-manifest snapshot, the
      // adapter-k8s.dev/build-id label, and the CDN cutover cache-tag. A constant build id
      // makes consecutive deploys share every one of those names, so a "new" build would
      // adopt the serving Deployment mid-cutover instead of standing up beside it. The
      // composed-name collision guard in onBuildComplete would abort the deploy anyway;
      // fail here instead, at the point where the cause is visible and fixable.
      // WARN, don't throw: a build is not a deploy. The Next.js e2e deploy harness sets
      // NEXT_DEPLOYMENT_ID (→ config.deploymentId) on purpose to exercise `?dpl=` asset
      // versioning, and it never runs `adapter-k8s deploy` — it drives the pool server
      // directly, where a constant build id is harmless. The hazard is real only at CUTOVER,
      // so `adapter-k8s deploy` refuses it there (see the build-id collision guard in
      // src/cli/deploy.ts, which aborts on identical composed names).
      if ((nextConfig as { deploymentId?: string }).deploymentId) {
        console.log(
          "[adapter-k8s] next.config `deploymentId` detected. Next pins its BUILD_ID to a " +
            "constant in this mode, so the adapter derives its blue/green identity (resource " +
            "names, image tags, cache-tags, the Valkey namespace) from the deploymentId " +
            "instead — which therefore MUST be unique per deploy, exactly as skew " +
            "protection already requires.",
        );
      }

      type MutableNextConfig = Omit<typeof nextConfig, "output"> & {
        output?: typeof nextConfig.output;
      };
      const modified: MutableNextConfig = {
        ...nextConfig,
        // Response compression belongs in the proxy, outside the Node runtime.
        // Override the app's value through the deployment adapter hook too.
        compress: false,
        ...(cfg.retention?.enabled && !nextConfig.deploymentId
          ? { deploymentId: `b${Date.now().toString(36)}${randomBytes(6).toString("hex")}` }
          : {}),
        // Set turbopack root to the project directory to avoid workspace detection issues
        // when the adapter is loaded from outside the project tree (e.g., e2e tests)
        turbopack: {
          ...nextConfig.turbopack,
          root: nextConfig.turbopack?.root ?? projectDir,
        },
        // Generate K8s-friendly build ids: `b` + base36 timestamp + base36 random, i.e.
        // lowercase alphanumeric only — safe as a Docker tag, a DNS-1123 name fragment, and
        // a label value.
        //
        // N50 (review #22): this used to be `nextConfig.generateBuildId ?? (() => …)`, which
        // NEVER fell through. Next's *default* config value for `generateBuildId` is a
        // FUNCTION — `generateBuildId: () => null` (next/src/server/config-shared.ts) — so
        // `??` always took the user branch, Next's `generateBuildId(fn, nanoid)` saw the
        // null, and the build id was a raw 21-char nanoid. Proof: the committed fixture
        // output carries `buildId: z84KgootQN1WpGZR3aUBj`, and no fixture sets
        // generateBuildId. nanoid's alphabet includes `A-Z`, `_` and `-`, and this id is the
        // DOCKER IMAGE TAG: a tag must match `[\w][\w.-]*`, so roughly 1 build in 64 (2 of
        // nanoid's 64 alphabet symbols) started with `-` and failed `docker build` with
        // "invalid reference format" AFTER the whole build. Test the type, call the user's
        // function, and fall back to our generator when it declines (returns null/undefined,
        // which is precisely what the default does).
        generateBuildId: async () => {
          const userGenerate = nextConfig.generateBuildId;
          if (typeof userGenerate === "function") {
            const userId = await userGenerate();
            if (typeof userId === "string" && userId.length > 0) return userId;
          }
          const timestamp = Date.now().toString(36);
          const random = randomBytes(4).toString("hex");
          return `b${timestamp}${random}`;
        },
      };

      // A deployment adapter and Next's standalone server are two competing packagers for the
      // same build. This adapter traces each route into pool-specific Docker contexts and never
      // consumes `.next/standalone`; keeping the flag only asks Next to run its standalone
      // finalizer after `onBuildComplete`. Next 16.3 can then fail looking for root trace files it
      // deliberately omits when an adapter is active. Normalize the redundant setting here so
      // existing self-hosting configs work when the adapter is enabled conditionally.
      if (nextConfig.output === "standalone") {
        delete modified.output;
        console.warn(
          '[adapter-k8s] Ignoring next.config output: "standalone": adapter-k8s emits its own ' +
            "traced, adapter-owned Docker contexts and Kubernetes runtime.",
        );
      } else if (nextConfig.output === "export") {
        // Per the adapter API, static export reports only staticFiles. There are no App/Pages
        // entrypoints for the pool server to invoke, so accepting this would generate an empty
        // runtime deployment that looks healthy but cannot serve the application.
        throw new Error(
          '[adapter-k8s] next.config output: "export" emits static files only and cannot be ' +
            'deployed as an adapter-k8s Kubernetes runtime. Remove output: "export", or deploy ' +
            "the exported directory as a static site without this adapter.",
        );
      }

      // Opt into immutable static assets (Turbopack-only). Next then content-addresses immutable
      // assets and drops the `?dpl` skew token from their URLs (mutable assets like service workers
      // keep it), and the adapter serves them per Next's own header policy (see static-asset-headers).
      // Respect an explicit user opt-out.
      //
      // DELIBERATELY FORWARD-LOOKING, and a silent no-op below Next 16.3.
      // `supportsImmutableAssets` is the 16.3 adapter capability. Next temporarily mirrors the
      // deprecated experimental spelling for compatibility, but adapters should return the
      // top-level field consumed by build-complete and runtime configuration. The 16.2 equivalent,
      // `experimental.immutableAssetToken`, SUPPLIES a `?dpl=` token — the inverse intent — so do
      // not backport to it:
      //   * on 16.3 this is correct (content-addressed assets, `?dpl=` suppressed);
      //   * on 16.2 Next ignores the unknown key without warning and emits no
      //     `/_next/static/immutable/` directory — harmless, because with no `deploymentId`
      //     configured the `?dpl=` suffix is empty there anyway (build/define-env.js:89);
      //   * setting `immutableAssetToken` on 16.2 would ADD the token we do not want, and would be
      //     dead config the moment 16.3 lands.
      // Do NOT, however, reason from "this adapter enables immutable assets" when explaining 16.2
      // behaviour — below 16.3 it enables nothing. What actually versions asset URLs on both is
      // Turbopack's content-derived chunk naming (measured: a one-line client-component change moved
      // `07-7zvnown312.js` → `3v9mo0_pueesb.js`), which is also why no `?dpl=` token is needed.
      // See docs/superpowers/specs/2026-07-26-phase7-skew-protection.md (version-support policy).
      // ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS=1 forces it off — used to A/B whether the immutable
      // asset split regresses client bootstrap (asset URLs move under /_next/static/immutable/).
      const immutableAssetsDisabled = process.env.ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS === "1";
      modified.supportsImmutableAssets = immutableAssetsDisabled
        ? false
        : (nextConfig.supportsImmutableAssets ?? true);

      // Turbopack's production filesystem cache is still opt-in in Next 16. The adapter runs
      // after Next has loaded next.config but before compilation, so this is the only adapter
      // hook that can avoid repeating unchanged compilation work across builds. The cache lives
      // under <distDir>/cache; local builds reuse it naturally, while ephemeral CI runners must
      // restore that directory before `next build` (see docs/ci-cd.md). It does NOT reuse static
      // generation output: generateStaticParams/prerendering still run according to Next's own
      // build semantics.
      //
      // Keep an explicit app choice authoritative. This matters while the Next feature remains
      // experimental: an app that encounters an upstream cache invalidation bug must be able to
      // turn it off without replacing the adapter.
      //
      // A3-F3: "without replacing the adapter" was still "with a next.config edit", i.e. a code
      // change, a review and a rebuild — which is not what an incident has time for, and not how
      // you A/B whether the cache is the thing producing a stale bundle. ADAPTER_K8S_DISABLE_
      // TURBOPACK_BUILD_CACHE=1 forces it off exactly like ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS=1
      // does for the immutable-asset split above: the env var wins over an explicit `true` in
      // next.config as well as over this default, because the operator holding the incident is
      // the one who needs the last word (and an app that has pinned `true` is precisely the app
      // that cannot disable it any other way without a code change).
      {
        const userBuildCache = (
          nextConfig.experimental as { turbopackFileSystemCacheForBuild?: boolean } | undefined
        )?.turbopackFileSystemCacheForBuild;
        const disabled = process.env.ADAPTER_K8S_DISABLE_TURBOPACK_BUILD_CACHE === "1";
        modified.experimental = {
          ...modified.experimental,
          turbopackFileSystemCacheForBuild: disabled ? false : (userBuildCache ?? true),
        };
      }

      // Local build profile: cap workers and memory for constrained environments
      // (e2e tests, local emulation). Set ADAPTER_K8S_BUILD_CPUS to activate.
      const buildCpus = parseInt(process.env.ADAPTER_K8S_BUILD_CPUS ?? "", 10);
      if (buildCpus > 0) {
        modified.experimental = {
          ...modified.experimental,
          cpus: buildCpus,
          memoryBasedWorkersCount: false,
          parallelServerCompiles: false,
          parallelServerBuildTraces: false,
          webpackBuildWorker: false,
        };
      }

      // Server Action origin trust (survey Tier 1 #1 — plans/lessons-from-sibling-adapters.md).
      // Next's Server Action CSRF check compares the request Origin against the host Next
      // believes it serves; behind Envoy + Cloud CDN the pool sees the pod/service host, so
      // browser POSTs from the public hostname 403 in production while passing in emulate.
      // trustHostHeader additionally makes Pages `res.revalidate()` and absolute-URL derivation
      // trust x-forwarded-host (both reference adapters set it; aws adapter.ts:164-197).
      // Unlike aws there is no first-deploy chicken-and-egg: the gateway config already declares
      // the public hostnames. ADAPTER_K8S_DEPLOYMENT_HOST covers hosts in front of the gateway
      // (a CDN domain, a tunnel) without a config edit.
      {
        const allowedOrigins = new Set<string>(
          nextConfig.experimental?.serverActions?.allowedOrigins ?? [],
        );
        // Server Actions compare Origin vs Host, and every provider serves the app on its
        // gateway hosts — so this is provider-independent, not a GKE detail.
        for (const host of providerGatewayHosts(cfg)) {
          const normalized = normalizeDeploymentHost(host.hostname);
          if (normalized) allowedOrigins.add(normalized);
        }
        const envHost = normalizeDeploymentHost(process.env.ADAPTER_K8S_DEPLOYMENT_HOST);
        if (envHost) allowedOrigins.add(envHost);
        const existingServerActions = nextConfig.experimental?.serverActions ?? {};
        // Deliberately NOT experimental.trustHostHeader, though the aws reference adapter sets
        // it: it is baked into the build via define-env.ts, so its blast radius is the whole
        // compiled output. The res.revalidate() invariant it exists for is already satisfied
        // by the pool's requestMeta.revalidate channel, and the full upstream suite passes
        // 3,342/0 without it (2026-07-28). Absent a measured need, a build-wide define stays
        // out; if it is ever reconsidered, land it alone and re-run the full suite.
        modified.experimental = {
          ...modified.experimental,
          ...(allowedOrigins.size > 0
            ? {
                serverActions: {
                  ...existingServerActions,
                  allowedOrigins: [...allowedOrigins],
                },
              }
            : undefined),
        };
      }

      // Register the Valkey-backed incremental cache handler when the cache is enabled. The
      // bundled module (shipped in the adapter's dist) is copied to a build-surviving path and set
      // as `next.config.cacheHandler`. It falls back to Next's file-system cache when VALKEY_URL is
      // absent — so it is inert during `next build` and local runs, and only backs the incremental
      // cache (PPR shells + ISR pages) with Valkey at runtime in the pool, where VALKEY_URL +
      // NEXT_BUILD_ID are injected. Sharing this store is what makes those revalidate cross-replica.
      // No edge-middleware skip anymore: the bundled handler is now edge-COMPILE-safe (every
      // node builtin loads via process.getBuiltinModule — no static specifier for Turbopack
      // to refuse in the Edge Runtime compilation; see resp-client.ts / stream-codec.ts).
      // The skip silently cost edge-middleware apps ALL cross-replica ISR/PPR materialization
      // (Phase-0 measured: sub-shell-generation-middleware wrote ZERO Valkey entries and
      // served MISS forever).
      if (cfg.cache?.enabled) {
        // Respect an application-provided cacheHandler rather than silently overwriting it — the two
        // are mutually exclusive (a custom handler owns the incremental cache, so the adapter's
        // shared store can't also own it). Warn and keep theirs; the V2 `use cache` handler still
        // registers at runtime, but cross-replica ISR/PPR-shell sharing needs the adapter's handler.
        const existingHandler = modified.cacheHandler ?? nextConfig.cacheHandler;
        if (existingHandler) {
          console.warn(
            "[adapter-k8s] cache.enabled but next.config already sets `cacheHandler` — keeping " +
              "yours and skipping the adapter's shared incremental cache. Remove your cacheHandler " +
              "for cross-replica ISR / PPR-shell revalidation, or set cache.enabled=false to silence.",
          );
        } else {
          // N50 (review #29): `if (existsSync(src))` silently skipped registration when the
          // bundle was missing, which dropped cross-replica ISR/PPR-shell revalidation with
          // no log line while build-metadata still advertised the cache. adapterBundlePath
          // throws with the path and the fix.
          const src = adapterBundlePath("cache-handler.cjs");
          const destDir = path.join(projectDir, ".k8s-adapter");
          await mkdir(destDir, { recursive: true });
          const dest = path.join(destDir, "cache-handler.cjs");
          await copyFile(src, dest, constants.COPYFILE_FICLONE);
          modified.cacheHandler = dest;
          // Next keeps a per-process in-memory LRU IN FRONT of any custom cacheHandler
          // (cacheMaxMemorySize, 50MB default). With replicas that layer is incoherent by
          // construction: its tag manifest is process-local, so a `revalidateTag` performed
          // on any OTHER pod — or in an EDGE sandbox even on the SAME pod, which has its own
          // module graph — never invalidates it, and the entry serves as fresh for its whole
          // revalidate window. MEASURED on GKE (2026-07-30): upstream app-static's
          // "revalidate tag correctly with edge route handler" pinned a tagged fetch entry
          // for 360s; the value was in NO Valkey key (39 scanned) — pure memory-layer serve —
          // and the harness's keep-alive connection pinned every iteration to the same pod.
          // The upstream suite only passes the node variant because keep-alive pins it to the
          // pod that healed itself. Zero disables the layer so the shared handler — whose tag
          // logic reads the SHARED manifest — is authoritative on every read. In-VPC Valkey
          // RTT is ~1ms; correctness across replicas is the entire point of the shared cache.
          modified.cacheMaxMemorySize = 0;
          // The handler's bundled Redis client uses only `node:net`/`node:tls` (loaded lazily),
          // which Next externalizes automatically — so there's no third-party package to mark
          // external or stage into the pool container.
        }
      }

      // SAFETY: Next's normalized config type marks `output` required even though the runtime
      // contract treats an absent value as the default server output. Clearing `standalone` is
      // intentional because the adapter owns packaging; every other field retains its input type.
      return modified as typeof nextConfig;
    },

    async onBuildComplete(ctx: BuildCompleteContext) {
      const {
        routing,
        outputs,
        projectDir: rawProjectDir,
        config: nextConfig,
        buildId: ctxBuildId,
        nextVersion,
      } = ctx;
      const projectDir = path.resolve(rawProjectDir);
      // Runtime startup repeats this check as a skew/tamper defense, but an unsupported build
      // must fail before the adapter emits or stages any deployment artifact.
      assertSupportedNextVersion(nextVersion, "Next.js build output");
      const deploymentId = (nextConfig as { deploymentId?: string }).deploymentId;
      // Substitute Next's pinned deploymentId-mode constant with a unique id — see
      // effectiveBuildId. Everything below (resource names, image tags, Valkey namespace,
      // NEXT_BUILD_ID env) flows from this one variable.
      const buildId = effectiveBuildId(ctxBuildId, deploymentId);
      // Resolve once for the whole artifact. Sharp staging, Docker builds, digest selection,
      // and pod scheduling must all describe the same platform; reading the env independently
      // at deploy time allowed an arm64 image to carry amd64 native bindings.
      const imageTargetPlatform = targetPlatform();
      const repoRoot = path.resolve((ctx as { repoRoot?: string }).repoRoot ?? projectDir);
      // N50 (review #33): `.next` was hardcoded at every staging site, and each site was
      // guarded by `existsSync`, so a custom `distDir` staged NOTHING (no Turbopack chunks,
      // no `.next/node_modules` externals) and the pool image could not load a single
      // handler — silently, with a green build. Everything below uses ctx.distDir.
      // `distDirRel` is the project-relative form: it is the path INSIDE the image, because
      // handler filePaths are staged as `path.relative(projectDir, …)`.
      const distDir = path.resolve(projectDir, (ctx as { distDir?: string }).distDir ?? ".next");
      const distDirRel = path.relative(projectDir, distDir);
      // S20 (SECURITY). Every staging destination below is built as
      // `<stageDir>/${distDirRel}`, and `path.relative` happily returns `../…` for a
      // next.config `distDir` outside the project (e.g. "../build"). The shared-image `cp`
      // and the routing-service copies do NOT go through assertStagedWithin, so such a
      // destination resolves OUTSIDE the Docker build context: the copy succeeds, the image
      // silently ships without the build output, and — worse — the external-resolution path
      // does a recursive `rm(dest)` before copying, so the recursive delete lands outside the
      // tree too. Reject at the source, where the message can name the config that caused it.
      if (distDirRel === "" || distDirRel.startsWith("..") || path.isAbsolute(distDirRel)) {
        throw new Error(
          `[adapter-k8s] next.config \`distDir\` must resolve to a child directory INSIDE the ` +
            `project directory. A project-root distDir would recursively copy the project into ` +
            `its own .k8s-adapter output. ` +
            `Got ${JSON.stringify(distDir)}, which is ${JSON.stringify(distDirRel)} relative to ` +
            `${projectDir}. Staging paths are built from that relative form, so an external ` +
            `distDir would place (and recursively delete) files outside the Docker build ` +
            `context and ship an image with no build output.`,
        );
      }

      // The finalized build id (Next's default or a custom `generateBuildId()` — commonly
      // a git ref in CI) flows into helm `--set` values, K8s resource names/labels, image
      // tags, and chart YAML. Validate it here, at the source, so an unsafe id fails the
      // build with a clear message instead of injecting into any of those sinks.
      assertSafeBuildId(buildId);
      // …and the tighter Docker-tag charset (see assertDockerTagSafeBuildId): BUILD_ID_RE
      // accepts a leading "." or "-", which `docker build -t` rejects after a full build.
      assertDockerTagSafeBuildId(buildId);

      // Staging bookkeeping is module-level (exported for tests) — reset both at the START
      // of the build so a previous run in the same process cannot leak state or failures.
      stagedPaths.clear();
      stagingFailures.length = 0;

      // Config and release name are needed by the collision guard below (and the
      // rest of the build); resolve them before any artifact is touched.
      const cfg = await ensureConfig(projectDir);
      const releaseName = deriveReleaseName(projectDir);

      // This build is about to mint secret material under .k8s-adapter/ (the HMAC key and
      // the rendered internal-secret.yaml) — make sure the directory can never be committed
      // even when `init` has not run yet (the GitOps two-PR flow builds first).
      ensureStateDirGitignored(projectDir);

      // Blue/green requires the new and current builds to have DISTINCT sanitized K8s
      // names: resource names, pod labels, and the active-Service selector all derive
      // from `${releaseName}-${poolName}-${buildId}` truncated to 63 chars (59 for the
      // -hpa/-hcp variants). Compare the COMPOSED truncated names — comparing
      // sanitizeK8sName(buildId) alone misses the case where a long release+pool
      // prefix truncates the build id away entirely, making EVERY consecutive deploy
      // collide. The deploy CLI performs the same composed-name check against cluster
      // state; catching it at build time fails before any artifact is emitted.
      // Best-effort read: no state file (first deploy) means no comparison. Only the
      // read/parse sits inside the try — the comparison and its throw are OUTSIDE, so
      // the catch can never swallow the guard's own error (the old shape re-threw by
      // matching a message prefix; a reworded message would have no-op'd the guard).
      let previousBuildId: string | null = null;
      try {
        const stateFile = stateFileName();
        const statePath = path.join(projectDir, ".k8s-adapter", stateFile);
        if (existsSync(statePath)) {
          const state = readJsonFile(statePath, `deploy state (${stateFile})`);
          if (typeof state.buildId === "string") previousBuildId = state.buildId;
        }
      } catch {
        // Unreadable/corrupt state file: ignore — the deploy-side check is authoritative.
      }
      if (previousBuildId !== null) {
        const collision = findBuildIdNameCollision(
          releaseName,
          Object.keys(cfg.pools),
          buildId,
          previousBuildId,
        );
        if (collision !== null) {
          throw new Error(
            `[adapter-k8s] build id sanitizes to the same K8s name as the previous build: ` +
              `"${buildId}" and "${previousBuildId}" both produce the ${collision.kind} name ` +
              `"${collision.name}" after sanitization and 63-char truncation (release ` +
              `"${releaseName}") — blue/green resource names, pod labels, and the ` +
              `active-Service selector would collide. Choose a distinct generateBuildId, ` +
              `or shorten the release/pool names so more of the build id survives.`,
          );
        }
      }

      // N62 (review #25, routing-tier handoff). Cross-pool collision WITHIN this build —
      // independent of any previous build, so it must run even on a FIRST deploy (state.json
      // is absent in CI: init gitignores .k8s-adapter/, so the guard below never ran there).
      // A pool named `<otherPool>-<buildId>` makes the other pool's VERSIONED name equal this
      // pool's STABLE name; helm emits both documents silently and last-writer-wins, so the
      // HTTPRoute backendRef can resolve to the wrong pool's pods and the cutover patch flips
      // the wrong object's selector.
      const selfCollision = findEmittedNameCollision(releaseName, Object.keys(cfg.pools), [
        buildId,
      ]);
      if (selfCollision !== null) {
        throw new Error(
          `[adapter-k8s] pool names collide within build "${buildId}": the ` +
            `${selfCollision.kind} "${selfCollision.name}" would be emitted TWICE for ` +
            `release "${releaseName}". A pool named "<otherPool>-${buildId}" produces the ` +
            `same K8s name as pool "<otherPool>"'s versioned object — as does a ` +
            `release+pool prefix long enough to truncate the build id away entirely. Rename ` +
            `or shorten the pools.`,
        );
      }

      // Invalidate the completion marker FIRST before any destructive output cleanup so a
      // partial delete or mid-build failure can never leave stale build-metadata.json
      // advertising an incomplete chart or stale optional outputs.
      const absOutputDir = path.join(projectDir, OUTPUT_DIR());
      await rm(path.join(absOutputDir, "build-metadata.json"), { force: true });

      const chartDir = path.join(absOutputDir, "chart");
      if (existsSync(chartDir)) await rm(chartDir, { recursive: true, force: true });
      for (const staleFile of [
        "composition-plan.json",
        "extension-chains.json",
        "retained-build-inventory.json",
      ]) {
        await rm(path.join(absOutputDir, staleFile), { force: true });
      }
      if (existsSync(absOutputDir)) {
        for (const entry of await readdir(absOutputDir)) {
          if (entry.startsWith("pool-manifest-") && entry.endsWith(".json")) {
            await rm(path.join(absOutputDir, entry), { force: true });
          }
        }
      }

      // In a monorepo the tracing root (repoRoot) sits above the app dir (projectDir).
      // Traced assets under projectDir are re-based correctly (see assetDestPath), and
      // deps hoisted to repoRoot/node_modules resolve via the upward node_modules walk.
      // Assets that live in a *sibling* workspace package (outside projectDir, e.g.
      // repoRoot/packages/*) are staged at their repoRoot-relative path and may not be
      // reachable by Node's resolution from the app entrypoint — warn so it's not silent.
      if (repoRoot !== projectDir) {
        console.warn(
          `[adapter-k8s] Monorepo detected (repoRoot ${repoRoot} != projectDir ${projectDir}). ` +
            `Traced dependencies in sibling workspace packages may not resolve at runtime; ` +
            `ensure such deps are hoisted or bundled into the app's node_modules.`,
        );
      }

      // Dump raw build context for debugging
      const debugDir = path.join(projectDir, OUTPUT_DIR(), "debug");
      await mkdir(debugDir, { recursive: true });
      await writeFile(
        path.join(debugDir, "build-context.json"),
        JSON.stringify(
          {
            buildId,
            nextVersion,
            targetPlatform: imageTargetPlatform,
            basePath: nextConfig.basePath,
            i18n: nextConfig.i18n,
            routing,
            outputKeys: Object.keys(outputs),
            outputs: Object.fromEntries(
              Object.entries(outputs).map(([k, v]) => {
                if (Array.isArray(v)) {
                  return [
                    k,
                    v.map((item: any) => ({
                      ...item,
                      // Truncate large fields
                      assets: item.assets
                        ? `[${Object.keys(item.assets).length} assets]`
                        : undefined,
                    })),
                  ];
                }
                if (v && typeof v === "object" && "filePath" in v) {
                  return [
                    k,
                    {
                      ...v,
                      assets: v.assets ? `[${Object.keys(v.assets).length} assets]` : undefined,
                    },
                  ];
                }
                return [k, v];
              }),
            ),
          },
          null,
          2,
        ),
      );

      // 1. Classify outputs into pools
      const pools = classifyIntoPools(outputs, cfg);

      // 2. Build routing manifest
      const routingManifest = buildRoutingManifest({
        routing,
        outputs,
        pools,
        // NEXT'S OWN build id, not the adapter's effective one: the manifest's buildId is
        // what normalizes `/_next/data/<id>/…` URLs (@next/routing + pool dispatch), and
        // clients build those URLs from the id Next INLINED — under deploymentId mode that
        // is the pinned constant, while `buildId` above is the substituted unique id used
        // for resource names. Mixing them 404s every pages data route.
        buildId: ctxBuildId,
        basePath: nextConfig.basePath ?? "",
        i18n: nextConfig.i18n ?? null,
        trailingSlash: nextConfig.trailingSlash ?? false,
        caseSensitive:
          (nextConfig.experimental as { caseSensitiveRoutes?: boolean } | undefined)
            ?.caseSensitiveRoutes ?? false,
        requestLogging: nextConfig.logging !== false,
        ...(cfg.externalRewrites ? { externalRewrites: cfg.externalRewrites } : {}),
        nextVersion,
        projectDir,
        distDir,
      });

      // 3. Build static asset manifest
      const staticManifest = buildStaticManifest(outputs, projectDir, nextConfig.basePath ?? "");

      // The platform probe paths must belong to the PLATFORM. The pool server deliberately
      // declines to shadow an app that owns `/healthz` or `/readyz` (server.ts
      // appOwnsProbePath) so such a route is not silently swallowed — but the consequence at
      // runtime is worse than the shadowing it avoids: the kubelet, the Gateway
      // HealthCheckPolicy and the blue/green cutover gate all read those paths as the pod's
      // verdict. A static 200 at `/readyz` promotes a pod whose instrumentation register()
      // threw (exactly the failure /readyz was introduced to catch, invariant 3), and an
      // authenticated or failing app route at the same path keeps a HEALTHY pod permanently
      // unready so the deploy can never cut over. Neither is something an app author would
      // connect to a route they wrote. So refuse it HERE, at build time, with a message that
      // says what to do — the same "loud build failure over silent surprise" posture as the
      // emitted-name collision guard above and assertCacheKeyClassification.
      assertProbePathsUnowned({
        pathnames: routingManifest.pathnames ?? [],
        staticPathnames: staticManifest.map((a) => a.pathname),
        publicPathnames: collectPublicPathnames(projectDir),
        basePath: nextConfig.basePath ?? "",
      });

      // 4. Generate Helm chart
      // releaseName was derived up top (deriveReleaseName — infrastructure.json with a
      // capped basename fallback); infrastructure.json also carries namespace/registry/
      // project values consumed below.
      const { infra, namespace, imageRegistry } = readValidatedBuildInfrastructure(projectDir);

      // Phase 2 artifacts (Route Extension) — computed before Helm chart so extensionChain is available
      const celExpression = generateCelExpression({
        outputs,
        dynamicRoutes: routing.dynamicRoutes,
        // request.path at the LB includes the basePath — the CEL must too.
        basePath: nextConfig.basePath ?? "",
        poolCount: pools.size,
        // N40: Next never enumerates `public/` as an adapter output, so the CEL's per-file
        // exclusion loop saw NOTHING to exclude — MEASURED on fixtures/main (whose matcher
        // explicitly carves out cdn-probe.txt and header-priority.txt), the emitted
        // expression was `!(request.path.startsWith('/_next/static/'))`, zero per-file
        // exclusions. `collectPublicPathnames` is the same enumeration the static-asset
        // manifest and the pool's pathname set already use, and it is already imported here.
      });

      const failureModeAllow = determineFailureMode(outputs, cfg.routingService?.failureMode);

      const gkeProvider = gkeConfigOf(cfg);

      const configuredDefaultPool = cfg.defaultPool ?? [...pools.keys()][0]!;
      const resolvedTarget = resolveConfiguredTarget(cfg);
      const compiledTarget =
        resolvedTarget.source === "target"
          ? compileTarget(resolvedTarget.definition, {
              releaseName,
              namespace,
              buildId,
              imageRegistry,
              pools: [...pools.keys()],
              defaultPool: configuredDefaultPool,
              failurePolicy: failureModeAllow ? "open" : "closed",
              ...(cfg.routingService?.requestTimeoutMs !== undefined
                ? { routingRequestTimeoutMs: cfg.routingService.requestTimeoutMs }
                : {}),
              cache: !cfg.cache?.enabled
                ? "none"
                : cfg.cache.url
                  ? "external"
                  : {
                      kind: "managed",
                      ...(cfg.cache.memorystore?.region
                        ? { region: cfg.cache.memorystore.region }
                        : {}),
                      sizeGb: cfg.cache.memorystore?.sizeGb ?? 1,
                      tier: cfg.cache.memorystore?.tier ?? "BASIC",
                      auth: cfg.cache.memorystore?.auth ?? true,
                    },
              infrastructure: {
                ...(infra.projectId ? { projectId: infra.projectId } : {}),
                ...(infra.region ? { region: infra.region } : {}),
              },
            })
          : undefined;

      // The GXLB traffic extension can only be described (and registered) once init has
      // written projectId + region: the chain's `service` field is
      // `projects/<projectId>/global/backendServices/<release>-routing-service`, and the
      // update Job needs the region. N50 (review, Medium): this used to render
      // `projectId: infra.projectId ?? ""` — producing `projects//global/backendServices/…`
      // — while helm.ts silently omitted the registration Job for the same missing values,
      // so the chart installed the ext_proc tier and NOTHING ever attached it to the load
      // balancer (the edge kept the previous build's chain) with a green deploy. Emit the
      // chain only when it can actually be registered, and say so loudly when it cannot.
      const routingRegistration = compiledTarget?.plan.operations.routing.registration;
      const needsGkeRegistration = compiledTarget
        ? routingRegistration?.kind === "gcp-traffic-extension-v1"
        : Boolean(gkeProvider);
      const registrationProjectId =
        routingRegistration?.kind === "gcp-traffic-extension-v1"
          ? routingRegistration.projectId
          : infra.projectId;
      const canRegisterExtension = needsGkeRegistration && !!registrationProjectId;
      const extensionChain = canRegisterExtension
        ? generateExtensionChain({
            celExpression,
            releaseName,
            namespace,
            projectId: registrationProjectId!,
            // Only the defaults reserve transport headroom. Preserve operator-selected
            // callout timeouts and the existing derivation for explicit handler budgets.
            timeout: gkeProvider?.serviceExtensions?.routeExtension?.timeout
              ? `${gkeProvider.serviceExtensions.routeExtension.timeout}s`
              : cfg.routingService?.requestTimeoutMs === undefined
                ? "5s" // Leave transport time beyond the default 4000ms handler budget.
                : `${Math.max(1, Math.ceil(cfg.routingService.requestTimeoutMs / 1000))}s`,
            failureModeAllow,
          })
        : undefined;
      if (needsGkeRegistration && !canRegisterExtension) {
        console.warn(
          `[adapter-k8s] .k8s-adapter/infrastructure.json has no projectId — emitting a chart ` +
            `WITHOUT the ext_proc routing tier and without the GXLB ` +
            `traffic-extension registration. Middleware/rewrites/redirects will run in the ` +
            `pools (the fail-safe path), not at the edge. Run \`npx adapter-k8s init\` to ` +
            `provision infrastructure and regenerate infrastructure.json before deploying.`,
        );
      }

      // Deterministic per build (see deriveInternalSecret) — a re-emit of the same build
      // must produce the same chart, and must not rotate the secret out from under the
      // pods that are currently serving.
      const internalSecret = await deriveInternalSecret(projectDir, releaseName, buildId);

      const helmFiles = generateHelmChart({
        pools,
        buildId,
        nextVersion,
        targetPlatform: imageTargetPlatform,
        config: cfg,
        imageRegistry,
        routingManifest,
        releaseName,
        ...(extensionChain ? { extensionChainJson: extensionChain } : {}),
        routingFailOpen: failureModeAllow,
        infrastructure: {
          ...(infra.projectId ? { projectId: infra.projectId } : {}),
          ...(infra.region ? { region: infra.region } : {}),
        },
        internalSecret,
        ...(deploymentId !== undefined ? { deploymentId } : {}),
        ...(compiledTarget ? { compiledTarget } : {}),
        // N72: no `imageDigests` here, deliberately. `next build` runs BEFORE `docker
        // build`/`docker push`, so no digest exists at this point; passing an empty/invented
        // map would only look like the pinning is in place. Until the deploy step resolves
        // digests after push (see generateHelmChart's `imageDigests` doc), the emitted
        // Deployments reference the mutable build-id tag with `imagePullPolicy: Always`,
        // which is the mitigation for a retag.
      });

      if (cfg.retention?.enabled) {
        const referencesPath = path.join(distDir, "server/server-reference-manifest.json");
        const references = existsSync(referencesPath)
          ? (readJsonFile(referencesPath, "server-reference-manifest.json") as {
              node?: Record<string, unknown>;
              edge?: Record<string, unknown>;
            })
          : {};
        const inventory = {
          buildId,
          deploymentId: deploymentId ?? "",
          defaultPool: configuredDefaultPool,
          pools: [...pools.keys()],
          gracePeriodSeconds: cfg.retention.gracePeriodSeconds ?? 300,
          responseHeadTimeoutMs: Math.max(
            60_000,
            ...Object.values(routingManifest.poolResponseHeadTimeouts ?? {}),
          ),
          assets: staticManifest
            .filter((a) => !a.prerender && a.pathname.includes("/_next/static/immutable/"))
            .map((a) => a.pathname),
          actions: [
            ...new Set([
              ...Object.keys(references.node ?? {}),
              ...Object.keys(references.edge ?? {}),
            ]),
          ],
        };
        helmFiles["templates/retained-build-inventory.yaml"] = renderRetentionInventory(
          releaseName,
          inventory,
          internalSecret,
        );
        await writeOutputFile(
          projectDir,
          "retained-build-inventory.json",
          JSON.stringify(inventory),
        );
      }

      if (compiledTarget) {
        await writeOutputFile(
          projectDir,
          "composition-plan.json",
          JSON.stringify(compiledTarget.plan, null, 2),
        );
      }

      for (const [filePath, content] of Object.entries(helmFiles)) {
        // Secret-bearing templates land on disk mode 0600 — they hold the internal
        // dispatch secret / Valkey AUTH and must not be group/world-readable.
        await writeOutputFile(
          projectDir,
          `chart/${filePath}`,
          content,
          OUTPUT_DIR(),
          SECRET_CHART_FILES.has(filePath) ? 0o600 : undefined,
        );
      }

      // 5. Build Stage Area & Dockerfiles
      // Skip staging when running in e2e/emulate mode — the pool server reads
      // directly from the dist dir and staging doubles inode usage needlessly.
      const skipStaging = process.env.ADAPTER_K8S_SKIP_STAGING === "1";

      // applyDefaults (config.ts) guarantees this; the local keeps the branch below and the
      // emitted build-metadata in agreement instead of re-defaulting in two places.
      const containerStrategy = cfg.containerStrategy ?? "traced-assets";
      const keepRuntimeSourceMaps = process.env.ADAPTER_K8S_KEEP_RUNTIME_SOURCE_MAPS === "1";

      // N50 (review #33): every staging site is guarded by `existsSync`, which is correct for
      // the individually-optional subtrees (`server/chunks`, `node_modules`) but turned a
      // WRONG dist path into a silent no-op — the image then contained no handlers at all.
      // Assert the dist dir itself once, where the message can name it.
      if (!skipStaging && !existsSync(distDir)) {
        throw new Error(
          `[adapter-k8s] Build output directory not found: ${distDir}. The adapter stages the ` +
            `pool images from it, so an image built now would contain no route handlers. ` +
            `(distDir comes from ctx.distDir — next.config \`distDir\`.)`,
        );
      }

      // Whether Next is actually configured to use the adapter's Valkey INCREMENTAL cache
      // handler for this build. ctx.config is the loaded next.config WITH modifyConfig
      // applied, so this is the authoritative answer — it accounts for an app-provided
      // cacheHandler or the case where modifyConfig never ran.
      // Staging follows it exactly: staging a handler Next does not reference is dead weight,
      // NOT staging one it does reference is a module-not-found crash loop on startup.
      const adapterCacheHandlerPath = path.join(projectDir, ".k8s-adapter", "cache-handler.cjs");
      const incrementalCacheHandler =
        (nextConfig as { cacheHandler?: string }).cacheHandler === adapterCacheHandlerPath;
      // N50 (review #34): when the shared incremental handler is skipped while the cache is
      // enabled, say so — this used to be entirely silent, so ISR/PPR-shell revalidation
      // quietly became per-replica. build-metadata records it too (incrementalCacheHandler).
      if (cfg.cache?.enabled && !incrementalCacheHandler) {
        const appHandler = (nextConfig as { cacheHandler?: string }).cacheHandler;
        console.warn(
          `[adapter-k8s] cache.enabled but the shared INCREMENTAL cache handler is NOT ` +
            `registered for this build` +
            (appHandler
              ? ` (next.config sets a custom cacheHandler: ${appHandler})`
              : ` (modifyConfig did not register the adapter cache handler)`) +
            `. ISR and PPR-shell revalidation will not use the adapter's shared incremental ` +
            `store. \`use cache\` entries are unaffected (the V2 handler registers at runtime ` +
            `and still shares the Valkey store).`,
        );
      }

      // NOTE: `.env` / `.env.production` are deliberately NOT staged into any
      // Docker build context. They can hold secrets (DB URLs, non-NEXT_PUBLIC
      // API keys) and would otherwise be baked into pushed image layers. Env is
      // supplied to running containers via Kubernetes (ConfigMap/Secret +
      // envFrom); the runtime reads it from process.env. Each build context
      // also gets a `.dockerignore` (below) so a stray `COPY . .` can't pick
      // one up. Local emulate is unaffected: it runs the servers with
      // cwd=projectDir, so loadEnvConfig reads the real project `.env` directly.

      // Stage an output's traced assets AND its wasmAssets. N50 (review #31): Next emits
      // WASM for edge functions in a SEPARATE field (`output.wasmAssets`, build-complete.ts)
      // and staging only ever read `assets`/`outputs`. Because ext_proc fails CLOSED whenever
      // the app has middleware, an edge middleware bundle that cannot load its WASM is a 500
      // on every request — so the omission is an outage, not a degradation.
      const stageOutputAssets = async (
        output: { assets?: unknown; outputs?: unknown; wasmAssets?: unknown },
        poolName: string,
        isShared: boolean,
        stageDirOverride?: string,
      ) => {
        const groups = [
          output.assets ?? (output as { outputs?: unknown }).outputs,
          output.wasmAssets,
        ];
        for (const group of groups) {
          if (!group || typeof group !== "object") continue;
          for (const [relAsset, absAsset] of Object.entries(group as Record<string, unknown>)) {
            if (typeof absAsset !== "string") continue;
            const relDest = assetDestPath(projectDir, relAsset, absAsset);
            if (isReservedContextDest(relDest)) continue; // see isReservedContextDest
            await stageFile(projectDir, absAsset, relDest, poolName, isShared, stageDirOverride);
          }
        }
      };

      // Build-emitted static files and prerenders are route-independent content. They must be
      // visible in every pool because a public/static pathname can arrive at any route owner,
      // but copying a large corpus into every pool only to hash it back into the shared OCI base
      // makes staging scale as `static files × pools`. Defer these files until the image-layout
      // decision is known: compatible multi-pool builds stage them directly into the shared
      // content layer once; standalone layouts retain the historical per-pool copies.
      const stageStaticRuntimeFiles = async (
        poolName: string,
        stageDirOverride?: string,
        includeFilePath?: (filePath: string) => boolean,
      ): Promise<void> => {
        for (const asset of staticManifest) {
          // A caller whose context already holds part of the corpus filters those entries out.
          // stageFile does not dedupe against a bulk `cp`: stagedPaths only records its own
          // copies, and its exists-check skips a destination only when the realpaths MATCH, so an
          // already-present copy is overwritten rather than left alone.
          if (includeFilePath && !includeFilePath(asset.filePath)) continue;
          const absPath = path.resolve(projectDir, asset.filePath);
          await stageFile(projectDir, absPath, asset.filePath, poolName, false, stageDirOverride);
          // Runtime sibling files the manifest doesn't carry (`.meta` — see
          // prerenderSiblingFiles). stageFile skips missing sources, so a prerender without one
          // costs nothing.
          for (const sibling of prerenderSiblingFiles(asset)) {
            await stageFile(
              projectDir,
              path.resolve(projectDir, sibling),
              sibling,
              poolName,
              false,
              stageDirOverride,
            );
          }
        }
      };

      const { poolImageLayout } = await stagePoolContexts({
        projectDir,
        repoRoot,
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
      });

      // 6. Write final artifacts to output root for CLI visibility
      await writeOutputFile(
        projectDir,
        "routing-manifest.json",
        JSON.stringify(routingManifest, null, 2),
      );
      await writeOutputFile(
        projectDir,
        "static-assets.json",
        JSON.stringify(staticManifest, null, 2),
      );
      // Deploy/rollback read this to decide whether to invalidate the outgoing build's CDN tag.
      // Emitted here (not infra state, which lacks cdn config); a missing/false flag = no-op.
      await writeOutputFile(
        projectDir,
        "cdn-invalidation.json",
        JSON.stringify({ invalidateOnDeploy: gkeProvider?.cdn?.invalidateOnDeploy ?? true }),
      );

      // Phase 2 artifacts — write to output (computation moved above Helm chart generation).
      // Only when the chain is registerable: an extension-chains.json rendering
      // `projects//global/backendServices/…` is not a diagnostic, it is a trap.
      if (extensionChain) {
        await writeOutputFile(projectDir, "extension-chains.json", extensionChain);
      }
      await writeOutputFile(projectDir, "cel-expression.txt", celExpression);

      // Routing service Dockerfile + context (skip when staging is disabled)
      if (!skipStaging) {
        await stageRoutingServiceContext({
          projectDir,
          distDir,
          distDirRel,
          buildId,
          imageTargetPlatform,
          outputs,
          routingManifest,
          stageFile,
          stageOutputAssets,
        });

        await finalizeRuntimeContexts({
          projectDir,
          distDirRel,
          containerStrategy,
          poolImageLayout,
          poolNames: [...pools.keys()],
          keepRuntimeSourceMaps,
          imageTargetPlatform,
        });
      }

      // Every staging failure collected during this build (N50, review Medium): fail BEFORE
      // writing build-metadata.json so a failed build never advertises partial outputs.
      assertNoStagingFailures();

      await writeOutputFile(
        projectDir,
        "build-metadata.json",
        generateBuildMetadata({
          buildId,
          nextVersion,
          targetPlatform: imageTargetPlatform,
          // The CLI cannot otherwise tell a generic build from a GKE one, and it makes
          // provider-specific decisions (kube context, digest resolution, NetworkPolicy
          // discovery) on that basis.
          provider: compiledTarget
            ? compiledTarget.plan.target.identity.kind === "gke-resource"
              ? "gke"
              : "generic"
            : resolveProvider(cfg).name,
          namespace,
          // The chart bakes this registry into image references; deploy refuses a chart whose
          // registry does not match the infrastructure it is deploying with.
          containerRegistry: imageRegistry,
          ...(() => {
            // networkPolicy.nodeCidrs (GitOps PR1) wins; provider.generic.nodeCidrs keeps
            // working by mapping in when the new key is absent.
            const n = cfg.networkPolicy?.nodeCidrs ?? genericConfigOf(cfg)?.nodeCidrs;
            return n !== undefined ? { nodeCidrs: n } : {};
          })(),
          ...(cfg.networkPolicy?.podCidrs !== undefined
            ? { podCidrs: cfg.networkPolicy.podCidrs }
            : {}),
          // Registry pull auth: emit's bundle README surfaces these names as an operator
          // prerequisite (the Secrets must exist in the target namespace before a sync).
          ...(cfg.imagePullSecrets !== undefined ? { imagePullSecrets: cfg.imagePullSecrets } : {}),
          poolNames: [...pools.keys()],
          defaultPool: configuredDefaultPool,
          ...(compiledTarget
            ? {
                compositionPlan: {
                  digest: fingerprintCompositionPlan(compiledTarget.plan),
                  targetFingerprint: compiledTarget.plan.target.fingerprint,
                },
              }
            : {}),
          // S20-validated project-relative dist dir — deploy re-stages the fetch-cache from
          // it before docker build (refreshFetchCacheStaging).
          distDir: distDirRel,
          // N50 (review #20): NOT `new Date()`. A wall-clock stamp made every regeneration of
          // the same build produce a different build-metadata.json, which defeats the only
          // audit for invariant 5 (diff a regenerated artifact against what was applied).
          // routingManifest.builtAt is the build's stable timestamp (SOURCE_DATE_EPOCH, else
          // the <distDir>/BUILD_ID mtime — see manifest.ts stableBuiltAt).
          generatedAt: routingManifest.builtAt,
          containerStrategy,
          ...(poolImageLayout ? { poolImageLayout } : {}),
          hasMiddleware: !!outputs.middleware,
          failureModeAllow,
          cacheEnabled: cfg.cache?.enabled ?? false,
          compressionEnabled: cfg.compression?.enabled !== false,
          cacheManaged: compiledTarget
            ? compiledTarget.plan.operations.cache.kind === "gcp-memorystore"
            : !!cfg.cache?.enabled && !cfg.cache.url,
          // Deliberately NOT folded into cacheEnabled: the review suggested reporting
          // cacheEnabled:false when this handler is skipped, but deploy.ts:383/:442 use
          // cacheEnabled/cacheManaged to PROVISION and TEAR DOWN the managed Memorystore, and
          // the V2 `use cache` handler (registered at runtime via the global symbol) does use
          // that instance regardless of this flag. Reporting false would delete a cache that
          // is in use. This field records the actual gap instead, and the build logs it.
          incrementalCacheHandler,
          ...(compiledTarget?.plan.operations.cache.kind === "gcp-memorystore"
            ? {
                cacheMemorystore: {
                  region: compiledTarget.plan.operations.cache.region,
                  sizeGb: compiledTarget.plan.operations.cache.sizeGb,
                  tier: compiledTarget.plan.operations.cache.tier,
                  auth: compiledTarget.plan.operations.cache.security.kind === "auth-tls-required",
                },
              }
            : cfg.cache?.memorystore
              ? { cacheMemorystore: cfg.cache.memorystore }
              : {}),
        }),
      );
    },
  };

  // Expose config for ensureConfig to find when it imports an existing adapter instance
  Object.defineProperty(adapter, "config", {
    get: () => configLoader.getConfig(),
    enumerable: false,
  });

  return adapter;
}
