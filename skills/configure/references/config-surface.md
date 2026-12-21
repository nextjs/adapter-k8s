# `adapter.config.mjs` Surface

Every option below matches `K8sAdapterConfig` (`dist/types.d.ts`) and `dist/target/components.d.ts`. Do not use unlisted keys.

## Top-level `K8sAdapterConfig`

| Key                 | Type                                                           | Notes                                                                                                                                                      |
| ------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pools`             | `Record<string, PoolConfig>`                                   | Required; 1–15 pools.                                                                                                                                      |
| `defaultPool`       | `string`                                                       | Pool hosting the stable portable origin; defaults to the first declared pool.                                                                              |
| `env`               | `Record<string, EnvValue>`                                     | Runtime env for app containers; uppercase names only; `NEXT_PUBLIC_*` and adapter-reserved names (`NODE_ENV`, `NEXT_BUILD_ID`, `VALKEY_*`, etc.) rejected. |
| `envFrom`           | `EnvFromSource[]`                                              | Bulk `envFrom`; individual `env` entries take precedence.                                                                                                  |
| `cache`             | see below                                                      | Shared Valkey/Redis for ISR, PPR, and `use cache`.                                                                                                         |
| `compression`       | `{ enabled: boolean }`                                         | Default `{ enabled: true }`; runs a per-pod Envoy sidecar for Brotli/Zstd/gzip (Next `compress` is always disabled).                                       |
| `middleCache`       | `{ enabled: boolean }`                                         | Default `{ enabled: false }`; serves build/`public/` static assets via an in-pod Go sidecar after middleware.                                              |
| `retention`         | `{ enabled: boolean; gracePeriodSeconds?: number }`            | Default `{ enabled: false }`; keeps one previous build reachable (`1..3600`s, default `300`s) for open tabs' immutable chunks and Server Actions.          |
| `networkPolicy`     | `{ nodeCidrs?: string[]; podCidrs?: string[] }`                | Static NetworkPolicy ranges required by offline `adapter-k8s emit` (also overrides `deploy` discovery).                                                    |
| `externalRewrites`  | `{ blockPrivateAddresses?: boolean; allowLoopback?: boolean }` | SSRF policy for external HTTP rewrites; blocks metadata and loopback by default; `blockPrivateAddresses: true` blocks RFC1918/CGNAT/ULA too.               |
| `containerStrategy` | `'traced-assets' \| 'shared-image'`                            | Default `'traced-assets'` (minimal per-pool images).                                                                                                       |
| `imagePullSecrets`  | `string[]`                                                     | Existing `dockerconfigjson` Secret names in the app namespace, rendered onto every pod spec.                                                               |
| `routingService`    | `{ resources?, scaling?, requestTimeoutMs?, failureMode? }`    | `failureMode: 'auto'` (default) fails closed when middleware exists, open otherwise.                                                                       |
| `target`            | `defineTarget(...)`                                            | Recommended composition API.                                                                                                                               |
| `provider`          | `{ gke } \| { generic }`                                       | Deprecated legacy blocks; mutually exclusive with `target`.                                                                                                |

### `PoolConfig`

```js
{
  routes: ["appPages", "appRoutes", "pagesApi", "pages"], // output types or route-template globs; first match wins
  scaling: { min: 2, max: 10, targetCPU: 70 },
  resources: { cpu: "500m", memory: "512Mi", cpuLimit: "1", memoryLimit: "1Gi" },
  timeout: 30, // seconds to response headers
  env: { KEY: { secret: "app-secrets", key: "KEY" } }, // merged over top-level env
  envFrom: [{ secret: "app-secrets" }], // appended after top-level envFrom
}
```

Route globs match build-time template pathnames. Dynamic segments are literal (`/blog/[slug]`, `(.)[slug]`); standard glob syntax works elsewhere (`/api/export/*`, `/api/v[12]/**`).

### `EnvValue` / `EnvFromSource`

```js
env: {
  LITERAL: "value", // rendered inline; do not use for secrets
  FROM_SECRET: { secret: "name", key: "KEY", optional: true },
  FROM_CM: { configMap: "name", key: "KEY" },
},
envFrom: [
  { secret: "app-secrets", prefix: "APP_" },
  { configMap: "app-config", optional: true },
],
```

### `cache`

```js
cache: {
  enabled: true,
  provider: "valkey", // or "redis"
  url: "rediss://host:6380", // bring-your-own; skips managed provisioning
  password: process.env.CACHE_AUTH, // source from deploy env, never commit a literal
  memorystore: { // GKE managed path when url is omitted
    region: "us-central1",
    sizeGb: 1,
    tier: "BASIC", // or "STANDARD_HA"
    // auth: leave unset (default on); true = require; false = opt out (warned every deploy)
  },
},
```

## Target components (`dist/target/components.d.ts`)

| Layer     | Built-ins                                                                                              | Custom hook               |
| --------- | ------------------------------------------------------------------------------------------------------ | ------------------------- |
| cluster   | `kubernetesCluster(options?)`, `gkeCluster(options?)`                                                  | `defineClusterComponent`  |
| exposure  | `gatewayApiExposure(opts)`, `httpRouteExposure(opts)`, `ingressExposure(opts)`, `manualExposure(opts)` | `defineExposureComponent` |
| routing   | `portableRouting()` (default), `envoyNativeRouting(opts?)`, `gkeNativeRouting(opts?)`                  | `defineRoutingComponent`  |
| resources | none required                                                                                          | `defineResourceComponent` |
| helpers   | `gkeIngressSources()`, `envoyGatewayIngressSources(opts)`, `gkeHealthCheckPolicy()`                    | —                         |

### `kubernetesCluster(options?)`

All fields optional. Defaults: unverified identity, current kubeconfig context (prompts at deploy), ambient registry credentials, OCI-distribution digest lookup, and cluster-discovered pod/node CIDRs.

```js
kubernetesCluster({
  identity: { kind: "kubernetes-namespace-uid", namespace: "kube-system", uid: "EXPECTED-UID" },
  access: { kind: "kubeconfig-context", context: "production" },
  registry: {
    authentication: { kind: "ambient-credentials" },
    digestLookup: { kind: "oci-distribution" },
  },
  network: {
    podCidrs: { kind: "kubernetes-node-pod-cidrs" },
    nodeCidrs: { kind: "static", cidrs: ["10.0.0.0/16"] }, // pin on autoscaling clusters
    missingSourcePolicy: "fail",
  },
});
```

### `gkeCluster(options?)`

`projectId` and `region` fall back to `.k8s-adapter/infrastructure.json` (missing both fails the build). `clusterName` defaults to `<releaseName>-cluster` for release names up to 32 characters (longer names use a shortened prefix plus a hash to fit the 40-character limit). Artifact Registry (`*.pkg.dev`) registries automatically use gcloud auth and Artifact Registry digest lookup.

### `gatewayApiExposure(options)`

```js
gatewayApiExposure({
  className: "eg", // required
  hosts: [{ hostname: "app.example.com", tls: { enabled: true } }], // required, >= 1
  tlsSecretName: "app-tls", // required when TLS enabled unless certManager or controllerManagedTls
  certManager: { issuerRef: { name: "letsencrypt-production", kind: "ClusterIssuer" } }, // optional; emits cert-manager Certificate
  controllerManagedTls: true, // controller terminates TLS (GKE certmap)
  controllerManagedCertificate: { annotation: "networking.gke.io/certmap", nameSuffix: "-certmap" },
  annotations: {},
  addresses: [{ type: "IPAddress", value: "1.2.3.4" }],
  requestTimeout: "0s", // optional; whole-response timeout ("0s" disables deadline for streams)
  releaseAddresses: [{ type: "NamedAddress", nameSuffix: "-ip" }],
  backendHealth: gkeHealthCheckPolicy(), // optional (GKE): emits HealthCheckPolicy for the stable origin Service
  ingressSources: envoyGatewayIngressSources({
    namespace: "envoy-gateway-system",
    gateways: [{ name: "my-app-gateway", namespace: "default" }],
  }), // or gkeIngressSources() / custom { cidrs, podSelectors }
});
```

Cannot mix TLS and plaintext hosts. Emits `Gateway`, `HTTPRoute`, and (when TLS is enabled) an HTTP-to-HTTPS redirect route, gating readiness on `Programmed` and `Accepted`.

`requestTimeout` requires Gateway API request-timeout support and applies only to the app route (for both portable and native routing). Route `maxDuration` still applies. On Envoy Gateway 1.9.1+, setting `requestTimeout: "0s"` also disables the default stream-idle timeout when no explicit idle policy exists; configure `streamIdleTimeout` separately if stalled streams must expire.

`certManager: { issuerRef: { name, kind: 'ClusterIssuer' | 'Issuer', group? } }` emits a `cert-manager.io/v1` `Certificate` (`secretName` = `tlsSecretName` or `<release>-tls`), checks the CRD in preflight, and gates readiness on `Ready`. Mutually exclusive with `controllerManagedTls`.

### `httpRouteExposure(options)`

```js
httpRouteExposure({
  className: "envoy", // required; parent GatewayClass
  parentRefs: [{ name: "envoy-external", namespace: "network" }], // required, >= 1; sectionName optional
  hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
  escapedSlashes: "external", // only accepted value; attests parent owns escaped-slash policy
  requestTimeout: "0s", // optional; same controller-support requirements as above
  annotations: {},
  ingressSources: envoyGatewayIngressSources({
    namespace: "network",
    gateways: [{ name: "envoy-external", namespace: "network" }],
  }),
});
```

Emits only an `HTTPRoute` attached to an existing shared Gateway (no Gateway, Certificate, or ClientTrafficPolicy) and gates readiness on `Accepted` and `ResolvedRefs` from every named parent. TLS terminates at the parent Gateway. With `envoyNativeRouting()`, `EnvoyExtensionPolicy` targets the emitted `HTTPRoute`.

### `ingressExposure(options)`

`{ className, hosts, tlsSecretName?, certManager?, annotations?, ingressSources }` — `tlsSecretName` or `certManager` is required when any host enables TLS; `ingressSources` is required.

### Exposure and ingress-source helpers

- `gkeIngressSources()` — returns Google Frontend (GFE) proxy and health-check CIDRs for GKE global external Gateways.
- `envoyGatewayIngressSources({ namespace, gateways?, gatewayClasses? })` — requires the Envoy proxy `namespace` plus at least one `gateways` (`[{ name, namespace }]` for standard proxies) or `gatewayClasses` (`string[]` for `mergeGateways: true` proxies).
- `gkeHealthCheckPolicy()` — takes no arguments; pass to `backendHealth` on `gatewayApiExposure` or `httpRouteExposure` on GKE to emit a `HealthCheckPolicy` for the stable origin Service.

### `manualExposure(options)`

`{ hosts, ingressSources? }` — emits no exposure objects. Routing defaults to portable.

### `envoyNativeRouting(options?)`

`{ gatewayClassName? /* default 'eg' */, controllerName?, messageTimeoutMs? /* default 4000 */, escapedSlashes? /* 'policy' | 'external' */ }`.

The exposure must use the same Envoy GatewayClass. Set `controllerName` when the GatewayClass's `spec.controllerName` differs from `gateway.envoyproxy.io/gatewayclass-controller`.

**Merged-gateway caveat (`mergeGateways: true`):** Envoy Gateway rejects conflicting `ClientTrafficPolicy` resources sharing a listener port, flipping both releases to `Accepted=False`. Set `escapedSlashes: 'external'` on merged-gateway classes (and configure escaped slashes at the class level) or use distinct listener ports.

### `gkeNativeRouting(options?)`

`{ projectId?, addressName?, extensionName?, gatewayClassName? /* default 'gke-l7-global-external-managed' */ }` — GKE traffic-extension `ext_proc` over TLS. Requires a matching `gatewayApiExposure`, matching `projectId` with `gkeCluster`, and exactly one `{ type: "NamedAddress", value: addressName }`.

## Complete non-GKE example (Envoy Gateway)

```js
import {
  createK8sAdapter,
  defineTarget,
  envoyGatewayIngressSources,
  envoyNativeRouting,
  gatewayApiExposure,
  kubernetesCluster,
} from "@next-community/adapter-k8s";

export default createK8sAdapter({
  pools: {
    default: {
      routes: ["appPages", "appRoutes", "pagesApi", "pages"],
      scaling: { min: 2, max: 10, targetCPU: 70 },
    },
  },
  cache: { enabled: true, provider: "valkey", url: "rediss://valkey.cache.svc:6379" },
  target: defineTarget({
    cluster: kubernetesCluster(),
    exposure: gatewayApiExposure({
      className: "eg",
      hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
      tlsSecretName: "app-tls",
      ingressSources: envoyGatewayIngressSources({
        namespace: "envoy-gateway-system",
        gateways: [{ name: "my-app-gateway", namespace: "default" }],
      }),
    }),
    routing: envoyNativeRouting({ gatewayClassName: "eg" }),
  }),
});
```

## `.k8s-adapter/infrastructure.json` (hand-written for non-GKE)

```json
{
  "hosts": ["app.example.com"],
  "containerRegistry": "ghcr.io/acme/nextjs",
  "releaseName": "my-app",
  "namespace": "default"
}
```

`containerRegistry` is required for `deploy`. `projectId`, `region`, and `gcsBucket` are GKE-only. Release name resolution order: `--release-name`, digest-verified local composition plan, `infrastructure.json`, then sanitized directory name.
