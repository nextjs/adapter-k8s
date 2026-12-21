# Kubernetes targets

`defineTarget` composes four independent layers into a single deployment target. Each layer provides a typed `build()` hook, and the target compiler turns the composition into a versioned plan consumed by `deploy`, `rollback`, `doctor`, `describe`, and `destroy`. All lifecycle commands share the same cluster identity, API requirements, readiness checks, diagnostics, and cleanup ownership.

```mermaid
flowchart LR
  subgraph layers["defineTarget(...)"]
    c["Cluster (access, identity, registry, CIDRs)"]
    e["Exposure (Gateway, HTTPRoute, Ingress, manual)"]
    r["Routing (portable, Envoy ext_proc, GKE ext_proc)"]
    res["Resources (optional K8s objects / cache)"]
  end

  c --> comp["Target Compiler (next build)"]
  e --> comp
  r --> comp
  res --> comp

  comp --> plan["Versioned Composition Plan + Helm Chart"]
  plan --> cli["deploy / rollback / doctor / describe / destroy / emit"]
```

| Layer     | Built-ins                                                                      | Extension hook            |
| --------- | ------------------------------------------------------------------------------ | ------------------------- |
| cluster   | `kubernetesCluster`, `gkeCluster`                                              | `defineClusterComponent`  |
| exposure  | `httpRouteExposure`, `gatewayApiExposure`, `ingressExposure`, `manualExposure` | `defineExposureComponent` |
| routing   | `portableRouting`, `envoyNativeRouting`, `gkeNativeRouting`                    | `defineRoutingComponent`  |
| resources | none required                                                                  | `defineResourceComponent` |

- **cluster:** How the CLI connects (kubeconfig context or `gcloud get-credentials`), verifies cluster identity, pushes images and resolves digests, and discovers NetworkPolicy CIDRs.
- **exposure:** How traffic enters the cluster (an `HTTPRoute` attached to a shared Gateway, a release-owned Gateway + `HTTPRoute`, an `Ingress`, or operator-managed `manualExposure`).
- **routing:** Where `@next/routing` runs (in the origin pool with `portableRouting()`, or as an `ext_proc` callout via Envoy Gateway or a GKE traffic extension).
- **resources:** Additional typed Kubernetes objects deployed and cleaned up with the release.

Omitting `routing` defaults to `portableRouting()`. See [Choosing a routing mode](routing.md) for request flow and rollout comparisons.

## Portable Gateway API or Ingress

With portable routing, Next.js routing executes in the origin pool and no Envoy or cloud CRDs are emitted. The adapter generates standard Kubernetes resources for your selected exposure; validating controller-specific TLS, streaming, and NetworkPolicy enforcement remains your responsibility.

```js
import {
  createK8sAdapter,
  defineTarget,
  ingressExposure,
  kubernetesCluster,
} from "@next-community/adapter-k8s";

export default createK8sAdapter({
  pools: {
    default: {
      routes: ["appPages", "appRoutes", "pagesApi"],
      scaling: { min: 2, max: 10, targetCPU: 70 },
    },
  },
  target: defineTarget({
    cluster: kubernetesCluster({
      access: { kind: "kubeconfig-context", context: "production" },
      identity: {
        kind: "kubernetes-namespace-uid",
        namespace: "kube-system",
        uid: "EXPECTED-CLUSTER-UID",
      },
    }),
    exposure: ingressExposure({
      className: "nginx",
      hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
      tlsSecretName: "app-tls",
      ingressSources: {
        cidrs: [],
        podSelectors: [
          {
            namespace: "network",
            labels: { "app.kubernetes.io/instance": "external-ingress-nginx" },
          },
        ],
      },
    }),
  }),
});
```

Use `gatewayApiExposure` instead for a Gateway API controller.

### TLS termination and `x-forwarded-proto`

Because pool sockets are plaintext, `x-forwarded-proto` is the pool's witness of the client-facing scheme (used for middleware request URLs, same-origin redirect checks, and WebSocket `Origin` validation). **It must arrive single-valued, written by the hop that terminated TLS.** Envoy Gateway (with default zero trusted hops) overwrites it automatically from downstream TLS state.

Avoid two misconfigurations on operator-supplied ingress:

- **Forwarding a client-supplied value unchanged:** lets clients spoof the scheme seen by middleware. Overwrite `x-forwarded-proto` at the TLS-terminating edge.
- **Appending at an inner proxy:** produces `https,http`. Although the adapter reads the leftmost entry (`https`), Next.js treats only exact `"https"` as secure and will interpret the chain as `http` when generating URLs or redirects. Configure intermediate proxies to overwrite rather than append.

### TLS for dedicated exposures (cert-manager)

A dedicated Gateway or Ingress reads its TLS Secret from the application namespace. Both `gatewayApiExposure` and `ingressExposure` accept `certManager` to emit a `cert-manager.io/v1` `Certificate` in that namespace:

```js
exposure: gatewayApiExposure({ // or ingressExposure({ className: "nginx", ...
  className: "eg",
  hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
  ingressSources: envoyGatewayIngressSources({
    namespace: "envoy-gateway-system",
    gateways: [{ name: "my-app-gateway", namespace: "apps" }],
  }),
  certManager: {
    issuerRef: { name: "letsencrypt-production", kind: "ClusterIssuer" }, // or kind: "Issuer" (+ optional group)
  },
}),
```

- **Secret naming:** Uses `tlsSecretName` if set, otherwise `<release>-tls`. The `Certificate` object uses the same name so re-emits stay idempotent.
- **`dnsNames`:** Includes every host with `tls.enabled: true`.
- **Preflight and readiness:** Verifies the `cert-manager.io/v1` `certificates` API exists before apply and gates cutover on the Certificate's `Ready` condition.
- **Validation:** Setting `certManager` with no `tls.enabled` host or combining it with `controllerManagedTls` is a build error. `issuerRef.name` must match the existing issuer verbatim.
- **Annotation alternative:** Using a `Certificate` resource gives adapter-managed cleanup, CRD preflight checks, readiness gating, and support for namespaced `Issuer`s and external issuer groups. If you prefer the `cert-manager.io/cluster-issuer` Ingress annotation instead, pass it via `annotations` with `tlsSecretName` (note that issuance will not be gated by readiness).
- **Shared wildcard-cert Gateways:** Use [`httpRouteExposure`](#shared-gateways-recommended-for-clusters-with-existing-gateways) so the parent Gateway owns TLS.

## Shared Gateways (recommended for clusters with existing Gateways)

Many clusters run fleet-wide shared Gateways (for example, `envoy-external` in a `network` namespace) where TLS, DNS, and cert-manager are managed once. `httpRouteExposure` emits only an `HTTPRoute` in the application namespace attached via `spec.parentRefs`, without creating a per-app Gateway, Certificate, or ClientTrafficPolicy.

```mermaid
flowchart LR
  subgraph net["Shared Namespace (e.g. network)"]
    gw["Shared Gateway (envoy-external) + TLS Secret"]
    proxy["Envoy Data-Plane Proxy Pods"]
    gw --- proxy
  end

  subgraph app["App Namespace (e.g. apps)"]
    route["HTTPRoute (parentRefs: network/envoy-external)"]
    ext["EnvoyExtensionPolicy (optional, targets HTTPRoute)"]
    rs["Routing Service :8443 (if envoyNativeRouting)"]
    pools["App Pools :3000"]
  end

  proxy -->|"NetworkPolicy allows ingressSources"| pools
  proxy <-->|"ext_proc (h2c), NetworkPolicy allowed"| rs
  route -.->|"attaches to"| gw
  ext -.->|"attaches to"| route
```

```js
import {
  createK8sAdapter,
  defineTarget,
  envoyGatewayIngressSources,
  httpRouteExposure,
  kubernetesCluster,
} from "@next-community/adapter-k8s";

export default createK8sAdapter({
  pools: {
    default: { routes: ["appPages", "appRoutes"], scaling: { min: 2, max: 6, targetCPU: 70 } },
  },
  target: defineTarget({
    cluster: kubernetesCluster({
      access: { kind: "kubeconfig-context", context: "production" },
      identity: {
        kind: "kubernetes-namespace-uid",
        namespace: "kube-system",
        uid: "EXPECTED-CLUSTER-UID",
      },
    }),
    exposure: httpRouteExposure({
      className: "envoy",
      parentRefs: [{ name: "envoy-external", namespace: "network", sectionName: "https" }],
      hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
      ingressSources: envoyGatewayIngressSources({
        namespace: "network",
        gateways: [{ name: "envoy-external", namespace: "network" }],
      }),
    }),
  }),
});
```

Key details:

- **`parentRefs` are verbatim:** Each `name` must match an existing Gateway; `namespace` defaults to the release namespace; `sectionName` selects a listener (such as `"https"`). The parent Gateway's `allowedRoutes` must permit the app namespace (otherwise `deploy` surfaces `NotAllowedByListeners` or `NoMatchingListenerHostname`).
- **Readiness:** Requires every named parent to report both `Accepted=True` and `ResolvedRefs=True` on the emitted `HTTPRoute`. Missing parent status entries fail readiness.
- **`host.tls.enabled`:** Only controls which scheme post-deploy checks probe; TLS termination belongs to the parent Gateway.
- **No HTTP-to-HTTPS redirect route:** Shared Gateways typically handle HTTP redirects fleet-wide.
- **Escaped slashes:** `gatewayApiExposure` + `envoyNativeRouting` normally emits a Gateway-scoped `ClientTrafficPolicy` (`escapedSlashesAction: KeepUnchanged`) for `next start` parity on paths like `/a%2Fb`. Because `ClientTrafficPolicy` is namespace-local and cannot attach across namespaces, it is omitted for cross-namespace parents (and `escapedSlashes: "policy"` is rejected). Configure escaped-slash passthrough on the shared Gateway if your app needs it.
- **Envoy Gateway version:** With `envoyNativeRouting()`, the `EnvoyExtensionPolicy` attaches to the app's `HTTPRoute` rather than the shared Gateway. Route-targeted `ext_proc` requires Envoy Gateway >= 1.1.0 (live-verified on >= 1.5.4 < 1.9; see [Envoy Gateway native routing](#envoy-gateway-native-routing)).

### Streaming and request timeouts

Both `gatewayApiExposure` and `httpRouteExposure` accept `requestTimeout` using [Gateway API duration syntax](https://gateway-api.sigs.k8s.io/guides/user-guides/http-timeouts/). Set `requestTimeout: "0s"` for streamed responses to disable the whole-response deadline (Envoy disables it; controllers that cannot disable it may apply their maximum timeout). Set a finite duration such as `"30s"` to enforce a total response limit, or omit it to keep the controller default. Applies to both `portableRouting()` and `envoyNativeRouting()`.

[Envoy Gateway defaults to 15 seconds](https://gateway.envoyproxy.io/docs/tasks/traffic/http-timeouts/), which can cut off active Route Handler streams, RSC streams, and SSE connections. `requestTimeout` emits `spec.rules[].timeouts.request` on the application `HTTPRoute` only (an extended Gateway API feature since v1.2) and does not apply to nginx Ingress. Pool header budgets and route `maxDuration` still apply.

Configure the controller's stream-idle timeout separately if stalled streams must close. In [Envoy Gateway 1.9.1](https://github.com/envoyproxy/gateway/blob/v1.9.1/internal/xds/translator/route.go#L422), when neither `BackendTrafficPolicy` nor `ClientTrafficPolicy` sets `timeout.http.streamIdleTimeout`, `requestTimeout: "0s"` disables both default deadlines. Set an explicit `streamIdleTimeout` policy if idle streams must expire, and send SSE heartbeats within that limit.

### NetworkPolicy under `strict` with a shared gateway

A shared Gateway's proxy pods run in the parent's namespace, not the app's. `ingressSources` defines the strict NetworkPolicy allowlist for pool traffic (`:3000`) and routing-service callouts (`:8443`). Because the routing service does not authenticate callers, reachability to `:8443` controls who can obtain signed routing verdicts. External exposure constructors require a non-empty `ingressSources`; only `manualExposure` may omit it.

```js
exposure: httpRouteExposure({
  className: "envoy",
  parentRefs: [{ name: "envoy-external", namespace: "network", sectionName: "https" }],
  hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
  ingressSources: envoyGatewayIngressSources({
    // Data-plane proxy namespace (not necessarily the controller namespace).
    namespace: "network",
    gateways: [{ name: "envoy-external", namespace: "network" }],
  }),
}),
```

`envoyGatewayIngressSources` emits Envoy Gateway's data-plane labels (`app.kubernetes.io/name: envoy` plus `owning-gateway-name` and `owning-gateway-namespace`). For an `EnvoyProxy` with `mergeGateways: true`, pass `gatewayClasses: ["envoy"]` instead, since merged proxies carry `owning-gatewayclass`. Do not select the Envoy Gateway controller Deployment.

For `ingress-nginx`, specify the exact data-plane Helm instance label (for example `app.kubernetes.io/instance: external-ingress-nginx` in its namespace). When multiple `ingress-nginx` instances share a namespace, select only the instance backing your IngressClass.

Additional notes for non-GKE targets:

- **Cluster access and identity:** Pinning `access` (kubeconfig context) and `identity` (`kube-system` namespace UID) prevents deploying to the wrong cluster. Leaving either default causes `deploy` and `rollback` to prompt for confirmation (`--yes` in CI).
- **Registry:** Set `containerRegistry` in `.k8s-adapter/infrastructure.json`. Digest lookup uses the OCI distribution API with ambient credentials by default.
- **TLS:** Dedicated exposures require `tlsSecretName` or [`certManager`](#tls-for-dedicated-exposures-cert-manager) whenever any host sets `tls.enabled: true`.
- **CDN:** Point external CDNs at the Gateway or Ingress and follow [Adding a CDN](routing.md#adding-a-cdn).
- **Cache:** Supply an operator-managed Valkey/Redis endpoint via `cache.url`. Enabling `cache` without `cache.url` requests managed provisioning, which fails unless a target component contributes one (`kubernetesCluster()` does not). See [Distributed cache](./configuration.md#distributed-cache-cache-components--ppr).

## Envoy Gateway native routing

Add `envoyNativeRouting()` when your GatewayClass is managed by Envoy Gateway and you want middleware, rewrites, and redirects executed via `ext_proc` before requests hit a pool.

With `gatewayApiExposure` or `httpRouteExposure`, `deploy` can route resolved requests directly to the owning pool's active Service when the committed predecessor has the same pools and default pool and every stable Service already has ready endpoints for its predecessor pool. Receiving pools still verify the dispatch proof before trusting it.

First installs, topology changes, unverified endpoints, and offline `emit` bundles route through the origin Service (including GitOps `none` and `job` cutover modes and same-build re-emits). Native middleware still runs at the gateway; cross-pool requests take one extra hop through the origin's authenticated proxy until a subsequent CLI deploy enables direct routing.

`deploy` logs the chosen mode and records `origin` or `owning` in the `HTTPRoute` annotation `adapter-k8s.dev/native-pool-routing`. Leave the chart's default `origin` value alone and do not carry CLI overrides into GitOps bundles.

The origin Service also serves as the fallback when the routing tier defers to local resolution (such as middleware-covered requests with bodies, or oversized dispatch metadata). Because Gateway API limits `HTTPRoute` to 16 rules, direct rules cover up to 15 non-default pools (sorted by name); additional pools route via the origin proxy.

```js
target: defineTarget({
  cluster: kubernetesCluster(),
  exposure: gatewayApiExposure({
    className: "eg",
    hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
    tlsSecretName: "app-tls",
    ingressSources: envoyGatewayIngressSources({
      namespace: "envoy-gateway-system",
      gateways: [{ name: "my-app-gateway", namespace: "apps" }],
    }),
  }),
  routing: envoyNativeRouting(),
}),
```

```mermaid
flowchart LR
  client["Internet"] --> cdn["CDN (optional)"]
  cdn --> eg["Envoy Gateway (in-cluster)"]

  subgraph policy["NetworkPolicy Boundary (enforced CNI required)"]
    rs["Routing Service (@next/routing)"]
    poolA["Pool A"]
    poolB["Pool B"]
    poolA -.->|"cross-pool proxy"| poolB
  end

  eg <-->|"EnvoyExtensionPolicy: ext_proc (h2c :8443)"| rs
  eg -->|"HTTPRoute (x-upstream-pool or origin :3000)"| poolA
  eg -->|"HTTPRoute (x-upstream-pool :3000)"| poolB
```

- **GatewayClass and controller:** Must be managed by Envoy Gateway. For a custom controller name, pass `envoyNativeRouting({ gatewayClassName: "lab", controllerName: "example.org/lab-gateway" })` matching the GatewayClass's `spec.controllerName` (default `gateway.envoyproxy.io/gatewayclass-controller`). A mismatched controller name causes readiness to time out.
- **Verified Envoy Gateway versions:** Live-verified on v1.5.4, v1.5.5, and v1.8.3 (1.6/1.7 are untested within the `>=1.5.4 <1.9` range). `deploy` and `doctor` warn (without failing) outside this range.
- **Streaming timeout:** Set `requestTimeout: "0s"` on the exposure for long streams. See [Streaming and request timeouts](#streaming-and-request-timeouts).
- **Upgrading Envoy Gateway 1.5.x to 1.8.x:** Apply the chart's CRDs before running `helm upgrade`. `helm upgrade` skips `crds/`, and Envoy Gateway >= 1.8 crashloops without the `ListenerSet` CRD:

  ```bash
  helm pull oci://docker.io/envoyproxy/gateway-helm --version v1.8.3 --untar
  kubectl apply --server-side --force-conflicts -f gateway-helm/charts/crds/crds/gatewayapi-crds.yaml
  kubectl apply --server-side --force-conflicts -f gateway-helm/charts/crds/crds/generated/
  ```

  `doctor` checks for the `ListenerSet` CRD when the controller is >= 1.8.

- **`ingressSources`:** Use `envoyGatewayIngressSources` with `gateways` for standard proxies, or `gatewayClasses` only when `EnvoyProxy` sets `mergeGateways: true`. Selecting the wrong label mode blocks Envoy-to-`ext_proc` under strict NetworkPolicy, causing fail-closed 500s (`ext_proc_error_gRPC_error_14`).
- **NetworkPolicy:** Your CNI must enforce NetworkPolicies (verified on Cilium) because the in-cluster callout is unauthenticated plaintext `h2c`. See [SECURITY.md](../SECURITY.md#generic-clusters-envoy-gateway).
- **Node CIDRs:** Unconfigured, `deploy` snapshots current node IPs for kubelet probes. On clusters that autoscale or replace nodes, configure a static node subnet CIDR on the cluster component (or `nodeCidrs` in legacy `provider.generic`) so new nodes can probe pods.
- **Failure mode:** Fails closed when the app has middleware, fails open otherwise. See [Routing service tuning](./configuration.md#routing-service-tuning).

## Managed GKE

`init` idempotently provisions the GKE cluster, static IP, Artifact Registry repository, GCS bucket, IAM service accounts, and managed TLS certificate, then scaffolds `adapter.config.mjs` and `.k8s-adapter/infrastructure.json`:

```bash
npx adapter-k8s init --project-id my-project --host app.example.com
```

Certificate Manager resource names include a hash of the hostname, keeping names distinct for hosts such as `a.b.example.com` and `a-b.example.com`.

The GKE target composes `gkeCluster()`, `gatewayApiExposure` (with controller-managed TLS via Certificate Manager, `gkeIngressSources()`, and `gkeHealthCheckPolicy()`), and `gkeNativeRouting()`. `gkeHealthCheckPolicy()` emits one `HealthCheckPolicy` for the stable origin Service.

When composing a GKE target manually, configure `gatewayApiExposure` with exactly one `{ type: "NamedAddress", value: addressName }` matching `gkeNativeRouting({ addressName })`. The routing project must match the `gkeCluster` project; cross-project traffic-extension registration is unsupported.

```mermaid
flowchart LR
  client["Internet"] --> urlmap["GCP Global External ALB (URL Map)"]
  urlmap --> cdn["Cloud CDN (Next.js cache key)"]
  cdn -->|"cache hit"| client
  cdn -->|"cache miss"| te["Traffic Extension (CEL skips static and uncovered public)"]

  subgraph gke["GKE Cluster (NetworkPolicy allows GFE + node CIDRs)"]
    rs["Routing Service (@next/routing)"]
    pools["App Pools (NEG backends :3000)"]
    mem[("Memorystore for Valkey (AUTH + TLS)")]
    pools <--> mem
  end

  te <-->|"ext_proc (TLS :8443)"| rs
  te -->|"HTTPRoute (x-upstream-pool)"| pools
```

The GKE callout uses server-authenticated TLS from Google's frontend rather than plaintext `h2c`, but still does not authenticate callers, so NetworkPolicy remains required.

GKE-specific capabilities:

- **Cloud CDN:** Next.js-aware cache key and per-build cache-tag invalidation on cutover. See [Cloud CDN (GKE)](./configuration.md#cloud-cdn-gke).
- **Managed Memorystore-for-Valkey:** Created with AUTH and TLS by default. Both `gkeCluster()` and legacy `provider.gke` compile an enabled cache without `cache.url` into the `gcp-memorystore` operation. See [Distributed cache](./configuration.md#distributed-cache-cache-components--ppr) and [SECURITY.md](../SECURITY.md#cache-security).
- **Split IAM:** Separates the pod-assumable registration identity (`<release>-deploy`) from the CLI push identity (`<release>-cli`). See [SECURITY.md](../SECURITY.md#cloud-iam-two-identities-split-by-pod-assumability).

## Custom cluster components

Cluster components declare concrete operations rather than a provider name:

```js
const clusterUid = process.env.CLUSTER_UID;
if (!clusterUid) throw new Error("CLUSTER_UID is required");

const cluster = defineClusterComponent({
  name: "on-prem",
  build(ctx) {
    return {
      identity: {
        kind: "kubernetes-namespace-uid",
        namespace: "kube-system",
        uid: clusterUid,
      },
      access: { kind: "kubeconfig-context", context: "on-prem" },
      registry: {
        repository: ctx.imageRegistry,
        authentication: { kind: "ambient-credentials" },
        digestLookup: { kind: "oci-distribution" },
      },
      network: {
        podCidrs: { kind: "kubernetes-node-pod-cidrs" },
        nodeCidrs: {
          kind: "kubernetes-node-addresses",
          addressTypes: ["InternalIP"],
        },
        missingSourcePolicy: "fail",
      },
    };
  },
});
```

Custom exposure and resource components emit typed Kubernetes objects and must declare their API requirements and readiness conditions. Raw YAML injection and inferred cloud names are rejected.

Cluster or resource components may also return `cache: CacheProvisioning` when `ctx.cache.kind === "managed"`. The compiler accepts at most one contribution, fingerprints it, validates it through the composition-plan parser, and derives its cleanup operation. Targets that do not provision a managed cache contribute nothing, causing an actionable error unless `cache.url` is configured or caching is disabled.

Any cluster, exposure, routing, or resource component may return `telemetry: TelemetrySource[]` describing its producer, owner, activation mechanism, protocols, propagation, signal names, workloads, and static attributes. The compiler validates unique IDs (rejecting the reserved `adapter.*` prefix), includes them in the target fingerprint, and surfaces them in `describe` and `doctor`.

## Writing a routing adapter

Create a custom routing component with `defineRoutingComponent`. Keep exposure and routing separate: `ingressExposure({ className: "nginx" })` already supports `ingress-nginx` with portable routing, and a native routing adapter is only appropriate when a controller can invoke `@next/routing` before the origin and pass signed dispatch headers to the selected pool.

A routing component implements two methods:

- `origin(context)`: Returns the destination referenced by the exposure. Only `{ kind: "kubernetes-service", service }` is currently supported. Must be deterministic for a given context.
- `build(context)`: Returns the routing plan, routing-tier settings, Kubernetes objects, API requirements, readiness checks, diagnostics, cleanup operations, and optional telemetry. Enabled routing tiers must declare their caller-authentication posture (both built-in native tiers declare no caller authentication and require enforced NetworkPolicies).

### Deferred proxy origins

`RoutingOrigin` uses a discriminated union so an external proxy origin (for example, incremental migrations to an external control plane) can be added later without changing the pool runtime. Currently only `{ kind: "kubernetes-service", service }` is implemented. Any future proxy origin must define and test:

1. External-origin identity, certificate validation, and TLS policy.
2. Explicit path ownership and fallback rules during partial migrations.
3. Authentication and stripping of internal dispatch and forwarding headers at both trust boundaries.
4. Streaming, cancellation, body limits, and WebSocket upgrade semantics.
5. Health and readiness gates that block cutover on failure.
6. Cache ownership and middleware ordering that prevent cache hits or proxy failures from bypassing middleware.

### Validating and testing a routing adapter

`compileTarget` validates the compiled target before YAML emission, rejecting invalid Service references, mismatched routing plans/tiers, transport or failure-policy conflicts, unknown fields, duplicate objects, and unsafe labels. External control-plane attachment uses versioned composition-plan operations (currently only `gcp-traffic-extension-v1`); new control planes must add their own versioned operation, parser, executor, readiness proof, and cleanup.

Contributor tests can import `compileTarget` from `@next-community/adapter-k8s/internal` (unstable internal subpath):

```ts
import { compileTarget } from "@next-community/adapter-k8s/internal";

const compiled = compileTarget(
  defineTarget({
    cluster: kubernetesCluster(),
    exposure: myCompatibleExposure,
    routing: myRoutingAdapter(),
  }),
  {
    releaseName: "conformance",
    namespace: "apps",
    buildId: "build-123",
    imageRegistry: "registry.example.com/team/app",
    pools: ["default", "api"],
    defaultPool: "default",
    failurePolicy: "closed",
  },
);

expect(compiled.plan.operations.routing.failurePolicy).toBe("closed");
expect(compiled.plan.operations.resources.objects).toContainEqual(
  expect.objectContaining({ kind: "YourRoutingPolicy" }),
);
```

In addition to compiler tests, a native routing adapter requires live controller tests confirming:

1. Middleware, redirects, rewrites, and headers match `next start`.
2. Clients cannot smuggle trusted dispatch headers to pools.
3. Failure policy matches controller behavior when the routing service is unavailable (middleware routes must fail closed).
4. Request bodies arrive intact, responses stream incrementally, and WebSocket upgrades work if claimed.
5. Emitted objects report declared readiness conditions, and missing controllers or rejected policies block cutover.
6. Cleanup deletes adapter-owned objects without touching shared Gateways, certificates, controllers, or namespaces.
7. NetworkPolicy enforcement is verified on the tested CNI.

Record the tested controller, version, Kubernetes version, CRD versions, CNI, transport, and failure mode in [docs/verification.md](./verification.md).

## Legacy provider configuration

`provider.gke` and `provider.generic` remain supported through 0.x and are planned for removal in 1.0. Internally they translate to built-in target definitions. They remain because `init` still scaffolds `provider.gke`, Cloud CDN is not yet a composed target component, and the GKE route-extension timeout lives under `provider.gke.serviceExtensions`. New configs should use `target: defineTarget(...)`; setting both `target` and `provider` is an error.

### `provider.generic`

Translates to `kubernetesCluster` + `gatewayApiExposure` + `envoyNativeRouting` (with Envoy proxy selectors generated automatically):

```js
provider: {
  generic: {
    gateway: {
      className: "eg", // must be an Envoy Gateway class
      hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
      tlsSecretName: "app-tls", // required when TLS is enabled
    },
    gatewayNamespace: "envoy-gateway-system",
    nodeCidrs: ["10.0.0.0/16"], // optional; pin on autoscaling clusters
  },
},
```

`gatewayNamespace` is the namespace containing Envoy data-plane proxy pods (default `envoy-gateway-system`). The compatibility translator admits both per-Gateway (`<release>-gateway`) and merged GatewayClass proxy labels.

### `provider.gke`

Translates to `gkeCluster` + `gatewayApiExposure` (controller-managed certificates, named address, `gkeIngressSources()`, `gkeHealthCheckPolicy()`) + `gkeNativeRouting`. `provider.gke.gateway.type: "ingress"` is rejected because the GKE traffic extension requires Gateway API.

## See also

- [Configuration reference](./configuration.md) — pools, env, cache, container strategy, variants
- [Lifecycle](./lifecycle.md) — deploy, rollback, destroy, doctor semantics
- [Verification](./verification.md) — tested versions and coverage boundaries
- [SECURITY.md](../SECURITY.md) — trust boundaries per target
