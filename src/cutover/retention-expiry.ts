import { execCapture, EXEC_TIMEOUTS } from "../cli/exec.js";
import { retentionCleanupServiceAccountName } from "../emit/templates/retention-cleanup.js";
import {
  assertSafeBuildId,
  assertSafeKubernetesObjectName,
  assertSafeNamespace,
  assertSafePoolName,
  assertSafeReleaseName,
  sanitizeK8sName,
} from "../emit/templates/utils.js";
import { RETENTION_EXPIRY_ANNOTATION } from "../retention-expiry.js";

/**
 * Monotonic `(generation, phase)` fence on the retention-cleanup Role (caught by
 * `tests/model-check/retention-expiry.tla.ts`). Prevents a stale post-cutover `arm`
 * from re-granting `deployments/scale` on a build after a concurrent rollback has
 * revoked the Role for that generation or committed a newer generation.
 */
export const RETENTION_SCALE_FENCE_ANNOTATION = "adapter-k8s.io/scale-fence";

/**
 * Generation fence stamped onto rollback target Deployments at the start of `runRevert`
 * before scaling up or flipping Services (caught by `tests/model-check/cutover-lifecycle.tla.ts`).
 * Stale post-cutover cleanup checks this annotation and uses Deployment `resourceVersion` CAS
 * on `kubectl scale` so it can never park a build that a concurrent rollback is restoring.
 */
export const ROLLBACK_TARGET_GEN_ANNOTATION = "adapter-k8s.io/rollback-target-gen";

export interface RetentionScaleFence {
  generation: number;
  phase: "arm" | "revoke";
}

function parseScaleFence(raw: unknown): RetentionScaleFence | null {
  if (raw === undefined) return { generation: 0, phase: "arm" };
  if (typeof raw !== "string") return null;
  const match = /^(\d+):(arm|revoke)$/.exec(raw);
  if (!match) return null;
  const generation = Number(match[1]);
  if (!Number.isSafeInteger(generation) || generation < 0) return null;
  return { generation, phase: match[2] as "arm" | "revoke" };
}

function isFenceAllowed(current: RetentionScaleFence, incoming: RetentionScaleFence): boolean {
  if (incoming.phase === "revoke") {
    return incoming.generation >= current.generation;
  }
  return (
    incoming.generation > current.generation ||
    (incoming.generation === current.generation && current.phase === "arm")
  );
}

/** Renewing the marker fences cleanup; a crashed rollback still has a finite recovery window. */
export async function setRetentionExpiry(
  release: string,
  namespace: string,
  buildId: string,
  pools: string[],
  expiresAt: number,
  allowMissing = false,
  extraAnnotations?: Record<string, string>,
): Promise<void> {
  assertSafeReleaseName(release);
  assertSafeNamespace(namespace);
  assertSafeBuildId(buildId);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0)
    throw new Error("Invalid retention expiry");
  for (const pool of pools) {
    assertSafePoolName(pool);
    const name = sanitizeK8sName(`${release}-${pool}-${buildId}`);
    const result = await execCapture(
      "kubectl",
      [
        "patch",
        "deployment",
        name,
        "-n",
        namespace,
        "--type=merge",
        "-p",
        JSON.stringify({
          metadata: {
            annotations: {
              [RETENTION_EXPIRY_ANNOTATION]: JSON.stringify({ buildId, expiresAt }),
              ...extraAnnotations,
            },
          },
        }),
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (result.exitCode !== 0) {
      // A plain GitOps Job can start before its Deployment exists. No old cleanup
      // snapshot can affect a future object with a different UID; D1 still waits for it.
      if (allowMissing) {
        const existing = await execCapture(
          "kubectl",
          ["get", "deployment", name, "-n", namespace, "--ignore-not-found", "-o", "name"],
          { timeoutMs: EXEC_TIMEOUTS.kubectl },
        );
        if (existing.exitCode === 0 && !existing.stdout.trim()) continue;
      }
      throw new Error(`Could not arm retention expiry for ${name}`);
    }
  }
}

export async function protectRetentionBuild(
  release: string,
  namespace: string,
  buildId: string,
  pools: string[],
  rollbackTargetGeneration?: number,
): Promise<void> {
  const extraAnnotations =
    rollbackTargetGeneration !== undefined &&
    Number.isSafeInteger(rollbackTargetGeneration) &&
    rollbackTargetGeneration >= 0
      ? { [ROLLBACK_TARGET_GEN_ANNOTATION]: String(rollbackTargetGeneration) }
      : undefined;
  await setRetentionExpiry(
    release,
    namespace,
    buildId,
    pools,
    // Cover the maximum configured grace window (3,600s) plus the 120s ConfigMap projection
    // allowance so protecting a live standby can never shorten its cleanup marker below its
    // published retention-index deadline.
    Date.now() + 3_720_000,
    true,
    extraAnnotations,
  );
}

/**
 * Synchronize the retention-cleanup Role's `apps/deployments/scale` `resourceNames` strictly to
 * the currently-parked standby Deployment names (M2 / CWE-266).
 *
 * Called ONLY AFTER cutover + state commit succeeds (so live production Deployments are never
 * writable during `helm upgrade` or after an aborted deploy), and called with `scaleTargets: []`
 * BEFORE rollback switches traffic back to a standby build (revoking scale authority on the
 * restored production build).
 *
 * When `fence` is supplied, enforces a monotonic `(generation, phase)` ordering stored in
 * `adapter-k8s.io/scale-fence` alongside the Role's `resourceVersion` CAS so a stale post-cutover
 * arm can never overwrite a concurrent rollback's revocation or a newer generation's target.
 *
 * No-ops cleanly if the retention-cleanup Role does not exist in the cluster (retention off).
 */
export type RetentionScaleSyncResult = "patched" | "stale" | "not-found" | "failed";

export async function syncRetentionCleanupScaleTargets(options: {
  releaseName: string;
  namespace: string;
  scaleTargets: readonly string[];
  fence?: RetentionScaleFence;
}): Promise<RetentionScaleSyncResult> {
  const { releaseName, namespace, scaleTargets, fence } = options;
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
  if (fence !== undefined && (!Number.isSafeInteger(fence.generation) || fence.generation < 0)) {
    throw new Error("Invalid retention scale fence generation");
  }
  const normalizedTargets = [...new Set(scaleTargets)].sort();
  for (const target of normalizedTargets) {
    assertSafeKubernetesObjectName(target, "retention scale target");
  }
  const roleName = retentionCleanupServiceAccountName(releaseName);
  const existing = await execCapture(
    "kubectl",
    ["get", "role", roleName, "-n", namespace, "--ignore-not-found", "-o", "json"],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (existing.exitCode !== 0) {
    return "failed";
  }
  if (!existing.stdout.trim()) {
    return "not-found";
  }
  let parsed: {
    metadata?: { resourceVersion?: string; annotations?: Record<string, unknown> };
    rules?: Array<Record<string, unknown>>;
  };
  try {
    parsed = JSON.parse(existing.stdout) as {
      metadata?: { resourceVersion?: string; annotations?: Record<string, unknown> };
      rules?: Array<Record<string, unknown>>;
    };
  } catch {
    return "failed";
  }
  if (!Array.isArray(parsed.rules)) return "not-found";

  if (fence) {
    const currentFence = parseScaleFence(
      parsed.metadata?.annotations?.[RETENTION_SCALE_FENCE_ANNOTATION],
    );
    if (!currentFence) return "failed";
    if (!isFenceAllowed(currentFence, fence)) return "stale";
  }

  const isScaleRule = (rule: Record<string, unknown>): boolean => {
    const groups = Array.isArray(rule.apiGroups) ? rule.apiGroups : [];
    const resources = Array.isArray(rule.resources) ? rule.resources : [];
    return groups.includes("apps") && resources.includes("deployments/scale");
  };
  const nextRules = parsed.rules.filter((rule) => !isScaleRule(rule));
  if (normalizedTargets.length > 0) {
    nextRules.push({
      apiGroups: ["apps"],
      resources: ["deployments/scale"],
      resourceNames: normalizedTargets,
      verbs: ["patch"],
    });
  }
  const metadataPatch: Record<string, unknown> = {};
  if (parsed.metadata?.resourceVersion) {
    metadataPatch.resourceVersion = parsed.metadata.resourceVersion;
  }
  if (fence) {
    metadataPatch.annotations = {
      [RETENTION_SCALE_FENCE_ANNOTATION]: `${fence.generation}:${fence.phase}`,
    };
  }
  const patched = await execCapture(
    "kubectl",
    [
      "patch",
      "role",
      roleName,
      "-n",
      namespace,
      "--type=merge",
      "-p",
      JSON.stringify({
        ...(Object.keys(metadataPatch).length > 0 ? { metadata: metadataPatch } : {}),
        rules: nextRules,
      }),
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  return patched.exitCode === 0 ? "patched" : "failed";
}
