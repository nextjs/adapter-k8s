# adapter.config.mjs Surface

Everything here exists in `K8sAdapterConfig` (shipped as `dist/types.d.ts` in the installed package) and `dist/target/components.d.ts`. Do not use keys not listed.

## Top-level `K8sAdapterConfig`

| Key                 | Type                                                           | Notes                                                                                                                                                                                                           |
| ------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pools`             | `Record<string, PoolConfig>`                                   | Required; at least one pool, max 15                                                                                                                                                                             |
| `defaultPool`       | `string`                                                       | Pool hosting the stable portable origin; defaults to first declared pool                                                                                                                                        |
| `env`               | `Record<string, EnvValue>`                                     | Runtime env for every app container; uppercase names only; `NEXT_PUBLIC_*` and reserved names (`NODE_ENV`, `NEXT_BUILD_ID`, `POOL_NAME`, `RELEASE_NAME`, `PORT`, `VALKEY_*`, ...) rejected                      |
| `envFrom`           | `EnvFromSource[]`                                              | Bulk `envFrom`; individual `env` entries win                                                                                                                                                                    |
| `cache`             | see below                                                      | Shared Valkey/Redis for ISR/PPR/fetch cache                                                                                                                                                                     |
| `compression`       | `{ enabled: boolean }`                                         | Default `{ enabled: true }`; runs a per-pod Envoy sidecar for Brotli/Zstd/gzip outside Node (Next `compress` is always disabled)                                                                                |
| `middleCache`       | `{ enabled: boolean }`                                         | Default `{ enabled: false }`; serves build/public static assets through an in-pod Go sidecar after middleware                                                                                                   |
| `retention`         | `{ enabled: boolean; gracePeriodSeconds?: number }`            | Default `{ enabled: false }`; keeps one previous build routable (`1..3600`s, default `300`s) for open tabs' immutable chunks and Server Actions                                                                 |
| `networkPolicy`     | `{ nodeCidrs?: string[]; podCidrs?: string[] }`                | Static NetworkPolicy ranges required by offline `adapter-k8s emit` (and optional override for `deploy` discovery)                                                                                               |
| `externalRewrites`  | `{ blockPrivateAddresses?: boolean; allowLoopback?: boolean }` | SSRF policy for external HTTP rewrites; blocks cloud metadata/loopback by default; set `blockPrivateAddresses: true` to block RFC1918/CGNAT/ULA too                                                             |
| `containerStrategy` | `'traced-assets' \| 'shared-image'`                            | Default `traced-assets` (per-pool minimal images)                                                                                                                                                               |
| `imagePullSecrets`  | `string[]`                                                     | `dockerconfigjson` Secret names rendered as `imagePullSecrets` on every pod; required for private registries when nodes have no machine-level pull credentials; Secrets must already exist in the app namespace |
| `routingService`    | `{ resources?, scaling?, requestTimeoutMs?, failureMode? }`    | `failureMode: 'auto'` (default) fails closed when middleware exists                                                                                                                                             |
| `target`            | `defineTarget(...)`                                            | Preferred composition API                                                                                                                                                                                       |
| `provider`          | `{ gke } \| { generic }`                                       | Deprecated legacy blocks; exactly one; never combined with `target`                                                                                                                                             |

### `PoolConfig`

```js
{
  routes: ['appPages', 'appRoutes', 'pagesApi', 'pages'],  // output types or route-template globs; first match wins
  scaling: { min: 2, max: 10, targetCPU: 70 },
  resources: { cpu: '500m', memory: '512Mi', cpuLimit: '1', memoryLimit: '1Gi' },
  timeout: 30,                       // seconds to response headers
  env: { KEY: { secret: 'app-secrets', key: 'KEY' } },  // merged OVER top-level env
  envFrom: [{ secret: 'app-secrets' }],                 // appended AFTER top-level envFrom
}
```

Route globs match build-time template pathnames; dynamic segments are literal (`/blog/[slug]`, `(.)[slug]`), `**` and normal glob syntax work elsewhere (`/api/export/*`, `/api/v[12]/**`).

### `EnvValue` / `EnvFromSource`

```js
env: {
  LITERAL: 'value',                                       // rendered inline — never for credentials
  FROM_SECRET: { secret: 'name', key: 'KEY', optional: true },
  FROM_CM:     { configMap: 'name', key: 'KEY' },
},
envFrom: [
  { secret: 'app-secrets', prefix: 'APP_' },
  { configMap: 'app-config', optional: true },
],
```

### `cache`

```js
cache: {
  enabled: true,
  provider: 'valkey',              // or 'redis'
  url: 'rediss://host:6380',       // bring-your-own; skips managed provisioning
  password: process.env.CACHE_AUTH, // AUTH string (source from deploy environment, not a literal)
  memorystore: {                   // GKE managed path, used when url is absent
    region: 'us-central1',
    sizeGb: 1,
    tier: 'BASIC',                 // or 'STANDARD_HA'
    // auth: leave UNSET (defaults to on). true = require, false = explicit opt-out (warned every deploy)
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

All optional. Defaults: unverified identity + current kubeconfig context (both require explicit confirmation at deploy), ambient registry credentials, OCI-distribution digest lookup, Kubernetes-discovered pod/node CIDRs.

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
    nodeCidrs: { kind: "static", cidrs: ["10.0.0.0/16"] }, // for autoscaling clusters
    missingSourcePolicy: "fail",
  },
});
```

### `gkeCluster(options?)`

`projectId` / `region` fall back to `.k8s-adapter/infrastructure.json`; missing both is a build error. `clusterName` defaults to `<releaseName>-cluster` for release names up to 32 characters. Longer names use a shortened prefix and a hash of the release name to fit the 40-character cluster limit. Artifact Registry (`*.pkg.dev`) registries get gcloud-helper auth and AR digest lookup automatically.

### `gatewayApiExposure(options)`

```js
gatewayApiExposure({
  className: 'eg',                                  // required; validated DNS-ish name
  hosts: [{ hostname: 'app.example.com', tls: { enabled: true } }],  // required, >= 1
  tlsSecretName: 'app-tls',       // required when TLS enabled, unless certManager or controllerManagedTls
  certManager: { issuerRef: { name: 'letsencrypt-production', kind: 'ClusterIssuer' } }, // optional; emits cert-manager Certificate
  controllerManagedTls: true,     // controller terminates TLS (GKE certmap path)
  controllerManagedCertificate: { annotation: 'networking.gke.io/certmap', nameSuffix: '-certmap' },
  annotations: {},
  addresses: [{ type: 'IPAddress', value: '1.2.3.4' }],
  requestTimeout: '0s',          // optional; whole-response limit, omitted uses controller default
  releaseAddresses: [{ type: 'NamedAddress', nameSuffix: '-ip' }],
  backendHealth: gkeHealthCheckPolicy(), // optional (GKE): emits HealthCheckPolicy per pool
  ingressSources: { cidrs: [], podSelectors: [{ namespace: 'envoy-gateway-system', labels: {...} }] }, // or gkeIngressSources() / envoyGatewayIngressSources({ namespace, gateways?, gatewayClasses? })
})
```

Cannot mix TLS and plaintext hosts. Emits Gateway + HTTPRoute (+ HTTP→HTTPS redirect when TLS) and waits for `Programmed`/`Accepted`.

`requestTimeout` requires Gateway API request-timeout support. It applies to the application route, with either portable or native routing. Use `"0s"` for long streams through Envoy or a finite Gateway API duration such as `"30s"`. Configured route `maxDuration` still applies. Set the controller's `streamIdleTimeout` separately if stalled streams must expire: Envoy Gateway 1.9.1 disables the default idle deadline too when request timeout is zero and no explicit idle policy exists. The redirect-only route is unchanged.

Either dedicated exposure can issue its own certificate instead of referencing one: top-level `certManager: { issuerRef: { name, kind: 'ClusterIssuer' | 'Issuer', group? } }` emits a `cert-manager.io/v1 Certificate` (secretName = `tlsSecretName` or a derived `<release>-tls`), declares the CRD requirement, and gates readiness on its `Ready` condition. Mutually exclusive with `controllerManagedTls`.

### `httpRouteExposure(options)`

```js
httpRouteExposure({
  className: "envoy", // required; the parent's GatewayClass
  parentRefs: [{ name: "envoy-external", namespace: "network" }], // required, >= 1; sectionName optional
  hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
  escapedSlashes: "external", // only accepted value; attestation that the parent owns the policy
  requestTimeout: "0s", // optional; same duration and controller-support requirements as above
  annotations: {},
  ingressSources: {
    podSelectors: [{ namespace: "network", labels: { "app.kubernetes.io/name": "envoy" } }],
  },
});
```

Attaches to a Gateway someone else owns: emits **HTTPRoutes only** — no Gateway, no Certificate, no ClientTrafficPolicy — and gates readiness on `Accepted` + `ResolvedRefs` per named parent. No `tlsSecretName` / `certManager`: TLS terminates on the parent. With `envoyNativeRouting()` the `EnvoyExtensionPolicy` targets the emitted HTTPRoute rather than the shared Gateway. Set `ingressSources` to the parent's proxy pods — the NetworkPolicy allowlist cannot infer a gateway in another namespace.

### `ingressExposure(options)`

`{ className, hosts, tlsSecretName?, certManager?, annotations?, ingressSources }` — `tlsSecretName` or `certManager` required when any host has TLS; `ingressSources` is required.

### Exposure and ingress-source helpers

- `gkeIngressSources()` — returns the Google Frontend (GFE) proxy and health-check CIDR ranges for the GKE global external Gateway preset.
- `envoyGatewayIngressSources({ namespace, gateways?, gatewayClasses? })` — requires the Envoy proxy `namespace` plus at least one `gateways` (`[{ name, namespace }]` for non-merged proxies) or `gatewayClasses` (`string[]` for merged proxies) entry; returns only the selector mode(s) you pass.
- `gkeHealthCheckPolicy()` — takes no arguments; pass to `backendHealth` on `gatewayApiExposure` or `httpRouteExposure` when targeting GKE to emit per-pool `HealthCheckPolicy` objects.

### `manualExposure(options)`

`{ hosts, ingressSources? }` — emits nothing; you own exposure. Routing defaults to portable.

### `envoyNativeRouting(options?)`

`{ gatewayClassName? /* default 'eg' */, controllerName?, messageTimeoutMs? /* default 4000 */, escapedSlashes? /* 'policy' | 'external' */ }`.
The exposure must use the same Envoy Gateway class. Set `controllerName` to the GatewayClass's `spec.controllerName` when it differs from the default `gateway.envoyproxy.io/gatewayclass-controller`. Deploy checks that controller's status on `EnvoyExtensionPolicy` and on `ClientTrafficPolicy` when emitted.

Merged-gateway caveat (EnvoyProxy `mergeGateways: true`): Envoy Gateway rejects a ClientTrafficPolicy whose listener shares a port with another Gateway's HTTP listener — deploying a SECOND adapter release onto the same merged port flips BOTH releases' policies to `Accepted=False` and the new deploy stalls at composition-plan readiness. On merged-gateway classes set `escapedSlashes: 'external'` (skips the CTP; handle escaped-slash pass-through at the class level, e.g. an EnvoyPatchPolicy) or give each release its own listener port.

### `gkeNativeRouting(options?)`

`{ projectId?, addressName?, extensionName?, gatewayClassName? /* default 'gke-l7-global-external-managed' */ }` — GCP traffic-extension ext_proc over TLS. Requires a matching Gateway API exposure and project. The project must equal the `gkeCluster` project, and the exposure must declare exactly one `{ type: "NamedAddress", value: addressName }`; cross-project registration is not supported.

## Complete non-GKE example (Envoy Gateway)

```js
import {
  createK8sAdapter,
  defineTarget,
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
      ingressSources: {
        cidrs: [],
        podSelectors: [
          {
            namespace: "envoy-gateway-system",
            labels: {
              "app.kubernetes.io/name": "envoy",
              "gateway.envoyproxy.io/owning-gateway-name": "my-app-gateway",
              "gateway.envoyproxy.io/owning-gateway-namespace": "default",
            },
          },
          {
            namespace: "envoy-gateway-system",
            labels: {
              "app.kubernetes.io/name": "envoy",
              "gateway.envoyproxy.io/owning-gatewayclass": "eg",
            },
          },
        ],
      },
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

`containerRegistry` is mandatory for `deploy` (image tags cannot be formed without it). `projectId`/`region`/`gcsBucket` are GKE-only fields. Commands resolve the release from an explicit `--release-name`, then a digest-verified local composition plan, then this file, then the directory name. Keep the persisted value in sync with what was deployed.
