// src/cli/emit.ts
//
// `adapter-k8s emit` (alias: `deploy --render-only`) — GitOps PR1, Mode 1 of
// plans/gitops-deployment-strategies.md §4.2, shipping `cutover.mode: none` ONLY.
//
// Runs the PIPELINE-SAFE subset of deploy — A2 fingerprints, B2 collision guards, A6/A7
// image build/push (opt-out --skip-push), A8 digest resolution — and writes a hydrated,
// committable bundle to `.k8s-adapter/gitops/`. NO CLUSTER CONTACT WHATSOEVER: no kubectl,
// no get-credentials, no helm upgrade. The only subprocesses are the container CLI + the
// registry probes (CI is exactly where those belong) and an optional LOCAL `helm template`
// for `manifests/all.yaml`.
//
// Under `cutover.mode: none` the bundle's values pin `activeBuildId` to the PREVIOUS build
// — the deploy.ts buildHelmUpgradeArgs trick (`activeBuildId=${sanitize(previous ?? new)}`),
// performed at VALUES-WRITE time instead of `--set` time, so applying the bundle never
// repoints traffic. The operator cuts over per docs/ci-cd.md (Mode 0 with rendered inputs).
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { gitopsDirName, infrastructurePath, outputDirName } from "./infrastructure-validation.js";
import { assertSafeOperatorKeyPath } from "../build/secrets.js";
import { execCapture, execOrThrow, EXEC_TIMEOUTS, type ExecCaptureResult } from "./exec.js";
import {
  cutoverJobName,
  emitMetadataConfigMapName,
  renderCutoverJob,
  renderCutoverRbac,
  renderEmitMetadataConfigMap,
} from "../emit/templates/cutover-job.js";
import { compositionPlanConfigMapName } from "../emit/templates/composition-plan-configmap.js";
import { internalSecretName, legacyInternalSecretName } from "../emit/templates/internal-secret.js";
import { routeExtJobName } from "../emit/templates/route-ext-update-job.js";
import { chartScaling, invalidationRequested, type PoolScaling } from "./build-policy.js";
import { retentionName } from "../emit/templates/retention.js";
import { renderLifecycleServiceAccountAdmission } from "../emit/templates/service-account-admission.js";
import { resolveContainerCli } from "./container-runtime.js";
import { sanitizeForTerminal } from "./terminal.js";
import { assertCompositionPlanInvocation, loadLocalCompositionPlan } from "./composition-plan.js";
import { cdnTagForBuildId } from "../cdn-tags.js";
import { assertSafeCidrList } from "../config.js";
import { SECRET_CHART_FILES } from "../emit/helm.js";
import { isNativePoolRoutingRoute } from "../emit/native-pool-routing.js";
import { renderExternalSecrets } from "../emit/templates/external-secret.js";
import {
  assertSafeBuildId,
  assertSafeImageRegistry,
  assertSafeNamespace,
  assertSafeSecretName,
  poolResourceNames,
  resolveK8sNamespace,
  routingManifestSnapshotName,
  sanitizeK8sName,
} from "../emit/templates/utils.js";
import {
  assertSafePoolName,
  buildDockerCommands,
  refreshFetchCacheStaging,
} from "../pipeline/images.js";
import { resolveDeployImageDigests } from "../pipeline/digests.js";
import {
  assertBuildIdChangedSinceServing,
  assertDeployablePoolTopology,
  assertNoCrossBuildNameCollision,
  assertNoSelfNameCollision,
  assertTargetFingerprint,
  resolveBuiltTargetPlatform,
} from "../pipeline/fingerprints.js";
import { parsePoolImageLayout } from "../pool-image-layout.js";

/** Bump when the bundle layout changes shape; consumers refuse versions they don't know. */
export const EMIT_VERSION = 1;

export type EmitSecretsMode = "inline" | "external" | "sops";

export interface EmitOptions {
  projectDir: string;
  releaseName: string;
  skipBuild?: boolean;
  skipPush?: boolean;
  /** S23: same fail-closed image-integrity posture (and opt-out) as deploy. */
  allowMutableTags?: boolean;
  /**
   * Same fail-closed NetworkPolicy posture as deploy: without it, `strict: true` (the
   * values default) with no configured nodeCidrs REFUSES to render. With it, the bundle
   * renders `strict: false` and (with no podCidrs either) NO NetworkPolicies at all.
   */
  allowNoNetworkPolicy?: boolean;
  /**
   * The build the bundle's stable Service selectors stay pinned to (`cutover.mode: none`).
   * Explicit flag wins over the prior bundle's emit-metadata.json. Validated with
   * assertSafeBuildId at the point of consumption.
   */
  previousBuild?: string | undefined;
  /**
   * Assert a GENUINE first deploy: selectors render at the NEW build. Never inferred —
   * see resolvePreviousBuildId below (N20's new front door).
   */
  firstDeploy?: boolean;
  /**
   * --previous-bundle <path> (split app/cluster repos — real-cluster gap #7): path to the
   * PRIOR bundle's directory, or directly to its emit-metadata.json, in another repo's
   * checkout (the cluster repo holding committed bundles). AUTHORITATIVE when given: the
   * same-repo lookup at .k8s-adapter/gitops/ is skipped entirely, and a missing or
   * unreadable path is a hard error — never a fallback. Contradicts --first-deploy and
   * --previous-build. See readPreviousBundleMetadata.
   */
  previousBundle?: string;
  /** Default: external — the bundle chart carries no secret material (§3 item 3). */
  secrets?: EmitSecretsMode;
  /**
   * --sops-config <path> (sops mode only): explicit sops config file, passed to every
   * sops invocation as `--config`. Escape hatch for repos whose .sops.yaml does not live
   * on the walk-up path from the bundle directory. Without it, emit walks UP from the
   * bundle directory looking for `.sops.yaml` and runs sops with cwd at that directory,
   * so the repo's own creation_rules (path_regex against the bundle-relative path)
   * govern recipients — emit NEVER passes recipients on argv.
   */
  sopsConfig?: string;
  /**
   * --cutover <none|job> (GitOps PR2, design §4.2). Default "none" — PR1 semantics,
   * byte-identical bundles. "job" sets the chart's cutover.mode values gate: selectors
   * render from previousBuildId, every per-build resource carries the keep-at-birth
   * annotations, and the bundle chart renders the per-build-named cutover Job + its
   * namespace-scoped RBAC + the emit-metadata ConfigMap the Job mounts. The Job is a
   * PLAIN versioned Job (Flux-native, real-cluster gap #4) — applied with the bundle, no
   * Argo hook semantics required for correctness.
   */
  cutover?: "none" | "job";
  /**
   * --cutover-image <name@sha256:…>. Required with `--cutover job`. The Job pod pulls
   * this image; `:latest` and any un-digested tag are refused because the published
   * `ghcr.io/next-community/adapter-k8s-cutover:latest` manifest does not exist and a
   * mutable tag would let a later push change promotion code under a completed Job name.
   */
  cutoverImage?: string;
}

/** The per-bundle facts file — the emit-side analogue of what state.json records per build. */
export interface EmitMetadata {
  emitVersion: number;
  buildId: string;
  previousBuildId: string | null;
  /**
   * The default pool the bundle's `activeDefaultPool` was pinned to (null on first
   * deploy). Recorded so a RE-EMIT of the same build reproduces the same pin: the
   * previous build's default pool exists nowhere else once the prior bundle has been
   * replaced wholesale — `defaultPool` below describes THIS build, and without this
   * field a re-emit after a pool rename silently flipped `activeDefaultPool` to the new
   * build's pool, pairing it with the still-previous `activeBuildId` in the origin
   * Service selector (a pair that matches nothing — zero endpoints at sync time).
   */
  previousDefaultPool?: string | null;
  /** Job cleanup history survives wholesale bundle replacement, bounded to N-1 and N-2. */
  previousPoolTopology?: string[];
  supersededBuild?: { buildId: string; pools: string[] };
  releaseName: string;
  namespace: string;
  registry: string;
  digests: Record<string, string>;
  cdnTag: string;
  poolTopology: string[];
  defaultPool: string;
  targetPlatforms: Record<string, string>;
  secretsMode: EmitSecretsMode;
  /**
   * --secrets sops: the encrypted files written under secrets/ (deterministic names,
   * derived from the chart's secret template filenames). Recorded so the README and a
   * reviewer of the bundle PR can see exactly which files carry encrypted material —
   * and so the determinism caveat (secrets/ is excluded from byte-determinism, see
   * emitBundleSopsSecrets) names its own scope precisely.
   */
  sopsFiles?: string[];
  /**
   * config `imagePullSecrets` baked into every rendered pod spec (from build metadata).
   * Recorded so the bundle README can state the operator prerequisite: these Secrets must
   * exist in the target namespace, delivered by the user's own secrets flow — the bundle
   * never carries them.
   */
  imagePullSecrets?: string[];
  manifests?: { skipped: true; note: string };
  /**
   * GitOps PR2 (`--cutover job`): the bundle's cutover model. Absent means "none" (PR1
   * bundles predate the field). Under "job" the fields below carry what the in-cluster
   * cutover Job's gates need but cannot learn from a chart directory it does not have —
   * the three template-existence probes deploy performs on disk, the portable-origin
   * fact, and the GCP project for CDN invalidation. Recorded ONLY under "job" so
   * mode-none bundles stay byte-identical to PR1 output.
   */
  cutover?: "none" | "job";
  /** Chart renders route-ext-update-job.yaml (D3 gate applies). Job mode only. */
  hasRouteExtJob?: boolean;
  /** Chart renders envoy-extension-policy.yaml (D4/D5 gate applies). Job mode only. */
  hasEnvoyExtensionPolicy?: boolean;
  /** Chart renders cdn-http-filter.yaml (E4 invalidation applies). Job mode only. */
  cdnEnabled?: boolean;
  /** Chart renders origin-service.yaml (the portable origin Service). Job mode only. */
  hasPortableOrigin?: boolean;
  /** Chart renders the stable ext_proc routing Deployment. Job mode only. */
  hasRoutingTier?: boolean;
  /** Chart owns GKE HealthCheckPolicy objects. Job mode only. */
  hasHealthCheckPolicy?: boolean;
  hasRetentionCleanup?: boolean;
  scaling?: PoolScaling;
  invalidateOnDeploy?: boolean;
  /** infra.projectId — E4's gcloud CDN invalidation identity. Job mode only. */
  projectId?: string;
}

/**
 * Read and validate the PRIOR bundle's emit-metadata.json.
 *
 * Fail-closed discipline (N20's front door, review-critical): "the file is unreadable or
 * invalid" and "there is no prior bundle" MUST stay distinct. A present-but-corrupt file
 * throws — treating it as absent would let a truncated checkout render first-deploy
 * semantics against a serving cluster. Returns null only when the file genuinely does not
 * exist.
 */
export function readPriorBundleMetadata(
  bundleDir: string,
  expected: { releaseName: string; namespace: string },
): EmitMetadata | null {
  const metadataPath = path.join(bundleDir, "emit-metadata.json");
  if (!existsSync(metadataPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(metadataPath, "utf-8"));
  } catch (err) {
    throw new Error(
      `The prior bundle's ${metadataPath} exists but is not valid JSON ` +
        `(${err instanceof Error ? err.message : String(err)}). Refusing to emit: an ` +
        `unreadable prior bundle is NOT a first deploy. Restore the file (it is committed ` +
        `with the bundle), or delete the whole bundle directory and re-run with an explicit ` +
        `--previous-build <id> / --first-deploy.`,
    );
  }
  const meta = parsed as Partial<EmitMetadata>;
  if (typeof meta.emitVersion !== "number" || meta.emitVersion > EMIT_VERSION) {
    throw new Error(
      `The prior bundle at ${metadataPath} records emitVersion ` +
        `${JSON.stringify(meta.emitVersion)}, which this CLI does not understand (max ` +
        `${EMIT_VERSION}). Upgrade @next-community/adapter-k8s, or pass --previous-build ` +
        `explicitly.`,
    );
  }
  if (typeof meta.buildId !== "string" || !meta.buildId) {
    throw new Error(
      `The prior bundle at ${metadataPath} has no buildId. Refusing to emit: an invalid ` +
        `prior bundle is NOT a first deploy. Fix or remove the bundle, or pass ` +
        `--previous-build <id> explicitly.`,
    );
  }
  // Validated at the point of consumption: this value lands in values.yaml selectors and
  // resource-name comparisons.
  assertSafeBuildId(meta.buildId);
  if (meta.previousBuildId != null) assertSafeBuildId(meta.previousBuildId);
  // Same rule for the pool names this file can feed into values.activeDefaultPool (the
  // origin Service selector) and the cross-build name comparisons.
  if (meta.defaultPool !== undefined) assertSafePoolName(meta.defaultPool);
  if (meta.previousDefaultPool != null) assertSafePoolName(meta.previousDefaultPool);
  // A bundle emitted for another release/namespace must never supply THIS release's
  // previous build — same cross-wiring hazard the variant-scoped state file closes.
  if (meta.releaseName !== undefined && meta.releaseName !== expected.releaseName) {
    throw new Error(
      `The prior bundle at ${metadataPath} was emitted for release ` +
        `${JSON.stringify(meta.releaseName)}, but this emit targets ` +
        `${JSON.stringify(expected.releaseName)}. Refusing to use its previous-build ` +
        `pointer. Remove the stale bundle or pass --previous-build explicitly.`,
    );
  }
  if (meta.namespace !== undefined) {
    assertSafeNamespace(meta.namespace);
    if (meta.namespace !== expected.namespace) {
      throw new Error(
        `The prior bundle at ${metadataPath} was emitted for namespace ` +
          `${JSON.stringify(meta.namespace)}, but this emit targets ` +
          `${JSON.stringify(expected.namespace)}. Refusing to use its previous-build ` +
          `pointer. Remove the stale bundle or pass --previous-build explicitly.`,
      );
    }
  }
  return meta as EmitMetadata;
}

/**
 * `--previous-bundle <path>` (real-cluster gap #7): read the prior bundle from a FOREIGN
 * checkout — the split app/cluster-repo flow, where the app repo runs CI/emit and the
 * cluster repo holds the committed bundles, so the same-repo lookup at
 * `.k8s-adapter/gitops/` always looks like a first deploy.
 *
 * The path names either the bundle DIRECTORY or its emit-metadata.json directly; both
 * resolve to the same read. Validation is readPriorBundleMetadata — the SAME fail-closed
 * battery the same-repo path runs (wrong release/namespace/emitVersion refusals,
 * previousDefaultPool consumption), not a parallel copy.
 *
 * Fail-closed, stricter than the same-repo lookup: the flag ASSERTS a prior bundle
 * exists, so a missing or unreadable path is a HARD error — never null, never a fallback
 * to the same-repo lookup or to first-deploy semantics. (A wrong --previous-bundle path
 * in CI is exactly the shallow-checkout shape N20 fails closed against.)
 */
export function readPreviousBundleMetadata(
  previousBundlePath: string,
  expected: { releaseName: string; namespace: string },
): EmitMetadata {
  const resolved = path.resolve(previousBundlePath);
  const bundleDir =
    path.basename(resolved) === "emit-metadata.json" ? path.dirname(resolved) : resolved;
  const meta = readPriorBundleMetadata(bundleDir, expected);
  if (meta === null) {
    throw new Error(
      `--previous-bundle ${JSON.stringify(previousBundlePath)} names no prior bundle: ` +
        `${path.join(bundleDir, "emit-metadata.json")} does not exist. The flag asserts a ` +
        `prior bundle — a missing one is NOT a first deploy (a wrong path or a shallow ` +
        `cluster-repo checkout looks exactly like this). Fix the path (it must point at ` +
        `the bundle directory or its emit-metadata.json in the cluster-repo checkout), ` +
        `or — for a genuine first deploy — drop the flag and pass --first-deploy.`,
    );
  }
  return meta;
}

/**
 * Resolve the previous build id for `cutover.mode: none` selector pinning. Precedence:
 *
 *   1. `--previous-build <id>` — explicit, validated;
 *   2. the prior bundle's emit-metadata.json in the output directory (the normal CI flow:
 *      read the last committed bundle). A RE-EMIT of the same build reuses the prior
 *      bundle's OWN previousBuildId, so re-emitting is byte-idempotent (the N50 re-emit
 *      audit) instead of tripping the N14 identical-build guard on its own output;
 *   3. `--first-deploy` — the operator ASSERTS a genuine first deploy; selectors render at
 *      the new build.
 *
 * "No prior bundle found" is NOT "first deploy" — that inference is the N20 incident class
 * arriving through a new door (a shallow/sparse/wrong-directory checkout would render
 * first-deploy semantics against a serving cluster: selectors pinned to the unverified new
 * build, no retained previous build). With none of the three sources this REFUSES.
 */
export function resolvePreviousBuildId(opts: {
  buildId: string;
  previousBuildFlag: string | undefined;
  firstDeploy: boolean;
  priorBundle: EmitMetadata | null;
  bundleDir: string;
}): { previousBuildId: string | null; previousDefaultPool?: string; previousPools?: string[] } {
  const { buildId, previousBuildFlag, firstDeploy, priorBundle, bundleDir } = opts;
  if (previousBuildFlag !== undefined && firstDeploy) {
    throw new Error(
      `--previous-build and --first-deploy contradict each other: one names the serving ` +
        `build, the other asserts nothing is serving. Pass exactly one.`,
    );
  }
  if (previousBuildFlag !== undefined) {
    // H2-equivalent: the value lands in values.yaml selectors and composed-name checks.
    assertSafeBuildId(previousBuildFlag);
    return {
      previousBuildId: previousBuildFlag,
      ...(priorBundle && priorBundle.buildId === previousBuildFlag
        ? {
            previousDefaultPool: priorBundle.defaultPool,
            previousPools: priorBundle.poolTopology,
          }
        : {}),
    };
  }
  if (priorBundle) {
    if (firstDeploy) {
      throw new Error(
        `--first-deploy was passed, but a prior bundle exists at ` +
          `${path.join(bundleDir, "emit-metadata.json")} (build "${priorBundle.buildId}"). ` +
          `A first deploy and an existing bundle contradict each other — if the release ` +
          `really is gone, delete the bundle directory first; otherwise drop --first-deploy.`,
      );
    }
    if (priorBundle.buildId === buildId) {
      // Re-emit of the same build: reproduce the same bundle, byte-identical. The
      // previous build's default pool comes from the prior bundle's OWN recorded pin
      // (previousDefaultPool) — its `defaultPool` describes THIS build, and falling back
      // to it after a pool rename would flip activeDefaultPool to the new build's pool
      // while activeBuildId stays at the previous build: an origin-Service selector pair
      // that matches nothing. The poolTopology likewise describes THIS build, so the
      // cross-build collision check has nothing new to compare.
      return {
        previousBuildId: priorBundle.previousBuildId,
        ...(priorBundle.previousDefaultPool != null
          ? { previousDefaultPool: priorBundle.previousDefaultPool }
          : {}),
      };
    }
    return {
      previousBuildId: priorBundle.buildId,
      previousDefaultPool: priorBundle.defaultPool,
      previousPools: priorBundle.poolTopology,
    };
  }
  if (firstDeploy) return { previousBuildId: null };
  throw new Error(
    `Cannot determine the previous build: no --previous-build flag was given and no prior ` +
      `bundle exists at ${path.join(bundleDir, "emit-metadata.json")}. Refusing to infer a ` +
      `first deploy — a shallow or wrong-directory checkout looks exactly like this, and ` +
      `rendering first-deploy semantics against a serving cluster pins the Service ` +
      `selectors to the unverified new build (the N20 incident class). If this genuinely ` +
      `is the first deploy of this release, assert it with --first-deploy; otherwise pass ` +
      `--previous-build <id> or run emit where the prior bundle is checked out.`,
  );
}

/**
 * Walk UP from `startDir` looking for `.sops.yaml` — the repo's sops config, whose
 * creation_rules select the encryption recipients. Returns the config file's absolute
 * path, or null when no directory on the walk has one. The walk starts at the bundle
 * directory (which need not exist yet) so a `.sops.yaml` at the repo root, or anywhere
 * between it and the bundle, governs — the same discovery sops itself performs from its
 * cwd.
 */
export function findSopsConfig(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, ".sops.yaml");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * `--secrets sops`: encrypt the chart's secret manifests into `<bundle>/secrets/` as
 * `<name>.sops.yaml`, via the sops CLI, honoring the repo's `.sops.yaml` creation_rules.
 *
 * Recipient discipline: emit NEVER passes recipients on argv. sops runs with cwd at the
 * config's directory and a config-relative file path, so the repo's own creation_rules
 * (path_regex) pick the age/PGP/KMS recipients — exactly what they do for every other
 * secret in the repo.
 *
 * Fail-closed: any sops failure removes the file being worked on and throws — a bundle
 * NEVER carries plaintext secrets as a fallback (the plaintext exists on disk only for
 * the moment between write and encrypt, mode 0600, and is deleted on every error path).
 *
 * Determinism: sops embeds fresh data keys and MACs on every encryption, so secrets/ can
 * NOT be byte-deterministic across re-encryptions and is excluded from the bundle's
 * byte-determinism guarantee. To keep the re-emit diff quiet in the common case, an
 * existing encrypted file is REUSED when sops can still decrypt it (recipients unchanged)
 * and its plaintext matches what this emit would encrypt; when decryption fails
 * (recipients rotated, key unavailable) or the plaintext differs, it is re-encrypted.
 * The comparison is decrypt-to-decrypt: sops re-serializes YAML on decrypt (indent,
 * quoting), so the template plaintext is round-tripped through sops encrypt+decrypt and
 * compared against the prior file's decrypt output — both sides normalized by the same
 * serializer. A false mismatch merely costs one re-encryption, never correctness.
 */
const SOPS_VOLATILE_TOP_KEYS = new Set(["lastmodified", "mac", "version"]);
const SOPS_VOLATILE_RECIPIENT_KEYS = new Set(["enc", "created_at"]);
const SOPS_KNOWN_PROVIDER_KEYS = new Set(["kms", "gcp_kms", "azure_kv", "hc_vault", "age", "pgp"]);
const SOPS_POLICY_SCALAR_KEYS = new Set([
  "shamir_threshold",
  "encrypted_regex",
  "unencrypted_regex",
  "encrypted_suffix",
  "unencrypted_suffix",
  "encrypted_comment_regex",
  "unencrypted_comment_regex",
  "mac_only_encrypted",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripYamlComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === "'") quote = null;
    } else {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function splitYamlMappingLine(content: string): { key: string; rest: string } | null {
  let i = 0;
  let key: string;
  if (content[0] === '"') {
    i = 1;
    let escaped = false;
    while (i < content.length) {
      const ch = content[i]!;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      i++;
    }
    if (i >= content.length || content[i] !== '"') return null;
    try {
      key = JSON.parse(content.slice(0, i + 1)) as string;
    } catch {
      return null;
    }
    i++;
    while (i < content.length && content[i] === " ") i++;
    if (content[i] !== ":") return null;
  } else if (content[0] === "'") {
    i = 1;
    let out = "";
    while (i < content.length) {
      if (content[i] === "'" && content[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      if (content[i] === "'") break;
      out += content[i]!;
      i++;
    }
    if (i >= content.length || content[i] !== "'") return null;
    key = out;
    i++;
    while (i < content.length && content[i] === " ") i++;
    if (content[i] !== ":") return null;
  } else {
    let colonIdx = -1;
    for (let j = 0; j < content.length; j++) {
      if (content[j] === ":" && (j + 1 === content.length || /\s/.test(content[j + 1]!))) {
        colonIdx = j;
        break;
      }
    }
    if (colonIdx <= 0) return null;
    key = content.slice(0, colonIdx).trim();
    if (!key || key.startsWith("&") || key.startsWith("*") || key.startsWith("!")) return null;
    i = colonIdx;
  }
  const afterColon = content.slice(i + 1);
  if (afterColon.length > 0 && !/^\s/.test(afterColon)) return null;
  return { key, rest: stripYamlComment(afterColon.trim()) };
}

function parseYamlScalar(raw: string): { ok: true; value: unknown } | { ok: false } {
  const s = stripYamlComment(raw).trim();
  if (s === "" || s === "null" || s === "~" || s === "Null" || s === "NULL") {
    return { ok: true, value: null };
  }
  if (s === "[]") return { ok: true, value: [] };
  if (s === "{}") return { ok: true, value: {} };
  // Reject YAML anchors, aliases, and explicit tags — fail closed to force re-encryption.
  if (s.startsWith("&") || s.startsWith("*") || s.startsWith("!")) return { ok: false };
  if (s === "true" || s === "True" || s === "TRUE") return { ok: true, value: true };
  if (s === "false" || s === "False" || s === "FALSE") return { ok: true, value: false };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return { ok: true, value: Number(s) };
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) return { ok: false };
    try {
      return { ok: true, value: JSON.parse(s) };
    } catch {
      return { ok: false };
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) return { ok: false };
    const inner = s.slice(1, -1);
    let out = "";
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === "'") {
        if (inner[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        return { ok: false };
      }
      out += inner[i]!;
    }
    return { ok: true, value: out };
  }
  if (s.startsWith("[") || s.startsWith("{")) {
    try {
      return { ok: true, value: JSON.parse(s) };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, value: s };
}

function isBlockScalarHeader(s: string): boolean {
  return /^[|>](?:[+-]?[1-9]?|[1-9]?[+-]?)$/.test(s);
}

interface YamlCursor {
  lines: string[];
  idx: number;
}

function lineIndent(line: string): number {
  let i = 0;
  while (i < line.length && line[i] === " ") i++;
  return i;
}

function skipBlankAndComments(cur: YamlCursor): void {
  while (cur.idx < cur.lines.length) {
    const line = cur.lines[cur.idx]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      cur.idx++;
      continue;
    }
    break;
  }
}

function consumeBlockScalar(cur: YamlCursor, parentIndent: number): string {
  const chunks: string[] = [];
  let blockIndent: number | null = null;
  while (cur.idx < cur.lines.length) {
    const line = cur.lines[cur.idx]!;
    if (line.trim() === "") {
      chunks.push("");
      cur.idx++;
      continue;
    }
    const ind = lineIndent(line);
    if (ind <= parentIndent) break;
    if (blockIndent === null) blockIndent = ind;
    if (ind < blockIndent) break;
    chunks.push(line.slice(blockIndent));
    cur.idx++;
  }
  return chunks.join("\n");
}

function parseYamlBlock(
  cur: YamlCursor,
  minIndent: number,
): { ok: true; value: unknown } | { ok: false } {
  skipBlankAndComments(cur);
  if (cur.idx >= cur.lines.length) return { ok: true, value: null };
  const firstLine = cur.lines[cur.idx]!;
  if (firstLine.includes("\t") && /^\s*\t/.test(firstLine)) return { ok: false };
  const indent = lineIndent(firstLine);
  if (indent < minIndent) return { ok: true, value: null };
  const trimmed = firstLine.slice(indent);
  if (trimmed === "-" || trimmed.startsWith("- ")) {
    return parseYamlSequence(cur, indent);
  }
  return parseYamlMapping(cur, indent);
}

function parseYamlSequence(
  cur: YamlCursor,
  seqIndent: number,
): { ok: true; value: unknown[] } | { ok: false } {
  const items: unknown[] = [];
  while (cur.idx < cur.lines.length) {
    skipBlankAndComments(cur);
    if (cur.idx >= cur.lines.length) break;
    const line = cur.lines[cur.idx]!;
    if (/^\s*\t/.test(line)) return { ok: false };
    const ind = lineIndent(line);
    if (ind < seqIndent) break;
    if (ind > seqIndent) return { ok: false };
    const rest = line.slice(ind);
    if (rest !== "-" && !rest.startsWith("- ")) break;
    const afterDash = rest.slice(1);
    const trimmedAfterDash = stripYamlComment(afterDash.trim());
    cur.idx++;

    if (trimmedAfterDash === "") {
      const child = parseYamlBlock(cur, seqIndent + 1);
      if (!child.ok) return child;
      items.push(child.value);
      continue;
    }

    if (isBlockScalarHeader(trimmedAfterDash)) {
      items.push(consumeBlockScalar(cur, seqIndent));
      continue;
    }

    // Inline mapping inside a sequence item: `- recipient: age1...\n  enc: ...`
    const inlineLeadSpaces = afterDash.length - afterDash.trimStart().length;
    const itemIndent = seqIndent + 1 + inlineLeadSpaces;
    const mapEntry = splitYamlMappingLine(afterDash.trimStart());
    if (mapEntry) {
      if (mapEntry.key === "<<") return { ok: false };
      const obj: Record<string, unknown> = {};
      if (mapEntry.rest === "") {
        const child = parseYamlBlock(cur, itemIndent + 1);
        if (!child.ok) return child;
        obj[mapEntry.key] = child.value;
      } else if (isBlockScalarHeader(mapEntry.rest)) {
        obj[mapEntry.key] = consumeBlockScalar(cur, itemIndent);
      } else {
        const scalar = parseYamlScalar(mapEntry.rest);
        if (!scalar.ok) return scalar;
        obj[mapEntry.key] = scalar.value;
      }
      // Continue reading sibling keys indented at `itemIndent`.
      skipBlankAndComments(cur);
      if (cur.idx < cur.lines.length && lineIndent(cur.lines[cur.idx]!) === itemIndent) {
        const siblings = parseYamlMapping(cur, itemIndent);
        if (!siblings.ok) return siblings;
        Object.assign(obj, siblings.value);
      }
      items.push(obj);
      continue;
    }

    const scalar = parseYamlScalar(trimmedAfterDash);
    if (!scalar.ok) return scalar;
    items.push(scalar.value);
  }
  return { ok: true, value: items };
}

function parseYamlMapping(
  cur: YamlCursor,
  mapIndent: number,
): { ok: true; value: Record<string, unknown> } | { ok: false } {
  const obj: Record<string, unknown> = {};
  while (cur.idx < cur.lines.length) {
    skipBlankAndComments(cur);
    if (cur.idx >= cur.lines.length) break;
    const line = cur.lines[cur.idx]!;
    if (/^\s*\t/.test(line)) return { ok: false };
    const ind = lineIndent(line);
    if (ind < mapIndent) break;
    if (ind > mapIndent) return { ok: false };
    const content = line.slice(ind);
    if (content === "-" || content.startsWith("- ")) break;
    const entry = splitYamlMappingLine(content);
    if (!entry || entry.key === "<<") return { ok: false };
    cur.idx++;

    if (entry.rest === "") {
      skipBlankAndComments(cur);
      if (cur.idx < cur.lines.length) {
        const nextLine = cur.lines[cur.idx]!;
        const nextInd = lineIndent(nextLine);
        const nextTrimmed = nextLine.slice(nextInd);
        // YAML allows block sequences at the SAME indent as their mapping key (e.g. `age:\n- recipient: ...`).
        if (nextInd === mapIndent && (nextTrimmed === "-" || nextTrimmed.startsWith("- "))) {
          const seq = parseYamlSequence(cur, mapIndent);
          if (!seq.ok) return seq;
          obj[entry.key] = seq.value;
          continue;
        }
        if (nextInd > mapIndent) {
          const child = parseYamlBlock(cur, nextInd);
          if (!child.ok) return child;
          obj[entry.key] = child.value;
          continue;
        }
      }
      obj[entry.key] = null;
    } else if (isBlockScalarHeader(entry.rest)) {
      obj[entry.key] = consumeBlockScalar(cur, mapIndent);
    } else {
      const scalar = parseYamlScalar(entry.rest);
      if (!scalar.ok) return scalar;
      obj[entry.key] = scalar.value;
    }
  }
  return { ok: true, value: obj };
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) sorted[key] = canonicalizeJsonValue(v);
    }
    return sorted;
  }
  return value;
}

function canonicalizeRecipientList(raw: unknown): { ok: true; entries: unknown[] } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, entries: [] };
  if (!Array.isArray(raw)) return { ok: false };
  const serialized = new Set<string>();
  const canonicalEntries: Array<{ key: string; value: unknown }> = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) return { ok: false };
    const identity: Record<string, unknown> = {};
    for (const k of Object.keys(item).sort()) {
      if (SOPS_VOLATILE_RECIPIENT_KEYS.has(k)) continue;
      const v = item[k];
      if (v !== undefined && v !== null) {
        identity[k] = canonicalizeJsonValue(v);
      }
    }
    // A recipient entry carrying only volatile fields (`enc`/`created_at`) cannot prove identity.
    if (Object.keys(identity).length === 0) return { ok: false };
    const serializedKey = JSON.stringify(identity);
    if (!serialized.has(serializedKey)) {
      serialized.add(serializedKey);
      canonicalEntries.push({ key: serializedKey, value: identity });
    }
  }
  canonicalEntries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { ok: true, entries: canonicalEntries.map((e) => e.value) };
}

function canonicalizeKeyGroup(
  group: unknown,
): { ok: true; value: Record<string, unknown>; count: number } | { ok: false } {
  if (!isPlainRecord(group)) return { ok: false };
  const providers: Record<string, unknown> = {};
  let count = 0;
  for (const key of Object.keys(group).sort()) {
    const val = group[key];
    if (val === null || val === undefined) continue;
    if (SOPS_KNOWN_PROVIDER_KEYS.has(key) || Array.isArray(val)) {
      const list = canonicalizeRecipientList(val);
      if (!list.ok) return { ok: false };
      if (list.entries.length > 0) {
        providers[key] = list.entries;
        count += list.entries.length;
      }
    } else {
      // Preserve any unknown non-null group policy property rather than ignoring it.
      providers[key] = canonicalizeJsonValue(val);
    }
  }
  if (count === 0) return { ok: false };
  return { ok: true, value: providers, count };
}

function parseSopsMetadataBlock(document: string): Record<string, unknown> | null {
  const trimmed = document.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { sops?: unknown };
      return isPlainRecord(parsed?.sops) ? parsed.sops : null;
    } catch {
      return null;
    }
  }

  const lines = document.replace(/\r\n/g, "\n").split("\n");
  let docSeparators = 0;
  let sopsLineIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^---\s*(?:#.*)?$/.test(line)) {
      docSeparators++;
      // Fail closed on multi-document YAML streams.
      if (docSeparators > 1) return null;
      continue;
    }
    if (/^sops:\s*(?:#.*)?$/.test(line)) {
      // Fail closed if multiple top-level `sops:` blocks appear.
      if (sopsLineIdx !== -1) return null;
      sopsLineIdx = i;
    }
  }
  if (sopsLineIdx === -1) return null;

  const blockLines: string[] = [];
  for (let i = sopsLineIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\.\.\.\s*(?:#.*)?$/.test(line)) break;
    if (line.trim() !== "" && !line.startsWith(" ") && !line.startsWith("#")) {
      // Another column-0 key (or second document separator) ends the `sops:` block.
      if (/^---\s*(?:#.*)?$/.test(line)) return null;
      break;
    }
    blockLines.push(line);
  }

  const cur: YamlCursor = { lines: blockLines, idx: 0 };
  const parsed = parseYamlBlock(cur, 1);
  if (!parsed.ok || !isPlainRecord(parsed.value)) return null;
  skipBlankAndComments(cur);
  if (cur.idx < cur.lines.length) return null;
  return parsed.value;
}

/**
 * Extract a canonical fingerprint of the effective SOPS recipient & encryption-scope policy
 * from an encrypted YAML (or JSON) document's `sops:` metadata block.
 *
 * Volatile per-encryption fields (`enc`, `created_at`, `mac`, `lastmodified`, `version`) are
 * excluded while all recipient identities (`kms`, `gcp_kms`, `azure_kv`, `hc_vault`, `age`,
 * `pgp`, `key_groups`, and any unknown provider lists) and policy directives (`shamir_threshold`,
 * `encrypted_regex`, `unencrypted_regex`, `encrypted_suffix`, `unencrypted_suffix`, etc.) are
 * canonicalized so reordering recipients preserves equality while adding, revoking, or modifying
 * any recipient or policy produces a distinct fingerprint.
 *
 * Fails closed (`null`) if the `sops:` block is missing, malformed, ambiguous, or has zero
 * recipients — callers must re-encrypt rather than reuse ciphertext when `null` is returned.
 */
export function extractSopsRecipientPolicy(document: string): string | null {
  const sops = parseSopsMetadataBlock(document);
  if (!sops) return null;

  const providers: Record<string, unknown> = {};
  const policyDirectives: Record<string, unknown> = {};
  const extraMetadata: Record<string, unknown> = {};
  let totalRecipients = 0;

  for (const key of Object.keys(sops).sort()) {
    if (SOPS_VOLATILE_TOP_KEYS.has(key)) continue;
    const val = sops[key];
    if (val === null || val === undefined) continue;

    if (key === "key_groups") {
      if (!Array.isArray(val)) return null;
      if (val.length === 0) continue;
      const canonicalGroups: Array<{ key: string; value: Record<string, unknown> }> = [];
      for (const group of val) {
        const parsedGroup = canonicalizeKeyGroup(group);
        if (!parsedGroup.ok) return null;
        totalRecipients += parsedGroup.count;
        canonicalGroups.push({
          key: JSON.stringify(parsedGroup.value),
          value: parsedGroup.value,
        });
      }
      canonicalGroups.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      policyDirectives.key_groups = canonicalGroups.map((g) => g.value);
      continue;
    }

    if (SOPS_KNOWN_PROVIDER_KEYS.has(key)) {
      const list = canonicalizeRecipientList(val);
      if (!list.ok) return null;
      if (list.entries.length > 0) {
        providers[key] = list.entries;
        totalRecipients += list.entries.length;
      }
      continue;
    }

    if (SOPS_POLICY_SCALAR_KEYS.has(key)) {
      if (val !== "" && val !== false && val !== 0) {
        policyDirectives[key] = canonicalizeJsonValue(val);
      }
      continue;
    }

    // Unknown top-level sops key: if it looks like a new provider array of recipient objects,
    // canonicalize it as a provider list; otherwise preserve it verbatim so we never ignore it.
    if (Array.isArray(val)) {
      if (val.length === 0) continue;
      const list = canonicalizeRecipientList(val);
      if (list.ok) {
        providers[key] = list.entries;
        totalRecipients += list.entries.length;
      } else {
        extraMetadata[key] = canonicalizeJsonValue(val);
      }
    } else {
      extraMetadata[key] = canonicalizeJsonValue(val);
    }
  }

  if (totalRecipients === 0) return null;
  return JSON.stringify({
    providers,
    policy: policyDirectives,
    ...(Object.keys(extraMetadata).length > 0 ? { extra: extraMetadata } : {}),
  });
}

export async function emitBundleSopsSecrets(opts: {
  bundleDir: string;
  /**
   * Final logical bundle directory used for `.sops.yaml` `creation_rules.path_regex` matching
   * when assembling into a temporary staging directory before atomic swap. Defaults to
   * `bundleDir` for direct callers and tests.
   */
  logicalBundleDir?: string;
  /** `fileName` is the chart template's basename minus .yaml (e.g. "internal-secret"). */
  sources: Array<{ fileName: string; plaintext: string }>;
  /** Prior bundle's encrypted files (name → bytes), captured before the wholesale rm. */
  prior: Map<string, string>;
  config: { configPath: string; explicit: boolean };
}): Promise<string[]> {
  const { bundleDir, sources, prior, config } = opts;
  const logicalBundleDir = opts.logicalBundleDir ?? bundleDir;
  const useFilenameOverride = path.resolve(logicalBundleDir) !== path.resolve(bundleDir);
  const configDir = path.dirname(config.configPath);
  // `--config` only when the operator named one explicitly; otherwise sops discovers the
  // .sops.yaml from its cwd, exactly like a human running sops in the repo.
  const configArgs = config.explicit ? ["--config", config.configPath] : [];
  const secretsDir = path.join(bundleDir, "secrets");
  mkdirSync(secretsDir, { recursive: true });
  const written: string[] = [];
  for (const { fileName, plaintext } of sources) {
    const outName = `${fileName}.sops.yaml`;
    const outPath = path.join(secretsDir, outName);
    const relPath = path.relative(configDir, outPath);
    const logicalRelPath = path.relative(
      configDir,
      path.join(logicalBundleDir, "secrets", outName),
    );
    const filenameOverrideArgs = useFilenameOverride ? ["--filename-override", logicalRelPath] : [];
    const priorBody = prior.get(outName);
    if (priorBody !== undefined) {
      // Re-emit path: keep the prior encrypted file ONLY when BOTH its decrypted plaintext
      // AND its effective SOPS recipient/encryption policy match a fresh encryption under the
      // current `.sops.yaml` rules. Comparing decrypt-to-decrypt alone is unsafe across recipient
      // rotations (`A -> A+B` would drop B, and `A+B -> A` would leave revoked B able to decrypt).
      // sops re-serializes YAML on decrypt (indent, quoting), so both sides pass through sops's
      // own serializer. Any parse, decrypt, or policy mismatch fails closed by re-encrypting below.
      writeFileSync(outPath, priorBody, { mode: 0o600 });
      const priorPolicy = extractSopsRecipientPolicy(priorBody);
      const decPrior =
        priorPolicy !== null
          ? await execCapture("sops", [...configArgs, "--decrypt", relPath], {
              cwd: configDir,
              timeoutMs: EXEC_TIMEOUTS.kubectl,
            }).catch(() => null)
          : null;
      if (priorPolicy !== null && decPrior && decPrior.exitCode === 0) {
        // Always pass `--filename-override <logicalRelPath>` for the temp probe file so the
        // repo's creation_rules path_regex evaluates against the real `secrets/<name>.sops.yaml`
        // target path even when `logicalBundleDir === bundleDir`.
        const tmpName = `${fileName}.reemit-check.sops.yaml`;
        const tmpPath = path.join(secretsDir, tmpName);
        const tmpRel = path.relative(configDir, tmpPath);
        const probeOverrideArgs = ["--filename-override", logicalRelPath];
        try {
          writeFileSync(tmpPath, plaintext, { mode: 0o600 });
          const encTmp = await execCapture(
            "sops",
            [...configArgs, "--encrypt", ...probeOverrideArgs, tmpRel],
            {
              cwd: configDir,
              timeoutMs: EXEC_TIMEOUTS.kubectl,
            },
          ).catch(() => null);
          const candidatePolicy =
            encTmp && encTmp.exitCode === 0 && /^sops:/m.test(encTmp.stdout)
              ? extractSopsRecipientPolicy(encTmp.stdout)
              : null;
          if (encTmp && candidatePolicy !== null && candidatePolicy === priorPolicy) {
            writeFileSync(tmpPath, encTmp.stdout, { mode: 0o600 });
            const decTmp = await execCapture("sops", [...configArgs, "--decrypt", tmpRel], {
              cwd: configDir,
              timeoutMs: EXEC_TIMEOUTS.kubectl,
            }).catch(() => null);
            if (decTmp && decTmp.exitCode === 0 && decTmp.stdout === decPrior.stdout) {
              written.push(`secrets/${outName}`);
              continue;
            }
          }
        } finally {
          rmSync(tmpPath, { force: true });
        }
      }
      rmSync(outPath, { force: true });
    }
    // Fresh encryption. Pass `--filename-override <logicalRelPath>` when staging into a temp
    // dir so the repo's creation_rules path_regex matches the final logical bundle path;
    // capture stdout instead of --in-place so a failed run leaves nothing to clean but our
    // own write (deleted on every error path).
    writeFileSync(outPath, plaintext, { mode: 0o600 });
    let enc: ExecCaptureResult;
    try {
      enc = await execCapture(
        "sops",
        [...configArgs, "--encrypt", ...filenameOverrideArgs, relPath],
        {
          cwd: configDir,
          timeoutMs: EXEC_TIMEOUTS.kubectl,
        },
      );
    } catch (err) {
      rmSync(outPath, { force: true });
      throw new Error(
        `sops --encrypt could not run for ${outName}: ` +
          `${err instanceof Error ? err.message : String(err)}. The plaintext was removed — ` +
          `a bundle never carries unencrypted secrets.`,
      );
    }
    // The `sops:` metadata block is what makes the file decryptable at all — output
    // without it (or an empty output) is not an encrypted file, whatever the exit code.
    if (enc.exitCode !== 0 || !/^sops:/m.test(enc.stdout)) {
      rmSync(outPath, { force: true });
      throw new Error(
        `sops --encrypt failed for ${outName} (exit ${enc.exitCode})` +
          (enc.stderr.trim() ? `: ${sanitizeForTerminal(enc.stderr.trim())}` : "") +
          (enc.exitCode === 0 ? ` — output carries no sops metadata block` : "") +
          `. The plaintext was removed — emit never falls back to writing unencrypted ` +
          `secrets. Check the repo's .sops.yaml creation_rules cover ` +
          `secrets/${outName} and that the recipients' keys are available.`,
      );
    }
    writeFileSync(outPath, enc.stdout, { mode: 0o600 });
    written.push(`secrets/${outName}`);
  }
  return written;
}

/** Recursively list files under `dir` as sorted relative paths (deterministic order). */
function listFilesRecursive(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRecursive(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

const CUTOVER_IMAGE_DIGEST_RE = /^.+@sha256:[a-fA-F0-9]{64}$/;

/**
 * Job-mode cutover images must be digest-pinned. `:latest` is the chart default and is
 * neither published nor immutable — a Job that pulled it would ImagePullBackOff, and a
 * later retag would change promotion code under a completed Job name.
 */
export function assertDigestPinnedCutoverImage(image: string): void {
  if (!CUTOVER_IMAGE_DIGEST_RE.test(image.trim())) {
    throw new Error(
      `--cutover job requires a digest-pinned cutover image (name@sha256:<64 hex>), ` +
        `got ${JSON.stringify(image)}. The chart default ` +
        `ghcr.io/next-community/adapter-k8s-cutover:latest is mutable and is not published. ` +
        `Build one from this repo's docker/cutover-job.Dockerfile (npm run build first), ` +
        `push it, and pass the pushed digest via --cutover-image (or ADAPTER_K8S_CUTOVER_IMAGE).`,
    );
  }
}

/**
 * Parse the chart's values.yaml (a comment header + a JSON body — see renderValuesYaml)
 * into { header, values } so emit can pin digests/CIDRs/activeBuildId and re-serialize in
 * the identical format.
 */
export function parseChartValues(content: string): {
  header: string;
  values: Record<string, unknown>;
} {
  const jsonStart = content.indexOf("{");
  if (jsonStart === -1) {
    throw new Error(
      `The chart's values.yaml has no JSON body — it was not generated by this adapter's ` +
        `renderValuesYaml. Re-run the build (adapter-k8s emits values as JSON-with-header).`,
    );
  }
  return {
    header: content.slice(0, jsonStart),
    values: JSON.parse(content.slice(jsonStart)) as Record<string, unknown>,
  };
}

/**
 * Secret templates normally pass through Helm, but SOPS-mode Secrets are decrypted and
 * applied as plain manifests. The generated dispatch Secret has one intentional Helm block:
 * reconciler prune annotations that exist only for job-mode bundles. Resolve that known block
 * here before rejecting every other Helm action (which could be an escaped credential value).
 *
 * Keep this deliberately narrow. Treating arbitrary Helm templates as plain YAML would make a
 * Secret look valid while silently changing its value or metadata at apply time.
 */
function materializeSopsSecretTemplate(template: string, cutoverMode: "none" | "job"): string {
  const jobModeBlock =
    /^([ \t]*)\{\{- if and \.Values\.cutover \(eq \.Values\.cutover\.mode "job"\) \}\}\r?\n([\s\S]*?)^\1\{\{- end \}\}\r?\n/gm;
  return template.replace(jobModeBlock, (_match, _indent: string, body: string) =>
    cutoverMode === "job" ? body : "",
  );
}

export async function runEmit(options: EmitOptions): Promise<void> {
  const {
    projectDir,
    releaseName,
    skipBuild,
    skipPush,
    allowMutableTags,
    allowNoNetworkPolicy,
    previousBuild,
    firstDeploy,
    previousBundle,
  } = options;
  const cutoverMode: "none" | "job" = options.cutover ?? "none";
  if (cutoverMode !== "none" && cutoverMode !== "job") {
    throw new Error(
      `Invalid --cutover mode ${JSON.stringify(cutoverMode as string)}: expected "none" ` +
        `(default — the sync never repoints traffic; the operator cuts over per ` +
        `docs/ci-cd.md) or "job" (the bundle chart renders the in-cluster cutover Job).`,
    );
  }
  // Preflight `--cutover-image` BEFORE `next build` / `docker push` so a missing or mutable
  // image fails immediately instead of wasting minutes and pushing images first.
  const preflightCutoverImage =
    options.cutoverImage?.trim() || process.env.ADAPTER_K8S_CUTOVER_IMAGE?.trim() || "";
  if (cutoverMode === "job") {
    assertDigestPinnedCutoverImage(preflightCutoverImage);
  }
  // --previous-bundle contradictions — refused HERE, before any build/push cost. Each
  // pair has two sources of truth for the same fact; guessing which wins is exactly how
  // a CI variable typo turns into wrong selector semantics.
  if (previousBundle !== undefined && firstDeploy) {
    throw new Error(
      `--previous-bundle and --first-deploy contradict each other: one names a checkout ` +
        `holding the prior bundle, the other asserts no prior deploy exists. Pass exactly ` +
        `one.`,
    );
  }
  if (previousBundle !== undefined && previousBuild !== undefined) {
    throw new Error(
      `--previous-bundle and --previous-build were both given — two sources of truth for ` +
        `the previous build. Pass exactly one: --previous-bundle reads (and validates) the ` +
        `prior bundle's emit-metadata.json; --previous-build pins a bare id.`,
    );
  }
  const secretsMode: EmitSecretsMode = options.secrets ?? "external";
  if (secretsMode !== "external" && secretsMode !== "inline" && secretsMode !== "sops") {
    throw new Error(
      `Invalid --secrets mode ${JSON.stringify(secretsMode as string)}: expected "external" ` +
        `(default — the bundle chart carries no secret material), "sops" (encrypt the secret ` +
        `manifests into secrets/ with the repo's .sops.yaml creation rules), or "inline" ` +
        `(verbatim chart, for private repos, loudly warned about).`,
    );
  }

  // PR1 review note #2 (design §4.2 "determinism trap"): the modes that EMBED secret
  // material in the bundle (inline, sops) need the dispatch secret to be REPRODUCIBLE.
  // deriveInternalSecret (adapter.ts) is an HMAC of "<release>\0<buildId>" under a key
  // from ADAPTER_K8S_INTERNAL_SECRET_KEY or .k8s-adapter/internal-secret.key — and when
  // NEITHER exists the build MINTS a fresh random key. A fresh CI checkout is exactly that
  // case: every emit of the same build would then derive a DIFFERENT dispatch secret,
  // breaking bundle determinism (the re-emit diff is the N50 audit) and rotating a value
  // the already-rendered pods disagree about. Refuse HERE, before `next build` can mint
  // one silently — "no key anywhere" is the would-mint-fresh signature.
  if (secretsMode === "inline" || secretsMode === "sops") {
    const envKey = process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
    const keyFile = path.join(projectDir, ".k8s-adapter", "internal-secret.key");
    if (!(envKey && envKey.length > 0)) {
      if (!existsSync(keyFile)) {
        throw new Error(
          `--secrets ${secretsMode} embeds the internal dispatch secret in the bundle, so its ` +
            `key source must be STABLE across emits — but neither ` +
            `ADAPTER_K8S_INTERNAL_SECRET_KEY nor ${keyFile} exists, and the build would mint ` +
            `a fresh random key (deriveInternalSecret), giving every re-emit of the same ` +
            `build a different secret. Set ADAPTER_K8S_INTERNAL_SECRET_KEY (CI: from the CI ` +
            `secret store) or restore the gitignored key file, then re-run.`,
        );
      }
      assertSafeOperatorKeyPath(projectDir);
    }
  }

  const bundleDirRelative = path.join(".k8s-adapter", gitopsDirName());
  const bundleDir = path.join(projectDir, bundleDirRelative);
  const bundleParentDir = path.dirname(bundleDir);
  const bundleBase = path.basename(bundleDir);

  // Crash recovery for an interrupted prior swap: if a previous emit was killed between
  // `renameSync(bundleDir, backup)` and `renameSync(stageDir, bundleDir)`, restore the
  // single surviving backup (or fail closed if multiple backups exist) and remove stale
  // staging directories (which may hold inline credentials).
  if (existsSync(bundleParentDir)) {
    const entries = readdirSync(bundleParentDir, { withFileTypes: true }).filter((e) =>
      e.isDirectory(),
    );
    const stageDirs = entries
      .filter((e) => e.name.startsWith(`.${bundleBase}.stage-`))
      .map((e) => path.join(bundleParentDir, e.name));
    const backupDirs = entries
      .filter((e) => e.name.startsWith(`.${bundleBase}.backup-`))
      .map((e) => path.join(bundleParentDir, e.name));

    if (!existsSync(bundleDir) && backupDirs.length === 1) {
      renameSync(backupDirs[0]!, bundleDir);
      console.warn(
        `  ! Recovered ${bundleDirRelative}/ from interrupted emit backup (${path.basename(backupDirs[0]!)}).`,
      );
    } else if (!existsSync(bundleDir) && backupDirs.length > 1) {
      throw new Error(
        `${bundleDirRelative}/ is missing, but multiple interrupted-emit backup directories ` +
          `exist (${backupDirs.map((d) => path.basename(d)).join(", ")}). Restore the intended ` +
          `backup to ${bundleDirRelative}/ and remove the others before re-running emit.`,
      );
    }
    for (const staleStage of stageDirs) {
      rmSync(staleStage, { recursive: true, force: true });
    }
  }

  // --secrets sops preflight — BEFORE the build/push so a refusal costs nothing. Both
  // prerequisites are fail-closed: a missing binary and a missing config are hard errors,
  // NEVER a plaintext fallback.
  let sopsConfig: { configPath: string; explicit: boolean } | null = null;
  if (secretsMode === "sops") {
    let probe: ExecCaptureResult | null = null;
    try {
      probe = await execCapture("sops", ["--version"], { timeoutMs: EXEC_TIMEOUTS.kubectl });
    } catch {
      probe = null;
    }
    if (!probe || probe.exitCode !== 0) {
      throw new Error(
        `--secrets sops requires the \`sops\` binary on PATH, which is ` +
          (probe
            ? `present but failing (exit ${probe.exitCode}: ` +
              `${sanitizeForTerminal(probe.stderr.trim())})`
            : `not there`) +
          `. Install sops (https://github.com/getsops/sops) or pick another --secrets ` +
          `mode — emit never falls back to writing plaintext secrets.`,
      );
    }
    // Atomic staging passes `--filename-override` (added in sops 3.7.0) so `.sops.yaml`
    // creation_rules.path_regex matches the final logical bundle path.
    const verMatch = /sops\s+(\d+)\.(\d+)/i.exec(`${probe.stdout}\n${probe.stderr}`);
    if (verMatch) {
      const major = Number(verMatch[1]);
      const minor = Number(verMatch[2]);
      if (major < 3 || (major === 3 && minor < 7)) {
        throw new Error(
          `--secrets sops requires sops >= 3.7 (for --filename-override), found ${major}.${minor}. ` +
            `Upgrade sops (https://github.com/getsops/sops) before emitting.`,
        );
      }
    }
    if (options.sopsConfig !== undefined) {
      const explicit = path.resolve(projectDir, options.sopsConfig);
      if (!existsSync(explicit)) {
        throw new Error(
          `--sops-config ${JSON.stringify(options.sopsConfig)} does not exist ` +
            `(resolved to ${explicit}).`,
        );
      }
      sopsConfig = { configPath: explicit, explicit: true };
    } else {
      const discovered = findSopsConfig(bundleDir);
      if (!discovered) {
        throw new Error(
          `--secrets sops found no .sops.yaml walking up from ${bundleDir}. The repo's ` +
            `creation_rules are what select recipients — emit never passes recipients on ` +
            `argv, and it NEVER falls back to emitting plaintext. Create a .sops.yaml ` +
            `whose creation_rules cover ${bundleDirRelative}/secrets/*.sops.yaml, or name ` +
            `one explicitly with --sops-config <path>.`,
        );
      }
      sopsConfig = { configPath: discovered, explicit: false };
    }
  }

  const infraPath = infrastructurePath(projectDir);
  if (!existsSync(infraPath)) {
    throw new Error(
      "infrastructure.json not found. Run `npx adapter-k8s init` first, " +
        "or create .k8s-adapter/infrastructure.json manually.",
    );
  }
  let infra: Record<string, string | undefined>;
  try {
    infra = JSON.parse(readFileSync(infraPath, "utf-8"));
  } catch (err) {
    throw new Error(
      `Failed to parse ${infraPath}: ${err instanceof Error ? err.message : String(err)}. ` +
        `Fix the file by hand or regenerate it with \`npx adapter-k8s init\`.`,
    );
  }
  const namespace = resolveK8sNamespace(infra.namespace);
  if (infra.containerRegistry) assertSafeImageRegistry(infra.containerRegistry);
  if (!infra.containerRegistry) {
    throw new Error(
      "infrastructure.json is missing containerRegistry — image tags cannot be formed. " +
        "Run `npx adapter-k8s init` to regenerate it, or set containerRegistry in " +
        ".k8s-adapter/infrastructure.json.",
    );
  }
  const registry = infra.containerRegistry;

  // 1. next build (same opt-out as deploy).
  if (!skipBuild) {
    console.log("\n  → Running next build...");
    await execOrThrow("npx", ["next", "build"], {
      cwd: projectDir,
      timeoutMs: EXEC_TIMEOUTS.build,
    });
  }

  // 2. Build metadata + A2 fingerprints + topology (identical to deploy by construction).
  const outputDirRelative = path.join(".k8s-adapter", outputDirName());
  const outputDir = path.join(projectDir, outputDirRelative);
  const metadataPath = path.join(outputDir, "build-metadata.json");
  if (!existsSync(metadataPath)) {
    throw new Error(`Build metadata not found at ${metadataPath}. Did next build run?`);
  }
  const metadata = JSON.parse(readFileSync(metadataPath, "utf-8"));
  const buildId: string = metadata.buildId;
  assertSafeBuildId(buildId);
  const compositionSnapshot = loadLocalCompositionPlan(outputDir, metadata);
  if (compositionSnapshot) {
    assertCompositionPlanInvocation(compositionSnapshot.plan, {
      releaseName,
      namespace,
      buildId,
    });
    if (compositionSnapshot.plan.target.registry.repository !== registry) {
      throw new Error(
        `Composition plan registry ${JSON.stringify(compositionSnapshot.plan.target.registry.repository)} ` +
          `does not match infrastructure registry ${JSON.stringify(registry)}. ` +
          `Rebuild for the selected target.`,
      );
    }
  }
  const pools: string[] = metadata.pools;
  const defaultPool: string | undefined =
    typeof metadata.defaultPool === "string" ? metadata.defaultPool : pools?.[0];
  // config imagePullSecrets, via build metadata — validated at the point of consumption
  // (the names land in the bundle README and emit-metadata.json).
  const imagePullSecrets: string[] = Array.isArray(metadata.imagePullSecrets)
    ? metadata.imagePullSecrets.filter((s: unknown): s is string => typeof s === "string")
    : [];
  for (const name of imagePullSecrets) assertSafeSecretName(name);
  const builtTargetPlatform = resolveBuiltTargetPlatform(metadata);
  assertTargetFingerprint({
    outputDirRelative,
    metadata,
    deployRegistry: registry,
    deployNamespace: namespace,
  });
  assertDeployablePoolTopology(pools, defaultPool);

  const chartSrcDir = path.join(outputDir, "chart");
  if (!existsSync(path.join(chartSrcDir, "values.yaml"))) {
    throw new Error(`No chart at ${chartSrcDir}. Did next build run with the adapter configured?`);
  }

  console.log(`\n  Build ID: ${buildId}`);
  console.log(`  Pools: ${pools.join(", ")}`);

  // 3. Previous-build semantics — BEFORE any push, so a refusal costs nothing.
  // (bundleDir/bundleDirRelative resolved above, before the sops preflight.)
  // --previous-bundle (split app/cluster repos) is AUTHORITATIVE: the same-repo lookup is
  // skipped entirely, and its read is fail-closed (a missing path throws, never falls
  // back). Both paths run the identical readPriorBundleMetadata validation battery.
  const priorBundle =
    previousBundle !== undefined
      ? readPreviousBundleMetadata(path.resolve(projectDir, previousBundle), {
          releaseName,
          namespace,
        })
      : readPriorBundleMetadata(bundleDir, { releaseName, namespace });
  const previous = resolvePreviousBuildId({
    buildId,
    previousBuildFlag: previousBuild,
    firstDeploy: firstDeploy === true,
    priorBundle,
    bundleDir,
  });
  const { previousBuildId } = previous;
  const replay =
    priorBundle?.buildId === buildId && priorBundle.previousBuildId === previousBuildId
      ? priorBundle
      : null;
  const previousPools = previous.previousPools ?? replay?.previousPoolTopology;
  if (previousPools !== undefined) {
    if (!Array.isArray(previousPools) || !previousPools.length)
      throw new Error("Invalid previous pool topology");
    for (const pool of previousPools) assertSafePoolName(pool);
  }
  const previousDefaultPool = previous.previousDefaultPool ?? replay?.previousDefaultPool;
  // A/B/C carries B's record of A. Re-emitting C must reuse that exact record,
  // including pools removed in B. Never follow history across an explicit repin.
  const superseded =
    cutoverMode === "job" && previousBuildId
      ? replay
        ? replay.supersededBuild
        : priorBundle?.buildId === previousBuildId &&
            priorBundle.previousBuildId &&
            priorBundle.previousBuildId !== buildId &&
            priorBundle.previousBuildId !== previousBuildId
          ? {
              buildId: priorBundle.previousBuildId,
              pools: priorBundle.previousPoolTopology ?? [
                ...new Set([...pools, ...(previousPools ?? [])]),
              ],
            }
          : undefined
      : undefined;
  if (superseded && previousBuildId) {
    assertSafeBuildId(superseded.buildId);
    if (!Array.isArray(superseded.pools) || !superseded.pools.length)
      throw new Error("Invalid superseded pool topology");
    for (const pool of superseded.pools) assertSafePoolName(pool);
    assertBuildIdChangedSinceServing(superseded.buildId, buildId);
    assertBuildIdChangedSinceServing(superseded.buildId, previousBuildId);
    assertNoCrossBuildNameCollision(releaseName, superseded, { buildId, pools });
    assertNoCrossBuildNameCollision(releaseName, superseded, {
      buildId: previousBuildId,
      pools: previousPools ?? pools,
    });
  }
  if (previousBuildId) {
    console.log(`  Previous build (selectors stay pinned here): ${previousBuildId}`);
  } else {
    console.log(`  First deploy asserted (--first-deploy): selectors render at ${buildId}`);
  }

  // B2 collision guards (pipeline/fingerprints.ts — identical to deploy). N14 first.
  assertBuildIdChangedSinceServing(buildId, previousBuildId);
  if (previousBuildId && previousPools && previousPools.length > 0) {
    assertNoCrossBuildNameCollision(
      releaseName,
      { buildId, pools },
      { buildId: previousBuildId, pools: previousPools },
    );
  } else if (previousBuildId) {
    // --previous-build without a prior bundle: the previous topology is unknowable without
    // a cluster (which emit never contacts). The self-collision check below still runs;
    // deploy re-runs the full cross-build check with cluster knowledge at cutover time.
    console.warn(
      `  ! Previous build "${previousBuildId}" has no prior bundle recording its pool ` +
        `topology — the cross-build name-collision check is skipped (emit has no cluster ` +
        `to ask). The imperative cutover path re-checks it.`,
    );
  }
  assertNoSelfNameCollision(releaseName, pools, buildId);

  // 4. CIDRs — from CONFIG, never discovery (deploy inventory A4 "replaced"). Fail-closed:
  // the values default is `strict: true`, and the chart {{- fail }}s at render time when
  // strict has no nodeCidrs — surface that here, at emit time, with the fix spelled out.
  const nodeCidrs: string[] = Array.isArray(metadata.nodeCidrs)
    ? metadata.nodeCidrs.filter((c: unknown): c is string => typeof c === "string")
    : [];
  const podCidrs: string[] = Array.isArray(metadata.podCidrs)
    ? metadata.podCidrs.filter((c: unknown): c is string => typeof c === "string")
    : [];
  // Validated at the point of consumption: these land in the bundle's values arrays that
  // the NetworkPolicy template splices into rendered YAML.
  assertSafeCidrList(nodeCidrs, "networkPolicy.nodeCidrs (via build metadata)");
  assertSafeCidrList(podCidrs, "networkPolicy.podCidrs (via build metadata)");
  let strict = true;
  if (nodeCidrs.length === 0) {
    if (!allowNoNetworkPolicy) {
      throw new Error(
        `emit cannot render the strict NetworkPolicy posture: no node CIDRs are configured. ` +
          `emit performs NO cluster discovery (that is the point — see ` +
          `plans/gitops-deployment-strategies.md §4.2), so the ranges must come from config: ` +
          `set networkPolicy.nodeCidrs (and optionally networkPolicy.podCidrs) in ` +
          `adapter.config — docs/configuration.md — and rebuild. provider.generic.nodeCidrs ` +
          `also still maps in. Or pass --allow-no-network-policy to emit a bundle WITHOUT ` +
          `network isolation, deliberately.`,
      );
    }
    strict = false;
    console.warn(
      "  ! No node CIDRs configured — emitting with strict NetworkPolicies OFF " +
        "(--allow-no-network-policy). " +
        (podCidrs.length > 0
          ? "The broad pod-isolation posture still renders from networkPolicy.podCidrs."
          : "With no podCidrs either, the bundle renders NO NetworkPolicies at all: the " +
            "routing service stays reachable from in-cluster pods."),
    );
  }

  // 5. A6/A7 — image build/push (CI is exactly where these belong). --skip-push opts out.
  const containerStrategy = metadata.containerStrategy ?? "traced-assets";
  const poolImageLayout = parsePoolImageLayout(metadata.poolImageLayout);
  let containerCli = "docker";
  if (!skipPush) {
    containerCli = await resolveContainerCli();
    if (containerCli !== "docker") console.log(`\n  Container runtime: ${containerCli}`);
    refreshFetchCacheStaging(projectDir, outputDir, {
      distDir: metadata.distDir,
      pools,
      containerStrategy,
      poolImageLayout,
    });
    const dockerCommands = buildDockerCommands({
      pools,
      buildId,
      registry,
      outputDir: outputDirRelative,
      containerStrategy,
      ...(poolImageLayout ? { poolImageLayout } : {}),
      containerCli,
      targetPlatform: builtTargetPlatform,
      ...(compositionSnapshot
        ? {
            registryAuthentication: compositionSnapshot.plan.target.registry.authentication,
            includeRoutingService:
              compositionSnapshot.plan.operations.routing.protocol !== "pool-local-v1",
          }
        : {}),
    });
    for (const cmd of dockerCommands) {
      console.log(`\n  → ${cmd.description}`);
      await execOrThrow(cmd.command, cmd.args, {
        cwd: projectDir,
        timeoutMs: EXEC_TIMEOUTS.build,
      });
    }
  }

  // 6. A8 — digest resolution, same fail-closed posture and same refs as deploy.
  const refs: Array<[string, string]> =
    containerStrategy === "shared-image"
      ? pools.map((p) => [p, `${registry}/nextjs-app:${buildId}`])
      : pools.map((p) => [p, `${registry}/nextjs-app-${p}:${buildId}`]);
  if (
    !compositionSnapshot ||
    compositionSnapshot.plan.operations.routing.protocol !== "pool-local-v1"
  ) {
    refs.push(["routingService", `${registry}/routing-service:${buildId}`]);
  }
  const imageDigests = await resolveDeployImageDigests({
    refs,
    projectId: infra.projectId ?? "",
    allowMutableTags: allowMutableTags ?? false,
    containerCli,
    targetPlatform: builtTargetPlatform,
    ...(compositionSnapshot
      ? { digestLookup: compositionSnapshot.plan.target.registry.digestLookup }
      : {}),
  });
  const pinned = Object.keys(imageDigests).length;
  if (pinned > 0) console.log(`    Pinned ${pinned} image(s) to immutable digests`);

  // 7. Assemble the bundle into a sibling staging directory under `.k8s-adapter/`, then
  // atomically swap it into `bundleDir` with backup-and-restore recovery. A failed SOPS
  // encrypt, missing cutover gate, or failed `helm template` removes only the staging dir
  // and leaves the prior committed bundle completely untouched (never wiping prior state
  // before the new bundle finishes rendering).
  console.log(`\n  → Writing GitOps bundle to ${bundleDirRelative}/`);
  const priorSopsFiles = new Map<string, string>();
  if (secretsMode === "sops" && existsSync(path.join(bundleDir, "secrets"))) {
    for (const entry of readdirSync(path.join(bundleDir, "secrets"), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".sops.yaml")) {
        priorSopsFiles.set(
          entry.name,
          readFileSync(path.join(bundleDir, "secrets", entry.name), "utf-8"),
        );
      }
    }
  }
  mkdirSync(bundleParentDir, { recursive: true });
  const stageDir = mkdtempSync(path.join(bundleParentDir, `.${bundleBase}.stage-`));
  try {
    mkdirSync(path.join(stageDir, "chart"), { recursive: true });
    mkdirSync(path.join(stageDir, "values"), { recursive: true });

    // 7a. chart/ — verbatim, minus the secret templates under --secrets external AND sops
    // (§3 item 3: committing chart/ commits credentials, and the 0600 mode does not survive
    // Git; under sops the same objects ship ENCRYPTED under secrets/ instead).
    const chartFiles = listFilesRecursive(chartSrcDir);
    const hasHealthCheckPolicy = chartFiles.some((relativePath) =>
      readFileSync(path.join(chartSrcDir, relativePath), "utf8").includes(
        "kind: HealthCheckPolicy",
      ),
    );
    const excluded: string[] = [];
    for (const rel of chartFiles) {
      if (secretsMode !== "inline" && SECRET_CHART_FILES.has(rel)) {
        excluded.push(rel);
        continue;
      }
      const dest = path.join(stageDir, "chart", rel);
      mkdirSync(path.dirname(dest), { recursive: true });
      // cpSync preserves the source mode — the 0600 secret files stay 0600 under inline.
      cpSync(path.join(chartSrcDir, rel), dest);
    }
    let sopsFiles: string[] | undefined;
    if (secretsMode === "sops") {
      // The same secret OBJECTS inline mode ships in-chart, as plain YAML sources.
      // Resolve the ONE Helm conditional the real internal-secret template carries (job-mode
      // reconciler retention). Any remaining action can be an escaped literal "{{" in a secret
      // value, which only Helm would undo; these files bypass Helm and are applied decrypted/raw.
      // The dispatch secret is HMAC hex so it never trips this; a Valkey URL/AUTH could. Refuse
      // rather than deliver a mangled credential.
      const sources = excluded.map((rel) => {
        const plaintext = materializeSopsSecretTemplate(
          readFileSync(path.join(chartSrcDir, rel), "utf-8"),
          cutoverMode,
        );
        if (plaintext.includes("{{")) {
          throw new Error(
            `--secrets sops: ${rel} contains unsupported Helm template syntax ("{{" — ` +
              `possibly a secret value with a literal "{{" that was Helm-escaped at render ` +
              `time), but sops-mode secrets are applied WITHOUT Helm, so the action would ` +
              `reach the cluster verbatim. Remove the "{{" from the secret value ` +
              `(cache.url/cache.password), or use --secrets external/inline.`,
          );
        }
        return { fileName: path.basename(rel, ".yaml"), plaintext };
      });
      if (sources.length === 0) {
        throw new Error(
          `--secrets sops: the build's chart carries no secret templates to encrypt ` +
            `(expected ${[...SECRET_CHART_FILES].join(", ")} under ${chartSrcDir}). ` +
            `Did next build run with the adapter configured?`,
        );
      }
      sopsFiles = await emitBundleSopsSecrets({
        bundleDir: stageDir,
        logicalBundleDir: bundleDir,
        sources,
        prior: priorSopsFiles,
        config: sopsConfig!,
      });
      console.log(
        `    Secrets: sops — omitted ${excluded.join(", ")} from chart/; encrypted ` +
          `${sopsFiles.join(", ")} (config: ${sopsConfig!.configPath}). Apply them via your ` +
          `GitOps engine's SOPS decryption (see the bundle README).`,
      );
    } else if (secretsMode === "external") {
      const includeValkey = chartFiles.includes("templates/valkey-secret.yaml");
      writeFileSync(
        path.join(stageDir, "chart", "templates", "external-secret.yaml"),
        renderExternalSecrets({ releaseName, buildId, includeValkey }),
      );
      console.log(
        `    Secrets: external — omitted ${excluded.join(", ") || "(none present)"}; ` +
          `emitted templates/external-secret.yaml (gated on externalSecrets.storeName). ` +
          `See the bundle README for the required Secret names/keys.`,
      );
    } else {
      console.warn(
        `\n  !!! WARNING: --secrets inline — the bundle chart contains REAL credentials ` +
          `(templates/internal-secret.yaml${chartFiles.includes("templates/valkey-secret.yaml") ? ", templates/valkey-secret.yaml" : ""}).\n` +
          `      Committing this bundle commits those secrets, and Git does not preserve the ` +
          `0600 file mode. Only do this for a private repo whose readership you would trust ` +
          `with the dispatch secret itself. Prefer --secrets external.\n`,
      );
    }

    // 7b. values/values.yaml — the chart's own values with the per-release facts pinned:
    // registry/tag, resolved digests, config CIDRs, and — the load-bearing line —
    // activeBuildId at the PREVIOUS build (deploy.ts's buildHelmUpgradeArgs trick, done at
    // values-write time), so applying the bundle never repoints traffic.
    const { header, values } = parseChartValues(
      readFileSync(path.join(chartSrcDir, "values.yaml"), "utf-8"),
    );
    // A previous bundle describes intent, not live Service availability. Re-emits and
    // both GitOps cutover modes must not inherit an earlier CLI optimization choice.
    if ("nativePoolRouting" in values) {
      values.nativePoolRouting = false;
      if (compositionSnapshot?.plan.operations.resources.objects.some(isNativePoolRoutingRoute)) {
        console.log(
          "  → Native owning-pool routing: origin fallback (offline bundle; no live endpoint verification)",
        );
      }
    }
    const global = values.global as {
      image: Record<string, string>;
      networkPolicy: Record<string, unknown>;
    };
    global.image.registry = registry;
    global.image.tag = buildId;
    global.networkPolicy.podCidrs = podCidrs;
    global.networkPolicy.nodeCidrs = nodeCidrs;
    global.networkPolicy.strict = strict;
    const valuePools = values.pools as Record<string, { image: Record<string, string> }>;
    for (const [key, digest] of Object.entries(imageDigests)) {
      if (key === "routingService") {
        (values.routingService as { image: Record<string, string> }).image.digest = digest;
      } else if (valuePools[key]) {
        valuePools[key].image.digest = digest;
      }
    }
    // The pin actually written (recorded in emit-metadata.json as previousDefaultPool so a
    // re-emit of the same build reproduces it byte-identically — see EmitMetadata).
    let pinnedDefaultPool: string | null = null;
    if (cutoverMode === "job") {
      // §4.2 cutover model: under mode job, activeBuildId names the NEW build
      // (metadata-only — no selector renders from it), and the selectors render from
      // previousBuildId/previousDefaultPool instead. The ordering, not the values trick,
      // is what enforces safety: sync stands the build up pinned at the previous build,
      // and the in-cluster Job repoints after the gates pass.
      values.activeBuildId = sanitizeK8sName(buildId);
      if (values.activeDefaultPool !== undefined) {
        values.activeDefaultPool = defaultPool as string;
      }
      const cutoverValues = values.cutover as Record<string, unknown> | undefined;
      if (!cutoverValues) {
        // A chart without the cutover values gate predates PR2 — its templates cannot
        // render the previous-build selectors or the Job, so pinning values alone would
        // produce a bundle that LOOKS job-mode while behaving as mode none.
        throw new Error(
          `--cutover job requires a chart with the cutover values gate, but this build's ` +
            `values.yaml has no "cutover" key. Rebuild with the current adapter version ` +
            `(the chart templates render the gate), or emit with --cutover none.`,
        );
      }
      cutoverValues.mode = "job";
      assertDigestPinnedCutoverImage(preflightCutoverImage);
      cutoverValues.image = preflightCutoverImage;
      // Invariant 3's mismatch clause verbatim on the new render path: the selector value
      // must pass through sanitizeK8sName exactly as activeBuildId does.
      values.previousBuildId = sanitizeK8sName(previousBuildId ?? buildId);
      const jobDefaultPool = previousBuildId
        ? (previousDefaultPool ?? (defaultPool as string))
        : (defaultPool as string);
      values.previousDefaultPool = jobDefaultPool;
      if (previousBuildId) pinnedDefaultPool = jobDefaultPool;
    } else {
      values.activeBuildId = sanitizeK8sName(previousBuildId ?? buildId);
      if (values.activeDefaultPool !== undefined) {
        values.activeDefaultPool = previousBuildId
          ? (previousDefaultPool ?? (values.activeDefaultPool as string))
          : (defaultPool as string);
        if (previousBuildId) pinnedDefaultPool = values.activeDefaultPool as string;
      }
    }
    const scaling = cutoverMode === "job" ? chartScaling(outputDir, buildId, pools) : undefined;
    const invalidateOnDeploy = invalidationRequested(outputDir);
    const hasRetentionCleanup = chartFiles.includes("templates/retention-cleanup.yaml");
    // Share the facts between the mounted file and the root bundle record.
    const jobFacts = {
      hasRouteExtJob: chartFiles.includes("templates/route-ext-update-job.yaml"),
      hasEnvoyExtensionPolicy: chartFiles.includes("templates/envoy-extension-policy.yaml"),
      cdnEnabled: chartFiles.includes("templates/cdn-http-filter.yaml"),
      hasPortableOrigin: chartFiles.includes("templates/origin-service.yaml"),
      hasRoutingTier: chartFiles.includes("templates/routing-service-deployment.yaml"),
      hasHealthCheckPolicy,
      hasRetentionCleanup,
      ...(scaling ? { scaling } : {}),
      invalidateOnDeploy,
      ...(infra.projectId ? { projectId: infra.projectId } : {}),
    };
    // CWE-266 (M2): never pre-populate `values.retention.scaleTargets` with `previousBuildId`
    // in a pre-cutover bundle, because `previousBuildId` is still the live serving build until
    // cutover completes. Leave `scaleTargets: []` at sync time.
    const valuesPath = path.join(stageDir, "values", "values.yaml");
    writeFileSync(valuesPath, header + JSON.stringify(values, null, 2));

    // 7b-bis (--cutover job): render the in-cluster cutover Job, its namespace-scoped
    // RBAC, and the per-build emit-metadata ConfigMap INTO THE BUNDLE CHART, before the
    // helm-template step below so manifests/all.yaml carries them too. In the chart (not
    // only a cutover/ sidecar directory) because an Argo Application sourcing chart/ never
    // applies files outside its source path — a Job that only lived beside the chart would
    // silently never run (§4.2). Each template is values-gated on cutover.mode, so the
    // SAME chart flipped to mode none renders none of them. The Job is a PLAIN versioned
    // Job (Flux-native, gap #4): applied with the bundle, runs once per build name, no
    // hook annotations — Argo PostSync sugar is PR3 recipe scope.
    if (cutoverMode === "job") {
      // The metadata the Job's gates consume — the same facts as the bundle-root
      // emit-metadata.json plus the Job-only fields (the three chart-template existence
      // probes deploy performs on disk, the portable-origin fact, and projectId for CDN
      // invalidation). Derived from the BUILD's chart (chartFiles), not the bundle copy —
      // the bundle chart under external/sops modes omits secret templates but never these.
      const jobMetadata: EmitMetadata = {
        emitVersion: EMIT_VERSION,
        buildId,
        previousBuildId,
        ...(pinnedDefaultPool !== null ? { previousDefaultPool: pinnedDefaultPool } : {}),
        releaseName,
        namespace,
        registry,
        digests: Object.fromEntries(
          Object.keys(imageDigests)
            .sort()
            .map((k) => [k, imageDigests[k]!]),
        ),
        cdnTag: cdnTagForBuildId(buildId),
        poolTopology: pools,
        defaultPool: defaultPool as string,
        targetPlatforms: { [buildId]: builtTargetPlatform },
        secretsMode,
        ...(imagePullSecrets.length > 0 ? { imagePullSecrets } : {}),
        cutover: "job",
        ...jobFacts,
      };
      const templatesDir = path.join(stageDir, "chart", "templates");
      writeFileSync(
        path.join(templatesDir, "cutover-job.yaml"),
        renderCutoverJob({
          releaseName,
          buildId,
          ...(imagePullSecrets.length > 0 ? { pullSecrets: imagePullSecrets } : {}),
        }),
      );
      const knownSecretNames = [
        internalSecretName(releaseName, buildId),
        ...(previousBuildId ? [internalSecretName(releaseName, previousBuildId)] : []),
        legacyInternalSecretName(releaseName),
      ];
      const stableServiceNames = [
        ...pools.map((pool) => sanitizeK8sName(`${releaseName}-${pool}`)),
        ...(jobMetadata.hasPortableOrigin ? [sanitizeK8sName(`${releaseName}-origin`)] : []),
      ];
      const currentPoolNames = pools.map((pool) => poolResourceNames(releaseName, pool, buildId));
      const prevPoolsForRbac = previousPools && previousPools.length > 0 ? previousPools : pools;
      const previousPoolNames =
        previousBuildId && previousBuildId !== buildId
          ? prevPoolsForRbac.map((pool) => poolResourceNames(releaseName, pool, previousBuildId))
          : [];
      // B1 / H3: `gcSupersededResources` keeps BOTH `buildId` (N) and `previousBuildId` (N-1,
      // the live serving build pre-cutover and rollback target post-cutover) and deletes N-2+.
      // Use the retained N-2 record across re-emissions so the Role
      // grants `delete` ONLY on N-2 (never on N-1!).
      const supersededBuildId = superseded?.buildId;
      const supersededPoolNames = superseded
        ? superseded.pools.map((pool) => poolResourceNames(releaseName, pool, superseded.buildId))
        : [];
      const knownScaleDeploymentNames = [
        ...currentPoolNames.map((r) => r.deployment),
        ...previousPoolNames.map((r) => r.deployment),
      ];
      const knownDeletableDeploymentNames = supersededPoolNames.map((r) => r.deployment);
      const knownDeletableServiceNames = supersededPoolNames.map((r) => r.deployment);
      const knownHpaNames = [
        ...currentPoolNames.map((r) => r.hpa),
        ...previousPoolNames.map((r) => r.hpa),
        ...supersededPoolNames.map((r) => r.hpa),
      ];
      const knownConfigMapNames = [
        ...(hasRetentionCleanup ? [retentionName(releaseName)] : []),
        sanitizeK8sName(`${releaseName}-adapter-state`),
        routingManifestSnapshotName(releaseName, buildId),
        compositionPlanConfigMapName(releaseName, buildId),
        emitMetadataConfigMapName(releaseName, buildId),
        ...(previousBuildId && previousBuildId !== buildId
          ? [
              routingManifestSnapshotName(releaseName, previousBuildId),
              compositionPlanConfigMapName(releaseName, previousBuildId),
            ]
          : []),
      ];
      const knownDeletableConfigMapNames = supersededBuildId
        ? [
            routingManifestSnapshotName(releaseName, supersededBuildId),
            compositionPlanConfigMapName(releaseName, supersededBuildId),
            emitMetadataConfigMapName(releaseName, supersededBuildId),
          ]
        : [];
      const knownDeletableJobNames = [
        ...(jobMetadata.hasRouteExtJob && previousBuildId && previousBuildId !== buildId
          ? [routeExtJobName(releaseName, previousBuildId)]
          : []),
        ...(jobMetadata.hasRouteExtJob && supersededBuildId
          ? [routeExtJobName(releaseName, supersededBuildId)]
          : []),
        ...(supersededBuildId
          ? [
              cutoverJobName(releaseName, supersededBuildId),
              `${cutoverJobName(releaseName, supersededBuildId)}-force`,
            ]
          : []),
      ];
      const defaultPoolDigest = imageDigests[defaultPool as string];
      const defaultPoolRepo = valuePools[defaultPool as string]?.image?.repository;
      const retentionImage =
        hasRetentionCleanup && defaultPoolDigest && defaultPoolRepo
          ? `${registry}/${defaultPoolRepo}@${defaultPoolDigest}`
          : undefined;
      writeFileSync(
        path.join(templatesDir, "cutover-rbac.yaml"),
        renderCutoverRbac({
          releaseName,
          namespace,
          readiness: compositionSnapshot?.plan.operations.resources.readiness ?? [],
          hasEnvoyExtensionPolicy: jobMetadata.hasEnvoyExtensionPolicy === true,
          hasHealthCheckPolicy,
          hasRoutingTier: jobMetadata.hasRoutingTier === true,
          knownSecretNames,
          stableServiceNames,
          knownDeletableServiceNames,
          knownScaleDeploymentNames,
          knownDeletableDeploymentNames,
          knownHpaNames,
          knownConfigMapNames,
          knownDeletableConfigMapNames,
          knownDeletableJobNames,
          hasRetention: hasRetentionCleanup,
        }),
      );
      writeFileSync(
        path.join(templatesDir, "lifecycle-admission-policy.yaml"),
        renderLifecycleServiceAccountAdmission({
          releaseName,
          namespace,
          reserveRetentionCleanup: hasRetentionCleanup,
          reserveCutoverJob: true,
          ...(retentionImage ? { retentionImage } : {}),
          ...(preflightCutoverImage ? { cutoverImage: preflightCutoverImage } : {}),
          helmGated: true,
        }),
      );
      writeFileSync(
        path.join(templatesDir, "emit-metadata-configmap.yaml"),
        renderEmitMetadataConfigMap({
          releaseName,
          buildId,
          emitMetadataJson: JSON.stringify(jobMetadata, null, 2),
        }),
      );
      console.log(
        `    Cutover: job — rendered templates/cutover-job.yaml, templates/cutover-rbac.yaml, ` +
          `templates/emit-metadata-configmap.yaml (values cutover.mode: job; selectors render ` +
          `from previousBuildId; keep-at-birth annotations on every per-build resource).`,
      );
    }

    // 7c. manifests/all.yaml — `helm template` of chart+values, for raw-YAML appliers. Helm
    // is optional at emit time: absent ⇒ skip with a note in emit-metadata.json; present but
    // FAILING ⇒ hard error (a bundle whose chart cannot render should never be committed).
    let manifestsNote: { skipped: true; note: string } | undefined;
    const helmProbe = await execCapture("helm", ["version", "--short"], {
      timeoutMs: EXEC_TIMEOUTS.kubectl,
    }).catch(() => null);
    if (!helmProbe || helmProbe.exitCode !== 0) {
      manifestsNote = {
        skipped: true,
        note:
          "helm was not available at emit time, so manifests/all.yaml was not rendered. " +
          "The chart/ + values/ pair is complete; re-run emit with helm on PATH to add the " +
          "pre-rendered manifests.",
      };
      console.warn(`    ! ${manifestsNote.note}`);
    } else {
      const rendered = await execCapture(
        "helm",
        [
          "template",
          releaseName,
          path.join(stageDir, "chart"),
          "--namespace",
          namespace,
          "-f",
          valuesPath,
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (rendered.exitCode !== 0) {
        throw new Error(
          `helm template failed on the emitted bundle (exit ${rendered.exitCode}): ` +
            `${sanitizeForTerminal(rendered.stderr.trim())}. The bundle is incomplete — fix ` +
            `the render error before committing anything.`,
        );
      }
      mkdirSync(path.join(stageDir, "manifests"), { recursive: true });
      const manifestsAllPath = path.join(stageDir, "manifests", "all.yaml");
      if (secretsMode === "inline") {
        // Inline mode renders Secret credentials directly into manifests/all.yaml — enforce
        // owner-only mode (0600) independent of process umask.
        writeFileSync(manifestsAllPath, rendered.stdout, { mode: 0o600 });
        chmodSync(manifestsAllPath, 0o600);
      } else {
        writeFileSync(manifestsAllPath, rendered.stdout);
      }
      console.log(`    Rendered manifests/all.yaml (helm template)`);
    }

    // 7d. emit-metadata.json — the per-bundle facts (and the NEXT emit's previous-build
    // source). Keys are written in a fixed order and digests sorted, so a re-emit of the
    // same inputs is byte-identical (no timestamps anywhere in the bundle — the same N68
    // determinism rule values.yaml follows).
    const emitMetadata: EmitMetadata = {
      emitVersion: EMIT_VERSION,
      buildId,
      previousBuildId,
      ...(pinnedDefaultPool !== null ? { previousDefaultPool: pinnedDefaultPool } : {}),
      ...(previousPools?.length ? { previousPoolTopology: previousPools } : {}),
      releaseName,
      namespace,
      registry,
      digests: Object.fromEntries(
        Object.keys(imageDigests)
          .sort()
          .map((k) => [k, imageDigests[k]!]),
      ),
      cdnTag: cdnTagForBuildId(buildId),
      poolTopology: pools,
      defaultPool: defaultPool as string,
      targetPlatforms: { [buildId]: builtTargetPlatform },
      secretsMode,
      ...(sopsFiles ? { sopsFiles } : {}),
      ...(imagePullSecrets.length > 0 ? { imagePullSecrets } : {}),
      ...(manifestsNote ? { manifests: manifestsNote } : {}),
      // Job mode records the cutover model and the Job-only facts in the bundle root too,
      // so a reviewer (and the NEXT emit's prior-bundle read) sees the same facts the
      // chart's emit-metadata ConfigMap mounts. Absent under mode none — PR1 bundles stay
      // byte-identical.
      ...(cutoverMode === "job"
        ? {
            cutover: "job" as const,
            ...(superseded ? { supersededBuild: superseded } : {}),
            ...jobFacts,
          }
        : {}),
    };
    writeFileSync(
      path.join(stageDir, "emit-metadata.json"),
      JSON.stringify(emitMetadata, null, 2) + "\n",
    );

    // 7e. renovate.json5 — the update-bot fence (real-cluster gap #6). 78% of the target
    // population runs Renovate (often automerge), and Flux image-automation writes
    // $imagepolicy-marked fields; a bot edit to any image tag/digest INSIDE the bundle
    // desyncs the routing tier's manifest-digest check (it refuses a manifest that does not
    // byte-match its image — by design) → crashloop after automerge. The artifact is a COPY
    // SOURCE for the repo's existing Renovate config, not a file Renovate discovers here.
    const bundleDirPosix = bundleDirRelative.split(path.sep).join("/");
    writeFileSync(path.join(stageDir, "renovate.json5"), renderRenovateFence(bundleDirPosix));

    // 7f. README.md — what a reviewer of the bundle PR needs, including (under external
    // secrets) the exact Secret names/keys the operator must make exist.
    writeFileSync(
      path.join(stageDir, "README.md"),
      renderBundleReadme(emitMetadata, bundleDirPosix),
    );
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }

  // Non-inline bundles carry no plaintext secrets; relax mkdtemp's 0700 directory mode so
  // non-root CI/Docker readers can read the committed bundle directory normally.
  if (secretsMode !== "inline") {
    chmodSync(stageDir, 0o755);
  }

  // Atomic commit: backup prior bundle -> rename stageDir into place -> remove backup.
  const hadPrior = existsSync(bundleDir);
  const backupDir = hadPrior
    ? path.join(bundleParentDir, `.${bundleBase}.backup-${randomBytes(4).toString("hex")}`)
    : null;
  try {
    if (hadPrior && backupDir) {
      renameSync(bundleDir, backupDir);
    }
    renameSync(stageDir, bundleDir);
  } catch (swapErr) {
    if (backupDir && existsSync(backupDir) && !existsSync(bundleDir)) {
      try {
        renameSync(backupDir, bundleDir);
      } catch {
        // Best-effort restore; rethrow the original swap failure.
      }
    }
    rmSync(stageDir, { recursive: true, force: true });
    throw swapErr;
  }
  if (backupDir) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.warn(
        `  ! Bundle was updated, but removing backup directory ${path.basename(backupDir)} ` +
          `failed (${sanitizeForTerminal(cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr))}). ` +
          `Remove it manually when convenient.`,
      );
    }
  }

  console.log(
    cutoverMode === "job"
      ? `\n  ✓ Bundle written. Commit ${bundleDirRelative}/ and let your reconciler apply it ` +
          `(cutover.mode: job — the sync stands the build up pinned at the previous build; ` +
          `the in-cluster cutover Job promotes after its gates pass). Prerequisite for ` +
          `releases with imperative deploy history: \`adapter-k8s migrate\` (docs/gitops.md).`
      : `\n  ✓ Bundle written. Commit ${bundleDirRelative}/ and apply it per docs/ci-cd.md ` +
          `(cutover.mode: none — the sync never repoints traffic; the documented cutover does).`,
  );
}

/**
 * The bundle's update-bot fence artifact (real-cluster gap #6) — deterministic (the only
 * input is the bundle path, which is fixed per variant). This is a COPY SOURCE: Renovate
 * only auto-discovers config at the repo root (renovate.json[5], .renovaterc*, .github/…),
 * never at this path, so merging the ignorePaths entry into the repo's EXISTING config is
 * the required step, documented here and in the README's "Update bots" section.
 */
export function renderRenovateFence(bundleDirPosix: string): string {
  return `// renovate.json5 — update-bot fence for the adapter-k8s GitOps bundle.
//
// WHY: every file in this bundle is a build artifact of ONE \`adapter-k8s emit\` run. The
// routing tier verifies at startup that its manifest byte-matches the digest baked into
// its own image (the manifest-digest check — fail-closed by design). A bot edit to any
// image tag/digest field inside the bundle (Renovate's helm-values manager, Flux
// image-automation's $imagepolicy markers) breaks that match and crashloops the routing
// pod — silently, after automerge. NOTHING inside the bundle may be independently
// updated; the bundle changes only by re-emitting it wholesale.
//
// HOW TO USE: Renovate does NOT discover this file at this path — it is a copy source.
// Merge the ignorePaths entry below into your repo's EXISTING Renovate config
// (renovate.json, renovate.json5, .renovaterc, or .github/renovate.json5):
//
//   "ignorePaths": ["${bundleDirPosix}/**"]
//
// (ignorePaths REPLACES the default list when set — keep your existing entries and the
// defaults you rely on, e.g. "**/node_modules/**", alongside this one.)
//
// Point Renovate and Flux image-automation at your APP repo — where the next build runs —
// never at bundle contents. New images reach the cluster via the next \`emit\`, which
// re-resolves digests and replaces this directory wholesale.
{
  ignorePaths: [
    "${bundleDirPosix}/**",
  ],
}
`;
}

/** The bundle's own README — deterministic (per-build facts only, no timestamps). */
export function renderBundleReadme(
  meta: EmitMetadata,
  bundleDirPosix = ".k8s-adapter/gitops",
): string {
  const pullSecretsSection =
    meta.imagePullSecrets && meta.imagePullSecrets.length > 0
      ? `## Image pull secrets (operator prerequisite)

Every pod spec in this bundle references \`imagePullSecrets\`: ${meta.imagePullSecrets
          .map((s) => `\`${s}\``)
          .join(", ")}.
The named \`kubernetes.io/dockerconfigjson\` Secret(s) must EXIST in namespace
\`${meta.namespace}\` before this bundle is applied — deliver them via your secrets flow
(\`kubectl create secret docker-registry\`, ExternalSecrets, SealedSecrets). The bundle
never carries them, and a missing one is ImagePullBackOff on every pod that references it.

`
      : "";
  const secretSection =
    meta.secretsMode === "sops"
      ? `## Secrets (SOPS-encrypted)

This bundle's chart carries NO plaintext secret material. The secret manifests —
${(meta.sopsFiles ?? []).map((f) => `\`${f}\``).join(", ")} — are encrypted with the
repo's \`.sops.yaml\` creation rules and live under \`secrets/\`, to be decrypted and
applied by your GitOps engine's SOPS integration. With Flux, point a Kustomization at
\`secrets/\` with a decryption block:

\`\`\`yaml
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
spec:
  path: ./${bundleDirPosix}/secrets
  targetNamespace: ${meta.namespace}
  decryption:
    provider: sops
    secretRef:
      name: sops-age   # the Secret holding your age key (flux create secret ...)
\`\`\`

(Argo CD needs a SOPS plugin, e.g. KSOPS; \`sops -d secrets/<f> | kubectl apply -f -\`
works for hand-applied flows.)

Determinism caveat: \`secrets/\` is EXCLUDED from the bundle's byte-determinism
guarantee — sops embeds fresh data keys and MACs on every encryption, so two encryptions
of the same plaintext differ byte-wise. To keep re-emit diffs quiet, emit REUSES an
existing encrypted file when it still decrypts (recipients unchanged) to the same
plaintext, and re-encrypts otherwise. A changed \`secrets/\` file in a re-emit diff
therefore means the plaintext OR the recipients changed — never noise.

A build's dispatch Secret must OUTLIVE the sync that applies the next build's bundle —
the retained previous build's pods reference it by name (rollback target). Keep the
superseded builds' encrypted files applied until their build is garbage-collected.
`
      : meta.secretsMode === "external"
        ? `## Secrets (externalized)

This bundle's chart deliberately carries NO secret material. The pods reference these
Secrets by name via \`secretKeyRef\`; make them exist by any mechanism you trust
(ExternalSecrets via \`templates/external-secret.yaml\` — set \`externalSecrets.storeName\`
in values — SealedSecrets, SOPS, or \`kubectl create secret\`):

| Secret name | Key | Value |
| --- | --- | --- |
| \`${meta.releaseName}\`-scoped per-build dispatch secret (see \`emit-metadata.json\` buildId; name rendered in \`templates/external-secret.yaml\`) | \`secret\` | the deterministic per-build dispatch secret: HMAC-SHA256 of \`"<release>\\0<buildId>"\` under the operator key (\`ADAPTER_K8S_INTERNAL_SECRET_KEY\` / \`.k8s-adapter/internal-secret.key\`). The build output's \`chart/templates/internal-secret.yaml\` (gitignored, mode 0600) holds the rendered value for one-time loading into your store. |
| \`${meta.releaseName}-valkey\` (only when the cache is enabled) | \`url\` (required), \`auth\`, \`ca\` (optional) | the Valkey/Redis connection URL, AUTH string, and server CA. |

A build's dispatch Secret must OUTLIVE the sync that applies the next build's bundle —
the retained previous build's pods reference it by name (rollback target). Keep
superseded build-scoped entries in your store until their build is garbage-collected.
`
        : `## Secrets (INLINE — read this)

This bundle was emitted with \`--secrets inline\`: \`chart/templates/internal-secret.yaml\`
(and the Valkey Secret, when present) contain REAL credentials. Committing this bundle
commits those secrets. Rotate them if this repo's readership ever widens.
`;

  // The README must describe the bundle that was ACTUALLY emitted: a job-mode bundle
  // whose README hands the operator mode-none's out-of-band cutover instructions sends
  // them to patch selectors the Job owns. Mode none keeps its text byte-identical.
  const cutoverMode = meta.cutover ?? "none";
  const cutoverSection =
    cutoverMode === "job"
      ? `## Cutover model (mode: job)

\`values/values.yaml\` pins the stable Services' selectors to the PREVIOUS build, so
applying this bundle stands the new build up WITHOUT repointing traffic. The bundle's
per-build cutover Job (\`templates/cutover-job.yaml\`) then promotes IN-CLUSTER after
the same gate battery \`adapter-k8s deploy\` runs, patches the selectors, and commits
the state ConfigMap; a failed gate reads as a failed Job and records a poison pill
(docs/gitops.md). \`cutover.image\` in values/values.yaml is pinned BY DIGEST to the
image this emit was given (\`--cutover-image\`; built from the adapter repo's
docker/cutover-job.Dockerfile) — your cluster must be able to pull it. A release with
imperative deploy history needs \`adapter-k8s migrate\` once before a pruning
reconciler is enabled. Selector ignore rules are STILL required for an
auto-syncing reconciler (see docs/gitops.md) — drift correction of the selector after
the Job's promotion is an outage.`
      : `## Cutover model (mode: none)

\`values/values.yaml\` pins \`activeBuildId\` to the PREVIOUS build, so applying this
bundle stands the new build up WITHOUT repointing traffic. Cut over per docs/ci-cd.md
(verify \`/readyz\` per pod, then patch the stable Service selectors), or use
\`adapter-k8s deploy\` from a credentialed machine. Do NOT point an auto-syncing
reconciler at this bundle without the ignore rules described in
plans/gitops-deployment-strategies.md — drift correction of the selector after a manual
cutover is an outage.`;

  return `# GitOps bundle — ${meta.releaseName} @ ${meta.buildId}

Generated by \`adapter-k8s emit\` (cutover.mode: ${cutoverMode}). Replace this directory WHOLESALE
per release; never hand-edit individual files (the routing tier refuses a manifest that
does not match its build, by design).

- **Build:** \`${meta.buildId}\`
- **Selectors pinned to:** \`${meta.previousBuildId ?? `${meta.buildId} (first deploy)`}\`
- **Namespace:** \`${meta.namespace}\`
- **Registry:** \`${meta.registry}\`
- **Pools:** ${meta.poolTopology.map((p) => `\`${p}\``).join(", ")} (default \`${meta.defaultPool}\`)

${cutoverSection}

## CI recipe (split app/cluster repos)

When the bundle lives in a separate cluster repo (this app repo runs CI and \`emit\`; the
cluster repo holds the committed bundles), the prior bundle is not at this repo's
\`${bundleDirPosix}/\` — point emit at the cluster-repo checkout instead with
\`--previous-bundle\` (authoritative: the same-repo lookup is skipped, and a missing or
unreadable path is a hard error, never treated as a first deploy):

\`\`\`yaml
# app-repo CI (shape, not a literal workflow)
- checkout: cluster-repo            # e.g. into ../cluster-repo
- run: npx adapter-k8s emit \\
    --previous-bundle ../cluster-repo/apps/${meta.releaseName}/.k8s-adapter/gitops
- run: |                            # replace the cluster repo's bundle WHOLESALE
    rm -rf ../cluster-repo/apps/${meta.releaseName}/.k8s-adapter/gitops
    cp -R ${bundleDirPosix} ../cluster-repo/apps/${meta.releaseName}/.k8s-adapter/gitops
- commit + PR against cluster-repo
\`\`\`

The path may name the bundle directory or its \`emit-metadata.json\` directly. The same
release/namespace/emitVersion cross-checks apply to it as to a same-repo prior bundle.
Monorepo flows (bundle committed to this repo) need no flag: emit reads the last
committed bundle from \`${bundleDirPosix}/\` automatically.

## Update bots (Renovate / Flux image-automation)

Nothing inside this bundle may be independently updated: the routing tier refuses a
manifest that does not byte-match the digest baked into its image (the manifest-digest
check, fail-closed by design), so a bot edit to any image tag/digest field here —
Renovate's \`helm-values\` manager, Flux image-automation's \`$imagepolicy\` markers —
crashloops the routing pod after automerge. Point Renovate and Flux image-automation at
your APP repo (where the next build runs), never at bundle contents; the bundle updates
only by re-emitting it.

Renovate does not auto-discover the bundled \`renovate.json5\` at this path — it is a
copy source. Merge this entry into your repo's EXISTING Renovate config (ignorePaths
replaces the defaults when set; keep your existing entries alongside it):

\`\`\`json5
"ignorePaths": ["${bundleDirPosix}/**"]
\`\`\`

${pullSecretsSection}${secretSection}`;
}
