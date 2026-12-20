import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fc, it } from "@fast-check/vitest";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";

// Mock only the subprocess boundary and interactive readline prompt so all CLI
// orchestration logic (state, composition-plan, cache-identity, infrastructure
// validation, deploy, rollback, destroy) executes for real against temp dirs.
vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: vi.fn(),
    execCaptureStdin: vi.fn(),
    execOrThrow: vi.fn(),
  };
});

vi.mock("node:readline", () => ({
  default: {
    createInterface: () => ({
      question: (_question: string, cb: (answer: string) => void) => cb("no"),
      close: () => {},
    }),
  },
}));

import {
  canonicalCompositionPlanJson,
  fingerprintCompositionPlan,
  parseAndVerifyCompositionPlan,
  parseCompositionPlan,
  type CompositionPlan,
  type TelemetrySource,
} from "../../src/composition-plan/index.js";
import {
  compileTarget,
  defineResourceComponent,
  defineRoutingComponent,
  defineTarget,
  envoyGatewayIngressSources,
  envoyNativeRouting,
  gatewayApiExposure,
  gkeCluster,
  gkeHealthCheckPolicy,
  gkeIngressSources,
  gkeNativeRouting,
  httpRouteExposure,
  ingressExposure,
  kubernetesCluster,
  manualExposure,
  portableRouting,
  type IngressSourceSet,
  type ManagedCacheRequest,
  type TargetBuildContext,
} from "../../src/target/index.js";
import { resolveConfiguredTarget } from "../../src/target/legacy.js";
import {
  ADAPTER_RELEASE_LABEL,
  assertSafeKubernetesObjectName,
  assertSafeNamespace,
  assertSafeServiceName,
  assertSafeTelemetryProviderName,
  defaultGkeClusterName,
  UNCONFIGURED_IMAGE_REGISTRY,
} from "../../src/emit/templates/utils.js";
import type { HostConfig } from "../../src/types.js";
import { execCapture, execCaptureStdin, execOrThrow } from "../../src/cli/exec.js";
import {
  buildHelmUpgradeArgs,
  ensureValkeySecretHelmOwnership,
  runDeploy,
} from "../../src/cli/deploy.js";
import {
  buildExternalCleanupCommand,
  buildReleaseScopedGcpResources,
  runDestroy,
} from "../../src/cli/destroy.js";
import { runRollback } from "../../src/cli/rollback.js";

// ---------------------------------------------------------------------------
// Shared arbitraries (valid Kubernetes / GCP / OCI identifiers)
// ---------------------------------------------------------------------------

const arbLowerAlpha = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split(""));
const arbLowerAlnum = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split(""));
const arbLowerAlnumHyphen = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-".split(""));

/** Valid release name: ^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$ (1..40 chars). */
const arbReleaseName: fc.Arbitrary<string> = fc.oneof(
  arbLowerAlpha,
  fc
    .tuple(
      arbLowerAlpha,
      fc.string({ unit: arbLowerAlnumHyphen, minLength: 0, maxLength: 38 }),
      arbLowerAlnum,
    )
    .map(([first, mid, last]) => `${first}${mid}${last}`),
  // Explicitly bias boundary lengths (32, 33, 40) that hit GKE cluster/Memorystore truncation.
  fc
    .tuple(
      arbLowerAlpha,
      fc.constantFrom(30, 31, 38),
      fc.string({ unit: arbLowerAlnum, minLength: 38, maxLength: 38 }),
      arbLowerAlnum,
    )
    .map(([first, midLen, pool, last]) => `${first}${pool.slice(0, midLen)}${last}`),
);

/** Valid Kubernetes namespace: ^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$ */
const arbNamespace: fc.Arbitrary<string> = fc.oneof(
  fc.constant("default"),
  fc
    .tuple(
      arbLowerAlnum,
      fc.string({ unit: arbLowerAlnumHyphen, minLength: 0, maxLength: 24 }),
      arbLowerAlnum,
    )
    .map(([first, mid, last]) => `${first}${mid}${last}`),
);

/** Valid Next.js buildId: ^[A-Za-z0-9._-]{1,128}$ */
const arbBuildId: fc.Arbitrary<string> = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/);

/** Valid GCP projectId: ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ (6..30 chars). */
const arbProjectId: fc.Arbitrary<string> = fc
  .tuple(
    arbLowerAlpha,
    fc.string({ unit: arbLowerAlnumHyphen, minLength: 4, maxLength: 20 }),
    arbLowerAlnum,
  )
  .map(([first, mid, last]) => `${first}${mid}${last}`);

/** Valid GCP region: ^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$ */
const arbRegion: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom("us-central1", "us-east1", "europe-west4", "asia-northeast1"),
  fc
    .tuple(
      arbLowerAlpha,
      fc.string({ unit: arbLowerAlnumHyphen, minLength: 1, maxLength: 18 }),
      arbLowerAlnum,
    )
    .map(([first, mid, last]) => `${first}${mid}${last}`),
);

/** Valid GKE cluster name: ^[a-z](?:[-a-z0-9]{0,38}[a-z0-9])?$ */
const arbClusterName: fc.Arbitrary<string> = fc
  .tuple(
    arbLowerAlpha,
    fc.string({ unit: arbLowerAlnumHyphen, minLength: 0, maxLength: 24 }),
    arbLowerAlnum,
  )
  .map(([first, mid, last]) => `${first}${mid}${last}`);

/** Valid pool name (non-reserved): ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ */
const arbPoolName: fc.Arbitrary<string> = fc
  .tuple(
    arbLowerAlpha,
    fc.string({ unit: arbLowerAlnumHyphen, minLength: 0, maxLength: 14 }),
    arbLowerAlnum,
  )
  .map(([first, mid, last]) => `${first}${mid}${last}`)
  .filter((name) => name !== "routing-service");

/** Unique non-empty pool list (up to 18 pools to test the 16-rule Gateway HTTPRoute cap). */
const arbPoolsWithDefault: fc.Arbitrary<{ pools: string[]; defaultPool: string }> = fc
  .uniqueArray(arbPoolName, { minLength: 1, maxLength: 18 })
  .chain((pools) =>
    fc.integer({ min: 0, max: pools.length - 1 }).map((idx) => ({
      pools,
      defaultPool: pools[idx]!,
    })),
  );

const arbDnsLabel: fc.Arbitrary<string> = fc
  .tuple(
    arbLowerAlpha,
    fc.string({ unit: arbLowerAlnumHyphen, minLength: 0, maxLength: 10 }),
    arbLowerAlnum,
  )
  .map(([a, m, z]) => `${a}${m}${z}`);

const arbApexHostname: fc.Arbitrary<string> = fc
  .array(arbDnsLabel, { minLength: 2, maxLength: 4 })
  .map((labels) => labels.join("."));

const arbHostname: fc.Arbitrary<string> = fc.oneof(
  arbApexHostname,
  arbApexHostname.map((host) => `*.${host}`),
);

const arbUniformTlsHosts: fc.Arbitrary<HostConfig[]> = fc
  .tuple(fc.boolean(), fc.uniqueArray(arbHostname, { minLength: 1, maxLength: 4 }))
  .map(([tlsEnabled, hostnames]) =>
    hostnames.map((hostname) => ({ hostname, tls: { enabled: tlsEnabled } })),
  );

const arbMixedTlsHosts: fc.Arbitrary<HostConfig[]> = fc
  .uniqueArray(arbHostname, { minLength: 1, maxLength: 4 })
  .chain((hostnames) =>
    fc
      .array(fc.boolean(), { minLength: hostnames.length, maxLength: hostnames.length })
      .map((flags) => hostnames.map((hostname, i) => ({ hostname, tls: { enabled: flags[i]! } }))),
  );

const arbSecretName: fc.Arbitrary<string> = fc
  .array(arbDnsLabel, { minLength: 1, maxLength: 3 })
  .map((parts) => parts.join("."));

const arbIpv4Cidr: fc.Arbitrary<string> = fc
  .tuple(
    fc.integer({ min: 10, max: 223 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 8, max: 32 }),
  )
  .map(([a, b, c, d, prefix]) => `${a}.${b}.${c}.${d}/${prefix}`);

const arbIpv6Cidr: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom("2001:db8", "fd00:1", "2600:2d00:1"),
    fc.integer({ min: 1, max: 0xffff }).map((n) => n.toString(16)),
    fc.integer({ min: 32, max: 128 }),
  )
  .map(([prefix, group, bits]) => `${prefix}:${group}::/${bits}`);

const arbCidr: fc.Arbitrary<string> = fc.oneof(arbIpv4Cidr, arbIpv6Cidr);

const arbCustomIngressSources: fc.Arbitrary<IngressSourceSet> = fc
  .tuple(
    fc.uniqueArray(arbCidr, { minLength: 0, maxLength: 3 }),
    fc.array(
      fc.record({
        namespace: fc.option(arbNamespace, { nil: undefined }),
        key: fc.constantFrom(
          "app.kubernetes.io/name",
          "app.kubernetes.io/instance",
          "tier",
          "ingress.example.com/role",
        ),
        value: arbDnsLabel,
      }),
      { minLength: 0, maxLength: 2 },
    ),
  )
  .filter(([cidrs, selectors]) => cidrs.length > 0 || selectors.length > 0)
  .map(([cidrs, selectors]) => ({
    cidrs,
    podSelectors: selectors.map((s) => ({
      ...(s.namespace !== undefined ? { namespace: s.namespace } : {}),
      labels: { [s.key]: s.value },
    })),
  }));

const arbGenericOciRegistry: fc.Arbitrary<string> = fc.oneof(
  fc.tuple(arbDnsLabel, arbDnsLabel).map(([org, repo]) => `ghcr.io/${org}/${repo}`),
  fc
    .tuple(fc.integer({ min: 1024, max: 65535 }), arbDnsLabel)
    .map(([port, repo]) => `localhost:${port}/${repo}`),
);

const arbArtifactRegistry: fc.Arbitrary<string> = fc
  .tuple(arbRegion, arbProjectId, arbDnsLabel)
  .map(([loc, proj, repo]) => `${loc}-docker.pkg.dev/${proj}/${repo}`);

const arbRealRegistry: fc.Arbitrary<string> = fc.oneof(arbGenericOciRegistry, arbArtifactRegistry);

const arbManagedCache: fc.Arbitrary<ManagedCacheRequest> = fc
  .record({
    kind: fc.constant("managed" as const),
    region: fc.option(arbRegion, { nil: undefined }),
    sizeGb: fc.integer({ min: 1, max: 300 }),
    tier: fc.constantFrom("BASIC" as const, "STANDARD_HA" as const),
    auth: fc.boolean(),
  })
  .map(({ region, ...rest }) => ({
    ...rest,
    ...(region !== undefined ? { region } : {}),
  }));

const arbRequestTimeout: fc.Arbitrary<string | undefined> = fc.option(
  fc.constantFrom("0s", "500ms", "30s", "1m30s", "1h2m3s4ms"),
  { nil: undefined },
);

const arbFailurePolicy = fc.constantFrom("open" as const, "closed" as const);

const arbCertManagerOptions = fc.record({
  issuerRef: fc
    .record({
      name: arbDnsLabel,
      kind: fc.constantFrom("ClusterIssuer" as const, "Issuer" as const),
      group: fc.option(fc.constantFrom("cert-manager.io", "cas-issuer.jetstack.io"), {
        nil: undefined,
      }),
    })
    .map(({ group, ...rest }) => ({
      ...rest,
      ...(group !== undefined ? { group } : {}),
    })),
});

function buildCustomTelemetrySource(idSuffix: string, namespace: string): TelemetrySource {
  return {
    id: `provider.${idSuffix}`,
    producer: { kind: "ingress-controller", name: idSuffix },
    owner: "operator",
    activation: {
      kind: "otel-operator",
      instrumentation: {
        apiVersion: "opentelemetry.io/v1alpha1",
        resource: "instrumentations",
        name: idSuffix,
        namespace,
      },
    },
    protocols: ["prometheus"],
    propagation: ["tracecontext"],
    signals: [{ kind: "metric", name: "custom_requests_total", instrument: "counter", unit: "1" }],
    workloads: [
      {
        kind: "kubernetes-object",
        object: {
          apiVersion: "apps/v1",
          resource: "deployments",
          name: `${idSuffix}-controller`,
          namespace,
        },
      },
    ],
    attributes: { "adapter_k8s.provider.name": idSuffix },
  };
}

/** Recursively permute object keys deterministically from a seed without touching array order. */
function permuteObjectKeys(value: unknown, seed: number): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item, idx) => permuteObjectKeys(item, seed + idx));
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const rotated = [...keys];
  for (let i = rotated.length - 1; i > 0; i--) {
    const j = Math.abs((seed * 31 + i * 17) | 0) % (i + 1);
    const tmp = rotated[i]!;
    rotated[i] = rotated[j]!;
    rotated[j] = tmp;
  }
  const result: Record<string, unknown> = {};
  for (const key of rotated) {
    result[key] = permuteObjectKeys(record[key], seed + key.length);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Target-matrix compilation scenario generator
// ---------------------------------------------------------------------------

type MatrixScenario = {
  kind: "gke-gateway" | "envoy-gateway-owned" | "envoy-gateway-shared" | "nginx-ingress" | "manual";
  clusterKind: "gke" | "kubernetes";
  releaseName: string;
  namespace: string;
  buildId: string;
  imageRegistry: string;
  pools: string[];
  defaultPool: string;
  failurePolicy: "open" | "closed";
  projectId: string;
  region: string;
  clusterName: string | undefined;
  cache: "none" | "external" | ManagedCacheRequest | undefined;
  hosts: HostConfig[];
  useCertManager: boolean;
  certManager: { issuerRef: { name: string; kind: "ClusterIssuer" | "Issuer"; group?: string } };
  tlsSecretName: string;
  requestTimeout: string | undefined;
  includeCustomTelemetry: boolean;
  includeExtraResource: boolean;
  customIngressSources: IngressSourceSet;
  kubeAccessKind: "unverified" | "kubeconfig-context";
  kubeContextName: string;
  kubeSystemUid: string;
  staticNodeCidrs: string[] | undefined;
  sharedGatewayNamespace: string;
};

const arbMatrixScenario: fc.Arbitrary<MatrixScenario> = fc
  .record({
    kind: fc.constantFrom(
      "gke-gateway" as const,
      "envoy-gateway-owned" as const,
      "envoy-gateway-shared" as const,
      "nginx-ingress" as const,
      "manual" as const,
    ),
    clusterKind: fc.constantFrom("gke" as const, "kubernetes" as const),
    releaseName: arbReleaseName,
    namespace: arbNamespace,
    buildId: arbBuildId,
    imageRegistry: fc.oneof(arbRealRegistry, fc.constant(UNCONFIGURED_IMAGE_REGISTRY)),
    poolSpec: arbPoolsWithDefault,
    failurePolicy: arbFailurePolicy,
    projectId: arbProjectId,
    region: arbRegion,
    clusterName: fc.option(arbClusterName, { nil: undefined }),
    cacheChoice: fc.oneof(
      fc.constant(undefined),
      fc.constant("none" as const),
      fc.constant("external" as const),
      arbManagedCache,
    ),
    uniformHosts: arbUniformTlsHosts,
    mixedHosts: arbMixedTlsHosts,
    useCertManager: fc.boolean(),
    certManager: arbCertManagerOptions,
    tlsSecretName: arbSecretName,
    requestTimeout: arbRequestTimeout,
    includeCustomTelemetry: fc.boolean(),
    includeExtraResource: fc.boolean(),
    customIngressSources: arbCustomIngressSources,
    kubeAccessKind: fc.constantFrom("unverified" as const, "kubeconfig-context" as const),
    kubeContextName: arbDnsLabel.map((s) => `ctx-${s}`),
    kubeSystemUid: fc.uuid(),
    staticNodeCidrs: fc.option(fc.uniqueArray(arbIpv4Cidr, { minLength: 1, maxLength: 2 }), {
      nil: undefined,
    }),
    sharedGatewayNamespace: arbNamespace,
  })
  .map((raw) => {
    // GKE Gateway with gkeNativeRouting requires a GKE cluster.
    const clusterKind = raw.kind === "gke-gateway" ? "gke" : raw.clusterKind;
    // Managed Memorystore cache requires gkeCluster (kubernetesCluster has no managed cache).
    const cache =
      clusterKind === "kubernetes" && typeof raw.cacheChoice === "object"
        ? "external"
        : raw.cacheChoice;
    const hosts =
      raw.kind === "gke-gateway" || raw.kind === "envoy-gateway-owned"
        ? raw.uniformHosts
        : raw.mixedHosts;
    return {
      kind: raw.kind,
      clusterKind,
      releaseName: raw.releaseName,
      namespace: raw.namespace,
      buildId: raw.buildId,
      imageRegistry: raw.imageRegistry,
      pools: raw.poolSpec.pools,
      defaultPool: raw.poolSpec.defaultPool,
      failurePolicy: raw.failurePolicy,
      projectId: raw.projectId,
      region: raw.region,
      clusterName: raw.clusterName,
      cache,
      hosts,
      useCertManager: raw.useCertManager,
      certManager: raw.certManager,
      tlsSecretName: raw.tlsSecretName,
      requestTimeout: raw.requestTimeout,
      includeCustomTelemetry: raw.includeCustomTelemetry,
      includeExtraResource: raw.includeExtraResource,
      customIngressSources: raw.customIngressSources,
      kubeAccessKind: raw.kubeAccessKind,
      kubeContextName: raw.kubeContextName,
      kubeSystemUid: raw.kubeSystemUid,
      staticNodeCidrs: raw.staticNodeCidrs,
      sharedGatewayNamespace: raw.sharedGatewayNamespace,
    };
  });

function buildTargetFromScenario(s: MatrixScenario) {
  const cluster =
    s.clusterKind === "gke"
      ? gkeCluster({
          projectId: s.projectId,
          region: s.region,
          ...(s.clusterName ? { clusterName: s.clusterName } : {}),
        })
      : kubernetesCluster({
          ...(s.kubeAccessKind === "kubeconfig-context"
            ? {
                identity: {
                  kind: "kubernetes-namespace-uid",
                  namespace: "kube-system",
                  uid: s.kubeSystemUid,
                },
                access: { kind: "kubeconfig-context", context: s.kubeContextName },
              }
            : {}),
          ...(s.staticNodeCidrs
            ? {
                network: {
                  podCidrs: { kind: "kubernetes-node-pod-cidrs" },
                  nodeCidrs: { kind: "static", cidrs: s.staticNodeCidrs },
                  missingSourcePolicy: "fail",
                },
              }
            : {}),
        });

  const wantsTls = s.hosts.some((h) => h.tls.enabled);
  let exposure;
  let routing;

  switch (s.kind) {
    case "gke-gateway":
      exposure = gatewayApiExposure({
        className: "gke-l7-global-external-managed",
        hosts: s.hosts,
        ...(wantsTls
          ? s.useCertManager
            ? { certManager: s.certManager }
            : {
                controllerManagedTls: true,
                controllerManagedCertificate: {
                  annotation: "networking.gke.io/certmap",
                  nameSuffix: "-certmap",
                },
              }
          : {}),
        ...(s.requestTimeout ? { requestTimeout: s.requestTimeout } : {}),
        releaseAddresses: [{ type: "NamedAddress", nameSuffix: "-ip" }],
        ingressSources: gkeIngressSources(),
        backendHealth: gkeHealthCheckPolicy(),
      });
      routing = gkeNativeRouting({
        projectId: s.projectId,
        gatewayClassName: "gke-l7-global-external-managed",
      });
      break;
    case "envoy-gateway-owned":
      exposure = gatewayApiExposure({
        className: "eg",
        hosts: s.hosts,
        ...(wantsTls
          ? s.useCertManager
            ? { certManager: s.certManager, tlsSecretName: s.tlsSecretName }
            : { tlsSecretName: s.tlsSecretName }
          : {}),
        ...(s.requestTimeout ? { requestTimeout: s.requestTimeout } : {}),
        ingressSources: envoyGatewayIngressSources({
          namespace: "envoy-gateway-system",
          gatewayClasses: ["eg"],
        }),
      });
      routing = envoyNativeRouting({ gatewayClassName: "eg" });
      break;
    case "envoy-gateway-shared":
      exposure = httpRouteExposure({
        className: "eg",
        parentRefs: [
          { name: "shared-gw", namespace: s.sharedGatewayNamespace, sectionName: "https" },
        ],
        hosts: s.hosts,
        ...(s.requestTimeout ? { requestTimeout: s.requestTimeout } : {}),
        ingressSources: s.customIngressSources,
      });
      routing = envoyNativeRouting({
        gatewayClassName: "eg",
        escapedSlashes: s.sharedGatewayNamespace !== s.namespace ? "external" : "policy",
      });
      break;
    case "nginx-ingress":
      exposure = ingressExposure({
        className: "nginx",
        hosts: s.hosts,
        ...(wantsTls
          ? s.useCertManager
            ? { certManager: s.certManager }
            : { tlsSecretName: s.tlsSecretName }
          : {}),
        ingressSources: s.customIngressSources,
      });
      routing = portableRouting();
      break;
    case "manual":
      exposure = manualExposure({
        hosts: s.hosts,
        ingressSources: s.customIngressSources,
      });
      routing = portableRouting();
      break;
  }

  const resources = [];
  if (s.includeExtraResource || s.includeCustomTelemetry) {
    resources.push(
      defineResourceComponent({
        name: "extra-obs",
        build(ctx) {
          return {
            ...(s.includeExtraResource
              ? {
                  objects: [
                    {
                      apiVersion: "v1",
                      kind: "ConfigMap",
                      resource: "configmaps",
                      metadata: {
                        name: `${ctx.releaseName}-extra-cfg`,
                        namespace: ctx.namespace,
                      },
                      body: { data: { mode: "enabled" } },
                    },
                  ],
                }
              : {}),
            ...(s.includeCustomTelemetry
              ? { telemetry: [buildCustomTelemetrySource("custom-ingress", ctx.namespace)] }
              : {}),
          };
        },
      }),
    );
  }

  const target = defineTarget({ cluster, exposure, routing, resources });
  const context: TargetBuildContext = {
    releaseName: s.releaseName,
    namespace: s.namespace,
    buildId: s.buildId,
    imageRegistry: s.imageRegistry,
    pools: s.pools,
    defaultPool: s.defaultPool,
    failurePolicy: s.failurePolicy,
    ...(s.cache !== undefined ? { cache: s.cache } : {}),
    infrastructure: { projectId: s.projectId, region: s.region },
  };
  return { target, context };
}

// ---------------------------------------------------------------------------
// PART 1: Target-matrix compilation properties
// ---------------------------------------------------------------------------

describe("Target-matrix compilation properties", () => {
  it.prop([arbMatrixScenario, fc.integer({ min: 1, max: 10000 })], { numRuns: 100 })(
    "every valid target-matrix combination compiles to a schema-valid, canonical, invariant-preserving CompositionPlan",
    (scenario, permSeed) => {
      const { target, context } = buildTargetFromScenario(scenario);
      const compiled = compileTarget(target, context);
      const serialized = JSON.parse(JSON.stringify(compiled.plan));

      // 1. Strict schema round-trip (without allowUnconfiguredRegistry for real registries).
      const isRealRegistry = scenario.imageRegistry !== UNCONFIGURED_IMAGE_REGISTRY;
      const reparsed = parseCompositionPlan(
        serialized,
        isRealRegistry ? undefined : { allowUnconfiguredRegistry: true },
      );
      expect(reparsed).toEqual(compiled.plan);

      // 2. Canonical JSON determinism & key-permutation digest stability.
      const canonical1 = canonicalCompositionPlanJson(compiled.plan);
      const digest1 = fingerprintCompositionPlan(compiled.plan);
      const permuted = permuteObjectKeys(serialized, permSeed) as CompositionPlan;
      const canonical2 = canonicalCompositionPlanJson(permuted);
      const digest2 = fingerprintCompositionPlan(permuted);
      expect(canonical2).toBe(canonical1);
      expect(digest2).toBe(digest1);
      if (isRealRegistry) {
        expect(parseAndVerifyCompositionPlan(permuted, digest1)).toEqual(compiled.plan);
      }

      // 3. All contributed K8s objects: namespace containment, valid DNS names, release label, no Secret/*List.
      const objects = compiled.plan.operations.resources.objects;
      for (const manifest of objects) {
        expect(manifest.metadata.namespace).toBe(scenario.namespace);
        expect(manifest.metadata.labels?.[ADAPTER_RELEASE_LABEL]).toBe(scenario.releaseName);
        expect(manifest.kind).not.toBe("Secret");
        expect(manifest.kind).not.toBe("List");
        expect(manifest.kind.endsWith("List")).toBe(false);
        expect(manifest.resource).not.toBe("secrets");
        if (manifest.body) {
          expect(Object.hasOwn(manifest.body, "items")).toBe(false);
          expect(Object.hasOwn(manifest.body, "status")).toBe(false);
        }
        if (manifest.apiVersion === "v1" && manifest.kind === "Service") {
          expect(() => assertSafeServiceName(manifest.metadata.name)).not.toThrow();
        } else if (manifest.apiVersion === "v1" && manifest.kind === "Namespace") {
          expect(() => assertSafeNamespace(manifest.metadata.name)).not.toThrow();
        } else {
          expect(() => assertSafeKubernetesObjectName(manifest.metadata.name)).not.toThrow();
        }
      }

      // Every contributed object is registered in cleanup.kubernetes.contributedObjects.
      expect(compiled.plan.operations.cleanup.kubernetes.contributedObjects).toHaveLength(
        objects.length,
      );
      for (const owned of compiled.plan.operations.cleanup.kubernetes.contributedObjects) {
        expect(owned.ref.namespace).toBe(scenario.namespace);
        expect(owned.ownership.releaseLabel.value).toBe(scenario.releaseName);
      }

      // 4. GKE cluster identity matches GKE access.
      if (scenario.clusterKind === "gke") {
        expect(compiled.plan.target.identity.kind).toBe("gke-resource");
        expect(compiled.plan.target.access.kind).toBe("gke-get-credentials");
        if (
          compiled.plan.target.identity.kind === "gke-resource" &&
          compiled.plan.target.access.kind === "gke-get-credentials"
        ) {
          expect(compiled.plan.target.identity.projectId).toBe(
            compiled.plan.target.access.projectId,
          );
          expect(compiled.plan.target.identity.clusterName).toBe(
            compiled.plan.target.access.clusterName,
          );
          expect(compiled.plan.target.identity.location).toEqual(
            compiled.plan.target.access.location,
          );
        }
      }

      // 5. Routing & fail-closed invariants.
      if (scenario.kind === "nginx-ingress" || scenario.kind === "manual") {
        expect(compiled.plan.operations.routing.protocol).toBe("pool-local-v1");
        expect(compiled.plan.operations.routing.failurePolicy).toBe("closed");
        expect(compiled.routingTier.enabled).toBe(false);
      } else {
        expect(compiled.plan.operations.routing.protocol).toBe("envoy-ext-proc-v3");
        expect(compiled.plan.operations.routing.failurePolicy).toBe(scenario.failurePolicy);
        expect(compiled.routingTier.enabled).toBe(true);
      }

      // 6. EnvoyExtensionPolicy failOpen matches failurePolicy and HTTPRoute respects 16-rule cap.
      for (const manifest of objects) {
        if (manifest.kind === "EnvoyExtensionPolicy") {
          const extProc = (manifest.body?.spec as { extProc?: Array<{ failOpen?: boolean }> })
            ?.extProc;
          expect(extProc?.[0]?.failOpen).toBe(scenario.failurePolicy === "open");
        }
        if (manifest.kind === "HTTPRoute") {
          const rules = (manifest.body?.spec as { rules?: unknown[] })?.rules ?? [];
          expect(rules.length).toBeGreaterThanOrEqual(1);
          expect(rules.length).toBeLessThanOrEqual(16);
        }
      }

      // 7. Managed cache on GKE produces matching gcp-memorystore cleanup operation.
      if (typeof scenario.cache === "object") {
        expect(compiled.plan.operations.cache.kind).toBe("gcp-memorystore");
        if (compiled.plan.operations.cache.kind === "gcp-memorystore") {
          expect(compiled.plan.operations.cleanup.external).toContainEqual({
            kind: "gcp-memorystore",
            projectId: compiled.plan.operations.cache.projectId,
            region: compiled.plan.operations.cache.region,
            name: compiled.plan.operations.cache.name,
          });
        }
      }
    },
  );

  it.prop([arbReleaseName, arbNamespace, arbBuildId, arbRealRegistry, arbPoolsWithDefault], {
    numRuns: 40,
  })(
    "target fingerprint is invariant to the order of resource components, objects, and telemetry",
    (releaseName, namespace, buildId, imageRegistry, { pools, defaultPool }) => {
      const makeObj = (name: string) => ({
        apiVersion: "v1",
        kind: "ConfigMap",
        resource: "configmaps",
        metadata: { name, namespace },
        body: { data: { k: name } },
      });
      const resA = defineResourceComponent({
        name: "res-a",
        build: () => ({
          objects: [makeObj(`${releaseName}-alpha`), makeObj(`${releaseName}-beta`)],
          telemetry: [buildCustomTelemetrySource("alpha-tel", namespace)],
        }),
      });
      const resB = defineResourceComponent({
        name: "res-b",
        build: () => ({
          objects: [makeObj(`${releaseName}-gamma`)],
          telemetry: [buildCustomTelemetrySource("gamma-tel", namespace)],
        }),
      });
      const resAReversed = defineResourceComponent({
        name: "res-a",
        build: () => ({
          objects: [makeObj(`${releaseName}-beta`), makeObj(`${releaseName}-alpha`)],
          telemetry: [buildCustomTelemetrySource("alpha-tel", namespace)],
        }),
      });
      const ctx: TargetBuildContext = {
        releaseName,
        namespace,
        buildId,
        imageRegistry,
        pools,
        defaultPool,
        failurePolicy: "closed",
      };
      const hosts = [{ hostname: "app.example.com", tls: { enabled: false } }];
      const c1 = compileTarget(
        defineTarget({
          cluster: kubernetesCluster(),
          exposure: manualExposure({ hosts }),
          resources: [resA, resB],
        }),
        ctx,
      );
      const c2 = compileTarget(
        defineTarget({
          cluster: kubernetesCluster(),
          exposure: manualExposure({ hosts }),
          resources: [resB, resAReversed],
        }),
        ctx,
      );
      expect(c1.plan.target.fingerprint).toBe(c2.plan.target.fingerprint);
    },
  );

  it.prop(
    [
      arbReleaseName,
      arbNamespace,
      arbBuildId,
      arbRealRegistry,
      arbPoolsWithDefault,
      arbProjectId,
      arbRegion,
      arbUniformTlsHosts,
      arbFailurePolicy,
      fc.option(
        fc.constantFrom("gke-l7-global-external-managed", "gke-l7-regional-external-managed"),
        {
          nil: undefined,
        },
      ),
      fc.oneof(fc.constant("none" as const), fc.constant("external" as const), arbManagedCache),
    ],
    { numRuns: 60 },
  )(
    "legacy provider.gke migration via resolveConfiguredTarget produces valid, schema-compliant plans",
    (
      releaseName,
      namespace,
      buildId,
      imageRegistry,
      { pools, defaultPool },
      projectId,
      region,
      hosts,
      failurePolicy,
      className,
      cache,
    ) => {
      const resolved = resolveConfiguredTarget({
        pools: { default: { routes: ["**"] } },
        provider: {
          gke: {
            gateway: {
              type: "gateway-api",
              className: className ?? "gke-l7-global-external-managed",
              hosts,
            },
          },
        },
      });
      expect(resolved.source).toBe("legacy-provider");
      if (resolved.source === "legacy-provider") {
        expect(resolved.providerName).toBe("gke");
      }
      const compiled = compileTarget(resolved.definition, {
        releaseName,
        namespace,
        buildId,
        imageRegistry,
        pools,
        defaultPool,
        failurePolicy,
        cache,
        infrastructure: { projectId, region },
      });
      const parsed = parseCompositionPlan(JSON.parse(JSON.stringify(compiled.plan)));
      expect(parsed.target.identity.kind).toBe("gke-resource");
      expect(parsed.target.access.kind).toBe("gke-get-credentials");
      expect(parsed.operations.routing.protocol).toBe("envoy-ext-proc-v3");
      expect(parsed.operations.routing.failurePolicy).toBe(failurePolicy);
      expect(parsed.operations.routing.registration?.kind).toBe("gcp-traffic-extension-v1");
      expect(compiled.backendHealth).toEqual({ kind: "gke-health-check-policy" });
    },
  );

  it.prop(
    [
      arbReleaseName,
      arbNamespace,
      arbBuildId,
      arbRealRegistry,
      arbPoolsWithDefault,
      arbUniformTlsHosts,
      arbSecretName,
      arbFailurePolicy,
      fc.option(fc.uniqueArray(arbIpv4Cidr, { minLength: 0, maxLength: 2 }), { nil: undefined }),
    ],
    { numRuns: 50 },
  )(
    "legacy provider.generic migration via resolveConfiguredTarget produces valid plans (including empty nodeCidrs)",
    (
      releaseName,
      namespace,
      buildId,
      imageRegistry,
      { pools, defaultPool },
      hosts,
      tlsSecretName,
      failurePolicy,
      nodeCidrs,
    ) => {
      const wantsTls = hosts.some((h) => h.tls.enabled);
      const resolved = resolveConfiguredTarget({
        pools: { default: { routes: ["**"] } },
        provider: {
          generic: {
            gateway: {
              hosts,
              ...(wantsTls ? { tlsSecretName } : {}),
            },
            ...(nodeCidrs !== undefined ? { nodeCidrs } : {}),
          },
        },
      });
      expect(resolved.source).toBe("legacy-provider");
      const compiled = compileTarget(resolved.definition, {
        releaseName,
        namespace,
        buildId,
        imageRegistry,
        pools,
        defaultPool,
        failurePolicy,
      });
      const parsed = parseCompositionPlan(JSON.parse(JSON.stringify(compiled.plan)));
      expect(parsed.operations.routing.protocol).toBe("envoy-ext-proc-v3");
      expect(parsed.operations.routing.failurePolicy).toBe(failurePolicy);
    },
  );

  it.prop([fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/), arbReleaseName, arbNamespace, arbBuildId], {
    numRuns: 60,
  })(
    "any routing component name accepted by defineRoutingComponent compiles to a valid telemetry source id",
    (componentName, releaseName, namespace, buildId) => {
      const makeRouting = () =>
        defineRoutingComponent({
          name: componentName,
          origin: (ctx) => ({
            kind: "kubernetes-service",
            service: { name: `${ctx.releaseName}-origin`, namespace: ctx.namespace, port: 3000 },
          }),
          build: (ctx) => ({
            plan: {
              protocol: "envoy-ext-proc-v3",
              failurePolicy: ctx.failurePolicy,
              dataplane: { kind: "external-ext-proc", transport: "h2c", readiness: [] },
            },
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
          }),
        });

      const isTelemetrySafe = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(componentName);
      if (!isTelemetrySafe) {
        expect(makeRouting).toThrow(/Invalid target component name/);
        expect(() => assertSafeTelemetryProviderName(componentName)).toThrow(
          /Invalid telemetry provider name/,
        );
        return;
      }

      expect(() => assertSafeTelemetryProviderName(componentName)).not.toThrow();
      const target = defineTarget({
        cluster: kubernetesCluster(),
        exposure: manualExposure({
          hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
        }),
        routing: makeRouting(),
      });
      const compiled = compileTarget(target, {
        releaseName,
        namespace,
        buildId,
        imageRegistry: "ghcr.io/org/app",
        pools: ["default"],
        defaultPool: "default",
        failurePolicy: "closed",
      });
      expect(parseCompositionPlan(JSON.parse(JSON.stringify(compiled.plan)))).toEqual(
        compiled.plan,
      );
    },
  );
});

// ---------------------------------------------------------------------------
// PART 2: CLI orchestration invariants (context pinning, argv safety, secrets)
// ---------------------------------------------------------------------------

interface RecordedCall {
  fn: "execCapture" | "execOrThrow" | "execCaptureStdin";
  cmd: string;
  args: string[];
}

function isGkePinCall(call: RecordedCall): boolean {
  return (
    call.cmd === "gcloud" &&
    call.args[0] === "container" &&
    call.args[1] === "clusters" &&
    call.args[2] === "get-credentials"
  );
}

function isContextReadCall(call: RecordedCall): boolean {
  return call.cmd === "kubectl" && call.args[0] === "config" && call.args[1] === "current-context";
}

function isClusterCall(call: RecordedCall): boolean {
  if (call.cmd === "kubectl" && call.args[0] !== "config") return true;
  if (
    call.cmd === "helm" &&
    ((call.args[0] === "upgrade" && !call.args.includes("--help")) || call.args[0] === "uninstall")
  ) {
    return true;
  }
  return false;
}

const HELM_4_HELP = `
      --create-namespace   if --install is set, create the release namespace
      --force-conflicts    if set server-side apply will force changes against conflicts
      --server-side string    must be "true", "false" or "auto"
`;

function apiDiscoveryResponse(pathname: string): string {
  if (pathname === "/version") return JSON.stringify({ gitVersion: "v1.34.0" });
  if (pathname.startsWith("/api/v1/namespaces/kube-system")) {
    return JSON.stringify({ metadata: { name: "kube-system", uid: "uid-kube-sys" } });
  }
  if (pathname === "/api/v1") {
    return JSON.stringify({
      resources: [
        { name: "services", kind: "Service" },
        { name: "configmaps", kind: "ConfigMap" },
      ],
    });
  }
  if (pathname === "/apis/apps/v1") {
    return JSON.stringify({ resources: [{ name: "deployments", kind: "Deployment" }] });
  }
  if (pathname === "/apis/autoscaling/v2") {
    return JSON.stringify({
      resources: [{ name: "horizontalpodautoscalers", kind: "HorizontalPodAutoscaler" }],
    });
  }
  if (pathname === "/apis/policy/v1") {
    return JSON.stringify({
      resources: [{ name: "poddisruptionbudgets", kind: "PodDisruptionBudget" }],
    });
  }
  if (pathname === "/apis/networking.k8s.io/v1") {
    return JSON.stringify({
      resources: [
        { name: "networkpolicies", kind: "NetworkPolicy" },
        { name: "ingresses", kind: "Ingress" },
      ],
    });
  }
  if (pathname === "/apis/discovery.k8s.io/v1") {
    return JSON.stringify({ resources: [{ name: "endpointslices", kind: "EndpointSlice" }] });
  }
  return JSON.stringify({ resources: [] });
}

function writeProjectFixture(options: {
  dir: string;
  releaseName: string;
  namespace: string;
  buildId: string;
  registry: string;
  pools: string[];
  defaultPool: string;
  infra?: Record<string, unknown>;
  plan?: CompositionPlan;
  provider?: string;
  cacheEnabled?: boolean;
}): void {
  const k8sDir = path.join(options.dir, ".k8s-adapter");
  const outDir = path.join(k8sDir, "output");
  mkdirSync(outDir, { recursive: true });
  if (options.infra) {
    writeFileSync(path.join(k8sDir, "infrastructure.json"), JSON.stringify(options.infra, null, 2));
  }
  const metadata: Record<string, unknown> = {
    buildId: options.buildId,
    pools: options.pools,
    defaultPool: options.defaultPool,
    namespace: options.namespace,
    containerRegistry: options.registry,
    cacheEnabled: options.cacheEnabled ?? false,
    cacheManaged: false,
    ...(options.provider ? { provider: options.provider } : {}),
  };
  if (options.plan) {
    const planJson = canonicalCompositionPlanJson(options.plan);
    const planDigest = fingerprintCompositionPlan(options.plan);
    writeFileSync(path.join(outDir, "composition-plan.json"), planJson);
    metadata.compositionPlan = {
      digest: planDigest,
      targetFingerprint: options.plan.target.fingerprint,
    };
  }
  writeFileSync(path.join(outDir, "build-metadata.json"), JSON.stringify(metadata, null, 2));
}

describe("CLI orchestration invariants (context pinning, argv safety, secret hygiene)", () => {
  const createdDirs: string[] = [];
  let savedConfigVariant: string | undefined;

  beforeEach(() => {
    savedConfigVariant = process.env.ADAPTER_K8S_CONFIG;
    delete process.env.ADAPTER_K8S_CONFIG;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(execCapture).mockReset();
    vi.mocked(execOrThrow).mockReset();
    vi.mocked(execCaptureStdin).mockReset();
  });

  afterEach(() => {
    if (savedConfigVariant === undefined) delete process.env.ADAPTER_K8S_CONFIG;
    else process.env.ADAPTER_K8S_CONFIG = savedConfigVariant;
    vi.restoreAllMocks();
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTmpDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-prop-"));
    createdDirs.push(dir);
    return dir;
  }

  const arbPinScenario = fc.record({
    command: fc.constantFrom("destroy" as const, "rollback" as const, "deploy" as const),
    mode: fc.constantFrom(
      "gke-plan" as const,
      "kubeconfig-context-plan" as const,
      "legacy-gke" as const,
    ),
    pinFails: fc.boolean(),
    releaseName: arbReleaseName,
    namespace: arbNamespace,
    buildId: arbBuildId,
    projectId: arbProjectId,
    region: arbRegion,
    clusterName: fc.option(arbClusterName, { nil: undefined }),
    kubeContext: arbDnsLabel.map((s) => `ctx-${s}`),
  });

  it.prop([arbPinScenario], { numRuns: 60 })(
    "Invariant #6: destroy, rollback, and deploy pin/verify cluster context BEFORE any kubectl/helm cluster operation and fail closed when pinning fails",
    async (s) => {
      const dir = makeTmpDir();
      const calls: RecordedCall[] = [];
      const registry = `${s.region}-docker.pkg.dev/${s.projectId}/nextjs`;
      const effectiveClusterName = s.clusterName ?? defaultGkeClusterName(s.releaseName);

      let plan: CompositionPlan | undefined;
      if (s.mode === "gke-plan") {
        plan = compileTarget(
          defineTarget({
            cluster: gkeCluster({
              projectId: s.projectId,
              region: s.region,
              ...(s.clusterName ? { clusterName: s.clusterName } : {}),
            }),
            exposure: manualExposure({
              hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
            }),
          }),
          {
            releaseName: s.releaseName,
            namespace: s.namespace,
            buildId: s.buildId,
            imageRegistry: registry,
            pools: ["default"],
            defaultPool: "default",
            failurePolicy: "closed",
          },
        ).plan;
      } else if (s.mode === "kubeconfig-context-plan") {
        plan = compileTarget(
          defineTarget({
            cluster: kubernetesCluster({
              identity: {
                kind: "kubernetes-namespace-uid",
                namespace: "kube-system",
                uid: "uid-kube-sys",
              },
              access: { kind: "kubeconfig-context", context: s.kubeContext },
            }),
            exposure: manualExposure({
              hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
            }),
          }),
          {
            releaseName: s.releaseName,
            namespace: s.namespace,
            buildId: s.buildId,
            imageRegistry: registry,
            pools: ["default"],
            defaultPool: "default",
            failurePolicy: "closed",
          },
        ).plan;
      }

      writeProjectFixture({
        dir,
        releaseName: s.releaseName,
        namespace: s.namespace,
        buildId: s.buildId,
        registry,
        pools: ["default"],
        defaultPool: "default",
        infra:
          s.mode === "kubeconfig-context-plan"
            ? { containerRegistry: registry, namespace: s.namespace }
            : {
                projectId: s.projectId,
                region: s.region,
                containerRegistry: registry,
                namespace: s.namespace,
              },
        ...(plan !== undefined ? { plan } : {}),
        ...(s.mode === "legacy-gke" ? { provider: "gke" } : {}),
      });

      vi.mocked(execOrThrow).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execOrThrow", cmd, args: [...args] });
        if (cmd === "gcloud" && args[0] === "container" && args[2] === "get-credentials") {
          if (s.pinFails) throw new Error("get-credentials failed");
          return;
        }
        throw new Error(`unexpected execOrThrow: ${cmd} ${args.join(" ")}`);
      });

      vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execCapture", cmd, args: [...args] });
        if (cmd === "helm" && args[0] === "upgrade" && args[1] === "--help") {
          return { exitCode: 0, stdout: HELM_4_HELP, stderr: "" };
        }
        if (cmd === "gcloud" && args[0] === "config" && args[1] === "get-value") {
          return { exitCode: 0, stdout: `${s.projectId}\n`, stderr: "" };
        }
        if (cmd === "gcloud" && args[0] === "container" && args[2] === "get-credentials") {
          return s.pinFails
            ? { exitCode: 1, stdout: "", stderr: "PERMISSION_DENIED" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "kubectl" && args[0] === "config" && args[1] === "current-context") {
          return {
            exitCode: 0,
            stdout: s.pinFails ? "wrong-context\n" : `${s.kubeContext}\n`,
            stderr: "",
          };
        }
        if (cmd === "kubectl" && args[0] === "get" && args[1] === "--raw") {
          return { exitCode: 0, stdout: apiDiscoveryResponse(args[2]!), stderr: "" };
        }
        if (cmd === "gcloud" && args[0] === "container" && args[2] === "describe") {
          const fmt = args.find((a) => a.startsWith("--format=")) ?? "";
          if (fmt.includes("subnetwork")) return { exitCode: 0, stdout: "default\n", stderr: "" };
          return { exitCode: 0, stdout: "10.16.0.0/14|IPV4|\n", stderr: "" };
        }
        if (cmd === "gcloud" && args[0] === "compute" && args[2] === "subnets") {
          return { exitCode: 0, stdout: "10.128.0.0/20\n", stderr: "" };
        }
        if (cmd === "gcloud" && args[0] === "container" && args[1] === "node-pools") {
          return { exitCode: 1, stdout: "", stderr: "Autopilot" };
        }
        if (cmd === "kubectl" && args[0] === "get" && args[1] === "nodes") {
          if (args.includes("json")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ items: [{ spec: { podCIDR: "10.244.0.0/24" } }] }),
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "10.0.0.1\n", stderr: "" };
        }
        if (cmd === "kubectl" && args[0] === "get" && args[1] === "configmap") {
          // Stop deploy/rollback cleanly after proving a cluster read occurred post-pin.
          if (s.command === "deploy") {
            return { exitCode: 1, stdout: "", stderr: "stop-after-first-cluster-read" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "kubectl" && args[0] === "get" && args.includes("json")) {
          return { exitCode: 0, stdout: JSON.stringify({ items: [] }), stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      let threw = false;
      try {
        if (s.command === "destroy") {
          await runDestroy({ projectDir: dir, releaseName: s.releaseName, yes: true });
        } else if (s.command === "rollback") {
          await runRollback({ projectDir: dir, releaseName: s.releaseName, yes: true });
        } else {
          await runDeploy({
            projectDir: dir,
            releaseName: s.releaseName,
            skipBuild: true,
            skipPush: true,
            yes: true,
          });
        }
      } catch {
        threw = true;
      }

      const pinIdx = calls.findIndex((c) =>
        s.mode === "kubeconfig-context-plan" ? isContextReadCall(c) : isGkePinCall(c),
      );
      expect(pinIdx).toBeGreaterThanOrEqual(0);

      if (s.mode !== "kubeconfig-context-plan") {
        const pinCall = calls[pinIdx]!;
        const expectedCluster =
          s.mode === "gke-plan" ? effectiveClusterName : defaultGkeClusterName(s.releaseName);
        expect(pinCall.args).toContain(expectedCluster);
        expect(pinCall.args).toContain(s.region);
        expect(pinCall.args).toContain(s.projectId);
      }

      const clusterIndices = calls
        .map((c, idx) => (isClusterCall(c) ? idx : -1))
        .filter((idx) => idx >= 0);

      if (s.pinFails) {
        expect(threw).toBe(true);
        // Zero cluster kubectl/helm calls may run if pinning/context verification failed.
        expect(clusterIndices).toEqual([]);
      } else {
        // Every cluster call ran strictly AFTER context pinning, and at least one occurred.
        expect(clusterIndices.length).toBeGreaterThan(0);
        for (const idx of clusterIndices) {
          expect(idx).toBeGreaterThan(pinIdx);
        }
      }
    },
  );

  it.prop(
    [
      fc.constantFrom("destroy" as const, "rollback" as const, "deploy" as const),
      arbReleaseName,
      arbNamespace,
      arbBuildId,
      arbProjectId,
      arbRegion,
    ],
    { numRuns: 30 },
  )(
    "L13: dryRun never mutates kubeconfig or invokes cluster kubectl/gcloud/helm commands",
    async (command, releaseName, namespace, buildId, projectId, region) => {
      const dir = makeTmpDir();
      const calls: RecordedCall[] = [];
      const registry = `${region}-docker.pkg.dev/${projectId}/nextjs`;

      // Give rollback/deploy distinct non-colliding buildIds so dry-run walks its full path
      // without tripping the 59-char HPA suffix truncation guard on 40-char release names.
      const currBuildId = `c-${buildId.slice(0, 12)}`;
      const prevBuildId = `p-${buildId.slice(0, 12)}`;
      writeProjectFixture({
        dir,
        releaseName,
        namespace,
        buildId: currBuildId,
        registry,
        pools: ["default"],
        defaultPool: "default",
        infra: { projectId, region, containerRegistry: registry, namespace },
        provider: "gke",
      });
      writeFileSync(
        path.join(dir, ".k8s-adapter", "state.json"),
        JSON.stringify(
          command === "deploy"
            ? {
                buildId: prevBuildId,
                previousBuildId: null,
                poolTopologies: { [prevBuildId]: ["default"] },
              }
            : {
                buildId: currBuildId,
                previousBuildId: prevBuildId,
                poolTopologies: { [currBuildId]: ["default"], [prevBuildId]: ["default"] },
              },
        ),
      );

      vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execCapture", cmd, args: [...args] });
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      vi.mocked(execOrThrow).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execOrThrow", cmd, args: [...args] });
      });

      if (command === "destroy") {
        await runDestroy({ projectDir: dir, releaseName, dryRun: true });
      } else if (command === "rollback") {
        await runRollback({ projectDir: dir, releaseName, dryRun: true });
      } else {
        await runDeploy({
          projectDir: dir,
          releaseName,
          skipBuild: true,
          skipPush: true,
          dryRun: true,
        });
      }

      expect(calls).toEqual([]);
    },
  );

  const arbUnsafeArgvToken: fc.Arbitrary<string> = fc.oneof(
    fc.constantFrom(
      "--all-namespaces",
      "-n",
      "foo;id",
      "x&calc",
      "../escape",
      "UPPERCASE",
      "a b",
      "a\nb",
      "a,b=c",
      "9starts-with-digit",
      "-leading-hyphen",
      "trailing-hyphen-",
    ),
    fc.stringMatching(/^[a-z]{41,50}$/), // > 40 chars (invalid releaseName / GKE cluster name)
  );

  it.prop([arbUnsafeArgvToken], { numRuns: 30 })(
    "runDestroy rejects unsafe releaseName and unsafe infrastructure fields before invoking any subprocess",
    async (badValue) => {
      const dir = makeTmpDir();
      const calls: RecordedCall[] = [];
      vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execCapture", cmd, args: [...args] });
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      vi.mocked(execOrThrow).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execOrThrow", cmd, args: [...args] });
      });

      await expect(
        runDestroy({ projectDir: dir, releaseName: badValue, yes: true }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);

      // Also reject unsafe projectId in infrastructure.json before any subprocess.
      mkdirSync(path.join(dir, ".k8s-adapter"), { recursive: true });
      writeFileSync(
        path.join(dir, ".k8s-adapter", "infrastructure.json"),
        JSON.stringify({ projectId: badValue, region: "us-central1" }),
      );
      await expect(
        runDestroy({ projectDir: dir, releaseName: "safe-app", yes: true }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );

  it.prop([arbUnsafeArgvToken], { numRuns: 30 })(
    "runRollback rejects unsafe releaseName on unpinned/legacy targets before invoking any subprocess",
    async (badReleaseName) => {
      const dir = makeTmpDir();
      const calls: RecordedCall[] = [];
      vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execCapture", cmd, args: [...args] });
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      vi.mocked(execOrThrow).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execOrThrow", cmd, args: [...args] });
      });

      // Legacy non-GKE project (no composition plan, no projectId/region):
      mkdirSync(path.join(dir, ".k8s-adapter"), { recursive: true });
      writeFileSync(
        path.join(dir, ".k8s-adapter", "infrastructure.json"),
        JSON.stringify({ containerRegistry: "ghcr.io/org/app", namespace: "default" }),
      );

      await expect(
        runRollback({ projectDir: dir, releaseName: badReleaseName, yes: true }),
      ).rejects.toThrow();
      // No cluster kubectl command should ever receive the unvalidated releaseName.
      const clusterCalls = calls.filter(isClusterCall);
      expect(clusterCalls).toEqual([]);
    },
  );

  it.prop([arbUnsafeArgvToken], { numRuns: 30 })(
    "buildHelmUpgradeArgs and runDeploy validate releaseName at the point of consumption",
    async (badReleaseName) => {
      expect(() =>
        buildHelmUpgradeArgs({
          releaseName: badReleaseName,
          chartPath: "/tmp/chart",
          buildId: "build-1",
          registry: "ghcr.io/org/app",
          previousBuildId: null,
        }),
      ).toThrow();

      const dir = makeTmpDir();
      const calls: RecordedCall[] = [];
      vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execCapture", cmd, args: [...args] });
        return { exitCode: 0, stdout: HELM_4_HELP, stderr: "" };
      });
      writeProjectFixture({
        dir,
        releaseName: "safe-app",
        namespace: "default",
        buildId: "build-1",
        registry: "ghcr.io/org/app",
        pools: ["default"],
        defaultPool: "default",
        infra: { containerRegistry: "ghcr.io/org/app", namespace: "default" },
        provider: "generic",
      });

      await expect(
        runDeploy({
          projectDir: dir,
          releaseName: badReleaseName,
          skipBuild: true,
          skipPush: true,
          dryRun: true,
        }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );

  it.prop([arbUnsafeArgvToken], { numRuns: 30 })(
    "buildReleaseScopedGcpResources and buildExternalCleanupCommand validate operator values at the point of consumption",
    (badProjectId) => {
      expect(() => buildReleaseScopedGcpResources("safe-app", badProjectId)).toThrow();
      expect(() =>
        buildExternalCleanupCommand({
          kind: "gcp-global-address",
          projectId: badProjectId,
          name: "safe-addr",
        }),
      ).toThrow();
    },
  );

  it.prop(
    [
      arbReleaseName,
      arbNamespace,
      fc.stringMatching(/^[1-9][0-9]{1,8}$/),
      fc.constantFrom(
        "absent" as const,
        "owned" as const,
        "legacy-adoptable" as const,
        "foreign-owner" as const,
        "partial-owner" as const,
        "mismatched-identity" as const,
        "missing-rv" as const,
      ),
      fc.stringMatching(/^secret-[A-Za-z0-9]{16,32}$/),
    ],
    { numRuns: 60 },
  )(
    "ensureValkeySecretHelmOwnership enforces atomic ownership invariants and never requests or places secret data on argv",
    async (releaseName, namespace, rv, state, secretToken) => {
      const secretName = `${releaseName}-valkey`;
      const calls: RecordedCall[] = [];

      vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execCapture", cmd, args: [...args] });
        if (args[0] === "get") {
          switch (state) {
            case "absent":
              return { exitCode: 0, stdout: "", stderr: "" };
            case "owned":
              return {
                exitCode: 0,
                stdout: `${secretName}|Opaque|${releaseName}|valkey-secret|Helm|${releaseName}|${namespace}|${rv}`,
                stderr: "",
              };
            case "legacy-adoptable":
              return {
                exitCode: 0,
                stdout: `${secretName}|Opaque|${releaseName}|valkey-secret||||${rv}`,
                stderr: "",
              };
            case "foreign-owner":
              return {
                exitCode: 0,
                stdout: `${secretName}|Opaque|${releaseName}|valkey-secret|Helm|other-rel|${namespace}|${rv}`,
                stderr: "",
              };
            case "partial-owner":
              return {
                exitCode: 0,
                stdout: `${secretName}|Opaque|${releaseName}|valkey-secret|Helm|||${rv}`,
                stderr: "",
              };
            case "mismatched-identity":
              return {
                exitCode: 0,
                stdout: `${secretName}|Opaque|${releaseName}|other-component||||${rv}`,
                stderr: "",
              };
            case "missing-rv":
              return {
                exitCode: 0,
                stdout: `${secretName}|Opaque|${releaseName}|valkey-secret||||`,
                stderr: "",
              };
          }
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      if (state === "absent" || state === "owned" || state === "legacy-adoptable") {
        const result = await ensureValkeySecretHelmOwnership(releaseName, namespace);
        expect(result).toBe(state === "legacy-adoptable" ? "adopted" : state);
        if (state === "legacy-adoptable") {
          expect(calls).toHaveLength(2);
          const patchCall = calls[1]!;
          expect(patchCall.args[0]).toBe("patch");
          const patchPayload = JSON.parse(patchCall.args[patchCall.args.indexOf("-p") + 1]!);
          expect(patchPayload.metadata.resourceVersion).toBe(rv);
          expect(patchPayload.metadata.labels["app.kubernetes.io/managed-by"]).toBe("Helm");
          expect(patchPayload.metadata.annotations["meta.helm.sh/release-name"]).toBe(releaseName);
          expect(patchPayload.metadata.annotations["meta.helm.sh/release-namespace"]).toBe(
            namespace,
          );
        } else {
          expect(calls).toHaveLength(1);
        }
      } else {
        await expect(ensureValkeySecretHelmOwnership(releaseName, namespace)).rejects.toThrow();
        // Never patch on rejected/ambiguous ownership or missing resourceVersion.
        expect(calls.filter((c) => c.args[0] === "patch")).toEqual([]);
      }

      // Never read `.data` in jsonpath, and never expose any secret token on argv.
      for (const call of calls) {
        const joined = call.args.join(" ");
        expect(joined).not.toContain(".data");
        expect(joined).not.toContain(secretToken);
      }
    },
  );

  it.prop(
    [
      arbReleaseName,
      arbNamespace,
      arbProjectId,
      arbRegion,
      fc.stringMatching(/^valkey-pw-[A-Za-z0-9]{20,32}$/),
      fc.stringMatching(/^dispatch-sec-[A-Za-z0-9]{20,32}$/),
    ],
    { numRuns: 30 },
  )(
    "secret material staged on disk never leaks onto any subprocess argv during destroy or rollback",
    async (releaseName, namespace, projectId, region, valkeyPassword, dispatchSecret) => {
      const dir = makeTmpDir();
      const calls: RecordedCall[] = [];
      const registry = `${region}-docker.pkg.dev/${projectId}/nextjs`;
      writeProjectFixture({
        dir,
        releaseName,
        namespace,
        buildId: "c-build1",
        registry,
        pools: ["default"],
        defaultPool: "default",
        infra: { projectId, region, containerRegistry: registry, namespace },
        provider: "gke",
      });
      const templatesDir = path.join(dir, ".k8s-adapter", "output", "chart", "templates");
      mkdirSync(templatesDir, { recursive: true });
      writeFileSync(
        path.join(templatesDir, "valkey-secret.yaml"),
        `kind: Secret\ndata:\n  password: ${valkeyPassword}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        path.join(templatesDir, "internal-secret.yaml"),
        `kind: Secret\ndata:\n  token: ${dispatchSecret}\n`,
        { mode: 0o600 },
      );

      vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execCapture", cmd, args: [...args] });
        if (cmd === "kubectl" && args[0] === "get" && args.includes("json")) {
          if (args[1] === "configmap") return { exitCode: 0, stdout: "", stderr: "" };
          return { exitCode: 0, stdout: JSON.stringify({ items: [] }), stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      vi.mocked(execOrThrow).mockImplementation(async (cmd, args) => {
        calls.push({ fn: "execOrThrow", cmd, args: [...args] });
      });

      await runDestroy({ projectDir: dir, releaseName, yes: true });
      await expect(runRollback({ projectDir: dir, releaseName, yes: true })).rejects.toThrow(
        /No previous build/,
      );

      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        const flat = call.args.join(" ");
        expect(flat).not.toContain(valkeyPassword);
        expect(flat).not.toContain(dispatchSecret);
      }
    },
  );
});
