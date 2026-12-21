// tests/adapter-staging.properties.test.ts
//
// Hermetic fast-check property tests for build staging, symlink dereferencing and containment,
// monorepo asset rebasing, .nft.json trace staging, public-asset encoding, clean chart/context
// regeneration (Invariant 5), and modifyConfig / effectiveBuildId / distDir invariants.
import { describe, it, expect, afterEach } from "vitest";
import fc from "fast-check";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BuildStager,
  createK8sAdapter,
  effectiveBuildId,
  resolveAndCopyExternals,
} from "../src/adapter.js";
import { assertDockerTagSafeBuildId, normalizeDeploymentHost } from "../src/build/config-loader.js";
import { stageMonorepoNodeModules } from "../src/build/dep-staging.js";
import { assertStagedWithin, isReservedContextDest, stagedRepoPath } from "../src/build/staging.js";
import { buildStaticManifest } from "../src/emit/static-assets.js";
import { assertSafeBuildId } from "../src/emit/templates/utils.js";
import { collectPublicPathnames, decodePublicPathname } from "../src/pool-server/public-files.js";
import type { K8sAdapterConfig } from "../src/types.js";
import { mockAppPage, mockAppRoute, mockOutputs, mockRouting } from "./helpers/mock-outputs.js";

const NEXT_PINNED_BUILD_ID = "build-TfctsWXpff2fKS";

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function writeRel(root: string, rel: string, content: string | Buffer = "x"): string {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function walkRelativeFiles(root: string, rel = ""): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const entries = readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkRelativeFiles(root, childRel));
    } else {
      out.push(childRel);
    }
  }
  return out;
}

function createBundleDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-prop-bundles-"));
  writeFileSync(path.join(dir, "pool-server.cjs"), "// pool server");
  writeFileSync(path.join(dir, "routing-service.cjs"), "// routing service");
  writeFileSync(path.join(dir, "cache-handler.cjs"), "// cache handler");
  writeFileSync(path.join(dir, "retention-cleanup.cjs"), "// retention cleanup");
  return dir;
}

function baseAdapterConfig(overrides: Partial<K8sAdapterConfig> = {}): K8sAdapterConfig {
  return {
    pools: { ssr: { routes: ["appPages"] } },
    provider: {
      gke: {
        gateway: {
          type: "gateway-api",
          className: "gke",
          hosts: [{ hostname: "example.com", tls: { enabled: true } }],
        },
      },
    },
    ...overrides,
  };
}

function seedMinimalProject(projectDir: string, distDirName = ".next", buildId = "b12345") {
  writeRel(projectDir, "package.json", JSON.stringify({ name: "prop-app", type: "module" }));
  writeRel(projectDir, `${distDirName}/BUILD_ID`, buildId);
  const pageFile = writeRel(projectDir, `${distDirName}/server/app/page.js`, "module.exports={}");
  const routeFile = writeRel(
    projectDir,
    `${distDirName}/server/app/api/ping/route.js`,
    "module.exports={}",
  );
  writeRel(projectDir, `${distDirName}/server/chunks/chunk-base.js`, "chunk");
  writeRel(
    projectDir,
    "node_modules/next/package.json",
    JSON.stringify({ name: "next", version: "16.3.8" }),
  );
  writeRel(projectDir, "node_modules/next/dist/server/setup-node-env.js", "//");
  return {
    distDir: path.join(projectDir, distDirName),
    pageFile,
    routeFile,
  };
}

// Reusable arbitraries
const safeSegmentArb = fc
  .stringMatching(/^[a-z0-9][a-z0-9_-]{0,10}$/)
  .filter((s) => s !== "config" && s !== "node_modules");

const safeRelPathArb = fc
  .array(safeSegmentArb, { minLength: 1, maxLength: 4 })
  .map((parts) => `${parts.join("/")}.js`);

const pkgNameArb = fc.oneof(
  fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/),
  fc
    .tuple(fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/), fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/))
    .map(([scope, name]) => `@${scope}/${name}`),
);

const poolNameArb = fc
  .stringMatching(/^[a-z][a-z0-9-]{0,10}[a-z0-9]$/)
  .filter((name) => name !== "routing-service" && !name.includes("--"));

const validPosixFilenameArb = fc
  .array(
    fc.oneof(
      fc.constantFrom(
        "a",
        "Z",
        "0",
        "-",
        "_",
        ".",
        " ",
        "%",
        "?",
        "#",
        "\\",
        "\t",
        "[",
        "]",
        "(",
        ")",
        "@",
        "&",
        "+",
        "=",
        "~",
        "é",
        "日",
        "🚀",
      ),
      fc.constant("%20"),
      fc.constant("%2e"),
    ),
    { minLength: 1, maxLength: 10 },
  )
  .map((parts) => parts.join(""))
  .filter((name) => name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0"));

// Save/restore env vars mutated by tests
const TRACKED_ENV = [
  "ADAPTER_K8S_BUNDLE_DIR",
  "ADAPTER_K8S_INTERNAL_SECRET_KEY",
  "ADAPTER_K8S_SKIP_STAGING",
  "ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS",
  "ADAPTER_K8S_DISABLE_TURBOPACK_BUILD_CACHE",
  "ADAPTER_K8S_DEPLOYMENT_HOST",
  "ADAPTER_K8S_BUILD_CPUS",
  "ADAPTER_K8S_ALLOWED_ASSET_ROOTS",
  "PNPM_HOME",
  "SOURCE_DATE_EPOCH",
] as const;

const savedGlobalEnv: Record<string, string | undefined> = Object.fromEntries(
  TRACKED_ENV.map((k) => [k, process.env[k]]),
);

afterEach(() => {
  for (const k of TRACKED_ENV) {
    if (savedGlobalEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedGlobalEnv[k];
  }
});

// ============================================================================
// 1. Symlink dereferencing, loops, broken links, escapes, sensitive targets
// ============================================================================
describe("property: symlink dereferencing and containment", () => {
  it("dereferences arbitrary relative and chained symlinks within projectDir into real files", async () => {
    await fc.assert(
      fc.asyncProperty(
        safeRelPathArb,
        fc.integer({ min: 1, max: 5 }),
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        fc.string({ maxLength: 64 }),
        async (destRel, hops, useRelativeFlags, payload) => {
          await withTempDir("prop-symlink-chain-", async (projectDir) => {
            const targetAbs = writeRel(projectDir, "targets/real-file.txt", payload);
            let prev = targetAbs;
            for (let i = 0; i < hops; i++) {
              const linkPath = path.join(projectDir, `hop-${i}`, `link-${i}.txt`);
              mkdirSync(path.dirname(linkPath), { recursive: true });
              const linkTarget = useRelativeFlags[i]
                ? path.relative(path.dirname(linkPath), prev)
                : prev;
              symlinkSync(linkTarget, linkPath);
              prev = linkPath;
            }

            const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
            await stager.stageFile(projectDir, prev, destRel, "ssr");
            stager.assertNoStagingFailures();

            const staged = path.join(projectDir, ".k8s-adapter/output/pools/ssr/context", destRel);
            expect(existsSync(staged)).toBe(true);
            expect(lstatSync(staged).isSymbolicLink()).toBe(false);
            expect(lstatSync(staged).isFile()).toBe(true);
            expect(readFileSync(staged, "utf-8")).toBe(payload);
          });
        },
      ),
      { numRuns: 25 },
    );
  });

  it("dereferences internal directory symlinks and preserves all files as regular files", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(safeSegmentArb, { minLength: 1, maxLength: 4 }),
        fc.string({ maxLength: 48 }),
        async (fileNames, payload) => {
          await withTempDir("prop-dir-symlink-", async (projectDir) => {
            const realSub = path.join(projectDir, "real-sub");
            for (const name of fileNames) {
              writeRel(projectDir, `real-sub/${name}.txt`, `${payload}:${name}`);
            }
            const dir = path.join(projectDir, "bundle-dir");
            mkdirSync(dir, { recursive: true });
            symlinkSync(path.relative(dir, realSub), path.join(dir, "linked-sub"));

            const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
            await stager.stageFile(projectDir, dir, "staged-dir", "ssr");
            stager.assertNoStagingFailures();

            const stagedBase = path.join(
              projectDir,
              ".k8s-adapter/output/pools/ssr/context/staged-dir/linked-sub",
            );
            expect(lstatSync(stagedBase).isSymbolicLink()).toBe(false);
            expect(lstatSync(stagedBase).isDirectory()).toBe(true);
            for (const name of fileNames) {
              const f = path.join(stagedBase, `${name}.txt`);
              expect(lstatSync(f).isSymbolicLink()).toBe(false);
              expect(readFileSync(f, "utf-8")).toBe(`${payload}:${name}`);
            }
          });
        },
      ),
      { numRuns: 20 },
    );
  });

  it("handles broken symlinks safely: skips top-level, rejects nested in stageFile and externals", async () => {
    await fc.assert(
      fc.asyncProperty(safeSegmentArb, safeSegmentArb, async (linkName, missingTarget) => {
        await withTempDir("prop-broken-link-", async (projectDir) => {
          const danglingTop = path.join(projectDir, `${linkName}.js`);
          symlinkSync(path.join(projectDir, "missing", missingTarget), danglingTop);

          const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
          await expect(
            stager.stageFile(projectDir, danglingTop, `${linkName}.js`, "ssr"),
          ).resolves.toBeUndefined();
          expect(
            existsSync(
              path.join(projectDir, ".k8s-adapter/output/pools/ssr/context", `${linkName}.js`),
            ),
          ).toBe(false);

          // Nested dangling symlink inside a staged directory must fail closed.
          const nestedDir = path.join(projectDir, "nested-src");
          mkdirSync(nestedDir, { recursive: true });
          writeRel(projectDir, "nested-src/ok.js", "ok");
          symlinkSync(
            path.join(projectDir, "does-not-exist", missingTarget),
            path.join(nestedDir, linkName),
          );
          await expect(
            stager.stageFile(projectDir, nestedDir, "nested-out", "ssr"),
          ).rejects.toThrow(/dangling symlink/i);
          expect(
            existsSync(path.join(projectDir, ".k8s-adapter/output/pools/ssr/context/nested-out")),
          ).toBe(false);

          // Dangling symlink in .next/node_modules must fail closed.
          const extDir = path.join(projectDir, ".next/node_modules");
          mkdirSync(extDir, { recursive: true });
          symlinkSync(
            path.join(projectDir, "node_modules", missingTarget),
            path.join(extDir, linkName),
          );
          await expect(
            resolveAndCopyExternals(extDir, path.join(projectDir, "staged-ext"), {
              projectDir,
              allowedSourceRoots: [projectDir],
            }),
          ).rejects.toThrow(/Dangling symlink/i);
        });
      }),
      { numRuns: 20 },
    );
  });

  it("terminates cleanly on mutual symlink loops without staging broken entries", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (cycleLen) => {
        await withTempDir("prop-file-loop-", async (projectDir) => {
          const dir = path.join(projectDir, "loop-dir");
          mkdirSync(dir, { recursive: true });
          for (let i = 0; i < cycleLen; i++) {
            const next = (i + 1) % cycleLen;
            symlinkSync(`node-${next}`, path.join(dir, `node-${i}`));
          }

          const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
          // Top-level loop file is skipped safely
          await expect(
            stager.stageFile(projectDir, path.join(dir, "node-0"), "looped.js", "ssr"),
          ).resolves.toBeUndefined();

          // Nested loop inside staged directory is rejected by assertSafeDirectoryTree
          await expect(stager.stageFile(projectDir, dir, "loop-dir", "ssr")).rejects.toThrow(
            /dangling symlink/i,
          );

          // Loop inside .next/node_modules is rejected by resolveAndCopyExternals
          await expect(
            resolveAndCopyExternals(dir, path.join(projectDir, "staged-ext"), {
              projectDir,
              allowedSourceRoots: [projectDir],
            }),
          ).rejects.toThrow(/Dangling symlink/i);
        });
      }),
      { numRuns: 10 },
    );
  });

  it("rejects self-referential / ancestor directory symlink cycles in stageFile and resolveAndCopyExternals", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(".", ".."), async (cycleTarget) => {
        await withTempDir("prop-dir-cycle-", async (projectDir) => {
          const dir = path.join(projectDir, "cyclic-pkg");
          const sub = path.join(dir, "sub");
          mkdirSync(sub, { recursive: true });
          writeRel(projectDir, "cyclic-pkg/index.js", "ok");
          const linkPath = cycleTarget === "." ? path.join(dir, "self") : path.join(sub, "up");
          symlinkSync(cycleTarget, linkPath);

          const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
          // assertSafeDirectoryTree should reject ancestor symlink cycles upfront (before cp
          // runs and either leaves partial files or defers an unhandled ERR_FS_CP_* failure).
          await expect(stager.stageFile(projectDir, dir, "cyclic-pkg", "ssr")).rejects.toThrow();
          expect(
            existsSync(path.join(projectDir, ".k8s-adapter/output/pools/ssr/context/cyclic-pkg")),
          ).toBe(false);

          // Same for resolveAndCopyExternals
          const extSrc = path.join(projectDir, ".next/node_modules");
          mkdirSync(extSrc, { recursive: true });
          symlinkSync(dir, path.join(extSrc, "cyclic-ext"));
          await expect(
            resolveAndCopyExternals(extSrc, path.join(projectDir, "staged-ext"), {
              projectDir,
              allowedSourceRoots: [projectDir],
            }),
          ).rejects.toThrow();
        });
      }),
      { numRuns: 4 },
    );
  });

  it("blocks escaping symlinks (1..4 hops) in stageFile, stageOutputAssets, resolveAndCopyExternals, and collectPublicPathnames", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        safeSegmentArb,
        fc.string({ minLength: 1, maxLength: 32 }),
        async (hops, secretName, secretBody) => {
          await withTempDir("prop-escape-", async (baseDir) => {
            const projectDir = path.join(baseDir, "project");
            const outsideDir = path.join(baseDir, "outside");
            mkdirSync(projectDir, { recursive: true });
            const secretAbs = writeRel(outsideDir, `${secretName}.secret`, secretBody);

            // Build a multi-hop symlink chain starting inside projectDir and landing outside
            let prev = secretAbs;
            for (let i = 0; i < hops; i++) {
              const hopPath = path.join(projectDir, `chain-${i}`, `escape-${i}.txt`);
              mkdirSync(path.dirname(hopPath), { recursive: true });
              symlinkSync(prev, hopPath);
              prev = hopPath;
            }

            const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
            // Direct stageFile
            await expect(stager.stageFile(projectDir, prev, "leaked.txt", "ssr")).rejects.toThrow(
              /outside the approved/,
            );
            expect(
              existsSync(path.join(projectDir, ".k8s-adapter/output/pools/ssr/context/leaked.txt")),
            ).toBe(false);

            // stageOutputAssets
            await expect(
              stager.stageOutputAssets(
                projectDir,
                { assets: { "app/leaked.txt": prev } },
                "ssr",
                false,
              ),
            ).rejects.toThrow(/outside the approved/);

            // Nested inside directory staged via stageFile
            const dir = path.join(projectDir, "nested-dir");
            mkdirSync(dir, { recursive: true });
            symlinkSync(prev, path.join(dir, "leak"));
            await expect(stager.stageFile(projectDir, dir, "nested-dir", "ssr")).rejects.toThrow(
              /outside the approved/,
            );

            // Externals
            const extSrc = path.join(projectDir, ".next/node_modules");
            mkdirSync(extSrc, { recursive: true });
            symlinkSync(prev, path.join(extSrc, "evil-ext"));
            await expect(
              resolveAndCopyExternals(extSrc, path.join(projectDir, "staged-ext"), {
                projectDir,
                allowedSourceRoots: [projectDir],
              }),
            ).rejects.toThrow(/outside the approved/);

            // public/ symlink escape is skipped
            const pubDir = path.join(projectDir, "public");
            mkdirSync(pubDir, { recursive: true });
            writeRel(projectDir, "public/safe.txt", "safe");
            symlinkSync(prev, path.join(pubDir, "escape.txt"));
            const warn = console.warn;
            console.warn = () => {};
            try {
              const pubPaths = collectPublicPathnames(projectDir);
              expect(pubPaths).toEqual(["/safe.txt"]);
            } finally {
              console.warn = warn;
            }
          });
        },
      ),
      { numRuns: 20 },
    );
  });

  it("never enumerates files outside projectDir when projectDir/public itself is a symlink outside projectDir", async () => {
    await fc.assert(
      fc.asyncProperty(safeSegmentArb, async (secretName) => {
        await withTempDir("prop-public-root-symlink-", async (baseDir) => {
          const projectDir = path.join(baseDir, "project");
          const outsideDir = path.join(baseDir, "outside-secrets");
          mkdirSync(projectDir, { recursive: true });
          writeRel(outsideDir, `${secretName}.key`, "TOP_SECRET");
          symlinkSync(outsideDir, path.join(projectDir, "public"));

          const warn = console.warn;
          console.warn = () => {};
          try {
            expect(collectPublicPathnames(projectDir)).toEqual([]);
          } finally {
            console.warn = warn;
          }
        });
      }),
      { numRuns: 10 },
    );
  });

  it("blocks escaping and .k8s-adapter symlinks inside node_modules in stageMonorepoNodeModules (shared-image)", async () => {
    await fc.assert(
      fc.asyncProperty(safeSegmentArb, async (pkgName) => {
        await withTempDir("prop-shared-nm-escape-", async (baseDir) => {
          const projectDir = path.join(baseDir, "project");
          const outsideDir = path.join(baseDir, "outside");
          const hostSecret = writeRel(outsideDir, "credentials.json", '{"secret":"host"}');
          const opKey = writeRel(projectDir, ".k8s-adapter/internal-secret.key", "a".repeat(64));

          const pkgDir = path.join(projectDir, "node_modules", pkgName);
          mkdirSync(pkgDir, { recursive: true });
          writeRel(projectDir, `node_modules/${pkgName}/package.json`, `{"name":"${pkgName}"}`);
          symlinkSync(hostSecret, path.join(pkgDir, "host-leak.json"));
          symlinkSync(opKey, path.join(pkgDir, "op-leak.key"));

          const absSharedStageDir = ".k8s-adapter/output/shared-context";
          const sharedNmDest = path.join(projectDir, absSharedStageDir, "node_modules");
          mkdirSync(path.dirname(sharedNmDest), { recursive: true });

          // Must either reject or filter out both symlinks — NEVER copy secret bytes into shared-context!
          try {
            await stageMonorepoNodeModules(projectDir, projectDir, absSharedStageDir, sharedNmDest);
          } catch {
            // Failing closed is acceptable
          }
          expect(existsSync(path.join(sharedNmDest, pkgName, "host-leak.json"))).toBe(false);
          expect(existsSync(path.join(sharedNmDest, pkgName, "op-leak.key"))).toBe(false);
        });
      }),
      { numRuns: 10 },
    );
  });

  it("blocks escaping and .k8s-adapter symlinks inside distDir during shared-image onBuildComplete", async () => {
    const bundleDir = createBundleDir();
    try {
      await fc.assert(
        fc.asyncProperty(safeSegmentArb, async (leakName) => {
          await withTempDir("prop-shared-dist-escape-", async (baseDir) => {
            const projectDir = path.join(baseDir, "project");
            const outsideDir = path.join(baseDir, "outside");
            const hostSecret = writeRel(outsideDir, "host-secret.txt", "HOST_SECRET");
            const { distDir, pageFile } = seedMinimalProject(projectDir);
            const opKey = writeRel(projectDir, ".k8s-adapter/internal-secret.key", "b".repeat(64));

            symlinkSync(hostSecret, path.join(distDir, `${leakName}-host.txt`));
            symlinkSync(opKey, path.join(distDir, `${leakName}-op.key`));

            process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
            process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "prop-test-key";
            process.env.SOURCE_DATE_EPOCH = "1750000000";
            delete process.env.ADAPTER_K8S_SKIP_STAGING;

            const warn = console.warn;
            const log = console.log;
            console.warn = () => {};
            console.log = () => {};
            const adapter = createK8sAdapter(
              baseAdapterConfig({ containerStrategy: "shared-image" }),
            );
            try {
              await adapter.onBuildComplete!({
                buildId: "b12345",
                routing: mockRouting(),
                outputs: mockOutputs({
                  appPages: [mockAppPage({ pathname: "/", filePath: pageFile })],
                }),
                projectDir,
                repoRoot: projectDir,
                distDir,
                config: {},
                nextVersion: "16.3.8",
              } as never);
            } catch {
              // Failing closed is acceptable
            } finally {
              console.warn = warn;
              console.log = log;
            }

            const sharedCtx = path.join(projectDir, ".k8s-adapter/output/shared-context/.next");
            expect(existsSync(path.join(sharedCtx, `${leakName}-host.txt`))).toBe(false);
            expect(existsSync(path.join(sharedCtx, `${leakName}-op.key`))).toBe(false);
          });
        }),
        { numRuns: 4 },
      );
    } finally {
      rmSync(bundleDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("always blocks .k8s-adapter/ secrets (direct, symlinked, case-folded, sibling app) while permitting cache-handler only when opted in", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "internal-secret.key",
          "state.json",
          "infrastructure.json",
          "output/chart/templates/internal-secret.yaml",
        ),
        fc.constantFrom(".k8s-adapter", ".K8S-ADAPTER", ".K8s-Adapter"),
        fc.boolean(),
        async (secretRel, stateDirName, viaSymlink) => {
          await withTempDir("prop-op-state-", async (repoRoot) => {
            const appDir = path.join(repoRoot, "apps/web");
            const secretAbs = writeRel(appDir, `${stateDirName}/${secretRel}`, "secret-material");
            let source = secretAbs;
            if (viaSymlink) {
              source = path.join(appDir, "app/disguised.txt");
              mkdirSync(path.dirname(source), { recursive: true });
              symlinkSync(secretAbs, source);
            }

            const stager = new BuildStager({ repoRoot, allowedSourceRoots: [appDir, repoRoot] });
            await expect(
              stager.stageFile(appDir, source, "out/disguised.txt", "ssr", false, undefined, {
                allowAdapterCacheHandler: true,
              }),
            ).rejects.toThrow(/Refusing to stage operator state or secret file/);

            // cache-handler.cjs is blocked without opt-in and allowed with opt-in
            const cacheHandler = writeRel(
              appDir,
              ".k8s-adapter/cache-handler.cjs",
              "module.exports={}",
            );
            await expect(
              stager.stageFile(appDir, cacheHandler, ".k8s-adapter/cache-handler.cjs", "ssr"),
            ).rejects.toThrow(/Refusing to stage operator state or secret file/);
            await expect(
              stager.stageFile(
                appDir,
                cacheHandler,
                ".k8s-adapter/cache-handler.cjs",
                "ssr",
                false,
                undefined,
                { allowAdapterCacheHandler: true },
              ),
            ).resolves.toBeUndefined();
          });
        },
      ),
      { numRuns: 20 },
    );
  });

  it("allows known package-store symlinks inside node_modules even when projectDir is accessed through a symlinked parent", async () => {
    await fc.assert(
      fc.asyncProperty(safeSegmentArb, fc.string({ maxLength: 32 }), async (pkgName, content) => {
        await withTempDir("prop-symlinked-projectdir-", async (baseDir) => {
          const realProject = path.join(baseDir, "real-workspace/app");
          const symlinkProject = path.join(baseDir, "link-app");
          const pnpmStore = path.join(baseDir, "pnpm-store");
          mkdirSync(realProject, { recursive: true });
          symlinkSync(realProject, symlinkProject);

          const storeFile = writeRel(pnpmStore, `v3/${pkgName}/index.js`, content);
          const nmLink = path.join(symlinkProject, "node_modules", pkgName, "index.js");
          mkdirSync(path.dirname(nmLink), { recursive: true });
          symlinkSync(storeFile, nmLink);

          process.env.PNPM_HOME = pnpmStore;
          const stager = new BuildStager({ allowedSourceRoots: [symlinkProject] });
          await stager.stageFile(symlinkProject, nmLink, `node_modules/${pkgName}/index.js`, "ssr");
          stager.assertNoStagingFailures();
          const staged = path.join(
            symlinkProject,
            `.k8s-adapter/output/pools/ssr/context/node_modules/${pkgName}/index.js`,
          );
          expect(readFileSync(staged, "utf-8")).toBe(content);
        });
      }),
      { numRuns: 10 },
    );
  });
});

// ============================================================================
// 2. Path traversal, normalization, unicode & special characters
// ============================================================================
describe("property: path traversal, normalization, unicode, and special characters", () => {
  it("stageFile rejects every escaping destination path and never writes outside stageDir", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 8 }),
        safeSegmentArb,
        fc.array(safeSegmentArb, { minLength: 0, maxLength: 3 }),
        async (upCount, targetFile, prefixSegs) => {
          await withTempDir("prop-dest-escape-", async (projectDir) => {
            const src = writeRel(projectDir, "src/file.js", "payload");
            const ups = Array.from({ length: prefixSegs.length + upCount }, () => "..");
            const escapingDest = [...prefixSegs, ...ups, `${targetFile}.js`].join("/");

            const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
            await expect(stager.stageFile(projectDir, src, escapingDest, "ssr")).rejects.toThrow(
              /Refusing to stage outside the Docker build context/,
            );

            const stageDir = path.join(projectDir, ".k8s-adapter/output/pools/ssr/context");
            const wouldLand = path.join(stageDir, escapingDest);
            expect(existsSync(wouldLand)).toBe(false);
          });
        },
      ),
      { numRuns: 40 },
    );
  });

  it("stageFile handles stageDirOverride consistently whether or not it has a trailing slash", async () => {
    await fc.assert(
      fc.asyncProperty(safeRelPathArb, fc.string({ maxLength: 32 }), async (destRel, body) => {
        await withTempDir("prop-trailing-slash-", async (projectDir) => {
          const src = writeRel(projectDir, "src/entry.js", body);
          const customStage = path.join(projectDir, "custom-stage") + path.sep;

          const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
          await stager.stageFile(projectDir, src, destRel, "ssr", false, customStage);
          stager.assertNoStagingFailures();

          expect(readFileSync(path.join(customStage, destRel), "utf-8")).toBe(body);
        });
      }),
      { numRuns: 15 },
    );
  });

  it("assetDestPath always returns an in-context, non-absolute, non-escaping relative path", () => {
    const keyPartArb = fc.oneof(
      fc.constant(".."),
      fc.constant("."),
      fc.constant("node_modules"),
      fc.constant("config"),
      safeSegmentArb,
      fc.constantFrom("[...slug]", "(group)", "@modal", "a b", "café", "日本語"),
    );
    const messyKeyArb = fc
      .tuple(fc.boolean(), fc.array(keyPartArb, { minLength: 1, maxLength: 6 }))
      .map(([leadingSlash, parts]) => (leadingSlash ? "/" : "") + parts.join("/"));

    fc.assert(
      fc.property(messyKeyArb, fc.boolean(), (key, insideProject) => {
        const warn = console.warn;
        console.warn = () => {};
        try {
          const repoRoot = "/workspace/repo";
          const projectDir = "/workspace/repo/apps/web";
          const stager = new BuildStager({ repoRoot });
          const absAsset = insideProject
            ? path.resolve(projectDir, "chunks/asset.js")
            : "/outside/somewhere/asset.js";

          const dest = stager.assetDestPath(projectDir, key, absAsset, repoRoot);
          expect(path.isAbsolute(dest)).toBe(false);
          const norm = path.normalize(dest);
          expect(norm).not.toBe("..");
          expect(norm.startsWith(".." + path.sep)).toBe(false);

          const stageDir = path.join(projectDir, ".k8s-adapter/output/pools/ssr/context");
          expect(() => assertStagedWithin(stageDir, path.join(stageDir, dest), dest)).not.toThrow();
        } finally {
          console.warn = warn;
        }
      }),
      { numRuns: 200 },
    );
  });

  it("stageOutputAssets never lets traced assets (including '.' or directory assets) clobber reserved context files", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          ".",
          "./",
          "",
          "config",
          "config/routing-manifest.json",
          "package.json",
          "pool-server.cjs",
        ),
        async (trickyKey) => {
          await withTempDir("prop-reserved-clobber-", async (repoRoot) => {
            const projectDir = path.join(repoRoot, "apps/web");
            const siblingPkg = path.join(repoRoot, "packages/shared");
            mkdirSync(projectDir, { recursive: true });
            writeRel(siblingPkg, "package.json", '{"type":"module","CLOBBERED":true}');
            writeRel(siblingPkg, "config/routing-manifest.json", '{"CLOBBERED":true}');
            writeRel(siblingPkg, "pool-server.cjs", "// CLOBBERED");

            const stageDir = path.join(projectDir, ".k8s-adapter/output/pools/ssr/context");
            writeRel(stageDir, "package.json", '{"type":"commonjs"}');
            writeRel(stageDir, "config/routing-manifest.json", '{"buildId":"fresh"}');
            writeRel(stageDir, "pool-server.cjs", "// fresh");

            const stager = new BuildStager({
              repoRoot,
              allowedSourceRoots: [projectDir, repoRoot],
            });
            const assetPath =
              trickyKey === "." || trickyKey === "./" || trickyKey === "" || trickyKey === "config"
                ? siblingPkg
                : path.join(siblingPkg, trickyKey);

            await stager.stageOutputAssets(
              projectDir,
              { assets: { [trickyKey]: assetPath } },
              "ssr",
              false,
            );

            expect(readFileSync(path.join(stageDir, "package.json"), "utf-8")).toBe(
              '{"type":"commonjs"}',
            );
            expect(readFileSync(path.join(stageDir, "config/routing-manifest.json"), "utf-8")).toBe(
              '{"buildId":"fresh"}',
            );
            expect(readFileSync(path.join(stageDir, "pool-server.cjs"), "utf-8")).toBe("// fresh");
          });
        },
      ),
      { numRuns: 14 },
    );
  });

  it("stages traced assets with Next.js route syntax, spaces, and unicode cleanly", async () => {
    const specialSegArb = fc.constantFrom(
      "[id]",
      "[...slug]",
      "[[...optional]]",
      "(marketing)",
      "@modal",
      "file with spaces",
      "café",
      "日本語",
      "rocket-🚀",
      "literal%20pct",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(specialSegArb, { minLength: 1, maxLength: 3 }),
        fc.string({ maxLength: 48 }),
        async (segs, body) => {
          await withTempDir("prop-unicode-trace-", async (projectDir) => {
            const rel = `.next/server/app/${segs.join("/")}/page.js`;
            const abs = writeRel(projectDir, rel, body);
            const stager = new BuildStager({ allowedSourceRoots: [projectDir] });
            await stager.stageOutputAssets(projectDir, { assets: { [rel]: abs } }, "ssr", false);
            stager.assertNoStagingFailures();

            const staged = path.join(projectDir, ".k8s-adapter/output/pools/ssr/context", rel);
            expect(existsSync(staged)).toBe(true);
            expect(readFileSync(staged, "utf-8")).toBe(body);
          });
        },
      ),
      { numRuns: 25 },
    );
  });

  it("public assets round-trip through buildStaticManifest and decodePublicPathname without collisions", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validPosixFilenameArb, { minLength: 1, maxLength: 5 }),
        fc.constantFrom("", "/base", "/my-app"),
        async (filenames, basePath) => {
          await withTempDir("prop-public-encode-", async (projectDir) => {
            for (const name of filenames) {
              writeRel(projectDir, path.join("public", name), `body:${name}`);
            }

            const manifest = buildStaticManifest(mockOutputs(), projectDir, basePath);
            // Every distinct file on disk must have a distinct manifest entry.
            expect(manifest.length).toBe(filenames.length);
            const seenPathnames = new Set(manifest.map((e) => e.pathname));
            expect(seenPathnames.size).toBe(filenames.length);

            for (const entry of manifest) {
              // Canonical URL form: parsing with WHATWG URL must be idempotent.
              expect(new URL("http://localhost" + entry.pathname).pathname).toBe(entry.pathname);
              // Single decode must recover the exact basePath + "/" + disk relative path.
              const decoded = decodePublicPathname(entry.pathname);
              expect(decoded).toBe(`${basePath}/${entry.filePath.slice("public/".length)}`);
              // File exists on disk at entry.filePath
              expect(existsSync(path.join(projectDir, entry.filePath))).toBe(true);
            }
          });
        },
      ),
      { numRuns: 40 },
    );
  });
});

// ============================================================================
// 3. Monorepo asset rebasing & colliding filenames
// ============================================================================
describe("property: monorepo asset rebasing and shadowing", () => {
  it("rebases nested appDir assets to appDir-relative paths and isolates shadowed hoisted packages", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(safeSegmentArb, { minLength: 1, maxLength: 3 }),
        pkgNameArb,
        fc.boolean(),
        async (appNesting, pkgName, isShadowed) => {
          await withTempDir("prop-monorepo-rebase-", async (repoRoot) => {
            const appRel = appNesting.join("/");
            const projectDir = path.join(repoRoot, appRel);
            const stager = new BuildStager({
              repoRoot,
              allowedSourceRoots: [projectDir, repoRoot],
            });

            // 1. Asset inside appDir always rebases to projectDir-relative
            const appAssetRel = `.next/server/chunks/c.js`;
            const appAssetAbs = writeRel(projectDir, appAssetRel, "app-chunk");
            const appKey = path.relative(repoRoot, appAssetAbs);
            expect(stager.assetDestPath(projectDir, appKey, appAssetAbs, repoRoot)).toBe(
              appAssetRel,
            );

            // 2. Hoisted package at repoRoot/node_modules/<pkg>
            const hoistedFile = writeRel(
              repoRoot,
              `node_modules/${pkgName}/index.js`,
              "module.exports={v:'hoisted'}",
            );
            const hoistedKey = `node_modules/${pkgName}/index.js`;
            if (isShadowed) {
              writeRel(
                projectDir,
                `node_modules/${pkgName}/index.js`,
                "module.exports={v:'local'}",
              );
            }

            const destForHoisted = stager.assetDestPath(
              projectDir,
              hoistedKey,
              hoistedFile,
              repoRoot,
            );
            const expectedHoisted = isShadowed
              ? path.join("node_modules", ".adapter-hoisted", hoistedKey)
              : hoistedKey;
            expect(destForHoisted).toBe(expectedHoisted);
            expect(stagedRepoPath(hoistedKey, projectDir, repoRoot)).toBe(expectedHoisted);

            // 3. Verify resolveAndCopyExternals agrees with assetDestPath
            const extSrc = path.join(projectDir, ".next/node_modules");
            mkdirSync(extSrc, { recursive: true });
            symlinkSync(path.dirname(hoistedFile), path.join(extSrc, "ext-hoisted-hash"));
            const contextDir = path.join(projectDir, ".k8s-adapter/output/pools/ssr/context");
            await resolveAndCopyExternals(extSrc, path.join(contextDir, ".next/node_modules"), {
              projectDir,
              repoRoot,
              contextDir,
            });
            const resolvedExtTarget = realpathSync(
              path.join(contextDir, ".next/node_modules/ext-hoisted-hash/index.js"),
            );
            expect(resolvedExtTarget).toBe(realpathSync(path.join(contextDir, expectedHoisted)));
          });
        },
      ),
      { numRuns: 25 },
    );
  });

  it("rebases ..-prefixed .nft.json keys into node_modules/ or .adapter-k8s-external/ without escaping", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        pkgNameArb,
        safeSegmentArb,
        fc.boolean(),
        (ups, pkg, file, underNodeModules) => {
          const warn = console.warn;
          console.warn = () => {};
          try {
            const upPrefix = Array.from({ length: ups }, () => "..").join("/");
            const key = underNodeModules
              ? `${upPrefix}/store/v3/node_modules/${pkg}/${file}.js`
              : `${upPrefix}/shared/${file}.json`;
            const stager = new BuildStager({ repoRoot: "/repo" });
            const dest = stager.assetDestPath("/repo/apps/web", key, `/outside/${file}`, "/repo");

            expect(path.isAbsolute(dest)).toBe(false);
            expect(dest.startsWith("..")).toBe(false);
            if (underNodeModules) {
              expect(dest).toBe(path.join("node_modules", pkg, `${file}.js`));
            } else {
              expect(dest).toBe(path.join(".adapter-k8s-external", "shared", `${file}.json`));
            }
          } finally {
            console.warn = warn;
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("does not silently clobber app-local node_modules when rebasing an outside-root .. node_modules key", async () => {
    await fc.assert(
      fc.asyncProperty(pkgNameArb, async (pkgName) => {
        await withTempDir("prop-rebase-collision-", async (baseDir) => {
          const repoRoot = path.join(baseDir, "repo");
          const projectDir = path.join(repoRoot, "apps/web");
          const externalStore = path.join(baseDir, "external-store");

          const localFile = writeRel(
            projectDir,
            `node_modules/${pkgName}/index.js`,
            "local-version",
          );
          const externalFile = writeRel(
            externalStore,
            `node_modules/${pkgName}/index.js`,
            "external-version",
          );

          const stager = new BuildStager({
            repoRoot,
            allowedSourceRoots: [projectDir, repoRoot, externalStore],
          });
          const warn = console.warn;
          console.warn = () => {};
          try {
            const localDest = stager.assetDestPath(
              projectDir,
              `apps/web/node_modules/${pkgName}/index.js`,
              localFile,
              repoRoot,
            );
            const extKey = path.relative(repoRoot, externalFile);
            const extDest = stager.assetDestPath(projectDir, extKey, externalFile, repoRoot);

            // Local package and a different external-store copy of the same package must not
            // map to the exact same destination path in the build context.
            expect(localDest).not.toBe(extDest);
          } finally {
            console.warn = warn;
          }
        });
      }),
      { numRuns: 15 },
    );
  });
});

// ============================================================================
// 4. Clean chart & build context regeneration (Invariant 5)
// ============================================================================
describe("property: clean chart and context regeneration (Invariant 5)", () => {
  const buildSpecArb = fc.record({
    pools: fc.uniqueArray(poolNameArb, { minLength: 1, maxLength: 3 }),
    strategy: fc.constantFrom("traced-assets" as const, "shared-image" as const),
    retention: fc.boolean(),
    extraChunks: fc.uniqueArray(safeSegmentArb, { minLength: 1, maxLength: 3 }),
    publicFiles: fc.uniqueArray(safeSegmentArb, { minLength: 0, maxLength: 3 }),
  });

  it("removes all stale chart templates, pool contexts, manifests, and deleted sources across arbitrary rebuild transitions", async () => {
    const bundleDir = createBundleDir();
    try {
      await fc.assert(
        fc.asyncProperty(buildSpecArb, buildSpecArb, async (spec1, spec2) => {
          await withTempDir("prop-clean-regen-", async (projectDir) => {
            process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
            process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "prop-clean-key";
            process.env.SOURCE_DATE_EPOCH = "1750000000";
            delete process.env.ADAPTER_K8S_SKIP_STAGING;

            const runBuild = async (spec: typeof spec1, buildId: string) => {
              // Clean source dist/public to match spec exactly
              rmSync(path.join(projectDir, ".next"), { recursive: true, force: true });
              rmSync(path.join(projectDir, "public"), { recursive: true, force: true });

              const { distDir, pageFile, routeFile } = seedMinimalProject(
                projectDir,
                ".next",
                buildId,
              );
              for (const chunk of spec.extraChunks) {
                writeRel(projectDir, `.next/server/chunks/${chunk}.js`, `chunk:${chunk}`);
              }
              for (const pub of spec.publicFiles) {
                writeRel(projectDir, `public/${pub}.txt`, `pub:${pub}`);
              }

              const poolsCfg: K8sAdapterConfig["pools"] = {};
              if (spec.pools.length === 1) {
                poolsCfg[spec.pools[0]!] = { routes: ["appPages", "appRoutes"] };
              } else {
                poolsCfg[spec.pools[0]!] = { routes: ["appPages"] };
                poolsCfg[spec.pools[1]!] = { routes: ["appRoutes"] };
                for (const extra of spec.pools.slice(2)) {
                  poolsCfg[extra] = { routes: ["pages"] };
                }
              }

              const adapter = createK8sAdapter(
                baseAdapterConfig({
                  pools: poolsCfg,
                  containerStrategy: spec.strategy,
                  ...(spec.retention ? { retention: { enabled: true } } : {}),
                }),
              );
              await adapter.onBuildComplete!({
                buildId,
                routing: mockRouting(),
                outputs: mockOutputs({
                  appPages: [mockAppPage({ pathname: "/", filePath: pageFile })],
                  appRoutes: [mockAppRoute({ pathname: "/api/ping", filePath: routeFile })],
                }),
                projectDir,
                repoRoot: projectDir,
                distDir,
                config: spec.retention ? { deploymentId: `dpl-${buildId}` } : {},
                nextVersion: "16.3.8",
              } as never);
            };

            const warn = console.warn;
            const log = console.log;
            console.warn = () => {};
            console.log = () => {};
            try {
              await runBuild(spec1, "buildone1");

              // Plant stale artifacts in output dir & chart dir before build 2
              const outDir = path.join(projectDir, ".k8s-adapter/output");
              writeRel(outDir, "chart/templates/stale-zombie.yaml", "kind: ConfigMap");
              writeRel(outDir, "pool-manifest-zombie.json", "{}");
              writeRel(outDir, "extension-chains.json", "{}");
              writeRel(outDir, "composition-plan.json", "{}");

              await runBuild(spec2, "buildtwo2");

              // Stale chart and top-level optional files must be gone
              expect(existsSync(path.join(outDir, "chart/templates/stale-zombie.yaml"))).toBe(
                false,
              );
              expect(existsSync(path.join(outDir, "pool-manifest-zombie.json"))).toBe(false);
              expect(existsSync(path.join(outDir, "extension-chains.json"))).toBe(false);
              expect(existsSync(path.join(outDir, "composition-plan.json"))).toBe(false);

              // Retention artifacts match spec2
              expect(existsSync(path.join(outDir, "retained-build-inventory.json"))).toBe(
                spec2.retention,
              );
              expect(
                existsSync(path.join(outDir, "chart/templates/retained-build-inventory.yaml")),
              ).toBe(spec2.retention);

              // Strategy-specific cleanup
              const activePools = new Set(spec2.pools);
              if (spec2.strategy === "shared-image") {
                expect(existsSync(path.join(outDir, "pools"))).toBe(false);
                expect(existsSync(path.join(outDir, "pool-base"))).toBe(false);
                expect(existsSync(path.join(outDir, "shared-context"))).toBe(true);
                // Deleted chunks/public files from spec1 must not remain in shared-context
                for (const oldChunk of spec1.extraChunks) {
                  if (!spec2.extraChunks.includes(oldChunk)) {
                    expect(
                      existsSync(
                        path.join(outDir, `shared-context/.next/server/chunks/${oldChunk}.js`),
                      ),
                    ).toBe(false);
                  }
                }
                for (const oldPub of spec1.publicFiles) {
                  if (!spec2.publicFiles.includes(oldPub)) {
                    expect(
                      existsSync(path.join(outDir, `shared-context/public/${oldPub}.txt`)),
                    ).toBe(false);
                  }
                }
              } else {
                expect(existsSync(path.join(outDir, "shared-context"))).toBe(false);
                const actualPoolDirs = existsSync(path.join(outDir, "pools"))
                  ? readdirSync(path.join(outDir, "pools")).sort()
                  : [];
                expect(actualPoolDirs).toEqual([...activePools].sort());
                expect(existsSync(path.join(outDir, "pool-base"))).toBe(activePools.size > 1);
                // Deleted chunks/public files from spec1 must not remain anywhere in pools/ or pool-base/
                for (const oldChunk of spec1.extraChunks) {
                  if (!spec2.extraChunks.includes(oldChunk)) {
                    for (const p of actualPoolDirs) {
                      expect(
                        existsSync(
                          path.join(
                            outDir,
                            `pools/${p}/context/.next/server/chunks/${oldChunk}.js`,
                          ),
                        ),
                      ).toBe(false);
                    }
                    expect(
                      existsSync(
                        path.join(outDir, `pool-base/content/.next/server/chunks/${oldChunk}.js`),
                      ),
                    ).toBe(false);
                  }
                }
              }

              // Determinism: re-running spec2 produces identical chart files and build-metadata.json
              const snapshot1 = Object.fromEntries(
                walkRelativeFiles(path.join(outDir, "chart")).map((f) => [
                  f,
                  readFileSync(path.join(outDir, "chart", f), "utf-8"),
                ]),
              );
              const meta1 = readFileSync(path.join(outDir, "build-metadata.json"), "utf-8");

              await runBuild(spec2, "buildtwo2");

              const snapshot2 = Object.fromEntries(
                walkRelativeFiles(path.join(outDir, "chart")).map((f) => [
                  f,
                  readFileSync(path.join(outDir, "chart", f), "utf-8"),
                ]),
              );
              const meta2 = readFileSync(path.join(outDir, "build-metadata.json"), "utf-8");
              expect(snapshot2).toEqual(snapshot1);
              expect(meta2).toBe(meta1);
            } finally {
              console.warn = warn;
              console.log = log;
            }
          });
        }),
        { numRuns: 6 },
      );
    } finally {
      rmSync(bundleDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("invalidates stale build-metadata.json when a subsequent build fails mid-way", async () => {
    const bundleDir = createBundleDir();
    try {
      await withTempDir("prop-fail-invalidate-", async (projectDir) => {
        process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
        process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "prop-key";
        process.env.SOURCE_DATE_EPOCH = "1750000000";
        delete process.env.ADAPTER_K8S_SKIP_STAGING;

        const { distDir, pageFile } = seedMinimalProject(projectDir);
        const adapter = createK8sAdapter(baseAdapterConfig());
        await adapter.onBuildComplete!({
          buildId: "b11111",
          routing: mockRouting(),
          outputs: mockOutputs({
            appPages: [mockAppPage({ pathname: "/", filePath: pageFile })],
          }),
          projectDir,
          repoRoot: projectDir,
          distDir,
          config: {},
          nextVersion: "16.3.8",
        } as never);

        const metaPath = path.join(projectDir, ".k8s-adapter/output/build-metadata.json");
        expect(existsSync(metaPath)).toBe(true);

        // Remove distDir so build 2 fails after starting chart/output invalidation
        rmSync(distDir, { recursive: true, force: true });
        await expect(
          adapter.onBuildComplete!({
            buildId: "b22222",
            routing: mockRouting(),
            outputs: mockOutputs({
              appPages: [mockAppPage({ pathname: "/", filePath: pageFile })],
            }),
            projectDir,
            repoRoot: projectDir,
            distDir,
            config: {},
            nextVersion: "16.3.8",
          } as never),
        ).rejects.toThrow(/Build output directory not found/);

        expect(existsSync(metaPath)).toBe(false);
      });
    } finally {
      rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  it("cleanly regenerates the chart even when .k8s-adapter/output/chart is a dangling symlink", async () => {
    const bundleDir = createBundleDir();
    const warn = console.warn;
    console.warn = () => {};
    try {
      await withTempDir("prop-dangling-chart-", async (projectDir) => {
        process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
        process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "prop-key";
        process.env.SOURCE_DATE_EPOCH = "1750000000";
        process.env.ADAPTER_K8S_SKIP_STAGING = "1";

        const { distDir, pageFile } = seedMinimalProject(projectDir);
        const outDir = path.join(projectDir, ".k8s-adapter/output");
        mkdirSync(outDir, { recursive: true });
        symlinkSync(path.join(projectDir, "nonexistent-chart-target"), path.join(outDir, "chart"));

        const adapter = createK8sAdapter(baseAdapterConfig());
        await adapter.onBuildComplete!({
          buildId: "b33333",
          routing: mockRouting(),
          outputs: mockOutputs({
            appPages: [mockAppPage({ pathname: "/", filePath: pageFile })],
          }),
          projectDir,
          repoRoot: projectDir,
          distDir,
          config: {},
          nextVersion: "16.3.8",
        } as never);

        expect(existsSync(path.join(outDir, "chart/Chart.yaml"))).toBe(true);
      });
    } finally {
      console.warn = warn;
      rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  it("resolveAndCopyExternals cleanly replaces a dangling symlink at dest", async () => {
    await withTempDir("prop-dangling-ext-dest-", async (projectDir) => {
      const src = path.join(projectDir, ".next/node_modules");
      writeRel(src, "plain.js", "ok");
      const dest = path.join(projectDir, "staged-ext");
      symlinkSync(path.join(projectDir, "gone-target"), dest);

      await resolveAndCopyExternals(src, dest, {
        projectDir,
        allowedSourceRoots: [projectDir],
      });
      expect(readFileSync(path.join(dest, "plain.js"), "utf-8")).toBe("ok");
    });
  });
});

// ============================================================================
// 5. modifyConfig, effectiveBuildId, and distDir containment invariants
// ============================================================================
describe("property: modifyConfig, effectiveBuildId, and distDir invariants", () => {
  it("effectiveBuildId always produces a valid, Docker-tag-safe, <=63-char deterministic buildId for any non-empty deploymentId", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 200 }),
        fc.string({ minLength: 1, maxLength: 200 }),
        (dplA, dplB) => {
          const idA = effectiveBuildId(NEXT_PINNED_BUILD_ID, dplA);
          const idA2 = effectiveBuildId(NEXT_PINNED_BUILD_ID, dplA);
          expect(idA).toBe(idA2);
          expect(idA.length).toBeLessThanOrEqual(63);
          expect(() => assertSafeBuildId(idA)).not.toThrow();
          expect(() => assertDockerTagSafeBuildId(idA)).not.toThrow();

          if (dplA !== dplB) {
            const idB = effectiveBuildId(NEXT_PINNED_BUILD_ID, dplB);
            expect(idA).not.toBe(idB);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("modifyConfig satisfies buildId, distDir, assetPrefix, compress, output, cacheHandler, and CSRF origin invariants", async () => {
    const bundleDir = createBundleDir();
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            distDir: fc.option(fc.constantFrom(".next", "build", "dist/next", ".next-custom"), {
              nil: undefined,
            }),
            assetPrefix: fc.option(
              fc.constantFrom(
                "",
                "/cdn",
                "https://cdn.example.com",
                "https://assets.example.org/v1",
              ),
              { nil: undefined },
            ),
            compress: fc.option(fc.boolean(), { nil: undefined }),
            output: fc.constantFrom(undefined, "standalone" as const, "export" as const),
            userBuildId: fc.oneof(
              fc.constant(undefined),
              fc.constant(null),
              fc.constant(""),
              fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,20}$/),
            ),
            supportsImmutableAssets: fc.option(fc.boolean(), { nil: undefined }),
            disableImmutableEnv: fc.boolean(),
            turbopackCache: fc.option(fc.boolean(), { nil: undefined }),
            disableCacheEnv: fc.boolean(),
            cacheEnabled: fc.boolean(),
            userCacheHandler: fc.option(fc.constant("/custom/cache-handler.cjs"), {
              nil: undefined,
            }),
            userCacheMaxMemorySize: fc.option(fc.integer({ min: 1, max: 100_000 }), {
              nil: undefined,
            }),
            gatewayHost: fc.constantFrom(
              "app.example.com",
              "*.preview.example.com",
              "shop.example.org",
            ),
            envHost: fc.constantFrom(
              undefined,
              "https://cdn.example.com/path",
              "*.evil.example.com",
            ),
          }),
          async (input) => {
            await withTempDir("prop-modify-config-", async (projectDir) => {
              process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
              if (input.disableImmutableEnv) {
                process.env.ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS = "1";
              } else {
                delete process.env.ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS;
              }
              if (input.disableCacheEnv) {
                process.env.ADAPTER_K8S_DISABLE_TURBOPACK_BUILD_CACHE = "1";
              } else {
                delete process.env.ADAPTER_K8S_DISABLE_TURBOPACK_BUILD_CACHE;
              }
              if (input.envHost !== undefined) {
                process.env.ADAPTER_K8S_DEPLOYMENT_HOST = input.envHost;
              } else {
                delete process.env.ADAPTER_K8S_DEPLOYMENT_HOST;
              }

              const adapter = createK8sAdapter({
                pools: { ssr: { routes: ["appPages"] } },
                cache: { enabled: input.cacheEnabled },
                provider: {
                  gke: {
                    gateway: {
                      type: "gateway-api",
                      className: "gke",
                      hosts: [{ hostname: input.gatewayHost, tls: { enabled: true } }],
                    },
                  },
                },
              });

              const nextConfig: Record<string, unknown> = {
                ...(input.distDir !== undefined ? { distDir: input.distDir } : {}),
                ...(input.assetPrefix !== undefined ? { assetPrefix: input.assetPrefix } : {}),
                ...(input.compress !== undefined ? { compress: input.compress } : {}),
                ...(input.output !== undefined ? { output: input.output } : {}),
                ...(input.supportsImmutableAssets !== undefined
                  ? { supportsImmutableAssets: input.supportsImmutableAssets }
                  : {}),
                ...(input.userCacheHandler !== undefined
                  ? { cacheHandler: input.userCacheHandler }
                  : {}),
                ...(input.userCacheMaxMemorySize !== undefined
                  ? { cacheMaxMemorySize: input.userCacheMaxMemorySize }
                  : {}),
                generateBuildId: () => input.userBuildId,
                experimental: {
                  ...(input.turbopackCache !== undefined
                    ? { turbopackFileSystemCacheForBuild: input.turbopackCache }
                    : {}),
                  serverActions: { allowedOrigins: ["explicit.example.net"] },
                },
              };

              const warn = console.warn;
              console.warn = () => {};
              try {
                if (input.output === "export") {
                  await expect(
                    adapter.modifyConfig!(nextConfig as never, { projectDir } as never),
                  ).rejects.toThrow(/output.*export/i);
                  return;
                }

                const modified = (await adapter.modifyConfig!(
                  nextConfig as never,
                  { projectDir } as never,
                )) as Record<string, any>;

                // compress always disabled
                expect(modified.compress).toBe(false);
                // distDir and assetPrefix preserved untouched
                expect(modified.distDir).toBe(input.distDir);
                expect(modified.assetPrefix).toBe(input.assetPrefix);
                // standalone stripped
                expect(modified.output).toBeUndefined();
                // turbopack root defaults to projectDir
                expect(modified.turbopack?.root).toBe(path.resolve(projectDir));

                // generateBuildId invariant
                const bid = await modified.generateBuildId();
                if (typeof input.userBuildId === "string" && input.userBuildId.length > 0) {
                  expect(bid).toBe(input.userBuildId);
                } else {
                  expect(bid).toMatch(/^b[0-9a-z]+$/);
                  expect(() => assertSafeBuildId(bid)).not.toThrow();
                  expect(() => assertDockerTagSafeBuildId(bid)).not.toThrow();
                }

                // Kill-switch precedence
                expect(modified.supportsImmutableAssets).toBe(
                  input.disableImmutableEnv ? false : (input.supportsImmutableAssets ?? true),
                );
                expect(modified.experimental?.turbopackFileSystemCacheForBuild).toBe(
                  input.disableCacheEnv ? false : (input.turbopackCache ?? true),
                );

                // Cache handler invariants
                const expectedAdapterHandler = path.join(
                  path.resolve(projectDir),
                  ".k8s-adapter",
                  "cache-handler.cjs",
                );
                if (input.cacheEnabled && !input.userCacheHandler) {
                  expect(modified.cacheHandler).toBe(expectedAdapterHandler);
                  expect(existsSync(expectedAdapterHandler)).toBe(true);
                  expect(modified.cacheMaxMemorySize).toBe(0);
                } else {
                  expect(modified.cacheHandler).toBe(input.userCacheHandler);
                  expect(modified.cacheMaxMemorySize).toBe(input.userCacheMaxMemorySize);
                }

                // Server Action allowedOrigins: never auto-promote wildcards
                const origins: string[] =
                  modified.experimental?.serverActions?.allowedOrigins ?? [];
                expect(origins).toContain("explicit.example.net");
                for (const origin of origins) {
                  expect(origin.includes("*")).toBe(false);
                }
                if (!input.gatewayHost.includes("*")) {
                  expect(origins).toContain(normalizeDeploymentHost(input.gatewayHost));
                }
                if (input.envHost && !input.envHost.includes("*")) {
                  expect(origins).toContain(normalizeDeploymentHost(input.envHost));
                }
              } finally {
                console.warn = warn;
              }
            });
          },
        ),
        { numRuns: 30 },
      );
    } finally {
      rmSync(bundleDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("onBuildComplete rejects distDir outside projectDir or equal to projectDir (S20)", async () => {
    const bundleDir = createBundleDir();
    const warn = console.warn;
    console.warn = () => {};
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(".", "", "..", "../outside-dist", "../../elsewhere"),
          async (badDist) => {
            await withTempDir("prop-s20-distdir-", async (baseDir) => {
              const projectDir = path.join(baseDir, "project");
              mkdirSync(projectDir, { recursive: true });
              process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
              process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "prop-key";
              process.env.SOURCE_DATE_EPOCH = "1750000000";
              delete process.env.ADAPTER_K8S_SKIP_STAGING;

              const adapter = createK8sAdapter(baseAdapterConfig());
              const resolvedDist = path.resolve(projectDir, badDist);
              await expect(
                adapter.onBuildComplete!({
                  buildId: "b12345",
                  routing: mockRouting(),
                  outputs: mockOutputs(),
                  projectDir,
                  repoRoot: projectDir,
                  distDir: resolvedDist,
                  config: {},
                  nextVersion: "16.3.8",
                } as never),
              ).rejects.toThrow(/distDir.*must resolve to a child directory INSIDE/i);
            });
          },
        ),
        { numRuns: 10 },
      );
    } finally {
      console.warn = warn;
      rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  it("onBuildComplete rejects distDir overlapping .k8s-adapter or symlinked outside projectDir", async () => {
    const bundleDir = createBundleDir();
    const warn = console.warn;
    console.warn = () => {};
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(".k8s-adapter", ".k8s-adapter/output", "symlink-dist"),
          fc.constantFrom("traced-assets" as const, "shared-image" as const),
          async (badDist, strategy) => {
            await withTempDir("prop-bad-distdir-", async (baseDir) => {
              const projectDir = path.join(baseDir, "project");
              const outsideDist = path.join(baseDir, "outside-dist");
              mkdirSync(projectDir, { recursive: true });
              writeRel(projectDir, "package.json", '{"name":"app"}');
              writeRel(
                projectDir,
                "node_modules/next/package.json",
                '{"name":"next","version":"16.3.8"}',
              );
              writeRel(outsideDist, "BUILD_ID", "b12345");
              writeRel(outsideDist, "server/app/page.js", "module.exports={}");
              writeRel(outsideDist, "host-secret.txt", "SECRET");
              if (badDist === "symlink-dist") {
                symlinkSync(outsideDist, path.join(projectDir, "symlink-dist"));
              }
              if (badDist.startsWith(".k8s-adapter")) {
                writeRel(projectDir, `${badDist}/BUILD_ID`, "b12345");
                writeRel(projectDir, `${badDist}/server/app/page.js`, "module.exports={}");
              }

              process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
              process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "prop-key";
              process.env.SOURCE_DATE_EPOCH = "1750000000";
              delete process.env.ADAPTER_K8S_SKIP_STAGING;

              const adapter = createK8sAdapter(baseAdapterConfig({ containerStrategy: strategy }));
              const resolvedDist = path.resolve(projectDir, badDist);
              await expect(
                adapter.onBuildComplete!({
                  buildId: "b12345",
                  routing: mockRouting(),
                  outputs: mockOutputs({
                    appPages: [
                      mockAppPage({
                        pathname: "/",
                        filePath: path.join(resolvedDist, "server/app/page.js"),
                      }),
                    ],
                  }),
                  projectDir,
                  repoRoot: projectDir,
                  distDir: resolvedDist,
                  config: {},
                  nextVersion: "16.3.8",
                } as never),
              ).rejects.toThrow();
            });
          },
        ),
        { numRuns: 12 },
      );
    } finally {
      console.warn = warn;
      rmSync(bundleDir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("property: isReservedContextDest invariants", () => {
  it("always flags reserved top-level files and anything under config/ regardless of normalization", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "package.json",
          "./package.json",
          "a/../package.json",
          "pool-server.cjs",
          "routing-service.cjs",
          "retention-cleanup.cjs",
          "Dockerfile",
          ".dockerignore",
          "config",
          "./config",
          "config/routing-manifest.json",
          "config/nested/anything.json",
        ),
        (rel) => {
          expect(isReservedContextDest(rel)).toBe(true);
        },
      ),
      { numRuns: 30 },
    );
  });
});
