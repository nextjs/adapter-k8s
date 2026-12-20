# @next-community/adapter-k8s

Build and deploy Next.js applications as independently scalable Kubernetes pools. The adapter uses the Next.js `adapterPath` API to generate Helm charts, Dockerfiles, and routing manifests from the build output.

```bash
npx adapter-k8s deploy
```

## What it does

At build time, the adapter analyzes your Next.js build output and generates:

- **Pool servers** that load and invoke route handlers directly via `import()` instead of running `next start`.
- **A routing service** running `@next/routing` for middleware, rewrites, and redirects, attached to the load balancer or gateway as an `ext_proc` extension when using native routing.
- **A Helm chart** containing Deployments, Services, Gateway or Ingress resources, HTTPRoutes, and NetworkPolicies.
- **Dockerfiles** containing only the traced assets each pool needs (or a single shared image).

At deploy time, the CLI builds and pushes images, resolves immutable registry digests, applies the Helm release, verifies readiness, and performs a blue/green Service selector cutover.

Key capabilities:

- **Composable targets:** Cluster access, traffic exposure, and Next.js routing are configured independently via `defineTarget`. See [docs/targets.md](./docs/targets.md).
- **Distributed cache:** With Valkey or Redis configured, cache components, PPR, ISR, and `revalidateTag` / `revalidatePath` are shared across replicas. See [Distributed cache](./docs/configuration.md#distributed-cache-cache-components--ppr).
- **Optional build-asset sidecar (`middleCache`):** Caches static build and `public/` file bytes in a per-pod Go sidecar after routing and middleware execute, preserving per-request headers and cookies. See [Middle cache for build assets](./docs/configuration.md#middle-cache-for-build-assets).
- **CDN compatibility:** Works behind an upstream CDN when middleware-covered routes bypass shared caching. See [Adding a CDN](./docs/routing.md#adding-a-cdn).

## Status

This package is **not published to npm** and is **experimental**. APIs and generated manifests may change before 1.0.

| Profile                         | Current evidence                                                                  | Boundary                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Pool runtime                    | Upstream Next.js e2e suite on recorded Next refs                                  | Known failures and exact refs are listed in [docs/verification.md](./docs/verification.md).           |
| GKE traffic extension           | Live multi-replica deploy, rollback, roll-forward, CDN, cache, and routing checks | GKE is the only cloud-provisioned profile today.                                                      |
| Generic Envoy Gateway           | Live K3s and Scaleway/Cilium deployments at recorded versions                     | Other Gateway API controllers are not implied.                                                        |
| Portable Gateway API or Ingress | Live K3s Gateway API deploy and rollback, plus schema and unit tests              | `ingress-nginx` works as an exposure with pool-local routing; its live controller matrix is untested. |

AWS/EKS components are deferred. The target interfaces separate cluster access, registry, exposure, routing, and managed resources so future cloud targets can be added without modifying the pool runtime. Performance under sustained load has not been benchmarked.

### When to use this instead of `output: "standalone"`

Running `output: "standalone"` across multiple replicas is simpler if you do not need per-route pool isolation, shared cross-replica cache revalidation, or verified blue/green cutover. Use this adapter when you need:

- Independently scaled route pools while `@next/routing` preserves Next.js middleware, rewrites, and redirects.
- Shared Valkey/Redis state for cache entries and `revalidateTag` / `revalidatePath` propagation across replicas.
- Blue/green cutover that verifies every pool and the routing tier before moving active Service selectors, with symmetric rollback and GitOps-safe resource retention.

## Requirements

- **Node.js:** Node.js >= 20.16.0 on Node 20, or >= 22.3.0 on Node 22 and newer. Local `emulate` requires Node 24 because generated routing manifests use Node 24 inline regex modifier groups; emitted container images pin Node 24.
- **Next.js:** Next.js >= 16.3.8 and < 17.0.0. Tested versions include 16.3.x starting at 16.3.8 and exactly 16.5.1 (development, fixtures, and `@next/routing` use 16.5.1). Other stable 16.x versions warn at build and startup; unsupported versions and unpinned prereleases error unless `ADAPTER_K8S_ALLOW_UNSUPPORTED_NEXT=1` is set in both build and runtime environments.
- **Kubernetes:** >= 1.33 schema floor with the APIs required by your target components. Use an upstream-supported Kubernetes minor in production.
- **Tools:** `kubectl`, Helm >= 3.2 (Helm 3 uses client-side upgrades; Helm 4 uses server-side apply), and a container runtime (`docker`, `podman`, or `nerdctl`).
- **Target-specific:** [Envoy Gateway](https://gateway.envoyproxy.io/) only for `envoyNativeRouting()`; `gcloud` only for GKE targets.

### Reserved paths

`/healthz` (liveness) and `/readyz` (readiness and cutover gate) are reserved by the adapter. A route, static output, or `public/` file at either path fails the build. Use paths like `/health` or `/api/ready` instead.

## Choosing a routing mode

| Mode                   | Where Next.js routing runs                              | When to use it                                              |
| ---------------------- | ------------------------------------------------------- | ----------------------------------------------------------- |
| `portableRouting()`    | In the origin pool                                      | Default for standard Ingress or Gateway API.                |
| `envoyNativeRouting()` | In a routing service called by Envoy Gateway            | Scale middleware independently on an Envoy-managed Gateway. |
| `gkeNativeRouting()`   | In a routing service called by the Google load balancer | Use a GKE Gateway with a Google Cloud traffic extension.    |

Omitting `routing` from `defineTarget` selects `portableRouting()`. The legacy presets `provider.generic` and `provider.gke` select Envoy native and GKE native respectively. See [docs/routing.md](./docs/routing.md) for request flows and rollout behavior.

## Quick start: existing Kubernetes cluster

This setup uses standard Kubernetes resources and the exposure API you choose, with Next.js routing running in the origin pool. You remain responsible for validating your GatewayClass or Ingress controller's TLS, CNI policy enforcement, and streaming support.

### 1. Install

Until the package is published to npm, install from source:

```bash
git clone https://github.com/nextjs/adapter-k8s && cd adapter-k8s
npm install && npm run build && npm link
cd ../your-app && npm link @next-community/adapter-k8s
```

Once published:

```bash
npm install @next-community/adapter-k8s
```

### 2. Configure the adapter

Configure the top-level Next.js `adapterPath` option in `next.config.mjs`:

```js
// next.config.mjs
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

export default {
  adapterPath: require.resolve("@next-community/adapter-k8s"),
};
```

Alternatively, export `NEXT_ADAPTER_PATH` in the shell or CI job that runs `next build`:

```bash
export NEXT_ADAPTER_PATH=@next-community/adapter-k8s
```

See the [Next.js adapter configuration docs](https://nextjs.org/docs/app/api-reference/adapters/configuration) and [`@next/routing` status](https://nextjs.org/docs/app/api-reference/adapters/routing-with-next-routing).

Next, create `adapter.config.mjs`:

```js
import {
  createK8sAdapter,
  defineTarget,
  envoyGatewayIngressSources,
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
  target: defineTarget({
    cluster: kubernetesCluster({
      access: { kind: "kubeconfig-context", context: "production" },
    }),
    exposure: gatewayApiExposure({
      className: "eg",
      hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
      tlsSecretName: "app-tls",
      ingressSources: envoyGatewayIngressSources({
        // Namespace containing the Envoy proxy pods.
        namespace: "envoy-gateway-system",
        // Must match <releaseName>-gateway and the release namespace.
        gateways: [{ name: "my-app-gateway", namespace: "default" }],
      }),
    }),
  }),
});
```

Use `ingressExposure({ className: "nginx", ... })` for an Ingress controller. Every external exposure requires a non-empty `ingressSources` allowlist (for `ingress-nginx`, select its data-plane Helm instance label, such as `app.kubernetes.io/instance: external-ingress-nginx`). `deploy` prompts to confirm the target cluster (pass `--yes` in CI) unless both `access` and `identity` are pinned. See [docs/targets.md](./docs/targets.md#portable-gateway-api-or-ingress).

**Attaching to a shared Gateway:** If your cluster already runs a shared Gateway that terminates TLS, use `httpRouteExposure` so the adapter emits only an `HTTPRoute`:

```js
exposure: httpRouteExposure({
  className: "envoy",
  parentRefs: [{ name: "envoy-external", namespace: "network" }],
  hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
  ingressSources: envoyGatewayIngressSources({
    namespace: "network",
    gateways: [{ name: "envoy-external", namespace: "network" }],
  }),
}),
```

For private registries where nodes lack ambient pull credentials, add top-level `imagePullSecrets: ["docker-regcred"]`. You must create that Secret in the application namespace yourself.

### 3. Declare the registry

For non-GKE clusters, create `.k8s-adapter/infrastructure.json` with your release identity and container registry:

```json
{
  "releaseName": "my-app",
  "containerRegistry": "registry.example.com/my-app",
  "hosts": ["app.example.com"]
}
```

Cluster nodes must be able to pull from this registry.

### 4. Deploy

```bash
npx adapter-k8s deploy
```

`deploy` builds and pushes pool images (plus the routing service when enabled), runs preflight checks and `helm upgrade`, verifies pod and target readiness, and cuts traffic over blue/green. See [docs/targets.md](./docs/targets.md#portable-gateway-api-or-ingress) for TLS, cert-manager, and NetworkPolicy details.

## Envoy Gateway: middleware at the edge

When using [Envoy Gateway](https://gateway.envoyproxy.io/), add `envoyNativeRouting()` to run middleware, rewrites, and redirects in the routing service via `ext_proc`:

```js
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
  routing: envoyNativeRouting(),
}),
```

`deploy` verifies that `EnvoyExtensionPolicy` reports `Accepted=True` before cutover. Because the in-cluster callout uses plaintext `h2c` and does not authenticate callers, your CNI must enforce NetworkPolicies (verified on Cilium). Review [SECURITY.md](./SECURITY.md) before using this on a shared cluster.

Envoy Gateway 1.5.4–1.8.3 is live-verified; `deploy` warns outside that range. Upgrading Envoy Gateway across minors requires applying its CRDs before running `helm upgrade` (1.8+ requires the `ListenerSet` CRD). With `httpRouteExposure`, the extension policy targets the app's `HTTPRoute` rather than the shared Gateway. See [docs/targets.md](./docs/targets.md#envoy-gateway-native-routing).

## Managed GKE: provisioned infrastructure

On GKE, `init` idempotently provisions the cluster, static IP, Artifact Registry repository, GCS bucket, IAM service accounts, and managed TLS certificate, then scaffolds `adapter.config.mjs` and `.k8s-adapter/infrastructure.json`:

```bash
npx adapter-k8s init --project-id my-project --host app.example.com
```

The GKE path adds Cloud CDN with a Next.js-aware cache key and managed Memorystore-for-Valkey provisioning. `gkeCluster()` provides the same managed-cache provisioning to composed targets; `init` currently scaffolds the legacy `provider.gke` shape until Cloud CDN moves into the target composition API. See [docs/targets.md](./docs/targets.md#managed-gke).

## CLI commands

| Command    | What it does                                                                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`     | Provision GKE infrastructure and scaffold config (`--project-id`, `--region`, `--host`, `--dry-run`).                                               |
| `deploy`   | Build, push, and deploy with blue/green cutover (`--skip-build`, `--skip-push`, `--dry-run`).                                                       |
| `emit`     | Render a committable GitOps bundle with no cluster contact (`--cutover`, `--secrets`, `--previous-bundle`). See [docs/gitops.md](./docs/gitops.md). |
| `migrate`  | Add prune-protection annotations to an existing imperative release before enabling a pruning GitOps reconciler.                                     |
| `rollback` | Restore the previous build's pools, routing tier, and Service selectors. Symmetric: running it again rolls forward.                                 |
| `doctor`   | Check prerequisites, cloud resources, Kubernetes state, load-balancer health, and DNS/TLS.                                                          |
| `emulate`  | Run the full request path locally: Envoy -> routing service -> pool server.                                                                         |
| `describe` | Print a live deployment overview with pod counts and revision tags.                                                                                 |
| `tail`     | Stream color-coded logs from all release workloads.                                                                                                 |
| `destroy`  | Delete release-scoped resources while preserving and reporting shared infrastructure (cluster, registry, managed certs).                            |

Run `npx adapter-k8s --help` for the full flag list. Lifecycle and state details are in [docs/lifecycle.md](./docs/lifecycle.md).

## Architecture

The diagram below shows the request path for native routing (`envoyNativeRouting()` or `gkeNativeRouting()`). In portable mode (`portableRouting()`), there is no routing-service callout and `@next/routing` runs directly in the origin pool. See [docs/routing.md](./docs/routing.md) for per-mode flows and rollout fallbacks.

> **Upstream CDNs sit in front of all three routing modes.** The adapter does not deploy middleware to CDN edge workers. A fresh CDN cache hit bypasses the adapter completely. See [Adding a CDN](./docs/routing.md#adding-a-cdn) for cache bypass and key rules.

```mermaid
flowchart LR
  client["Client"] --> cdn["CDN (optional)"]
  cdn -->|"fresh hit"| client
  cdn -->|"miss, bypass, or revalidate"| gw["Load Balancer / Gateway"]

  subgraph cluster["Kubernetes Cluster"]
    rs["Routing Service (@next/routing)"]
    poolA["Pool A (SSR)"]
    poolB["Pool B (API)"]
    cache[("Valkey / Redis (optional)")]
    poolA -.->|"authenticated cross-pool proxy"| poolB
    poolA <--> cache
    poolB <--> cache
  end

  gw <-->|"ext_proc callout (native modes)"| rs
  gw -->|"HTTPRoute (x-upstream-pool or origin)"| poolA
  gw -->|"HTTPRoute (x-upstream-pool)"| poolB
```

1. Fresh CDN hits return from the CDN. Misses, bypasses, and revalidations continue to the gateway.
2. In native routing modes, the gateway calls the routing service, which runs `@next/routing` and returns an immediate response, selects a pool via `x-upstream-pool` with a signed dispatch proof, or defers resolution to the pool.
3. The gateway forwards to the owning pool when direct dispatch is enabled, or to the origin pool (which proxies cross-pool when needed). The receiving pool verifies the dispatch proof before trusting it and falls back to local resolution on mismatch.

Between `envoyNativeRouting` and `gkeNativeRouting`, the routing-service image is identical; Envoy connects over in-cluster `h2c`, while GKE connects over server-authenticated TLS. Neither authenticates the caller, so NetworkPolicy isolation is required for both.

## Configuration

Routes can be split across independently scaled pools:

```js
pools: {
  ssr:   { routes: ["appPages"], scaling: { min: 2, max: 20, targetCPU: 70 } },
  api:   { routes: ["appRoutes", "pagesApi"], scaling: { min: 2, max: 10, targetCPU: 60 } },
  heavy: { routes: ["/api/generate-report", "/api/export/*"], scaling: { min: 1, max: 5, targetCPU: 50 } },
},
```

See [docs/configuration.md](./docs/configuration.md) for the full configuration reference: route matching, runtime environment variables, Valkey/Dragonfly cache, response compression, build-asset middle cache, previous-build retention, container strategies, and config variants.

### Experimental WebSocket Route Handlers

The pool runtime implements Next.js's generated Node.js `upgradeHandler` contract for experimental WebSocket Route Handlers (`experimental.webSocketRouteHandlers` / `NextResponse.upgrade()`), which is not yet in stable Next.js.

- Upgrades follow normal routing, middleware, rewrite, and cross-pool tunnelling paths; missing or non-App-Route targets return `404`, and plain HTTP requests return Next.js's `426 Upgrade Required` fallback.
- Scope is limited to Node.js App Route handlers. External WebSocket rewrites are rejected to preserve SSRF controls.
- Connections and topic subscriptions are process-local and are not migrated across deploys, scale-down, or node replacement. Draining pods give sockets a bounded drain window and normally send close code `1001`. See [Long-lived requests during cutover](./docs/lifecycle.md#long-lived-requests-during-cutover) and [verification coverage](./docs/verification.md#known-coverage-gaps).

## CI/CD and GitOps

**Manual CI/CD:** Everything the CLI does can be run with a container runtime, `helm`, and (on GKE) `gcloud`. See [docs/ci-cd.md](./docs/ci-cd.md) for pipeline steps, registry digest resolution, and manual blue/green cutover.

**GitOps (Argo CD and Flux):** `adapter-k8s emit` renders a committable bundle with digest-pinned values and externalized or SOPS-encrypted secrets without contacting the cluster:

```bash
npx adapter-k8s emit --secrets sops        # or --secrets external (default)
# Writes .k8s-adapter/gitops/ : chart/ values/ manifests/ secrets/ emit-metadata.json
```

Replace the bundle directory wholesale on each release and exclude it from Renovate and Flux image automation (a `renovate.json5` fence is included).

> **Warning:** Do not point an auto-syncing reconciler at a chart without Service selector ignore rules. The rendered chart points active Services at the pre-cutover build, so drift correction reverts traffic to a scaled-to-zero Deployment. Use `emit --cutover job` with the selector ignore rules in [docs/gitops.md](./docs/gitops.md).

For releases previously deployed with `adapter-k8s deploy`, run `npx adapter-k8s migrate` once before enabling a pruning reconciler so previous-build rollback objects are annotated against pruning. See [docs/gitops.md](./docs/gitops.md) for the Flux recipe, SOPS setup, and reconciler rules (and [plans/gitops-deployment-strategies.md](./plans/gitops-deployment-strategies.md) for the underlying design notes).

## Security

Summary of defaults (full threat model in [SECURITY.md](./SECURITY.md)):

- Containers run non-root with read-only root filesystems, dropped capabilities, seccomp `RuntimeDefault`, and no mounted service-account tokens.
- Default-deny ingress NetworkPolicies allow only load-balancer/gateway sources, kubelet probes, and sibling pool pods. `deploy` aborts if isolation cannot be established.
- Routing-to-pool and cross-pool dispatch headers are authenticated with a per-request HMAC proof derived from a per-build Kubernetes Secret. Untrusted dispatch headers are stripped.
- **Known limit:** The routing-service callout does not authenticate callers yet, so NetworkPolicy enforcement is required to prevent unauthorized pods from obtaining signed routing verdicts. Review the [threat model](./SECURITY.md#threat-model-in-one-paragraph) before running native routing on a shared cluster.
- Images are pinned to immutable registry `@sha256:` digests. Rollback reads routing image digests from live workload history rather than mutable ConfigMap metadata. See [Image provenance](./SECURITY.md#image-provenance).
- GKE IAM splits permissions between a minimally scoped in-cluster identity (`<release>-deploy`) and a non-pod-assumable CLI identity (`<release>-cli`).

## Agent skills

The package ships [Agent Skills](https://agentskills.io) in [`skills/`](./skills):

- **configure** — inspects existing cluster access, GatewayClasses, IngressClasses, and registry hints, then writes and validates `adapter.config.mjs`.
- **deploy** — walks through deployment, readiness gates, GitOps cluster PRs, and failure diagnosis.
- **troubleshoot** — runs `doctor` first and routes symptoms to concrete fixes.

Most coding agents do not auto-load skills from `node_modules`. After installing, either symlink them with [`npx skills-npm setup`](https://github.com/antfu/skills-npm) or point your agent directly at `node_modules/@next-community/adapter-k8s/skills/configure/SKILL.md` (and `deploy/SKILL.md` for deployment). See the [two-PR agent workflow](./docs/gitops.md#two-pr-agent-onboarding) for split app/cluster repositories.

## Documentation

- [docs/routing.md](./docs/routing.md) — routing modes, CDN integration, and rollout behavior
- [docs/targets.md](./docs/targets.md) — target composition, shared Gateways, Envoy Gateway, GKE, and custom components
- [docs/configuration.md](./docs/configuration.md) — full configuration and environment-variable reference
- [docs/lifecycle.md](./docs/lifecycle.md) — deploy, blue/green cutover, rollback, destroy, doctor, and state
- [docs/ci-cd.md](./docs/ci-cd.md) — running deployments in CI without the CLI
- [docs/gitops.md](./docs/gitops.md) — `adapter-k8s emit`, cutover Jobs, Flux recipes, and reconciler hazards
- [docs/verification.md](./docs/verification.md) — verification ledger, test layers, and known coverage gaps
- [SECURITY.md](./SECURITY.md) — security model and known limits
- [CONTRIBUTING.md](./CONTRIBUTING.md) — contributor guidelines and [writing a routing adapter](./docs/targets.md#writing-a-routing-adapter)

## Roadmap

- Skew protection (versioned routing for zero-mismatch deploys)
- mTLS caller authentication on the routing callout
- Additional exposure/routing presets; AWS/EKS components after 1.0
- Operational hardening: connection pooling, routing-service tuning, and load benchmarks

## License

MIT
