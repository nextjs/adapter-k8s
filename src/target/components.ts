import { createHash } from "node:crypto";
import { cacheInstanceName } from "../cli/provision-cache.js";
import {
  NATIVE_POOL_ROUTING_ANNOTATION,
  NATIVE_POOL_ROUTING_CANDIDATE,
} from "../emit/native-pool-routing.js";
import type { HostConfig } from "../types.js";
import type {
  KubernetesJsonValue,
  KubernetesManifest,
  KubernetesServiceRef,
  RoutingReadiness,
} from "../composition-plan/types.js";
import {
  defaultGkeClusterName,
  assertSafeHostname,
  assertSafeAnnotationName,
  assertSafeGcpResourceName,
  assertSafeGkeClusterName,
  assertSafeKubernetesObjectName,
  assertSafeNamespace,
  assertSafeProjectId,
  assertSafeRegion,
  assertSafeReleaseName,
  assertSafePoolName,
  assertSafeServiceName,
  assertSafeSecretName,
  routingServiceResourceNames,
  sanitizeK8sName,
  UNCONFIGURED_IMAGE_REGISTRY,
} from "../emit/templates/utils.js";
import type {
  ClusterBuildResult,
  ClusterComponent,
  BackendHealthPolicy,
  DefineTargetOptions,
  ExposureBuildContext,
  ExposureBuildResult,
  ExposureCapability,
  ExposureComponent,
  GkeClusterOptions,
  IngressSourceSet,
  KubernetesClusterOptions,
  KubernetesTargetDefinition,
  ResourceComponent,
  ResourceBuildResult,
  RoutingBuildResult,
  RoutingBuildContext,
  RoutingComponent,
  TargetBuildContext,
} from "./types.js";
import { normalizeIngressSources } from "./ingress-sources.js";

const DEFAULT_NETWORK = {
  podCidrs: { kind: "kubernetes-node-pod-cidrs" as const },
  nodeCidrs: {
    kind: "kubernetes-node-addresses" as const,
    addressTypes: ["InternalIP"] as ["InternalIP"],
  },
  missingSourcePolicy: "fail" as const,
};

// Component names are embedded in `adapter.routing.<name>` telemetry IDs
// (parse.ts TELEMETRY_ID_RE), so disallow trailing and consecutive hyphens.
function safeComponentName(name: string): string {
  if (
    typeof name !== "string" ||
    name.length > 63 ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)
  ) {
    throw new Error(`Invalid target component name ${JSON.stringify(name)}`);
  }
  return name;
}

function copyHosts(hosts: readonly HostConfig[]): HostConfig[] {
  if (hosts.length === 0) throw new Error("An exposure must declare at least one host");
  return hosts.map((host) => {
    assertSafeHostname(host.hostname);
    return { hostname: host.hostname, tls: { ...host.tls } };
  });
}

function validateRequestTimeout(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  // Gateway API Duration format. Compare the full match to reject a trailing newline too.
  const duration = /^(?:[0-9]{1,5}(?:ms|h|m|s)){1,4}$/;
  if (typeof value !== "string" || duration.exec(value)?.[0] !== value) {
    throw new Error(
      `requestTimeout must be a Gateway API duration such as "30s" or "0s", got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function copyIngressSources(sources?: IngressSourceSet): IngressSourceSet {
  return sources ? normalizeIngressSources(sources) : { cidrs: [], podSelectors: [] };
}

function requireExternalIngressSources(
  exposureName: string,
  sources: IngressSourceSet | undefined,
): IngressSourceSet {
  if (sources === undefined) {
    throw new Error(
      `${exposureName} requires explicit ingressSources so strict NetworkPolicy can admit ` +
        `only the selected controller's data-plane traffic`,
    );
  }
  const copied = normalizeIngressSources(sources);
  if (copied.cidrs.length === 0 && copied.podSelectors.length === 0) {
    throw new Error(`${exposureName} ingressSources must admit at least one CIDR or pod selector`);
  }
  return copied;
}

function copyAnnotations(
  annotations: Record<string, string> | undefined,
  field: string,
): Record<string, string> | undefined {
  if (annotations === undefined) return undefined;
  if (!annotations || typeof annotations !== "object" || Array.isArray(annotations)) {
    throw new Error(`${field} must be a string map`);
  }
  return Object.fromEntries(
    Object.entries(annotations).map(([name, value]) => {
      assertSafeAnnotationName(name);
      if (typeof value !== "string") {
        throw new Error(`${field}.${name} must be a string`);
      }
      return [name, value];
    }),
  );
}

function origin(context: TargetBuildContext): {
  kind: "kubernetes-service";
  service: KubernetesServiceRef;
} {
  return {
    kind: "kubernetes-service",
    service: {
      name: sanitizeK8sName(`${context.releaseName}-origin`),
      namespace: context.namespace,
      port: 3000,
    },
  };
}

function gatewayApplicationRules(
  context: ExposureBuildContext,
  requestTimeout?: string,
): KubernetesJsonValue[] {
  assertSafeReleaseName(context.releaseName);
  assertSafeServiceName(context.origin.service.name);
  // HTTPRoute admits at most 16 rules. The origin already targets the default pool;
  // reserve its fallback and use the other slots for foreign pools deterministically.
  // Overflow pools still resolve correctly through the origin's authenticated proxy.
  const pools = context.origin.poolHeaderRouting
    ? [...context.pools]
        .filter((pool) => pool !== context.defaultPool)
        .sort()
        .slice(0, 15)
    : [];
  return [
    ...pools.map((pool) => {
      assertSafePoolName(pool);
      return {
        matches: [
          {
            path: { type: "PathPrefix", value: "/" },
            headers: [{ type: "Exact", name: "x-upstream-pool", value: pool }],
          },
        ],
        ...(requestTimeout !== undefined ? { timeouts: { request: requestTimeout } } : {}),
        backendRefs: [{ name: sanitizeK8sName(`${context.releaseName}-${pool}`), port: 3000 }],
      };
    }),
    {
      matches: [{ path: { type: "PathPrefix", value: "/" } }],
      ...(requestTimeout !== undefined ? { timeouts: { request: requestTimeout } } : {}),
      backendRefs: [{ name: context.origin.service.name, port: context.origin.service.port }],
    },
  ];
}

function gatewayCapability(
  context: RoutingBuildContext,
  routingName: string,
  className: string,
): Extract<ExposureCapability, { kind: "gateway-api" }> {
  const capability = context.exposureCapabilities.find(
    (entry): entry is Extract<ExposureCapability, { kind: "gateway-api" }> =>
      entry.kind === "gateway-api" && entry.className === className,
  );
  if (!capability) {
    throw new Error(
      `Routing component "${routingName}" requires Gateway API class "${className}", ` +
        "but the exposure does not provide it",
    );
  }
  if (capability.applicationRoutes.length === 0) {
    throw new Error(
      `Routing component "${routingName}" requires at least one application HTTPRoute`,
    );
  }
  // Only the HTTPRoute must be namespace-local: Envoy policy targetRefs are
  // LocalPolicyTargetReferences, and the EnvoyExtensionPolicy targets the route.
  // The Gateway may live in another namespace (httpRouteExposure attaching to a
  // shared Gateway) — nothing routing-owned targets the Gateway there; the
  // namespace-local ClientTrafficPolicy is suppressed instead (see envoyNativeRouting).
  for (const route of capability.applicationRoutes) {
    if (route.namespace && route.namespace !== context.namespace) {
      throw new Error(
        `Routing component "${routingName}" cannot target HTTPRoute ` +
          `"${route.namespace}/${route.name}" from namespace "${context.namespace}": ` +
          "Envoy Gateway policy targetRefs are namespace-local",
      );
    }
  }
  return capability;
}

function object(
  apiVersion: string,
  kind: string,
  resource: string,
  name: string,
  namespace: string,
  body: Record<string, KubernetesJsonValue>,
  metadata?: {
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  },
): KubernetesManifest {
  return {
    apiVersion,
    kind,
    resource,
    metadata: {
      name,
      namespace,
      ...(metadata?.labels ? { labels: metadata.labels } : {}),
      ...(metadata?.annotations ? { annotations: metadata.annotations } : {}),
    },
    body,
  };
}

export function kubernetesCluster(options: KubernetesClusterOptions = {}): ClusterComponent {
  return defineClusterComponent({
    name: "kubernetes",
    build(context) {
      return {
        identity: options.identity ?? {
          kind: "unverified",
          requireExplicitConfirmation: true,
        },
        access: options.access ?? {
          kind: "kubeconfig-current-context",
          requireExplicitConfirmation: true,
        },
        registry: {
          repository: context.imageRegistry,
          authentication: options.registry?.authentication ?? { kind: "ambient-credentials" },
          digestLookup: options.registry?.digestLookup ?? { kind: "oci-distribution" },
        },
        network: options.network ?? DEFAULT_NETWORK,
      };
    },
  });
}

const SAFE_SUFFIX_RE = /^[A-Za-z0-9._-]{1,63}$/;
const ARTIFACT_REGISTRY_RE =
  /^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)-docker\.pkg\.dev\/([^/]+)\/([^/]+)(?:\/.*)?$/;

function assertSafePrintableOption(value: unknown, field: string, maxLength = 253): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new Error(`${field} must be a non-empty string of at most ${maxLength} characters`);
  }
  const hasControl = [...value].some((character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
  if (hasControl) {
    throw new Error(`${field} must not contain control characters`);
  }
  return value;
}

function assertSafeNameSuffix(value: unknown, field: string): string {
  if (typeof value !== "string" || !SAFE_SUFFIX_RE.test(value)) {
    throw new Error(
      `${field} must be 1-63 characters matching [A-Za-z0-9._-], got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function gkeCluster(options: GkeClusterOptions = {}): ClusterComponent {
  if (options.projectId !== undefined) assertSafeProjectId(options.projectId);
  if (options.region !== undefined) assertSafeRegion(options.region);
  if (options.clusterName !== undefined) assertSafeGkeClusterName(options.clusterName);
  const configuredProjectId = options.projectId;
  const configuredRegion = options.region;
  const configuredClusterName = options.clusterName;
  const configuredAuth = options.registry?.authentication
    ? { ...options.registry.authentication }
    : undefined;
  const configuredDigestLookup = options.registry?.digestLookup
    ? { ...options.registry.digestLookup }
    : undefined;
  return defineClusterComponent({
    name: "gke",
    build(context) {
      const projectId = configuredProjectId ?? context.infrastructure?.projectId;
      const region = configuredRegion ?? context.infrastructure?.region;
      if (!projectId || !region) {
        throw new Error("gkeCluster requires projectId and region from options or infrastructure");
      }
      assertSafeProjectId(projectId);
      assertSafeRegion(region);
      const managedCache = typeof context.cache === "object" ? context.cache : undefined;
      if (managedCache) {
        if (
          !Number.isInteger(managedCache.sizeGb) ||
          managedCache.sizeGb < 1 ||
          managedCache.sizeGb > 300
        ) {
          throw new Error("managed cache sizeGb must be an integer from 1 to 300");
        }
        if (managedCache.tier !== "BASIC" && managedCache.tier !== "STANDARD_HA") {
          throw new Error('managed cache tier must be "BASIC" or "STANDARD_HA"');
        }
        if (typeof managedCache.auth !== "boolean") {
          throw new Error("managed cache auth must be a boolean");
        }
        if (managedCache.region !== undefined) assertSafeRegion(managedCache.region);
      }
      const clusterName = configuredClusterName ?? defaultGkeClusterName(context.releaseName);
      assertSafeGkeClusterName(clusterName);
      const registryHost = context.imageRegistry.split("/")[0]!;
      let artifactRegistry:
        | { host: string; location: string; projectId: string; repository: string }
        | undefined;
      if (
        context.imageRegistry !== UNCONFIGURED_IMAGE_REGISTRY &&
        registryHost.endsWith(".pkg.dev")
      ) {
        const match = ARTIFACT_REGISTRY_RE.exec(context.imageRegistry);
        if (!match) {
          throw new Error(
            `Invalid Artifact Registry path ${JSON.stringify(context.imageRegistry)}: ` +
              `expected "<location>-docker.pkg.dev/<project-id>/<repository>"`,
          );
        }
        const arLocation = match[1]!;
        const arProjectId = match[2]!;
        const arRepository = match[3]!;
        assertSafeRegion(arLocation);
        assertSafeProjectId(arProjectId);
        assertSafeGcpResourceName(arRepository, "Artifact Registry repository name");
        artifactRegistry = {
          host: registryHost,
          location: arLocation,
          projectId: arProjectId,
          repository: arRepository,
        };
      }
      return {
        identity: {
          kind: "gke-resource",
          projectId,
          clusterName,
          location: { kind: "region", name: region },
        },
        access: {
          kind: "gke-get-credentials",
          projectId,
          clusterName,
          location: { kind: "region", name: region },
        },
        registry: {
          repository: context.imageRegistry,
          authentication:
            configuredAuth ??
            (artifactRegistry
              ? { kind: "gcloud-docker-helper", registryHost: artifactRegistry.host }
              : { kind: "ambient-credentials" }),
          digestLookup:
            configuredDigestLookup ??
            (artifactRegistry
              ? { kind: "gcp-artifact-registry", projectId: artifactRegistry.projectId }
              : { kind: "oci-distribution" }),
        },
        network: {
          podCidrs: {
            kind: "gke-pod-range",
            projectId,
            clusterName,
            location: { kind: "region", name: region },
          },
          nodeCidrs: {
            kind: "gke-node-subnet",
            projectId,
            clusterName,
            location: { kind: "region", name: region },
          },
          missingSourcePolicy: "fail",
        },
        ...(managedCache
          ? {
              cache: {
                kind: "gcp-memorystore" as const,
                projectId,
                region: managedCache.region ?? region,
                name: cacheInstanceName(context.releaseName, {
                  projectId,
                  clusterName,
                  namespace: context.namespace,
                  releaseName: context.releaseName,
                }),
                network: "default",
                sizeGb: managedCache.sizeGb,
                tier: managedCache.tier,
                security: {
                  kind: managedCache.auth
                    ? ("auth-tls-required" as const)
                    : ("legacy-plaintext-explicit-opt-out" as const),
                },
              },
            }
          : {}),
        retained: [
          {
            kind: "gke-cluster",
            projectId,
            clusterName,
            location: { kind: "region", name: region },
          },
          ...(artifactRegistry
            ? [
                {
                  kind: "gcp-artifact-registry" as const,
                  projectId: artifactRegistry.projectId,
                  region: artifactRegistry.location,
                  repository: artifactRegistry.repository,
                },
              ]
            : []),
        ],
        diagnostics: [
          { kind: "gcp-auth", projectId },
          ...(artifactRegistry
            ? [
                {
                  kind: "gcp-artifact-registry" as const,
                  projectId: artifactRegistry.projectId,
                  region: artifactRegistry.location,
                  repository: artifactRegistry.repository,
                },
              ]
            : []),
        ],
      };
    },
  });
}

export function defineClusterComponent(options: {
  name: string;
  build(context: TargetBuildContext): ClusterBuildResult;
}): ClusterComponent {
  return {
    componentType: "cluster",
    name: safeComponentName(options.name),
    build: options.build,
  };
}

export function defineExposureComponent(options: {
  name: string;
  hosts: readonly HostConfig[];
  build(context: ExposureBuildContext): ExposureBuildResult;
}): ExposureComponent {
  const name = safeComponentName(options.name);
  const hosts = copyHosts(options.hosts);
  return {
    componentType: "exposure",
    name,
    hosts,
    build: options.build,
  };
}

export function defineResourceComponent(options: {
  name: string;
  build(context: TargetBuildContext): ResourceBuildResult;
}): ResourceComponent {
  return {
    componentType: "resource",
    name: safeComponentName(options.name),
    build: options.build,
  };
}

export function defineRoutingComponent(options: {
  name: string;
  origin(context: TargetBuildContext): import("./types.js").RoutingOrigin;
  build(context: RoutingBuildContext): RoutingBuildResult;
}): RoutingComponent {
  return {
    componentType: "routing",
    name: safeComponentName(options.name),
    origin: options.origin,
    build: options.build,
  };
}

export function manualExposure(options: {
  hosts: readonly HostConfig[];
  ingressSources?: IngressSourceSet;
}): ExposureComponent {
  return defineExposureComponent({
    name: "manual",
    hosts: options.hosts,
    build() {
      return {
        objects: [],
        requirements: [],
        readiness: [],
        ingressSources: copyIngressSources(options.ingressSources),
        capabilities: [{ kind: "manual" }],
      };
    },
  });
}

/** Select GKE's HealthCheckPolicy for the stable origin Service. */
export function gkeHealthCheckPolicy(): BackendHealthPolicy {
  return { kind: "gke-health-check-policy" };
}

/**
 * cert-manager issuance for a dedicated exposure's in-namespace TLS Secret.
 *
 * Wildcard-cert fleets keep their certificate in the gateway owner's namespace (e.g.
 * `network`), which a dedicated Gateway/Ingress in the app namespace cannot reference —
 * Gateway `certificateRefs` and Ingress `spec.tls` are namespace-local. This option emits
 * a `cert-manager.io/v1` Certificate alongside the exposure so the Secret exists where the
 * listener needs it. With `httpRouteExposure` none of this applies: TLS terminates at the
 * parent Gateway and certificates stay the gateway owner's job.
 */
export interface CertManagerTlsOptions {
  issuerRef: {
    name: string;
    kind: "ClusterIssuer" | "Issuer";
    /** Issuer API group. Defaults to `cert-manager.io` (external issuers override it). */
    group?: string;
  };
}

function validateCertManagerOptions(
  certManager: CertManagerTlsOptions,
  exposureName: string,
  wantsTls: boolean,
): void {
  if (!wantsTls) {
    throw new Error(
      `${exposureName} certManager requires at least one host with tls.enabled — a ` +
        "Certificate for a plaintext-only exposure would issue a cert nothing references",
    );
  }
  const issuerRef = certManager.issuerRef;
  if (!issuerRef || typeof issuerRef !== "object") {
    throw new Error(`${exposureName} certManager requires an issuerRef`);
  }
  try {
    assertSafeKubernetesObjectName(issuerRef.name, "certManager issuerRef name");
  } catch {
    throw new Error(`Invalid certManager issuerRef name ${JSON.stringify(issuerRef.name)}`);
  }
  if (issuerRef.kind !== "ClusterIssuer" && issuerRef.kind !== "Issuer") {
    throw new Error(
      `Invalid certManager issuerRef kind ${JSON.stringify(issuerRef.kind)}: ` +
        'expected "ClusterIssuer" or "Issuer"',
    );
  }
  if (issuerRef.group !== undefined) {
    try {
      assertSafeKubernetesObjectName(issuerRef.group, "certManager issuerRef group");
    } catch {
      throw new Error(`Invalid certManager issuerRef group ${JSON.stringify(issuerRef.group)}`);
    }
  }
}

/**
 * The Certificate + its API requirement + its readiness gate. `secretName` doubles as the
 * Certificate name (cert-manager's own convention), so re-runs against the same config are
 * idempotent and the object diff in a GitOps bundle is stable.
 */
function certManagerContribution(
  certManager: CertManagerTlsOptions,
  secretName: string,
  dnsNames: string[],
  context: ExposureBuildContext,
): {
  certificate: KubernetesManifest;
  requirement: { apiVersion: string; resource: string; optional: false };
  readiness: RoutingReadiness;
} {
  const issuerRef = certManager.issuerRef;
  const certificate = object(
    "cert-manager.io/v1",
    "Certificate",
    "certificates",
    secretName,
    context.namespace,
    {
      spec: {
        secretName,
        dnsNames,
        issuerRef: {
          name: issuerRef.name,
          kind: issuerRef.kind,
          ...(issuerRef.group !== undefined ? { group: issuerRef.group } : {}),
        },
      },
    },
    { labels: { "app.kubernetes.io/name": context.releaseName } },
  );
  return {
    certificate,
    requirement: { apiVersion: "cert-manager.io/v1", resource: "certificates", optional: false },
    readiness: {
      kind: "kubernetes-condition",
      object: {
        apiVersion: "cert-manager.io/v1",
        resource: "certificates",
        name: secretName,
        namespace: context.namespace,
      },
      conditionsAt: { kind: "object" },
      condition: {
        type: "Ready",
        status: "True",
        observedGeneration: "must-equal-metadata-generation",
      },
      timeoutSeconds: 600,
    },
  };
}

export interface GatewayApiExposureOptions {
  className: string;
  hosts: readonly HostConfig[];
  /** Whole-response Gateway API timeout, e.g. "30s". "0s" requests no deadline; omitted uses the controller default. */
  requestTimeout?: string;
  tlsSecretName?: string;
  /**
   * Emit a cert-manager Certificate for the HTTPS listener's Secret. `tlsSecretName`
   * becomes the Certificate's `secretName` when both are set; without it the Secret is
   * derived as `<release>-tls`. Mutually exclusive with `controllerManagedTls` (two
   * certificate managers for one listener).
   */
  certManager?: CertManagerTlsOptions;
  controllerManagedTls?: boolean;
  controllerManagedCertificate?: { annotation: string; nameSuffix: string };
  annotations?: Record<string, string>;
  addresses?: Array<{ type: string; value: string }>;
  releaseAddresses?: Array<{ type: string; nameSuffix: string }>;
  ingressSources: IngressSourceSet;
  backendHealth?: BackendHealthPolicy;
}

export function gatewayApiExposure(options: GatewayApiExposureOptions): ExposureComponent {
  const hosts = copyHosts(options.hosts);
  const requestTimeout = validateRequestTimeout(options.requestTimeout);
  assertSafeKubernetesObjectName(options.className, "GatewayClass name");
  const ingressSources = requireExternalIngressSources(
    "gatewayApiExposure",
    options.ingressSources,
  );
  const configuredAnnotations = copyAnnotations(
    options.annotations,
    "gatewayApiExposure.annotations",
  );
  if (options.tlsSecretName !== undefined) assertSafeSecretName(options.tlsSecretName);
  if (
    options.controllerManagedTls !== undefined &&
    typeof options.controllerManagedTls !== "boolean"
  ) {
    throw new Error("gatewayApiExposure.controllerManagedTls must be a boolean");
  }
  let controllerManagedCertificate: { annotation: string; nameSuffix: string } | undefined;
  if (options.controllerManagedCertificate !== undefined) {
    if (
      !options.controllerManagedCertificate ||
      typeof options.controllerManagedCertificate !== "object" ||
      Array.isArray(options.controllerManagedCertificate)
    ) {
      throw new Error("gatewayApiExposure.controllerManagedCertificate must be an object");
    }
    assertSafeAnnotationName(options.controllerManagedCertificate.annotation);
    controllerManagedCertificate = {
      annotation: options.controllerManagedCertificate.annotation,
      nameSuffix: assertSafeNameSuffix(
        options.controllerManagedCertificate.nameSuffix,
        "gatewayApiExposure.controllerManagedCertificate.nameSuffix",
      ),
    };
  }
  let configuredAddresses: Array<{ type: string; value: string }> | undefined;
  if (options.addresses !== undefined) {
    if (!Array.isArray(options.addresses)) {
      throw new Error("gatewayApiExposure.addresses must be an array");
    }
    configuredAddresses = options.addresses.map((address, index) => {
      if (!address || typeof address !== "object" || Array.isArray(address)) {
        throw new Error(`gatewayApiExposure.addresses[${index}] must be an object`);
      }
      return {
        type: assertSafePrintableOption(
          address.type,
          `gatewayApiExposure.addresses[${index}].type`,
          63,
        ),
        value: assertSafePrintableOption(
          address.value,
          `gatewayApiExposure.addresses[${index}].value`,
          253,
        ),
      };
    });
  }
  let configuredReleaseAddresses: Array<{ type: string; nameSuffix: string }> | undefined;
  if (options.releaseAddresses !== undefined) {
    if (!Array.isArray(options.releaseAddresses)) {
      throw new Error("gatewayApiExposure.releaseAddresses must be an array");
    }
    configuredReleaseAddresses = options.releaseAddresses.map((address, index) => {
      if (!address || typeof address !== "object" || Array.isArray(address)) {
        throw new Error(`gatewayApiExposure.releaseAddresses[${index}] must be an object`);
      }
      return {
        type: assertSafePrintableOption(
          address.type,
          `gatewayApiExposure.releaseAddresses[${index}].type`,
          63,
        ),
        nameSuffix: assertSafeNameSuffix(
          address.nameSuffix,
          `gatewayApiExposure.releaseAddresses[${index}].nameSuffix`,
        ),
      };
    });
  }
  const configuredClassName = options.className;
  const configuredTlsSecretName = options.tlsSecretName;
  const configuredControllerManagedTls = options.controllerManagedTls;
  if (
    options.backendHealth !== undefined &&
    options.backendHealth.kind !== "gke-health-check-policy"
  ) {
    throw new Error(
      `gatewayApiExposure received unsupported backendHealth ${JSON.stringify(options.backendHealth)}`,
    );
  }
  const wantsTls = hosts.some((host) => host.tls.enabled);
  if (wantsTls && hosts.some((host) => !host.tls.enabled)) {
    throw new Error(
      "gatewayApiExposure cannot mix TLS and plaintext hosts in one exposure; compose separate releases or use matching TLS settings",
    );
  }
  if (
    wantsTls &&
    !configuredTlsSecretName &&
    !configuredControllerManagedTls &&
    !options.certManager
  ) {
    throw new Error(
      "gatewayApiExposure requires tlsSecretName, certManager, or controllerManagedTls when TLS is enabled",
    );
  }
  if (options.certManager && configuredControllerManagedTls) {
    throw new Error(
      "gatewayApiExposure cannot combine certManager with controllerManagedTls: the " +
        "controller already provisions the listener certificate",
    );
  }
  if (options.certManager) {
    validateCertManagerOptions(options.certManager, "gatewayApiExposure", wantsTls);
  }
  return defineExposureComponent({
    name: "gateway-api",
    hosts,
    build(context) {
      const gatewayName = sanitizeK8sName(`${context.releaseName}-gateway`);
      const tlsSecretName =
        configuredTlsSecretName ??
        (options.certManager ? sanitizeK8sName(`${context.releaseName}-tls`) : undefined);
      const certManaged = options.certManager
        ? certManagerContribution(
            options.certManager,
            tlsSecretName!,
            hosts.filter((host) => host.tls.enabled).map((host) => host.hostname),
            context,
          )
        : undefined;
      const routeName = sanitizeK8sName(`${context.releaseName}-routes`);
      const annotations = {
        ...configuredAnnotations,
        ...(wantsTls && controllerManagedCertificate
          ? {
              [controllerManagedCertificate.annotation]: `${context.releaseName}${controllerManagedCertificate.nameSuffix}`,
            }
          : {}),
      };
      const addresses = [
        ...(configuredAddresses ?? []).map((address) => ({ ...address })),
        ...(configuredReleaseAddresses ?? []).map((address) => ({
          type: address.type,
          value: `${context.releaseName}${address.nameSuffix}`,
        })),
      ];
      const labels = { "app.kubernetes.io/name": context.releaseName };
      const listenerHostname = hosts.length === 1 ? { hostname: hosts[0]!.hostname } : {};
      const listeners: KubernetesJsonValue[] = [
        {
          name: "http",
          protocol: "HTTP",
          port: 80,
          ...listenerHostname,
          allowedRoutes: { namespaces: { from: "Same" } },
        },
      ];
      if (wantsTls) {
        listeners.push({
          name: "https",
          protocol: "HTTPS",
          port: 443,
          ...listenerHostname,
          ...(!configuredControllerManagedTls
            ? {
                tls: {
                  mode: "Terminate",
                  certificateRefs: [{ kind: "Secret", name: tlsSecretName! }],
                },
              }
            : {}),
          allowedRoutes: { namespaces: { from: "Same" } },
        });
      }
      const gateway = object(
        "gateway.networking.k8s.io/v1",
        "Gateway",
        "gateways",
        gatewayName,
        context.namespace,
        {
          spec: {
            gatewayClassName: configuredClassName,
            ...(addresses.length > 0 ? { addresses } : {}),
            listeners,
          },
        },
        { labels, ...(Object.keys(annotations).length > 0 ? { annotations } : {}) },
      );
      const route = object(
        "gateway.networking.k8s.io/v1",
        "HTTPRoute",
        "httproutes",
        routeName,
        context.namespace,
        {
          spec: {
            parentRefs: [
              {
                name: gatewayName,
                ...(wantsTls ? { sectionName: "https" } : {}),
              },
            ],
            hostnames: hosts.map((host) => host.hostname),
            rules: gatewayApplicationRules(context, requestTimeout),
          },
        },
        {
          labels,
          ...(context.origin.poolHeaderRouting
            ? { annotations: { [NATIVE_POOL_ROUTING_ANNOTATION]: NATIVE_POOL_ROUTING_CANDIDATE } }
            : {}),
        },
      );
      const redirectRoute = wantsTls
        ? object(
            "gateway.networking.k8s.io/v1",
            "HTTPRoute",
            "httproutes",
            sanitizeK8sName(`${context.releaseName}-http-redirect`),
            context.namespace,
            {
              spec: {
                parentRefs: [{ name: gatewayName, sectionName: "http" }],
                hostnames: hosts.map((host) => host.hostname),
                rules: [
                  {
                    filters: [
                      {
                        type: "RequestRedirect",
                        requestRedirect: { scheme: "https", statusCode: 301 },
                      },
                    ],
                  },
                ],
              },
            },
            { labels },
          )
        : undefined;
      const gatewayReady: RoutingReadiness = {
        kind: "kubernetes-condition",
        object: {
          apiVersion: "gateway.networking.k8s.io/v1",
          resource: "gateways",
          name: gatewayName,
          namespace: context.namespace,
        },
        conditionsAt: { kind: "object" },
        condition: {
          type: "Programmed",
          status: "True",
          observedGeneration: "must-equal-metadata-generation",
        },
        timeoutSeconds: 600,
      };
      const routeRef = {
        apiVersion: "gateway.networking.k8s.io/v1",
        resource: "httproutes",
        name: routeName,
        namespace: context.namespace,
      };
      const routeReadiness: RoutingReadiness[] = (["Accepted", "ResolvedRefs"] as const).map(
        (type) => ({
          kind: "kubernetes-condition",
          object: routeRef,
          conditionsAt: { kind: "parents" },
          condition: {
            type,
            status: "True",
            observedGeneration: "must-equal-metadata-generation",
          },
          timeoutSeconds: 600,
        }),
      );
      const redirectReadiness: RoutingReadiness[] = redirectRoute
        ? (["Accepted", "ResolvedRefs"] as const).map((type) => ({
            kind: "kubernetes-condition",
            object: {
              apiVersion: "gateway.networking.k8s.io/v1",
              resource: "httproutes",
              name: redirectRoute.metadata.name,
              namespace: context.namespace,
            },
            conditionsAt: { kind: "parents" },
            condition: {
              type,
              status: "True",
              observedGeneration: "must-equal-metadata-generation",
            },
            timeoutSeconds: 600,
          }))
        : [];
      return {
        objects: [
          gateway,
          route,
          ...(redirectRoute ? [redirectRoute] : []),
          ...(certManaged ? [certManaged.certificate] : []),
        ],
        requirements: [
          { apiVersion: "gateway.networking.k8s.io/v1", resource: "gateways", optional: false },
          {
            apiVersion: "gateway.networking.k8s.io/v1",
            resource: "httproutes",
            optional: false,
          },
          ...(certManaged ? [certManaged.requirement] : []),
        ],
        readiness: [
          gatewayReady,
          ...routeReadiness,
          ...redirectReadiness,
          ...(certManaged ? [certManaged.readiness] : []),
        ],
        ingressSources,
        capabilities: [
          {
            kind: "gateway-api",
            className: configuredClassName,
            gateway: gatewayReady.object,
            applicationRoutes: [routeRef],
          },
          ...(options.backendHealth
            ? [
                {
                  kind: "backend-health" as const,
                  policy: { ...options.backendHealth },
                  service: { ...context.origin.service },
                },
              ]
            : []),
        ],
      };
    },
  });
}

export interface HttpRouteExposureOptions {
  /**
   * The shared GatewayClass (e.g. "envoy", "eg"). Required: envoyNativeRouting's
   * capability match keys on className.
   */
  className: string;
  /**
   * Attached verbatim as the app HTTPRoute's spec.parentRefs. At least one. Each name
   * must match an EXISTING Gateway exactly (asserted, never sanitized). The namespace
   * may be another team's (e.g. "network"); omitted it defaults to the release
   * namespace, per Gateway API. sectionName picks the listener (e.g. "https").
   */
  parentRefs: Array<{
    name: string;
    namespace?: string;
    sectionName?: string;
  }>;
  hosts: readonly HostConfig[];
  /** Whole-response Gateway API timeout, e.g. "30s". "0s" requests no deadline; omitted uses the controller default. */
  requestTimeout?: string;
  /**
   * Escaped-slash parity (escapedSlashesAction: KeepUnchanged) is the GATEWAY OWNER's
   * job on a shared gateway — ClientTrafficPolicy is Gateway-scoped and namespace-local.
   * Only "external" is valid; it exists so config reads as an explicit attestation,
   * mirroring envoyNativeRouting's option.
   */
  escapedSlashes?: "external";
  annotations?: Record<string, string>;
  /**
   * Strict-NetworkPolicy admitted sources. The shared gateway's proxy pods live in the
   * PARENT's namespace (e.g. envoy-gateway-system or network), so under
   * networkPolicy.strict you MUST admit them here or every request fails closed. Keep the set as
   * tight as the deployment allows: the routing tier authenticates no callers, so reachability to
   * its :8443 is what decides who can obtain a pool-trusted routing verdict.
   */
  ingressSources: IngressSourceSet;
  backendHealth?: BackendHealthPolicy;
}

// Kubernetes sectionName is a Gateway API SectionName: DNS-label charset.
const SECTION_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
/**
 * Attach the app's HTTPRoute to EXISTING shared Gateway(s) via parentRefs — the common
 * fleet pattern (HTTPRoute -> shared envoy-internal/envoy-external in ns "network").
 * Emits exactly one HTTPRoute: no Gateway, no Certificate, no ClientTrafficPolicy.
 * TLS termination, certs, DNS and escaped-slash parity are the gateway owner's job.
 *
 * With envoyNativeRouting, the EnvoyExtensionPolicy attaches to this route by name
 * (route-scoped ext_proc — supported since Envoy Gateway v1.1.0; the adapter's proven
 * baseline is v1.5.4).
 */
export function httpRouteExposure(options: HttpRouteExposureOptions): ExposureComponent {
  const hosts = copyHosts(options.hosts);
  const requestTimeout = validateRequestTimeout(options.requestTimeout);
  assertSafeKubernetesObjectName(options.className, "GatewayClass name");
  const ingressSources = requireExternalIngressSources("httpRouteExposure", options.ingressSources);
  const configuredAnnotations = copyAnnotations(
    options.annotations,
    "httpRouteExposure.annotations",
  );
  if (
    options.backendHealth !== undefined &&
    options.backendHealth.kind !== "gke-health-check-policy"
  ) {
    throw new Error(
      `httpRouteExposure received unsupported backendHealth ${JSON.stringify(options.backendHealth)}`,
    );
  }
  if (!Array.isArray(options.parentRefs) || options.parentRefs.length === 0) {
    throw new Error("httpRouteExposure requires at least one parentRef naming an existing Gateway");
  }
  const parentRefs = options.parentRefs.map((ref, index) => {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
      throw new Error(`httpRouteExposure.parentRefs[${index}] must be an object`);
    }
    try {
      assertSafeKubernetesObjectName(ref.name, "parentRef Gateway name");
    } catch {
      throw new Error(`Invalid parentRef Gateway name ${JSON.stringify(ref.name)}`);
    }
    if (ref.namespace !== undefined) assertSafeNamespace(ref.namespace);
    if (
      ref.sectionName !== undefined &&
      (typeof ref.sectionName !== "string" ||
        ref.sectionName.length > 253 ||
        !SECTION_NAME_RE.test(ref.sectionName))
    ) {
      throw new Error(`Invalid parentRef sectionName ${JSON.stringify(ref.sectionName)}`);
    }
    return {
      name: ref.name,
      ...(ref.namespace !== undefined ? { namespace: ref.namespace } : {}),
      ...(ref.sectionName !== undefined ? { sectionName: ref.sectionName } : {}),
    };
  });
  if (options.escapedSlashes !== undefined && options.escapedSlashes !== "external") {
    throw new Error(
      'httpRouteExposure only supports escapedSlashes: "external" — escaped-slash parity ' +
        "on a shared gateway belongs to the gateway owner's ClientTrafficPolicy/EnvoyPatchPolicy",
    );
  }
  return defineExposureComponent({
    name: "http-route",
    hosts,
    build(context) {
      const routeName = sanitizeK8sName(`${context.releaseName}-routes`);
      const labels = { "app.kubernetes.io/name": context.releaseName };
      const route = object(
        "gateway.networking.k8s.io/v1",
        "HTTPRoute",
        "httproutes",
        routeName,
        context.namespace,
        {
          spec: {
            parentRefs,
            hostnames: hosts.map((host) => host.hostname),
            rules: gatewayApplicationRules(context, requestTimeout),
          },
        },
        {
          labels,
          ...(context.origin.poolHeaderRouting ||
          (configuredAnnotations && Object.keys(configuredAnnotations).length > 0)
            ? {
                annotations: {
                  ...configuredAnnotations,
                  ...(context.origin.poolHeaderRouting
                    ? { [NATIVE_POOL_ROUTING_ANNOTATION]: NATIVE_POOL_ROUTING_CANDIDATE }
                    : {}),
                },
              }
            : {}),
        },
      );
      const routeRef = {
        apiVersion: "gateway.networking.k8s.io/v1",
        resource: "httproutes",
        name: routeName,
        namespace: context.namespace,
      };
      // Both conditions must be True-and-fresh on EVERY reported parent, and
      // minimumCount forces every named parent to have reported at all — a parentRef
      // naming a nonexistent Gateway produces no status.parents entry, which would
      // otherwise let the remaining parents satisfy the check.
      const readiness: RoutingReadiness[] = (["Accepted", "ResolvedRefs"] as const).map((type) => ({
        kind: "kubernetes-condition",
        object: routeRef,
        conditionsAt: { kind: "parents", minimumCount: parentRefs.length },
        condition: {
          type,
          status: "True",
          observedGeneration: "must-equal-metadata-generation",
        },
        timeoutSeconds: 600,
      }));
      const parentGatewayRefs = parentRefs.map((ref) => ({
        apiVersion: "gateway.networking.k8s.io/v1",
        resource: "gateways",
        name: ref.name,
        namespace: ref.namespace ?? context.namespace,
      }));
      const uniqueParents = [
        ...new Map(parentGatewayRefs.map((ref) => [`${ref.namespace}|${ref.name}`, ref])).values(),
      ];
      return {
        objects: [route],
        requirements: [
          {
            apiVersion: "gateway.networking.k8s.io/v1",
            resource: "httproutes",
            optional: false,
          },
        ],
        readiness,
        diagnostics: uniqueParents.map((gateway) => ({
          kind: "kubernetes-gateway-address" as const,
          gateway,
        })),
        ingressSources,
        capabilities: [
          {
            kind: "gateway-api",
            className: options.className,
            gateway: parentGatewayRefs[0]!,
            applicationRoutes: [routeRef],
          },
          ...(options.backendHealth
            ? [
                {
                  kind: "backend-health" as const,
                  policy: { ...options.backendHealth },
                  service: { ...context.origin.service },
                },
              ]
            : []),
        ],
      };
    },
  });
}

export interface IngressExposureOptions {
  className: string;
  hosts: readonly HostConfig[];
  tlsSecretName?: string;
  /**
   * Emit a cert-manager Certificate for the Ingress's TLS Secret. `tlsSecretName`
   * becomes the Certificate's `secretName` when both are set; without it the Secret is
   * derived as `<release>-tls`.
   *
   * ALWAYS emits the Certificate object rather than the `cert-manager.io/cluster-issuer`
   * annotation, deliberately: an emitted Certificate is adapter-owned (visible in the
   * GitOps bundle diff, cleaned up with the release), its `Ready` condition gates
   * readiness by a name known at render time, the cert-manager CRD requirement is
   * preflight-checked, and `issuerRef` supports `kind: Issuer` and external issuer
   * groups — none of which the annotation can express, and the shim-created Certificate
   * it produces is invisible to readiness until the shim has run. The lighter annotation
   * path needs no adapter surface at all: pass the annotation via `annotations` with a
   * `tlsSecretName` and ingress-shim owns issuance (no Certificate emitted, no CRD
   * requirement declared, no readiness gate).
   */
  certManager?: CertManagerTlsOptions;
  annotations?: Record<string, string>;
  ingressSources: IngressSourceSet;
}

export function ingressExposure(options: IngressExposureOptions): ExposureComponent {
  const hosts = copyHosts(options.hosts);
  assertSafeKubernetesObjectName(options.className, "IngressClass name");
  const ingressSources = requireExternalIngressSources("ingressExposure", options.ingressSources);
  const configuredAnnotations = copyAnnotations(options.annotations, "ingressExposure.annotations");
  if (options.tlsSecretName !== undefined) assertSafeSecretName(options.tlsSecretName);
  const wantsTls = hosts.some((host) => host.tls.enabled);
  if (wantsTls && !options.tlsSecretName && !options.certManager) {
    throw new Error("ingressExposure requires tlsSecretName or certManager when TLS is enabled");
  }
  if (options.certManager) {
    validateCertManagerOptions(options.certManager, "ingressExposure", wantsTls);
  }
  return defineExposureComponent({
    name: "ingress",
    hosts,
    build(context) {
      const tlsSecretName =
        options.tlsSecretName ??
        (options.certManager ? sanitizeK8sName(`${context.releaseName}-tls`) : undefined);
      const certManaged = options.certManager
        ? certManagerContribution(
            options.certManager,
            tlsSecretName!,
            hosts.filter((host) => host.tls.enabled).map((host) => host.hostname),
            context,
          )
        : undefined;
      return {
        objects: [
          object(
            "networking.k8s.io/v1",
            "Ingress",
            "ingresses",
            sanitizeK8sName(`${context.releaseName}-ingress`),
            context.namespace,
            {
              spec: {
                ingressClassName: options.className,
                ...(wantsTls && tlsSecretName
                  ? {
                      tls: [
                        {
                          hosts: hosts
                            .filter((host) => host.tls.enabled)
                            .map((host) => host.hostname),
                          secretName: tlsSecretName,
                        },
                      ],
                    }
                  : {}),
                rules: hosts.map((host) => ({
                  host: host.hostname,
                  http: {
                    paths: [
                      {
                        path: "/",
                        pathType: "Prefix",
                        backend: {
                          service: {
                            name: context.origin.service.name,
                            port: { number: context.origin.service.port },
                          },
                        },
                      },
                    ],
                  },
                })),
              },
            },
            {
              labels: { "app.kubernetes.io/name": context.releaseName },
              ...(configuredAnnotations ? { annotations: configuredAnnotations } : {}),
            },
          ),
          ...(certManaged ? [certManaged.certificate] : []),
        ],
        requirements: [
          { apiVersion: "networking.k8s.io/v1", resource: "ingresses", optional: false },
          ...(certManaged ? [certManaged.requirement] : []),
        ],
        readiness: certManaged ? [certManaged.readiness] : [],
        ingressSources,
        capabilities: [{ kind: "ingress", className: options.className }],
      };
    },
  });
}

export function portableRouting(): RoutingComponent {
  return {
    componentType: "routing",
    name: "portable",
    origin,
    build(context): RoutingBuildResult {
      const service = origin(context).service;
      const readiness: RoutingReadiness[] = [
        { kind: "kubernetes-service-endpoints", service, minimumReady: 1 },
      ];
      return {
        plan: {
          protocol: "pool-local-v1",
          failurePolicy: "closed",
          dataplane: {
            kind: "portable-http-origin",
            service,
            targetPool: context.defaultPool,
            readiness,
          },
        },
        readiness,
        routingTier: {
          enabled: false,
          serviceAnnotations: {},
        },
      };
    },
  };
}

export function envoyNativeRouting(
  options: {
    gatewayClassName?: string;
    /** GatewayClass.spec.controllerName used to identify Envoy's policy status. */
    controllerName?: string;
    messageTimeoutMs?: number;
    escapedSlashes?: "policy" | "external";
  } = {},
): RoutingComponent {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("envoyNativeRouting options must be an object");
  }
  const className = options.gatewayClassName ?? "eg";
  assertSafeKubernetesObjectName(className, "GatewayClass name");
  // GatewayClass names and controller identities are independent. In particular,
  // multiple Envoy installations can publish status under distinct controller names.
  const { controllerName = "gateway.envoyproxy.io/gatewayclass-controller" } = options;
  // Gateway API GatewayController is a domain-prefixed path, not a DNS label.
  if (
    typeof controllerName !== "string" ||
    controllerName.length > 253 ||
    !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\/[A-Za-z0-9/._~%!$&'()*+,;=:-]+$/.test(
      controllerName,
    )
  ) {
    throw new Error(
      "Invalid envoyNativeRouting controllerName: expected a domain-prefixed path of at most 253 characters",
    );
  }
  const configuredMessageTimeoutMs = options.messageTimeoutMs;
  if (
    configuredMessageTimeoutMs !== undefined &&
    (typeof configuredMessageTimeoutMs !== "number" ||
      !Number.isFinite(configuredMessageTimeoutMs) ||
      configuredMessageTimeoutMs <= 0 ||
      configuredMessageTimeoutMs > 600_000)
  ) {
    throw new Error(
      `Invalid envoyNativeRouting messageTimeoutMs ${JSON.stringify(configuredMessageTimeoutMs)}: ` +
        `expected a positive finite number up to 600000 ms`,
    );
  }
  const configuredEscapedSlashes = options.escapedSlashes;
  if (
    configuredEscapedSlashes !== undefined &&
    configuredEscapedSlashes !== "policy" &&
    configuredEscapedSlashes !== "external"
  ) {
    throw new Error(
      `Invalid envoyNativeRouting escapedSlashes ${JSON.stringify(configuredEscapedSlashes)}: ` +
        `expected "policy" or "external"`,
    );
  }
  return {
    componentType: "routing",
    name: "envoy-native",
    origin: (context) => ({ ...origin(context), poolHeaderRouting: true }),
    build(context): RoutingBuildResult {
      const exposure = gatewayCapability(context, "envoy-native", className);
      const policyName = sanitizeK8sName(`${context.releaseName}-routing-extproc`);
      const clientPolicyName = sanitizeK8sName(`${context.releaseName}-client-traffic`);
      // A ClientTrafficPolicy targets the Gateway by name, namespace-locally — it cannot
      // reach a Gateway in another namespace (a shared gateway attached via
      // httpRouteExposure). There, escaped-slash parity (KeepUnchanged) is the gateway
      // OWNER's job (a CTP/EnvoyPatchPolicy on the shared Gateway), so the default flips
      // to "external" and an explicit "policy" is a build error rather than a policy that
      // never binds — Envoy Gateway also rejects a second conflicting CTP per listener.
      const gatewayIsCrossNamespace =
        exposure.gateway.namespace !== undefined &&
        exposure.gateway.namespace !== context.namespace;
      if (gatewayIsCrossNamespace && configuredEscapedSlashes === "policy") {
        throw new Error(
          `envoyNativeRouting cannot emit a ClientTrafficPolicy for Gateway ` +
            `"${exposure.gateway.namespace}/${exposure.gateway.name}": ClientTrafficPolicy ` +
            `targetRefs are namespace-local. Escaped-slash parity (escapedSlashesAction: ` +
            `KeepUnchanged) must be configured by the shared gateway's owner via a ` +
            `ClientTrafficPolicy or EnvoyPatchPolicy in that namespace; set ` +
            `escapedSlashes: "external" to attest that.`,
        );
      }
      const emitsClientPolicy =
        !gatewayIsCrossNamespace && (configuredEscapedSlashes ?? "policy") === "policy";
      const readiness: RoutingReadiness[] = [
        {
          kind: "kubernetes-condition",
          object: {
            apiVersion: "gateway.envoyproxy.io/v1alpha1",
            resource: "envoyextensionpolicies",
            name: policyName,
            namespace: context.namespace,
          },
          conditionsAt: {
            kind: "ancestors",
            controllerName,
          },
          condition: {
            type: "Accepted",
            status: "True",
            observedGeneration: "must-equal-metadata-generation",
          },
          timeoutSeconds: 600,
        },
      ];
      // Explicit component messageTimeoutMs wins; otherwise inherit positive
      // routingService.requestTimeoutMs from adapter config (matching legacy generic),
      // falling back to 4000ms.
      const effectiveTimeoutMs =
        configuredMessageTimeoutMs ??
        (context.routingRequestTimeoutMs !== undefined && context.routingRequestTimeoutMs > 0
          ? context.routingRequestTimeoutMs
          : undefined) ??
        4000;
      const timeoutSeconds = Math.max(1, Math.round(effectiveTimeoutMs / 1000));
      const policy = object(
        "gateway.envoyproxy.io/v1alpha1",
        "EnvoyExtensionPolicy",
        "envoyextensionpolicies",
        policyName,
        context.namespace,
        {
          spec: {
            targetRefs: exposure.applicationRoutes.map((route) => ({
              group: "gateway.networking.k8s.io",
              kind: "HTTPRoute",
              name: route.name,
            })),
            extProc: [
              {
                backendRefs: [
                  { name: routingServiceResourceNames(context.releaseName).service, port: 8443 },
                ],
                processingMode: { request: {} },
                failOpen: context.failurePolicy === "open",
                messageTimeout: `${timeoutSeconds}s`,
              },
            ],
          },
        },
        {
          labels: {
            "app.kubernetes.io/name": context.releaseName,
            "app.kubernetes.io/component": "routing-service",
          },
        },
      );
      const clientPolicy = object(
        "gateway.envoyproxy.io/v1alpha1",
        "ClientTrafficPolicy",
        "clienttrafficpolicies",
        clientPolicyName,
        context.namespace,
        {
          spec: {
            targetRefs: [
              {
                group: "gateway.networking.k8s.io",
                kind: "Gateway",
                name: exposure.gateway.name,
              },
            ],
            http1: {},
            path: { escapedSlashesAction: "KeepUnchanged" },
          },
        },
        {
          labels: {
            "app.kubernetes.io/name": context.releaseName,
            "app.kubernetes.io/component": "routing-service",
          },
        },
      );
      const clientPolicyReady: RoutingReadiness = {
        kind: "kubernetes-condition",
        object: {
          apiVersion: "gateway.envoyproxy.io/v1alpha1",
          resource: "clienttrafficpolicies",
          name: clientPolicyName,
          namespace: context.namespace,
        },
        conditionsAt: {
          kind: "ancestors",
          controllerName,
        },
        condition: {
          type: "Accepted",
          status: "True",
          observedGeneration: "must-equal-metadata-generation",
        },
        timeoutSeconds: 600,
      };
      return {
        plan: {
          protocol: "envoy-ext-proc-v3",
          failurePolicy: context.failurePolicy,
          dataplane: { kind: "external-ext-proc", transport: "h2c", readiness },
        },
        objects: [policy, ...(emitsClientPolicy ? [clientPolicy] : [])],
        requirements: [
          {
            apiVersion: "gateway.envoyproxy.io/v1alpha1",
            resource: "envoyextensionpolicies",
            optional: false,
          },
          ...(emitsClientPolicy
            ? [
                {
                  apiVersion: "gateway.envoyproxy.io/v1alpha1",
                  resource: "clienttrafficpolicies",
                  optional: false,
                },
              ]
            : []),
        ],
        readiness: [...readiness, ...(emitsClientPolicy ? [clientPolicyReady] : [])],
        routingTier: {
          enabled: true,
          transport: "h2c",
          callerAuthentication: {
            kind: "none",
            networkPolicy: "required",
            transportSecurity: "none",
          },
          serviceAnnotations: {},
        },
      };
    },
  };
}

export function gkeNativeRouting(
  options: {
    projectId?: string;
    addressName?: string;
    extensionName?: string;
    gatewayClassName?: string;
  } = {},
): RoutingComponent {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("gkeNativeRouting options must be an object");
  }
  const configuredGatewayClassName = options.gatewayClassName ?? "gke-l7-global-external-managed";
  assertSafeKubernetesObjectName(configuredGatewayClassName, "GatewayClass name");
  if (options.projectId !== undefined) assertSafeProjectId(options.projectId);
  if (options.extensionName !== undefined) {
    assertSafeGcpResourceName(options.extensionName, "traffic extension name");
  }
  if (options.addressName !== undefined) {
    assertSafeGcpResourceName(options.addressName, "global address name");
  }
  const configuredProjectId = options.projectId;
  const configuredAddressName = options.addressName;
  const configuredExtensionName = options.extensionName;
  return {
    componentType: "routing",
    name: "gke-native",
    origin,
    build(context): RoutingBuildResult {
      gatewayCapability(context, "gke-native", configuredGatewayClassName);
      const projectId = configuredProjectId ?? context.infrastructure?.projectId;
      if (!projectId) throw new Error("gkeNativeRouting requires a projectId");
      assertSafeProjectId(projectId);
      const extensionName = configuredExtensionName ?? `${context.releaseName}-traffic-ext`;
      const addressName = configuredAddressName ?? `${context.releaseName}-ip`;
      assertSafeGcpResourceName(extensionName, "traffic extension name");
      assertSafeGcpResourceName(addressName, "global address name");
      const readiness: RoutingReadiness[] = [
        {
          kind: "gcp-traffic-extension",
          projectId,
          extensionName,
          addressName,
          requireEveryForwardingRule: true,
        },
      ];
      return {
        plan: {
          protocol: "envoy-ext-proc-v3",
          failurePolicy: context.failurePolicy,
          registration: {
            kind: "gcp-traffic-extension-v1",
            projectId,
            extensionName,
            addressName,
          },
          dataplane: { kind: "external-ext-proc", transport: "tls", readiness },
        },
        readiness,
        routingTier: {
          enabled: true,
          transport: "tls",
          callerAuthentication: {
            kind: "none",
            networkPolicy: "required",
            transportSecurity: "server-tls",
          },
          serviceAnnotations: {
            "cloud.google.com/neg": `{"exposed_ports":{"8443":{"name":"${context.releaseName}-routing-neg"}}}`,
          },
        },
        externalCleanup: [
          {
            kind: "gcp-traffic-extension",
            projectId,
            name: extensionName,
            location: "global",
          },
          {
            kind: "gcp-backend-service",
            projectId,
            name: routingServiceResourceNames(context.releaseName).service,
            scope: "global",
          },
          {
            kind: "gcp-health-check",
            projectId,
            name: `${context.releaseName}-routing-hc`,
            scope: "global",
          },
          {
            kind: "gcp-health-check",
            projectId,
            name: `${context.releaseName}-routing-ready-hc`,
            scope: "global",
          },
          { kind: "gcp-global-address", projectId, name: addressName },
        ],
        diagnostics: [
          { kind: "gcp-global-address", projectId, name: addressName },
          {
            kind: "gcp-traffic-extension",
            projectId,
            extensionName,
            addressName,
          },
          {
            kind: "gcp-backend-service-shape",
            projectId,
            name: routingServiceResourceNames(context.releaseName).service,
            loadBalancingScheme: "EXTERNAL_MANAGED",
            requireBackend: true,
          },
          {
            kind: "gcp-health-check-shape",
            projectId,
            name: `${context.releaseName}-routing-ready-hc`,
            expectedType: "HTTP",
          },
        ],
      };
    },
  };
}

export function defineTarget(options: DefineTargetOptions): KubernetesTargetDefinition {
  const keys = Object.keys(options as unknown as Record<string, unknown>);
  const unknown = keys.filter(
    (key) => !["cluster", "exposure", "routing", "resources"].includes(key),
  );
  if (unknown.length > 0) throw new Error(`Unknown defineTarget field: ${unknown.join(", ")}`);
  if (options.cluster?.componentType !== "cluster") {
    throw new Error("defineTarget.cluster must be a cluster component");
  }
  if (typeof options.cluster.build !== "function") {
    throw new Error("defineTarget.cluster must implement build()");
  }
  if (options.exposure?.componentType !== "exposure") {
    throw new Error("defineTarget.exposure must be an exposure component");
  }
  if (typeof options.exposure.build !== "function") {
    throw new Error("defineTarget.exposure must implement build()");
  }
  const routing = options.routing ?? portableRouting();
  if (routing.componentType !== "routing") {
    throw new Error("defineTarget.routing must be a routing component");
  }
  if (typeof routing.origin !== "function" || typeof routing.build !== "function") {
    throw new Error("defineTarget.routing must implement origin() and build()");
  }
  const resources = [...(options.resources ?? [])];
  for (const resource of resources) {
    if (resource.componentType !== "resource") {
      throw new Error("defineTarget.resources must contain resource components");
    }
    if (typeof resource.build !== "function") {
      throw new Error("defineTarget resource components must implement build()");
    }
  }
  return {
    componentType: "target",
    cluster: options.cluster,
    exposure: options.exposure,
    routing,
    resources,
  };
}

export function canonicalTargetJson(value: unknown): string {
  const canonical = (entry: unknown): string => {
    if (entry === undefined) return "null";
    if (entry === null || typeof entry !== "object") return JSON.stringify(entry);
    // Preserve array order: Kubernetes manifest arrays (HTTPRoute rules, Gateway listeners,
    // parentRefs, addresses) are semantically ordered. Callers sort set-like operational
    // collections explicitly before fingerprinting.
    if (Array.isArray(entry)) {
      return `[${entry.map((item) => (item === undefined ? "null" : canonical(item))).join(",")}]`;
    }
    const record = entry as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  };
  return canonical(value);
}

export function targetFingerprint(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalTargetJson(value)).digest("hex")}`;
}

export function validateTargetContext(context: TargetBuildContext): void {
  assertSafeReleaseName(context.releaseName);
  assertSafeNamespace(context.namespace);
  if (context.pools.length === 0 || !context.pools.includes(context.defaultPool)) {
    throw new Error("Target compilation requires a default pool present in pools");
  }
  if (
    context.routingRequestTimeoutMs !== undefined &&
    (!Number.isInteger(context.routingRequestTimeoutMs) ||
      context.routingRequestTimeoutMs < 0 ||
      context.routingRequestTimeoutMs > 600_000)
  ) {
    throw new Error(
      `Invalid routingRequestTimeoutMs ${JSON.stringify(context.routingRequestTimeoutMs)}: ` +
        `expected an integer from 0 to 600000`,
    );
  }
}
