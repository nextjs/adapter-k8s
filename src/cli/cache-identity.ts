import { isAlreadyGoneError } from "./deletion-outcome.js";
import { EXEC_TIMEOUTS, execCapture, execCaptureStdin } from "./exec.js";
import { sanitizeForTerminal } from "./terminal.js";
import {
  assertSafeNamespace,
  assertSafeProjectId,
  assertSafeRegion,
  assertSafeReleaseName,
} from "../emit/templates/utils.js";

export const MANAGED_CACHE_IDENTITY_COMPONENT = "managed-cache-identity";

export interface ManagedCacheIdentity {
  projectId: string;
  region: string;
  /** Kubernetes object UID, populated when read from the API server. */
  uid?: string;
  /** Kubernetes resourceVersion, populated when read from the API server. */
  resourceVersion?: string;
}

export function managedCacheIdentityName(releaseName: string): string {
  assertSafeReleaseName(releaseName);
  return `${releaseName}-cache-identity`;
}

function validateIdentity(identity: ManagedCacheIdentity): void {
  assertSafeProjectId(identity.projectId);
  assertSafeRegion(identity.region);
}

/**
 * Read the cluster-side identity that serializes paid cache creation across deploy hosts.
 * Its values are coordination state, not cloud authorization: callers still compare them with
 * the authenticated composition plan before executing a GCP operation.
 */
export async function readManagedCacheIdentity(
  releaseName: string,
  namespace: string,
): Promise<ManagedCacheIdentity | null> {
  const name = managedCacheIdentityName(releaseName);
  assertSafeNamespace(namespace);
  const result = await execCapture(
    "kubectl",
    ["get", "configmap", name, "-n", namespace, "--ignore-not-found", "-o", "json"],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Could not read managed-cache identity ConfigMap ${name}: ` +
        `${sanitizeForTerminal(result.stderr.trim()) || `kubectl exited ${result.exitCode}`}`,
    );
  }
  if (!result.stdout.trim()) return null;

  let object: {
    metadata?: {
      labels?: Record<string, unknown>;
      uid?: unknown;
      resourceVersion?: unknown;
    };
    data?: Record<string, unknown>;
  };
  try {
    object = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `Managed-cache identity ConfigMap ${name} returned invalid JSON: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const labels = object.metadata?.labels;
  if (
    labels?.["app.kubernetes.io/name"] !== releaseName ||
    labels?.["app.kubernetes.io/component"] !== MANAGED_CACHE_IDENTITY_COMPONENT ||
    labels?.["adapter-k8s.dev/release"] !== releaseName
  ) {
    throw new Error(
      `ConfigMap ${name} has foreign or incomplete ownership metadata; refusing to use it ` +
        `to coordinate paid cache infrastructure.`,
    );
  }
  const projectId = object.data?.projectId;
  const region = object.data?.region;
  if (typeof projectId !== "string" || typeof region !== "string") {
    throw new Error(`Managed-cache identity ConfigMap ${name} has incomplete coordinates.`);
  }
  const uid =
    typeof object.metadata?.uid === "string" && object.metadata.uid.length > 0
      ? object.metadata.uid
      : undefined;
  const resourceVersion =
    typeof object.metadata?.resourceVersion === "string" &&
    object.metadata.resourceVersion.length > 0
      ? object.metadata.resourceVersion
      : undefined;
  const identity: ManagedCacheIdentity = {
    projectId,
    region,
    ...(uid ? { uid } : {}),
    ...(resourceVersion ? { resourceVersion } : {}),
  };
  validateIdentity(identity);
  return identity;
}

function assertSameIdentity(
  name: string,
  existing: ManagedCacheIdentity,
  expected: ManagedCacheIdentity,
): void {
  if (existing.projectId !== expected.projectId || existing.region !== expected.region) {
    throw new Error(
      `Managed-cache identity ${name} already claims ${existing.projectId}/${existing.region}; ` +
        `this plan requests ${expected.projectId}/${expected.region}. Refusing to create a ` +
        `second regional instance for one release. Destroy the existing cache intentionally ` +
        `before changing coordinates.`,
    );
  }
}

/**
 * Atomically claim one project/region for the release. `kubectl create` supplies the compare-and-
 * set: concurrent deploy hosts may share the same claim, but a different coordinate loses before
 * either host calls GCP.
 */
export async function claimManagedCacheIdentity(
  releaseName: string,
  namespace: string,
  expected: ManagedCacheIdentity,
): Promise<void> {
  const name = managedCacheIdentityName(releaseName);
  assertSafeNamespace(namespace);
  validateIdentity(expected);
  const existing = await readManagedCacheIdentity(releaseName, namespace);
  if (existing) {
    assertSameIdentity(name, existing, expected);
    return;
  }

  const manifest = JSON.stringify({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name,
      namespace,
      labels: {
        "app.kubernetes.io/name": releaseName,
        "app.kubernetes.io/component": MANAGED_CACHE_IDENTITY_COMPONENT,
        "adapter-k8s.dev/release": releaseName,
      },
    },
    data: { projectId: expected.projectId, region: expected.region },
  });

  const created = await createCacheConfigMap(namespace, manifest, true);
  if (created.exitCode === 0) return;
  if (!/alreadyexists|already exists/i.test(created.stderr)) {
    throw new Error(
      `Could not claim managed-cache identity ${name}: ` +
        `${sanitizeForTerminal(created.stderr.trim()) || `kubectl exited ${created.exitCode}`}`,
    );
  }

  const raced = await readManagedCacheIdentity(releaseName, namespace);
  if (!raced) {
    throw new Error(
      `Managed-cache identity ${name} was created concurrently but could not be read back. ` +
        `Refusing to provision paid infrastructure.`,
    );
  }
  assertSameIdentity(name, raced, expected);
}

export function deleteManagedCacheIdentityRawArgs(
  releaseName: string,
  namespace: string,
): string[] {
  const name = managedCacheIdentityName(releaseName);
  assertSafeNamespace(namespace);
  return ["delete", "--raw", `/api/v1/namespaces/${namespace}/configmaps/${name}`, "-f", "-"];
}

export type DeleteManagedCacheIdentityResult =
  | { ok: true; alreadyAbsent: boolean }
  | { ok: false; detail: string };

/**
 * Delete the managed-cache coordination ConfigMap with Kubernetes UID/resourceVersion
 * preconditions so a stale teardown can never delete a replacement claim created concurrently.
 *
 * When `snapshot` is provided (e.g., captured before a slow cloud deletion), deletion targets
 * strictly that observed object; `snapshot: null` means no claim existed when teardown started,
 * so a claim created concurrently afterward is left untouched.
 */
export async function deleteManagedCacheIdentity(options: {
  releaseName: string;
  namespace: string;
  expected: { projectId: string; region: string };
  snapshot?: ManagedCacheIdentity | null;
}): Promise<DeleteManagedCacheIdentityResult> {
  const name = managedCacheIdentityName(options.releaseName);
  assertSafeNamespace(options.namespace);
  validateIdentity(options.expected);

  let target: ManagedCacheIdentity | null;
  if (options.snapshot !== undefined) {
    target = options.snapshot;
  } else {
    try {
      target = await readManagedCacheIdentity(options.releaseName, options.namespace);
    } catch (error) {
      return {
        ok: false,
        detail: sanitizeForTerminal(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  if (target === null) {
    return { ok: true, alreadyAbsent: true };
  }

  if (
    target.projectId !== options.expected.projectId ||
    target.region !== options.expected.region
  ) {
    return {
      ok: false,
      detail:
        `Managed-cache identity ConfigMap ${name} claims ${target.projectId}/${target.region}, ` +
        `not ${options.expected.projectId}/${options.expected.region}; refusing to delete a ` +
        `replacement claim.`,
    };
  }

  if (!target.uid && !target.resourceVersion) {
    return {
      ok: false,
      detail:
        `Managed-cache identity ConfigMap ${name} returned no uid or resourceVersion; refusing ` +
        `unguarded deletion without a Kubernetes precondition.`,
    };
  }

  const preconditions: { uid?: string; resourceVersion?: string } = {};
  if (target.uid) preconditions.uid = target.uid;
  if (target.resourceVersion) preconditions.resourceVersion = target.resourceVersion;
  const deleteOptions = JSON.stringify({
    apiVersion: "v1",
    kind: "DeleteOptions",
    preconditions,
  });

  const result = await execCaptureStdin(
    "kubectl",
    deleteManagedCacheIdentityRawArgs(options.releaseName, options.namespace),
    deleteOptions,
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (result.exitCode === 0) {
    return { ok: true, alreadyAbsent: false };
  }
  if (isAlreadyGoneError(result.stderr)) {
    return { ok: true, alreadyAbsent: true };
  }
  return {
    ok: false,
    detail: sanitizeForTerminal(result.stderr.trim()) || `kubectl exited ${result.exitCode}`,
  };
}

async function createCacheConfigMap(namespace: string, manifest: string, bootstrap: boolean) {
  const create = () =>
    execCaptureStdin("kubectl", ["create", "-f", "-", "-o", "jsonpath={.metadata.uid}"], manifest, {
      timeoutMs: EXEC_TIMEOUTS.kubectl,
    });
  // The identity must precede paid provisioning, which precedes Helm's --create-namespace.
  // Attempt ConfigMap creation FIRST so namespace-scoped RBAC (without cluster-level
  // `create namespaces`) succeeds when the namespace already exists. Bootstrap the namespace
  // without adopting or changing an existing one ONLY when Kubernetes specifically reports our
  // validated namespace is NotFound; concurrent creates may race to AlreadyExists.
  let created = await create();
  const namespaceNotFoundRe = new RegExp(`namespaces?\\s+"${namespace}"\\s+not found`, "i");
  if (bootstrap && created.exitCode !== 0 && namespaceNotFoundRe.test(created.stderr)) {
    const namespaceCreated = await execCapture("kubectl", ["create", "namespace", namespace], {
      timeoutMs: EXEC_TIMEOUTS.kubectl,
    });
    if (
      namespaceCreated.exitCode !== 0 &&
      !/alreadyexists|already exists/i.test(namespaceCreated.stderr)
    ) {
      throw new Error(
        `Could not create managed-cache namespace ${namespace}: ` +
          `${sanitizeForTerminal(namespaceCreated.stderr.trim()) || `kubectl exited ${namespaceCreated.exitCode}`}`,
      );
    }
    created = await create();
  }
  return created;
}

// The identity's UID/RV protects against replacement, but same-region reuse does
// not change either. Serialize both protocols from before the identity read
// until the provider operation is settled, even if the identity was absent.
// A paused writer can outlive any lease. Never steal a stale operation by age.
export async function withManagedCacheOperation<T>(
  releaseName: string,
  namespace: string,
  operation: "provision" | "cleanup",
  run: (setWritePending: (pending: boolean) => void) => Promise<T>,
): Promise<T> {
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
  const name = `${releaseName}-cache-operation`;
  const manifest = JSON.stringify({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name,
      namespace,
      labels: {
        "app.kubernetes.io/name": releaseName,
        "app.kubernetes.io/component": "managed-cache-operation",
        "adapter-k8s.dev/release": releaseName,
      },
    },
    data: { operation },
  });
  const created = await createCacheConfigMap(namespace, manifest, operation === "provision");
  const uid = created.stdout.trim();
  const recovery =
    `Check ConfigMap ${namespace}/${name}. Retry after the active operation finishes. ` +
    "For interrupted operations follow the managed cache recovery procedure in docs/lifecycle.md.";
  if (created.exitCode !== 0 || !uid) {
    throw new Error(
      `Could not acquire managed cache operation. ${recovery} ` +
        (sanitizeForTerminal(created.stderr.trim()) || "Missing operation UID."),
    );
  }
  let writePending = false;
  const finish = async () => {
    if (writePending) {
      console.warn(`Managed cache write outcome unknown. ${recovery}`);
      return;
    }
    const result = await execCaptureStdin(
      "kubectl",
      ["delete", "--raw", `/api/v1/namespaces/${namespace}/configmaps/${name}`, "-f", "-"],
      JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } }),
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `Could not release managed cache operation. ${recovery} ` +
          sanitizeForTerminal(result.stderr.trim()),
      );
    }
  };
  let value: T;
  try {
    value = await run((pending) => {
      writePending = pending;
    });
  } catch (error) {
    // If unlock also fails, keep the original provisioning failure visible.
    await finish().catch(() =>
      console.warn(`Could not release managed cache operation. ${recovery}`),
    );
    throw error;
  }
  await finish();
  return value;
}
