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

/** Renewing the marker fences cleanup; a crashed rollback still has a finite recovery window. */
export async function setRetentionExpiry(
  release: string,
  namespace: string,
  buildId: string,
  pools: string[],
  expiresAt: number,
  allowMissing = false,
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
): Promise<void> {
  await setRetentionExpiry(release, namespace, buildId, pools, Date.now() + 3_600_000, true);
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
 * No-ops cleanly if the retention-cleanup Role does not exist in the cluster (retention off).
 */
export type RetentionScaleSyncResult = "patched" | "not-found" | "failed";

export async function syncRetentionCleanupScaleTargets(options: {
  releaseName: string;
  namespace: string;
  scaleTargets: readonly string[];
}): Promise<RetentionScaleSyncResult> {
  const { releaseName, namespace, scaleTargets } = options;
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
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
  let parsed: { metadata?: { resourceVersion?: string }; rules?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(existing.stdout) as { rules?: Array<Record<string, unknown>> };
  } catch {
    return "failed";
  }
  if (!Array.isArray(parsed.rules)) return "not-found";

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
        ...(parsed.metadata?.resourceVersion
          ? { metadata: { resourceVersion: parsed.metadata.resourceVersion } }
          : {}),
        rules: nextRules,
      }),
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  return patched.exitCode === 0 ? "patched" : "failed";
}
