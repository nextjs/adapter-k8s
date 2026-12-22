import { writeFileSync } from "node:fs";
import {
  deleteManagedCacheIdentity,
  readManagedCacheIdentity,
  withManagedCacheOperation,
  type ManagedCacheIdentity,
} from "./cache-identity.js";
import { isAlreadyGoneError } from "./deletion-outcome.js";
import { EXEC_TIMEOUTS, execCapture } from "./exec.js";
import { verifyMemorystoreOwnershipForDelete } from "./provision-cache.js";
import { sanitizeForTerminal } from "./terminal.js";

interface ManagedCacheInfrastructureState {
  cacheProjectId?: string;
  cacheRegion?: string;
  cacheProvisioningPending?: string;
}

interface ManagedCacheDeleteCommand {
  command: string;
  args: string[];
  desc: string;
}

export interface ManagedCacheOwnershipCheck {
  instanceName: string;
  projectId: string;
  region: string;
  expectedOwner: string;
}

export type ManagedCacheCleanupResult =
  | { status: "cleared"; cloudAlreadyAbsent: boolean }
  | { status: "cloud-delete-failed"; detail: string }
  | { status: "identity-delete-failed"; detail: string };

/**
 * Finish one managed-cache deletion in recovery-safe order.
 *
 * The local coordinates are the retry authority after a cloud timeout or cluster RBAC failure.
 * Clear them only after the provider confirms the instance is gone and Kubernetes confirms the
 * coordination claim is gone. Repeating this sequence is safe because provider absence counts as
 * a confirmed cloud deletion.
 */
interface CleanupOptions {
  releaseName: string;
  namespace: string;
  deletion: ManagedCacheDeleteCommand;
  ownership: ManagedCacheOwnershipCheck;
  /**
   * Optional pre-tenant-binding `<release>-cache` fallback checked when the tenant-scoped
   * instance is already absent: deletes it if it carries `ownership.expectedOwner` (previously
   * adopted) or explicit `ADAPTER_K8S_ADOPT_LEGACY_CACHE=<legacyName>`, leaves it untouched if
   * owned by another tenant, and fails closed if unowned.
   */
  legacyFallback?: {
    instanceName: string;
    deletion: ManagedCacheDeleteCommand;
  };
  infrastructure?: ManagedCacheInfrastructureState;
  infrastructurePath?: string;
}

export async function cleanupManagedCache(
  options: CleanupOptions,
): Promise<ManagedCacheCleanupResult> {
  try {
    return await withManagedCacheOperation(
      options.releaseName,
      options.namespace,
      "cleanup",
      (setWritePending) => cleanupUnderLock(options, setWritePending),
    );
  } catch (error) {
    return {
      status: "cloud-delete-failed",
      detail: sanitizeForTerminal(error instanceof Error ? error.message : String(error)),
    };
  }
}

async function cleanupUnderLock(
  options: CleanupOptions,
  setWritePending: (pending: boolean) => void,
): Promise<ManagedCacheCleanupResult> {
  // Snapshot before even describing the instance. A NOT_FOUND reply can race a new
  // same-coordinate claim. Reading the claim afterward would authorize deleting it. UID and
  // resourceVersion bind the subsequent preconditioned delete strictly to this claim generation.
  // If a replacement claim is created while GCP is deleting the old instance, the stale
  // precondition (409 Conflict) or null snapshot leaves the replacement claim intact.
  let claimSnapshot:
    | { ok: true; identity: ManagedCacheIdentity | null }
    | { ok: false; detail: string };
  try {
    claimSnapshot = {
      ok: true,
      identity: await readManagedCacheIdentity(options.releaseName, options.namespace),
    };
  } catch (error) {
    claimSnapshot = {
      ok: false,
      detail: sanitizeForTerminal(error instanceof Error ? error.message : String(error)),
    };
  }

  const check = await verifyMemorystoreOwnershipForDelete(options.ownership);
  if (!check.ok) {
    return {
      status: "cloud-delete-failed",
      detail: sanitizeForTerminal(check.detail),
    };
  }
  let cloudAlreadyAbsent = check.alreadyAbsent;
  let activeDeletion = options.deletion;

  if (
    cloudAlreadyAbsent &&
    options.legacyFallback &&
    options.legacyFallback.instanceName !== options.ownership.instanceName
  ) {
    const legacyCheck = await verifyMemorystoreOwnershipForDelete({
      instanceName: options.legacyFallback.instanceName,
      projectId: options.ownership.projectId,
      region: options.ownership.region,
      expectedOwner: options.ownership.expectedOwner,
    });
    if (legacyCheck.ok && !legacyCheck.alreadyAbsent) {
      cloudAlreadyAbsent = false;
      activeDeletion = options.legacyFallback.deletion;
    } else if (!legacyCheck.ok && !legacyCheck.detail.includes("belongs to a different tenant")) {
      return {
        status: "cloud-delete-failed",
        detail: sanitizeForTerminal(legacyCheck.detail),
      };
    }
  }

  if (!cloudAlreadyAbsent) {
    setWritePending(true);
    const cloudDelete = await execCapture(activeDeletion.command, activeDeletion.args, {
      timeoutMs: EXEC_TIMEOUTS.cloudOperation,
    });
    cloudAlreadyAbsent = cloudDelete.exitCode !== 0 && isAlreadyGoneError(cloudDelete.stderr);
    if (cloudDelete.exitCode !== 0 && !cloudAlreadyAbsent) {
      return {
        status: "cloud-delete-failed",
        detail: sanitizeForTerminal(cloudDelete.stderr.trim()) || `exit ${cloudDelete.exitCode}`,
      };
    }
    setWritePending(false);
  }

  if (!claimSnapshot.ok) {
    return {
      status: "identity-delete-failed",
      detail: claimSnapshot.detail,
    };
  }

  const identityDelete = await deleteManagedCacheIdentity({
    releaseName: options.releaseName,
    namespace: options.namespace,
    expected: {
      projectId: options.ownership.projectId,
      region: options.ownership.region,
    },
    snapshot: claimSnapshot.identity,
  });
  if (!identityDelete.ok) {
    return {
      status: "identity-delete-failed",
      detail: identityDelete.detail,
    };
  }

  if (options.infrastructure && options.infrastructurePath) {
    delete options.infrastructure.cacheRegion;
    delete options.infrastructure.cacheProjectId;
    delete options.infrastructure.cacheProvisioningPending;
    writeFileSync(options.infrastructurePath, JSON.stringify(options.infrastructure, null, 2));
  }
  return { status: "cleared", cloudAlreadyAbsent };
}
