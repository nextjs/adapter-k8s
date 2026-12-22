// Managed cache provisioning: a Memorystore instance (Redis engine — wire-compatible with
// the pool's zero-dep RESP2 client, same as Valkey) reachable privately from the GKE pods.
// Used when `cache.enabled` is set without a BYO `cache.url`. The instance's endpoint is
// injected into the pods via the `${releaseName}-valkey` Secret, which deploy renders into
// the chart (Helm-owned) once provisioning reveals the private IP.
import { createHash } from "node:crypto";
import { EXEC_TIMEOUTS, execCapture } from "./exec.js";
import { isAlreadyGoneError } from "./deletion-outcome.js";
import {
  assertSafeNamespace,
  assertSafeProjectId,
  assertSafeRegion,
  assertSafeReleaseName,
} from "../emit/templates/utils.js";

const GCP_NETWORK_NAME_RE = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const MEMORYSTORE_INSTANCE_NAME_RE = /^[a-z](?:[-a-z0-9]{0,38}[a-z0-9])?$/;
const MAX_MEMORYSTORE_NAME_LENGTH = 40;

/** Provider label key binding a managed Memorystore instance to its owning tenant identity. */
export const CACHE_OWNER_LABEL_KEY = "adapter-k8s-owner";

export interface CacheTenantIdentity {
  projectId: string;
  clusterName: string;
  namespace: string;
  releaseName: string;
}

export interface ProvisionCacheOptions {
  projectId: string;
  region: string;
  releaseName: string;
  /** Owning cluster name for tenant-scoped naming and provider owner-label binding. */
  clusterName?: string;
  /** Owning Kubernetes namespace for tenant-scoped naming and provider owner-label binding. */
  namespace?: string;
  /** Explicit Memorystore instance name override (validated against tenant naming/adoption). */
  instanceName?: string;
  /**
   * Explicit audited opt-in to adopt an unowned legacy Memorystore instance (one lacking the
   * `adapter-k8s-owner` label) by stamping it with this tenant's owner fingerprint.
   */
  adoptLegacyInstance?: boolean;
  /** VPC the cluster runs on. Defaults to "default". */
  network?: string;
  /** Instance memory size in GB. Defaults to 1. */
  sizeGb?: number;
  /** Service tier from config ("BASIC" | "STANDARD_HA"). Defaults to basic. */
  tier?: string;
  /**
   * Enable Redis AUTH + in-transit encryption (SERVER_AUTHENTICATION). The endpoint then
   * requires `rediss://` + the instance AUTH string + server CA, returned on the result.
   * Creation-only on Memorystore — an existing non-AUTH instance is rejected with guidance.
   */
  auth?: boolean;
  /** Keep the operation ConfigMap if a create may still complete after the CLI exits. */
  setWritePending?: (pending: boolean) => void;
  dryRun?: boolean;
  log?: (msg: string) => void;
}

export interface CacheEndpoint {
  host: string;
  port: number;
  /** Instance AUTH string — present only when `auth: true`. */
  authString?: string;
  /** PEM of the instance's server CA (in-transit encryption) — present only when `auth: true`. */
  caCert?: string;
}

/**
 * Collision-resistant 128-bit owner fingerprint derived from `(projectId, clusterName, namespace,
 * releaseName)`. Stored in the Memorystore `adapter-k8s-owner` label (valid GCP label value) so
 * reuse, credential retrieval, cleanup, and destroy cannot cross tenant boundaries.
 */
export function cacheOwnerFingerprint(tenant: CacheTenantIdentity): string {
  return createHash("sha256")
    .update(
      `${tenant.projectId}\0${tenant.clusterName}\0${tenant.namespace}\0${tenant.releaseName}`,
    )
    .digest("hex")
    .slice(0, 32);
}

/**
 * Deterministic instance name, idempotent across deploys.
 *
 * When `tenant` (project + cluster + namespace + release) is provided, appends a 12-hex-char
 * tenant digest so two namespaces or clusters in the same GCP project/region using the same
 * `releaseName` never collide on a single Memorystore instance (CWE-862). Bounded to Memorystore's
 * 40-character instance ID limit.
 */
export function cacheInstanceName(releaseName: string, tenant?: CacheTenantIdentity): string {
  if (!tenant) return `${releaseName}-cache`;
  const digest = cacheOwnerFingerprint(tenant).slice(0, 12);
  const suffix = `-cache-${digest}`;
  const maxPrefix = MAX_MEMORYSTORE_NAME_LENGTH - suffix.length;
  const trimmedPrefix = releaseName.slice(0, maxPrefix).replace(/-+$/g, "") || "app";
  return `${trimmedPrefix}${suffix}`;
}

interface InstanceInfo {
  state: string;
  host: string;
  port: number;
}

interface InstanceConfiguration {
  authEnabled: boolean;
  transitEncryptionMode: string;
  memorySizeGb: number;
  tier: string;
  authorizedNetwork: string;
  connectMode: string;
  labels: Record<string, string>;
}

type DescribeInstanceResult =
  | { status: "found"; info: InstanceInfo }
  | { status: "not-found" }
  | { status: "error"; detail: string };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Fail-closed absence classification: only a proven NOT_FOUND error (with no timeout/deadline or
// transport/auth failure markers) may be treated as absence before creating paid infrastructure.
function isConfirmedInstanceNotFound(stderr: string): boolean {
  if (/timeout|timed out|deadline_exceeded|deadline exceeded/i.test(stderr)) return false;
  return isAlreadyGoneError(stderr);
}

async function describeInstance(
  name: string,
  region: string,
  projectId: string,
): Promise<DescribeInstanceResult> {
  const res = await execCapture(
    "gcloud",
    [
      "redis",
      "instances",
      "describe",
      name,
      "--region",
      region,
      "--project",
      projectId,
      "--format=value(state,host,port)",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (res.exitCode !== 0) {
    if (isConfirmedInstanceNotFound(res.stderr)) return { status: "not-found" };
    return {
      status: "error",
      detail: res.stderr.trim() || `gcloud exited ${res.exitCode}`,
    };
  }
  const out = res.stdout.trim();
  if (!out) {
    return { status: "error", detail: "gcloud describe succeeded with empty output" };
  }
  const [state, host, port] = out.split(/\s+/);
  if (!state) {
    return { status: "error", detail: "gcloud describe returned no instance state" };
  }
  return {
    status: "found",
    info: { state, host: host ?? "", port: port ? parseInt(port, 10) : 6379 },
  };
}

async function waitForReady(
  name: string,
  region: string,
  projectId: string,
  log: (m: string) => void,
): Promise<CacheEndpoint> {
  // Covers reuse of an instance still CREATING from a prior/interrupted run — `gcloud create`
  // already blocks until READY in the common path.
  for (let i = 0; i < 90; i++) {
    const res = await describeInstance(name, region, projectId);
    if (res.status === "found" && res.info.state === "READY" && res.info.host) {
      return { host: res.info.host, port: res.info.port };
    }
    const stateLabel =
      res.status === "found"
        ? res.info.state
        : res.status === "not-found"
          ? "not-found"
          : `error(${res.detail})`;
    log(`    Memorystore ${name} state=${stateLabel} — waiting for READY…`);
    await sleep(10_000);
  }
  throw new Error(`Memorystore ${name} did not reach READY in time`);
}

// Existing instances are paid, stateful infrastructure. Reuse is safe only when every
// plan-controlled setting agrees; silently accepting drift makes the signed composition plan a
// description of intent instead of an authorization boundary.
async function describeInstanceConfiguration(
  name: string,
  region: string,
  projectId: string,
): Promise<InstanceConfiguration | null> {
  const res = await execCapture(
    "gcloud",
    [
      "redis",
      "instances",
      "describe",
      name,
      "--region",
      region,
      "--project",
      projectId,
      "--format=json(authEnabled,transitEncryptionMode,memorySizeGb,tier,authorizedNetwork,connectMode,labels)",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (res.exitCode !== 0 || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout) as {
      authEnabled?: boolean;
      transitEncryptionMode?: string;
      memorySizeGb?: number | string;
      tier?: string;
      authorizedNetwork?: string;
      connectMode?: string;
      labels?: unknown;
    };
    const memorySizeGb =
      typeof parsed.memorySizeGb === "number"
        ? parsed.memorySizeGb
        : typeof parsed.memorySizeGb === "string" && /^\d+$/.test(parsed.memorySizeGb)
          ? Number(parsed.memorySizeGb)
          : Number.NaN;
    if (
      (parsed.authEnabled !== undefined && typeof parsed.authEnabled !== "boolean") ||
      typeof parsed.transitEncryptionMode !== "string" ||
      !Number.isInteger(memorySizeGb) ||
      typeof parsed.tier !== "string" ||
      typeof parsed.authorizedNetwork !== "string" ||
      typeof parsed.connectMode !== "string" ||
      (parsed.labels !== undefined &&
        (typeof parsed.labels !== "object" ||
          parsed.labels === null ||
          Array.isArray(parsed.labels)))
    ) {
      return null;
    }
    const labels: Record<string, string> = {};
    if (parsed.labels && typeof parsed.labels === "object") {
      for (const [k, v] of Object.entries(parsed.labels as Record<string, unknown>)) {
        if (typeof v === "string") labels[k] = v;
      }
    }
    return {
      // GCP omits this optional boolean when AUTH is disabled (observed on the live fixture).
      // The Instance API defines the missing value as false. A secure plan still rejects it;
      // only an explicit plaintext plan may reuse it, and malformed present values fail above.
      authEnabled: parsed.authEnabled ?? false,
      transitEncryptionMode: parsed.transitEncryptionMode,
      memorySizeGb,
      tier: parsed.tier,
      authorizedNetwork: parsed.authorizedNetwork,
      connectMode: parsed.connectMode,
      labels,
    };
  } catch {
    return null;
  }
}

// Fetch the instance AUTH string. Requires redis.instances.getAuthString, which the
// deployer (who created the instance) has.
async function fetchAuthString(name: string, region: string, projectId: string): Promise<string> {
  const res = await execCapture(
    "gcloud",
    [
      "redis",
      "instances",
      "get-auth-string",
      name,
      "--region",
      region,
      "--project",
      projectId,
      "--format=value(authString)",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  const auth = res.stdout.trim();
  if (res.exitCode !== 0 || !auth) {
    throw new Error(
      `Failed to read the AUTH string for Memorystore instance ${name}: ${res.stderr.trim()}`,
    );
  }
  return auth;
}

// Fetch the PEM of the instance's server CA for in-transit encryption. The pool pins TLS to
// this CA — Memorystore certs are not publicly rooted, so default trust stores reject them.
async function fetchServerCaCert(name: string, region: string, projectId: string): Promise<string> {
  const res = await execCapture(
    "gcloud",
    [
      "redis",
      "instances",
      "describe",
      name,
      "--region",
      region,
      "--project",
      projectId,
      "--format=json(serverCaCerts)",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `Failed to read the server CA for Memorystore instance ${name}: ${res.stderr.trim()}`,
    );
  }
  try {
    const parsed = JSON.parse(res.stdout) as { serverCaCerts?: { cert?: string }[] };
    const cert = parsed.serverCaCerts?.find((c) => typeof c.cert === "string" && c.cert)?.cert;
    if (!cert) throw new Error("no cert in response");
    return cert;
  } catch (err) {
    throw new Error(
      `Failed to parse the server CA for Memorystore instance ${name}: ${(err as Error).message}`,
    );
  }
}

/**
 * Idempotently provision the managed cache instance and return its private endpoint. Reuses an
 * existing instance (keyed by release name), waiting for READY if a prior run left it mid-create.
 * With `auth: true`, the instance is created with Redis AUTH + in-transit encryption and the
 * result carries the AUTH string + server CA for the pods' `rediss://` connection.
 */
export async function provisionMemorystore(opts: ProvisionCacheOptions): Promise<CacheEndpoint> {
  const {
    projectId,
    region,
    releaseName,
    clusterName,
    namespace,
    instanceName,
    adoptLegacyInstance,
    network = "default",
    sizeGb = 1,
    tier,
    auth,
    dryRun,
    log = console.log,
  } = opts;
  assertSafeProjectId(projectId);
  assertSafeRegion(region);
  assertSafeReleaseName(releaseName);
  if (namespace !== undefined) assertSafeNamespace(namespace);
  if (!GCP_NETWORK_NAME_RE.test(network)) {
    throw new Error(
      `Invalid Memorystore network ${JSON.stringify(network)}: expected a GCP network name`,
    );
  }
  if (!Number.isInteger(sizeGb) || sizeGb < 1 || sizeGb > 300) {
    throw new Error("Memorystore sizeGb must be an integer from 1 to 300");
  }
  if (tier !== undefined && tier !== "BASIC" && tier !== "STANDARD_HA") {
    throw new Error('Memorystore tier must be "BASIC" or "STANDARD_HA"');
  }
  if (auth !== undefined && typeof auth !== "boolean") {
    throw new Error("Memorystore auth must be a boolean");
  }
  if (!clusterName || !namespace) {
    throw new Error(
      `Cannot provision or reuse managed Memorystore for release "${releaseName}" without ` +
        `both clusterName and namespace (tenant identity is required to bind ownership labels ` +
        `and prevent cross-tenant cache access).`,
    );
  }
  const tenant: CacheTenantIdentity = { projectId, clusterName, namespace, releaseName };
  const expectedOwner = cacheOwnerFingerprint(tenant);
  const scopedName = instanceName ?? cacheInstanceName(releaseName, tenant);
  const legacyName = cacheInstanceName(releaseName);
  if (!MEMORYSTORE_INSTANCE_NAME_RE.test(scopedName)) {
    throw new Error(
      `Invalid Memorystore instance name ${JSON.stringify(scopedName)}: expected 2-40 lowercase ` +
        `letters, digits, or hyphens starting with a letter`,
    );
  }
  let name = scopedName;

  // S8 (SECURITY). AUTH + in-transit encryption now default ON. Memorystore's own defaults are
  // authEnabled=false / transitEncryption=disabled, so the previous `auth = false` handed every
  // deployment a plaintext, unauthenticated cache reachable by any workload with VPC
  // reachability — and the emitted NetworkPolicies are Ingress-only, so nothing constrained
  // that path. From there a compromised sibling workload can enumerate `k8s:<buildId>:` keys,
  // overwrite cached HTML/RSC (content injection into the production site) or drop tags
  // wholesale. Only a `// Recommended` comment in types.ts documented the risk.
  //
  // AUTH is creation-only. Unset means secure; explicit false is the only plaintext opt-out.
  // Existing infrastructure must match exactly in either direction: returning a plaintext URL
  // for an AUTH-only instance is just as broken as returning rediss:// for a plaintext one.
  const authOptedOut = auth === false;
  const wantAuthOnCreate = !authOptedOut;
  if (authOptedOut) {
    log(
      `    ! cache.memorystore.auth is explicitly false — the instance will accept UNAUTHENTICATED, ` +
        `unencrypted connections from anything that can reach it on the VPC. Any workload there ` +
        `can read every cached page and overwrite cache entries.`,
    );
  }

  if (dryRun) {
    log(
      `    [dry-run] provision Memorystore ${name} (${sizeGb}GB, ${region}, network ${network}` +
        `${wantAuthOnCreate ? ", AUTH + in-transit encryption" : ""})`,
    );
    return { host: "0.0.0.0", port: 6379 };
  }

  log("    Ensuring redis.googleapis.com is enabled…");
  await execCapture(
    "gcloud",
    ["services", "enable", "redis.googleapis.com", "--project", projectId, "--quiet"],
    { timeoutMs: EXEC_TIMEOUTS.cloudOperation },
  );

  // Attach the AUTH string + CA to a ready endpoint when AUTH mode is on.
  const withAuth = async (
    endpoint: CacheEndpoint,
    hasAuth = wantAuthOnCreate,
    targetInstanceName = name,
  ): Promise<CacheEndpoint> => {
    if (!hasAuth) return endpoint;
    const [authString, caCert] = await Promise.all([
      fetchAuthString(targetInstanceName, region, projectId),
      fetchServerCaCert(targetInstanceName, region, projectId),
    ]);
    return { ...endpoint, authString, caCert };
  };

  const expectedTier = tier ?? "BASIC";
  const verifyExistingConfiguration = async (
    targetInstanceName = name,
    prefetchedDetails?: NonNullable<Awaited<ReturnType<typeof describeInstanceConfiguration>>>,
  ): Promise<boolean> => {
    const details =
      prefetchedDetails ??
      (await describeInstanceConfiguration(targetInstanceName, region, projectId));
    if (!details) {
      throw new Error(
        `Could not verify the full configuration of the existing Memorystore instance ${targetInstanceName} ` +
          `(gcloud describe failed or returned incomplete data). Refusing to reuse paid state ` +
          `without proving it matches the authenticated cache plan.`,
      );
    }

    const expectedNetwork = `projects/${projectId}/global/networks/${network}`;
    const existingNetwork = details.authorizedNetwork
      .replace(/^https?:\/\/[^/]+\/compute\/v1\//, "")
      .replace(/^\/+/, "");
    const secured =
      details.authEnabled && details.transitEncryptionMode === "SERVER_AUTHENTICATION";
    const securityMatches = wantAuthOnCreate
      ? secured
      : !details.authEnabled && details.transitEncryptionMode === "DISABLED";
    const mismatches: string[] = [];
    if (details.memorySizeGb !== sizeGb) {
      mismatches.push(`memorySizeGb expected ${sizeGb}, found ${details.memorySizeGb}`);
    }
    if (details.tier !== expectedTier) {
      mismatches.push(`tier expected ${expectedTier}, found ${details.tier}`);
    }
    if (existingNetwork !== expectedNetwork) {
      mismatches.push(`network expected ${expectedNetwork}, found ${details.authorizedNetwork}`);
    }
    if (details.connectMode !== "DIRECT_PEERING") {
      mismatches.push(`connectMode expected DIRECT_PEERING, found ${details.connectMode}`);
    }
    if (!securityMatches) {
      mismatches.push(
        `security expected ${wantAuthOnCreate ? "AUTH + TLS" : "plaintext"}, found ` +
          `authEnabled=${String(details.authEnabled)}, ` +
          `transitEncryptionMode=${details.transitEncryptionMode}`,
      );
    }
    if (mismatches.length > 0) {
      throw new Error(
        `Existing Memorystore instance ${targetInstanceName} is incompatible with the authenticated cache ` +
          `plan: ${mismatches.join("; ")}. Recreate it intentionally or restore matching ` +
          `configuration; refusing to reuse or mutate paid state.`,
      );
    }

    // CWE-862: bind reuse and credential retrieval to the owning tenant's immutable provider label.
    const actualOwner = details.labels[CACHE_OWNER_LABEL_KEY];
    if (actualOwner !== expectedOwner) {
      if (actualOwner !== undefined) {
        throw new Error(
          `Existing Memorystore instance ${targetInstanceName} belongs to a different tenant ` +
            `(${CACHE_OWNER_LABEL_KEY}=${actualOwner}, expected ${expectedOwner}). ` +
            `Refusing to reuse or retrieve credentials across tenant boundaries.`,
        );
      }
      const allowAdoption =
        adoptLegacyInstance === true ||
        process.env.ADAPTER_K8S_ADOPT_LEGACY_CACHE === targetInstanceName;
      if (!allowAdoption) {
        throw new Error(
          `Existing Memorystore instance ${targetInstanceName} has no "${CACHE_OWNER_LABEL_KEY}" owner ` +
            `label (unowned legacy instance). Refusing to reuse, retrieve credentials, or silently ` +
            `create a second paid instance (${scopedName}) without explicit adoption. Verify ` +
            `${targetInstanceName} belongs exclusively to ` +
            `${projectId}/${clusterName}/${namespace}/${releaseName}, then re-run once with ` +
            `ADAPTER_K8S_ADOPT_LEGACY_CACHE=${targetInstanceName} to stamp ownership.`,
        );
      }
      log(
        `    Adopting unowned legacy Memorystore ${targetInstanceName} for tenant ` +
          `${clusterName}/${namespace}/${releaseName} (${CACHE_OWNER_LABEL_KEY}=${expectedOwner})…`,
      );
      const adopt = await execCapture(
        "gcloud",
        [
          "redis",
          "instances",
          "update",
          targetInstanceName,
          `--update-labels=${CACHE_OWNER_LABEL_KEY}=${expectedOwner}`,
          "--region",
          region,
          "--project",
          projectId,
          "--quiet",
        ],
        { timeoutMs: EXEC_TIMEOUTS.cloudOperation },
      );
      if (adopt.exitCode !== 0) {
        throw new Error(
          `Failed to stamp owner label on legacy Memorystore instance ${targetInstanceName}: ` +
            `${adopt.stderr.trim() || `exit ${adopt.exitCode}`}`,
        );
      }
    }
    return secured;
  };

  const existing = await describeInstance(scopedName, region, projectId);
  if (existing.status === "error") {
    throw new Error(
      `Could not check existing Memorystore instance ${scopedName} in ${projectId}/${region}: ` +
        `${existing.detail}. Refusing to create a potentially duplicate paid instance without ` +
        `confirming absence.`,
    );
  }
  if (existing.status === "found") {
    const secured = await verifyExistingConfiguration(scopedName);
    if (existing.info.state === "READY" && existing.info.host) {
      log(`    Reusing Memorystore ${scopedName} at ${existing.info.host}:${existing.info.port}`);
      return withAuth({ host: existing.info.host, port: existing.info.port }, secured, scopedName);
    }
    log(`    Memorystore ${scopedName} exists (state=${existing.info.state}); waiting for READY…`);
    return withAuth(await waitForReady(scopedName, region, projectId, log), secured, scopedName);
  }

  // Upgrade compatibility (M3): when the tenant-scoped instance is proven absent, check
  // whether a pre-tenant-binding legacy `<release>-cache` instance exists in this project/region.
  // - Describe error/timeout -> fail closed so a transient API error never creates a duplicate.
  // - Already adopted by THIS tenant -> reuse it cleanly without creating a second paid instance.
  // - Owned by ANOTHER tenant -> ignore it and proceed to create our own tenant-scoped instance.
  // - Unowned legacy instance -> require explicit ADAPTER_K8S_ADOPT_LEGACY_CACHE=<legacyName>
  //   (or adoptLegacyInstance: true) to stamp ownership and reuse it; fail closed otherwise so we
  //   never silently orphan a paid legacy instance or leak cross-tenant credentials.
  if (!instanceName && legacyName !== scopedName) {
    const legacyExisting = await describeInstance(legacyName, region, projectId);
    if (legacyExisting.status === "error") {
      throw new Error(
        `Could not check legacy Memorystore instance ${legacyName} in ${projectId}/${region}: ` +
          `${legacyExisting.detail}. Refusing to create ${scopedName} without confirming ` +
          `whether a legacy paid instance already exists.`,
      );
    }
    if (legacyExisting.status === "found") {
      const legacyDetails = await describeInstanceConfiguration(legacyName, region, projectId);
      if (!legacyDetails) {
        throw new Error(
          `Could not verify the full configuration of the existing Memorystore instance ${legacyName} ` +
            `(gcloud describe failed or returned incomplete data). Refusing to reuse paid state ` +
            `without proving it matches the authenticated cache plan.`,
        );
      }
      const legacyOwner = legacyDetails.labels[CACHE_OWNER_LABEL_KEY];
      if (legacyOwner === undefined || legacyOwner === expectedOwner) {
        name = legacyName;
        const secured = await verifyExistingConfiguration(legacyName, legacyDetails);
        if (legacyExisting.info.state === "READY" && legacyExisting.info.host) {
          log(
            `    Reusing Memorystore ${legacyName} at ${legacyExisting.info.host}:${legacyExisting.info.port}`,
          );
          return withAuth(
            { host: legacyExisting.info.host, port: legacyExisting.info.port },
            secured,
            legacyName,
          );
        }
        log(
          `    Memorystore ${legacyName} exists (state=${legacyExisting.info.state}); waiting for READY…`,
        );
        return withAuth(
          await waitForReady(legacyName, region, projectId, log),
          secured,
          legacyName,
        );
      }
    }
  }

  const gcpTier = (tier ?? "").toUpperCase() === "STANDARD_HA" ? "standard" : "basic";
  log(
    `    Creating Memorystore ${name} (${sizeGb}GB, tier ${gcpTier}` +
      `${wantAuthOnCreate ? ", AUTH + in-transit encryption" : ""}) — this takes a few minutes…`,
  );
  opts.setWritePending?.(true);
  const create = await execCapture(
    "gcloud",
    [
      "redis",
      "instances",
      "create",
      name,
      "--size",
      String(sizeGb),
      "--region",
      region,
      "--network",
      network,
      "--tier",
      gcpTier,
      "--connect-mode",
      "DIRECT_PEERING",
      ...(wantAuthOnCreate
        ? ["--enable-auth", "--transit-encryption-mode", "SERVER_AUTHENTICATION"]
        : []),
      ...(expectedOwner ? [`--labels=${CACHE_OWNER_LABEL_KEY}=${expectedOwner}`] : []),
      "--project",
      projectId,
      "--quiet",
    ],
    // Instance creation waits on a long-running GCP operation (typically 5-15 min);
    // without a cap a wedged operation would hang the deploy forever.
    { timeoutMs: 20 * 60 * 1000 },
  );
  if (create.exitCode !== 0 && !/already exists/i.test(create.stderr)) {
    // A concurrent run may have created it first ("already exists") — in that case fall through
    // to wait for READY rather than failing the deploy.
    throw new Error(`Failed to create Memorystore instance ${name}: ${create.stderr.trim()}`);
  }
  opts.setWritePending?.(false);
  if (create.exitCode !== 0) {
    // A concurrent creator may use a different plan. The name collision is not evidence that
    // its paid instance is safe for this deployment.
    await verifyExistingConfiguration();
  }
  const ready = await waitForReady(name, region, projectId, log);
  log(`    Memorystore ${name} ready at ${ready.host}:${ready.port}`);
  return withAuth(ready);
}

/**
 * Verify provider owner metadata before deleting a managed Memorystore instance (CWE-862).
 * Prevents a colliding namespace or cluster from deleting another tenant's paid cache.
 */
export async function verifyMemorystoreOwnershipForDelete(options: {
  instanceName: string;
  region: string;
  projectId: string;
  expectedOwner: string;
}): Promise<{ ok: true; alreadyAbsent: boolean } | { ok: false; detail: string }> {
  const { instanceName, region, projectId, expectedOwner } = options;
  const res = await execCapture(
    "gcloud",
    [
      "redis",
      "instances",
      "describe",
      instanceName,
      "--region",
      region,
      "--project",
      projectId,
      "--format=json(labels)",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (res.exitCode !== 0) {
    if (isAlreadyGoneError(res.stderr)) {
      return { ok: true, alreadyAbsent: true };
    }
    return {
      ok: false,
      detail: `could not verify owner label for Memorystore "${instanceName}": ${res.stderr.trim() || `exit ${res.exitCode}`}`,
    };
  }
  let labels: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(res.stdout || "{}") as { labels?: unknown };
    if (parsed.labels && typeof parsed.labels === "object" && !Array.isArray(parsed.labels)) {
      labels = parsed.labels as Record<string, unknown>;
    }
  } catch {
    return {
      ok: false,
      detail: `could not parse labels for Memorystore "${instanceName}"; refusing to delete without verified ownership`,
    };
  }
  const actualOwner = labels[CACHE_OWNER_LABEL_KEY];
  if (actualOwner !== expectedOwner) {
    if (actualOwner === undefined) {
      const allowUnownedDelete = process.env.ADAPTER_K8S_ADOPT_LEGACY_CACHE === instanceName;
      if (allowUnownedDelete) {
        return { ok: true, alreadyAbsent: false };
      }
      return {
        ok: false,
        detail:
          `Memorystore "${instanceName}" has no "${CACHE_OWNER_LABEL_KEY}" owner label; ` +
          `refusing to delete an unowned legacy instance. Verify ownership and re-run with ` +
          `ADAPTER_K8S_ADOPT_LEGACY_CACHE=${instanceName} to confirm deletion.`,
      };
    }
    return {
      ok: false,
      detail: `Memorystore "${instanceName}" belongs to a different tenant (${CACHE_OWNER_LABEL_KEY}=${String(actualOwner)}, expected ${expectedOwner}); refusing to delete`,
    };
  }
  return { ok: true, alreadyAbsent: false };
}

/** A release/tenant-scoped delete command for the cache instance (for `destroy`). */
export function buildDeleteMemorystoreCommand(
  releaseName: string,
  region: string,
  projectId: string,
  tenantOrInstanceName?: CacheTenantIdentity | string,
): { desc: string; command: string; args: string[]; instanceName: string } {
  const instanceName =
    typeof tenantOrInstanceName === "string"
      ? tenantOrInstanceName
      : cacheInstanceName(releaseName, tenantOrInstanceName);
  return {
    instanceName,
    desc: `Memorystore instance "${instanceName}"`,
    command: "gcloud",
    args: [
      "redis",
      "instances",
      "delete",
      instanceName,
      "--region",
      region,
      "--project",
      projectId,
      "--quiet",
    ],
  };
}
