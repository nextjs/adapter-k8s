# CI/CD without the CLI

Everything `adapter-k8s deploy` performs can be run directly in CI using a container runtime, `helm`, and (on GKE) `gcloud`. This guide covers the pipeline steps, digest resolution, manual blue/green cutover, and container runtime notes.

## Pipeline structure

Unless your app sets `experimental.turbopackFileSystemCacheForBuild: false`, the adapter enables Next.js's Turbopack filesystem build cache. On ephemeral CI runners, cache `<distDir>/cache` (`.next/cache` by default) keyed by lockfile, Next version, Node version, OS, and CPU architecture, with a lockfile restore prefix so source edits reuse compilation artifacts.

This caches compilation only; Next.js still executes `generateStaticParams` and prerenders static pages on every build. For large route sets, prerender a bounded subset and rely on on-demand ISR for the rest.

To disable the Turbopack build cache for a single build without editing `next.config` (for example, to rule out a cache-invalidation bug), set `ADAPTER_K8S_DISABLE_TURBOPACK_BUILD_CACHE=1`. It overrides both the adapter default and an explicit `true` in `next.config`.

```yaml
# GitHub Actions outline for one default pool and a routing service.
# Supply REGISTRY and NODE_CIDR, authenticate to the registry and cluster,
# and configure the same registry in the adapter before building.
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci

      # 1. Build (adapter emits .k8s-adapter/output/)
      - run: NEXT_ADAPTER_PATH=@next-community/adapter-k8s npx next build

      - run: echo "BUILD_ID=$(cat .next/BUILD_ID)" >> "$GITHUB_ENV"

      # 2. Build and push images (docker, podman, or nerdctl)
      - run: |
          docker build --platform=linux/amd64 -t $REGISTRY/nextjs-app-default:$BUILD_ID \
            .k8s-adapter/output/pools/default
          docker push $REGISTRY/nextjs-app-default:$BUILD_ID
          docker build --platform=linux/amd64 -f .k8s-adapter/output/routing-service/Dockerfile \
            -t $REGISTRY/routing-service:$BUILD_ID \
            .k8s-adapter/output/routing-service
          docker push $REGISTRY/routing-service:$BUILD_ID

      # 3. Deploy
      - run: |
          helm upgrade --install my-app .k8s-adapter/output/chart/ \
            --set global.image.tag=$BUILD_ID \
            --set global.image.registry="$REGISTRY" \
            --set "global.networkPolicy.nodeCidrs={${NODE_CIDR}}"

      # 4. Cut traffic over (see below)
```

The Helm chart is self-contained and includes the GKE traffic-extension registration Job where applicable.

> If you want CI to render a committable GitOps bundle with pinned digests and CIDRs instead of scripting Helm directly, use `adapter-k8s emit`. See [docs/gitops.md](./gitops.md).

## The NetworkPolicy CIDR guard

Running `helm template chart/` or `helm upgrade` directly with default values fails because `global.networkPolicy.strict: true` requires `global.networkPolicy.nodeCidrs` (kubelet probes come from node IPs, and omitting them leaves pods permanently unready). `deploy` discovers node CIDRs automatically; manual Helm pipelines must supply them:

```bash
# Option 1: pass node subnet CIDRs explicitly
helm upgrade --install my-app chart/ \
  --set 'global.networkPolicy.nodeCidrs={10.128.0.0/20}'
# (gcloud compute networks subnets describe SUBNET --region REGION --format='value(ipCidrRange)')

# Option 2: disable strict NetworkPolicy (leaves routing-service reachable from other pods)
helm upgrade --install my-app chart/ --set global.networkPolicy.strict=false
```

Alternatively, bake static ranges into the chart via `networkPolicy.nodeCidrs` in `adapter.config.mjs` (see [Static NetworkPolicy ranges](./configuration.md#static-networkpolicy-ranges-adapter-k8s-emit)).

## Deploy by digest, resolved from the registry

Always deploy images by immutable `@sha256:` digest rather than by mutable tag, since pods carry the internal dispatch secret and cache credentials (see [SECURITY.md](../SECURITY.md#image-provenance)).

Resolve the digest from the registry rather than the local container daemon:

```bash
DIGEST=$(gcloud artifacts docker images describe \
  $REGISTRY/nextjs-app-default:$BUILD_ID \
  --format='value(image_summary.digest)')
# deploy $REGISTRY/nextjs-app-default@$DIGEST
```

Podman converts image manifests on push, so its local `RepoDigest` can differ from the digest stored in the registry, causing `ImagePullBackOff` if deployed.

## Blue/green cutover

After `helm upgrade`, verify that every new pod answers `200` on `/readyz` directly (via `kubectl exec` or port-forward, not via load-balancer health), then patch each pool's active Service selector to the new build's sanitized version label:

```bash
kubectl patch service <release>-<pool> --type=json \
  -p '[{"op":"replace","path":"/spec/selector/app.kubernetes.io~1version","value":"<sanitized-build-id>"}]'
```

The Service selector update is atomic, though external load balancers (such as GKE standalone NEGs) reprogram endpoints asynchronously over several seconds.

### Retention: `helm upgrade` deletes your rollback target unless you keep it

Each new build's chart omits the previous build's Deployment and HPA, so `helm upgrade` deletes them unless the live objects carry `helm.sh/resource-policy: keep`. The CLI applies this annotation before upgrading; manual pipelines must do the same to retain a fast rollback target:

```bash
# Before helm upgrade: protect the currently serving build from Helm pruning
kubectl annotate deployment <release>-<pool>-<old-build-id> \
  helm.sh/resource-policy=keep --overwrite
kubectl annotate hpa <release>-<pool>-<old-build-id>-hpa \
  helm.sh/resource-policy=keep --overwrite   # repeat per pool

# After verifying cutover: scale the old build down instead of deleting it
kubectl scale deployment <release>-<pool>-<old-build-id> --replicas=0
```

Skipping this means rollback requires a full redeploy of the previous build. Per-build dispatch Secrets and routing-manifest snapshot ConfigMaps already render with `helm.sh/resource-policy: keep` (note that Argo CD's prune does not honor Helm's `keep`; see [docs/gitops.md](./gitops.md)).

To roll back manually, scale the previous build's Deployment back up, revert the routing tier's image and manifest snapshot together (the routing pod refuses to start if its mounted manifest does not match its image), and patch Service selectors back.

## CI service account (GKE)

Impersonate `<release>-cli` in CI. Do not use `<release>-deploy`: `init` revokes Artifact Registry push rights from `<release>-deploy` on every run. See [SECURITY.md](../SECURITY.md#cloud-iam-two-identities-split-by-pod-assumability).

## Container runtimes

`docker`, `podman`, and `nerdctl` all support the same build/push workflow and are validated against live GKE deploys.

| Runtime   | Requirement                                                     |
| --------- | --------------------------------------------------------------- |
| `docker`  | Reachable Docker daemon                                         |
| `podman`  | Reachable Podman daemon                                         |
| `nerdctl` | Both `containerd` and `buildkitd` reachable by the running user |

**Platform pinning:** Always pass `--platform=linux/amd64` or `--platform=linux/arm64` in manual builds. With the CLI, set `ADAPTER_K8S_TARGET_PLATFORM` before `next build` (each build publishes a single platform and stamps a matching `kubernetes.io/arch` node selector). Only Sharp is cross-targeted automatically; apps with other native binaries or Prisma engines must install and build on a matching Linux architecture.

**`nerdctl` BuildKit setup:** Rootless `nerdctl` looks for `buildkitd` under `$XDG_RUNTIME_DIR` rather than `/run/buildkit/buildkitd.sock`. If `nerdctl build` fails:

```bash
containerd-rootless-setuptool.sh install-buildkit-containerd
# On hosts without CNI plugins, add: --containerd-worker-net=host
```

`BUILDKIT_HOST` is honored when set.

**Using the CLI in CI:** You can also run `adapter-k8s deploy` directly in CI with `--yes` (to skip unpinned-context prompts), `ADAPTER_K8S_CONTAINER_CLI` (to pin the runtime), and `ADAPTER_K8S_CONFIG=<variant>` (to select a [config variant](./configuration.md#config-variants)).

## See also

- [GitOps](./gitops.md) — `adapter-k8s emit` for rendered GitOps bundles
- [Lifecycle](./lifecycle.md) — full deploy and rollback behavior
- [Configuration](./configuration.md) — container strategy, platforms, and variants
- [Targets](./targets.md) — per-target chart resources
