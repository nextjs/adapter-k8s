// src/config.ts
import type { K8sAdapterConfig, PoolConfig } from "./types.js";
import { DEFAULT_CDN_CACHE_KEY_HEADERS } from "./emit/templates/gcp-http-filter.js";
import { DEFAULT_ROUTING_SERVICE_SCALING } from "./emit/templates/routing-service-hpa.js";
import { DEFAULT_POOL_SCALING } from "./emit/templates/values-yaml.js";
import { resolveConfiguredTarget } from "./target/legacy.js";
import {
  assertSafeCidr,
  assertSafeHostname,
  assertSafePoolName,
  assertSafeQuantity,
  assertSafeRegion,
  assertSafeReplicaCount,
  assertSafeSecretName,
  assertSafeTargetCPU,
  ENV_NAME_RE,
  RESERVED_ENV_NAMES,
} from "./emit/templates/utils.js";

// N60 (SECURITY). Resource quantities and scaling numbers from `next.config` reach the
// rendered pod spec / HPA spec with no escaping at either sink (values.yaml -> helm, and
// the routing tier's direct interpolation). Nothing validated them: `validateConfig`
// checked only pool names, hosts, and the cache URL. A memoryLimit of
// `512Mi"\n      hostNetwork: true\n      …` rendered VALID YAML with `hostNetwork: true`
// on the pod, which voids both NetworkPolicy postures (N19). Validate here AND at each
// consumption point (values-yaml.ts, deployment.ts, routing-service-deployment.ts,
// routing-service-hpa.ts) — sanitize-at-consumption is the project convention, and this
// function is not on the path of a direct `generateHelmChart` caller.
function validateResources(
  resources: { cpu?: string; memory?: string; cpuLimit?: string; memoryLimit?: string } | undefined,
  where: string,
): void {
  if (!resources) return;
  const fields = ["cpu", "memory", "cpuLimit", "memoryLimit"] as const;
  for (const field of fields) {
    const value = resources[field];
    if (value !== undefined) assertSafeQuantity(value, `${where}.resources.${field}`);
  }
}

function validateScaling(
  scaling: { min?: number; max?: number; targetCPU?: number } | undefined,
  where: string,
  defaults: { min: number; max: number },
): void {
  if (!scaling) return;
  if (scaling.min !== undefined) assertSafeReplicaCount(scaling.min, `${where}.scaling.min`);
  if (scaling.max !== undefined) assertSafeReplicaCount(scaling.max, `${where}.scaling.max`);
  if (scaling.targetCPU !== undefined) {
    assertSafeTargetCPU(scaling.targetCPU, `${where}.scaling.targetCPU`);
  }
  const effectiveMin = scaling.min ?? defaults.min;
  const effectiveMax = scaling.max ?? defaults.max;
  if (effectiveMax < 1) {
    throw new Error(
      `${where}.scaling.max (${effectiveMax}) must be at least 1: the HorizontalPodAutoscaler requires maxReplicas >= 1.`,
    );
  }
  if (effectiveMin > effectiveMax) {
    throw new Error(
      `${where}.scaling.min (${effectiveMin}) is greater than ${where}.scaling.max ` +
        `(${effectiveMax}): the HorizontalPodAutoscaler would be rejected by the API server.`,
    );
  }
}

// Minimum build-id characters that must survive truncation inside a composed
// `${releaseName}-${poolName}-${buildId}` resource name. 8 chars of Next's
// 21-char base36 default build id (or a git short-SHA) is the shortest prefix
// that still distinguishes builds in practice; fewer and date-style or
// prefix-sharing build ids collide after truncation, which the blue/green
// cutover cannot tolerate (see the collision guard in adapter.ts).
const MIN_SURVIVING_BUILD_ID_CHARS = 8;

// RESERVED_ENV_NAMES and ENV_NAME_RE are imported from emit/templates/utils.ts so config
// validation and renderUserEnvBlocks enforce the exact same reserved-name contract.

/**
 * Validate one `env` map. `where` names the location for the error message — an error that
 * says only "invalid env" sends the reader hunting through pools.
 */
function validateEnvMap(env: unknown, where: string): void {
  if (env === undefined) return;
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    throw new Error(`${where} env must be an object mapping variable names to values`);
  }
  for (const [name, value] of Object.entries(env as Record<string, unknown>)) {
    if (!ENV_NAME_RE.test(name)) {
      throw new Error(
        `${where} env has an invalid environment variable name ${JSON.stringify(name)}. ` +
          `Names must match ${ENV_NAME_RE.source} (uppercase letters, digits and underscores, ` +
          `not starting with a digit).`,
      );
    }
    if (name.startsWith("NEXT_PUBLIC_")) {
      throw new Error(
        `${where} env sets ${name}, but NEXT_PUBLIC_* variables are inlined into client ` +
          `bundles at BUILD time — setting one as container environment produces a value the ` +
          `browser never sees, and nothing would report the mistake. Put it in .env.production ` +
          `or the build environment instead.`,
      );
    }
    if (RESERVED_ENV_NAMES.has(name)) {
      throw new Error(
        `${where} env sets ${name}, which is reserved: the adapter emits it into every pool ` +
          `container and the runtime derives behaviour from it. Choose a different name.`,
      );
    }
    if (typeof value === "string") continue;
    if (typeof value !== "object" || value === null) {
      throw new Error(
        `${where} env value for ${name} must be a string, or a ` +
          `{ secret, key } / { configMap, key } reference. Numbers and booleans are rejected ` +
          `because Kubernetes requires env values to be strings.`,
      );
    }
    const ref = value as { secret?: unknown; configMap?: unknown; key?: unknown };
    const hasSecret = typeof ref.secret === "string" && ref.secret.length > 0;
    const hasConfigMap = typeof ref.configMap === "string" && ref.configMap.length > 0;
    if (hasSecret === hasConfigMap) {
      throw new Error(
        `${where} env value for ${name} must reference exactly one of "secret" or "configMap".`,
      );
    }
    if (typeof ref.key !== "string" || ref.key.length === 0) {
      throw new Error(
        `${where} env value for ${name} references a ${hasSecret ? "secret" : "configMap"} ` +
          `but has no "key" — Kubernetes needs the key WITHIN that object to read.`,
      );
    }
  }
}

function validateEnvFrom(envFrom: unknown, where: string): void {
  if (envFrom === undefined) return;
  if (!Array.isArray(envFrom)) {
    throw new Error(`${where} envFrom must be an array of { secret } / { configMap } sources`);
  }
  for (const source of envFrom as Array<Record<string, unknown>>) {
    const hasSecret = typeof source?.secret === "string" && source.secret.length > 0;
    const hasConfigMap = typeof source?.configMap === "string" && source.configMap.length > 0;
    if (hasSecret === hasConfigMap) {
      throw new Error(
        `${where} envFrom entries must reference exactly one of "secret" or "configMap".`,
      );
    }
    if (source.prefix !== undefined && typeof source.prefix !== "string") {
      throw new Error(`${where} envFrom prefix must be a string`);
    }
  }
}

export function assertSafeCidrList(cidrs: unknown, where: string): asserts cidrs is string[] {
  if (!Array.isArray(cidrs)) {
    throw new Error(`${where} must be an array of CIDR strings (e.g. ["10.0.0.0/16"])`);
  }
  const bad = cidrs.filter((cidr) => {
    try {
      assertSafeCidr(cidr, where);
      return false;
    } catch {
      return true;
    }
  });
  if (bad.length > 0) {
    throw new Error(
      `${where} contains invalid CIDR(s): ${bad.map((c) => JSON.stringify(c)).join(", ")}. ` +
        `Expected valid entries like "10.0.0.0/16".`,
    );
  }
}

export function validateConfig(input: unknown, releaseName?: string): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("adapter config must be a plain object");
  }
  const config = input as K8sAdapterConfig;
  const inputRecord = input as Record<string, unknown>;
  if (
    config.containerStrategy !== undefined &&
    config.containerStrategy !== "traced-assets" &&
    config.containerStrategy !== "shared-image"
  ) {
    throw new Error(
      `containerStrategy must be "traced-assets" or "shared-image", got ${JSON.stringify(config.containerStrategy)}`,
    );
  }
  if (
    config.compression !== undefined &&
    (!config.compression ||
      typeof config.compression !== "object" ||
      Array.isArray(config.compression) ||
      typeof config.compression.enabled !== "boolean")
  ) {
    throw new Error("compression must be an object with a boolean enabled field");
  }
  if (
    config.middleCache !== undefined &&
    (!config.middleCache ||
      typeof config.middleCache !== "object" ||
      Array.isArray(config.middleCache) ||
      typeof config.middleCache.enabled !== "boolean")
  ) {
    throw new Error("middleCache must be an object with a boolean enabled field");
  }
  if (
    config.retention !== undefined &&
    (!config.retention ||
      typeof config.retention !== "object" ||
      Array.isArray(config.retention) ||
      typeof config.retention.enabled !== "boolean" ||
      (config.retention.gracePeriodSeconds !== undefined &&
        (!Number.isInteger(config.retention.gracePeriodSeconds) ||
          config.retention.gracePeriodSeconds < 1 ||
          config.retention.gracePeriodSeconds > 3600)))
  ) {
    throw new Error(
      "retention requires enabled and gracePeriodSeconds must be an integer from 1 to 3600",
    );
  }
  for (const removed of ["imageOptimizer", "skewProtection", "routeExtension"] as const) {
    if (Object.hasOwn(inputRecord, removed) && inputRecord[removed] !== undefined) {
      throw new Error(
        `${removed} is not a supported adapter config option. It was a placeholder and never ` +
          `changed emitted workloads. Remove it from adapter.config.mjs.`,
      );
    }
  }
  validateEnvMap(config.env, "adapter config");
  validateEnvFrom(config.envFrom, "adapter config");
  // Registry pull auth for private registries. Each name lands in `imagePullSecrets` on
  // every rendered pod spec — validated here AND at the consumption point
  // (renderImagePullSecrets in emit/templates/utils.ts), per AGENTS.md.
  if (config.imagePullSecrets !== undefined) {
    if (!Array.isArray(config.imagePullSecrets)) {
      throw new Error(
        `imagePullSecrets must be an array of Kubernetes Secret names (e.g. ` +
          `["docker-regcred"]), got ${JSON.stringify(config.imagePullSecrets)}`,
      );
    }
    for (const name of config.imagePullSecrets) assertSafeSecretName(name);
  }
  // GitOps PR1: static NetworkPolicy ranges for `emit`, which renders with no cluster to
  // discover them from. Validated at config time AND at the emit-time consumption point.
  if (config.networkPolicy !== undefined) {
    if (
      typeof config.networkPolicy !== "object" ||
      config.networkPolicy === null ||
      Array.isArray(config.networkPolicy)
    ) {
      throw new Error("networkPolicy must be an object with podCidrs/nodeCidrs arrays");
    }
    if (config.networkPolicy.podCidrs !== undefined) {
      assertSafeCidrList(config.networkPolicy.podCidrs, "networkPolicy.podCidrs");
    }
    if (config.networkPolicy.nodeCidrs !== undefined) {
      assertSafeCidrList(config.networkPolicy.nodeCidrs, "networkPolicy.nodeCidrs");
    }
  }
  if (config.externalRewrites !== undefined) {
    if (
      typeof config.externalRewrites !== "object" ||
      config.externalRewrites === null ||
      Array.isArray(config.externalRewrites)
    ) {
      throw new Error(
        "externalRewrites must be an object with optional boolean blockPrivateAddresses/allowLoopback fields",
      );
    }
    if (
      config.externalRewrites.blockPrivateAddresses !== undefined &&
      typeof config.externalRewrites.blockPrivateAddresses !== "boolean"
    ) {
      throw new Error("externalRewrites.blockPrivateAddresses must be a boolean");
    }
    if (
      config.externalRewrites.allowLoopback !== undefined &&
      typeof config.externalRewrites.allowLoopback !== "boolean"
    ) {
      throw new Error("externalRewrites.allowLoopback must be a boolean");
    }
  }
  if (!config.pools || typeof config.pools !== "object" || Array.isArray(config.pools)) {
    throw new Error("pools is required in adapter config");
  }

  if (Object.keys(config.pools).length === 0) {
    throw new Error("at least one pool must be defined in adapter config");
  }

  // Gateway API caps an HTTPRoute at 16 rules; the generated route reserves one
  // header rule per pool plus the catch-all (gateway.ts). More pools than that
  // can't be routed at all — reject at config time, not at `kubectl apply`.
  const poolCount = Object.keys(config.pools).length;
  if (poolCount > 15) {
    throw new Error(
      `adapter config defines ${poolCount} pools, but the maximum is 15: the generated ` +
        `HTTPRoute reserves one header rule per pool plus a catch-all, and Gateway API ` +
        `caps an HTTPRoute at 16 rules. Consolidate your pools.`,
    );
  }

  for (const [name, pool] of Object.entries(config.pools) as [string, PoolConfig][]) {
    // N61. Was /^[a-z0-9-]+$/, which admitted a leading/trailing hyphen (an invalid K8s
    // label value and DNS-1123 name component). assertSafePoolName is the same validator
    // the templates now call at each consumption point.
    assertSafePoolName(name);
    if (!pool || typeof pool !== "object" || Array.isArray(pool)) {
      throw new Error(`pool "${name}" must be an object`);
    }
    validateEnvMap(pool.env, `pool "${name}"`);
    validateEnvFrom(pool.envFrom, `pool "${name}"`);
    // "routing-service" is the reserved routing-tier name: the chart renders the
    // routing tier's Service as `${releaseName}-routing-service`, which is exactly
    // the ACTIVE Service name a pool called "routing-service" would get — two
    // same-named Services in one chart. Readiness checks, cleanup classification,
    // and rollback's edge revert also key off that exact name. Mirrors the
    // deploy-time reservation (assertSafePoolName in cli/deploy.ts).
    if (name === "routing-service") {
      throw new Error(
        `pool name "routing-service" is reserved for the routing tier ` +
          `(<release>-routing-service): the pool's active Service would collide with the ` +
          `routing tier's Service, and readiness checks, cleanup classification, and ` +
          `rollback's edge revert all key off that exact name. Rename the pool.`,
      );
    }
    if (name === "origin") {
      throw new Error(
        `pool name "origin" is reserved for the portable entrypoint ` +
          `(<release>-origin): the pool's active Service would collide with the origin ` +
          `Service. Rename the pool.`,
      );
    }
    // Pool names are spliced into `${releaseName}-${poolName}-${buildId}` K8s
    // resource names (63-char cap, DNS-1123; the `-hpa`/`-hcp` suffix variants
    // truncate 4 chars earlier, at 59). releaseName is itself capped at 40, so
    // 40 does NOT leave headroom on its own — a 40-char release + 40-char pool
    // consumes the entire budget and truncates the build id away completely.
    // The 40 cap here is only the coarse per-field bound; the combined check
    // below (when releaseName is known) is what actually protects the build id.
    if (name.length > 40) {
      throw new Error(
        `pool name "${name}" is too long (${name.length} chars, max 40): it is embedded ` +
          `in K8s resource names that must fit 63 chars alongside the release name and build id.`,
      );
    }
    // Combined budget: sanitizeK8sName truncates `${releaseName}-${poolName}-${buildId}`
    // to 63 chars, and the `-hpa`/`-hcp` variants to 59 — so at least
    // MIN_SURVIVING_BUILD_ID_CHARS of the build id must fit within 59:
    //   releaseName.length + 1 + poolName.length + 1 + 8 <= 59.
    // Without this, a long release+pool prefix truncates the build id away ENTIRELY
    // and every deploy collides with the previous one (guard in adapter.ts fires,
    // but the config is unusable — reject it here with the arithmetic spelled out).
    if (releaseName !== undefined) {
      const surviving = 59 - releaseName.length - 1 - name.length - 1;
      if (surviving < MIN_SURVIVING_BUILD_ID_CHARS) {
        throw new Error(
          `release name "${releaseName}" (${releaseName.length} chars) + pool name ` +
            `"${name}" (${name.length} chars) leave too little room for the build id: ` +
            `${releaseName.length} + 1 + ${name.length} + 1 = ` +
            `${releaseName.length + 1 + name.length + 1} of the 59-char budget ` +
            `(63-char K8s name limit minus the 4-char "-hpa"/"-hcp" suffixes), leaving ` +
            `${Math.max(surviving, 0)} build-id chars — at least ` +
            `${MIN_SURVIVING_BUILD_ID_CHARS} must survive truncation or consecutive ` +
            `deploys collide on the same K8s resource names. Shorten the release name ` +
            `or the pool name.`,
        );
      }
    }
    if (
      !Array.isArray(pool.routes) ||
      pool.routes.length === 0 ||
      !pool.routes.every((route) => typeof route === "string" && route.length > 0)
    ) {
      throw new Error(`pool "${name}" must have at least one route (non-empty strings)`);
    }
    // N60: pod-spec / HPA-spec injection sinks.
    validateResources(pool.resources, `pool "${name}"`);
    validateScaling(pool.scaling, `pool "${name}"`, DEFAULT_POOL_SCALING);
    if (
      pool.timeout !== undefined &&
      (!Number.isInteger(pool.timeout) || pool.timeout < 1 || pool.timeout > 86_400)
    ) {
      throw new Error(`pool "${name}" timeout must be an integer from 1 to 86400 seconds`);
    }
  }

  if (config.defaultPool !== undefined) {
    assertSafePoolName(config.defaultPool);
    if (!Object.hasOwn(config.pools, config.defaultPool)) {
      throw new Error(
        `defaultPool ${JSON.stringify(config.defaultPool)} does not name a configured pool`,
      );
    }
  }

  // N60: the routing tier's quantities are interpolated UNQUOTED
  // (routing-service-deployment.ts) and its scaling numbers as bare scalars
  // (routing-service-hpa.ts) — the least-escaped sinks in the chart.
  if (config.routingService !== undefined) {
    if (
      !config.routingService ||
      typeof config.routingService !== "object" ||
      Array.isArray(config.routingService)
    ) {
      throw new Error("routingService must be an object");
    }
    if (
      config.routingService.failureMode !== undefined &&
      config.routingService.failureMode !== "auto" &&
      config.routingService.failureMode !== "open" &&
      config.routingService.failureMode !== "closed"
    ) {
      throw new Error(
        `routingService.failureMode must be "auto", "open", or "closed", got ` +
          `${JSON.stringify(config.routingService.failureMode)}`,
      );
    }
    if (
      config.routingService.requestTimeoutMs !== undefined &&
      (!Number.isInteger(config.routingService.requestTimeoutMs) ||
        config.routingService.requestTimeoutMs < 0 ||
        config.routingService.requestTimeoutMs > 600_000)
    ) {
      throw new Error(
        `routingService.requestTimeoutMs must be an integer from 0 to 600000, got ` +
          `${JSON.stringify(config.routingService.requestTimeoutMs)}`,
      );
    }
    validateResources(config.routingService.resources, "routingService");
    validateScaling(
      config.routingService.scaling,
      "routingService",
      DEFAULT_ROUTING_SERVICE_SCALING,
    );
  }

  const target = resolveConfiguredTarget(config).definition;
  const gatewayHosts = [...target.exposure.hosts];
  if (gatewayHosts.length === 0) {
    throw new Error("target exposure must contain at least one host");
  }

  for (const hostConfig of gatewayHosts) {
    if (!hostConfig.hostname) {
      throw new Error("each host in provider.gke.gateway.hosts must have a hostname");
    }
    // The hostname is interpolated into quoted YAML scalars (gateway.ts) and helm
    // values — a `"`+newline would break out of the scalar and inject chart YAML.
    // Wildcards ("*.example.com") are supported via Certificate Manager with DNS
    // authorization; init provisions the DNS auth + cert automatically.
    assertSafeHostname(hostConfig.hostname);
  }

  if (config.cache !== undefined) {
    if (!config.cache || typeof config.cache !== "object" || Array.isArray(config.cache)) {
      throw new Error("cache must be an object with a boolean enabled field");
    }
    if (typeof config.cache.enabled !== "boolean") {
      throw new Error("cache.enabled must be a boolean");
    }
    if (
      config.cache.provider !== undefined &&
      config.cache.provider !== "valkey" &&
      config.cache.provider !== "redis"
    ) {
      throw new Error(
        `cache.provider must be "valkey" or "redis", got ${JSON.stringify(config.cache.provider)}`,
      );
    }
  }

  if (config.provider && "gke" in config.provider) {
    const routeExtTimeout = config.provider.gke?.serviceExtensions?.routeExtension?.timeout;
    if (
      routeExtTimeout !== undefined &&
      (typeof routeExtTimeout !== "number" ||
        !Number.isFinite(routeExtTimeout) ||
        routeExtTimeout <= 0 ||
        routeExtTimeout > 3600)
    ) {
      throw new Error(
        `provider.gke.serviceExtensions.routeExtension.timeout must be a positive finite number ` +
          `up to 3600 seconds, got ${JSON.stringify(routeExtTimeout)}`,
      );
    }
  }

  // A generic provider terminates TLS from a Kubernetes Secret (cert-manager, or one you
  // create) — there is no Certificate Manager to resolve it implicitly the way GKE has. Asking
  // for TLS without naming that Secret used to DEGRADE to an HTTP-only listener, which is the
  // worst outcome available: the deploy succeeds, every resource reports healthy, and the app
  // serves credentials over plaintext. Someone who wrote `tls: { enabled: true }` has stated
  // their intent; refuse rather than quietly serve something less safe than they asked for.
  if (config.provider && "generic" in config.provider) {
    const g = config.provider.generic;
    if (g?.nodeCidrs !== undefined) {
      assertSafeCidrList(g.nodeCidrs, "provider.generic.nodeCidrs");
    }
    // Managed cache provisioning is Memorystore, i.e. GCP-only. `cacheManaged` is derived from
    // "enabled with no url", so a generic config that just says `cache: { enabled: true }` would
    // either fail late in the deploy or actually provision a Google resource for a cluster that
    // has nothing to do with Google. Require the BYO url instead.
    if (config.cache?.enabled && !config.cache.url) {
      throw new Error(
        `cache.url is required when cache.enabled is true on provider.generic. Managed cache ` +
          `provisioning is Memorystore (GCP-only), so there is nothing to provision here — ` +
          `point cache.url at a Valkey/Redis you run (redis:// or rediss://), or set ` +
          `cache.enabled: false to run without a shared cache (ISR/PPR-shell revalidation then ` +
          `becomes per-replica).`,
      );
    }
    const wantsTls = (g?.gateway?.hosts ?? []).some((h) => h.tls?.enabled);
    if (wantsTls && !g?.gateway?.tlsSecretName) {
      throw new Error(
        `provider.generic.gateway.tlsSecretName is required when any host sets ` +
          `tls.enabled: true. A Gateway listener with no certificateRef never programs, so the ` +
          `alternative is serving plaintext HTTP while reporting success. Create the TLS Secret ` +
          `(cert-manager, or \`kubectl create secret tls\`) and name it here, or set ` +
          `tls.enabled: false to serve HTTP deliberately.`,
      );
    }
  }

  if (config.cache?.enabled) {
    const url = config.cache.url;
    if (url !== undefined && (typeof url !== "string" || !/^rediss?:\/\//.test(url))) {
      throw new Error(
        "cache.url must be a redis:// or rediss:// connection string (or omit it to provision managed Memorystore)",
      );
    }
    const memorystore = config.cache.memorystore;
    if (memorystore?.region !== undefined) assertSafeRegion(memorystore.region);
    if (
      memorystore?.sizeGb !== undefined &&
      (!Number.isInteger(memorystore.sizeGb) || memorystore.sizeGb < 1 || memorystore.sizeGb > 300)
    ) {
      throw new Error("cache.memorystore.sizeGb must be an integer from 1 to 300");
    }
    if (
      memorystore?.tier !== undefined &&
      memorystore.tier !== "BASIC" &&
      memorystore.tier !== "STANDARD_HA"
    ) {
      throw new Error('cache.memorystore.tier must be "BASIC" or "STANDARD_HA"');
    }
    if (memorystore?.auth !== undefined && typeof memorystore.auth !== "boolean") {
      throw new Error("cache.memorystore.auth must be a boolean");
    }
    // This function receives the evaluated config object, so a literal and
    // `process.env.VALKEY_AUTH` are both plain strings here. Do not claim to know which source
    // the operator used. The scaffold documents the environment-variable form instead.
  }
}

export function applyDefaults(config: K8sAdapterConfig): K8sAdapterConfig {
  return {
    ...config,
    compression: { enabled: true, ...config.compression },
    cache: {
      enabled: false,
      provider: "valkey",
      ...config.cache,
    },
    containerStrategy: config.containerStrategy ?? "traced-assets",
    // CDN defaults are a GKE concept (Cloud CDN via GCPHTTPFilter). A target composition or
    // generic legacy config passes through without growing a cloud block.
    ...(config.provider && "gke" in config.provider
      ? {
          provider: {
            ...config.provider,
            gke: {
              ...config.provider.gke,
              cdn: {
                enabled: false,
                bucket: "",
                cacheMode: "USE_ORIGIN_HEADERS" as const,
                cacheKeyHeaders: DEFAULT_CDN_CACHE_KEY_HEADERS,
                invalidateOnDeploy: true,
                ...config.provider.gke.cdn,
              },
            },
          },
        }
      : {}),
  };
}
