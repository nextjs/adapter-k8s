# Deploy lifecycle

How `deploy`, `rollback`, `destroy`, `doctor`, and deploy state work. All lifecycle commands read the versioned composition plan emitted at build time (see [docs/targets.md](./targets.md)), so preflight checks, readiness gates, diagnostics, and cleanup follow your configured target.

## Deploy

`npx adapter-k8s deploy` executes in order:

1. **Preflight:** Validates `.k8s-adapter/infrastructure.json` and detects the Helm version (Helm 3 uses client-side upgrade; Helm 4 uses server-side apply).
2. **Build:** Runs `next build` (skip with `--skip-build`) to emit the Helm chart, Dockerfiles, and routing manifest into `.k8s-adapter/output/`. Deploying artifacts built for a different registry, namespace, or platform is rejected.
3. **Cluster verification:** Connects per the plan (`kubeconfig-context` or `gcloud get-credentials`), verifies cluster identity (unpinned contexts prompt for confirmation; pass `--yes` in CI), checks required Kubernetes APIs, and resolves a container runtime (`docker`, `podman`, then `nerdctl`; override with `ADAPTER_K8S_CONTAINER_CLI`; skipped with `--skip-push`).
4. **Network isolation:** Discovers pod and node CIDRs and prepares the strict NetworkPolicy allowlist. Aborts if isolation cannot be established unless `--allow-no-network-policy` is passed.
5. **Push and pin:** Builds and pushes pool images (and the routing service when enabled), then resolves every image's immutable `@sha256:` digest from the registry. Aborts if a digest cannot be resolved unless `--allow-mutable-tags` is passed (see [SECURITY.md](../SECURITY.md#image-provenance)).
6. **`helm upgrade` and readiness:** Applies the release and waits for pool rollouts, routing-service rollout, and every declared readiness condition (Gateway `Programmed`, `HTTPRoute` `Accepted`, `EnvoyExtensionPolicy` `Accepted`, GKE traffic-extension registration, and optional cert-manager `Certificate` `Ready`).
7. **Blue/green cutover and cleanup:** Switches active Service selectors, commits deploy state, then triggers best-effort CDN tag invalidation (when configured) and scales down the previous build. Cleanup runs after state commit so a cleanup failure cannot undo a confirmed cutover.

## Blue/green semantics

Each build creates versioned Deployments alongside the outgoing build. Active Services switch their `app.kubernetes.io/version` selector only after every new pod is Ready and answers `200` on `/readyz` directly (confirming instrumentation registration and route-module loading). Both pod labels and Service selectors pass through the same sanitizer function so they cannot diverge.

```mermaid
flowchart TD
  start["Build, push images, resolve @sha256 digests"] --> helm["helm upgrade (deploy Green alongside Blue, active Service stays on Blue)"]
  helm --> check["Run readiness gates (pool rollouts, routing rollout, policy/ext_proc, capacity, /readyz)"]
  check --> gates{"All gates pass?"}
  gates -->|"no"| abort["Abort before cutover: restore outgoing routing revision (Blue stays live)"]
  gates -->|"yes"| cutover["Switch active Service selectors to Green (GKE: NEG overlap warm-up first)"]
  cutover --> commit["Commit deploy state (state.json + cluster ConfigMap, generation + 1)"]
  commit --> cleanup["Best-effort CDN tag purge + park Blue (0 replicas, or 1 standby if retention enabled)"]
```

By default, the previous build is scaled to zero replicas and kept as a rollback target. With [previous-build retention](./configuration.md#previous-build-retention) enabled, one standby replica per pool remains active until the cleanup CronJob scales it to zero after expiry.

During deploy and rollback, the adapter suspends the cleanup job’s permission to scale deployments until traffic and state agree. If a rollout stops in that window, standby pods can keep running past expiry. Check the active Service selectors before retiring any pods. Completing a successful rollout reconciles cleanup permissions.

### GKE NEG overlap warm-up

For GKE Services backed by network endpoint groups (NEGs), cutover uses a two-step overlap so outgoing endpoints stay active while GKE registers incoming endpoints:

```mermaid
sequenceDiagram
  participant CLI as CLI / Cutover Job
  participant K8s as Active Service + Pods
  participant GKE as GKE NEG / Backend Service

  CLI->>K8s: Label ready Blue + Green pods with adapter-k8s.io/warm-*
  CLI->>K8s: Patch Service selector to overlap label + add backend-warmup annotation
  K8s-->>GKE: Register Green endpoints while Blue stays healthy
  loop Up to 5 min budget
    CLI->>GKE: Poll backend health + verify 60s drain policy
  end
  Note over CLI,GKE: All Green endpoints healthy for 30 consecutive seconds
  CLI->>K8s: Re-verify Green pod UIDs, IPs, readiness + routing Deployment
  CLI->>K8s: Patch Service selector to Green only + remove backend-warmup annotation
  CLI->>K8s: Remove temporary warm-* pod labels
```

1. Temporary labels select both ready outgoing and incoming pods simultaneously, and the Service is annotated with `adapter-k8s.io/backend-warmup` recording the original and target selectors.
2. The CLI waits (up to 5 minutes) until every incoming endpoint reports healthy in every attached backend for 30 consecutive seconds and confirms the backend's 60-second connection drain policy is applied.
3. After the final health check, the CLI re-verifies each pod's UID, IP, and readiness before patching the selector to the incoming build only and removing the annotation.

Note that the emitted `GCPBackendPolicy` explicitly retains GKE Gateway's 100% access-logging sampling (omitting logging in a `GCPBackendPolicy` disables it).

If backend warm-up times out, the incoming pod set changes, or the final patch fails, the CLI restores the original selector while overlap is still active. If the response to the final patch is lost, the CLI re-reads the Service and accepts an already-completed target selector rather than flipping back to draining endpoints. If restoration cannot be confirmed, both builds and temporary labels are left intact and the command exits nonzero—do not scale either build down while `adapter-k8s.io/backend-warmup` is present.

The CLI's Google identity (and GKE cutover Jobs via Workload Identity) require Compute read permissions to list backend services and inspect backend health. Tokens are passed only in HTTPS authorization headers.

### Native routing overlap and idempotency

During cutover, the routing service and app pools can temporarily run different builds. On [native targets](routing.md), routing pods automatically defer resolution when they observe a build mismatch. If a pool still receives an unverifiable decision, it falls back to local resolution, which can execute middleware twice for the same request (observed in the [K3s lifecycle test](verification.md)). **Keep middleware side effects idempotent** (for example, deduplicate writes with an operation ID or move side effects to the route handler). Using [`portableRouting()`](targets.md) eliminates cross-tier duplicate execution at the cost of running routing in the origin pool.

Before each selector switch, the CLI verifies that the routing Deployment reports the target revision, has observed its current generation, and has full desired replicas updated, ready, and available (checked twice on GKE: after pod labeling and after warm-up). If the routing rollout fails or loses readiness, promotion aborts and the CLI attempts to restore selectors and the outgoing routing revision. Wait for HPA scaling to settle before retrying if autoscaling changed the desired count mid-cutover. Rollback also stops if state records a routing digest but the routing Deployment is missing.

### Resuming an interrupted GKE rollback

Normal `deploy` and `rollback` commands refuse to run when an active Service carries `adapter-k8s.io/backend-warmup` or an `adapter-k8s.io/warm-*` selector (leaving temporary pod-specific labels in a permanent selector would exclude replacement pods).

Before resuming, **confirm the original rollback process has exited** and pause any release automation. For a single-pool GKE rollback with one unchanged active Service, inspect the annotation, verify `original` and `next` match the committed build pair, and copy the full `label` value (including `adapter-k8s.io/warm-`) into `WARMUP_LABEL`:

```sh
kubectl --context "$CONTEXT" -n "$NAMESPACE" get service "$SERVICE" \
  -o jsonpath='{.metadata.annotations.adapter-k8s\.io/backend-warmup}'
# After reviewing the record, run from the same application checkout:
npx adapter-k8s rollback --resume-warmup "${WARMUP_LABEL:?set the reviewed label}"
```

`--resume-warmup` validates cluster state, Service UID, selector, marker, and pod capacity, restarts backend health verification on the labeled pods, applies a conditional final patch, and completes state commit, cache invalidation, and cleanup. Verify the resulting serving build and generation (running `rollback` again afterward will roll forward).

This flag requires live cluster access and does not apply to interrupted deploys, cutover Jobs, changed topologies, or replaced pods. If validation fails, keep both builds running and follow manual recovery below.

### Manual recovery

1. Stop all competing CLI commands and Jobs. Verify cluster, namespace, release, committed state generation, and build pair. Record each affected Service's UID, full selector, and raw `adapter-k8s.io/backend-warmup` annotation.
2. Check that the annotation's `original`, `next`, and `label` match the intended transition and that the original pods are still Ready, selected, and healthy in the load balancer. If anything disagrees, keep both builds running and investigate.
3. Apply a conditional JSON Patch to each affected Service testing UID, full overlap selector, and raw annotation before replacing `/spec/selector` with the exact original selector and removing `/metadata/annotations/adapter-k8s.io~1backend-warmup`. Stop and re-read if any test fails.
4. Confirm restored endpoints, conditionally remove the temporary label from each labeled pod (testing pod UID and label value), and recheck the committed generation and routing tier before retrying.

Run only one deploy or rollback at a time per release. Cleanup re-checks the committed build pair and generation before removing outgoing HPAs and scaling down Deployments, aborting if state disagrees. Because cleanup only deletes the displaced rollback build, interrupted uncommitted deploys can leave orphaned versioned resources behind; verify active selectors before cleaning them up.

### Routing-service drain

The routing pod's `preStop` hook calls loopback-only `POST /drain` to fail `/readyz`, then continues serving `ext_proc` callouts for 120 seconds while endpoint removal propagates (`/healthz` stays healthy). On `SIGTERM`, HTTP/2 sessions close gracefully with up to 30 seconds for in-flight callouts before forced closure.

On GKE, readiness uses HTTP port `8081` via `<release>-routing-ready-hc` with a 60-second backend connection drain timeout (reconciled by the registration Job; the legacy TCP `<release>-routing-hc` remains until `destroy`). Existing GKE installations upgrading to this check must re-run `init` with their original flags first to add `compute.healthChecks.{get,create,update,useReadOnly}` to `<release>-deploy`, then rebuild and deploy.

### Long-lived requests during cutover

Cutover redirects **new** connections; live TCP connections and in-memory handlers stay on the outgoing pod. Outgoing pods run a 120-second `preStop` window, then on `SIGTERM` stop readiness, close idle keep-alives, and grant active protocols a 60-second application drain window (within a 210-second pod `terminationGracePeriodSeconds`).

End-of-drain behavior by protocol:

- **Finite HTTP/RSC streams:** Allowed the full drain window, then reset (not cleanly closed) so truncated responses do not appear complete. Clients must retry idempotent requests.
- **SSE streams:** Allowed the full drain window, then given a clean EOF so `EventSource` reconnects. Applications must emit `id:` fields, resume from `Last-Event-ID` via shared storage, and send comment heartbeats faster than proxy/CDN idle timeouts.
- **WebSockets:** Allowed the full drain window, then sent close code `1001` (going away) before teardown. Clients should reconnect with jittered backoff and resume using an application cursor/session token.
- **Cross-pool tunnelled WebSockets:** Because the relaying pod does not own framing, it injects `1001` only when the relay is between frames (idle). A tunnel caught mid-frame receives no injected frame (clients see the owning pool's `1001` only if that pool drains simultaneously, otherwise abnormal close `1006`). The drain-complete log prints `tunnelled=<n>` for tunnels that could not receive `1001`.

For long streams through Envoy Gateway, set `requestTimeout: "0s"` on `gatewayApiExposure` or `httpRouteExposure` and configure `streamIdleTimeout` separately if stalled streams must time out (see [Streaming and request timeouts](./targets.md#streaming-and-request-timeouts)).

Involuntary node loss, crashes, or load-balancer resets can still drop connections without EOF or `1001`; application-level replay and idempotency remain required for durability.

### Retaining resources during an acceptance exercise

Pass `--skip-cleanup` to `deploy` or `rollback` to leave outgoing build capacity, HPAs, superseded versioned resources, and retired managed caches running after cutover and state commit. Pass it on both legs of a test if you want resources kept throughout. Retained resources continue to incur cloud costs, and Helm still removes resources omitted from a changed chart. A subsequent run without `--skip-cleanup` resumes normal cleanup. This flag does not affect GitOps pruning or `destroy`.

## Rollback

`npx adapter-k8s rollback` restores the previous build: scales its pools back up, reverts the routing tier's image and manifest snapshot, and switches Service selectors back. It is symmetric: running it again rolls forward.

- **Workload-anchored image recovery:** Rollback reads the routing image, dispatch Secret reference, and architecture from the live routing Deployment or its retained ReplicaSets (verified by controller UID). ConfigMap metadata cannot authorize an image. Missing or conflicting workload history aborts recovery before touching the Deployment—keep Kubernetes' default Deployment revision history. Legacy tag-pinned revisions are preserved with a warning.
- **Capacity:** Deploy state stores the generated scaling policy for both retained builds. Rollback uses the target pool's policy and the outgoing workload's live capacity (for legacy state without recorded policies, a matching local chart is used if available, otherwise live capacity and adapter defaults).
- **CDN state:** Deploy state records whether CDN tag invalidation is enabled (`invalidateOnDeploy`), allowing rollbacks from a fresh checkout without needing the local chart.
- **Manifest integrity:** The routing pod refuses to start if its mounted manifest does not match the digest baked into its image.
- **Context confirmation:** Unpinned or unverified kubectl contexts prompt interactively; pass `--yes` in non-interactive shells after verifying the context.

### Why not `helm rollback`

Always use `npx adapter-k8s rollback`, not `helm rollback`. Helm revisions capture pre-cutover state before verified selector switches and state commits. A raw `helm rollback` leaves adapter state, routing manifests, pool capacity, and CDN invalidation out of sync, can repoint stable Services at scaled-to-zero pods, and on Helm 4 can conflict with HPA-owned `replicas`.

## Destroy

`npx adapter-k8s destroy` deletes **release-scoped** resources while preserving and reporting **shared infrastructure**:

- **Deleted:** Helm release; retained previous-build Deployments, HPAs, and Services; routing-manifest and composition-plan ConfigMaps; per-build internal-dispatch Secrets (which carry `helm.sh/resource-policy: keep` so `helm uninstall` leaves them behind); and on GKE, release-scoped cloud resources (managed Memorystore, traffic extension, backend service, health check, static IP, and release IAM identities).
- **Kept and reported:** The cluster, Artifact Registry repository, and managed certificates.

Every Kubernetes object in the composition plan is verified for release ownership labels before deletion. Pass `--dry-run` to preview actions without deleting anything.

### Managed cache recovery

`deploy` and `destroy` serialize managed cache provisioning and cleanup with a
`<release>-cache-operation` ConfigMap in the release namespace. Both need
permission to create and delete ConfigMaps there. Cleanup requires an existing
namespace. If it was removed, restore it before retrying. Upgrade every deploy host
before relying on this coordination. If another operation owns the ConfigMap,
wait for it to finish and retry. A lock covers the cache operation only.

An interrupted command or failed cloud write can leave this ConfigMap in
place. It has no automatic expiry because a paused client can resume or a
provider request can finish after a timeout. Follow these steps to recover an abandoned lock.

1. Pause every deploy and destroy job for the release. Verify the cluster and
   namespace, then inspect the operation ConfigMap and record its UID.
2. Confirm the original process has stopped and check Memorystore operations
   for the recorded project, region and instance. Wait until every create or
   delete is terminal. A missing instance alone cannot rule out a pending create.
3. With jobs still paused, verify the operation UID is unchanged and delete
   only the abandoned `<release>-cache-operation` ConfigMap. Preserve
   `<release>-cache-identity` and the local infrastructure file.
4. Retry the interrupted command with the original coordinates before
   resuming other jobs. If you cannot confirm the operation has settled,
   leave the lock in place.

## Doctor

`npx adapter-k8s doctor` runs checks derived from the composition plan: CLI prerequisites (`kubectl`, `helm`, container runtime, `gcloud` for GKE), config and deploy state, cloud resources, Kubernetes workloads and active Service endpoints, `ext_proc` wiring, load-balancer backend health, and per-host DNS/TLS. If the release uses HPAs, it warns when `metrics.k8s.io/v1beta1` is missing. Failed checks print a concrete `Fix:` command where available.

## Deploy state

Current and previous build state is stored in two places:

- `.k8s-adapter/state.json` locally (variant-scoped; see [Config variants](./configuration.md#config-variants)).
- `<release>-adapter-state` ConfigMap in the cluster (shared across operators and CI hosts).

Each write increments a monotonic generation counter, and reads select the higher generation so a stale ConfigMap cannot overwrite a newer local commit or vice versa. State is committed only after cutover succeeds. `deploy` re-reads the committed generation before `helm upgrade` and again right before patching Service selectors, aborting if a concurrent promotion occurred.

## See also

- [Targets](./targets.md) — composition plan structure
- [CI/CD](./ci-cd.md) — running deploy and cutover manually in CI
- [Verification](./verification.md) — live cutover and rollback test coverage
- [SECURITY.md](../SECURITY.md) — image provenance and dispatch-secret lifecycle
