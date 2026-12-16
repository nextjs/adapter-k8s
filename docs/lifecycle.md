# Deploy lifecycle

What `deploy`, `rollback`, `destroy`, and `doctor` actually do, and where deploy state lives. The commands consume the same versioned composition plan the build emitted—see [targets](./targets.md)—so preflight, readiness, diagnostics, and cleanup all follow the target you configured rather than a provider name.

## Deploy

`npx adapter-k8s deploy` runs, in order:

1. **Preflight.** Validates `.k8s-adapter/infrastructure.json` and probes the Helm client (Helm 3 uses its client-side upgrade path; Helm 4 uses server-side apply).
2. **Build.** Runs `next build` (skip with `--skip-build`); the adapter's `onBuildComplete` generates the chart, Dockerfiles, and routing manifest under `.k8s-adapter/output/`. Deploying output built for a different registry, namespace, or platform is refused—the chart bakes those at build time, so a mismatch always means the output belongs to a different target.
3. **Cluster verification.** Establishes cluster access per the plan (`kubeconfig-context` or `gcloud get-credentials`) and verifies cluster identity. An unpinned context requires explicit confirmation (`--yes` in CI). Checks the cluster serves the Kubernetes APIs the target's components declared. A container runtime is then resolved (`docker`, `podman`, then `nerdctl`; force one with `ADAPTER_K8S_CONTAINER_CLI`; skipped with `--skip-push`) before anything with mutating side effects.
4. **Isolation.** Discovers pod and node CIDRs from the plan's sources and emits the NetworkPolicy allowlist. A deploy that can't establish isolation **aborts** rather than shipping without it (`--allow-no-network-policy` opts out, loudly).
5. **Push and pin.** Builds and pushes per-pool images plus the routing service when the target hosts one, then resolves every image to its immutable `@sha256:` digest **from the registry** and deploys that. If a digest cannot be resolved, the deploy aborts unless `--allow-mutable-tags` is passed (see [SECURITY.md](../SECURITY.md#image-provenance)).
6. **`helm upgrade`**, then readiness: every declared readiness condition (Gateway `Programmed`, HTTPRoute `Accepted`, extension policy `Accepted`, traffic-extension state on GKE) must hold before cutover.
7. **Blue/green cutover** (below), then the deploy-state commit, then—where a CDN is configured—invalidation of the outgoing build's cache tag and the scale-down of the previous build to zero replicas. Those last steps run after the state commit deliberately: a failure there must never be able to lose a confirmed cutover.

## Blue/green semantics

Each deploy creates a new versioned Deployment alongside the previous one. Traffic points at a stable active Service whose selector is patched only after every new pod passes readiness _and_ is verified serving via `/readyz` directly on the pod. The previous build is kept at zero replicas as a rollback target by default. Opt-in [previous-build retention](./configuration.md#previous-build-retention) keeps one standby replica per pool and temporarily forwards old immutable assets and Server Actions to it. A cluster cleanup job scales the standby to zero after expiry; rollback restores its capacity before cutover.

During deploy and rollback, the adapter suspends the cleanup job’s permission to scale deployments until traffic and state agree. If a rollout stops in that window, standby pods can keep running past expiry. Check the active Service selectors before retiring any pods. Completing a successful rollout reconciles cleanup permissions.

For GKE Services backed by a network endpoint group, cutover first selects the ready
outgoing and incoming pods together using temporary labels. This lets GKE register
incoming endpoints while outgoing endpoints remain available. The adapter requires
every incoming endpoint to be healthy in each attached backend for 30 consecutive
seconds, and verifies that the backend's 60-second connection drain policy has applied,
before selecting only the incoming build. After the final backend health response,
the CLI checks each verified pod's UID, IP address and readiness again. That check
and the Service update are separate Kubernetes operations. Deploy and rollback
use the same sequence.

During overlap the routing service and the pool can be on different builds.
A pool that cannot verify the routing decision re-runs middleware locally.
A single request can therefore execute middleware twice, once at the edge and
again at the pool. The [K3s lifecycle test](verification.md) observed both
executions for the same request IDs. Keep side effects idempotent. For example,
deduplicate writes using an application operation ID or move them to the final
handler. A response header identifies only the tier that supplied that header.
For a Gateway API deployment that can run all routing in the origin,
[`portableRouting()`](targets.md) avoids this particular source of duplicate
execution. It gives up routing at the load balancer. Applications still need
to account for independent client or proxy retries.

On [native targets](routing.md), routing pods automatically defer resolution
during observed build mismatch. Before each selector change, the CLI checks
that the routing Deployment reports the intended revision, has observed its
current generation, and has the full desired count updated, ready and available.
GKE checks after backend discovery and pod labelling, then again after warm-up
before dropping outgoing endpoints. A failed check blocks promotion even when
the app pool is healthy. The CLI stops switching pools and attempts to restore
the changed selectors and outgoing routing revision. If autoscaling changes the
desired count during cutover, wait for the rollout to settle before retrying.
Rollback also stops if the target has a recorded routing image digest but the
routing Deployment is missing.

Readiness and request routing answer different questions. The CLI checks pool
and routing rollouts before switching active Services. A new routing pod can
have a healthy matching pool even while the active Service selects the old
pool. Requiring the new routing pod to see its build behind that active Service
before becoming ready would block promotion, since the CLI waits for the
routing rollout first. Requiring both tiers to wait on each other's readiness
could also block a cold start.

The backend policy explicitly preserves GKE Gateway's default access logging at 100%
sampling. Omitting logging from a `GCPBackendPolicy` would disable those logs.

Backend warm-up has a five-minute polling budget. A healthy response that
arrives after that deadline cannot authorize the final switch. Failed health checks, a changed
incoming pod set, or a rejected final selector update trigger restoration of the original
selector while the Service still has this command's overlap. If the final patch
response is lost, the CLI reads the Service again. It accepts the exact target
selector with the recovery marker cleared after attempting the final patch.
Switching straight back could send traffic to drained endpoints.
If restoration cannot be confirmed, both builds and
the temporary labels remain in place and the command fails. The
`adapter-k8s.io/backend-warmup` Service annotation holds the exact original and target
selectors for recovery if the CLI or Job is killed during overlap. Stop any active
cutover before repairing an interrupted one; do not scale either build down while that
annotation remains. Successful completion or confirmed restoration removes the annotation.

### Resuming an interrupted GKE rollback

Ordinary deploy and rollback commands reject a Service snapshot containing the recovery annotation
or an `adapter-k8s.io/warm-*` selector. A temporary label belongs to individual
pods. Keeping it in the permanent selector would exclude replacement pods.

**First confirm the original rollback process has stopped.** An active cutover
uses the same markers. Pause other release automation. For a GKE rollback with
one unchanged pool and one active Service, inspect that Service in the intended
context and namespace. Compare `original` and `next` in the annotation to the
committed current and previous builds. Copy the entire `label` value, including
the `adapter-k8s.io/warm-` prefix, into `WARMUP_LABEL`.

```sh
kubectl --context "$CONTEXT" -n "$NAMESPACE" get service "$SERVICE" \
  -o jsonpath='{.metadata.annotations.adapter-k8s\.io/backend-warmup}'
# After reviewing that record, run from the same application checkout.
npx adapter-k8s rollback --resume-warmup "${WARMUP_LABEL:?set the reviewed label}"
```

This **completes** the interrupted rollback. The CLI checks cluster state, the
Service UID, selector, marker and capacity. It reuses the labelled pods and
starts a fresh backend health interval. The final conditional patch tests the
Service UID, complete selector and original annotation. Normal state commit,
cache invalidation and cleanup follow. Verify the committed generation and
serving build. Running plain `rollback` again after success would reverse it.

The option requires live cluster access. It cannot recover a deploy, a Job,
a changed topology or a replaced set of pods. If any check fails, inspect the
actual Service and state before attempting recovery. Keep both builds available.

### Manual recovery

1. Stop competing commands and Jobs. Verify the cluster, namespace, release,
   committed state generation and build pair. Save the Service UID, complete
   selector and raw recovery annotation. Inspect all affected Services.
2. Compare the annotation's `original`, `next` and `label` with the intended
   transition and an independent pre-cutover snapshot. Verify that the original
   pods are still ready, selected and healthy in the load balancer. If a marker
   is missing or the evidence disagrees, keep both builds running and investigate.
3. Use one JSON Patch per affected Service. Test the UID, full overlap selector
   and raw annotation for equality, then replace `/spec/selector` with the exact
   original selector and remove `/metadata/annotations/adapter-k8s.io~1backend-warmup`.
   Stop on a failed test and re-read the live objects.
4. Confirm the restored endpoints. Remove the recorded temporary label from
   each affected pod with tests for its UID and the label value. Recheck the
   committed generation before retrying the interrupted command. The routing
   tier may already have moved. Verify it again after the retry.

Run one promotion or rollback at a time per release. Before removing an outgoing
autoscaler and again before scaling its Deployment, cleanup checks the committed
build pair and generation in the cluster. A mismatch or unavailable state leaves
remaining capacity in place. These reads and writes are separate Kubernetes
operations, so the checks cannot prevent every overlap. Versioned pool cleanup
only deletes the displaced rollback build. Interrupted and uncommitted deployments
can therefore leave resources behind. Verify live selectors and any active rollout
before retiring them.

The CLI's Google identity needs permission to list backend services and read their
configuration and health. GKE cutover Jobs use the Google metadata token endpoint and
need a Workload Identity principal with the same Compute read permissions. Tokens are
used only in HTTPS authorization headers, never passed on command lines. Generic
Kubernetes Services keep their existing selector switch and need no Google credentials.

`/readyz` is the pod's own verdict: it answers 503 until instrumentation registration has succeeded and at least one route module has imported. The selector value comes from the same sanitizer that stamps the pod label—a mismatch would drain the Service to zero endpoints, which is why both sides derive from one function.

### Routing-service drain

The routing pod's `preStop` hook withdraws `/readyz` through a loopback-only
`POST /drain`, then keeps serving middleware callouts for 120 seconds while endpoint
removal propagates. `/healthz` stays live during this interval. SIGTERM then closes
HTTP/2 sessions gracefully, allowing accepted callouts up to 30 seconds to finish.
Incomplete handshakes and remaining connections are closed at that deadline.

GKE checks HTTP readiness on port 8081 using `<release>-routing-ready-hc`; the
routing backend has a 60-second connection drain timeout. The registration Job
reconciles both settings and leaves an already-correct backend unchanged. The old
`<release>-routing-hc` TCP check remains until `destroy` removes it.

For an existing GKE installation, re-run `init` with the original infrastructure
options before deploying this upgrade. This updates the deployment identity's
custom role with `compute.healthChecks.get`, `create`, `update`, and `useReadOnly`
permissions. Then rebuild and deploy to install the readiness probes, NetworkPolicy,
and registration Job. A rollback to an older routing image retains its original
sleep behavior; that image cannot withdraw readiness through `/drain`.

### Long-lived requests during cutover

A cutover changes where **new** connections go; it cannot move a live TCP connection or an
in-memory handler from one pod to another. Existing connections remain on the previous pod while,
after the selector change has propagated through the data plane, new connections select the new
build. The previous pod first receives Kubernetes' `preStop` window, then SIGTERM; on SIGTERM it
stops readiness and new work, closes idle keep-alives, and gives active protocols a 60-second
drain window. The pod's 210-second termination grace leaves a 30-second cushion after the
120-second `preStop` and application drain phases.

The terminal behavior is protocol-specific:

- A finite HTTP/RSC stream may use the full application drain window. If it still has not
  completed, the adapter resets it; ending it normally would make a truncated representation look
  complete. The client must retry requests for which that is safe.
- An SSE response may use the full window, then receives a clean EOF so `EventSource` can
  reconnect. Durable continuity remains an application contract: send `id:` fields, resume from
  `Last-Event-ID`, keep replayable events in shared storage, and emit comment heartbeats more
  frequently than every proxy/CDN idle timeout. The adapter does not fabricate events or migrate
  process memory.
- An established WebSocket may use the full window, then receives close code `1001` (going away)
  before bounded forced teardown. Clients should reconnect with jittered backoff and send an
  application cursor/session token when missed state matters. Cross-pod topics and replay require
  shared pub/sub or storage; socket state itself is not transferable.
- A WebSocket **tunnelled to another pool** of the same build is the one qualified case: the pod
  relaying it does not own its framing, so it may only write a close frame where the relayed byte
  stream sits between frames. It checks: an idle tunnel — the ordinary case, and the only one for a
  tunnel that never carried a frame — gets the same clean `1001`. A tunnel caught mid-frame gets
  nothing injected, because a `1001` written there would land inside the payload the frame's header
  already promised. Such a client sees the owning pool's own `1001` relayed only if that pool is
  draining at the same moment (a full-build rollout drains every pool, but a per-pool HPA
  scale-down or single-pod eviction does not), and otherwise an abnormal closure — which is what
  the reconnect guidance above already requires. `tunnelled=` on the drain-complete line counts the
  tunnels that could not be given a `1001`; a persistent non-zero value under scale-down is the
  signal that clients are ending on close code 1006.

For long streams through Envoy, set `requestTimeout: "0s"` on `gatewayApiExposure` or
`httpRouteExposure`. This disables Envoy's 15-second total route deadline. Configure
`streamIdleTimeout` separately if stalled streams must expire; Envoy Gateway can disable
the default idle deadline too when the request timeout is zero. Omitting the option leaves the controller's default.
See [streaming and request timeouts](./targets.md#streaming-and-request-timeouts).
Other exposure layers supplied by an operator need equivalent streaming and WebSocket behavior.
Provider-specific GKE backend draining/timeout policy is not changed by this portable contract.

This is graceful degradation, not an exactly-once guarantee. An involuntary node loss, process
crash, exhausted grace period, or abrupt load-balancer reset can still break a connection without
EOF/1001. Application-level IDs, idempotency, replay, and reconnect logic are what make those
failures recoverable.

### Retaining resources during an acceptance exercise

`deploy --skip-cleanup` keeps outgoing build capacity, its autoscalers, superseded
build resources and retired managed-cache resources after a successful cutover.
`rollback --skip-cleanup` likewise leaves the rolled-away build running. Readiness,
traffic switching and state commits still run normally. Default behavior is unchanged.

Retained workloads and caches continue to incur costs. This flag does not prevent Helm
from removing resources deliberately omitted from a changed chart; review the chart
before a deployment that must preserve all existing resources. It applies to the CLI's
post-cutover cleanup, not GitOps pruning or `destroy`. A later deployment without the
flag resumes normal cleanup. Use it explicitly on both legs of a retention exercise.

## Rollback

`npx adapter-k8s rollback` returns to the previous build: pools scale back up, the routing tier reverts to that build's image and manifest snapshot, and the Service selectors patch back. It is symmetric—running it again rolls forward. Recovery takes the routing image, dispatch Secret reference, and architecture from the live routing Deployment or its retained ReplicaSets, verifying controller ownership by Deployment UID. ConfigMap state cannot authorize a replacement image. Missing or conflicting workload history stops recovery before the routing Deployment changes. Keep the Deployment’s revision history (Kubernetes defaults to 10 retained revisions); deleting or recreating the Deployment also removes that rollback evidence. A legacy tag is usable only when workload history records it, with a warning that the tag may have moved.

Deployment state records the generated scaling policy for the two retained builds. Rollback uses the target pool's policy and the outgoing workload's live capacity. For legacy state, the CLI accepts a local chart only when its build ID matches the rollback target. Otherwise it uses the live capacity and adapter defaults. Later Helm overrides are outside the generated policy.

The installed CDN configuration stays in place when you roll back or roll forward. The CLI records whether to invalidate the outgoing build's tag, including the `invalidateOnDeploy` setting. A new checkout can use that decision without the chart. For older state without that decision, keep the installed chart and its CDN sidecar available for rollback.

The routing pod refuses to start on a manifest that does not match its own image, so a mismatched image/manifest pair fails loudly rather than serving another build's route classification.

When rolling back against an unpinned or unverified kubectl context (such as a generic cluster without a cluster-identity UID check), `rollback` displays the current kubectl context and prompts for confirmation on an interactive terminal; pass `--yes` in non-interactive shells after confirming the active context.

### Why not `helm rollback`

Use `npx adapter-k8s rollback`, not `helm rollback`. Helm revisions are reconciliation snapshots captured before the adapter's verified Service-selector cutover, not application release checkpoints. A raw Helm rollback does not restore adapter state, routing state, pool capacity, or CDN state, and can restore a pre-cutover stable Service selector. On Helm 4 it can also conflict with HPA-owned Deployment replicas; `--force-conflicts` bypasses that conflict but does not make the rollback safe.

## Destroy

`npx adapter-k8s destroy` tears down **release-scoped** resources and keeps **shared infrastructure**, reporting what it retained:

- Removed:
  - The Helm release.
  - The previous build's pool Deployments/HPAs/Services (kept until now as rollback targets).
  - Routing-manifest and composition-plan snapshot ConfigMaps.
  - The per-build internal-dispatch Secrets. They carry `helm.sh/resource-policy: keep` on purpose—a build's secret must outlive the upgrade that renders the next build's—so `helm uninstall` deliberately does not remove them, and destroy must.
  - On GKE, release-scoped cloud resources: the managed Memorystore instance, traffic extension, backend service, health check, static address, and the release's IAM identities.
- Retained and reported: the cluster itself, the Artifact Registry repository, and managed certificates—infrastructure that other releases (or the next `init`) share.

Kubernetes cleanup is exact: every object recorded in the composition plan is independently checked for its release ownership label before deletion, so destroy cannot take out objects a different release owns. `--dry-run` prints every command without executing.

## Doctor

`npx adapter-k8s doctor` health-checks the whole stack: prerequisites (`kubectl`, `helm`, a container runtime, `gcloud` where the target needs it), cloud resources, Kubernetes state, load-balancer backend health, and per-host DNS + TLS. If the release has HPAs, it also warns when `metrics.k8s.io/v1beta1` is unavailable; fixed-replica releases do not require that API. Checks come from the composition plan's diagnostics, so a portable target is not probed for GCP resources. Failures print a concrete fix command where one exists.

## Deploy state

State (current build, previous build) lives in two places, and the newer wins:

- `.k8s-adapter/state.json` locally (variant-scoped—see [config variants](./configuration.md#config-variants); sharing one state file across deploy targets could repoint one cluster's Services at a build that only ever existed on another).
- A cluster ConfigMap (`<release>-adapter-state`), so state survives the local checkout and multiple operators.

Every successful write bumps a monotonic generation counter, and reads take the newer of the two copies. This ordering matters: unconditionally preferring the ConfigMap once turned a failed-write recovery into a second outage, because the re-run read stale state and patched the active Service selector onto a build already scaled to zero.

State is committed only after cutover—an interrupted deploy leaves the previous build serving. Deploy re-reads the committed generation before Helm and again at the last read-only point before Service selectors change; a concurrent promotion aborts instead of moving traffic from stale state.

## See also

- [Targets](./targets.md) — what the composition plan contains
- [CI/CD](./ci-cd.md) — replicating deploy and the cutover without the CLI
- [Verification](./verification.md) — how rollback and cutover are tested
- [SECURITY.md](../SECURITY.md) — image provenance, dispatch-secret lifecycle
