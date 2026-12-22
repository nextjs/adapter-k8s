import { retentionName } from "../emit/templates/retention.js";
// src/cutover/gc.ts
// GitOps PR2: Phase E5/E6 — previous-build scale-down and superseded-resource GC, moved
// verbatim from src/cli/deploy.ts steps 7f/7g; plus rollback's capacity planning
// (planRollbackCapacity / readLiveCapacity, the N26 "incident-sized capacity" facts Git
// cannot know) and its post-swap scale-down.
import { execCapture, execCaptureStdin, EXEC_TIMEOUTS } from "../cli/exec.js";
import { sanitizeForTerminal } from "../cli/terminal.js";
import {
  ADAPTER_RELEASE_LABEL,
  assertSafeNamespace,
  assertSafeKubernetesObjectName,
  poolResourceNames,
  sanitizeK8sName,
} from "../emit/templates/utils.js";
import { routeExtJobName } from "../emit/templates/route-ext-update-job.js";
import {
  ROUTING_MANIFEST_SNAPSHOT_COMPONENT,
  routingManifestSnapshotName,
  routingServiceDeploymentName,
} from "../emit/templates/routing-manifest-configmap.js";
import {
  COMPOSITION_PLAN_COMPONENT,
  compositionPlanConfigMapName,
} from "../emit/templates/composition-plan-configmap.js";
import {
  CUTOVER_JOB_COMPONENT,
  EMIT_METADATA_COMPONENT,
  cutoverJobName,
  emitMetadataConfigMapName,
} from "../emit/templates/cutover-job.js";
// N87: internal dispatch Secrets are per BUILD and annotated `helm.sh/resource-policy: keep`,
// so the cutover owns the pruning half of their lifecycle (deploy owns the keep-at-upgrade
// half): delete the ones nothing references any more.
import {
  INTERNAL_SECRET_COMPONENT,
  internalSecretName,
} from "../emit/templates/internal-secret.js";
import { cleanupRetainedStablePoolResources } from "../cli/stable-pool-resources.js";
import { ROLLBACK_TARGET_GEN_ANNOTATION } from "./retention-expiry.js";

type VersionedCompanionKind = "service" | "healthcheckpolicy" | "hpa";

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Delete a versioned pool companion only after independently proving its identity. The
 * Deployment is an ownership anchor, not authority over another same-named Kubernetes kind:
 * an operator can replace its Service without changing the Deployment, and deleting that
 * replacement would cross the release boundary that S30 is meant to enforce.
 */
async function snapshotOwnedVersionedCompanion(options: {
  kind: VersionedCompanionKind;
  name: string;
  namespace: string;
  releaseName: string;
  poolName: string;
  buildId: string;
  serviceName: string;
}): Promise<() => Promise<void>> {
  const { kind, name, namespace, releaseName, poolName, buildId, serviceName } = options;
  let read;
  try {
    read = await execCapture(
      "kubectl",
      ["get", kind, name, "-n", namespace, "--ignore-not-found", "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
  } catch (err) {
    console.warn(
      `  ! Conservative cleanup: keeping ${kind} "${name}" because its ownership ` +
        `could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
    return async () => {};
  }
  if (read.exitCode !== 0) {
    console.warn(
      `  ! Conservative cleanup: keeping ${kind} "${name}" because its ownership ` +
        `could not be read: ${sanitizeForTerminal(read.stderr.trim()) || `kubectl exited ${read.exitCode}`}`,
    );
    return async () => {};
  }
  if (!read.stdout.trim()) return async () => {};

  let object: Record<string, unknown> | null;
  try {
    object = objectRecord(JSON.parse(read.stdout));
  } catch {
    object = null;
  }
  const metadata = objectRecord(object?.metadata);
  const labels = objectRecord(metadata?.labels);
  const spec = objectRecord(object?.spec);
  const commonIdentityMatches =
    metadata?.name === name &&
    labels?.[ADAPTER_RELEASE_LABEL] === releaseName &&
    labels?.["app.kubernetes.io/name"] === releaseName &&
    labels?.["app.kubernetes.io/component"] === poolName &&
    labels?.["app.kubernetes.io/version"] === sanitizeK8sName(buildId);
  const kindIdentityMatches =
    kind === "service"
      ? (() => {
          const selector = objectRecord(spec?.selector);
          return (
            selector?.["app.kubernetes.io/name"] === releaseName &&
            selector?.["app.kubernetes.io/component"] === poolName &&
            selector?.["app.kubernetes.io/version"] === sanitizeK8sName(buildId)
          );
        })()
      : kind === "hpa"
        ? (() => {
            const scaleTargetRef = objectRecord(spec?.scaleTargetRef);
            return scaleTargetRef?.kind === "Deployment" && scaleTargetRef?.name === serviceName;
          })()
        : (() => {
            const targetRef = objectRecord(spec?.targetRef);
            return (
              targetRef?.group === "" &&
              targetRef?.kind === "Service" &&
              targetRef?.name === serviceName
            );
          })();
  if (!commonIdentityMatches || !kindIdentityMatches) {
    console.warn(
      `  ! Conservative cleanup: keeping ambiguous ${kind} "${name}" because its ` +
        `adapter ownership metadata is missing or inconsistent.`,
    );
    return async () => {};
  }

  const uid = metadata?.uid;
  const resourceVersion = metadata?.resourceVersion;
  if (typeof uid !== "string" || !uid || typeof resourceVersion !== "string" || !resourceVersion)
    return async () => {};
  assertSafeNamespace(namespace);
  assertSafeKubernetesObjectName(name);
  const base =
    kind === "service"
      ? `/api/v1/namespaces/${namespace}/services`
      : kind === "hpa"
        ? `/apis/autoscaling/v2/namespaces/${namespace}/horizontalpodautoscalers`
        : `/apis/networking.gke.io/v1/namespaces/${namespace}/healthcheckpolicies`;
  return async () => {
    try {
      const deleted = await execCaptureStdin(
        "kubectl",
        ["delete", "--raw", `${base}/${name}`, "-f", "-"],
        JSON.stringify({
          apiVersion: "v1",
          kind: "DeleteOptions",
          preconditions: { uid, resourceVersion },
        }),
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (deleted.exitCode !== 0) {
        console.warn(
          `  ! Could not delete old ${kind} ${name}: ` +
            `${sanitizeForTerminal(deleted.stderr.trim()) || `kubectl exited ${deleted.exitCode}`}`,
        );
      }
    } catch (err) {
      console.warn(
        `  ! Could not delete old ${kind} ${name}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
}

// 7f (E5). State is durable and traffic has switched, so it is now safe to scale the previous
// build down to 0, or one standby replica with retention. It remains the rollback target.
// Best-effort: success is already durable (7d) — a failure here warns instead of
// failing the whole deploy (the previous build just keeps burning replicas until the
// next deploy or a manual scale-down). The outgoing HPA was transferred out of Helm
// release-manifest lifecycle before the upgrade so it could remain active while this build
// served. Delete it now and wait for that deletion to finish BEFORE setting replicas=0;
// if deletion fails, leave the Deployment alone rather than asking a still-live HPA to
// fight the scale command.
export interface PoolHpaOwnershipCheck {
  owned: boolean;
  uid?: string;
  resourceVersion?: string;
  reason?: string;
}

/**
 * Verify that a live HorizontalPodAutoscaler JSON object actually belongs to this release/pool/build
 * and targets the expected Deployment before mutating (relabeling/keeping) or deleting it (C-03).
 *
 * Accepts current adapter-labeled HPAs as well as legacy Helm-owned HPAs targeting the exact
 * outgoing Deployment, while rejecting any foreign HPA whose `scaleTargetRef` points elsewhere
 * or whose ownership labels/Helm release annotations disagree.
 */
export function verifyOwnedPoolHpa(
  raw: unknown,
  expected: {
    name: string;
    releaseName: string;
    poolName: string;
    buildId: string;
    deploymentName: string;
    namespace: string;
  },
): PoolHpaOwnershipCheck {
  const object = objectRecord(raw);
  const metadata = objectRecord(object?.metadata);
  const labels = objectRecord(metadata?.labels);
  const annotations = objectRecord(metadata?.annotations);
  const spec = objectRecord(object?.spec);
  const scaleTargetRef = objectRecord(spec?.scaleTargetRef);

  if (metadata?.name !== expected.name) {
    return { owned: false, reason: "metadata.name mismatch" };
  }
  if (scaleTargetRef?.kind !== "Deployment" || scaleTargetRef?.name !== expected.deploymentName) {
    return {
      owned: false,
      reason: `scaleTargetRef points to ${String(scaleTargetRef?.kind ?? "<none>")}/${String(scaleTargetRef?.name ?? "<none>")} instead of Deployment/${expected.deploymentName}`,
    };
  }

  const expectedVersion = sanitizeK8sName(expected.buildId);
  if (
    labels?.[ADAPTER_RELEASE_LABEL] !== undefined &&
    labels[ADAPTER_RELEASE_LABEL] !== expected.releaseName
  ) {
    return { owned: false, reason: `${ADAPTER_RELEASE_LABEL} label mismatch` };
  }
  if (
    labels?.["app.kubernetes.io/name"] !== undefined &&
    labels["app.kubernetes.io/name"] !== expected.releaseName
  ) {
    return { owned: false, reason: "app.kubernetes.io/name label mismatch" };
  }
  if (
    labels?.["app.kubernetes.io/component"] !== undefined &&
    labels["app.kubernetes.io/component"] !== expected.poolName
  ) {
    return { owned: false, reason: "app.kubernetes.io/component label mismatch" };
  }
  if (
    labels?.["app.kubernetes.io/version"] !== undefined &&
    labels["app.kubernetes.io/version"] !== expectedVersion
  ) {
    return { owned: false, reason: "app.kubernetes.io/version label mismatch" };
  }
  if (
    annotations?.["meta.helm.sh/release-name"] !== undefined &&
    annotations["meta.helm.sh/release-name"] !== expected.releaseName
  ) {
    return { owned: false, reason: "meta.helm.sh/release-name annotation mismatch" };
  }
  if (
    annotations?.["meta.helm.sh/release-namespace"] !== undefined &&
    annotations["meta.helm.sh/release-namespace"] !== expected.namespace
  ) {
    return { owned: false, reason: "meta.helm.sh/release-namespace annotation mismatch" };
  }

  const hasPositiveOwnership =
    labels?.[ADAPTER_RELEASE_LABEL] === expected.releaseName ||
    labels?.["app.kubernetes.io/name"] === expected.releaseName ||
    annotations?.["meta.helm.sh/release-name"] === expected.releaseName;
  if (!hasPositiveOwnership) {
    return { owned: false, reason: "missing adapter or Helm release ownership metadata" };
  }

  const uid =
    typeof metadata.uid === "string" && metadata.uid.length > 0 ? metadata.uid : undefined;
  const resourceVersion =
    typeof metadata.resourceVersion === "string" && metadata.resourceVersion.length > 0
      ? metadata.resourceVersion
      : undefined;
  return {
    owned: true,
    ...(uid ? { uid } : {}),
    ...(resourceVersion ? { resourceVersion } : {}),
  };
}

/**
 * Inspect a Deployment before scaling it down in post-cutover/post-rollback cleanup
 * (caught by `tests/model-check/cutover-lifecycle.tla.ts`).
 *
 * A concurrent rollback stamps `adapter-k8s.io/rollback-target-gen` onto its target
 * Deployments (bumping `metadata.resourceVersion`) BEFORE scaling them up or flipping
 * Service selectors. Returning `{ fenced: true }` aborts stale cleanup; returning
 * `resourceVersion` lets `kubectl scale --resource-version=<rv>` fail atomically if a
 * rollback starts between this read and the scale patch.
 */
async function readDeploymentScaleFence(
  name: string,
  namespace: string,
  expectedGeneration: number | undefined,
): Promise<{ fenced: boolean; resourceVersion?: string; reason?: string }> {
  if (expectedGeneration === undefined) return { fenced: false };
  const read = await execCapture(
    "kubectl",
    ["get", "deployment", name, "-n", namespace, "--ignore-not-found", "-o", "json"],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (read.exitCode !== 0) {
    return {
      fenced: true,
      reason: `could not verify rollback fence on ${name} (kubectl exited ${read.exitCode})`,
    };
  }
  if (!read.stdout.trim()) return { fenced: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.stdout);
  } catch {
    return { fenced: true, reason: `malformed Deployment JSON for ${name}` };
  }
  const metadata = objectRecord(objectRecord(parsed)?.metadata);
  const annotations = objectRecord(metadata?.annotations);
  const rawTargetGen = annotations?.[ROLLBACK_TARGET_GEN_ANNOTATION];
  if (typeof rawTargetGen === "string" && /^\d+$/.test(rawTargetGen)) {
    const targetGen = Number(rawTargetGen);
    if (Number.isSafeInteger(targetGen) && targetGen >= expectedGeneration) {
      return {
        fenced: true,
        reason: `rollback for generation ${targetGen} is already protecting ${name}`,
      };
    }
  }
  const resourceVersion =
    typeof metadata?.resourceVersion === "string" && metadata.resourceVersion.length > 0
      ? metadata.resourceVersion
      : undefined;
  return { fenced: false, ...(resourceVersion ? { resourceVersion } : {}) };
}

export async function scaleDownPreviousBuild(opts: {
  stillCurrent: () => Promise<boolean>;
  expectedGeneration?: number;
  releaseName: string;
  namespace: string;
  buildId: string;
  previousBuildId: string | null;
  previousPools: string[];
  replicas?: number;
}): Promise<void> {
  const { releaseName, namespace, buildId, previousBuildId, previousPools } = opts;
  const replicas = opts.replicas ?? 0;
  if (previousBuildId && previousBuildId !== buildId) {
    let scaleDownFailed = false;
    for (const poolName of previousPools) {
      // The HPA name must come from the SAME suffix-reserving helper the template
      // uses (hpa.ts truncates the base at 59, then appends "-hpa") — concatenating
      // "-hpa" onto the 63-truncated deployment name diverges past that boundary
      // (and can exceed 63 chars), so this delete silently missed the real HPA and
      // the autoscaler rescaled the parked previous build right back up.
      const { deployment: poolPrevName, hpa: poolPrevHpa } = poolResourceNames(
        releaseName,
        poolName,
        previousBuildId,
      );
      if (!(await opts.stillCurrent())) return;
      // Snapshot the HPA *before* reading Deployment protection. Otherwise a rollback
      // can finish widening between the two reads and we'd delete its fresh version.
      // C-03: read and verify the outgoing HPA's scaleTargetRef and ownership before deleting it,
      // so a same-named foreign HPA targeting another workload is never deleted by cleanup.
      const hpaRead = await execCapture(
        "kubectl",
        ["get", "hpa", poolPrevHpa, "-n", namespace, "--ignore-not-found", "-o", "json"],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (hpaRead.exitCode !== 0) {
        scaleDownFailed = true;
        console.warn(
          `  ! Could not verify outgoing autoscaler ${poolPrevHpa}; leaving ` +
            `${poolPrevName} at its current replica count because an active HPA could immediately ` +
            `undo the standby replica count: ${sanitizeForTerminal(hpaRead.stderr.trim()) || "unknown error"}`,
        );
        continue;
      }
      const preHpaFence = await readDeploymentScaleFence(
        poolPrevName,
        namespace,
        opts.expectedGeneration,
      );
      if (preHpaFence.fenced) {
        console.warn(`  ! Skipping stale scale-down of ${poolPrevName}: ${preHpaFence.reason}.`);
        return;
      }
      if (hpaRead.stdout.trim()) {
        let parsedHpa: unknown = null;
        try {
          parsedHpa = JSON.parse(hpaRead.stdout);
        } catch {
          parsedHpa = null;
        }
        const ownership = verifyOwnedPoolHpa(parsedHpa, {
          name: poolPrevHpa,
          releaseName,
          poolName,
          buildId: previousBuildId,
          deploymentName: poolPrevName,
          namespace,
        });
        if (!ownership.owned) {
          console.warn(
            `  ! Conservative cleanup: keeping HPA ${poolPrevHpa} because its ownership or ` +
              `scaleTargetRef could not be verified (${ownership.reason ?? "ambiguous"}).`,
          );
        } else {
          if (!(await opts.stillCurrent())) return;
          const { uid, resourceVersion } = ownership;
          if (!uid || !resourceVersion) {
            scaleDownFailed = true;
            console.warn(
              `  ! Missing UID or resourceVersion for ${poolPrevHpa}; skipping scale-down.`,
            );
            continue;
          }
          // kubectl delete by name has no version check. A rollback may have
          // renewed this HPA (or recreated it) while the delete was in flight.
          assertSafeNamespace(namespace);
          assertSafeKubernetesObjectName(poolPrevHpa);
          const hpaDelete = await execCaptureStdin(
            "kubectl",
            [
              "delete",
              "--raw",
              `/apis/autoscaling/v2/namespaces/${namespace}/horizontalpodautoscalers/${poolPrevHpa}`,
              "-f",
              "-",
            ],
            JSON.stringify({
              apiVersion: "v1",
              kind: "DeleteOptions",
              preconditions: { uid, resourceVersion },
            }),
            { timeoutMs: EXEC_TIMEOUTS.kubectl },
          );
          if (hpaDelete.exitCode !== 0) {
            scaleDownFailed = true;
            console.warn(
              `  ! Could not remove outgoing autoscaler ${poolPrevHpa}; leaving ` +
                `${poolPrevName} at its current replica count because that HPA could immediately ` +
                `undo the standby replica count: ${sanitizeForTerminal(hpaDelete.stderr.trim()) || "unknown error"}`,
            );
            continue;
          }
        }
      }
      // Another promotion or rollback may have started while kubectl removed the HPA.
      if (!(await opts.stillCurrent())) return;
      const preScaleFence = await readDeploymentScaleFence(
        poolPrevName,
        namespace,
        opts.expectedGeneration,
      );
      if (preScaleFence.fenced) {
        console.warn(`  ! Skipping stale scale-down of ${poolPrevName}: ${preScaleFence.reason}.`);
        return;
      }
      const scaleDown = await execCapture(
        "kubectl",
        [
          "scale",
          `deployment/${poolPrevName}`,
          "-n",
          namespace,
          `--replicas=${replicas}`,
          ...(preScaleFence.resourceVersion
            ? [`--resource-version=${preScaleFence.resourceVersion}`]
            : []),
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (scaleDown.exitCode !== 0) {
        scaleDownFailed = true;
        console.warn(
          `  ! Could not scale down ${poolPrevName}: ` +
            `${sanitizeForTerminal(scaleDown.stderr.trim()) || "unknown error"}`,
        );
      }
    }
    if (scaleDownFailed) {
      console.warn(
        `  ! Previous build ${previousBuildId} was NOT fully scaled to ${replicas} — it keeps its ` +
          `replicas until the next deploy. Scale it down manually when convenient.`,
      );
    } else {
      console.log(`  → Previous build scaled to ${replicas} (kept for rollback)`);
    }
  }
}

// 7g (E6). Clean up old deployments and the retained/versioned objects nothing needs.
// Step 7f parks the previous build, with one replica per pool when retention is enabled.
// Only retire the displaced build. Classify by EXACT deployment name
// (reconstructed with the same sanitizer the template uses) rather than a 12-char normalized
// substring — a shared prefix between two build ids could otherwise delete the wrong build.
export async function gcSupersededResources(opts: {
  displacedBuildId: string | null;
  releaseName: string;
  namespace: string;
  buildId: string;
  previousBuildId: string | null;
  pools: string[];
  previousPools: string[];
  hasPortableOrigin: boolean;
  hasHealthCheckPolicy: boolean;
}): Promise<void> {
  const { releaseName, namespace, buildId, previousBuildId, pools, previousPools } = opts;
  // The old rollback target is the only build known to have fallen out of the
  // committed pair. Another CLI can already be warming an as-yet uncommitted build.
  const displaced =
    previousBuildId &&
    opts.displacedBuildId !== buildId &&
    opts.displacedBuildId !== previousBuildId
      ? opts.displacedBuildId
      : null;
  const routingDeploy = routingServiceDeploymentName(releaseName);
  const currentRouteExtJob = routeExtJobName(releaseName, buildId);
  const currentDeployNames = new Set(
    pools.map((p) => sanitizeK8sName(`${releaseName}-${p}-${buildId}`)),
  );
  const previousDeployNames = previousBuildId
    ? new Set(previousPools.map((p) => sanitizeK8sName(`${releaseName}-${p}-${previousBuildId}`)))
    : undefined;
  // The bundle records whether this release owns GKE HealthCheckPolicies. Do not discover
  // that fact by reading cluster-scoped CRDs from a namespaced cutover ServiceAccount.
  const healthCheckPolicyCrd = opts.hasHealthCheckPolicy;

  const allDeploys = await execCapture(
    "kubectl",
    [
      "get",
      "deployments",
      "-n",
      namespace,
      "-l",
      `app.kubernetes.io/name=${releaseName}`,
      "-o",
      "json",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  // Track ConfigMaps referenced by surviving release Deployments (volumes, configMapKeyRef,
  // envFrom) so the ConfigMap sweeps below never delete a ConfigMap still mounted by a live
  // pod template (e.g. a routing-manifest snapshot still mounted after an image-only revert).
  // Fail closed (null) when the Deployment list cannot be read or parsed, mirroring N87's
  // Secret-reference discipline.
  let referencedConfigMaps: Set<string> | null = null;
  if (allDeploys.exitCode === 0 && allDeploys.stdout.trim()) {
    let deployments: Array<{
      metadata?: {
        name?: string;
        uid?: string;
        resourceVersion?: string;
        labels?: Record<string, string>;
      };
      spec?: {
        template?: {
          spec?: {
            containers?: Array<{
              name?: string;
              env?: Array<{
                name?: string;
                value?: string;
                valueFrom?: { configMapKeyRef?: { name?: string } };
              }>;
              envFrom?: Array<{ configMapRef?: { name?: string } }>;
            }>;
            volumes?: Array<{ configMap?: { name?: string } }>;
          };
        };
      };
    }> = [];
    let parsedDeployList = false;
    try {
      const parsed = JSON.parse(allDeploys.stdout) as { items?: typeof deployments };
      if (Array.isArray(parsed.items)) {
        deployments = parsed.items;
        parsedDeployList = true;
      }
    } catch {
      console.warn(
        `  ! Could not parse the release Deployment list; skipping superseded Deployment ` +
          `cleanup rather than deleting an object whose ownership cannot be proved.`,
      );
    }

    const deletedDeployNames = new Set<string>();
    for (const deployment of deployments) {
      const name = deployment.metadata?.name;
      // The routing tier is a stable in-place Deployment — never a cleanup candidate.
      // EXACT name match: a substring match would also spare (or, elsewhere, drop) a
      // pool deployment that merely contains "routing-service" in its name.
      if (!name || name === routingDeploy) continue;
      // Keep current build
      if (currentDeployNames.has(name)) continue;
      // Keep previous build (rollback target)
      if (previousDeployNames?.has(name)) {
        console.log(`  → Previous build kept for rollback: ${name}`);
        continue;
      }
      // If we don't know the previous build, we cannot classify this non-current
      // deployment as safe to delete. Be conservative and keep it as a potential
      // rollback target rather than blanket-deleting every non-current build.
      if (!previousBuildId) {
        console.log(
          `  → Conservative cleanup: keeping non-current build "${name}" ` +
            `(previous-build state unknown, cannot classify as safe to delete)`,
        );
        continue;
      }

      // S30. A common app.kubernetes.io/name label is grouping metadata, not proof that this
      // adapter owns an object. Before crossing the deletion boundary, require the dedicated
      // release label and reconstruct the exact template identity from the pool container's
      // immutable RELEASE_NAME / POOL_NAME / NEXT_BUILD_ID values. This also handles build ids
      // whose sanitized version label cannot reconstruct the raw deployment name on its own.
      const labels = deployment.metadata?.labels ?? {};
      const poolContainer = deployment.spec?.template?.spec?.containers?.find(
        (container) => container.name === "pool-server",
      );
      const envValue = (envName: string): string | undefined =>
        poolContainer?.env?.find((entry) => entry.name === envName)?.value;
      const rawBuildId = envValue("NEXT_BUILD_ID");
      const poolName = envValue("POOL_NAME");
      const templateRelease = envValue("RELEASE_NAME");
      const owned =
        labels[ADAPTER_RELEASE_LABEL] === releaseName &&
        labels["app.kubernetes.io/name"] === releaseName &&
        typeof rawBuildId === "string" &&
        rawBuildId.length > 0 &&
        typeof poolName === "string" &&
        poolName.length > 0 &&
        templateRelease === releaseName &&
        labels["app.kubernetes.io/component"] === poolName &&
        labels["app.kubernetes.io/version"] === sanitizeK8sName(rawBuildId);
      if (!owned) {
        console.warn(
          `  ! Conservative cleanup: keeping ambiguous Deployment "${name}" because its ` +
            `adapter ownership metadata is missing or inconsistent.`,
        );
        continue;
      }
      const expected = poolResourceNames(releaseName, poolName, rawBuildId);
      if (expected.deployment !== name) {
        console.warn(
          `  ! Conservative cleanup: keeping ambiguous Deployment "${name}" because its ` +
            `template identity does not match the object name.`,
        );
        continue;
      }

      if (rawBuildId !== displaced) continue;

      // Capture companions before deleting the Deployment. Adoption changes the
      // Deployment version. Recreation changes each companion version.
      const companions: Array<() => Promise<void>> = [];
      companions.push(
        await snapshotOwnedVersionedCompanion({
          kind: "hpa",
          name: expected.hpa,
          namespace,
          releaseName,
          poolName,
          buildId: rawBuildId,
          serviceName: name,
        }),
      );
      companions.push(
        await snapshotOwnedVersionedCompanion({
          kind: "service",
          name,
          namespace,
          releaseName,
          poolName,
          buildId: rawBuildId,
          serviceName: name,
        }),
      );
      if (healthCheckPolicyCrd) {
        companions.push(
          await snapshotOwnedVersionedCompanion({
            kind: "healthcheckpolicy",
            name: expected.hcp,
            namespace,
            releaseName,
            poolName,
            buildId: rawBuildId,
            serviceName: name,
          }),
        );
      }
      // A newer deploy can adopt this build after the list returned. Bind
      // deletion to both object identity and the version that we classified.
      const { uid, resourceVersion } = deployment.metadata ?? {};
      if (!uid || !resourceVersion) continue;
      assertSafeNamespace(namespace);
      assertSafeKubernetesObjectName(name);
      console.log(`  → Deleting old build: ${name}`);
      const delDeploy = await execCaptureStdin(
        "kubectl",
        ["delete", "--raw", `/apis/apps/v1/namespaces/${namespace}/deployments/${name}`, "-f", "-"],
        JSON.stringify({
          apiVersion: "v1",
          kind: "DeleteOptions",
          preconditions: { uid, resourceVersion },
        }),
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (delDeploy.exitCode !== 0 && !/not\s*found/i.test(delDeploy.stderr)) {
        console.warn(
          `  ! Could not delete old Deployment ${name}: ${sanitizeForTerminal(delDeploy.stderr.trim()) || `exit ${delDeploy.exitCode}`}`,
        );
      } else {
        deletedDeployNames.add(name);
      }
      if (!deletedDeployNames.has(name)) continue;
      for (const remove of companions) await remove();
    }

    if (parsedDeployList) {
      referencedConfigMaps = new Set<string>();
      for (const deployment of deployments) {
        const name = deployment.metadata?.name;
        if (name && deletedDeployNames.has(name)) continue;
        const podSpec = deployment.spec?.template?.spec;
        for (const vol of podSpec?.volumes ?? []) {
          if (typeof vol.configMap?.name === "string" && vol.configMap.name.length > 0) {
            referencedConfigMaps.add(vol.configMap.name);
          }
        }
        for (const c of podSpec?.containers ?? []) {
          for (const e of c.env ?? []) {
            const ref = e.valueFrom?.configMapKeyRef?.name;
            if (typeof ref === "string" && ref.length > 0) referencedConfigMaps.add(ref);
          }
          for (const ef of c.envFrom ?? []) {
            const ref = ef.configMapRef?.name;
            if (typeof ref === "string" && ref.length > 0) referencedConfigMaps.add(ref);
          }
        }
      }
    }
  }

  // Stable resources transferred out of Helm's deletion set deliberately survive without
  // rewriting their managed-by label while their pool belongs to either build in play. Once a
  // later successful cutover removes that pool from BOTH topologies, delete the exact
  // adapter-retained Service/PDB/HCP group. This is post-state
  // commit and best-effort: cleanup failure leaks bounded objects but cannot invalidate the
  // serving cutover. The helper validates ownership, labels, names, and selectors before any
  // deletion and keeps the Service as a retry anchor when a companion delete fails.
  try {
    const stableCleanup = await cleanupRetainedStablePoolResources({
      releaseName,
      namespace,
      keepPools: new Set([...pools, ...previousPools]),
      healthCheckPolicyCrd,
    });
    for (const deleted of stableCleanup.deleted) {
      console.log(`  → Deleted obsolete retained stable resource: ${deleted}`);
    }
    for (const failure of stableCleanup.failures) {
      console.warn(`  ! Retained stable-resource cleanup incomplete: ${failure}`);
    }
  } catch (err) {
    console.warn(
      `  ! Retained stable-resource cleanup could not run: ` +
        `${err instanceof Error ? err.message : String(err)}. The deploy is committed; ` +
        `the retained objects were left in place for a later retry.`,
    );
  }

  // Clean up OLD route-ext Jobs (K8s Jobs are immutable; each deploy creates a fresh
  // one). Skip the CURRENT job by EXACT name — a fuzzy build-id substring match here
  // (12-char slice vs the name's 10-char slice) previously deleted the running job
  // before it could register the extension, so the traffic ext never got reconciled.
  const oldJobs = await execCapture(
    "kubectl",
    [
      "get",
      "jobs",
      "-n",
      namespace,
      "-l",
      `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=route-ext-job`,
      "-o",
      'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (oldJobs.exitCode === 0) {
    for (const jobName of oldJobs.stdout.trim().split("\n")) {
      if (
        !jobName ||
        jobName === currentRouteExtJob ||
        !displaced ||
        displaced === previousBuildId ||
        jobName !== routeExtJobName(releaseName, displaced)
      )
        continue;
      await execCapture("kubectl", ["delete", "job", jobName, "-n", namespace], {
        timeoutMs: EXEC_TIMEOUTS.kubectl,
      });
    }
  }

  // Prune retained routing-manifest snapshot ConfigMaps that belong to neither the
  // current nor the previous build. Deploy and rollback each retain one (up to ~1 MiB
  // of etcd apiece) and nothing else ever deleted them, so they accumulated
  // unboundedly. Classify by EXACT snapshot name (the same helper that named them);
  // mirror the deployment cleanup's conservatism above — with no known previous
  // build, non-current snapshots can't be classified as safe to delete, so keep them.
  // Best-effort: state is already committed (7d), a failure here only leaks storage.
  if (previousBuildId) {
    const inventoryList = await execCapture(
      "kubectl",
      [
        "get",
        "configmaps",
        "-n",
        namespace,
        "-l",
        `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=retained-build-inventory`,
        "-o",
        "json",
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (inventoryList.exitCode === 0 && inventoryList.stdout.trim()) {
      let inventoryItems: unknown[] = [];
      try {
        const parsed = JSON.parse(inventoryList.stdout) as { items?: unknown };
        inventoryItems = Array.isArray(parsed?.items) ? parsed.items : [];
      } catch {
        console.warn(
          "  ! Could not parse old retention inventory list; keeping them for a later cleanup",
        );
      }
      for (const item of inventoryItems) {
        try {
          const object = item as {
            metadata?: {
              name?: string;
              uid?: string;
              resourceVersion?: string;
              labels?: Record<string, string>;
            };
            data?: Record<string, string>;
          };
          const inventory = JSON.parse(object.data?.["inventory.json"] ?? "null") as {
            buildId?: string;
          } | null;
          if (
            !inventory?.buildId ||
            inventory.buildId !== displaced ||
            inventory.buildId === buildId ||
            inventory.buildId === previousBuildId
          )
            continue;
          if (
            !object.metadata?.name ||
            object.metadata.name !== retentionName(releaseName, inventory.buildId) ||
            object.metadata.labels?.["app.kubernetes.io/name"] !== releaseName
          )
            continue;
          await execCapture(
            "kubectl",
            ["delete", "configmap", object.metadata.name, "-n", namespace],
            { timeoutMs: EXEC_TIMEOUTS.kubectl },
          );
        } catch {
          console.warn(
            "  ! Could not verify an old retention inventory ConfigMap; skipping it and continuing cleanup",
          );
        }
      }
    }
    const keepSnapshots = new Set([
      routingManifestSnapshotName(releaseName, buildId),
      routingManifestSnapshotName(releaseName, previousBuildId),
    ]);
    if (referencedConfigMaps === null) {
      console.warn(
        `  ! Could not read which ConfigMaps the release's Deployments mount ` +
          `(kubectl exit ${allDeploys.exitCode}) — skipping routing-manifest snapshot prune. ` +
          `Old snapshots stay until the next successful deploy.`,
      );
    } else {
      const snapshots = await execCapture(
        "kubectl",
        [
          "get",
          "configmaps",
          "-n",
          namespace,
          "-l",
          `app.kubernetes.io/name=${releaseName},` +
            `app.kubernetes.io/component=${ROUTING_MANIFEST_SNAPSHOT_COMPONENT}`,
          "-o",
          'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (snapshots.exitCode === 0) {
        for (const cmName of snapshots.stdout.trim().split("\n")) {
          if (
            !cmName ||
            keepSnapshots.has(cmName) ||
            referencedConfigMaps.has(cmName) ||
            !displaced ||
            cmName !== routingManifestSnapshotName(releaseName, displaced)
          )
            continue;
          console.log(`  → Deleting old routing-manifest snapshot: ${cmName}`);
          await execCapture("kubectl", ["delete", "configmap", cmName, "-n", namespace], {
            timeoutMs: EXEC_TIMEOUTS.kubectl,
          });
        }
      }
    }

    if (opts.hasPortableOrigin) {
      const keepPlans = new Set([
        compositionPlanConfigMapName(releaseName, buildId),
        compositionPlanConfigMapName(releaseName, previousBuildId),
      ]);
      const plans = await execCapture(
        "kubectl",
        [
          "get",
          "configmaps",
          "-n",
          namespace,
          "-l",
          `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=${COMPOSITION_PLAN_COMPONENT}`,
          "-o",
          'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (plans.exitCode === 0) {
        for (const cmName of plans.stdout.trim().split("\n")) {
          if (
            !cmName ||
            keepPlans.has(cmName) ||
            !displaced ||
            cmName !== compositionPlanConfigMapName(releaseName, displaced)
          )
            continue;
          console.log(`  → Deleting old composition plan: ${cmName}`);
          await execCapture("kubectl", ["delete", "configmap", cmName, "-n", namespace], {
            timeoutMs: EXEC_TIMEOUTS.kubectl,
          });
        }
      }
    }

    // Emit-metadata ConfigMaps (job-mode bundles), same policy. They carry keep-at-birth
    // (a forcePromotion re-run of the parked previous build mounts ITS ConfigMap, so the
    // reconciler must not prune it) — which also means no sync ever deletes them, so
    // without this sweep they accumulate one per build forever. Imperative releases have
    // none; the listing is just empty there.
    const keepEmitMeta = new Set([
      emitMetadataConfigMapName(releaseName, buildId),
      emitMetadataConfigMapName(releaseName, previousBuildId),
    ]);
    const emitMetas = await execCapture(
      "kubectl",
      [
        "get",
        "configmaps",
        "-n",
        namespace,
        "-l",
        `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=${EMIT_METADATA_COMPONENT}`,
        "-o",
        'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (emitMetas.exitCode === 0) {
      for (const cmName of emitMetas.stdout.trim().split("\n")) {
        if (
          !cmName ||
          keepEmitMeta.has(cmName) ||
          referencedConfigMaps?.has(cmName) ||
          !displaced ||
          cmName !== emitMetadataConfigMapName(releaseName, displaced)
        )
          continue;
        console.log(`  → Deleting old emit-metadata ConfigMap: ${cmName}`);
        await execCapture("kubectl", ["delete", "configmap", cmName, "-n", namespace], {
          timeoutMs: EXEC_TIMEOUTS.kubectl,
        });
      }
    }

    // Completed/failed cutover Jobs have NO ttlSecondsAfterFinished so re-syncs stay
    // idempotent (cutover-job.ts). Sweep finished Jobs belonging to neither the current nor
    // the previous build (keeping both base and `-force` names) and never deleting any active
    // or non-terminal Job.
    const currentCutoverJob = cutoverJobName(releaseName, buildId);
    const previousCutoverJob = cutoverJobName(releaseName, previousBuildId);
    const keepCutoverJobs = new Set([
      currentCutoverJob,
      `${currentCutoverJob}-force`,
      previousCutoverJob,
      `${previousCutoverJob}-force`,
    ]);
    const cutoverJobs = await execCapture(
      "kubectl",
      [
        "get",
        "jobs",
        "-n",
        namespace,
        "-l",
        `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=${CUTOVER_JOB_COMPONENT}`,
        "-o",
        "json",
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (cutoverJobs.exitCode === 0 && cutoverJobs.stdout.trim()) {
      try {
        const parsed = JSON.parse(cutoverJobs.stdout) as {
          items?: Array<{
            metadata?: {
              name?: string;
              uid?: string;
              resourceVersion?: string;
              labels?: Record<string, string>;
            };
            status?: {
              active?: number;
              conditions?: Array<{ type?: string; status?: string }>;
            };
          }>;
        };
        for (const job of Array.isArray(parsed?.items) ? parsed.items : []) {
          const jobName = job.metadata?.name;
          if (!jobName || keepCutoverJobs.has(jobName)) continue;
          if (
            job.metadata?.labels?.["app.kubernetes.io/name"] !== releaseName ||
            job.metadata?.labels?.["app.kubernetes.io/component"] !== CUTOVER_JOB_COMPONENT
          ) {
            continue;
          }
          if ((job.status?.active ?? 0) > 0) continue;
          const conditions = Array.isArray(job.status?.conditions) ? job.status.conditions : [];
          const isTerminal = conditions.some(
            (c) => (c?.type === "Complete" || c?.type === "Failed") && c?.status === "True",
          );
          if (!isTerminal) continue;
          console.log(`  → Deleting old cutover Job: ${jobName}`);
          await execCapture(
            "kubectl",
            ["delete", "job", jobName, "-n", namespace, "--ignore-not-found"],
            {
              timeoutMs: EXEC_TIMEOUTS.kubectl,
            },
          );
        }
      } catch {
        console.warn("  ! Could not parse old cutover Job list; keeping them for a later cleanup");
      }
    }
  }

  // N87. Prune internal dispatch Secrets that no Deployment references any more. Each
  // build renders its OWN Secret (`<release>-ihs-<build>-<digest>`) annotated
  // `helm.sh/resource-policy: keep`, so helm never prunes them — deliberately: the
  // retained previous build's pods reference theirs BY NAME and a missing secretKeyRef is
  // CreateContainerConfigError, so pruning on upgrade would brick both a restart in the
  // deploy window and the rollback. Keeping them makes GC this step's job (the
  // routing-manifest snapshots accumulated unboundedly for exactly the same reason).
  //
  // Classify by what is actually REFERENCED, not by build id: that covers the current
  // build, the retained previous build, the LEGACY stable-named Secret still needed by a
  // pre-N87 rollback target, the builds whose Deployments were just deleted above, and
  // leftovers from an earlier incarnation of this release name — with no assumption about
  // which builds exist. Conservative on every failure: an unreadable or unparseable
  // reference set skips the sweep entirely, because deleting a Secret a live pod template
  // needs would brick that build's restarts. Best-effort — state is already committed
  // (7d), so a failure here only leaks a handful of 64-byte Secrets.
  const deploySpecs = await execCapture(
    "kubectl",
    [
      "get",
      "deployments",
      "-n",
      namespace,
      "-l",
      `app.kubernetes.io/name=${releaseName}`,
      "-o",
      "json",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  let referencedSecrets: Set<string> | null = null;
  if (deploySpecs.exitCode === 0 && deploySpecs.stdout.trim()) {
    try {
      const parsed = JSON.parse(deploySpecs.stdout) as {
        items?: {
          spec?: {
            template?: {
              spec?: {
                containers?: { env?: { valueFrom?: { secretKeyRef?: { name?: string } } }[] }[];
              };
            };
          };
        }[];
      };
      // Every secretKeyRef, not only the internal one — a superset is harmless here
      // because only Secrets carrying the internal-secret component label are candidates.
      referencedSecrets = new Set(
        (parsed.items ?? []).flatMap((d) =>
          (d.spec?.template?.spec?.containers ?? []).flatMap((c) =>
            (c.env ?? [])
              .map((e) => e.valueFrom?.secretKeyRef?.name)
              .filter((n): n is string => typeof n === "string" && n.length > 0),
          ),
        ),
      );
      // Belt and braces: this deploy's own Secret is referenced by definition, and the
      // pod templates it belongs to may not be listed yet on a slow API read.
      referencedSecrets.add(internalSecretName(releaseName, buildId));
      if (previousBuildId) {
        referencedSecrets.add(internalSecretName(releaseName, previousBuildId));
      }
    } catch {
      referencedSecrets = null;
    }
  }
  if (referencedSecrets === null) {
    console.warn(
      `  ! Could not read which Secrets the release's Deployments reference ` +
        `(kubectl exit ${deploySpecs.exitCode}) — skipping the internal-secret prune. ` +
        `Old per-build dispatch Secrets stay until the next successful deploy.`,
    );
  } else {
    const internalSecrets = await execCapture(
      "kubectl",
      [
        "get",
        "secrets",
        "-n",
        namespace,
        "-l",
        `app.kubernetes.io/name=${releaseName},` +
          `app.kubernetes.io/component=${INTERNAL_SECRET_COMPONENT}`,
        "-o",
        'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (internalSecrets.exitCode === 0) {
      for (const secretName of internalSecrets.stdout.trim().split("\n")) {
        // A reference snapshot cannot rule out a newer deploy installing its
        // Secret and workload between our reads. Only the positively displaced
        // build belongs to this cleanup attempt.
        if (
          !displaced ||
          secretName !== internalSecretName(releaseName, displaced) ||
          referencedSecrets.has(secretName)
        )
          continue;
        console.log(`  → Deleting unreferenced internal dispatch Secret: ${secretName}`);
        await execCapture("kubectl", ["delete", "secret", secretName, "-n", namespace], {
          timeoutMs: EXEC_TIMEOUTS.kubectl,
        });
      }
    }
  }
}

/**
 * N26: the capacity a rolled-back build must come back at. Rollback used to scale the
 * target to a hardcoded 2 replicas and (re)create its HPA from the chart defaults
 * (min 1 / max 3): roll back a build that was serving 20 under load and the site returns
 * on 2 pods that can autoscale to 3 — a self-inflicted overload during an incident.
 * Deploy's mirror of this decision (the retained-manifest replica probe) refuses to guess
 * at all; here the guess is bounded by what the CURRENT build is actually running.
 *
 * Pure so the arithmetic is unit-testable without a cluster.
 */
export const ROLLBACK_MIN_REPLICAS = 2;

export interface LiveCapacity {
  /** `.spec.replicas` of the current build's Deployment (null = unreadable/absent). */
  specReplicas: number | null;
  /** `.status.readyReplicas` — pods actually serving right now. */
  readyReplicas: number | null;
  /** HPA `.status.desiredReplicas` — what the autoscaler had decided under load. */
  hpaDesired: number | null;
  /** HPA `.spec.maxReplicas` — the ceiling the current build was allowed to reach. */
  hpaMax: number | null;
}

export function planRollbackCapacity(
  observed: LiveCapacity,
  scaling: { min: number; max: number; targetCPU: number },
): { replicas: number; min: number; max: number } {
  const live = Math.max(
    observed.specReplicas ?? 0,
    observed.readyReplicas ?? 0,
    observed.hpaDesired ?? 0,
  );
  const replicas = Math.max(ROLLBACK_MIN_REPLICAS, scaling.min, live);
  // The HPA must not immediately undo the scale-up (min) and must be able to grow past
  // where the current build already was (max). The next deploy omits this HPA when it parks
  // the build again, so this widening is scoped to the incident.
  return { replicas, min: replicas, max: Math.max(scaling.max, observed.hpaMax ?? 0, replicas) };
}

/**
 * Read what the CURRENT build is running, machine-readably: `--ignore-not-found` makes a
 * genuinely absent Deployment/HPA exit 0 with empty stdout, so a non-zero exit is a real
 * read failure. A read failure does NOT abort the rollback (the current build may be the
 * broken thing we are escaping) — it degrades to the configured floor and says so.
 */
export async function readLiveCapacity(
  releaseName: string,
  pool: string,
  currentBuildId: string,
  namespace: string,
): Promise<{ observed: LiveCapacity; unreadable: string[] }> {
  const { deployment, hpa } = poolResourceNames(releaseName, pool, currentBuildId);
  const unreadable: string[] = [];
  const observed: LiveCapacity = {
    specReplicas: null,
    readyReplicas: null,
    hpaDesired: null,
    hpaMax: null,
  };

  const dep = await execCapture(
    "kubectl",
    [
      "get",
      "deployment",
      deployment,
      "-n",
      namespace,
      "--ignore-not-found",
      "-o",
      "jsonpath={.metadata.name}|{.spec.replicas}|{.status.readyReplicas}",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (dep.exitCode !== 0) unreadable.push(`deployment ${deployment}`);
  else {
    const [name, spec, ready] = dep.stdout.trim().split("|");
    if (name) {
      const s = parseInt(spec ?? "", 10);
      const r = parseInt(ready ?? "", 10);
      if (Number.isFinite(s)) observed.specReplicas = s;
      if (Number.isFinite(r)) observed.readyReplicas = r;
    }
  }

  const hpaRes = await execCapture(
    "kubectl",
    [
      "get",
      "hpa",
      hpa,
      "-n",
      namespace,
      "--ignore-not-found",
      "-o",
      "jsonpath={.metadata.name}|{.status.desiredReplicas}|{.spec.maxReplicas}",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (hpaRes.exitCode !== 0) unreadable.push(`hpa ${hpa}`);
  else {
    const [name, desired, max] = hpaRes.stdout.trim().split("|");
    if (name) {
      const d = parseInt(desired ?? "", 10);
      const m = parseInt(max ?? "", 10);
      if (Number.isFinite(d)) observed.hpaDesired = d;
      if (Number.isFinite(m)) observed.hpaMax = m;
    }
  }

  return { observed, unreadable };
}
