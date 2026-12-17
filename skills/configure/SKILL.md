---
name: configure
description: adapter.config.mjs and application-PR authoring guidance for @next-community/adapter-k8s. Use when preparing a project for the adapter, opening a project-only setup PR, creating or editing adapter.config.mjs, picking a target composition (kubernetesCluster, gkeCluster, gatewayApiExposure, httpRouteExposure, ingressExposure, manualExposure, envoyNativeRouting), setting up pools, or preparing to run npx adapter-k8s deploy or emit.
---

# Configure adapter-k8s

Produce a working `adapter.config.mjs` from what the environment already knows: inspect the cluster first, ask only for what cannot be discovered, then validate with a local build and dry run.

## Rules

- **Discover before asking.** Never ask for values that `kubectl`, `gcloud`, or local config files can answer.
- **Never put secrets in `adapter.config.mjs`.** It is normally committed to git; use `{ secret, key }` or `{ configMap, key }` references. `NEXT_PUBLIC_*` variables are build-time only and rejected in `env`.
- **Use `envoyNativeRouting()` only for Envoy-managed GatewayClasses.** Non-Envoy controllers accept the Gateway but ignore `EnvoyExtensionPolicy`. When unsure, omit `routing` to use the `portableRouting()` default.
- **Use `target` or legacy `provider`, never both.** Validation rejects combining them.
- **Only use documented keys.** Every key must exist in `K8sAdapterConfig` (`dist/types.d.ts`) and every component in `dist/target/components.d.ts`.
- **Keep project-PR tasks inside the application repo.** Add the dependency, lockfile, adapter wiring, `adapter.config.*`, and optional public-recipient `.sops.yaml` rule. Do not edit a cluster repository, push images, run `emit`, apply Kubernetes resources, or merge PRs.

## Step 1: Inspect existing access

```bash
# Cluster access and flavor (a *.gke.gcloud.google.com or gke_* context indicates GKE)
kubectl config get-contexts -o name   # stop if empty: no cluster access
kubectl config current-context        # may fail if no context is active
kubectl cluster-info

# Installed exposure classes and shared Gateways
kubectl get gatewayclass              # CONTROLLER column: gateway.envoyproxy.io/... = Envoy Gateway
kubectl get ingressclass
kubectl get gateway -A                # prefer attaching to an existing shared Gateway (see Step 3)

# Node CPU architecture (determines ADAPTER_K8S_TARGET_PLATFORM; default linux/amd64)
kubectl get nodes -o jsonpath='{range .items[*]}{.status.nodeInfo.architecture}{"\n"}{end}' | sort -u

# GCP project and registry hints
gcloud config get-value project 2>/dev/null
jq -r '(.auths // {}, .credHelpers // {}) | keys[]' ~/.docker/config.json 2>/dev/null | sort -u

# Existing adapter files
jq '{releaseName, containerRegistry, namespace, hosts, projectId, region, clusterName}' .k8s-adapter/infrastructure.json 2>/dev/null
ls adapter.config.* 2>/dev/null
```

## Step 2: Ask only for undiscoverable values

| Always ask                 | Ask only if needed                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hostname(s) the app serves | TLS secret name (if TLS is wanted and no cert-manager/controller-managed cert exists)                                                                                       |
|                            | Container registry (if `.k8s-adapter/infrastructure.json` is missing and no gcloud/docker hint is usable)                                                                   |
|                            | Which GatewayClass or IngressClass (if multiple candidates exist)                                                                                                           |
|                            | Which kubectl context (if multiple exist or none is current; pin via `kubernetesCluster({ access: { kind: 'kubeconfig-context', context: '<name>' } })`)                    |
|                            | Which shared Gateway to attach to (if `kubectl get gateway -A` returns multiple candidates)                                                                                 |
|                            | `imagePullSecrets` (if the registry is private and nodes lack ambient credentials; the adapter references an existing Secret such as `docker-regcred` in the app namespace) |

Do not ask about pools, scaling, cache, or container strategy up front. Scaffold one `default` pool with `routes: ['appPages', 'appRoutes', 'pagesApi', 'pages']` and `scaling: { min: 2, max: 10, targetCPU: 70 }`, and note that they can be tuned later. Include `pages` even in App Router apps so adding a Pages file later will not fail classification.

## Step 3: Pick the target composition

- **Existing shared Gateway (`kubectl get gateway -A` shows one serving other apps):** Use `kubernetesCluster()` + `httpRouteExposure({ className, parentRefs: [{ name, namespace }], hosts, ingressSources })`. Emits only an `HTTPRoute` so TLS and certificates stay with the Gateway owner. Add `envoyNativeRouting()` if the shared Gateway is Envoy-managed (the `EnvoyExtensionPolicy` targets the emitted `HTTPRoute`, not the shared Gateway).
- **GKE cluster (`gcloud` authenticated):** Prefer `npx adapter-k8s init --project-id <id> --host <host>`, which provisions GKE infrastructure and scaffolds config (currently as legacy `provider.gke`, equivalent to `gkeCluster()` + `gatewayApiExposure(...)` + `gkeNativeRouting()`).
- **Dedicated Envoy Gateway (no shared Gateway, controller `gateway.envoyproxy.io/gatewayclass-controller`):** Use `kubernetesCluster()` + `gatewayApiExposure({ className: 'eg', ingressSources: ... })` + `envoyNativeRouting({ gatewayClassName: 'eg' })`. Select the proxy pods via `envoyGatewayIngressSources` (matching non-merged `gateways` or merged `gatewayClasses`; see `references/config-surface.md`).
- **Any other GatewayClass:** Use `kubernetesCluster()` + `gatewayApiExposure({ className, hosts, tlsSecretName, ingressSources })` with no `routing` (defaults to `portableRouting()`).
- **IngressClass only:** Use `kubernetesCluster()` + `ingressExposure({ className, hosts, tlsSecretName, ingressSources })`.
- **Operator-managed exposure (service mesh or external LB):** Use `kubernetesCluster()` + `manualExposure({ hosts })`.

For dedicated exposures (`gatewayApiExposure`, `ingressExposure`), enabling TLS requires `tlsSecretName`, `certManager`, or (for Gateway API) `controllerManagedTls`; TLS and plaintext hosts cannot be mixed in one exposure. `certManager: { issuerRef: { name: 'letsencrypt-production', kind: 'ClusterIssuer' } }` emits a `cert-manager.io/v1` `Certificate` and gates readiness on it. `httpRouteExposure` inherits TLS from its parent Gateway.

Full option surface and a complete non-GKE example: [references/config-surface.md](references/config-surface.md).

## Step 4: Write and validate

1. Write `adapter.config.mjs` at the project root (`export default createK8sAdapter({ ... })`).
2. For non-GKE targets, create `.k8s-adapter/infrastructure.json` with at least `containerRegistry`, `releaseName`, and `namespace` (on GKE, `init` creates it).
3. Validate locally without mutating the cluster. Config validation and target compilation run inside `next build`, so build before `--dry-run`:

```bash
export NEXT_ADAPTER_PATH=@next-community/adapter-k8s
npx next build                    # validates config and compiles the target
npx adapter-k8s deploy --dry-run  # prints the deploy plan without touching the cluster
```

Fix any reported validation errors and re-run. For an imperatively managed cluster, hand off `npx adapter-k8s deploy` as the next step.

### Project-PR mode (two-PR GitOps onboarding)

When asked to prepare an application-only PR as the first half of GitOps onboarding:

1. Ensure the adapter dependency resolves from a clean checkout (published package or stable artifact URL; never commit `npm link`, absolute `file:` paths, or local-only tarballs). If no reproducible package source exists, validate locally and report package distribution as the blocker.
2. Commit only application-owned files: package manifest, lockfile, adapter wiring, `adapter.config.*`, and optional public-recipient `.sops.yaml`. Keep `.k8s-adapter/` gitignored.
3. Use a gitignored `.k8s-adapter/infrastructure*.json` only for local validation, and list its non-secret handoff values in the PR description (release name, namespace, registry, hostname, target platform, config variant). Never print or commit the internal-secret key.
4. Run `next build`, verify the target summary, open the application PR, and stop. Generating the cluster PR before the application commit is reviewed produces stale digests.

For clusters reconciled by Argo CD or Flux, hand off deployment to the [deploy skill](../deploy/SKILL.md) and [docs/gitops.md](../../docs/gitops.md) (`npx adapter-k8s emit`). Remind the user to run `npx adapter-k8s migrate` first if the release was previously deployed imperatively, and to use `--secrets sops` or `--secrets external`.

## Gotchas

- **`.env` files are never copied into images:** Supply runtime env via `env` / `envFrom` (prefer Secret/ConfigMap references).
- **`nodeCidrs` on autoscaling clusters:** Leave unset on fixed-size clusters; on clusters that add or replace nodes, set `network: { nodeCidrs: { kind: 'static', cidrs: ['10.0.0.0/16'] } }` on `kubernetesCluster()` (the bare-array form belongs to legacy `provider.generic` only) so new nodes' kubelets can probe pods.
- **Shared cache:** With `cache` disabled, ISR/PPR revalidation is per-replica. Set `cache: { enabled: true, provider: 'valkey' }`. `gkeCluster()` provides managed Memorystore; other targets require `cache.url` (`redis://` or `rediss://`) or a custom resource component.
- **Config variants:** Use `ADAPTER_K8S_CONFIG=<name>` (`adapter.config.<name>.mjs` + `.k8s-adapter/infrastructure.<name>.json`) for multi-cluster repos. `.k8s-adapter/infrastructure.<name>.json` has no fallback (missing it fails closed); `adapter.config.<name>.mjs` falls back to `adapter.config.mjs`.
- **ARM64 nodes:** Image platform defaults to `linux/amd64` on every host (including Apple Silicon) and stamps a `kubernetes.io/arch` node selector. Export `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64` before both `next build` and `deploy` for arm64 clusters, otherwise pods remain `Pending` with `FailedScheduling`.
- **Reserved paths:** `/healthz` and `/readyz` are reserved; an app route or `public/` file at either path fails the build.
