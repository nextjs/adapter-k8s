# GitOps: `adapter-k8s emit`

`adapter-k8s emit` (alias: `adapter-k8s deploy --render-only`) runs the cluster-free portion of `deploy`—build fingerprint checks, image build and push, registry digest resolution, and collision checks—with no cluster contact, and writes a committable GitOps bundle:

```text
.k8s-adapter/gitops/
├── chart/               # Helm chart (omits secret templates under --secrets external / sops)
├── values/values.yaml   # Pinned digests, registry/tag, static CIDRs, and pre-cutover activeBuildId
├── manifests/all.yaml   # Local `helm template` output (skipped if helm is not installed)
├── secrets/             # --secrets sops only: SOPS-encrypted Secret manifests (*.sops.yaml)
├── emit-metadata.json   # buildId, previousBuildId, digests, cdnTag, pool topology, platforms
├── renovate.json5       # Copy-source Renovate ignore rule (see "Renovate and image automation")
└── README.md            # Cutover model, required Secret names/keys, and update-bot fence
```

When `imagePullSecrets` is configured (see [Registry pull auth](./configuration.md#registry-pull-auth)), every pod spec in the bundle references those Secrets and `README.md` lists them as prerequisites to provision in the target namespace before sync.

Two cutover modes are supported:

- **`--cutover none` (default):** Promotion stays out-of-band (manual or CI cutover).
- **`--cutover job`:** An [in-cluster cutover Job](#in-cluster-cutover---cutover-job) runs the same readiness gates as `deploy` and promotes inside the target namespace.

A Flux recipe is included below. For the architectural background and reconciler audit notes, see [plans/gitops-deployment-strategies.md](../plans/gitops-deployment-strategies.md).

## The drift hazard

**Never point an auto-syncing reconciler (Argo CD `automated` + `selfHeal`, or Flux drift detection) at an emitted bundle without Service selector ignore rules, under either cutover mode.**

Emitted bundles intentionally render active Service selectors pointing at the _previous_ build; cutover patches those selectors live (out-of-band under `none`, or by the cutover Job under `job`). Without ignore rules, drift correction reverts the selector back to the parked (scaled-to-zero) previous build, draining the active Service to zero endpoints and causing 503s. In live testing against Argo CD with `selfHeal`, a verified cutover reverted in ~2.4 minutes while the Application continued reporting `Synced`; a no-op `helm upgrade` reverted it immediately.

Configure ignore rules on `Service` `/spec/selector` **kind-wide** (recommended) or by exact Service name—never by `managed-by: adapter-k8s-active` label selector, because Helm rewrites `managed-by` on live objects. Ignoring `/spec/selector` kind-wide is safe (versioned Services are never patched) and stays valid if later releases add new pools:

```yaml
# Argo CD Application (kind-wide, recommended)
syncPolicy:
  syncOptions: [RespectIgnoreDifferences=true]
ignoreDifferences:
  - kind: Service
    jsonPointers: [/spec/selector]
```

```yaml
# Flux HelmRelease driftDetection (kind-wide, recommended)
driftDetection:
  mode: enabled
  ignore:
    - target:
        kind: Service
      paths:
        - /spec/selector
```

If you prefer enumerating Services by name instead, include every `<release>-<pool>` Service plus `<release>-origin`, and update the list whenever pool topology changes.

Argo CD may also report Gateway API objects (`HTTPRoute`, `EnvoyExtensionPolicy`) as `OutOfSync` because the API server defaults `group`, `kind`, and `weight` on `backendRefs`. Add `ignoreDifferences` entries for those fields rather than relying on `selfHeal`.

## Pruning and rollback targets

Because each new bundle omits the previous build's Deployments, HPAs, dispatch Secret, and manifest snapshot, a pruning reconciler (`prune: true`) will delete the rollback target—and, if the previous build is still serving at sync time, take down live endpoints. Helm honors `helm.sh/resource-policy: keep`, but Argo CD does not.

Two safeguards prevent this:

- **`adapter-k8s migrate`:** Run once against any release previously deployed with `adapter-k8s deploy` before enabling a pruning reconciler. It idempotently annotates all live retained objects (per-build Deployments, Services, HPAs, dispatch Secrets, snapshot/plan ConfigMaps, and the state ConfigMap) with Helm, Argo CD, and Flux prune-protection annotations, exiting nonzero if any annotation fails.
- **Keep-at-birth rendering (`--cutover job`):** Every per-build resource, in-chart Secret/ExternalSecret, and per-build ConfigMap renders with `helm.sh/resource-policy: keep`, `argocd.argoproj.io/sync-options: Prune=false`, and `kustomize.toolkit.fluxcd.io/prune: disabled`. Under `--cutover none`, charts render Helm's `keep` annotation only—keep reconciler pruning off for those resources or re-run `migrate` after each sync.

## Renovate and image automation

Treat the emitted bundle directory as an immutable build artifact replaced wholesale on each `emit`. Because the routing tier refuses any manifest whose digest does not match the manifest baked into its image, automated bot edits to image tags or digests inside the bundle (Renovate `helm-values`, Flux `$imagepolicy`) will crashloop the routing service.

Point Renovate and Flux image automation at your **application repository**, not the bundle directory. Merge the generated `renovate.json5` fence into your repository's Renovate config (remember that setting `ignorePaths` overrides Renovate's defaults, so combine it with any existing entries):

```json5
"ignorePaths": [".k8s-adapter/gitops/**"]
```

Config variants emit to `.k8s-adapter/gitops.<variant>/` with a matching path in `renovate.json5`.

## In-cluster cutover (`--cutover job`)

`adapter-k8s emit --cutover job` adds a per-build `batch/v1` cutover Job, its namespace-scoped RBAC (`ServiceAccount`, `Role`, `RoleBinding`), and a per-build emit-metadata ConfigMap. Stable Services render with `adapter-k8s.io/cutover: pending` and selectors pinned to the previous build. Sync stands up the new build without moving traffic; the Job then runs the same gates as `deploy` (rollout waits, `ext_proc` registration/policy acceptance, composition-plan readiness, HPA capacity warm-up, per-pool `/readyz`), switches selectors, clears the `pending` annotation, commits cluster deploy state, and parks the previous build.

```mermaid
flowchart LR
  subgraph ci["App Repo CI (no kubeconfig)"]
    build["next build + adapter-k8s emit --cutover job"]
  end

  subgraph git["Cluster Git Repo"]
    bundle["bundle/ (chart, values, SOPS secrets, replaced wholesale)"]
  end

  subgraph cluster["Target Cluster"]
    rec["Flux / Argo CD Reconciler (ignores Service /spec/selector)"]
    apply["Stand up Green alongside Blue (Service stays on Blue, keep-at-birth)"]
    job["Cutover Job (rollout, ext_proc, capacity, /readyz)"]
    promote["Patch Service selectors to Green, commit state, park Blue"]
  end

  build -->|"open PR"| bundle
  bundle -->|"merge triggers sync"| rec
  rec --> apply
  apply --> job
  job -->|"all gates pass"| promote
  job -.->|"gate fail: revert edge + record failedPromotions"| apply
```

Operational details:

- **Idempotent plain `batch/v1` Job:** Requires no Argo hooks or sync waves. Its per-build name prevents re-running on no-op syncs, and a restarted pod for an already-promoted build exits `0` without touching HPAs. Because Job `spec.template` is immutable, upgrading to an adapter version that changes the Job pod template requires emitting a new `buildId`.
- **Gate failures (poison pill):** On failure, the Job reverts the routing tier, records the build in `<release>-adapter-state`'s `failedPromotions`, and exits nonzero. Reconciler retries exit quickly without HPA thrashing until a new build is emitted or you override with `cutover.forcePromotion: true` (which uses a `-force` Job name). Check logs via `kubectl logs -l app.kubernetes.io/component=cutover-job -n <ns>`.
- **Digest-pinned cutover image required:** Pass `--cutover-image <name@sha256:...>` or `ADAPTER_K8S_CUTOVER_IMAGE`. Build it from [docker/cutover-job.Dockerfile](../docker/cutover-job.Dockerfile) after `npm run build` (or from `node_modules/@next-community/adapter-k8s` when installed), setting `KUBECTL_VERSION` within one minor of your cluster's API server and matching the cluster node architecture:

  ```bash
  docker build --platform=linux/amd64 --build-arg KUBECTL_VERSION=v1.35.7 \
    -f docker/cutover-job.Dockerfile -t <registry>/adapter-k8s-cutover:<version> .
  ```

  Push the image, resolve its registry digest, and pass that digest to `emit`.

- **First installs (`--first-deploy`):** With no previous build, selectors point to the incoming build immediately while the Job verifies readiness and records initial deploy state. On upgrades, if selectors already moved before a state write succeeded, retries resume at the state write.
- **Interrupted promotions with retention:** Retries preserve the original retention deadline, finalize grace-period standby capacity after state commit, and update the cleanup Role's `resourceNames` to the standby Deployments (preserve that Role mutation in drift reconciliation). If the provisional deadline already expired, the old build parks at zero.
- **Re-emission:** Preserves previous pool topology and superseded-build cleanup targets in `emit-metadata.json`; keep metadata alongside the chart when copying bundles between repositories.
- **Composed-target readiness:** Loads the per-build composition-plan ConfigMap and verifies owned Gateways, HTTPRoutes, shared-parent HTTPRoutes, optional cert-manager Certificates, and origin Service endpoints. Missing plan ConfigMaps fail closed. `emit --cutover job` rejects cross-namespace or cluster-scoped readiness references rather than widening RBAC to a `ClusterRole`. (Kubernetes `Ingress` has no standard portable readiness condition.)
- **Reconciler prerequisites:** Still requires [Service selector ignore rules](#the-drift-hazard) and, for existing imperative releases, a one-time [`adapter-k8s migrate`](#pruning-and-rollback-targets).
- **Cloud CDN invalidation:** In-cluster CDN invalidation requires Workload Identity permissions and currently fails non-fatally if unavailable.

## Manual cutover workflow (`--cutover none`)

1. In CI: run `next build`, then `npx adapter-k8s emit`, and commit `.k8s-adapter/gitops/` (replacing any prior bundle wholesale).
2. Before running `helm upgrade` over an existing serving release, apply the [Helm retention annotations](./ci-cd.md#retention-helm-upgrade-deletes-your-rollback-target-unless-you-keep-it) so Helm does not prune the live build.
3. Apply via `helm upgrade --install <release> chart/ -n <namespace> -f values/values.yaml` (or `kubectl apply -f manifests/all.yaml`), then verify `/readyz` per pod and patch Service selectors per [docs/ci-cd.md](./ci-cd.md).

## Previous-build resolution (fail-closed)

`emit` resolves the previous build ID in this order:

1. `--previous-bundle <path>`: Reads `emit-metadata.json` from a bundle in another checkout (for split app/cluster repositories). Missing or unreadable paths error immediately.
2. `--previous-build <id>`: Uses an explicit build ID.
3. Existing `.k8s-adapter/gitops/emit-metadata.json` in the current checkout.
4. Otherwise `emit` **refuses**. A missing prior bundle is never assumed to be a first deploy (a shallow or misconfigured checkout looks identical). Assert an actual first install explicitly with `--first-deploy`.

Corrupt prior metadata always errors. Re-emitting the same build reuses the prior bundle's `previousBuildId` for byte-idempotent output. Combining `--previous-bundle` with `--first-deploy` or `--previous-build` is rejected.

## Split app/cluster repos (`--previous-bundle`)

When CI runs in an application repo and commits bundles to a separate cluster repo, check out the cluster repo and pass its existing bundle directory (or `emit-metadata.json`) to `--previous-bundle`:

```yaml
# App-repo CI outline
- checkout: cluster-repo # e.g. into ../cluster-repo
- run: npx adapter-k8s emit \
    --previous-bundle ../cluster-repo/apps/myapp/.k8s-adapter/gitops
- run: | # Replace the committed bundle wholesale
    rm -rf ../cluster-repo/apps/myapp/.k8s-adapter/gitops
    cp -R .k8s-adapter/gitops ../cluster-repo/apps/myapp/.k8s-adapter/gitops
- commit + open PR against cluster-repo
```

The foreign bundle undergoes the same release, namespace, version, and schema validation as a local bundle. Use `--first-deploy` (without `--previous-bundle`) for the initial release.

## Two-PR agent onboarding

For an existing app and a separate GitOps cluster repository, split onboarding into two reviewed PRs:

1. **Application PR (configure, do not deploy):** Add a reproducible adapter dependency and lockfile, wire `adapterPath`, add `adapter.config.*`, and optionally add the app repo's public-recipient `.sops.yaml` rule. Validate with `next build`, keep `.k8s-adapter/` gitignored, and record non-secret handoff facts in the PR description (release name, namespace, registry, hostname, target platform, config variant).
2. **Cluster PR (emit from the reviewed commit):** Starting from the merged or explicitly named app commit, inspect cluster access read-only, recreate `.k8s-adapter/infrastructure*.json`, build/push images, run `emit`, copy the bundle wholesale into a clean cluster-repo branch, and add environment-owned Flux/Argo, SOPS, pull-secret, DNS, certificate/Gateway, and tunnel manifests. Open the PR without applying or merging it.

Ensure the adapter dependency resolves on a clean checkout—never commit `npm link`, absolute `file:` paths, or laptop-only tarballs.

Example prompt for PR 1:

> Read the installed `skills/configure/SKILL.md`. Inspect this project and the named kubeconfig read-only. Prepare and validate an application-only PR for adapter-k8s. Do not edit the cluster repo, push deployment images, emit a bundle, or deploy.

Example prompt for PR 2:

> Read the installed `skills/deploy/SKILL.md`. Use this exact reviewed application commit and the cluster repo at `<path>` with kubeconfig `<path>`. You may edit the cluster repo and open a PR; do not merge it or mutate the live cluster. Generate the digest-pinned SOPS bundle and include every environment-owned DNS/Gateway/tunnel prerequisite discovered from existing apps.

## Flux recipe: a chart committed in the cluster repository

This layout targets a Flux cluster with an existing `GitRepository` named `flux-system`. Replace all `<...>` placeholders and keep `bundle/` intact as one release artifact:

```text
kubernetes/apps/<namespace>/<release>/
├── ks.yaml
└── app/
    ├── kustomization.yaml
    ├── helmrelease.yaml
    └── bundle/                 # Wholesale copy of .k8s-adapter/gitops/
        ├── chart/
        ├── values/
        ├── manifests/
        ├── secrets/            # --secrets sops
        ├── emit-metadata.json
        ├── renovate.json5
        └── README.md
```

Register `<release>/ks.yaml` in your namespace or root Flux Kustomization (if it is not discovered recursively).

### SOPS configuration

SOPS encryption runs inside the app checkout before copying the bundle (requires `sops` >= 3.7 for `--filename-override`). The app repo's `.sops.yaml` must match `.k8s-adapter/gitops/secrets/...` (passing `--sops-config ../cluster-repo/.sops.yaml` does not rewrite paths to match a cluster-only `kubernetes/.*` rule):

```yaml
# app-repo/.sops.yaml
creation_rules:
  - path_regex: ^\.k8s-adapter/gitops/secrets/.*\.sops\.ya?ml$
    encrypted_regex: "^(data|stringData)$"
    key_groups:
      - age:
          - age1replace_with_the_cluster_recipient
```

Reconcile `bundle/secrets` in a dedicated Flux `Kustomization` with `targetNamespace: <namespace>` before the `HelmRelease`. The `sops-age` decryption Secret must exist in `<namespace>`.

The example below places the `Kustomization` and `HelmRelease` objects in `<namespace>` referencing `GitRepository/flux-system` in `flux-system`, which requires cross-namespace references to be enabled on both `kustomize-controller` and `helm-controller`. If your cluster sets `--no-cross-namespace-refs=true`, create a same-namespace `GitRepository` and drop `namespace: flux-system` from each `sourceRef`.

```yaml
# kubernetes/apps/<namespace>/<release>/ks.yaml
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: <release>-secrets
  namespace: <namespace>
spec:
  interval: 30m
  retryInterval: 1m
  path: ./kubernetes/apps/<namespace>/<release>/app/bundle/secrets
  targetNamespace: <namespace>
  prune: true
  sourceRef:
    kind: GitRepository
    name: flux-system
    namespace: flux-system
  decryption:
    provider: sops
    secretRef:
      name: sops-age
  wait: true
  timeout: 5m
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: <release>
  namespace: <namespace>
spec:
  interval: 30m
  retryInterval: 1m
  path: ./kubernetes/apps/<namespace>/<release>/app
  targetNamespace: <namespace>
  prune: true
  sourceRef:
    kind: GitRepository
    name: flux-system
    namespace: flux-system
  dependsOn:
    - name: <release>-secrets
  wait: true
  timeout: 155m
```

When using `--secrets external`, omit `<release>-secrets` and `dependsOn`, and ensure your `ExternalSecret` store and `imagePullSecrets` already exist.

```yaml
# kubernetes/apps/<namespace>/<release>/app/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ./helmrelease.yaml
```

```yaml
# kubernetes/apps/<namespace>/<release>/app/helmrelease.yaml
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: <release>
  namespace: <namespace>
spec:
  interval: 30m
  timeout: 150m
  chart:
    spec:
      chart: ./kubernetes/apps/<namespace>/<release>/app/bundle/chart
      sourceRef:
        kind: GitRepository
        name: flux-system
        namespace: flux-system
      valuesFiles:
        - ./kubernetes/apps/<namespace>/<release>/app/bundle/values/values.yaml
  driftDetection:
    mode: enabled
    ignore:
      - target:
          kind: Service
        paths:
          - /spec/selector
```

Key Flux settings:

- **Keep `ChartVersion` reconciliation strategy (the default):** Each emitted build bumps `Chart.yaml`, so upgrades fire only on new bundles. Switching to revision-based reconciliation turns unrelated repo commits into Helm upgrades that can reapply pre-cutover selectors.
- **Keep Job waiting enabled:** Do not set `install.disableWaitForJobs` or `upgrade.disableWaitForJobs`.
- **Size the `HelmRelease` timeout above the cutover Job's full sequential budget:** If Flux times out mid-cutover, default remediation rolls Helm back to pre-cutover selectors while the cutover Job keeps running and patches them forward. Compute your minimum timeout as:
  - `pools * 10m` (sequential pool rollouts)
  - `+ 30m` (routing rollout ceiling: 10m at 2 replicas, up to 30m around 6+ replicas)
  - `+ 10m` for GKE traffic-extension registration (or `1m` for generic policy gate)
  - `+ composition-plan readiness sum`: sum distinct `timeoutSeconds` entries across `operations.resources.readiness` and `operations.routing.dataplane.readiness` in `.k8s-adapter/output/composition-plan.json` (count `kubernetes-service-endpoints` as 120s and `gcp-traffic-extension` as 600s; identical entries in both arrays are waited once)
  - `+ 2m` (readiness/capacity gate)
  - `+ GKE stable Services * 10m` (5m warm-up + 5m rollback warm-up per GKE Service)
  - `+ 10m` (kubectl command cushion)
  - Example: 3 pools + GKE registration + four 10m composition checks + 3 GKE Services + cushion = `30 + 30 + 10 + 40 + 2 + 30 + 10 = 152m`. Set the parent `Kustomization` timeout slightly higher than the `HelmRelease` timeout.

## Secrets

- **`--secrets external` (default):** Omits `internal-secret.yaml` and `valkey-secret.yaml`, renders `templates/external-secret.yaml` (gated on `externalSecrets.storeName`), and lists required Secret names/keys in the bundle `README.md`. Load secret values into your store from the gitignored build output.
- **`--secrets sops`:** Encrypts the per-build dispatch Secret (and Valkey Secret if enabled) into `secrets/<name>.sops.yaml` using `sops` and the nearest ancestor `.sops.yaml` (or `--sops-config <path>`). Fails closed if `sops` is missing, `.sops.yaml` is not found, or encryption exits nonzero—never writes plaintext. On re-emit, existing encrypted files are reused unchanged if they still decrypt to identical plaintext with the same recipients. For Argo CD, use a SOPS plugin such as KSOPS (or `sops -d secrets/<file> | kubectl apply -f -` manually).
- **`--secrets inline`:** Embeds plaintext Secrets in the chart with a warning. Avoid committing inline bundles to shared repositories.

In CI, pin `ADAPTER_K8S_INTERNAL_SECRET_KEY` (or restore `.k8s-adapter/internal-secret.key`) so the derived per-build dispatch secret stays deterministic across re-emits. `--secrets sops` and `--secrets inline` refuse to run if neither key source exists.

## CIDRs

Because `emit` makes no cluster calls, supply `networkPolicy.nodeCidrs` (and optionally `podCidrs`) in `adapter.config.mjs` (see [Static NetworkPolicy ranges](./configuration.md#static-networkpolicy-ranges-adapter-k8s-emit)). Without `nodeCidrs`, `emit` refuses to render strict NetworkPolicies unless `--allow-no-network-policy` is passed. For manual Helm usage outside `emit`, see [The NetworkPolicy CIDR guard](./ci-cd.md#the-networkpolicy-cidr-guard).

## `destroy` under a reconciler

Delete or pause the owning Argo CD `Application` or Flux `Kustomization` before running `adapter-k8s destroy` or `helm uninstall`; otherwise a self-healing reconciler will recreate the deleted release.

## See also

- [CI/CD](./ci-cd.md) — manual cutover and retention steps for `--cutover none`
- [Configuration](./configuration.md) — static NetworkPolicy ranges and config variants
- [Lifecycle](./lifecycle.md) — imperative deploy, rollback, and state semantics
- [plans/gitops-deployment-strategies.md](../plans/gitops-deployment-strategies.md) — design background and reconciler audit notes
