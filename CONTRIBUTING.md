# Contributing

This adapter prioritizes correctness and bounded failure behavior over throughput. A change is ready when its failure modes are explicitly handled and tested.

## Before editing

Run the focused test suite for the module you are changing. When fixing a bug with a local reproduction, add a failing regression test first. Keep existing code comments that document upstream Next.js behaviors or past incidents—they record constraints that are easy to break by accident.

Use the existing target interfaces for Kubernetes integrations:

| Concern                                               | Interface                 | Examples                                                 |
| ----------------------------------------------------- | ------------------------- | -------------------------------------------------------- |
| Cluster access, identity, registry, network discovery | `defineClusterComponent`  | kubeconfig, GKE                                          |
| Incoming traffic and TLS attachment                   | `defineExposureComponent` | Gateway API, shared HTTPRoute, Ingress                   |
| Next.js routing location                              | `defineRoutingComponent`  | portable origin, Envoy `ext_proc`, GKE traffic extension |
| Adapter-owned dependencies and policy objects         | `defineResourceComponent` | managed cache or policy components                       |

Do not add new `provider` keys. `provider.gke` and `provider.generic` are legacy inputs retained through 0.x. New cluster integrations must stay decoupled from registry, exposure, routing, and managed-resource choices (for example, adding EKS later should not assume ECR, ALB, Route 53, or ElastiCache).

Managed cache provisioning uses the `CacheProvisioning` operation. A cluster or resource component may contribute one `cache` operation when `ctx.cache.kind === "managed"`; the compiler rejects missing or conflicting contributions and derives cleanup from the operation. Do not add `managedCache` fields to `ClusterBuildResult` or introduce a cloud/provider enum.

## Routing integrations

Read [Writing a routing adapter](./docs/targets.md#writing-a-routing-adapter) before adding controller-specific code. Exposure and native routing are separate layers: `ingress-nginx` works today via `ingressExposure({ className: "nginx" })` with portable routing, and should only get a native routing component if it offers a pre-origin hook that can uphold the adapter's dispatch and failure contracts.

Keep controller-specific Kubernetes objects, API requirements, readiness checks, and diagnostics inside the component that owns them. The target compiler must not branch on controller names.

## Required checks

Run these before finishing a change:

```bash
npm test
npx tsc --noEmit
npm run lint
```

Run `npm run build` whenever exports, generated bundles, declaration types, or protobuf consumers change. Do not run the live GKE suite casually. The local e2e harness (`npm run test:e2e`) takes ~16–17 minutes with default concurrency (`NEXT_TEST_CONCURRENCY=4`) and a pinned Next.js ref.

New routing adapters require compiler tests plus live controller verification. Record tested Kubernetes, controller, CRD, and CNI versions in [docs/verification.md](./docs/verification.md), covering failure policy, request bodies, streaming, readiness, cleanup, and middleware bypass prevention.

Maintainer release steps are documented in [docs/releasing.md](./docs/releasing.md).
