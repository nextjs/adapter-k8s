// src/cli/destroy.ts
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { EXEC_TIMEOUTS, execCapture, execCaptureStdin } from "./exec.js";
import {
  cliServiceAccountEmail,
  deployExtRoleId,
  deployExtWriteRoleId,
  deployServiceAccountEmail,
} from "./init.js";
import { sanitizeForTerminal } from "./terminal.js";
import { INTERNAL_SECRET_COMPONENT } from "../emit/templates/internal-secret.js";
import { ROUTING_MANIFEST_SNAPSHOT_COMPONENT } from "../emit/templates/routing-manifest-configmap.js";
import { COMPOSITION_PLAN_COMPONENT } from "../emit/templates/composition-plan-configmap.js";
import {
  ADAPTER_RELEASE_LABEL,
  assertSafeBucketName,
  assertSafeCustomIamRoleId,
  assertSafeGcpResourceName,
  assertSafeGkeClusterName,
  assertSafePoolName,
  assertSafeProjectId,
  assertSafeRegion,
  assertSafeReleaseName,
  poolResourceNames,
  defaultGkeClusterName,
  resolveK8sNamespace,
  sanitizeK8sName,
  stablePoolResourceNames,
} from "../emit/templates/utils.js";
import {
  assertSafeInfrastructure,
  infrastructurePath,
  stateFileName,
} from "./infrastructure-validation.js";
import { readState, removeLocalState, StateUnavailableError } from "./state.js";
import {
  compositionPlanNeedsExplicitConfirmation,
  kubernetesObjectPath,
  loadDeployedCompositionPlan,
  loadProjectCompositionPlan,
  preflightCompositionPlan,
  type LoadedCompositionPlan,
} from "./composition-plan.js";
import type {
  ExternalCleanupOperation,
  KubernetesOwnedObject,
  RetainedExternalResource,
} from "../composition-plan/index.js";
import {
  buildDeleteMemorystoreCommand,
  cacheInstanceName,
  cacheOwnerFingerprint,
} from "./provision-cache.js";
import { cleanupManagedCache } from "./managed-cache-cleanup.js";
import { hasDeletionFailureMarker, isAlreadyGoneError } from "./deletion-outcome.js";

export { isAlreadyGoneError } from "./deletion-outcome.js";

export interface DestroyOptions {
  projectDir: string;
  releaseName: string;
  dryRun?: boolean;
  /** Skip the interactive confirmation prompt (required for non-interactive use). */
  yes?: boolean;
}

// Distinguish "the resource is already gone" (idempotent success) from genuine
// failures (auth, permission, network). Only the former should be treated as
// already-deleted; the latter must be surfaced so destroy doesn't silently succeed.
// N28: the positive needles are substrings, so they also matched failures that merely
// CONTAIN them — `error dialing backend: 404 page not found ("no such host")` is a
// connectivity failure, not a deletion, and deploy used this predicate to decide "nothing is
// serving from the previous build" (then scaled a build serving N≫2 down to 2 mid-deploy).
// Any auth/connectivity/quota marker now vetoes "gone", and the bare "404"/"no such" needles
// are removed: a naked 404 with no other evidence is not proof of absence. Callers that CAN
// key on a machine-readable signal must do so instead — deploy's retained-manifest probe now
// uses `--ignore-not-found` (exit 0 + empty stdout).
function parseKubernetesList(stdout: string, description: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `${description} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const items = (parsed as { items?: unknown })?.items;
  if (!Array.isArray(items)) {
    throw new Error(`${description} did not contain an items array`);
  }
  return items;
}

interface PoolDeploymentIdentity {
  name: string;
}

/**
 * Prove the exact versioned pool Deployments whose autoscalers this release may own.
 *
 * The API-server selector is intentionally broad enough to find pre-ownership-label releases.
 * The runtime env, component/version labels and exact adapter-derived name must all agree before
 * a Deployment becomes an HPA ownership root; never infer ownership from a name prefix or generic
 * Helm labels.
 */
function parsePoolDeploymentIdentities(
  stdout: string,
  releaseName: string,
): PoolDeploymentIdentity[] {
  const result: PoolDeploymentIdentity[] = [];
  const names = new Set<string>();
  for (const item of parseKubernetesList(stdout, "Versioned pool Deployment listing") as {
    metadata?: { name?: unknown; labels?: Record<string, unknown> };
    spec?: {
      template?: {
        spec?: {
          containers?: { name?: unknown; env?: { name?: unknown; value?: unknown }[] }[];
        };
      };
    };
  }[]) {
    const name = item?.metadata?.name;
    const labels = item?.metadata?.labels;
    const component = labels?.["app.kubernetes.io/component"];
    const version = labels?.["app.kubernetes.io/version"];
    const poolContainer = item?.spec?.template?.spec?.containers?.find(
      (container) => container?.name === "pool-server",
    );
    const env = new Map(
      (poolContainer?.env ?? [])
        .filter(
          (entry): entry is { name: string; value: string } =>
            typeof entry?.name === "string" && typeof entry.value === "string",
        )
        .map((entry) => [entry.name, entry.value]),
    );
    const rawBuildId = env.get("NEXT_BUILD_ID");
    const rawPool = env.get("POOL_NAME");
    const rawRelease = env.get("RELEASE_NAME");

    // This list is intentionally broad enough to find pre-label resources. A foreign Helm
    // Deployment can share the generic app/version labels, so unprovable objects are skipped,
    // not promoted into deletion authority. The runtime identity and exact adapter-derived name
    // are what make a legacy Deployment an HPA ownership root.
    if (
      typeof name !== "string" ||
      labels?.["app.kubernetes.io/name"] !== releaseName ||
      typeof component !== "string" ||
      component === "routing-service" ||
      typeof version !== "string" ||
      rawRelease !== releaseName ||
      rawPool !== component ||
      typeof rawBuildId !== "string"
    ) {
      continue;
    }
    try {
      assertSafePoolName(component);
      const expected = poolResourceNames(releaseName, component, rawBuildId);
      if (name !== expected.deployment || version !== sanitizeK8sName(rawBuildId)) continue;
    } catch {
      continue;
    }
    if (names.has(name)) {
      throw new Error(`Versioned pool Deployment listing repeated Deployment "${name}"`);
    }
    names.add(name);
    result.push({ name });
  }
  return result;
}

/** Select only adapter-named HPAs that target one of the exact owned Deployment identities. */
function parseOwnedHpaNames(stdout: string, deployments: PoolDeploymentIdentity[]): string[] {
  const targets = new Set(deployments.map(({ name }) => name));
  const names = new Set<string>();
  for (const item of parseKubernetesList(stdout, "HPA listing") as {
    metadata?: { name?: unknown };
    spec?: {
      scaleTargetRef?: { apiVersion?: unknown; kind?: unknown; name?: unknown };
    };
  }[]) {
    const target = item?.spec?.scaleTargetRef;
    if (typeof target?.name !== "string" || !targets.has(target.name)) continue;

    const name = item?.metadata?.name;
    const expected = sanitizeK8sName(target.name, "-hpa");
    if (
      target.apiVersion !== "apps/v1" ||
      target.kind !== "Deployment" ||
      typeof name !== "string" ||
      name !== expected
    ) {
      // A foreign autoscaler can target an adapter Deployment. Its target does not make it
      // adapter-owned; only the exact name emitted by hpa.ts is eligible for deletion.
      continue;
    }
    names.add(name);
  }
  return [...names];
}

type StablePoolResourceKind =
  | "service"
  | "poddisruptionbudget"
  | "healthcheckpolicy"
  | "gcpbackendpolicy";

/** Validate topology-retained stable pool objects before deleting any exact name. */
function parseStablePoolResourceNames(
  stdout: string,
  kind: StablePoolResourceKind,
  releaseName: string,
  namespace: string,
): string[] {
  const names = new Set<string>();
  for (const item of parseKubernetesList(stdout, `Retained ${kind} listing`) as {
    metadata?: {
      name?: unknown;
      labels?: Record<string, unknown>;
      annotations?: Record<string, unknown>;
    };
    spec?: {
      selector?: Record<string, unknown>;
      targetRef?: { group?: unknown; kind?: unknown; name?: unknown };
    };
  }[]) {
    const name = item?.metadata?.name;
    const labels = item?.metadata?.labels;
    const annotations = item?.metadata?.annotations;
    const component = labels?.["app.kubernetes.io/component"];
    if (
      typeof name !== "string" ||
      labels?.["app.kubernetes.io/name"] !== releaseName ||
      labels?.[ADAPTER_RELEASE_LABEL] !== releaseName ||
      annotations?.["meta.helm.sh/release-name"] !== releaseName ||
      annotations?.["meta.helm.sh/release-namespace"] !== namespace ||
      typeof component !== "string"
    ) {
      throw new Error(
        `Retained ${kind} listing contained an object without the exact pool identity`,
      );
    }
    if (component === "routing-service") continue;
    assertSafePoolName(component);
    const resourceNames = stablePoolResourceNames(releaseName, component);
    const expected =
      kind === "service"
        ? resourceNames.service
        : kind === "poddisruptionbudget"
          ? resourceNames.pdb
          : kind === "gcpbackendpolicy"
            ? resourceNames.bcp
            : resourceNames.hcp;
    if (name !== expected) {
      throw new Error(
        `Retained ${kind} "${name}" claims pool "${component}", but its adapter-derived ` +
          `name is "${expected}"`,
      );
    }
    const selector = item?.spec?.selector;
    if (
      kind === "service" &&
      (selector?.["app.kubernetes.io/name"] !== releaseName ||
        selector?.["app.kubernetes.io/component"] !== component)
    ) {
      throw new Error(`Retained service "${name}" does not select its exact pool identity`);
    }
    if (kind === "poddisruptionbudget") {
      const matchLabels = selector?.matchLabels as Record<string, unknown> | undefined;
      if (
        matchLabels?.["app.kubernetes.io/name"] !== releaseName ||
        matchLabels?.["app.kubernetes.io/component"] !== component
      ) {
        throw new Error(
          `Retained poddisruptionbudget "${name}" does not select its exact pool identity`,
        );
      }
    }
    if (
      (kind === "healthcheckpolicy" || kind === "gcpbackendpolicy") &&
      (item?.spec?.targetRef?.group !== "" ||
        item.spec.targetRef.kind !== "Service" ||
        item.spec.targetRef.name !== resourceNames.service)
    ) {
      throw new Error(
        `Retained healthcheckpolicy "${name}" does not target its exact stable Service`,
      );
    }
    names.add(name);
  }
  return [...names];
}

function isOptionalHealthCheckPolicyApiMissing(stderr: string): boolean {
  const s = stderr.toLowerCase().replaceAll("gcpbackendpolicy", "healthcheckpolicy");
  if (hasDeletionFailureMarker(s)) return false;
  return (
    s.includes('the server doesn\'t have a resource type "healthcheckpolicy"') ||
    s.includes('no matches for kind "healthcheckpolicy"') ||
    s.includes("could not find the requested resource")
  );
}

export function buildReleaseScopedGcpResources(
  releaseName: string,
  projectId: string,
): { desc: string; args: string[] }[] {
  // Validate at the point of consumption before values land on gcloud argv.
  assertSafeReleaseName(releaseName);
  assertSafeProjectId(projectId);
  return [
    {
      desc: `traffic extension "${releaseName}-traffic-ext"`,
      args: [
        "service-extensions",
        "lb-traffic-extensions",
        "delete",
        `${releaseName}-traffic-ext`,
        "--location=global",
        `--project=${projectId}`,
        "--quiet",
      ],
    },
    {
      desc: `routing backend service "${releaseName}-routing-service"`,
      args: [
        "compute",
        "backend-services",
        "delete",
        `${releaseName}-routing-service`,
        "--global",
        `--project=${projectId}`,
        "--quiet",
      ],
    },
    {
      desc: `routing health check "${releaseName}-routing-hc"`,
      args: [
        "compute",
        "health-checks",
        "delete",
        `${releaseName}-routing-hc`,
        "--global",
        `--project=${projectId}`,
        "--quiet",
      ],
    },
    {
      desc: `routing health check "${releaseName}-routing-ready-hc"`,
      args: [
        "compute",
        "health-checks",
        "delete",
        `${releaseName}-routing-ready-hc`,
        "--global",
        `--project=${projectId}`,
        "--quiet",
      ],
    },
    {
      desc: `static IP "${releaseName}-ip"`,
      args: [
        "compute",
        "addresses",
        "delete",
        `${releaseName}-ip`,
        "--global",
        `--project=${projectId}`,
        "--quiet",
      ],
    },
    // The least-privilege custom roles bound to the deploy SA (created by init) are
    // release-scoped — remove both read and write roles with the rest of the release teardown.
    {
      desc: `custom IAM role "${deployExtRoleId(releaseName)}"`,
      args: [
        "iam",
        "roles",
        "delete",
        deployExtRoleId(releaseName),
        `--project=${projectId}`,
        "--quiet",
      ],
    },
    {
      desc: `custom IAM write role "${deployExtWriteRoleId(releaseName)}"`,
      args: [
        "iam",
        "roles",
        "delete",
        deployExtWriteRoleId(releaseName),
        `--project=${projectId}`,
        "--quiet",
      ],
    },
  ];
}

const SERVICE_ACCOUNT_EMAIL_RE =
  /^[a-z][a-z0-9-]{0,62}@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;

export function buildExternalCleanupCommand(operation: ExternalCleanupOperation): {
  desc: string;
  command: "gcloud";
  args: string[];
} {
  // Validate every operation field at the point of consumption before splicing into gcloud argv
  // (mirrors retainedResourceGuidance below).
  assertSafeProjectId(operation.projectId);
  switch (operation.kind) {
    case "gcp-storage-bucket":
      assertSafeBucketName(operation.bucket);
      return {
        desc: `GCS bucket "${operation.bucket}"`,
        command: "gcloud",
        args: [
          "storage",
          "rm",
          "-r",
          `gs://${operation.bucket}`,
          `--project=${operation.projectId}`,
          "--quiet",
        ],
      };
    case "gcp-service-account":
      if (typeof operation.email !== "string" || !SERVICE_ACCOUNT_EMAIL_RE.test(operation.email)) {
        throw new Error(`Invalid Google service-account email ${JSON.stringify(operation.email)}`);
      }
      return {
        desc: `service account "${operation.email}"`,
        command: "gcloud",
        args: [
          "iam",
          "service-accounts",
          "delete",
          operation.email,
          `--project=${operation.projectId}`,
          "--quiet",
        ],
      };
    case "gcp-memorystore":
      assertSafeRegion(operation.region);
      assertSafeGcpResourceName(operation.name, "Memorystore instance name");
      return {
        desc: `Memorystore instance "${operation.name}"`,
        command: "gcloud",
        args: [
          "redis",
          "instances",
          "delete",
          operation.name,
          `--region=${operation.region}`,
          `--project=${operation.projectId}`,
          "--quiet",
        ],
      };
    case "gcp-traffic-extension":
      assertSafeGcpResourceName(operation.name, "traffic extension name");
      if (operation.location !== "global") {
        throw new Error(
          `Invalid traffic extension location ${JSON.stringify(operation.location)}: expected "global"`,
        );
      }
      return {
        desc: `traffic extension "${operation.name}"`,
        command: "gcloud",
        args: [
          "service-extensions",
          "lb-traffic-extensions",
          "delete",
          operation.name,
          `--location=${operation.location}`,
          `--project=${operation.projectId}`,
          "--quiet",
        ],
      };
    case "gcp-backend-service":
      assertSafeGcpResourceName(operation.name, "backend service name");
      if (operation.scope !== "global") {
        throw new Error(
          `Invalid backend service scope ${JSON.stringify(operation.scope)}: expected "global"`,
        );
      }
      return {
        desc: `backend service "${operation.name}"`,
        command: "gcloud",
        args: [
          "compute",
          "backend-services",
          "delete",
          operation.name,
          `--${operation.scope}`,
          `--project=${operation.projectId}`,
          "--quiet",
        ],
      };
    case "gcp-health-check":
      assertSafeGcpResourceName(operation.name, "health check name");
      if (operation.scope !== "global") {
        throw new Error(
          `Invalid health check scope ${JSON.stringify(operation.scope)}: expected "global"`,
        );
      }
      return {
        desc: `health check "${operation.name}"`,
        command: "gcloud",
        args: [
          "compute",
          "health-checks",
          "delete",
          operation.name,
          `--${operation.scope}`,
          `--project=${operation.projectId}`,
          "--quiet",
        ],
      };
    case "gcp-global-address":
      assertSafeGcpResourceName(operation.name, "global address name");
      return {
        desc: `global address "${operation.name}"`,
        command: "gcloud",
        args: [
          "compute",
          "addresses",
          "delete",
          operation.name,
          "--global",
          `--project=${operation.projectId}`,
          "--quiet",
        ],
      };
    case "gcp-custom-iam-role":
      assertSafeCustomIamRoleId(operation.roleId);
      return {
        desc: `custom IAM role "${operation.roleId}"`,
        command: "gcloud",
        args: [
          "iam",
          "roles",
          "delete",
          operation.roleId,
          `--project=${operation.projectId}`,
          "--quiet",
        ],
      };
  }
}

const SAFE_UNQUOTED_SHELL_ARG_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

function shellQuoteArg(arg: string): string {
  const clean = sanitizeForTerminal(arg);
  if (clean.length > 0 && SAFE_UNQUOTED_SHELL_ARG_RE.test(clean)) return clean;
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

function formatShellCommand(command: string, args: string[]): string {
  return [command, ...args].map(shellQuoteArg).join(" ");
}

function retainedResourceGuidance(resource: RetainedExternalResource): {
  description: string;
  command: string;
} {
  switch (resource.kind) {
    case "gke-cluster": {
      assertSafeGkeClusterName(resource.clusterName);
      assertSafeRegion(resource.location.name);
      assertSafeProjectId(resource.projectId);
      const locationFlag = resource.location.kind === "zone" ? "--zone" : "--region";
      return {
        description: `GKE cluster "${sanitizeForTerminal(resource.clusterName)}"`,
        command: formatShellCommand("gcloud", [
          "container",
          "clusters",
          "delete",
          resource.clusterName,
          locationFlag,
          resource.location.name,
          "--project",
          resource.projectId,
        ]),
      };
    }
    case "gcp-artifact-registry":
      assertSafeGcpResourceName(resource.repository, "Artifact Registry repository name");
      assertSafeRegion(resource.region);
      assertSafeProjectId(resource.projectId);
      return {
        description: `Artifact Registry "${sanitizeForTerminal(resource.repository)}"`,
        command: formatShellCommand("gcloud", [
          "artifacts",
          "repositories",
          "delete",
          resource.repository,
          "--location",
          resource.region,
          "--project",
          resource.projectId,
        ]),
      };
    case "gcp-certificate-manager":
      assertSafeReleaseName(resource.releasePrefix);
      assertSafeProjectId(resource.projectId);
      return {
        description: `Certificate Manager resources prefixed "${sanitizeForTerminal(resource.releasePrefix)}"`,
        command: formatShellCommand("gcloud", [
          "certificate-manager",
          "maps",
          "list",
          "--project",
          resource.projectId,
          `--filter=name:${resource.releasePrefix}`,
        ]),
      };
  }
}

export async function removePlannedKubernetesObject(
  owned: KubernetesOwnedObject,
  dryRun: boolean,
): Promise<string | null> {
  const ref = owned.ref;
  const namespaceArgs = ref.namespace ? ["-n", ref.namespace] : [];
  const getArgs = [
    "get",
    ref.resource,
    ref.name,
    ...namespaceArgs,
    "--ignore-not-found",
    "-o",
    "json",
  ];
  if (dryRun) {
    console.log(`  [dry-run] kubectl ${getArgs.join(" ")}`);
    console.log(
      `  [dry-run] would verify ${owned.ownership.releaseLabel.key}=` +
        `${owned.ownership.releaseLabel.value} and object UID before exact deletion`,
    );
    return null;
  }
  const read = await execCapture("kubectl", getArgs, { timeoutMs: EXEC_TIMEOUTS.kubectl });
  if (read.exitCode !== 0) {
    return `${ref.resource} ${ref.name}: ${sanitizeForTerminal(read.stderr.trim()) || `exit ${read.exitCode}`}`;
  }
  if (!read.stdout.trim()) return null;
  let parsed: { metadata?: { labels?: Record<string, unknown>; uid?: unknown } };
  try {
    parsed = JSON.parse(read.stdout) as {
      metadata?: { labels?: Record<string, unknown>; uid?: unknown };
    };
  } catch {
    return `${ref.resource} ${ref.name}: invalid Kubernetes object JSON`;
  }
  const labels = parsed?.metadata?.labels;
  if (labels?.[owned.ownership.releaseLabel.key] !== owned.ownership.releaseLabel.value) {
    return (
      `${ref.resource} ${ref.name}: ownership label ` +
      `${owned.ownership.releaseLabel.key} does not match ${owned.ownership.releaseLabel.value}`
    );
  }
  const rawUid = parsed?.metadata?.uid;
  if (typeof rawUid !== "string" || !rawUid.trim()) {
    return `${ref.resource} ${ref.name}: missing metadata.uid; refusing unpreconditioned deletion`;
  }
  // Enforce a Kubernetes DeleteOptions UID precondition so a concurrent delete+recreate
  // under the same name (TOCTOU) cannot cause destroy to delete an unrelated replacement object.
  const deleteOptions = JSON.stringify({
    kind: "DeleteOptions",
    apiVersion: "v1",
    preconditions: { uid: rawUid },
  });
  const deleted = await execCaptureStdin(
    "kubectl",
    ["delete", "--raw", kubernetesObjectPath(ref), "-f", "-"],
    deleteOptions,
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  return deleted.exitCode === 0 || isAlreadyGoneError(deleted.stderr)
    ? null
    : `${ref.resource} ${ref.name}: ${sanitizeForTerminal(deleted.stderr.trim()) || `exit ${deleted.exitCode}`}`;
}

/**
 * Once all dependent Kubernetes/external resources AND the cluster deploy-state ConfigMap are
 * confirmed deleted, clear build-plan pointers from the local state file (keeping an empty
 * `compositionPlans: {}` marker so `usesCompositionPlan` stays true) before sweeping the
 * retained composition-plan ConfigMaps. If that final ConfigMap sweep fails partially (e.g.
 * previous build A's ConfigMap deleted before build B's fails), the next retry still finds
 * local state preserved without deadlocking on an already-deleted cluster plan ConfigMap.
 */
function clearLocalCompositionPlanReferences(projectDir: string): void {
  const target = path.join(projectDir, ".k8s-adapter", stateFileName());
  if (!existsSync(target)) return;
  try {
    const parsed = JSON.parse(readFileSync(target, "utf-8")) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !parsed.compositionPlans ||
      typeof parsed.compositionPlans !== "object" ||
      Array.isArray(parsed.compositionPlans) ||
      Object.keys(parsed.compositionPlans as Record<string, unknown>).length === 0
    ) {
      return;
    }
    const updated = { ...parsed, compositionPlans: {} };
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, target);
  } catch {
    // Best-effort: if local state is unreadable/unwritable, preserve it as-is.
  }
}

function promptConfirmation(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

export async function runDestroy(options: DestroyOptions): Promise<void> {
  const { projectDir, releaseName, dryRun, yes } = options;

  assertSafeReleaseName(releaseName);
  const infraPath = infrastructurePath(projectDir);
  const infra = existsSync(infraPath) ? JSON.parse(readFileSync(infraPath, "utf-8")) : undefined;
  // S13: validate before any of these reach a gcloud/kubectl argv. Skip `hosts` (unused by
  // destroy) so a hand-edited hostname entry can never block resource teardown.
  assertSafeInfrastructure(infra, { skipHosts: true });
  if (Boolean(infra?.cacheRegion) !== Boolean(infra?.cacheProjectId)) {
    throw new Error(
      `infrastructure.json has an incomplete managed-cache identity: cacheRegion=${JSON.stringify(
        infra?.cacheRegion,
      )}, cacheProjectId=${JSON.stringify(infra?.cacheProjectId)}. Refusing to infer a paid ` +
        `instance's project or region from mutable cluster settings. Restore both original ` +
        `coordinates and re-run destroy. No resources were deleted.`,
    );
  }
  const projectId: string | undefined = infra?.projectId;
  const region: string | undefined = infra?.region;
  const localComposition = loadProjectCompositionPlan(projectDir);
  if (localComposition && localComposition.plan.metadata.releaseName !== releaseName) {
    throw new Error(
      `Composition-plan release mismatch: plan records ` +
        `${JSON.stringify(localComposition.plan.metadata.releaseName)}, but destroy targets ` +
        `${JSON.stringify(releaseName)}. No resources were deleted.`,
    );
  }
  const namespace = localComposition
    ? localComposition.plan.metadata.namespace
    : resolveK8sNamespace(infra?.namespace);

  // L12: destroying is irreversible — gate it. --yes (or -y) skips the prompt and is
  // REQUIRED non-interactively; --dry-run never deletes and skips the gate entirely.
  if (!dryRun) {
    console.log(`\n  *** DESTRUCTIVE: tearing down release "${releaseName}" ***`);
    if (projectId) {
      console.log(`  *** Target GCP project: ${projectId} ***\n`);
      // Best-effort sanity check: warn loudly when the operator's active gcloud project
      // differs from the project this release was deployed to. gcloud failures are
      // tolerated (the deletes below all pass --project explicitly anyway).
      const cfg = await execCapture("gcloud", ["config", "get-value", "project", "--quiet"], {
        timeoutMs: EXEC_TIMEOUTS.kubectl,
      }).catch(() => null);
      const activeProject = cfg && cfg.exitCode === 0 ? cfg.stdout.trim() : "";
      if (activeProject && activeProject !== projectId) {
        console.warn(
          `\n  !!! WARNING: your active gcloud project is "${activeProject}", but this ` +
            `release was deployed to "${projectId}".\n` +
            `      Deletion commands target "${projectId}" explicitly. Abort now if this ` +
            `is unexpected.\n`,
        );
      }
    } else {
      console.log("");
    }
    if (!yes) {
      if (!process.stdin.isTTY) {
        throw new Error(
          "Refusing to destroy without confirmation: stdin is not interactive. " +
            "Re-run with --yes (or -y) to confirm destruction, or use --dry-run to preview " +
            "the planned deletions.",
        );
      }
      const answer = await promptConfirmation(
        `  Type the release name ("${releaseName}") to confirm destruction: `,
      );
      if (answer.trim() !== releaseName) {
        throw new Error(
          `Destroy aborted: confirmation did not match "${releaseName}". No resources were deleted.`,
        );
      }
      console.log("");
    }
  } else {
    console.log(
      `\n[dry-run] Destroy plan for release "${releaseName}"` +
        `${projectId ? ` in GCP project "${projectId}"` : ""} — nothing will be deleted:\n`,
    );
  }

  // Resources that failed for a reason OTHER than "already gone". These make the
  // destroy incomplete and cause a non-zero exit + preserved local state.
  const failures: string[] = [];
  const deleteOwnedKubernetes = async (options: {
    args: string[];
    description: string;
    warning?: string;
  }): Promise<boolean> => {
    if (dryRun) {
      console.log(`  [dry-run] kubectl ${options.args.join(" ")}`);
      return true;
    }
    const result = await execCapture("kubectl", options.args, {
      timeoutMs: EXEC_TIMEOUTS.kubectl,
    });
    if (result.exitCode === 0 || isAlreadyGoneError(result.stderr)) return true;
    const detail = sanitizeForTerminal(result.stderr.trim()) || `exit ${result.exitCode}`;
    console.warn(
      `    WARNING: ${options.warning ?? `could not delete ${options.description}`}: ${detail}.`,
    );
    failures.push(options.description);
    return false;
  };

  // Pin kubectl at THIS release's cluster before any cluster mutation — helm uninstall
  // and the state-ConfigMap delete otherwise run against whatever context happens to be
  // current, and destroying the wrong cluster's release is unrecoverable.
  // Dry-run must not mutate the operator's kubeconfig (L13).
  if (!dryRun && localComposition) {
    let explicitlyConfirmed = yes === true;
    if (compositionPlanNeedsExplicitConfirmation(localComposition.plan) && !explicitlyConfirmed) {
      const ctx = await execCapture("kubectl", ["config", "current-context"], {
        timeoutMs: EXEC_TIMEOUTS.kubectl,
      }).catch(() => null);
      const currentContext =
        ctx && ctx.exitCode === 0 ? sanitizeForTerminal(ctx.stdout.trim()) : "";
      console.warn(
        `\n  !!! WARNING: the composition plan requires explicit confirmation of the ` +
          `current kubectl context:\n      ${currentContext || "(unavailable)"}\n`,
      );
      const answer = await promptConfirmation(
        `  Type "yes" to confirm this is the release's intended cluster: `,
      );
      if (answer.trim() !== "yes") {
        throw new Error(
          "Destroy aborted: the composition-plan cluster was not confirmed. No resources were deleted.",
        );
      }
      explicitlyConfirmed = true;
    }
    const preflight = await preflightCompositionPlan(localComposition.plan, {
      explicitlyConfirmed,
    });
    console.log(
      `  → Composition plan verified: ${preflight.clusterIdentity}; Kubernetes ` +
        `${preflight.serverVersion}`,
    );
  } else if (!dryRun && projectId && region) {
    const clusterName = defaultGkeClusterName(releaseName);
    console.log(`  → Connecting to GKE cluster "${clusterName}"...`);
    const cred = await execCapture(
      "gcloud",
      [
        "container",
        "clusters",
        "get-credentials",
        clusterName,
        "--region",
        region,
        "--project",
        projectId,
        "--quiet",
      ],
      { timeoutMs: EXEC_TIMEOUTS.cloudOperation },
    );
    if (cred.exitCode !== 0) {
      throw new Error(
        `Failed to connect to cluster "${clusterName}" — aborting destroy before any ` +
          `deletion: ${sanitizeForTerminal(cred.stderr.trim()) || `exit ${cred.exitCode}`}`,
      );
    }
  } else if (dryRun) {
    if (localComposition) {
      console.log(
        `  [dry-run] Verified local composition plan ${localComposition.digest}; cluster ` +
          `access and identity checks are skipped because they would read or change context.`,
      );
    } else if (projectId && region) {
      console.log(
        `  [dry-run] Skipping "gcloud container clusters get-credentials" (it would mutate your kubeconfig).`,
      );
    } else {
      console.log(
        `  [dry-run] infrastructure.json is missing projectId/region — kubectl context ` +
          `pinning is impossible. A real destroy would target whatever kubectl context is ` +
          `current (and ask you to confirm it).`,
      );
    }
  } else {
    // C1: context pinning is IMPOSSIBLE (infrastructure.json missing, or missing
    // projectId/region), so the cluster-side teardown below (helm uninstall, state
    // ConfigMaps) would run against whatever kubectl context happens to be current —
    // the exact wrong-cluster failure the pinning above was added to close. Surface
    // the current context loudly and require explicit confirmation (--yes skips it,
    // same as the destruction gate).
    const ctx = await execCapture("kubectl", ["config", "current-context"], {
      timeoutMs: EXEC_TIMEOUTS.kubectl,
    }).catch(() => null);
    // L14: the context name is kubeconfig-sourced — strip terminal control chars.
    const currentContext = ctx && ctx.exitCode === 0 ? sanitizeForTerminal(ctx.stdout.trim()) : "";
    console.warn(
      `\n  !!! WARNING: infrastructure.json is missing projectId/region, so kubectl could ` +
        `NOT be pinned to this release's cluster.\n` +
        `      The cluster-side teardown (helm uninstall, adapter ConfigMaps) will run ` +
        `against your CURRENT kubectl context:\n` +
        `      ${currentContext || "(no current context / kubectl unavailable)"}\n`,
    );
    if (!yes) {
      if (!process.stdin.isTTY) {
        throw new Error(
          "Refusing to destroy against an unpinned kubectl context non-interactively. " +
            "Re-run with --yes (or -y) only if the context above is the intended cluster, " +
            "or restore projectId/region in .k8s-adapter/infrastructure.json so the " +
            "context can be pinned.",
        );
      }
      const answer = await promptConfirmation(
        `  Type "yes" to confirm this kubectl context is the intended cluster: `,
      );
      if (answer.trim() !== "yes") {
        throw new Error(
          "Destroy aborted: the current kubectl context was not confirmed as the " +
            "intended cluster. No resources were deleted.",
        );
      }
      console.log("");
    }
  }

  // Retain verified plans in memory before any ConfigMap or Helm deletion. Cluster state may
  // select label-verified Kubernetes objects, but external cleanup is authorized separately by
  // the authenticated local build plan below.
  const plannedSnapshots: LoadedCompositionPlan[] = localComposition ? [localComposition] : [];
  let usesCompositionPlan = localComposition !== null;
  if (!dryRun) {
    const state = await readState(projectDir, releaseName, { namespace }).catch(
      (error: unknown) => {
        if (!(error instanceof StateUnavailableError)) throw error;
        if (localComposition) {
          console.warn(
            `  ! Deploy state is unavailable; continuing from the locally verified composition ` +
              `plan only: ${sanitizeForTerminal(error.message.split("\n")[0]!)}`,
          );
        }
        return null;
      },
    );
    if (state?.compositionPlans) {
      usesCompositionPlan = true;
      for (const buildId of [state.buildId, state.previousBuildId].filter(
        (value): value is string => typeof value === "string",
      )) {
        const expected = state.compositionPlans[buildId];
        if (!expected) continue;
        if (
          localComposition?.plan.metadata.buildId === buildId &&
          (localComposition.digest !== expected.digest ||
            localComposition.plan.target.fingerprint !== expected.targetFingerprint)
        ) {
          throw new Error(
            `Local composition plan for ${buildId} does not match committed deploy state. ` +
              `No resources were deleted.`,
          );
        }
        const snapshot =
          localComposition?.plan.metadata.buildId === buildId
            ? localComposition
            : await loadDeployedCompositionPlan({
                releaseName,
                namespace,
                buildId,
                expected,
              });
        if (!snapshot) {
          throw new Error(
            `Committed composition plan for ${buildId} is missing. No resources were deleted.`,
          );
        }
        if (!plannedSnapshots.some((entry) => entry.digest === snapshot.digest)) {
          plannedSnapshots.push(snapshot);
        }
      }
    }
  }

  // Snapshot exact versioned Deployment identities BEFORE Helm removes the current release.
  // Legacy/rollback-created HPAs have no labels at all, so after their target Deployment is gone
  // there is no safe way to distinguish them from another operator's autoscaler. The target
  // relation is the migration seam: only the adapter-derived HPA name pointing at one of these
  // exact, strongly-labeled Deployments is eligible for the post-uninstall exact-name sweep.
  const legacyRolloutDiscoverySelector = `app.kubernetes.io/name=${releaseName},app.kubernetes.io/version`;
  const retainedRolloutSelector =
    `${ADAPTER_RELEASE_LABEL}=${releaseName},` +
    `app.kubernetes.io/name=${releaseName},app.kubernetes.io/version`;
  const poolDeploymentListArgs = [
    "get",
    "deployments",
    "-n",
    namespace,
    "-l",
    legacyRolloutDiscoverySelector,
    "-o",
    "json",
  ];
  const hpaListArgs = ["get", "hpa", "-n", namespace, "-o", "json"];
  let exactOwnedHpas: string[] = [];
  if (dryRun) {
    console.log(`  [dry-run] kubectl ${poolDeploymentListArgs.join(" ")}`);
    console.log(`  [dry-run] kubectl ${hpaListArgs.join(" ")}`);
    console.log(
      "  [dry-run] would delete only adapter-named HPAs whose scaleTargetRef matches an " +
        "exact selected Deployment",
    );
  } else {
    const deploymentList = await execCapture("kubectl", poolDeploymentListArgs, {
      timeoutMs: EXEC_TIMEOUTS.kubectl,
    });
    if (deploymentList.exitCode !== 0) {
      throw new Error(
        `Could not discover versioned pool Deployment identities before Helm uninstall: ` +
          `${sanitizeForTerminal(deploymentList.stderr.trim()) || `exit ${deploymentList.exitCode}`}. ` +
          `No resources were deleted; refusing to orphan legacy unlabeled HPAs.`,
      );
    }

    let deployments: PoolDeploymentIdentity[];
    try {
      deployments = parsePoolDeploymentIdentities(deploymentList.stdout, releaseName);
    } catch (err) {
      throw new Error(
        `Could not validate versioned pool Deployment identities before Helm uninstall: ` +
          `${sanitizeForTerminal(err instanceof Error ? err.message : String(err))}. ` +
          `No resources were deleted; refusing to orphan legacy unlabeled HPAs.`,
      );
    }

    if (deployments.length > 0) {
      const hpaList = await execCapture("kubectl", hpaListArgs, {
        timeoutMs: EXEC_TIMEOUTS.kubectl,
      });
      if (hpaList.exitCode !== 0) {
        throw new Error(
          `Could not discover retained HPAs before Helm uninstall: ` +
            `${sanitizeForTerminal(hpaList.stderr.trim()) || `exit ${hpaList.exitCode}`}. ` +
            `No resources were deleted.`,
        );
      }
      try {
        exactOwnedHpas = parseOwnedHpaNames(hpaList.stdout, deployments);
      } catch (err) {
        throw new Error(
          `Could not validate retained HPAs before Helm uninstall: ` +
            `${sanitizeForTerminal(err instanceof Error ? err.message : String(err))}. ` +
            `No resources were deleted.`,
        );
      }
    }
  }

  // Pin every cluster-side deletion to the release namespace instead of trusting the context.
  if (dryRun) {
    console.log(`  [dry-run] helm uninstall ${releaseName} --namespace ${namespace}`);
  } else {
    console.log("  → Running helm uninstall...");
    const res = await execCapture("helm", ["uninstall", releaseName, "--namespace", namespace], {
      timeoutMs: EXEC_TIMEOUTS.cloudOperation,
    });
    if (res.exitCode !== 0) {
      if (isAlreadyGoneError(res.stderr)) {
        console.log("    (release not found or already uninstalled)");
      } else {
        console.warn(
          `    WARNING: helm uninstall failed: ${sanitizeForTerminal(res.stderr.trim()) || `exit ${res.exitCode}`}`,
        );
        failures.push(`helm release "${releaseName}"`);
      }
    }
  }

  // Deploy transfers the outgoing pool Deployments and HPAs out of Helm's release manifest
  // with `helm.sh/resource-policy: keep`. That is required for an abort-safe blue/green rollout,
  // but it also means `helm uninstall` intentionally leaves those objects behind. A failed deploy
  // can leave the incoming build behind as well. Sweep every versioned pool object after uninstall
  // instead of relying on deploy state, which may describe only the last successful cutover.
  //
  // The deletion selector is deliberately stricter than generic Kubernetes conventions:
  // namespace + the adapter's exact release ownership label + matching app/version identity. A
  // foreign Helm resource can legitimately share app.kubernetes.io/name and managed-by values;
  // neither is deletion authority. The version requirement excludes the stable routing tier.
  for (const hpaName of exactOwnedHpas) {
    await deleteOwnedKubernetes({
      args: ["delete", "hpa", hpaName, "-n", namespace, "--ignore-not-found"],
      description: `retained HPA "${hpaName}"`,
    });
  }
  for (const { kind, description } of [
    { kind: "deployment", description: "retained pool Deployments" },
    { kind: "hpa", description: "retained pool HPAs" },
  ]) {
    const deleteArgs = [
      "delete",
      kind,
      "-n",
      namespace,
      "-l",
      retainedRolloutSelector,
      "--ignore-not-found",
    ];
    await deleteOwnedKubernetes({ args: deleteArgs, description });
  }

  // A topology-changing deploy can retain a removed pool's stable Service, PDB and (on GKE)
  // HealthCheckPolicy for rollback. The topology transfer stamps these adapter-owned objects
  // without a version label, so they need a separate sweep from build-scoped resources. List by
  // exact dedicated release identity, then validate every component and helper-equivalent derived
  // name before deleting it by exact name. The routing tier uses component=routing-service and is
  // intentionally excluded even if a future migration gives it the same ownership label.
  const retainedStableSelector = `${ADAPTER_RELEASE_LABEL}=${releaseName},app.kubernetes.io/name=${releaseName}`;
  for (const { kind, description, apiOptional } of [
    { kind: "service", description: "retained stable pool Services", apiOptional: false },
    {
      kind: "poddisruptionbudget",
      description: "retained stable pool PodDisruptionBudgets",
      apiOptional: false,
    },
    {
      kind: "healthcheckpolicy",
      description: "retained stable pool HealthCheckPolicies",
      apiOptional: true,
    },
    {
      kind: "gcpbackendpolicy",
      description: "retained stable pool GCPBackendPolicies",
      apiOptional: true,
    },
  ] as const) {
    const listArgs = ["get", kind, "-n", namespace, "-l", retainedStableSelector, "-o", "json"];
    if (dryRun) {
      console.log(`  [dry-run] kubectl ${listArgs.join(" ")}`);
      console.log(
        `  [dry-run] would delete exact validated ${kind} names from that adapter-owned list`,
      );
      continue;
    }

    const listed = await execCapture("kubectl", listArgs, { timeoutMs: EXEC_TIMEOUTS.kubectl });
    if (
      listed.exitCode !== 0 &&
      apiOptional &&
      isOptionalHealthCheckPolicyApiMissing(listed.stderr)
    ) {
      continue;
    }
    if (listed.exitCode !== 0) {
      console.warn(
        `    WARNING: could not discover ${description}: ` +
          `${sanitizeForTerminal(listed.stderr.trim()) || `exit ${listed.exitCode}`}.`,
      );
      failures.push(description);
      continue;
    }

    let names: string[];
    try {
      names = parseStablePoolResourceNames(listed.stdout, kind, releaseName, namespace);
    } catch (err) {
      console.warn(
        `    WARNING: could not validate ${description}: ` +
          `${sanitizeForTerminal(err instanceof Error ? err.message : String(err))}.`,
      );
      failures.push(description);
      continue;
    }

    for (const name of names) {
      await deleteOwnedKubernetes({
        args: ["delete", kind, name, "-n", namespace, "--ignore-not-found"],
        description: `${description}: "${name}"`,
      });
    }
  }

  const plannedObjects = new Map<string, KubernetesOwnedObject>();
  for (const snapshot of plannedSnapshots) {
    for (const owned of snapshot.plan.operations.cleanup.kubernetes.contributedObjects) {
      plannedObjects.set(
        `${owned.ref.apiVersion}|${owned.ref.resource}|${owned.ref.namespace ?? ""}|${owned.ref.name}`,
        owned,
      );
    }
  }
  for (const owned of plannedObjects.values()) {
    const failure = await removePlannedKubernetesObject(owned, dryRun === true);
    if (failure) {
      console.warn(`    WARNING: planned Kubernetes cleanup failed: ${failure}`);
      failures.push(failure);
    }
  }

  // 1b. Delete Helm-owned per-build routing snapshots and retained build inventories.
  // Routing snapshots carry resource-policy: keep so an outgoing ReplicaSet and rollback
  // target never lose the ConfigMap they mount. Helm uninstall deliberately leaves them
  // behind; remove the release-scoped snapshots explicitly.
  const snapshotDeleteArgs = [
    "delete",
    "configmap",
    "-n",
    namespace,
    "-l",
    `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=${ROUTING_MANIFEST_SNAPSHOT_COMPONENT}`,
    "--ignore-not-found",
  ];
  await deleteOwnedKubernetes({
    args: snapshotDeleteArgs,
    description: "retained routing-manifest ConfigMaps",
    warning:
      `could not delete retained routing-manifest ConfigMaps. Delete them manually ` +
      `(kubectl delete configmap -n ${namespace} -l app.kubernetes.io/name=${releaseName},` +
      `app.kubernetes.io/component=${ROUTING_MANIFEST_SNAPSHOT_COMPONENT})`,
  });

  await deleteOwnedKubernetes({
    args: [
      "delete",
      "configmap",
      "-n",
      namespace,
      "-l",
      `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=retained-build-inventory`,
      "--ignore-not-found",
    ],
    description: "retained build inventories",
  });

  // 1c. Delete the per-build internal-dispatch Secrets (N87). These carry
  // `helm.sh/resource-policy: keep` ON PURPOSE — a build's secret must outlive the upgrade that
  // renders the next build's one, or the retained rollback target's pods cannot start — which
  // means `helm uninstall` deliberately does NOT remove them. So destroy has to, and the
  // ConfigMap sweep above does not cover them: different kind, and these carry
  // `managed-by: Helm` (helm owns them) rather than the adapter's own managed-by label, so they
  // are selected by component instead. Without this, a destroyed release leaves its dispatch
  // secrets in the namespace indefinitely.
  const secretDeleteArgs = [
    "delete",
    "secret",
    "-n",
    namespace,
    "-l",
    `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=${INTERNAL_SECRET_COMPONENT}`,
    "--ignore-not-found",
  ];
  await deleteOwnedKubernetes({
    args: secretDeleteArgs,
    description: "retained internal-dispatch Secrets",
    warning:
      `could not delete the internal-dispatch Secrets. Delete them manually ` +
      `(kubectl delete secret -n ${namespace} -l app.kubernetes.io/name=${releaseName},` +
      `app.kubernetes.io/component=${INTERNAL_SECRET_COMPONENT}); they are retained by ` +
      `resource-policy and helm uninstall will not remove them`,
  });

  const retainedResources = new Map<string, RetainedExternalResource>();
  for (const snapshot of plannedSnapshots) {
    for (const resource of snapshot.plan.operations.cleanup.retained) {
      retainedResources.set(JSON.stringify(resource), resource);
    }
  }

  // A plan retained in Kubernetes is useful for exact Kubernetes cleanup because every object is
  // independently checked for its release ownership label before deletion. It is not authority to
  // spend the operator's ambient cloud credentials: a namespace actor can rewrite both deploy state
  // and retained plan ConfigMaps. Only operations also present in the authenticated local build
  // artifact may execute automatically.
  const locallyAuthorizedExternalOperations = new Set(
    (localComposition?.plan.operations.cleanup.external ?? []).map((operation) =>
      JSON.stringify(operation),
    ),
  );
  const skippedExternalCleanup: ReturnType<typeof buildExternalCleanupCommand>[] = [];

  // 2. Clean up external resources from the composition plan, or the legacy infrastructure file.
  if (usesCompositionPlan) {
    const operations = new Map<string, ExternalCleanupOperation>();
    for (const snapshot of plannedSnapshots) {
      for (const operation of snapshot.plan.operations.cleanup.external) {
        operations.set(JSON.stringify(operation), operation);
      }
    }
    let hasPlannedMemorystoreCleanup = false;
    for (const [operationKey, operation] of operations) {
      const cleanup = buildExternalCleanupCommand(operation);
      if (operation.kind === "gcp-memorystore") {
        hasPlannedMemorystoreCleanup = true;
      }
      if (!locallyAuthorizedExternalOperations.has(operationKey)) {
        skippedExternalCleanup.push(cleanup);
        continue;
      }
      if (dryRun) {
        console.log(`  [dry-run] ${cleanup.command} ${cleanup.args.join(" ")}`);
        continue;
      }
      console.log(`  → Deleting ${cleanup.desc}`);
      if (operation.kind === "gcp-memorystore") {
        const planClusterName =
          infra?.clusterName ??
          plannedSnapshots
            .map((snapshot) =>
              snapshot.plan.target.identity.kind === "gke-resource"
                ? snapshot.plan.target.identity.clusterName
                : snapshot.plan.operations.cleanup.retained.find((r) => r.kind === "gke-cluster")
                    ?.clusterName,
            )
            .find((name): name is string => Boolean(name));
        if (!planClusterName) {
          console.warn(
            `    WARNING: cannot verify tenant ownership for ${cleanup.desc} without a ` +
              `clusterName in infrastructure.json or the composition plan; refusing to delete.`,
          );
          failures.push(cleanup.desc);
          continue;
        }
        const legacyName = cacheInstanceName(releaseName);
        const legacyDel =
          operation.name !== legacyName
            ? buildDeleteMemorystoreCommand(
                releaseName,
                operation.region,
                operation.projectId,
                legacyName,
              )
            : undefined;
        const result = await cleanupManagedCache({
          releaseName,
          namespace,
          deletion: cleanup,
          ownership: {
            instanceName: operation.name,
            projectId: operation.projectId,
            region: operation.region,
            expectedOwner: cacheOwnerFingerprint({
              projectId: operation.projectId,
              clusterName: planClusterName,
              namespace,
              releaseName,
            }),
          },
          ...(legacyDel
            ? { legacyFallback: { instanceName: legacyName, deletion: legacyDel } }
            : {}),
          ...(infra ? { infrastructure: infra, infrastructurePath: infraPath } : {}),
        });
        if (result.status === "cloud-delete-failed") {
          console.warn(`    WARNING: deletion failed: ${result.detail}`);
          failures.push(cleanup.desc);
        } else if (result.status === "identity-delete-failed") {
          console.warn(
            `    WARNING: paid cache deletion succeeded, but the coordination ConfigMap could ` +
              `not be removed: ${result.detail}. Local cache coordinates were preserved for retry.`,
          );
          failures.push(`managed-cache coordination ConfigMap "${releaseName}-cache-identity"`);
        }
        continue;
      }
      const result = await execCapture(cleanup.command, cleanup.args, {
        timeoutMs: EXEC_TIMEOUTS.cloudOperation,
      });
      if (result.exitCode !== 0 && !isAlreadyGoneError(result.stderr)) {
        console.warn(
          `    WARNING: deletion failed: ` +
            `${sanitizeForTerminal(result.stderr.trim()) || `exit ${result.exitCode}`}`,
        );
        failures.push(cleanup.desc);
      }
    }
    if (operations.size === 0) {
      console.log("  → No adapter-owned external cleanup operations in the composition plan");
    }
    if (infra?.cacheProjectId && !hasPlannedMemorystoreCleanup) {
      const orphanRegion = infra.cacheRegion ?? infra.region;
      console.warn(
        `\n  ! WARNING: ${path.relative(projectDir, infraPath)} records managed-cache coordinates ` +
          `(${sanitizeForTerminal(infra.cacheProjectId)}` +
          `${orphanRegion ? `/${sanitizeForTerminal(orphanRegion)}` : ""}), ` +
          `but the composition plan contained no gcp-memorystore cleanup operation. ` +
          `If a Memorystore instance was previously provisioned for "${releaseName}", delete it ` +
          `manually to avoid orphaned billing.`,
      );
    }
  } else if (infra) {
    if (infra.gcsBucket) {
      const bucketArgs = ["storage", "rm", "-r", `gs://${infra.gcsBucket}`, "--quiet"];
      if (dryRun) {
        console.log(`  [dry-run] gcloud ${bucketArgs.join(" ")}`);
      } else {
        console.log(`  → Deleting GCS bucket: ${infra.gcsBucket}`);
        const res = await execCapture("gcloud", bucketArgs, {
          timeoutMs: EXEC_TIMEOUTS.cloudOperation,
        });
        if (res.exitCode !== 0) {
          if (isAlreadyGoneError(res.stderr)) {
            console.log("    (bucket not found or already deleted)");
          } else {
            console.warn(
              `    WARNING: bucket deletion failed: ${sanitizeForTerminal(res.stderr.trim()) || `exit ${res.exitCode}`}`,
            );
            failures.push(`GCS bucket "${infra.gcsBucket}"`);
          }
        }
      }
    }

    // Delete the service accounts. S6: init creates TWO — the Workload-Identity-bound
    // `<release>-deploy` (the route-extension Job) and `<release>-cli`, which holds the bucket
    // objectAdmin and Artifact Registry writer grants and is bound to nothing in the cluster.
    // BOTH are release-scoped, so both go here: leaving `<release>-cli` behind would leave a
    // live identity with write access to a bucket and a registry for a release that no longer
    // exists, which is the "destroy silently leaves infra" gap in its most sensitive form.
    if (projectId) {
      for (const { label, saEmail } of [
        { label: "deploy", saEmail: deployServiceAccountEmail(releaseName, projectId) },
        { label: "CLI", saEmail: cliServiceAccountEmail(releaseName, projectId) },
      ]) {
        const saArgs = [
          "iam",
          "service-accounts",
          "delete",
          saEmail,
          "--project",
          projectId,
          "--quiet",
        ];
        if (dryRun) {
          console.log(`  [dry-run] gcloud ${saArgs.join(" ")}`);
          continue;
        }
        console.log(`  → Deleting ${label} service account`);
        const res = await execCapture("gcloud", saArgs, {
          timeoutMs: EXEC_TIMEOUTS.cloudOperation,
        });
        if (res.exitCode !== 0) {
          if (isAlreadyGoneError(res.stderr)) {
            // The normal case for `<release>-cli` on a release inited before the S6 split.
            console.log("    (service account not found or already deleted)");
          } else {
            console.warn(
              `    WARNING: service account deletion failed: ${sanitizeForTerminal(res.stderr.trim()) || `exit ${res.exitCode}`}`,
            );
            failures.push(`service account "${saEmail}"`);
          }
        }
      }
    }

    // Memorystore has independent project/region coordinates. Delete it even when the cluster
    // project is absent; coupling this to `projectId` leaked paid state from partial legacy files.
    const cacheProjectId: string | undefined = infra.cacheProjectId ?? projectId;
    const cacheRegion: string | undefined = infra.cacheRegion ?? region;
    if (cacheProjectId && cacheRegion) {
      if (!infra.clusterName) {
        if (infra.cacheRegion) {
          console.warn(
            `  ! WARNING: cannot verify tenant ownership for managed Memorystore in ` +
              `${cacheProjectId}/${cacheRegion} without clusterName in infrastructure.json; ` +
              `refusing to delete without verified ownership.`,
          );
          failures.push(`Memorystore instance for "${releaseName}"`);
        }
      } else {
        const legacyTenant = {
          projectId: cacheProjectId,
          clusterName: infra.clusterName,
          namespace,
          releaseName,
        };
        const cache = buildDeleteMemorystoreCommand(
          releaseName,
          cacheRegion,
          cacheProjectId,
          legacyTenant,
        );
        if (dryRun) {
          console.log(`  [dry-run] ${cache.command} ${cache.args.join(" ")}`);
        } else {
          console.log(`  → Deleting ${cache.desc}`);
          const legacyName = cacheInstanceName(releaseName);
          const legacyDel =
            cache.instanceName !== legacyName
              ? buildDeleteMemorystoreCommand(releaseName, cacheRegion, cacheProjectId, legacyName)
              : undefined;
          const result = await cleanupManagedCache({
            releaseName,
            namespace,
            deletion: cache,
            ownership: {
              instanceName: cache.instanceName,
              projectId: cacheProjectId,
              region: cacheRegion,
              expectedOwner: cacheOwnerFingerprint(legacyTenant),
            },
            ...(legacyDel
              ? { legacyFallback: { instanceName: legacyName, deletion: legacyDel } }
              : {}),
            infrastructure: infra,
            infrastructurePath: infraPath,
          });
          if (result.status === "cloud-delete-failed") {
            console.warn(`    WARNING: deletion failed: ${result.detail}`);
            failures.push(cache.desc);
          } else if (result.status === "identity-delete-failed") {
            console.warn(
              `    WARNING: paid cache deletion succeeded, but the coordination ConfigMap could ` +
                `not be removed: ${result.detail}. Local cache coordinates were preserved for retry.`,
            );
            failures.push(`managed-cache coordination ConfigMap "${releaseName}-cache-identity"`);
          }
        }
      }
    }

    // Delete the release-scoped ext_proc resources (in dependency order: the traffic
    // extension references the backend, which references the health check). helm uninstall
    // removed the Gateway/Service, but these are provisioned outside the chart and would
    // otherwise be left billing/dangling — the exact "destroy silently leaves infra" gap.
    if (projectId) {
      const extResources = buildReleaseScopedGcpResources(releaseName, projectId);
      for (const { desc, args } of extResources) {
        if (dryRun) {
          console.log(`  [dry-run] gcloud ${args.join(" ")}`);
        } else {
          console.log(`  → Deleting ${desc}`);
          const res = await execCapture("gcloud", args, {
            timeoutMs: EXEC_TIMEOUTS.cloudOperation,
          });
          if (res.exitCode !== 0) {
            if (isAlreadyGoneError(res.stderr)) {
              console.log("    (not found or already deleted)");
            } else {
              console.warn(
                `    WARNING: deletion failed: ${sanitizeForTerminal(res.stderr.trim()) || `exit ${res.exitCode}`}`,
              );
              failures.push(desc);
            }
          }
        }
      }
    }
  }

  // 2b. Retire cluster deploy state and retained composition-plan ConfigMaps ONLY AFTER
  // every dependent Kubernetes and external cleanup step above has succeeded. Deleting
  // composition-plan ConfigMaps before Secrets / planned objects / external cleanup deadlocks
  // retries: a failure after deleting plan ConfigMaps preserves local state referencing
  // previous builds whose cluster plan ConfigMaps are now gone, causing retry to abort before
  // deleting anything.
  //
  // Delete order within this final phase respects referential integrity:
  //   1. Cluster deploy-state ConfigMap (referrer #1)
  //   2. Local state's compositionPlans pointers (referrer #2; local file itself is kept until
  //      step 3 succeeds so incomplete destroy still preserves local state)
  //   3. Retained composition-plan ConfigMaps (referents)
  //   4. Local state file (after step 3 succeeds)
  let clusterStateDeleted = false;
  if (dryRun || failures.length === 0) {
    const cmDeleteArgs = [
      "delete",
      "configmap",
      "-n",
      namespace,
      "-l",
      `app.kubernetes.io/name=${releaseName},app.kubernetes.io/managed-by=adapter-k8s`,
      "--ignore-not-found",
    ];
    clusterStateDeleted = await deleteOwnedKubernetes({
      args: cmDeleteArgs,
      description: "adapter state ConfigMaps",
      warning:
        `could not delete adapter state ConfigMaps. Delete them manually ` +
        `(kubectl delete configmap -n ${namespace} -l app.kubernetes.io/name=${releaseName},` +
        `app.kubernetes.io/managed-by=adapter-k8s) or the next deploy may see stale state`,
    });

    if (dryRun || clusterStateDeleted) {
      if (!dryRun) clearLocalCompositionPlanReferences(projectDir);
      const compositionDeleteArgs = [
        "delete",
        "configmap",
        "-n",
        namespace,
        "-l",
        `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=${COMPOSITION_PLAN_COMPONENT}`,
        "--ignore-not-found",
      ];
      await deleteOwnedKubernetes({
        args: compositionDeleteArgs,
        description: "retained composition-plan ConfigMaps",
      });
    }
  }

  if (skippedExternalCleanup.length > 0) {
    console.warn(
      "\n  ! External cleanup was NOT executed because these operations were available only " +
        "from cluster-writable deploy state and composition plans. Automatic execution requires " +
        "the matching local build output to be present when destroy starts. Confirm each resource " +
        `belongs to release "${releaseName}" before running these commands manually:`,
    );
    for (const cleanup of skippedExternalCleanup) {
      console.warn(
        `    • ${sanitizeForTerminal(cleanup.desc)}: ${formatShellCommand(cleanup.command, cleanup.args)}`,
      );
    }
  }

  if (retainedResources.size > 0) {
    console.log("\n  Left in place by the composition plan (remove manually only if unused):");
    for (const resource of retainedResources.values()) {
      const guidance = retainedResourceGuidance(resource);
      console.log(`    • ${guidance.description}: ${guidance.command}`);
    }
  }

  if (dryRun) {
    console.log(
      `\n[dry-run] No resources were deleted. Re-run without --dry-run (and with --yes ` +
        `if non-interactive) to execute the plan above.\n`,
    );
    return;
  }

  // 3. Report incomplete destroy before touching local state. If real (non-"already
  // gone") failures occurred, keep .k8s-adapter so infrastructure.json is available
  // to retry, and exit non-zero.
  if (failures.length > 0) {
    console.error(`\n✗ Destroy incomplete. These resources could not be removed:`);
    for (const f of failures) console.error(`    - ${f}`);
    console.error(
      `  These failed for reasons other than "already deleted" (e.g. auth, permission, network).`,
    );
    console.error(
      `  Local .k8s-adapter state was preserved. Resolve the errors above and re-run destroy.\n`,
    );
    process.exit(1);
  }

  // The cluster-side deletion above is the authority to retire local deploy state. Keep every
  // other .k8s-adapter artifact, including infrastructure coordinates and composition output.
  if (clusterStateDeleted) removeLocalState(projectDir);

  // 4. Report honestly what was removed vs what remains. destroy deliberately does NOT
  // auto-delete the GKE cluster or Artifact Registry: both are commonly SHARED across
  // releases and expensive/slow to recreate, so nuking them from a per-release `destroy` is
  // unsafe. Surface them with exact commands instead of silently leaving them AND deleting
  // the state needed to find them (the previous behavior).
  if (usesCompositionPlan) {
    console.log(
      skippedExternalCleanup.length > 0
        ? "\n✓ Removed: Helm release, retained rollout/rollback resources, and verified " +
            "Kubernetes cleanup. Cluster-only external cleanup was left for manual review.\n"
        : "\n✓ Removed: Helm release, retained rollout/rollback resources, and every " +
            "adapter-owned cleanup operation corroborated by the local composition plan.\n",
    );
  } else {
    console.log("\n✓ Removed: Helm release, retained pool rollout/rollback resources, GCS bucket,");
    console.log("  both service accounts, and the release-scoped ext_proc resources");
    console.log(
      "  (traffic extension, routing backend, health check, static IP, custom IAM role).\n",
    );
  }
  if (!usesCompositionPlan && projectId) {
    console.log("  Left in place (shared / expensive — remove manually if truly unused):");
    console.log(
      `    • GKE cluster:        gcloud container clusters delete ${defaultGkeClusterName(releaseName)} --region ${region ?? "REGION"} --project ${projectId}`,
    );
    console.log(
      `    • Artifact Registry:  gcloud artifacts repositories delete nextjs --location ${region ?? "REGION"} --project ${projectId}`,
    );
    console.log(`    • TLS/DNS (Certificate Manager): certificate map, certificate, and DNS`);
    console.log(
      `      authorizations named "${releaseName}-*" — list: gcloud certificate-manager maps list --project ${projectId}`,
    );
  }
  // Preserve infrastructure and build artifacts. Only the current variant's deploy-state file and
  // interrupted-write temp file were retired after the cluster state deletion succeeded.
  console.log(`\n  Local infrastructure and build artifacts (.k8s-adapter) preserved.\n`);
}
