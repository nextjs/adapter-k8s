# Choosing a routing mode

All three modes use `@next/routing`. **Exposure** determines how a request enters the cluster; **routing** determines which process evaluates Next.js middleware, redirects, and rewrites, and selects the handler.

| Mode                   | First routing decision                               | When to choose it                                                             |
| ---------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| `portableRouting()`    | The app's origin pool                                | Standard Ingress or Gateway API with the fewest moving parts.                 |
| `envoyNativeRouting()` | A routing service called by Envoy Gateway            | You run Envoy Gateway and want to scale routing independently from rendering. |
| `gkeNativeRouting()`   | A routing service called by the Google load balancer | You use the managed GKE Gateway with a Google Cloud traffic extension.        |

Omitting `routing` from `defineTarget` selects `portableRouting()`, including on GKE clusters. The legacy presets `provider.generic` and `provider.gke` select Envoy native and GKE native respectively. Setting a GatewayClass alone does not enable native routing.

## Follow a request

Suppose middleware rewrites `/account` to `/profile`, and `/profile` is assigned to a pool other than the default pool.

### Portable

```mermaid
flowchart LR
  gw["Gateway or Ingress"] --> origin["Origin Service"]
  origin --> def["Default Pool (runs @next/routing + middleware)"]
  def -->|"rewritten to /profile (signed hop)"| prof["Profile Pool (runs handler)"]
```

The origin pool resolves the request and proxies it to the owning pool when needed. Requests handled by the default pool need no forwarding hop. There is no separate routing Deployment, so size the default pool for the traffic it resolves before forwarding. See [Portable Gateway API or Ingress](targets.md#portable-gateway-api-or-ingress).

### Envoy native

```mermaid
flowchart LR
  eg["Envoy Gateway"] <-->|"ext_proc (h2c)"| rs["Routing Service (middleware: /account to /profile)"]
  eg -->|"owning mode (x-upstream-pool)"| prof["Profile Pool (verifies proof, runs handler)"]
  eg -.->|"origin mode (first install, topology change, or emit)"| origin["Origin Pool (verifies proof, proxies cross-pool)"]
  origin -.->|"signed hop"| prof
```

Envoy calls the in-cluster routing service over HTTP/2 (`h2c`). Redirects and immediate middleware responses finish here. For a rewrite, Envoy forwards the request with signed dispatch headers that the receiving pool verifies before reusing.

Direct routing to the owning pool depends on the deployed `HTTPRoute`. First installs, topology changes, and offline `emit` bundles route through the origin Service. `deploy` enables direct routing after verifying an unchanged pool topology with ready endpoints. Check the `HTTPRoute` annotation `adapter-k8s.dev/native-pool-routing` for `origin` or `owning`. See [Envoy Gateway native routing](targets.md#envoy-gateway-native-routing).

### GKE native

```mermaid
flowchart LR
  glb["Google External ALB"] <-->|"Traffic Extension (TLS ext_proc)"| rs["Routing Service (middleware: /account to /profile)"]
  glb --> gw["GKE Gateway Backend"]
  gw --> origin["Origin Pool (verifies proof)"]
  origin -.->|"cross-pool proxy if rewrite changes pool"| prof["Profile Pool (runs handler)"]
```

The Google load balancer calls the same routing service over TLS. The Gateway's routes determine the backend, so a rewrite can still require an origin or cross-pool hop. During cutover, backend health propagation can keep both builds in the active Service longer than a standard Kubernetes rollout. See [Managed GKE](../README.md#managed-gke-provisioned-infrastructure).

Both native modes require the [NetworkPolicy boundary](../README.md#security). Requests with bodies covered by middleware and middleware requiring Next's Edge runtime can defer to pool-local resolution. Static files can also reach the callout unless excluded.

## Adding a CDN

A fresh hit at an upstream CDN skips all three routing modes. The routing mode only runs on cache misses, bypasses, and origin revalidations. The adapter does not deploy middleware to external CDN edge workers.

| Mode         | Origin target                                        | Origin behavior                                                                                |
| ------------ | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Portable     | Ingress or Gateway serving the origin Service        | The origin pool resolves the request and forwards cross-pool if needed.                        |
| Envoy native | Envoy Gateway listener matching the app's HTTPRoute  | Envoy calls the routing service (may still route via origin during rollout).                   |
| GKE native   | Google load balancer with traffic extension attached | Google selects a backend before calling the extension; a rewrite can trigger a cross-pool hop. |

Preserve the public hostname, scheme, path, and query string to the origin. Pointing a tunnel or private load balancer directly at an app Service bypasses the gateway integration; the pool then falls back to local resolution. For example, a Cloudflare Tunnel intended to preserve Envoy routing must target the Envoy listener.

### Choosing what to cache

For an operator-managed CDN, start with caching disabled. Allow shared caching only for content-hashed assets that are outside middleware and request-dependent rules (check your middleware matchers even for `/_next/static/`, and handle mutable `public/` files separately). Keep middleware-covered paths, personalized responses, Server Actions, and PPR streams uncached. To avoid repeated disk reads after middleware runs, use the [middle cache](configuration.md#middle-cache-for-build-assets).

The adapter sends `Cache-Control: no-cache` (or stricter) on middleware-covered responses. [Cloud CDN](https://docs.cloud.google.com/cdn/docs/caching) revalidates `no-cache` entries before reuse under the adapter's configuration, whereas other CDNs differ—for example, [Fastly](https://www.fastly.com/documentation/guides/full-site-delivery/caching/about-cache-control-headers/) ignores `no-cache`, `no-store`, and `must-revalidate` in its default cache handling. Configure your CDN to pass middleware-covered paths straight to the origin and avoid forcing a minimum TTL on them.

Before caching App Router responses, ensure the CDN cache key varies by host, query string, and the Next.js headers `RSC`, `Next-Router-State-Tree`, `Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, and `Next-Url`. Keep `/_next/image` uncached unless the CDN also keys on source URL, width, quality, negotiated image format, and any middleware covering the source path.

### Deploy and rollback

Only the [legacy GKE Cloud CDN integration](configuration.md#cloud-cdn-gke) automates cache invalidation. With other CDNs, rely on versioned asset URLs and plan invalidation for both deploy and rollback. Before adding middleware to a previously cached URL, disable shared caching for that URL, purge existing entries, and confirm propagation before relying on the new middleware behavior. Switching Service selectors or revalidating Valkey does not evict external CDN entries.

## During promotion and rollback

During a rollout, the active app Service can still point to blue while green routing pods begin handling callouts. When a green routing pod observes a different committed build ID, it defers resolution to the receiving pool: blue pools run blue middleware, and green pools run green middleware. This also defers redirects when the incoming build removes middleware. Direct pool routing can temporarily fall back to an extra hop during this window.

```mermaid
sequenceDiagram
  participant Client
  participant GW as Gateway / LB
  participant RS as Routing Pod (Green)
  participant Pool as Active Service Pool (Blue)

  Client->>GW: Request /account
  GW->>RS: ext_proc callout
  Note over RS: Projected committed build is Blue (differs from Green)
  RS-->>GW: Defer decision (no signed dispatch headers)
  GW->>Pool: Forward original request
  Note over Pool: No trusted proof, resolves locally with Blue middleware
  Pool-->>Client: Consistent Blue response
```

The projected build ID is an asynchronous hint updated after the selector switch, so pool-local resolution can continue briefly after commit. Conversely, an old routing pod can still serve a request routed to a newer pool. The pool always verifies the dispatch proof and resolves locally if verification fails. **Keep middleware side effects idempotent:** neither readiness checks nor the build-ID hint guarantee single execution per request during rollout overlap.

| Situation                                          | Expected behavior                                                                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| App is ready, incoming routing never becomes ready | The rollout gate blocks promotion and the CLI attempts to restore the outgoing routing revision.                               |
| Only some new routing replicas are ready           | Old replicas continue serving; a mixed rollout cannot pass the final revision check.                                           |
| Routing loses readiness during GKE backend warm-up | The CLI re-checks before dropping outgoing endpoints; a failed switch attempts to restore the original state.                  |
| The CLI stops during GKE overlap                   | Keep both builds running and follow [Resuming an interrupted GKE rollback](lifecycle.md#resuming-an-interrupted-gke-rollback). |

Because cutover spans separate Kubernetes resources, a pod can fail after a check passes. On first install there is no outgoing build to restore. On upgrades, verify active selectors, ready replicas, and committed generation before retiring an older revision. See [docs/lifecycle.md](lifecycle.md) and [docs/verification.md](verification.md).
