// src/emit/helm.ts
import { createHash } from "node:crypto";
import { resolveK8sNamespace, sanitizeK8sName } from "./templates/utils.js";
import type { K8sAdapterConfig, PoolDefinition, RoutingManifest } from "../types.js";
import { renderChartYaml } from "./templates/chart-yaml.js";
import { renderInternalSecret } from "./templates/internal-secret.js";
import { renderValkeySecret } from "./templates/valkey-secret.js";
import { renderValuesYaml } from "./templates/values-yaml.js";
import { renderDeployment } from "./templates/deployment.js";
import { renderRetentionCleanup } from "./templates/retention-cleanup.js";
import { renderLifecycleServiceAccountAdmission } from "./templates/service-account-admission.js";
import { renderService, renderActiveService, renderOriginService } from "./templates/service.js";
import { renderHPA } from "./templates/hpa.js";
import {
  renderRoutingManifestConfigMap,
  renderRoutingManifestSnapshotConfigMap,
} from "./templates/routing-manifest-configmap.js";
import { renderRoutingServiceDeployment } from "./templates/routing-service-deployment.js";
import { renderRoutingServiceService } from "./templates/routing-service-service.js";
import { renderRoutingServiceHPA } from "./templates/routing-service-hpa.js";
import { renderNetworkPolicies } from "./templates/network-policy.js";
import { resolveProvider } from "../providers/index.js";
import { gkeProvider } from "../providers/gke.js";
import type { CompiledKubernetesTarget } from "../target/types.js";
import { renderComposedResources } from "./templates/composed-resources.js";
import { isNativePoolRoutingRoute } from "./native-pool-routing.js";
import { renderCompositionPlanConfigMap } from "./templates/composition-plan-configmap.js";
import {
  DEFAULT_TARGET_PLATFORM,
  targetArchitecture,
  type TargetPlatform,
} from "../target-platform.js";

/**
 * Chart files that carry secret material. The write site (adapter.ts) MUST create these
 * with mode 0600 — they hold the internal dispatch secret / Valkey AUTH and must not be
 * group/world-readable on disk. Single source of truth lives here, next to where the
 * files are generated.
 */
export const SECRET_CHART_FILES: ReadonlySet<string> = new Set([
  "templates/internal-secret.yaml",
  "templates/valkey-secret.yaml",
]);

/**
 * S25 (SECURITY). The set above is a hardcoded pair matched by exact filename, and adapter.ts
 * picks mode 0600 from membership in it — so a THIRD secret-bearing template would land 0644
 * with nothing failing anywhere. Verify it against the rendered content instead of trusting
 * the list to be maintained: every emitted template whose body declares `kind: Secret` must be
 * in the set, and every member must actually be one. Same shape as
 * assertCacheKeyClassification — a new file is a loud build failure, not a silent downgrade.
 */
export function assertSecretChartFilesComplete(files: Record<string, string>): void {
  const declaresSecret = (body: string): boolean => /^kind:\s*["']?Secret["']?\s*$/m.test(body);
  for (const [name, body] of Object.entries(files)) {
    if (!name.startsWith("templates/")) continue;
    if (declaresSecret(body) && !SECRET_CHART_FILES.has(name)) {
      throw new Error(
        `Chart template "${name}" renders a Kubernetes Secret but is not listed in ` +
          `SECRET_CHART_FILES (emit/helm.ts), so it would be written world-readable ` +
          `(0644) instead of 0600. Add it to the set.`,
      );
    }
  }
  for (const name of SECRET_CHART_FILES) {
    const body = files[name];
    if (body !== undefined && !declaresSecret(body)) {
      throw new Error(
        `"${name}" is listed in SECRET_CHART_FILES but no longer renders a Secret. Remove it ` +
          `so the list keeps meaning "these files hold credentials".`,
      );
    }
  }
}

export function generateHelmChart({
  pools,
  buildId,
  nextVersion,
  targetPlatform = DEFAULT_TARGET_PLATFORM,
  config,
  imageRegistry,
  routingManifest,
  releaseName = "nextjs",
  namespace,
  extensionChainJson,
  routingFailOpen,
  infrastructure,
  internalSecret,
  imageDigests,
  deploymentId,
  compiledTarget,
}: {
  pools: Map<string, PoolDefinition>;
  buildId: string;
  nextVersion: string;
  targetPlatform?: TargetPlatform;
  config: K8sAdapterConfig;
  imageRegistry: string;
  routingManifest: RoutingManifest;
  releaseName?: string;
  namespace?: string;
  extensionChainJson?: string;
  /** Mirrors the GCP callout failOpen to the server (ROUTING_FAIL_OPEN) for a consistent policy. */
  routingFailOpen?: boolean;
  infrastructure?: { projectId?: string; region?: string };
  /** next.config `deploymentId`, rendered as NEXT_DEPLOYMENT_ID into pool + routing pods. */
  deploymentId?: string;
  /**
   * Shared secret authenticating internal dispatch headers between the routing service and the
   * pools. Both deployments read it from the rendered Secret, so they always agree.
   *
   * REQUIRED (N50, review #20): this used to be `internalSecret ?? randomBytes(32)`, and
   * adapter.ts never passed a value — so every chart render minted a NEW secret. Two
   * consequences: (1) regenerating the chart for an unchanged build produced a different
   * chart, which defeats the only audit for invariant 5 ("clean chart regeneration" — diff
   * the regenerated chart against what was applied); (2) worse, the rotated Secret is
   * applied while the CURRENTLY-SERVING pods still hold the old value, so for the whole
   * rollout window they stop trusting the routing service's dispatch headers and re-run
   * middleware locally — middleware executes TWICE per request, which is not neutral for
   * rate-limit counters or analytics. Making it a required argument means no render can
   * invent one; the caller derives it deterministically per build (adapter.ts
   * deriveInternalSecret: HMAC of the build id under an operator-held key).
   */
  internalSecret: string;
  /**
   * N72 (templates-agent handoff). Immutable image digests (`sha256:<64 hex>`) for the
   * emitted Deployments — keyed by pool name, plus `routingService` for the ext_proc tier.
   * When a digest is supplied the rendered pod template references
   * `<registry>/<repo>@sha256:…` with `imagePullPolicy: IfNotPresent`; without it the
   * reference is the mutable build-id TAG with `imagePullPolicy: Always`, so a retag can
   * never be silently served from a node's cached layer.
   *
   * Nothing supplies these at BUILD time and nothing can: `next build` runs before
   * `docker build`/`docker push`, so no digest exists yet. This is the seam for the
   * deploy-side resolve-after-push step (see the handoff note in adapter.ts) — the chart
   * must be re-rendered, or the digests injected, only once the images are pushed.
   */
  imageDigests?: Record<string, string>;
  /** Validated build-time target composition. Required when `config.target` is used. */
  compiledTarget?: CompiledKubernetesTarget;
}): Record<string, string> {
  const files: Record<string, string> = {};
  const provider = config.provider ? resolveProvider(config) : undefined;
  if (!provider && !compiledTarget) {
    throw new Error("generateHelmChart requires compiledTarget when config.target is used");
  }
  const defaultPool =
    compiledTarget?.defaultPool ?? (pools.keys().next().value as string | undefined);
  if (!defaultPool) throw new Error("generateHelmChart requires at least one pool");
  // Registry pull auth: stamped on EVERY pod-creating template (pool Deployments, the
  // routing tier, and the registration Job via the provider seam) — a private registry
  // that only some pods can pull from is ImagePullBackOff on the rest.
  const pullSecrets = config.imagePullSecrets;
  // Backend health belongs to the exposure's origin, not to routing registration. A GKE
  // traffic extension can be paired with a different exposure, and portable routing can
  // still sit behind a GKE Gateway. Only the explicit exposure capability selects the CRD.
  const emitsOriginHealthCheckPolicy = compiledTarget
    ? compiledTarget.backendHealth?.kind === "gke-health-check-policy"
    : false;
  const emitsLegacyPoolHealthCheckPolicies = !compiledTarget && provider!.emitsHealthCheckPolicyCrd;
  const secret = internalSecret;
  // N87: per-BUILD Secret name (and therefore one Secret per live build, annotated
  // `helm.sh/resource-policy: keep`). The FILENAME stays `templates/internal-secret.yaml`
  // so SECRET_CHART_FILES / assertSecretChartFilesComplete above are unaffected and the
  // file still lands mode 0600.
  files["templates/internal-secret.yaml"] = renderInternalSecret({ releaseName, buildId, secret });
  // BYO cache: emit the Valkey connection Secret from config. Managed Memorystore instead
  // creates this Secret imperatively at deploy time (URL known only after provisioning).
  if (config.cache?.enabled && config.cache.url) {
    files["templates/valkey-secret.yaml"] = renderValkeySecret({
      releaseName,
      url: config.cache.url,
      ...(config.cache.password ? { password: config.cache.password } : {}),
    });
  }
  // N50 (review #23). Helm validates chart.metadata.version as STRICT SemVer 2.0.0 on
  // every invocation (`template`, `upgrade`, `rollback`) — i.e. after the build and the
  // image push. The prerelease suffix is derived from the build id, and SemVer's rules on
  // prerelease identifiers are narrower than they look:
  //   - a purely NUMERIC identifier may not have a leading zero, so a date-style build id
  //     ("2026.07.25") rendered `0.1.0-2026.07.25` → real helm:
  //     `Error: validation: chart.metadata.version "0.1.0-2026.07.25" is invalid`, exit 1,
  //     on EVERY deploy;
  //   - no identifier may be empty, so a trailing `.` ("1.2.", which the old
  //     `.slice(0, 32)` could also produce by cutting on a dot) was equally fatal.
  // BUILD_ID_RE deliberately permits `.`, and date/git-describe style ids are a documented
  // pattern here, so this was reachable from a one-line `generateBuildId`.
  // Fix: build the suffix from [a-z0-9] only (every other run collapses to a single `-`,
  // which is legal INSIDE an identifier) and always append `b<8-hex build-id digest>`. The
  // digest keeps ids that collapse to the same suffix distinct, and its leading letter
  // guarantees the identifier is never purely numeric — so the leading-zero rule can never
  // bite again, whatever the build id.
  const buildIdDigest = createHash("sha256").update(buildId).digest("hex").slice(0, 8);
  const safeVersionSuffix = buildId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    // Cap BEFORE stripping the trailing hyphen — the slice can land on one.
    .slice(0, 22)
    .replace(/-+$/, "");

  files["Chart.yaml"] = renderChartYaml({
    name: releaseName,
    version: `0.1.0-${[safeVersionSuffix, `b${buildIdDigest}`].filter(Boolean).join("-")}`,
  });
  files["values.yaml"] = renderValuesYaml({
    pools,
    buildId,
    nextVersion,
    targetPlatform,
    config,
    imageRegistry,
    defaultPool,
    nativePoolRoutingSupported:
      compiledTarget?.plan.operations.resources.objects.some(isNativePoolRoutingRoute) === true,
  });

  // Routing and Config
  const routingManifestJson = JSON.stringify(routingManifest, null, 2);
  files["templates/routing-manifest-configmap.yaml"] = renderRoutingManifestConfigMap({
    releaseName,
    routingManifestJson,
  });
  // PER-BUILD manifest CM — the one the routing Deployment actually mounts (2026-07-30).
  // The stable CM above is kept for compatibility: pre-change retained renders and the
  // revert path still reference it, and it costs one small object per release.
  files["templates/routing-manifest-snapshot-configmap.yaml"] =
    renderRoutingManifestSnapshotConfigMap({
      releaseName,
      buildId,
      routingManifestJson,
    });

  // The ingress tier (Gateway + route + any CDN attachment) is the first seam to move behind
  // the provider interface — see plans/multi-provider-aks-eks-generic.md. Emitting nothing when
  // no gateway is configured stays the provider's decision, not this caller's.
  if (compiledTarget) {
    // GKE attaches only one backend policy per Service. An exposure's explicit
    // policy owns the whole backend configuration; adding our defaults alongside
    // it creates a conflicting policy and can prevent traffic readiness.
    const originName = sanitizeK8sName(`${releaseName}-origin`);
    const originPolicies = compiledTarget.plan.operations.resources.objects.filter((object) => {
      if (
        object.apiVersion !== "networking.gke.io/v1" ||
        object.kind !== "GCPBackendPolicy" ||
        object.metadata.namespace !== compiledTarget.plan.metadata.namespace
      )
        return false;
      const spec = object.body?.spec as
        | { targetRef?: { group?: string; kind?: string; name?: string } }
        | undefined;
      return (
        spec?.targetRef?.group === "" &&
        spec.targetRef.kind === "Service" &&
        spec.targetRef.name === originName
      );
    });
    if (originPolicies.length > 1)
      throw new Error(`Multiple GCPBackendPolicies target Service ${originName}`);
    files["templates/origin-service.yaml"] = renderOriginService({
      releaseName,
      poolName: defaultPool,
      emitHealthCheckPolicy: emitsOriginHealthCheckPolicy,
      emitBackendPolicy: emitsOriginHealthCheckPolicy && originPolicies.length === 0,
    });
    files["templates/composition-plan.yaml"] = renderCompositionPlanConfigMap(compiledTarget.plan);
    Object.assign(files, renderComposedResources(compiledTarget.plan.operations.resources.objects));
  } else {
    Object.assign(
      files,
      provider!.emitIngressTemplates({
        releaseName,
        pools,
        routingManifest,
        config,
      }),
    );
  }

  // NetworkPolicies for both workload tiers. Always emitted — the template is wrapped
  // in a helm `if` on global.networkPolicy.podCidrs, so it renders nothing until the
  // deploy CLI discovers the cluster pod CIDRs and sets the value.
  files["templates/network-policy.yaml"] = renderNetworkPolicies({
    releaseName,
    poolNames: [...pools.keys()],
    // The strict posture admits only the explicitly selected data-plane sources. The routing
    // service does not reveal its secret, but it will sign a verdict for any caller that can
    // reach :8443, so this allowlist remains a required authorization boundary.
    ingressSources: compiledTarget
      ? compiledTarget.ingressSources
      : provider!.strictIngressSources({
          releaseName,
          pools,
          routingManifest,
          config,
        }),
  });

  const routingProviderName = compiledTarget
    ? compiledTarget.routingProviderName
    : provider!.extProcStrategy === "envoy-gateway"
      ? "envoy-native"
      : "gke-native";

  let retentionImage: string | undefined;
  if (config.retention?.enabled) {
    files["templates/retention-cleanup.yaml"] = renderRetentionCleanup({
      releaseName,
      buildId,
      poolName: defaultPool,
      nodeArchitecture: targetArchitecture(targetPlatform),
      ...(imageDigests?.[defaultPool] ? { imageDigest: imageDigests[defaultPool]! } : {}),
      ...(pullSecrets ? { pullSecrets } : {}),
    });
    const retentionRepo =
      config.containerStrategy === "shared-image" ? "nextjs-app" : `nextjs-app-${defaultPool}`;
    retentionImage = imageDigests?.[defaultPool]
      ? `${imageRegistry}/${retentionRepo}@${imageDigests[defaultPool]!}`
      : undefined;
  }
  for (const poolName of pools.keys()) {
    // Per-pool env merges OVER the shared map, and per-pool envFrom is appended AFTER the
    // shared sources — both match Kubernetes' own "last one wins" semantics, so a pool
    // override behaves the way someone reading the rendered pod spec would predict.
    const poolConfig = config.pools?.[poolName];
    const mergedEnv = { ...config.env, ...poolConfig?.env };
    const mergedEnvFrom = [...(config.envFrom ?? []), ...(poolConfig?.envFrom ?? [])];
    files[`templates/${poolName}-deployment.yaml`] = renderDeployment({
      retention: config.retention?.enabled === true,
      middleCache: config.middleCache?.enabled === true,
      compression: config.compression?.enabled !== false,
      poolName,
      buildId,
      releaseName,
      providerName: routingProviderName,
      nodeArchitecture: targetArchitecture(targetPlatform),
      ...(routingManifest.distDir !== undefined ? { distDir: routingManifest.distDir } : {}),
      ...(imageDigests?.[poolName] ? { imageDigest: imageDigests[poolName]! } : {}),
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      ...(mergedEnvFrom.length > 0 ? { envFrom: mergedEnvFrom } : {}),
      ...(deploymentId !== undefined ? { deploymentId } : {}),
      ...(pullSecrets && pullSecrets.length > 0 ? { pullSecrets } : {}),
    });
    files[`templates/${poolName}-service.yaml`] = renderService({
      poolName,
      buildId,
      releaseName,
    });
    // Stable "active" Service — HTTPRoute points here, selector patched on cutover
    files[`templates/${poolName}-active-service.yaml`] = renderActiveService({
      poolName,
      releaseName,
      emitHealthCheckPolicy: emitsLegacyPoolHealthCheckPolicies,
    });
    files[`templates/${poolName}-hpa.yaml`] = renderHPA({
      poolName,
      buildId,
      releaseName,
    });
  }

  // Phase 2: the ext_proc routing tier.
  //
  // WHAT GATES IT is provider-dependent. On GKE the tier is useless without a registered GXLB
  // traffic extension, so `extensionChainJson` is both the trigger and the proof that init has
  // run. An `envoy-gateway` provider has no chain and no GCP infrastructure at all — its
  // registration is an in-cluster EnvoyExtensionPolicy — so gating on the chain there emitted a
  // chart with NO routing tier: the app served, nothing looked broken, and every request
  // silently fell back to pool-local middleware. The edge tier this adapter exists for was
  // simply absent.
  const wantsRoutingTier = compiledTarget
    ? compiledTarget.routingTier.enabled
    : provider!.extProcStrategy === "envoy-gateway"
      ? true
      : Boolean(extensionChainJson);
  if (wantsRoutingTier) {
    const rs = config.routingService;
    files["templates/routing-service-deployment.yaml"] = renderRoutingServiceDeployment({
      retention: config.retention?.enabled === true,
      releaseName,
      buildId,
      providerName: routingProviderName,
      imageRegistry,
      nodeArchitecture: targetArchitecture(targetPlatform),
      ...(rs?.resources ? { resources: rs.resources } : {}),
      transport: compiledTarget
        ? compiledTarget.routingTier.transport!
        : provider!.routingTransport,
      ...(routingFailOpen !== undefined ? { failOpen: routingFailOpen } : {}),
      ...(rs?.requestTimeoutMs !== undefined ? { requestTimeoutMs: rs.requestTimeoutMs } : {}),
      ...(imageDigests?.routingService ? { imageDigest: imageDigests.routingService } : {}),
      // TOP-LEVEL env only (no pool merge — middleware belongs to no pool): NODE-runtime
      // middleware executes in this container and reads process.env at request time
      // (full run, middleware-general "allows to access env variables").
      ...(Object.keys(config.env ?? {}).length > 0 ? { env: config.env } : {}),
      ...((config.envFrom ?? []).length > 0 ? { envFrom: config.envFrom } : {}),
      ...(deploymentId !== undefined ? { deploymentId } : {}),
      ...(pullSecrets && pullSecrets.length > 0 ? { pullSecrets } : {}),
    });
    files["templates/routing-service-service.yaml"] = renderRoutingServiceService({
      releaseName,
      annotations: compiledTarget
        ? compiledTarget.routingTier.serviceAnnotations
        : provider!.routingServiceAnnotations({
            releaseName,
            pools,
            routingManifest,
            config,
          }),
    });
    files["templates/routing-service-hpa.yaml"] = renderRoutingServiceHPA({
      releaseName,
      ...(rs?.scaling?.min !== undefined ? { minReplicas: rs.scaling.min } : {}),
      ...(rs?.scaling?.max !== undefined ? { maxReplicas: rs.scaling.max } : {}),
      ...(rs?.scaling?.targetCPU !== undefined ? { targetCPU: rs.scaling.targetCPU } : {}),
    });
    // Second seam: HOW the ext_proc callout attaches to the data plane. GKE emits a
    // privileged gcloud registration Job; envoy-gateway providers emit an
    // EnvoyExtensionPolicy and need no cloud IAM at all.
    if (
      !compiledTarget ||
      compiledTarget.plan.operations.routing.registration?.kind === "gcp-traffic-extension-v1"
    ) {
      const extProcEmitter = compiledTarget ? gkeProvider : provider!;
      const registration = compiledTarget?.plan.operations.routing.registration;
      const executorProjectId =
        compiledTarget?.plan.target.identity.kind === "gke-resource"
          ? compiledTarget.plan.target.identity.projectId
          : infrastructure?.projectId;
      Object.assign(
        files,
        extProcEmitter.emitExtProcTemplates({
          releaseName,
          pools,
          routingManifest,
          config,
          buildId,
          infrastructure,
          ...(executorProjectId ? { executorProjectId } : {}),
          ...(registration?.kind === "gcp-traffic-extension-v1" ? { registration } : {}),
          extensionChainJson,
          routingFailOpen,
          ...(config.routingService?.requestTimeoutMs !== undefined
            ? { requestTimeoutMs: config.routingService.requestTimeoutMs }
            : {}),
        }),
      );
    }
  }

  const reserveRetentionCleanup = config.retention?.enabled === true;
  const reserveDeployJob = "templates/deploy-service-account.yaml" in files;
  if (reserveRetentionCleanup || reserveDeployJob) {
    files["templates/lifecycle-admission-policy.yaml"] = renderLifecycleServiceAccountAdmission({
      releaseName,
      namespace: resolveK8sNamespace(namespace ?? compiledTarget?.plan.metadata.namespace),
      reserveRetentionCleanup,
      reserveDeployJob,
      ...(retentionImage ? { retentionImage } : {}),
      helmGated: true,
    });
  }

  // S25: a secret-bearing template that is not in SECRET_CHART_FILES would be written 0644.
  assertSecretChartFilesComplete(files);
  return files;
}
