# Choosing a routing mode

All three modes use `@next/routing`. **Exposure** determines how a request
enters the cluster. **Routing** determines which process evaluates Next.js
middleware, redirects and rewrites and chooses the handler.

| Mode                   | First routing decision                               | Choose it when                                                                 |
| ---------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------ |
| `portableRouting()`    | The app's origin pool                                | You want standard Ingress or Gateway API and the fewest moving parts.          |
| `envoyNativeRouting()` | A routing service called by Envoy Gateway            | You operate Envoy Gateway and want to scale routing separately from rendering. |
| `gkeNativeRouting()`   | A routing service called by the Google load balancer | You use the managed GKE Gateway and its traffic extension.                     |

**Defaults depend on the entry point.** Omitting `routing` from `defineTarget`
selects portable routing, including on a Kubernetes cluster hosted on GKE.
The compatibility presets `provider.generic` and `provider.gke` select Envoy
native and GKE native respectively. A GatewayClass alone does not select a
native routing integration.

## Follow a request

Suppose middleware rewrites `/account` to `/profile`, and the profile handler
belongs to a pool other than the default pool.

### Portable

```text
Gateway or Ingress → origin Service → default pool → profile pool
                                      middleware     handler
```

The origin pool resolves the request and proxies it to the owning pool when
necessary. A handler in the default pool needs no forwarding hop. There is
no separate routing Deployment. Size the default pool for the traffic it
receives before forwarding. See the [portable setup](targets.md#portable-gateway-api-or-ingress).

### Envoy native

```text
Envoy Gateway ── ext_proc callout ──→ routing service
              ←── routing decision ── middleware
              └────────────────────→ profile pool or origin
```

Envoy calls the in-cluster routing service over HTTP/2. A redirect or middleware
response can finish at this step. For a rewrite, the gateway forwards the
request with a dispatch decision. The receiving pool verifies it before reuse.

Direct routing to the owning pool depends on the deployed HTTPRoute. First
installs, topology changes and offline bundles use the origin. The CLI can
enable direct routing after verifying an unchanged topology with ready
endpoints. Inspect the HTTPRoute annotation
`adapter-k8s.dev/native-pool-routing` for `origin` or `owning`.
[Envoy setup and limits](targets.md#envoy-gateway-native-routing)

### GKE native

```text
Google load balancer ── traffic extension ──→ routing service
                      ←── routing decision ── middleware
                      └────────────────────→ Gateway backend → app pool
```

The Google load balancer calls the same routing service over TLS. The
installed Gateway routes determine the backend. A request can still need
an origin or cross-pool hop. During a switch, backend health propagation can
keep both builds in the active Service for longer than a Kubernetes rollout
alone. See the [managed GKE setup](../README.md#managed-gke-provisioned-infrastructure).

Both native modes require the [NetworkPolicy boundary](../README.md#security).
When a CDN is enabled, hits can be served before the routing callout.
Middleware-covered responses use `Cache-Control: no-cache`. Static assets
can skip the callout. Body-dependent requests and middleware requiring
Next's Edge runtime can require resolution in the pool.

## During promotion and rollback

The stable app Service can still select blue when green routing pods begin
receiving calls. A green routing pod that observes a
different committed build hands the entire decision to the receiving pool.
If blue receives the request, blue middleware handles it. If green receives
it, green middleware handles it. This also defers redirects when the incoming
build removes middleware. This happens automatically. Direct routing
can temporarily give way to an extra hop.

A projected build ID is a hint. It updates asynchronously after the selector
switch, so local resolution may continue for a while after commit. An old
routing pod can also see a matching ID while the request reaches a newer
pool. The pool always verifies the dispatch decision and resolves locally if
it cannot reuse it. **Keep middleware side effects idempotent.** Neither
readiness checks nor this hint guarantee exactly one execution per request.

| Situation                                          | Expected behavior                                                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| App is ready, incoming routing never becomes ready | The rollout gate blocks promotion and the CLI attempts to restore the outgoing routing revision.                    |
| Only some new routing replicas are ready           | Old replicas can keep serving. A mixed rollout cannot satisfy the final revision check.                             |
| Routing loses readiness during GKE backend warm-up | The CLI checks again before dropping outgoing endpoints. A failed switch attempts to restore the original selector. |
| The CLI stops during GKE overlap                   | Keep both builds running and follow the [recovery procedure](lifecycle.md#resuming-an-interrupted-gke-rollback).    |

These are ordered operations across separate resources. A pod can fail after
a check. On first install there is no outgoing build to restore. On an upgrade,
verify the active selectors, ready replicas and committed generation before
retiring a revision. See [deployment ordering](lifecycle.md) and the
[live tests](verification.md).
