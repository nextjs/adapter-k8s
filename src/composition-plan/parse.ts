import {
  assertSafeAnnotationName,
  assertSafeBucketName,
  assertSafeBuildId,
  assertSafeCidr,
  assertSafeCustomIamRoleId,
  assertSafeGcpResourceName,
  assertSafeGkeClusterName,
  assertSafeImageRegistry,
  assertSafeKubernetesObjectName,
  assertSafeNamespace,
  assertSafePoolName,
  assertSafeProjectId,
  assertSafeRegion,
  assertSafeRegistryHost,
  assertSafeReleaseName,
  assertSafeServiceName,
  assertSafeVpcNetwork,
  UNCONFIGURED_IMAGE_REGISTRY,
} from "../emit/templates/utils.js";
import { assertGcpTrafficExtensionTopology } from "./routing-invariants.js";
import {
  COMPOSITION_PLAN_API_VERSION,
  COMPOSITION_PLAN_KIND,
  MINIMUM_KUBERNETES_VERSION,
  type CacheProvisioning,
  type CdnInvalidation,
  type CleanupPlan,
  type ClusterAccess,
  type ClusterIdentity,
  type CompositionPlan,
  type DiagnosticSource,
  type ExternalCleanupOperation,
  type GcpLocation,
  type KubernetesApiRequirement,
  type KubernetesJsonValue,
  type KubernetesManifest,
  type KubernetesObjectRef,
  type KubernetesOwnedObject,
  type KubernetesServiceRef,
  type LogSource,
  type NetworkCidrSource,
  type NetworkPlan,
  type RegistryAuthentication,
  type RegistryDigestLookup,
  type RegistryPlan,
  type RetainedExternalResource,
  type RoutingPlan,
  type RoutingRegistration,
  type RoutingReadiness,
  type TelemetryActivation,
  type TelemetrySignal,
  type TelemetrySource,
  type TelemetryWorkload,
} from "./types.js";

type JsonObject = Record<string, unknown>;

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const KUBERNETES_VERSION_RE = /^v[0-9][a-z0-9]*$/;
const RESOURCE_RE = /^[a-z][a-z0-9-]{0,62}$/;
const SERVICE_ACCOUNT_EMAIL_RE =
  /^[a-z][a-z0-9-]{0,62}@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;
const TELEMETRY_ID_RE = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const OTEL_METRIC_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,254}$/;
const OTEL_ATTRIBUTE_KEY_RE = /^[a-z][a-z0-9_.-]{0,254}$/;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ParseCompositionPlanOptions {
  /**
   * Permit the build-time placeholder `"REGISTRY"` (`UNCONFIGURED_IMAGE_REGISTRY`).
   * Only `compileTarget()` during `next build` should opt in so local/CI builds without a
   * configured registry can still emit artifacts; CLI deploy/emit/verify paths leave this
   * false and fail closed with an actionable error.
   */
  allowUnconfiguredRegistry?: boolean;
}

function fail(path: string, message: string): never {
  throw new Error(`Invalid composition plan at ${path}: ${message}`);
}

function object(value: unknown, path: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(path, "expected an object");
  }
  return value as JsonObject;
}

function exactKeys(value: JsonObject, allowed: readonly string[], path: string): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).filter((key) => !allowedSet.has(key));
  if (unknown.length > 0) {
    fail(path, `unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
  }
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) fail(path, "expected a non-empty string");
  return value;
}

function safeText(value: unknown, path: string, maxLength = 253): string {
  const parsed = string(value, path);
  const hasControlCharacter = [...parsed].some((character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
  if (parsed.length > maxLength || hasControlCharacter || parsed.startsWith("-")) {
    fail(path, `expected at most ${maxLength} printable characters and no leading "-"`);
  }
  return parsed;
}

function literal<const T extends string | boolean>(value: unknown, expected: T, path: string): T {
  if (value !== expected) fail(path, `expected ${JSON.stringify(expected)}`);
  return expected;
}

function oneOf<const T extends readonly string[]>(
  value: unknown,
  expected: T,
  path: string,
): T[number] {
  if (typeof value !== "string" || !expected.includes(value)) {
    fail(path, `expected one of ${expected.map((item) => JSON.stringify(item)).join(", ")}`);
  }
  return value as T[number];
}

function integer(value: unknown, path: string, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    fail(path, `expected an integer from ${minimum} to ${maximum}`);
  }
  return value as number;
}

function array<T>(
  value: unknown,
  path: string,
  parse: (entry: unknown, entryPath: string) => T,
  maximum = 256,
): T[] {
  if (!Array.isArray(value)) fail(path, "expected an array");
  if (value.length > maximum) fail(path, `expected at most ${maximum} entries`);
  return value.map((entry, index) => parse(entry, `${path}[${index}]`));
}

function validated(value: unknown, path: string, check: (candidate: string) => void): string {
  const parsed = string(value, path);
  try {
    check(parsed);
  } catch (error) {
    fail(path, error instanceof Error ? error.message : String(error));
  }
  return parsed;
}

function assertSafeApiVersion(apiVersion: string): void {
  const parts = apiVersion.split("/");
  if (parts.length === 2) {
    assertSafeKubernetesObjectName(parts[0], "Kubernetes API group");
  } else if (parts.length !== 1) {
    throw new Error("invalid Kubernetes apiVersion");
  }
  if (!KUBERNETES_VERSION_RE.test(parts.at(-1)!)) {
    throw new Error("invalid Kubernetes apiVersion");
  }
}

function optionalString(
  value: JsonObject,
  key: string,
  path: string,
  check?: (candidate: string) => void,
): string | undefined {
  if (!Object.hasOwn(value, key)) return undefined;
  return check
    ? validated(value[key], `${path}.${key}`, check)
    : safeText(value[key], `${path}.${key}`);
}

function parseGcpLocation(value: unknown, path: string): GcpLocation {
  const parsed = object(value, path);
  exactKeys(parsed, ["kind", "name"], path);
  const kind = oneOf(parsed.kind, ["region", "zone"] as const, `${path}.kind`);
  return {
    kind,
    name: validated(parsed.name, `${path}.name`, assertSafeRegion),
  };
}

function parseClusterIdentity(value: unknown, path: string): ClusterIdentity {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "gke-resource": {
      exactKeys(
        parsed,
        ["kind", "projectId", "clusterName", "location", "expectedKubeSystemUid"],
        path,
      );
      const expectedKubeSystemUid = optionalString(parsed, "expectedKubeSystemUid", path);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        clusterName: validated(parsed.clusterName, `${path}.clusterName`, assertSafeGkeClusterName),
        location: parseGcpLocation(parsed.location, `${path}.location`),
        ...(expectedKubeSystemUid ? { expectedKubeSystemUid } : {}),
      };
    }
    case "kubernetes-namespace-uid":
      exactKeys(parsed, ["kind", "namespace", "uid"], path);
      return {
        kind,
        namespace: literal(parsed.namespace, "kube-system", `${path}.namespace`),
        uid: safeText(parsed.uid, `${path}.uid`, 128),
      };
    case "unverified":
      exactKeys(parsed, ["kind", "requireExplicitConfirmation"], path);
      return {
        kind,
        requireExplicitConfirmation: literal(
          parsed.requireExplicitConfirmation,
          true,
          `${path}.requireExplicitConfirmation`,
        ),
      };
    default:
      fail(`${path}.kind`, `unknown cluster identity operation ${JSON.stringify(kind)}`);
  }
}

function parseClusterAccess(value: unknown, path: string): ClusterAccess {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "kubeconfig-context":
      exactKeys(parsed, ["kind", "context"], path);
      return { kind, context: safeText(parsed.context, `${path}.context`) };
    case "kubeconfig-current-context":
      exactKeys(parsed, ["kind", "requireExplicitConfirmation"], path);
      return {
        kind,
        requireExplicitConfirmation: literal(
          parsed.requireExplicitConfirmation,
          true,
          `${path}.requireExplicitConfirmation`,
        ),
      };
    case "gke-get-credentials":
      exactKeys(parsed, ["kind", "projectId", "clusterName", "location"], path);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        clusterName: validated(parsed.clusterName, `${path}.clusterName`, assertSafeGkeClusterName),
        location: parseGcpLocation(parsed.location, `${path}.location`),
      };
    default:
      fail(`${path}.kind`, `unknown cluster access operation ${JSON.stringify(kind)}`);
  }
}

function parseRegistryAuthentication(value: unknown, path: string): RegistryAuthentication {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "ambient-credentials":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "gcloud-docker-helper":
      exactKeys(parsed, ["kind", "registryHost"], path);
      return {
        kind,
        registryHost: validated(
          parsed.registryHost,
          `${path}.registryHost`,
          assertSafeRegistryHost,
        ),
      };
    default:
      fail(`${path}.kind`, `unknown registry authentication operation ${JSON.stringify(kind)}`);
  }
}

function parseRegistryDigestLookup(value: unknown, path: string): RegistryDigestLookup {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "oci-distribution":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "gcp-artifact-registry":
      exactKeys(parsed, ["kind", "projectId"], path);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
      };
    default:
      fail(`${path}.kind`, `unknown registry digest operation ${JSON.stringify(kind)}`);
  }
}

function parseRegistry(
  value: unknown,
  path: string,
  allowUnconfiguredRegistry: boolean,
): RegistryPlan {
  const parsed = object(value, path);
  exactKeys(parsed, ["repository", "authentication", "digestLookup"], path);
  const repository =
    allowUnconfiguredRegistry && parsed.repository === UNCONFIGURED_IMAGE_REGISTRY
      ? UNCONFIGURED_IMAGE_REGISTRY
      : parsed.repository === UNCONFIGURED_IMAGE_REGISTRY
        ? fail(
            `${path}.repository`,
            `image registry is unconfigured (${JSON.stringify(UNCONFIGURED_IMAGE_REGISTRY)}). ` +
              `Set containerRegistry in .k8s-adapter/infrastructure.json or export IMAGE_REGISTRY ` +
              `and rebuild before deploying or emitting.`,
          )
        : validated(parsed.repository, `${path}.repository`, assertSafeImageRegistry);
  return {
    repository,
    authentication: parseRegistryAuthentication(parsed.authentication, `${path}.authentication`),
    digestLookup: parseRegistryDigestLookup(parsed.digestLookup, `${path}.digestLookup`),
  };
}

function parseNetworkSource(value: unknown, path: string): NetworkCidrSource {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "not-required":
    case "kubernetes-node-pod-cidrs":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "static": {
      exactKeys(parsed, ["kind", "cidrs"], path);
      const cidrs = array(parsed.cidrs, `${path}.cidrs`, (entry, entryPath) => {
        const cidr = string(entry, entryPath);
        try {
          assertSafeCidr(cidr, entryPath);
        } catch {
          fail(entryPath, "expected an IPv4 or IPv6 CIDR");
        }
        return cidr;
      });
      if (cidrs.length === 0) fail(`${path}.cidrs`, "expected at least one CIDR");
      if (new Set(cidrs).size !== cidrs.length) fail(`${path}.cidrs`, "duplicate CIDR");
      return { kind, cidrs };
    }
    case "kubernetes-node-addresses": {
      exactKeys(parsed, ["kind", "addressTypes"], path);
      if (!Array.isArray(parsed.addressTypes) || parsed.addressTypes.length !== 1) {
        fail(`${path}.addressTypes`, 'expected ["InternalIP"]');
      }
      const addressType = literal(parsed.addressTypes[0], "InternalIP", `${path}.addressTypes[0]`);
      return { kind, addressTypes: [addressType] };
    }
    case "gke-pod-range":
    case "gke-node-subnet":
      exactKeys(parsed, ["kind", "projectId", "clusterName", "location"], path);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        clusterName: validated(parsed.clusterName, `${path}.clusterName`, assertSafeGkeClusterName),
        location: parseGcpLocation(parsed.location, `${path}.location`),
      };
    default:
      fail(`${path}.kind`, `unknown network source operation ${JSON.stringify(kind)}`);
  }
}

function parseNetwork(value: unknown, path: string): NetworkPlan {
  const parsed = object(value, path);
  exactKeys(parsed, ["podCidrs", "nodeCidrs", "missingSourcePolicy"], path);
  return {
    podCidrs: parseNetworkSource(parsed.podCidrs, `${path}.podCidrs`),
    nodeCidrs: parseNetworkSource(parsed.nodeCidrs, `${path}.nodeCidrs`),
    missingSourcePolicy: literal(parsed.missingSourcePolicy, "fail", `${path}.missingSourcePolicy`),
  };
}

function parseCache(value: unknown, path: string): CacheProvisioning {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "none":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "external":
      exactKeys(parsed, ["kind", "lifecycle"], path);
      return {
        kind,
        lifecycle: literal(parsed.lifecycle, "operator-managed", `${path}.lifecycle`),
      };
    case "gcp-memorystore": {
      exactKeys(
        parsed,
        ["kind", "projectId", "region", "name", "network", "sizeGb", "tier", "security"],
        path,
      );
      const security = object(parsed.security, `${path}.security`);
      exactKeys(security, ["kind"], `${path}.security`);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        region: validated(parsed.region, `${path}.region`, assertSafeRegion),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(name, "Memorystore instance name"),
        ),
        network: validated(parsed.network, `${path}.network`, assertSafeVpcNetwork),
        sizeGb: integer(parsed.sizeGb, `${path}.sizeGb`, 1, 300),
        tier: oneOf(parsed.tier, ["BASIC", "STANDARD_HA"] as const, `${path}.tier`),
        security: {
          kind: oneOf(
            security.kind,
            ["auth-tls-required", "legacy-plaintext-explicit-opt-out"] as const,
            `${path}.security.kind`,
          ),
        },
      };
    }
    default:
      fail(`${path}.kind`, `unknown cache operation ${JSON.stringify(kind)}`);
  }
}

function parseCdn(value: unknown, path: string): CdnInvalidation {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "none":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "external":
      exactKeys(parsed, ["kind", "lifecycle"], path);
      return {
        kind,
        lifecycle: literal(parsed.lifecycle, "operator-managed", `${path}.lifecycle`),
      };
    case "gcp-cloud-cdn":
      exactKeys(
        parsed,
        ["kind", "projectId", "addressName", "invalidation", "failurePolicy"],
        path,
      );
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        addressName: validated(parsed.addressName, `${path}.addressName`, (name) =>
          assertSafeGcpResourceName(name, "global address name"),
        ),
        invalidation: literal(
          parsed.invalidation,
          "recorded-cache-tag-or-full-path",
          `${path}.invalidation`,
        ),
        failurePolicy: literal(parsed.failurePolicy, "warn", `${path}.failurePolicy`),
      };
    default:
      fail(`${path}.kind`, `unknown CDN operation ${JSON.stringify(kind)}`);
  }
}

function parseKubernetesObjectRef(value: unknown, path: string): KubernetesObjectRef {
  const parsed = object(value, path);
  exactKeys(parsed, ["apiVersion", "resource", "name", "namespace"], path);
  const apiVersion = validated(parsed.apiVersion, `${path}.apiVersion`, assertSafeApiVersion);
  const resource = string(parsed.resource, `${path}.resource`);
  if (!RESOURCE_RE.test(resource)) fail(`${path}.resource`, "invalid Kubernetes resource name");
  const name = validated(parsed.name, `${path}.name`, (candidate) => {
    if (apiVersion === "v1" && resource === "services") assertSafeServiceName(candidate);
    else if (apiVersion === "v1" && resource === "namespaces") assertSafeNamespace(candidate);
    else assertSafeKubernetesObjectName(candidate);
  });
  const namespace = optionalString(parsed, "namespace", path, assertSafeNamespace);
  return { apiVersion, resource, name, ...(namespace ? { namespace } : {}) };
}

function parseKubernetesServiceRef(value: unknown, path: string): KubernetesServiceRef {
  const parsed = object(value, path);
  exactKeys(parsed, ["name", "namespace", "port"], path);
  return {
    name: validated(parsed.name, `${path}.name`, assertSafeServiceName),
    namespace: validated(parsed.namespace, `${path}.namespace`, assertSafeNamespace),
    port: integer(parsed.port, `${path}.port`, 1, 65_535),
  };
}

function parseConditionLocation(
  value: unknown,
  path: string,
): Extract<RoutingReadiness, { kind: "kubernetes-condition" }>["conditionsAt"] {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "object":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "parents": {
      exactKeys(parsed, ["kind", "controllerName", "minimumCount"], path);
      const controllerName = optionalString(parsed, "controllerName", path);
      const minimumCount =
        parsed.minimumCount === undefined
          ? undefined
          : integer(parsed.minimumCount, `${path}.minimumCount`, 1, 64);
      return {
        kind,
        ...(controllerName ? { controllerName } : {}),
        ...(minimumCount !== undefined ? { minimumCount } : {}),
      };
    }
    case "ancestors":
      exactKeys(parsed, ["kind", "controllerName"], path);
      return { kind, controllerName: safeText(parsed.controllerName, `${path}.controllerName`) };
    default:
      fail(`${path}.kind`, `unknown condition location ${JSON.stringify(kind)}`);
  }
}

function parseRoutingReadiness(value: unknown, path: string): RoutingReadiness {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "kubernetes-condition": {
      exactKeys(parsed, ["kind", "object", "conditionsAt", "condition", "timeoutSeconds"], path);
      const condition = object(parsed.condition, `${path}.condition`);
      exactKeys(condition, ["type", "status", "observedGeneration"], `${path}.condition`);
      return {
        kind,
        object: parseKubernetesObjectRef(parsed.object, `${path}.object`),
        conditionsAt: parseConditionLocation(parsed.conditionsAt, `${path}.conditionsAt`),
        condition: {
          type: safeText(condition.type, `${path}.condition.type`, 63),
          status: literal(condition.status, "True", `${path}.condition.status`),
          observedGeneration: literal(
            condition.observedGeneration,
            "must-equal-metadata-generation",
            `${path}.condition.observedGeneration`,
          ),
        },
        timeoutSeconds: integer(parsed.timeoutSeconds, `${path}.timeoutSeconds`, 1, 3600),
      };
    }
    case "kubernetes-job-complete":
    case "kubernetes-deployment-available":
      exactKeys(parsed, ["kind", "object", "timeoutSeconds"], path);
      return {
        kind,
        object: parseKubernetesObjectRef(parsed.object, `${path}.object`),
        timeoutSeconds: integer(parsed.timeoutSeconds, `${path}.timeoutSeconds`, 1, 3600),
      };
    case "kubernetes-service-endpoints":
      exactKeys(parsed, ["kind", "service", "minimumReady"], path);
      return {
        kind,
        service: parseKubernetesServiceRef(parsed.service, `${path}.service`),
        minimumReady: integer(parsed.minimumReady, `${path}.minimumReady`, 1, 10_000),
      };
    case "gcp-traffic-extension":
      exactKeys(
        parsed,
        ["kind", "projectId", "extensionName", "addressName", "requireEveryForwardingRule"],
        path,
      );
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        extensionName: validated(parsed.extensionName, `${path}.extensionName`, (name) =>
          assertSafeGcpResourceName(name, "traffic extension name"),
        ),
        addressName: validated(parsed.addressName, `${path}.addressName`, (name) =>
          assertSafeGcpResourceName(name, "global address name"),
        ),
        requireEveryForwardingRule: literal(
          parsed.requireEveryForwardingRule,
          true,
          `${path}.requireEveryForwardingRule`,
        ),
      };
    default:
      fail(`${path}.kind`, `unknown routing readiness operation ${JSON.stringify(kind)}`);
  }
}

function parseRoutingRegistration(value: unknown, path: string): RoutingRegistration {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "none":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "gcp-traffic-extension-v1":
      exactKeys(parsed, ["kind", "projectId", "extensionName", "addressName"], path);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        extensionName: validated(parsed.extensionName, `${path}.extensionName`, (name) =>
          assertSafeGcpResourceName(name, "traffic extension name"),
        ),
        addressName: validated(parsed.addressName, `${path}.addressName`, (name) =>
          assertSafeGcpResourceName(name, "global address name"),
        ),
      };
    default:
      fail(`${path}.kind`, `unknown routing registration operation ${JSON.stringify(kind)}`);
  }
}

function parseRouting(value: unknown, path: string): RoutingPlan {
  const parsed = object(value, path);
  exactKeys(parsed, ["protocol", "failurePolicy", "registration", "dataplane"], path);
  const protocol = oneOf(
    parsed.protocol,
    ["pool-local-v1", "envoy-ext-proc-v3"] as const,
    `${path}.protocol`,
  );
  const dataplane = object(parsed.dataplane, `${path}.dataplane`);
  const kind = string(dataplane.kind, `${path}.dataplane.kind`);
  const readiness = (raw: unknown) =>
    array(raw, `${path}.dataplane.readiness`, parseRoutingReadiness, 64);
  const registration = Object.hasOwn(parsed, "registration")
    ? parseRoutingRegistration(parsed.registration, `${path}.registration`)
    : undefined;
  if (protocol === "pool-local-v1") {
    if (registration && registration.kind !== "none") {
      fail(`${path}.registration`, "pool-local-v1 cannot register an external routing tier");
    }
    if (kind !== "portable-http-origin") {
      fail(`${path}.dataplane.kind`, 'pool-local-v1 requires "portable-http-origin"');
    }
    exactKeys(dataplane, ["kind", "service", "targetPool", "readiness"], `${path}.dataplane`);
    return {
      protocol,
      failurePolicy: literal(parsed.failurePolicy, "closed", `${path}.failurePolicy`),
      ...(registration ? { registration } : {}),
      dataplane: {
        kind,
        service: parseKubernetesServiceRef(dataplane.service, `${path}.dataplane.service`),
        targetPool: validated(
          dataplane.targetPool,
          `${path}.dataplane.targetPool`,
          assertSafePoolName,
        ),
        readiness: readiness(dataplane.readiness),
      },
    };
  }
  let parsedDataplane: RoutingPlan["dataplane"];
  switch (kind) {
    case "external-ext-proc":
      exactKeys(dataplane, ["kind", "transport", "readiness"], `${path}.dataplane`);
      parsedDataplane = {
        kind,
        transport: oneOf(
          dataplane.transport,
          ["tls", "h2c"] as const,
          `${path}.dataplane.transport`,
        ),
        readiness: readiness(dataplane.readiness),
      };
      break;
    case "adapter-owned-envoy-proxy":
      exactKeys(dataplane, ["kind", "service", "readiness"], `${path}.dataplane`);
      parsedDataplane = {
        kind,
        service: parseKubernetesServiceRef(dataplane.service, `${path}.dataplane.service`),
        readiness: readiness(dataplane.readiness),
      };
      break;
    default:
      fail(`${path}.dataplane.kind`, `unknown routing dataplane operation ${JSON.stringify(kind)}`);
  }
  if (
    registration?.kind === "gcp-traffic-extension-v1" &&
    (parsedDataplane.kind !== "external-ext-proc" || parsedDataplane.transport !== "tls")
  ) {
    fail(
      `${path}.registration`,
      "gcp-traffic-extension-v1 requires an external-ext-proc dataplane with tls transport",
    );
  }
  return {
    protocol,
    failurePolicy: oneOf(
      parsed.failurePolicy,
      ["open", "closed"] as const,
      `${path}.failurePolicy`,
    ),
    ...(registration ? { registration } : {}),
    dataplane: parsedDataplane,
  };
}

function parseKubernetesOwnedObject(value: unknown, path: string): KubernetesOwnedObject {
  const parsed = object(value, path);
  exactKeys(parsed, ["ref", "lifecycle", "ownership"], path);
  const ownership = object(parsed.ownership, `${path}.ownership`);
  exactKeys(ownership, ["releaseLabel", "helmRelease"], `${path}.ownership`);
  const releaseLabel = object(ownership.releaseLabel, `${path}.ownership.releaseLabel`);
  exactKeys(releaseLabel, ["key", "value"], `${path}.ownership.releaseLabel`);
  const helmRelease = Object.hasOwn(ownership, "helmRelease")
    ? object(ownership.helmRelease, `${path}.ownership.helmRelease`)
    : undefined;
  if (helmRelease) {
    exactKeys(helmRelease, ["name", "namespace"], `${path}.ownership.helmRelease`);
  }
  return {
    ref: parseKubernetesObjectRef(parsed.ref, `${path}.ref`),
    lifecycle: oneOf(
      parsed.lifecycle,
      ["helm", "retain-with-build", "retain-with-pool"] as const,
      `${path}.lifecycle`,
    ),
    ownership: {
      releaseLabel: {
        key: literal(
          releaseLabel.key,
          "adapter-k8s.dev/release",
          `${path}.ownership.releaseLabel.key`,
        ),
        value: validated(
          releaseLabel.value,
          `${path}.ownership.releaseLabel.value`,
          assertSafeReleaseName,
        ),
      },
      ...(helmRelease
        ? {
            helmRelease: {
              name: validated(
                helmRelease.name,
                `${path}.ownership.helmRelease.name`,
                assertSafeReleaseName,
              ),
              namespace: validated(
                helmRelease.namespace,
                `${path}.ownership.helmRelease.namespace`,
                assertSafeNamespace,
              ),
            },
          }
        : {}),
    },
  };
}

function parseExternalCleanup(value: unknown, path: string): ExternalCleanupOperation {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  const projectId = () => validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId);
  switch (kind) {
    case "gcp-storage-bucket":
      exactKeys(parsed, ["kind", "projectId", "bucket"], path);
      return {
        kind,
        projectId: projectId(),
        bucket: validated(parsed.bucket, `${path}.bucket`, assertSafeBucketName),
      };
    case "gcp-service-account": {
      exactKeys(parsed, ["kind", "projectId", "email"], path);
      const email = string(parsed.email, `${path}.email`);
      if (!SERVICE_ACCOUNT_EMAIL_RE.test(email)) {
        fail(`${path}.email`, "invalid Google service-account email");
      }
      return { kind, projectId: projectId(), email };
    }
    case "gcp-memorystore":
      exactKeys(parsed, ["kind", "projectId", "region", "name"], path);
      return {
        kind,
        projectId: projectId(),
        region: validated(parsed.region, `${path}.region`, assertSafeRegion),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(name, "Memorystore instance name"),
        ),
      };
    case "gcp-traffic-extension":
      exactKeys(parsed, ["kind", "projectId", "name", "location"], path);
      return {
        kind,
        projectId: projectId(),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(name, "traffic extension name"),
        ),
        location: literal(parsed.location, "global", `${path}.location`),
      };
    case "gcp-backend-service":
    case "gcp-health-check":
      exactKeys(parsed, ["kind", "projectId", "name", "scope"], path);
      return {
        kind,
        projectId: projectId(),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(
            name,
            kind === "gcp-backend-service" ? "backend service name" : "health check name",
          ),
        ),
        scope: literal(parsed.scope, "global", `${path}.scope`),
      };
    case "gcp-global-address":
      exactKeys(parsed, ["kind", "projectId", "name"], path);
      return {
        kind,
        projectId: projectId(),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(name, "global address name"),
        ),
      };
    case "gcp-custom-iam-role":
      exactKeys(parsed, ["kind", "projectId", "roleId"], path);
      return {
        kind,
        projectId: projectId(),
        roleId: validated(parsed.roleId, `${path}.roleId`, assertSafeCustomIamRoleId),
      };
    default:
      fail(`${path}.kind`, `unknown cleanup operation ${JSON.stringify(kind)}`);
  }
}

function parseRetainedExternal(value: unknown, path: string): RetainedExternalResource {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "gke-cluster":
      exactKeys(parsed, ["kind", "projectId", "clusterName", "location"], path);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        clusterName: validated(parsed.clusterName, `${path}.clusterName`, assertSafeGkeClusterName),
        location: parseGcpLocation(parsed.location, `${path}.location`),
      };
    case "gcp-artifact-registry":
      exactKeys(parsed, ["kind", "projectId", "region", "repository"], path);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        region: validated(parsed.region, `${path}.region`, assertSafeRegion),
        repository: validated(parsed.repository, `${path}.repository`, (repo) =>
          assertSafeGcpResourceName(repo, "Artifact Registry repository name"),
        ),
      };
    case "gcp-certificate-manager":
      exactKeys(parsed, ["kind", "projectId", "releasePrefix"], path);
      return {
        kind,
        projectId: validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId),
        releasePrefix: validated(
          parsed.releasePrefix,
          `${path}.releasePrefix`,
          assertSafeReleaseName,
        ),
      };
    default:
      fail(`${path}.kind`, `unknown retained-resource operation ${JSON.stringify(kind)}`);
  }
}

function parseCleanup(value: unknown, path: string): CleanupPlan {
  const parsed = object(value, path);
  exactKeys(parsed, ["kubernetes", "external", "retained"], path);
  const kubernetes = object(parsed.kubernetes, `${path}.kubernetes`);
  exactKeys(kubernetes, ["strategy", "contributedObjects"], `${path}.kubernetes`);
  return {
    kubernetes: {
      strategy: literal(kubernetes.strategy, "adapter-release-v1", `${path}.kubernetes.strategy`),
      contributedObjects: array(
        kubernetes.contributedObjects,
        `${path}.kubernetes.contributedObjects`,
        parseKubernetesOwnedObject,
      ),
    },
    external: array(parsed.external, `${path}.external`, parseExternalCleanup),
    retained: array(parsed.retained, `${path}.retained`, parseRetainedExternal),
  };
}

function parseDiagnostic(value: unknown, path: string): DiagnosticSource {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  const projectId = () => validated(parsed.projectId, `${path}.projectId`, assertSafeProjectId);
  switch (kind) {
    case "kubernetes-condition": {
      exactKeys(parsed, ["kind", "check", "label"], path);
      const check = parseRoutingReadiness(parsed.check, `${path}.check`);
      if (check.kind !== "kubernetes-condition") {
        fail(`${path}.check.kind`, 'expected "kubernetes-condition"');
      }
      return { kind, check, label: safeText(parsed.label, `${path}.label`, 120) };
    }
    case "kubernetes-gateway-address":
      exactKeys(parsed, ["kind", "gateway"], path);
      return { kind, gateway: parseKubernetesObjectRef(parsed.gateway, `${path}.gateway`) };
    case "gcp-auth":
      exactKeys(parsed, ["kind", "projectId"], path);
      return { kind, projectId: projectId() };
    case "gcp-global-address":
      exactKeys(parsed, ["kind", "projectId", "name"], path);
      return {
        kind,
        projectId: projectId(),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(name, "global address name"),
        ),
      };
    case "gcp-storage-bucket":
      exactKeys(parsed, ["kind", "projectId", "bucket"], path);
      return {
        kind,
        projectId: projectId(),
        bucket: validated(parsed.bucket, `${path}.bucket`, assertSafeBucketName),
      };
    case "gcp-artifact-registry":
      exactKeys(parsed, ["kind", "projectId", "region", "repository"], path);
      return {
        kind,
        projectId: projectId(),
        region: validated(parsed.region, `${path}.region`, assertSafeRegion),
        repository: validated(parsed.repository, `${path}.repository`, (repo) =>
          assertSafeGcpResourceName(repo, "Artifact Registry repository name"),
        ),
      };
    case "gcp-backend-health":
      exactKeys(parsed, ["kind", "projectId", "releasePrefix"], path);
      return {
        kind,
        projectId: projectId(),
        releasePrefix: validated(
          parsed.releasePrefix,
          `${path}.releasePrefix`,
          assertSafeReleaseName,
        ),
      };
    case "gcp-traffic-extension":
      exactKeys(parsed, ["kind", "projectId", "extensionName", "addressName"], path);
      return {
        kind,
        projectId: projectId(),
        extensionName: validated(parsed.extensionName, `${path}.extensionName`, (name) =>
          assertSafeGcpResourceName(name, "traffic extension name"),
        ),
        addressName: validated(parsed.addressName, `${path}.addressName`, (name) =>
          assertSafeGcpResourceName(name, "global address name"),
        ),
      };
    case "gcp-backend-service-shape":
      exactKeys(
        parsed,
        ["kind", "projectId", "name", "loadBalancingScheme", "requireBackend"],
        path,
      );
      return {
        kind,
        projectId: projectId(),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(name, "backend service name"),
        ),
        loadBalancingScheme: literal(
          parsed.loadBalancingScheme,
          "EXTERNAL_MANAGED",
          `${path}.loadBalancingScheme`,
        ),
        requireBackend: literal(parsed.requireBackend, true, `${path}.requireBackend`),
      };
    case "gcp-health-check-shape":
      exactKeys(parsed, ["kind", "projectId", "name", "expectedType"], path);
      return {
        kind,
        projectId: projectId(),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(name, "health check name"),
        ),
        expectedType: oneOf(parsed.expectedType, ["TCP", "HTTP"] as const, `${path}.expectedType`),
      };
    case "gcp-certificate":
      exactKeys(parsed, ["kind", "projectId", "name"], path);
      return {
        kind,
        projectId: projectId(),
        name: validated(parsed.name, `${path}.name`, (name) =>
          assertSafeGcpResourceName(name, "certificate name"),
        ),
      };
    default:
      fail(`${path}.kind`, `unknown diagnostic operation ${JSON.stringify(kind)}`);
  }
}

function parseLog(value: unknown, path: string): LogSource {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  if (kind !== "kubernetes-pods") {
    fail(`${path}.kind`, `unknown log operation ${JSON.stringify(kind)}`);
  }
  exactKeys(parsed, ["kind", "namespace", "selector", "containers"], path);
  const selector = object(parsed.selector, `${path}.selector`);
  exactKeys(selector, ["releaseName"], `${path}.selector`);
  return {
    kind,
    namespace: validated(parsed.namespace, `${path}.namespace`, assertSafeNamespace),
    selector: {
      releaseName: validated(
        selector.releaseName,
        `${path}.selector.releaseName`,
        assertSafeReleaseName,
      ),
    },
    containers: literal(parsed.containers, "all", `${path}.containers`),
  };
}

function parseKubernetesRequirement(value: unknown, path: string): KubernetesApiRequirement {
  const parsed = object(value, path);
  exactKeys(parsed, ["apiVersion", "resource", "optional"], path);
  const apiVersion = validated(parsed.apiVersion, `${path}.apiVersion`, assertSafeApiVersion);
  const resource = string(parsed.resource, `${path}.resource`);
  if (!RESOURCE_RE.test(resource)) fail(`${path}.resource`, "invalid Kubernetes resource name");
  if (typeof parsed.optional !== "boolean") fail(`${path}.optional`, "expected a boolean");
  return { apiVersion, resource, optional: parsed.optional };
}

function parseKubernetesJson(value: unknown, path: string, depth = 0): KubernetesJsonValue {
  if (depth > 64) fail(path, "exceeded maximum Kubernetes object depth of 64");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(path, "expected a finite JSON number");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 1024) fail(path, "expected at most 1024 array entries");
    return value.map((entry, index) => parseKubernetesJson(entry, `${path}[${index}]`, depth + 1));
  }
  const parsed = object(value, path);
  const result: Record<string, KubernetesJsonValue> = {};
  for (const [entryKey, entry] of Object.entries(parsed)) {
    if (FORBIDDEN_JSON_KEYS.has(entryKey)) {
      fail(`${path}.${entryKey}`, `forbidden property name ${JSON.stringify(entryKey)}`);
    }
    result[entryKey] = parseKubernetesJson(entry, `${path}.${entryKey}`, depth + 1);
  }
  return result;
}

function parseKubernetesMetadataMap(
  value: unknown,
  path: string,
  kind: "labels" | "annotations",
): Record<string, string> {
  const parsed = object(value, path);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    try {
      assertSafeAnnotationName(key);
    } catch (error) {
      fail(`${path}.${key}`, error instanceof Error ? error.message : String(error));
    }
    if (typeof entry !== "string") {
      fail(`${path}.${key}`, "expected a string value");
    }
    if (
      kind === "labels" &&
      (entry.length > 63 ||
        (entry.length > 0 && !/^[A-Za-z0-9](?:[-A-Za-z0-9_.]*[A-Za-z0-9])?$/.test(entry)))
    ) {
      fail(`${path}.${key}`, "expected a Kubernetes label value");
    }
    if (
      kind === "annotations" &&
      (entry.length > 4096 ||
        [...entry].some((character) => {
          const codePoint = character.codePointAt(0)!;
          return codePoint <= 0x1f || codePoint === 0x7f;
        }))
    ) {
      fail(`${path}.${key}`, "expected at most 4096 printable characters");
    }
    result[key] = entry;
  }
  return result;
}

function telemetryId(value: unknown, path: string): string {
  const parsed = safeText(value, path, 127);
  if (!TELEMETRY_ID_RE.test(parsed)) {
    fail(path, `expected a lowercase dotted identifier matching ${TELEMETRY_ID_RE}`);
  }
  return parsed;
}

function parseTelemetryActivation(value: unknown, path: string): TelemetryActivation {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "app-instrumentation-hook":
    case "managed":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "otel-operator":
      exactKeys(parsed, ["kind", "instrumentation"], path);
      return {
        kind,
        instrumentation: parseKubernetesObjectRef(
          parsed.instrumentation,
          `${path}.instrumentation`,
        ),
      };
    case "external-precondition":
      exactKeys(parsed, ["kind", "description"], path);
      return { kind, description: safeText(parsed.description, `${path}.description`, 512) };
    default:
      fail(`${path}.kind`, `unknown telemetry activation ${JSON.stringify(kind)}`);
  }
}

function parseTelemetrySignal(value: unknown, path: string): TelemetrySignal {
  const parsed = object(value, path);
  const kind = oneOf(parsed.kind, ["span", "metric", "log"] as const, `${path}.kind`);
  if (kind === "metric") {
    exactKeys(parsed, ["kind", "name", "instrument", "unit"], path);
    const name = safeText(parsed.name, `${path}.name`, 255);
    if (!OTEL_METRIC_NAME_RE.test(name)) {
      fail(`${path}.name`, "invalid OpenTelemetry metric name");
    }
    const unit = parsed.unit === undefined ? undefined : safeText(parsed.unit, `${path}.unit`, 63);
    return {
      kind,
      name,
      instrument: oneOf(
        parsed.instrument,
        ["counter", "histogram", "gauge", "up-down-counter"] as const,
        `${path}.instrument`,
      ),
      ...(unit !== undefined ? { unit } : {}),
    };
  }
  exactKeys(parsed, ["kind", "name"], path);
  return { kind, name: safeText(parsed.name, `${path}.name`, 255) };
}

function parseTelemetryWorkload(value: unknown, path: string): TelemetryWorkload {
  const parsed = object(value, path);
  const kind = string(parsed.kind, `${path}.kind`);
  switch (kind) {
    case "adapter-pool":
      exactKeys(parsed, ["kind", "pool"], path);
      return { kind, pool: validated(parsed.pool, `${path}.pool`, assertSafePoolName) };
    case "adapter-routing-service":
      exactKeys(parsed, ["kind"], path);
      return { kind };
    case "kubernetes-object":
      exactKeys(parsed, ["kind", "object"], path);
      return { kind, object: parseKubernetesObjectRef(parsed.object, `${path}.object`) };
    case "managed-service":
      exactKeys(parsed, ["kind", "name"], path);
      return { kind, name: telemetryId(parsed.name, `${path}.name`) };
    default:
      fail(`${path}.kind`, `unknown telemetry workload ${JSON.stringify(kind)}`);
  }
}

function parseTelemetryAttributes(value: unknown, path: string): Record<string, string> {
  const parsed = object(value, path);
  const entries = Object.entries(parsed);
  if (entries.length > 32) fail(path, "expected at most 32 static attributes");
  const attributes: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!OTEL_ATTRIBUTE_KEY_RE.test(key)) {
      fail(`${path}.${key}`, "invalid OpenTelemetry attribute key");
    }
    attributes[key] = safeText(value, `${path}.${key}`, 256);
  }
  return attributes;
}

function assertUniqueTelemetryEntries(
  entries: readonly string[],
  path: string,
  description: string,
): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry)) fail(path, `duplicate ${description} ${JSON.stringify(entry)}`);
    seen.add(entry);
  }
}

function parseTelemetrySource(value: unknown, path: string): TelemetrySource {
  const parsed = object(value, path);
  exactKeys(
    parsed,
    [
      "id",
      "producer",
      "owner",
      "activation",
      "protocols",
      "propagation",
      "signals",
      "workloads",
      "attributes",
    ],
    path,
  );
  const producer = object(parsed.producer, `${path}.producer`);
  exactKeys(producer, ["kind", "name"], `${path}.producer`);
  const protocols = array(
    parsed.protocols,
    `${path}.protocols`,
    (entry, entryPath) =>
      oneOf(entry, ["otel-api", "otlp", "prometheus", "cloud-managed"] as const, entryPath),
    8,
  );
  const propagation = array(
    parsed.propagation,
    `${path}.propagation`,
    (entry, entryPath) =>
      oneOf(entry, ["tracecontext", "tracestate", "baggage-pass-through"] as const, entryPath),
    8,
  );
  const signals = array(parsed.signals, `${path}.signals`, parseTelemetrySignal, 128);
  const workloads = array(parsed.workloads, `${path}.workloads`, parseTelemetryWorkload, 128);
  if (signals.length === 0 && propagation.length === 0) {
    fail(path, "a telemetry source must declare at least one signal or propagation format");
  }
  if (signals.length > 0 && protocols.length === 0) {
    fail(`${path}.protocols`, "a telemetry source with signals must declare a protocol");
  }
  if (workloads.length === 0) fail(`${path}.workloads`, "expected at least one workload");
  assertUniqueTelemetryEntries(protocols, `${path}.protocols`, "protocol");
  assertUniqueTelemetryEntries(propagation, `${path}.propagation`, "propagation format");
  assertUniqueTelemetryEntries(
    signals.map((signal) => `${signal.kind}:${signal.name}`),
    `${path}.signals`,
    "signal",
  );
  assertUniqueTelemetryEntries(
    workloads.map((workload) => JSON.stringify(workload)),
    `${path}.workloads`,
    "workload",
  );
  return {
    id: telemetryId(parsed.id, `${path}.id`),
    producer: {
      kind: oneOf(
        producer.kind,
        ["adapter-runtime", "data-plane", "ingress-controller", "managed-provider"] as const,
        `${path}.producer.kind`,
      ),
      name: telemetryId(producer.name, `${path}.producer.name`),
    },
    owner: oneOf(
      parsed.owner,
      ["adapter", "application", "operator", "cloud-provider"] as const,
      `${path}.owner`,
    ),
    activation: parseTelemetryActivation(parsed.activation, `${path}.activation`),
    protocols,
    propagation,
    signals,
    workloads,
    attributes: parseTelemetryAttributes(parsed.attributes, `${path}.attributes`),
  };
}

function parseKubernetesManifest(value: unknown, path: string): KubernetesManifest {
  const parsed = object(value, path);
  exactKeys(parsed, ["apiVersion", "kind", "resource", "metadata", "body"], path);
  const apiVersion = validated(parsed.apiVersion, `${path}.apiVersion`, assertSafeApiVersion);
  const kind = safeText(parsed.kind, `${path}.kind`, 63);
  if (!/^[A-Z][A-Za-z0-9]*$/.test(kind)) fail(`${path}.kind`, "invalid Kubernetes kind");
  if (kind === "Secret" || kind === "List" || kind.endsWith("List")) {
    fail(
      `${path}.kind`,
      `build-time resource hooks cannot emit ${kind} objects into composition plans`,
    );
  }
  const resource = string(parsed.resource, `${path}.resource`);
  if (!RESOURCE_RE.test(resource)) fail(`${path}.resource`, "invalid Kubernetes resource name");
  if (resource === "secrets") {
    fail(
      `${path}.resource`,
      "build-time resource hooks cannot emit secrets resources into composition plans",
    );
  }
  const metadata = object(parsed.metadata, `${path}.metadata`);
  exactKeys(metadata, ["name", "namespace", "labels", "annotations"], `${path}.metadata`);
  const name = validated(metadata.name, `${path}.metadata.name`, (candidate) => {
    if (apiVersion === "v1" && (kind === "Service" || resource === "services")) {
      assertSafeServiceName(candidate);
    } else if (apiVersion === "v1" && (kind === "Namespace" || resource === "namespaces")) {
      assertSafeNamespace(candidate);
    } else {
      assertSafeKubernetesObjectName(candidate);
    }
  });
  const namespace = optionalString(metadata, "namespace", `${path}.metadata`, assertSafeNamespace);
  const labels = Object.hasOwn(metadata, "labels")
    ? parseKubernetesMetadataMap(metadata.labels, `${path}.metadata.labels`, "labels")
    : undefined;
  const annotations = Object.hasOwn(metadata, "annotations")
    ? parseKubernetesMetadataMap(
        metadata.annotations,
        `${path}.metadata.annotations`,
        "annotations",
      )
    : undefined;
  const body = Object.hasOwn(parsed, "body")
    ? (parseKubernetesJson(object(parsed.body, `${path}.body`), `${path}.body`) as Record<
        string,
        KubernetesJsonValue
      >)
    : undefined;
  if (
    body &&
    ["apiVersion", "kind", "metadata", "status"].some((key) => Object.hasOwn(body, key))
  ) {
    fail(`${path}.body`, "cannot replace identity fields or declare status");
  }
  // Kubernetes unstructured.IsList() treats any object with a top-level `items` array as a
  // list and Helm/kubectl flattens its elements, bypassing outer kind/namespace/ownership checks.
  if (body && Object.hasOwn(body, "items")) {
    fail(
      `${path}.body`,
      "list-shaped manifest bodies (top-level items) are not allowed in composition plans",
    );
  }
  return {
    apiVersion,
    kind,
    resource,
    metadata: {
      name,
      ...(namespace ? { namespace } : {}),
      ...(labels ? { labels } : {}),
      ...(annotations ? { annotations } : {}),
    },
    ...(body ? { body } : {}),
  };
}

// Bound version length and restrict optional SemVer prerelease/build identifiers to the
// RFC 2.0.0 charset `[0-9A-Za-z.-]+` (no control characters, ANSI escapes, quotes, or
// unbounded suffixes), while accepting vendor tags such as `v1.33.4+k3s1` and `v1.35.1-gke.100`.
const KUBERNETES_SEMVER_RE = /^(?:v)?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(version: string, path: string): [number, number, number] {
  if (version.length > 128) {
    fail(path, "expected a semantic version of at most 128 characters");
  }
  const match = KUBERNETES_SEMVER_RE.exec(version);
  if (!match) fail(path, "expected a semantic version such as 1.33.0");
  const parts: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!parts.every(Number.isSafeInteger)) fail(path, "version components must be safe integers");
  return parts;
}

function compareVersion(a: [number, number, number], b: [number, number, number]): number {
  for (let index = 0; index < 3; index++) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) return difference;
  }
  return 0;
}

export function assertKubernetesMinimumVersion(version: string): void {
  if (
    compareVersion(
      parseVersion(version, "$.requirements.kubernetes.minimumVersion"),
      parseVersion(MINIMUM_KUBERNETES_VERSION, "minimum supported Kubernetes version"),
    ) < 0
  ) {
    fail(
      "$.requirements.kubernetes.minimumVersion",
      `adapter-k8s requires Kubernetes ${MINIMUM_KUBERNETES_VERSION} or newer`,
    );
  }
}

export function assertKubernetesServerVersion(
  actualVersion: string,
  requiredVersion: string = MINIMUM_KUBERNETES_VERSION,
): void {
  assertKubernetesMinimumVersion(requiredVersion);
  if (
    compareVersion(
      parseVersion(actualVersion, "Kubernetes server version"),
      parseVersion(requiredVersion, "required Kubernetes version"),
    ) < 0
  ) {
    throw new Error(
      `Kubernetes server ${actualVersion} is older than the composition plan requirement ${requiredVersion}`,
    );
  }
}

export function parseCompositionPlan(
  value: unknown,
  options?: ParseCompositionPlanOptions,
): CompositionPlan {
  const allowUnconfiguredRegistry = options?.allowUnconfiguredRegistry === true;
  const parsed = object(value, "$");
  exactKeys(
    parsed,
    ["apiVersion", "kind", "metadata", "target", "requirements", "operations"],
    "$",
  );

  const metadata = object(parsed.metadata, "$.metadata");
  exactKeys(metadata, ["releaseName", "namespace", "buildId"], "$.metadata");

  const target = object(parsed.target, "$.target");
  exactKeys(target, ["fingerprint", "identity", "access", "registry"], "$.target");
  const fingerprint = string(target.fingerprint, "$.target.fingerprint");
  if (!DIGEST_RE.test(fingerprint)) {
    fail("$.target.fingerprint", "expected sha256:<64 lowercase hex characters>");
  }

  const requirements = object(parsed.requirements, "$.requirements");
  exactKeys(requirements, ["kubernetes"], "$.requirements");
  const kubernetes = object(requirements.kubernetes, "$.requirements.kubernetes");
  exactKeys(kubernetes, ["minimumVersion", "resources"], "$.requirements.kubernetes");
  const minimumVersion = string(
    kubernetes.minimumVersion,
    "$.requirements.kubernetes.minimumVersion",
  );
  assertKubernetesMinimumVersion(minimumVersion);

  const operations = object(parsed.operations, "$.operations");
  exactKeys(
    operations,
    [
      "resources",
      "network",
      "cache",
      "cdn",
      "routing",
      "cleanup",
      "diagnostics",
      "logs",
      "telemetry",
    ],
    "$.operations",
  );
  const resourceOperations = object(operations.resources, "$.operations.resources");
  exactKeys(resourceOperations, ["objects", "readiness"], "$.operations.resources");

  const releaseName = validated(
    metadata.releaseName,
    "$.metadata.releaseName",
    assertSafeReleaseName,
  );
  const namespace = validated(metadata.namespace, "$.metadata.namespace", assertSafeNamespace);
  const buildId = validated(metadata.buildId, "$.metadata.buildId", assertSafeBuildId);

  const plan: CompositionPlan = {
    apiVersion: literal(parsed.apiVersion, COMPOSITION_PLAN_API_VERSION, "$.apiVersion"),
    kind: literal(parsed.kind, COMPOSITION_PLAN_KIND, "$.kind"),
    metadata: { releaseName, namespace, buildId },
    target: {
      fingerprint: fingerprint as CompositionPlan["target"]["fingerprint"],
      identity: parseClusterIdentity(target.identity, "$.target.identity"),
      access: parseClusterAccess(target.access, "$.target.access"),
      registry: parseRegistry(target.registry, "$.target.registry", allowUnconfiguredRegistry),
    },
    requirements: {
      kubernetes: {
        minimumVersion,
        resources: array(
          kubernetes.resources,
          "$.requirements.kubernetes.resources",
          parseKubernetesRequirement,
        ),
      },
    },
    operations: {
      resources: {
        objects: array(
          resourceOperations.objects,
          "$.operations.resources.objects",
          parseKubernetesManifest,
        ),
        readiness: array(
          resourceOperations.readiness,
          "$.operations.resources.readiness",
          parseRoutingReadiness,
        ),
      },
      network: parseNetwork(operations.network, "$.operations.network"),
      cache: parseCache(operations.cache, "$.operations.cache"),
      cdn: parseCdn(operations.cdn, "$.operations.cdn"),
      routing: parseRouting(operations.routing, "$.operations.routing"),
      cleanup: parseCleanup(operations.cleanup, "$.operations.cleanup"),
      diagnostics: array(operations.diagnostics, "$.operations.diagnostics", parseDiagnostic),
      logs: array(operations.logs, "$.operations.logs", parseLog),
      // telemetry was added without changing the v1alpha1 envelope. Preserve absence when
      // authenticating older plans, because materialising [] would change their signed digest.
      ...(operations.telemetry !== undefined
        ? {
            telemetry: array(
              operations.telemetry,
              "$.operations.telemetry",
              parseTelemetrySource,
              256,
            ),
          }
        : {}),
    },
  };

  assertUniqueTelemetryEntries(
    (plan.operations.telemetry ?? []).map((source) => source.id),
    "$.operations.telemetry",
    "source id",
  );

  for (const [path, candidate] of [
    ["$.operations.logs", plan.operations.logs.map((source) => source.namespace)],
    [
      "$.operations.cleanup.kubernetes.contributedObjects",
      plan.operations.cleanup.kubernetes.contributedObjects
        .map((entry) => entry.ref.namespace)
        .filter((entry): entry is string => entry !== undefined),
    ],
    [
      "$.operations.resources.objects",
      plan.operations.resources.objects
        .map((entry) => entry.metadata.namespace)
        .filter((entry): entry is string => entry !== undefined),
    ],
    [
      "$.operations.resources.readiness",
      plan.operations.resources.readiness.flatMap((entry) =>
        entry.kind === "kubernetes-service-endpoints"
          ? [entry.service.namespace]
          : entry.kind === "gcp-traffic-extension"
            ? []
            : entry.object.namespace
              ? [entry.object.namespace]
              : [],
      ),
    ],
    [
      "$.operations.routing.dataplane.readiness",
      plan.operations.routing.dataplane.readiness.flatMap((entry) =>
        entry.kind === "kubernetes-service-endpoints"
          ? [entry.service.namespace]
          : entry.kind === "gcp-traffic-extension"
            ? []
            : entry.object.namespace
              ? [entry.object.namespace]
              : [],
      ),
    ],
    [
      "$.operations.diagnostics",
      plan.operations.diagnostics.flatMap((entry) => {
        if (entry.kind === "kubernetes-condition") {
          return entry.check.object.namespace ? [entry.check.object.namespace] : [];
        }
        // kubernetes-gateway-address is deliberately EXEMPT from the release-namespace
        // rule: it is a read-only status lookup, and with httpRouteExposure the parent
        // Gateway legitimately lives in another team's namespace (e.g. "network").
        // Every mutating/owned reference above remains pinned to the release namespace.
        return [];
      }),
    ],
  ] as const) {
    const mismatched = candidate.filter((entry) => entry !== namespace);
    if (mismatched.length > 0)
      fail(path, `all release-scoped objects must use namespace ${namespace}`);
  }

  const routingService =
    plan.operations.routing.dataplane.kind === "portable-http-origin" ||
    plan.operations.routing.dataplane.kind === "adapter-owned-envoy-proxy"
      ? plan.operations.routing.dataplane.service
      : null;
  if (routingService && routingService.namespace !== namespace) {
    fail(
      "$.operations.routing.dataplane.service.namespace",
      `all release-scoped objects must use namespace ${namespace}`,
    );
  }

  for (const source of plan.operations.logs) {
    if (source.selector.releaseName !== releaseName) {
      fail("$.operations.logs", `all log selectors must use release ${releaseName}`);
    }
  }
  for (const owned of plan.operations.cleanup.kubernetes.contributedObjects) {
    if (owned.ownership.releaseLabel.value !== releaseName) {
      fail(
        "$.operations.cleanup.kubernetes.contributedObjects",
        `all ownership labels must use release ${releaseName}`,
      );
    }
    if (
      owned.ownership.helmRelease &&
      (owned.ownership.helmRelease.name !== releaseName ||
        owned.ownership.helmRelease.namespace !== namespace)
    ) {
      fail(
        "$.operations.cleanup.kubernetes.contributedObjects",
        `all helmRelease ownership entries must match ${namespace}/${releaseName}`,
      );
    }
  }

  if (
    plan.target.identity.kind === "gke-resource" &&
    plan.target.access.kind === "gke-get-credentials" &&
    (plan.target.identity.projectId !== plan.target.access.projectId ||
      plan.target.identity.clusterName !== plan.target.access.clusterName ||
      plan.target.identity.location.kind !== plan.target.access.location.kind ||
      plan.target.identity.location.name !== plan.target.access.location.name)
  ) {
    fail(
      "$.target",
      "gke-resource identity and gke-get-credentials access must reference the same GKE cluster",
    );
  }

  if (
    plan.target.registry.authentication.kind === "gcloud-docker-helper" &&
    plan.target.registry.repository !== UNCONFIGURED_IMAGE_REGISTRY
  ) {
    const repositoryHost = plan.target.registry.repository.split("/")[0];
    if (plan.target.registry.authentication.registryHost !== repositoryHost) {
      fail(
        "$.target.registry.authentication.registryHost",
        `must match repository host ${JSON.stringify(repositoryHost)}, got ` +
          `${JSON.stringify(plan.target.registry.authentication.registryHost)}`,
      );
    }
  }

  assertGcpTrafficExtensionTopology({
    identity: plan.target.identity,
    routing: plan.operations.routing,
    objects: plan.operations.resources.objects,
    subject: "$.operations.routing",
  });

  return plan;
}
