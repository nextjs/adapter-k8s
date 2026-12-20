---
name: deploy
description: adapter-k8s deploy and GitOps cluster-PR guidance. Use when deploying a Next.js app to Kubernetes with @next-community/adapter-k8s, preparing a second PR in a Flux or Argo CD repository from an adapter-ready project, inspecting a named kubeconfig/environment, rendering a GitOps bundle with emit, reading blue/green cutover output, verifying with doctor/describe/tail, or recovering from a failed readiness gate. Do not use for Vercel or generic Helm deployments.
---

# Deploy

Guide deployments of a Next.js app to Kubernetes with `@next-community/adapter-k8s` in strict order: prerequisites -> build -> deploy -> readiness gates -> cutover -> verification. Always confirm a completed deploy with `doctor`.

## Rules

- **Never run `helm rollback`.** Helm revisions capture pre-cutover state before verified Service selector switches and state commits. Use `npx adapter-k8s rollback` only.
- **Do not roll back a failed deploy.** Every readiness gate aborts before traffic switches and restores the routing tier to the previous build. Fix the issue and re-run `deploy`.
- **Do not pass `--skip-build` after changing config, target, namespace, or `ADAPTER_K8S_TARGET_PLATFORM`.** Those values are baked into build artifacts and mismatches are rejected.
- **Never put secrets or `NEXT_PUBLIC_*` variables in `adapter.config.mjs` `env`.** Use `{ secret, key }` references for secrets; `NEXT_PUBLIC_*` is build-time only.
- **Flag parsing:** Boolean flags take no value (`--dry-run foo` warns and ignores `foo`); value flags accept `--flag value` or `--flag=value`.

## Prerequisites

Run `npx adapter-k8s doctor` to verify prerequisites automatically:

| Requirement                                             | Check                                                                             | Notes                                                                                          |
| ------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Node.js >= 20.16.0 on Node 20, or >= 22.3.0 on Node 22+ | `node --version`                                                                  | CLI/cache host requirement (`process.getBuiltinModule`).                                       |
| Node.js >= 24 for `emulate`                             | `node --version`                                                                  | Local pool/routing processes need Node 24 regex modifiers; emitted images already pin Node 24. |
| `kubectl` in PATH                                       | `kubectl version --client`                                                        | Context must target the intended cluster.                                                      |
| Helm >= 3.2                                             | `helm version --short`                                                            | Helm 3 uses client-side upgrade; Helm 4 uses server-side apply.                                |
| Container runtime                                       | `docker`, `podman`, or `nerdctl`                                                  | Probed in that order; force one via `ADAPTER_K8S_CONTAINER_CLI`.                               |
| Adapter wired                                           | `NEXT_ADAPTER_PATH=@next-community/adapter-k8s` or `adapterPath` in `next.config` | Without this, `next build` produces no `.k8s-adapter/output` and deploy fails.                 |
| Adapter config                                          | `adapter.config.mjs` / `.ts` / `.js`                                              | Missing config falls back to defaults with a warning.                                          |
| Infra config                                            | `.k8s-adapter/infrastructure.json`                                                | Created by `init` on GKE; hand-written elsewhere (`containerRegistry` required).               |

## Quick start

```bash
# 1. One-time GKE setup (provision infra + scaffold config)
npx adapter-k8s init --project-id my-project --host app.example.com

# 2. Wire the adapter (or set adapterPath in next.config)
export NEXT_ADAPTER_PATH=@next-community/adapter-k8s

# 3. Deploy (builds Next app, builds/pushes images, helm upgrade, gates, cutover)
npx adapter-k8s deploy            # add --yes in CI for unpinned contexts

# 4. Verify
npx adapter-k8s doctor            # exits 1 on any FAIL
npx adapter-k8s describe          # live overview, pod counts, revision tags
npx adapter-k8s tail              # stream workload logs (confirm context and add --yes if unpinned)
```

## Reading deploy output

`deploy` creates versioned Deployments per build and patches stable active Service selectors only after every gate succeeds:

1. `-> Running next build...` and image build/push with registry-resolved `@sha256:` digests.
2. `-> Running helm upgrade...` (from here, the routing tier may roll onto the new build while pools still serve the old build).
3. Readiness gates in sequence:
   - Pool Deployment rollouts (`kubectl rollout status`, 600s each; fresh Deployments start pods in parallel).
   - Routing-service rollout (patched in place, surging serially; timeout derived from live replica count x 285s, floored at 600s and capped at 1800s).
   - `ext_proc` registration Job completion (GKE) or `EnvoyExtensionPolicy accepted` (Envoy Gateway).
   - Composition-plan readiness (Gateway, HTTPRoute, optional Certificate).
   - Capacity warm-up (`-> Warming <hpa>...` temporarily raises HPA bounds to match outgoing replicas).
   - `-> Verifying new pods are serving...` (per-pool ready count must match outgoing live count via `/readyz`, 2-minute budget).
4. `-> Switching traffic to new build...` (patches stable Service selectors).
5. Cleanup: scales previous build to 0 (kept for rollback), deletes superseded builds, and invalidates CDN tags where configured.
6. `Deploy complete (build: <id>)`.

Any gate failure prints `Traffic was NOT switched — the previous build's pools are still serving`, restores the routing tier, and exits 1.

### Long-lived requests at cutover

The selector switch routes new connections to the new build without migrating live TCP sockets. Draining pods allow up to 60s after SIGTERM for finite HTTP/RSC streams (resetting unfinished ones), send a clean EOF to SSE streams, and send close code `1001` to established WebSockets. SSE apps should emit `id:` fields for `Last-Event-ID` replay; WebSocket clients should reconnect with backoff and resume via application state. See `docs/lifecycle.md#long-lived-requests-during-cutover`.

## Post-deploy verification

```bash
npx adapter-k8s doctor
npx adapter-k8s describe
npx adapter-k8s tail              # check current-context and add --yes if unpinned
```

Confirm zero `doctor` failures, the new build ID serving in `describe`, and no crash loops in `tail`. On any failure, report the exact failing check and its printed `Fix:` line.

## GitOps clusters: use `emit`, not `deploy`

On Argo CD or Flux clusters, CI has no kubeconfig and auto-syncing reconcilers will revert a `deploy` cutover onto scaled-to-zero pods unless configured with selector ignore rules. Use `adapter-k8s emit` instead.

### Second PR: reviewed app commit -> cluster repository

For two-PR onboarding, start only after the application PR is merged or the user names an exact reviewed commit, and supplies the application checkout, cluster-repo path, and kubeconfig path:

1. Read the cluster repo's agent rules and get required approval before editing. Work on a clean branch/worktree.
2. Inspect `KUBECONFIG` read-only: Kubernetes version, node architecture/CIDRs, Gateway/Ingress classes, shared Gateways, cert issuers, pull Secrets, DNS controllers, and tunnel conventions.
3. Recreate gitignored `.k8s-adapter/infrastructure*.json` from the application PR handoff and confirm release, namespace, registry, hostname, platform, and variant match. Obtain `ADAPTER_K8S_INTERNAL_SECRET_KEY` from env/secret storage; never log or commit it.
4. Build and push the application and cutover images, resolve registry digests, and run `emit` from the app checkout.
5. Replace the cluster repo's `bundle/` directory wholesale and add only cluster-owned integration (Flux/Argo manifests, SOPS decryption, pull-secret components, DNS, shared Gateway refs, tunnel routes).
6. Validate locally, show the diff, open the cluster PR (recording the app commit SHA and `emit-metadata.json` build ID), and stop. Do not merge, run `kubectl apply`, or trigger a Flux reconcile without separate authorization.

```bash
# Existing imperative release only, once before enabling a pruning reconciler:
npx adapter-k8s migrate

# Set CUTOVER_IMAGE to the pushed image reference including its registry digest.
# Initial GitOps release:
npx adapter-k8s emit --cutover job \
  --cutover-image "$CUTOVER_IMAGE" \
  --secrets sops \
  --first-deploy

# For subsequent releases, set PREVIOUS_BUNDLE to the prior bundle directory in the cluster repo.
npx adapter-k8s emit --cutover job \
  --cutover-image "$CUTOVER_IMAGE" \
  --secrets sops \
  --previous-bundle "$PREVIOUS_BUNDLE"
```

On upgrades with `--cutover job`, stable Services render pointing at the previous build and an in-cluster Job runs all readiness gates before promoting. On first install, selectors point to the incoming build immediately while the Job verifies readiness. `--cutover-image` must be digest-pinned (`name@sha256:<64 hex>`). Under `--cutover none`, perform manual cutover per [docs/ci-cd.md](../../docs/ci-cd.md).

Build the cutover image matching the cluster node architecture and a `KUBECTL_VERSION` within one minor of the API server using the installed package. Set `CUTOVER_TAG` to the full image name and tag.

```bash
# Example: amd64 nodes, Kubernetes 1.35 API server
cd node_modules/@next-community/adapter-k8s || exit 1
docker build --platform=linux/amd64 --build-arg KUBECTL_VERSION=v1.35.7 \
  -f docker/cutover-job.Dockerfile -t "$CUTOVER_TAG" .
docker push "$CUTOVER_TAG"
```

For Flux with a committed chart, use the [Flux GitRepository/HelmRelease recipe](../../docs/gitops.md#flux-recipe-a-chart-committed-in-the-cluster-repository). Required invariants:

- Replace `bundle/` wholesale; never hand-edit image fields inside it.
- Keep `HelmRelease` on the default `ChartVersion` strategy so unrelated repo commits do not reapply pre-cutover selectors.
- Confirm cross-namespace source references are enabled when `GitRepository` lives in `flux-system` and app objects live in `<namespace>` (otherwise use a same-namespace source).
- Enable drift detection with a kind-wide `Service` `/spec/selector` ignore rule.
- Reconcile `bundle/secrets` via a SOPS-enabled Flux `Kustomization` with `spec.targetNamespace` set to the app namespace before the `HelmRelease`, and ensure the app repo's `.sops.yaml` matches `.k8s-adapter/gitops/secrets/*.sops.yaml`.
- Keep Job waiting enabled and size the `HelmRelease` timeout above the sequential gate budget (see `docs/gitops.md`) so Flux does not roll back mid-cutover.
- Mirror all cluster-owned reachability prerequisites (DNS, tunnel routes, cert issuers, shared Gateway refs, pull Secrets, SOPS keys).
- Merge the emitted `renovate.json5` ignore path into the cluster repo's Renovate config.
- On subsequent builds, pass the committed `bundle/` directory to `--previous-bundle`.

## Failure playbook

See [references/failure-playbook.md](references/failure-playbook.md) for gate-by-gate failure diagnosis, when to redeploy vs. roll back, why `helm rollback` is unsafe, and escape-hatch flag trade-offs.

## Gotchas

- **Unpinned cluster context:** `deploy` and `rollback` require confirmation when cluster identity/context is unpinned; pass `--yes` in CI only after verifying the context.
- **Release name resolution:** Order is `--release-name` -> digest-verified composition plan -> `.k8s-adapter/infrastructure.json` -> sanitized directory name.
- **Config variants:** `ADAPTER_K8S_CONFIG=<variant>` selects variant config, infrastructure, build output, and state; mixing variants is rejected by target fingerprint.
- **Reserved paths:** `/healthz` and `/readyz` are reserved and fail the build if owned by the app.
- **ARM64 nodes:** Platform defaults to `linux/amd64` everywhere. Check node architecture (`kubectl get nodes -o jsonpath='{.items[*].status.nodeInfo.architecture}'`) and export `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64` for both `next build` and `deploy`; a mismatch leaves pods `Pending` with `FailedScheduling`.
