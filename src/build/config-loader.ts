// src/build/config-loader.ts
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { infrastructurePath, outputDirName } from "../cli/infrastructure-validation.js";
import { applyDefaults, validateConfig } from "../config.js";
import {
  assertSafeImageRegistry,
  assertSafeNamespace,
  assertSafeProjectId,
  assertSafeRegion,
  K8S_NAMESPACE,
} from "../emit/templates/utils.js";
import type { K8sAdapterConfig } from "../types.js";

// Get current directory in a way that works in both ESM and CJS bundles.
// When running unbundled from `src/build/*.ts` under Vitest, resolve back to `src/` so
// sibling lookups (`index.js`, default bundle dir) match the bundled `dist/` layout.
const rawModuleDir =
  typeof import.meta !== "undefined" && import.meta.url
    ? path.dirname(fileURLToPath(import.meta.url))
    : typeof __dirname !== "undefined"
      ? __dirname
      : process.cwd();

export const ADAPTER_MODULE_DIR =
  path.basename(rawModuleDir) === "build" &&
  existsSync(path.join(path.dirname(rawModuleDir), "adapter.ts"))
    ? path.dirname(rawModuleDir)
    : rawModuleDir;

// Output directory matches §18.3 in the design doc
// Variant-scoped: see outputDirName(). A chart is only valid for the target it was emitted for,
// because the routing tier's registry is baked in at build time.
export const OUTPUT_DIR = (): string => `.k8s-adapter/${outputDirName()}`;

// Where the adapter's esbuild bundles (pool-server.cjs, routing-service.cjs,
// cache-handler.cjs) live — next to this module in the published package's dist/.
// ADAPTER_K8S_BUNDLE_DIR overrides it for tests and for running the adapter straight from
// a source checkout, where the bundles sit in dist/ rather than beside adapter.ts.
export function bundleDir(): string {
  return process.env.ADAPTER_K8S_BUNDLE_DIR || ADAPTER_MODULE_DIR;
}

// N50 (review #29). These three bundles used to be read through
// `existsSync(src) ? readFileSync(src) : ""` followed by `if (content) write`. A missing
// bundle (a partial `npm run build`, a renamed esbuild output, a botched package) therefore
// staged a build context whose Dockerfile still `CMD`s the missing file: the image built and
// pushed cleanly and then CrashLoopBackOff'd, with ZERO build-time signal. For the cache
// handler it was worse — `next.config.cacheHandler` was silently dropped, so ISR/PPR-shell
// revalidation stopped being cross-replica while build-metadata still claimed the cache was
// enabled. Lines further down (@next/routing) show this class was already decided: throw.
export function adapterBundlePath(name: string): string {
  const src = path.join(bundleDir(), name);
  if (!existsSync(src)) {
    throw new Error(
      `[adapter-k8s] Missing adapter runtime bundle: ${src}. The emitted image's ` +
        `Dockerfile runs it, so a build without it would push an image that ` +
        `CrashLoopBackOffs with "Cannot find module". Run \`npm run build\` in the adapter ` +
        `package (or reinstall @next-community/adapter-k8s) and rebuild.`,
    );
  }
  return src;
}

export function readAdapterBundle(name: string): string {
  return readFileSync(adapterBundlePath(name), "utf-8");
}

// A Docker tag must match `[\w][\w.-]*` — BUILD_ID_RE (assertSafeBuildId) permits
// `[A-Za-z0-9._-]`, i.e. it accepts ids starting with `.` or `-`, which `docker build -t`
// rejects with "invalid reference format" AFTER a full build. N50 (review #22): with the
// dead build-id generator, ~1 nanoid in 64 started with `-`. Assert the tag charset at the
// same place the build id is validated, so the failure is a build-time message rather than a
// docker error at push time.
// Next pins the BUILD ID to this literal whenever `config.deploymentId` is set (getBuildId,
// next/src/build/index.ts) — "skew protection is enabled and the deployment id will be used
// instead". Every one of the adapter's identities (blue/green resource names, image tags,
// CDN cutover cache-tag, `k8s:<buildId>:` Valkey namespace) derives from the build id, so
// consecutive builds would collide wholesale. Substitute the deploymentId itself: skew
// protection's own contract is that it is unique per deploy.
const NEXT_PINNED_BUILD_ID = "build-TfctsWXpff2fKS";
export function effectiveBuildId(buildId: string, deploymentId: string | undefined): string {
  if (buildId !== NEXT_PINNED_BUILD_ID) return buildId;
  if (!deploymentId) {
    throw new Error(
      `[adapter-k8s] Next pinned the build id to its deploymentId constant but no ` +
        `deploymentId is visible to the adapter. Set next.config \`deploymentId\` (or ` +
        `NEXT_DEPLOYMENT_ID) to a value that is unique per deploy.`,
    );
  }
  // Verbatim when already safe for every sink (docker tag ∩ BUILD_ID_RE, bounded length).
  if (/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(deploymentId) && deploymentId.length <= 63) {
    return deploymentId;
  }
  // Otherwise sanitize deterministically and disambiguate with a content hash — two
  // deploymentIds that sanitize identically must still produce distinct build ids.
  const sanitized = deploymentId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "");
  const hash = createHash("sha256").update(deploymentId).digest("hex").slice(0, 8);
  return `dpl-${sanitized.slice(0, 40)}-${hash}`.replace(/-+/g, "-");
}

export function assertDockerTagSafeBuildId(buildId: string): void {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(buildId)) {
    throw new Error(
      `[adapter-k8s] buildId "${buildId}" cannot be used as a Docker image tag: a tag must ` +
        `match [A-Za-z0-9_][A-Za-z0-9._-]* (it may not start with "." or "-"). The build id ` +
        `is the image tag for every pool image and the routing service. Set generateBuildId ` +
        `in next.config to something that starts with a letter, digit or underscore.`,
    );
  }
}

// N50 (review, Medium): three call sites used a bare `JSON.parse(readFileSync(...))` on
// operator-editable JSON (.k8s-adapter/infrastructure.json, state.json). A hand-edited
// trailing comma surfaced as `SyntaxError: Unexpected token } in JSON at position 214` with
// no filename — and a comment in ensureConfig claimed "onBuildComplete reads the same file
// and surfaces the parse error with context", which it did not do. It does now.
export function readJsonFile(filePath: string, label: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new Error(
      `[adapter-k8s] Could not read ${label} (${filePath}): ${(err as Error).message}`,
    );
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `[adapter-k8s] ${label} is not valid JSON (${filePath}): ${(err as Error).message}. ` +
        `Fix the file, or delete it to regenerate (\`npx adapter-k8s init\` for ` +
        `infrastructure.json).`,
    );
  }
}

export async function writeOutputFile(
  projectDir: string,
  relativePath: string,
  content: string,
  baseDir: string = OUTPUT_DIR(),
  mode?: number,
): Promise<void> {
  const fullPath = path.join(projectDir, baseDir, relativePath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, mode === undefined ? "utf-8" : { encoding: "utf-8", mode });
  // writeFile's mode applies at creation only; tighten explicitly when overwriting an existing file.
  if (mode !== undefined) {
    await chmod(fullPath, mode);
  }
}

// releaseName comes from infrastructure.json (written by init, so it matches the gcloud
// resource names — IP, gateway, etc.) with a project-dir-basename fallback. The fallback
// is capped at 40 chars to mirror assertSafeReleaseName's limit — an over-long directory
// basename otherwise flows into template rendering and fails there with a far less
// actionable error. An all-symbols basename sanitizes to "" — fall back to "nextjs"
// (the `??` on infra.releaseName used to be dead: .replace() never yields null/undefined).
export function deriveReleaseName(projectDir: string): string {
  const infraPath = infrastructurePath(projectDir);
  const infra = existsSync(infraPath)
    ? (readJsonFile(infraPath, "infrastructure.json") as { releaseName?: string })
    : {};
  if (infra.releaseName) return infra.releaseName;
  const rawBase = path.basename(projectDir);
  let derived =
    rawBase
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "-")
      // Cap BEFORE stripping edge hyphens — the slice can land on one.
      .slice(0, 40)
      .replace(/^-+|-+$/g, "") || "nextjs";
  // Kubernetes Services (DNS-1035) and GCP global resources require a leading letter.
  if (!/^[a-z]/.test(derived)) {
    const prefixed = `app-${derived}`.slice(0, 40).replace(/-+$/, "");
    console.warn(
      `[adapter-k8s] Derived releaseName "${derived}" from directory "${rawBase}" starts with a digit; ` +
        `prefixing to "${prefixed}" so Kubernetes Services and GCP resources stay valid. ` +
        `Set an explicit releaseName via \`adapter-k8s init\` or infrastructure.json to override.`,
    );
    derived = prefixed;
  }
  return derived;
}

// A user may paste a URL ("https://App.Example.com/path") where a hostname is expected;
// scheme and path are stripped and the host is lowercased. Callers that populate
// `experimental.serverActions.allowedOrigins` must still filter wildcards (`*.example.com`)
// so a wildcard gateway listener never widens Server Action CSRF trust to sibling subdomains.
export function normalizeDeploymentHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const host = value
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .split("/", 1)[0]
    ?.toLowerCase();
  return host || undefined;
}

export interface AdapterConfigLoader {
  ensureConfig(projectDir: string): Promise<K8sAdapterConfig>;
  getConfig(): K8sAdapterConfig | undefined;
}

export function createAdapterConfigLoader(userConfig?: K8sAdapterConfig): AdapterConfigLoader {
  const userConfigProvided = userConfig !== undefined;
  let config: K8sAdapterConfig | undefined = userConfig;
  let configNormalized = false;

  return {
    getConfig(): K8sAdapterConfig | undefined {
      return config;
    },

    async ensureConfig(projectDir: string): Promise<K8sAdapterConfig> {
      if (!userConfigProvided && config === undefined) {
        // ADAPTER_K8S_CONFIG selects a VARIANT, so one project can carry several targets side by
        // side — `adapter.config.scaleway.mjs` next to `adapter.config.mjs` — instead of swapping
        // one file back and forth. Swapping is how a GKE deploy ends up pushing to the wrong
        // registry: the file that decides the target is mutable global state, and forgetting to
        // restore it is silent until something deploys somewhere unintended.
        //
        // The value is a bare variant NAME (`scaleway`), not a path: it is interpolated into a
        // filename, so a path would let it escape the project directory.
        const variant = process.env.ADAPTER_K8S_CONFIG?.trim();
        if (variant !== undefined && !/^[a-z0-9][-a-z0-9_]*$/i.test(variant)) {
          throw new Error(
            `[adapter-k8s] ADAPTER_K8S_CONFIG=${JSON.stringify(variant)} is not a valid variant ` +
              `name. Use a bare name like "scaleway" (loads adapter.config.scaleway.mjs), not a path.`,
          );
        }
        const suffixes = variant ? [`.${variant}`, ""] : [""];
        // Try to load from project root, preferring the requested variant.
        const configPaths = suffixes.flatMap((s) => [
          path.join(projectDir, `adapter.config${s}.mjs`),
          path.join(projectDir, `adapter.config${s}.ts`),
          path.join(projectDir, `adapter.config${s}.js`),
        ]);

        let loadedFromFile = false;
        for (const p of configPaths) {
          if (existsSync(p)) {
            let mod: { default?: unknown };
            try {
              mod = (await import(pathToFileURL(p).href)) as { default?: unknown };
            } catch (err) {
              throw new Error(
                `[adapter-k8s] Failed to load adapter config from ${p}: ` +
                  `${err instanceof Error ? err.message : String(err)}`,
                { cause: err },
              );
            }
            const exported = mod.default;
            if (!exported || typeof exported !== "object" || Array.isArray(exported)) {
              throw new Error(
                `[adapter-k8s] ${p} loaded but has no usable default export ` +
                  `(expected a config object or a createK8sAdapter() instance).`,
              );
            }
            // Check `Object.hasOwn(exported, "config")` explicitly so wrapped falsy values
            // like `{ config: false }`, `{ config: 0 }`, or `{ config: "" }` fail closed
            // instead of falling through to defaults.
            const candidate: unknown = Object.hasOwn(exported, "config")
              ? (exported as { config?: unknown }).config
              : exported;
            if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
              throw new Error(
                `[adapter-k8s] ${p} default export has an invalid config value ` +
                  `(expected a plain config object).`,
              );
            }
            config = candidate as K8sAdapterConfig;
            loadedFromFile = true;
            break;
          }
        }

        if (!loadedFromFile) {
          console.log("[adapter-k8s] No adapter config found, using defaults");
          config = {
            pools: {
              default: { routes: ["appPages", "appRoutes", "pagesApi", "pages"] },
            },
            provider: {
              gke: {
                gateway: {
                  type: "gateway-api",
                  className: "gke-l7-global-external-managed",
                  hosts: [{ hostname: "localhost", tls: { enabled: false } }],
                },
              },
            },
          };
        }
      }

      if (!configNormalized) {
        // Pass the release name (when derivable) so validateConfig can enforce the
        // COMBINED release+pool length budget — the per-field 40-char caps alone
        // permit composed resource names whose build id truncates away entirely.
        let releaseNameForBudget: string | undefined;
        try {
          releaseNameForBudget = deriveReleaseName(projectDir);
        } catch {
          // Corrupt infrastructure.json — skip the combined check here. onBuildComplete reads
          // the same file through readJsonFile, which names the file and the fix (N50: the
          // comment used to claim that and both readers were bare `JSON.parse`).
        }
        validateConfig(config, releaseNameForBudget);
        config = applyDefaults(config as K8sAdapterConfig);
        configNormalized = true;
      }
      return config as K8sAdapterConfig;
    },
  };
}

export interface ValidatedBuildInfrastructure {
  infra: {
    releaseName?: string;
    namespace?: string;
    containerRegistry?: string;
    projectId?: string;
    region?: string;
  };
  namespace: string;
  imageRegistry: string;
}

export function readValidatedBuildInfrastructure(projectDir: string): ValidatedBuildInfrastructure {
  const infraPath = infrastructurePath(projectDir);
  // N50 (review, Medium): readJsonFile names the file and the remedy — this was a bare
  // JSON.parse whose SyntaxError reached the operator with only a character offset.
  const infra = (
    existsSync(infraPath) ? readJsonFile(infraPath, "infrastructure.json") : {}
  ) as ValidatedBuildInfrastructure["infra"];

  // infrastructure.json is operator/CI-managed state, but a tampered or hand-edited
  // value here flows into helm --set, resource names, and chart YAML — validate at
  // the point of consumption and fail the build rather than emit an unsafe chart.
  const namespace = infra.namespace ?? K8S_NAMESPACE;
  try {
    assertSafeNamespace(namespace);
  } catch (err) {
    throw new Error(
      `[adapter-k8s] Unsafe namespace in .k8s-adapter/infrastructure.json: ${(err as Error).message}`,
    );
  }
  const configuredRegistry = infra.containerRegistry ?? process.env.IMAGE_REGISTRY;
  if (configuredRegistry !== undefined) {
    try {
      assertSafeImageRegistry(configuredRegistry);
    } catch (err) {
      throw new Error(
        `[adapter-k8s] Unsafe image registry from ` +
          `${infra.containerRegistry ? "infrastructure.json containerRegistry" : "the IMAGE_REGISTRY env var"}: ` +
          `${(err as Error).message}`,
      );
    }
  }
  const imageRegistry = configuredRegistry ?? "REGISTRY";

  // projectId/region flow into the extension-chain JSON, which the route-ext
  // ConfigMap template re-interpolates into quoted YAML scalars (service,
  // authority) — validate at the source so a tampered infrastructure.json
  // fails the build instead of injecting into the chart downstream.
  if (infra.projectId !== undefined) {
    try {
      assertSafeProjectId(infra.projectId);
    } catch (err) {
      throw new Error(
        `[adapter-k8s] Unsafe projectId in .k8s-adapter/infrastructure.json: ${(err as Error).message}`,
      );
    }
  }
  if (infra.region !== undefined) {
    try {
      assertSafeRegion(infra.region);
    } catch (err) {
      throw new Error(
        `[adapter-k8s] Unsafe region in .k8s-adapter/infrastructure.json: ${(err as Error).message}`,
      );
    }
  }

  return { infra, namespace, imageRegistry };
}
