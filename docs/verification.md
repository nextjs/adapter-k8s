# What is verified, and how

The package is unpublished and experimental. The ledger below is the release claim: “tested” means
the named profile and version were exercised, not that every conformant controller or managed
Kubernetes product inherits the result.

| Status                  | Profile or capability                           | Evidence                                                                                                           | Boundary                                                                                                                      |
| ----------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Release-candidate pass  | Next.js pool runtime                            | 2026-08-27, adapter `70a1c94`, upstream `v16.3.0-canary.97`: 3,441 passed / 0 failed across 1,082 suites           | Pool-local routing only; one suite redeployed after a transient host-port collision; this does not prove the cluster topology |
| Release-candidate pass  | Unit, schema, audit, build, and packed package  | 2026-08-27, adapter `70a1c94`: `npm run release:check` passed; 3,241 unit tests passed / 8 skipped                 | Docker-gated skips do not replace live controller or cluster verification                                                     |
| Release-candidate pass  | Two-replica k3d release smoke                   | 2026-08-28, upstream `v16.3.0-canary.97`: the cache/PPR/routing smoke described below passed its substantive cases | A selected release smoke, not the complete 1,082-suite cluster run                                                            |
| Historical partial pass | Full k3d legacy-provider topology               | 2026-08-04, upstream `v16.3.0-canary.97`: about 4,438 passed / 27 failed                                           | Adapter commit was not recorded; this predates direct target-composition coverage and retains the other gaps below            |
| Historical live receipt | GKE traffic-extension deployment                | Recorded 2026-07-29: 26-check deploy → rollback → roll-forward with CDN, cache, routing, and multiple replicas     | Tested artifact SHA and cluster/GKE versions were not recorded; this is not a per-commit release gate                         |
| Historical live receipt | Generic Envoy Gateway                           | Recorded 2026-07-29: k3s 1.30.6 and Scaleway Kubernetes 1.36.1, arm64, Cilium, Envoy Gateway 1.5.4                 | Tested artifact SHA was not recorded; does not imply another Gateway controller supports native ext_proc routing              |
| Schema-tested           | Portable Ingress, generic Envoy, and GKE charts | 2026-08-27: `npm run test:schema` with pinned Helm, kubeconform, and Kubernetes schemas                            | Gateway API, Envoy, and GKE CRDs are named explicit skips; their controllers/live API servers remain the authority            |
| Untested                | ingress-nginx controller matrix                 | The portable `Ingress` object is schema-tested                                                                     | Supported as exposure plus pool-local routing, not as a native routing adapter                                                |
| Transport-tested        | Experimental WebSocket `upgradeHandler`         | Real-socket unit and Docker-gated rollout coverage                                                                 | No stable public Next API or upstream framework fixture yet                                                                   |
| Deferred                | AWS/EKS components                              | Provider-neutral cluster, registry, exposure, routing, and resource seams exist                                    | No AWS provisioning, IAM, load-balancer, registry, or live-cluster support is shipped or claimed                              |
| Deferred                | Vercel/BYOC proxy origin                        | `RoutingOrigin` is discriminated for a future non-Service origin                                                   | 0.1 accepts Kubernetes Service origins only; no incremental-migration proxy is implemented                                    |
| Partial                 | Performance and broad cluster compatibility     | [Warm serial timing smoke](#warm-loopback-latency)                                                                 | No sustained load, capacity or broad Kubernetes compatibility claim                                                           |

Node support has two distinct gates: Node 20.16 is the minimum build/CLI host because the cache
bundle uses `process.getBuiltinModule`; Node 24 is the pool/routing runtime floor because the
generated manifest uses inline regular-expression modifier groups. CI typechecks, builds, and
loads the CLI on 20.16, while the complete runtime unit suite stays on Node 24. Emitted images pin
Node 24.

## Next.js 16.5.1 compatibility

### Full upstream results on December 13, 2026

**Both runs failed.** The same 1,279 files ran against upstream
`22ab07987c4de8e903097dd651c3a8ee99816a2a` with four workers. Both used the
adapter runtime from `63cee82` with the minimatch range widened to `^11.0.12`
to accommodate pnpm's minimum release age. The test archive SHA-256 was
`c3cdbe67d2461373b4df322a51f59f0d97e5e95a42c49129c169ba70d5e7ee24`.
Subsequent changes to the harness diagnostics and documentation are outside
this receipt.

| Topology                              | Passed | Failed | Pending | Failed files | Retries allowed |
| ------------------------------------- | -----: | -----: | ------: | -----------: | --------------: |
| Pool-local                            |  4,779 |     71 |   6,169 |           28 |               2 |
| [Helm on K3s](#upstream-suite-on-k3s) |  4,460 |    390 |   6,169 |           85 |               0 |

All 61 assertions that failed in both runs are counted in both rows. Ten failed
only locally and 329 failed only on K3s. Different retry, logging, networking
and cache behavior prevent attributing the difference to any one component.
The older k3d results below used a different Next.js ref and controller path.

The previous 16.5.1 local run had 94 failures. Both the initial draft and the
updated package produced the same 71 failing assertion names. The updated
package needed two retries on the locale hash-change suite. Local signals
include 23 middleware tracing failures, 10 assertions blocked by deployment
failures, six unexpected passes of expected-failure tests and five compression
checks. All five compression checks passed behind Envoy on K3s.

K3s recorded 147 failed assertions in fixtures that could not deploy, including
91 tied to Envoy listener startup and 33 to pod readiness timeouts. Another
38 needed the runtime log API. These counts describe observed failures, not
individual defects. The 22 cached-navigation checks passed. The harness
recorded 986 successful traffic checks across deployments and also marked a
hook failure. That run did not capture the specific hook. The wrapper now
records failed stages and namespaces. The final cluster check found no
remaining namespaces with the run label.

On 2026-12-12, all five fixtures built locally on Node 24 with Next.js and
`@next/routing` 16.5.1. The real-routing suite exercises both pool and routing-service
resolution for the new combined document, RSC and segment route format.

Local HTTP comparisons of staged pools with separate `next start` builds covered localized
rewrites, Pages data requests, encoded catch-all parameters, Edge rewrites, middleware,
POST bodies and RSC navigation. Two intentional differences remain.

- An RSC request missing its `_rsc` query parameter gets an uncacheable response from
  the adapter. Next.js redirected the request. The normal `?_rsc` request matched.
- App Route handlers receive repeated destination query values from a rewrite. Next.js
  exposed only the original request's query in the same fixture.

This check used local processes. It did not exercise a Kubernetes cluster, CDN or the full
upstream e2e suite. The older upstream results below retain their original version pins.

### Reading pool-local results

The Next.js 16.5.1 custom deploy script interface retrieves build logs once at startup.
Three upstream suites also poll for runtime output. For the default local pool, the
runner adds a Jest setup file that reads timestamped stdout and stderr from each
fixture's own `.adapter-server.log`. It preserves the upstream assertions and timeouts.
Custom deployment scripts and cluster runs use their own log handling.

```sh
NEXT_TEST_RETRIES=0 npm run test:e2e -- '(otel-span-end|on-request-error-render-scope|otel-middleware-trace)' v16.5.1
```

An active host span changes the expected trace tree. Next creates a `Next.request`
root for middleware only when there is no active span context. The local pool can
already have an HTTP or `adapter-k8s.pool.request` span. Check the captured parent
IDs before treating a missing synthetic root as a lost request. The upstream deploy
collector can wait six minutes per middleware variant for that root.

The pool-only topology also omits the [Envoy compression sidecar](configuration.md#response-compression).
Run compression checks through the proxy to verify the deployed response headers and body.

### GKE live fixture run, 2026-12-13

The Next.js 16.5.1 working tree based on `9262a00` ran on GKE Autopilot
`1.35.8-gke.1796003`. The flagship fixture used its existing managed Gateway,
traffic extension, Cloud CDN and legacy Memorystore instance. Kaniko built
the generated Dockerfiles on K3s. We pushed both images to Artifact Registry
and ran the CLI with `deploy --skip-build --skip-push --skip-cleanup` to keep
the outgoing capacity available, then `rollback` twice.

| Checkpoint   | State generation | Serving build           | HTTPS tests |
| ------------ | ---------------: | ----------------------- | ----------: |
| Deploy       |               75 | `bmxlyibd314a7a311`     |       30/30 |
| Rollback     |               76 | `bmu7d6l5sc86c6874828e` |       30/30 |
| Roll-forward |               77 | `bmxlyibd314a7a311`     |       30/30 |

Each checkpoint verified the Service selector and compared the local state
with the cluster ConfigMap. The public suite ran with
`E2E_ASSERT_EDGE_DISPATCH=1`. Across the sequence, 996 sampled HTTPS requests
to `/from-mw` returned the expected rewrite with no probe errors. Both pool
replicas and both routing replicas matched the pushed digests after roll-forward.

The four smaller live suites used separate ephemeral GKE pods with local Envoy
and Valkey, staged build contexts and loopback port-forwards. Pages passed
5/5, Edge 5/5, i18n rewrite 2/2 and Chromium interception 1/1. These exercise
the deployed application runtime without the Google load balancer. The run
reused existing cloud infrastructure, so fresh project provisioning, managed
cache creation and registration of a new public domain remain separate checks.

### Single-pod K3s checks

Use an explicit kubectl context for a disposable namespace on an existing cluster.
These commands run one upstream Next.js 16.5.1 fixture each with no retries.

```sh
npm run test:e2e:k3s -- k3s-lab rewrite
npm run test:e2e:k3s -- k3s-lab compression
npm run test:e2e:k3s -- k3s-lab revalidation
```

Replace `k3s-lab` with the intended context. Set `KUBECTL` to the executable path if
the default shim cannot select a client. The harness requires Node 24, the local E2E
prerequisites, tar, curl, and permission to create and remove a namespace, create a
ConfigMap, NetworkPolicy and pod, wait for the pod, exec and port-forward. Use a node
architecture compatible with the locally staged native dependencies.

The runner stages the pool and routing service build contexts directly into a pod with
Valkey and Envoy. A local port-forward reaches Envoy on port 8080. Envoy sends request
headers to ext_proc over loopback HTTP/2 before forwarding to the pool. The runner
compares Envoy counters before and after the test to require ext_proc replies and
zero new failed streams. The compression check also requires gzip activity.

The rewrite fixture exercises browser navigation through a locale-injecting proxy.
The revalidation fixture is a diagnostic and currently exits nonzero. Its deploy
assertions expect the previous page after regeneration fails. In the tested
configuration, both K3s and `next start` returned HTTP 500 after `revalidatePath`
invalidated the page and the new render encountered an unstable `Date.now()` call.

The wrapper deletes its generated namespace on exit, including test failure. If the
runner is forcibly killed, check the printed namespace on the named context. The pod
has a 30-minute deadline. This topology omits image builds, Helm, external ingress,
cross-pod networking, TLS and multi-replica behavior.

### Multi-pod Helm check on K3s

```sh
npm run test:e2e:k3s -- k3s-lab helm
```

This runs the same browser rewrite fixture in a temporary namespace. In addition to
the single-pod prerequisites, it needs Helm 3, OpenSSL, IPv4 pod networking, the
Gateway API v1 CRDs, and permission to manage the release's namespaced resources.
The cluster must allow server-side dry runs of Gateway and HTTPRoute objects.
No GatewayClass, registry or public listener is required.

The Helm post-renderer keeps the generated Services, selectors, manifests, secrets,
pool compression sidecars and readiness probes. It fixes the pool at two replicas,
starts one routing replica, and stages the traced contexts through init containers
using a Node base image. It substitutes a namespace-local network policy with DNS
egress and omits autoscaling and load-balancer drain hooks. A fourth pod runs
Envoy, shared Valkey and the test observer.

Kubernetes validates the Gateway and HTTPRoute with `--dry-run=server`. The test
proxy reads the origin and routing Service references from the rendered HTTPRoute
and EnvoyExtensionPolicy. It checks the single-host route bindings, then uses the
loopback listener for the browser's localhost URL. The proxy verifies the routing
Service DNS name against a temporary certificate for the HTTP/2 ext_proc connection.
The browser-to-proxy and proxy-to-pool connections use HTTP.

The check requires both pool replicas to answer `/readyz` from the proxy pod, a TLS
handshake, and successful ext_proc replies after readiness. This covers the shared
Service path and both replicas' reachability. It does not assert that browser requests
were balanced across both replicas. Live Gateway controller reconciliation, external
TLS, image packaging and rollout behavior remain separate checks. If the wrapper is
forcibly killed, remove the printed test namespace on the specified context. The
Deployments can outlive the proxy pod's deadline.

### Upstream suite on K3s

Use a separate, prepared copy of the Next.js v16.5.1 checkout
(`22ab07987c4de8e903097dd651c3a8ee99816a2a`). Prepare that ref once with
the local runner in this workspace so the preparation stamp exists. The K3s
runner checks that stamp, the checkout HEAD and a per-checkout lock. Keep
the pool-local runner on its own checkout. Both write Jest result files.
The lab must have Helm, Gateway API and Envoy Gateway CRDs as described
above. Use a dedicated lab with space for a namespace per deployment.

```bash
export NEXTJS_DIR=/absolute/path/to/private/next.js
export ADAPTER_K8S_PREBUILT_TARBALL=/absolute/path/to/adapter.tgz
npm run test:e2e:k3s:suite -- k3s-lab 'test/e2e/compression/compression.test.ts' 1
npm run test:e2e:k3s:suite -- k3s-lab --full 4
```

Each deployment has its own Helm release, two app replicas, Valkey and Envoy.
The runner forces closed routing and checks ext_proc counters at cleanup, including
a final health request for setup-only cases. This proves the callout path is live,
not which individual test requests reached each pod. The default is one worker
and zero retries. The maximum is four workers. The wrapper records the archive
checksum, fresh results and logs under `reports/k3s-suite-*`. Check the exit code
as well as Jest totals because a missing traffic check or failed cleanup can fail
the wrapper independently. The runner sweeps namespaces labelled with the random
run ID on exit. A hard kill can interrupt cleanup. This lane exercises staged
application files behind Envoy and does not test live Gateway reconciliation,
image builds or CLI cutover.

### Live Envoy Gateway on K3s

The optional lab setup uses Envoy Gateway 1.8.3 and the existing Gateway API
v1.7 CRDs. On a fresh lab with those Gateway API CRDs and no Envoy Gateway
installation, run the following from the repository root. This adds cluster-wide
Envoy CRDs, RBAC and a non-default GatewayClass. The namespace selector limits
watched inputs. It does not scope the controller's RBAC.

```bash
set -euo pipefail
lab() { kubectl --context=k3s-lab "$@"; }
work=$(mktemp -d)
helm pull oci://docker.io/envoyproxy/gateway-helm --version 1.8.3 --untar --untardir "$work"
lab create namespace adapter-eg-system
lab label namespace adapter-eg-system adapter-k8s.dev/gateway=lab
lab create -f "$work/gateway-helm/charts/crds/crds/generated"
lab wait --for=condition=Established crd/envoyproxies.gateway.envoyproxy.io --timeout=60s
helm --kube-context k3s-lab install adapter-eg "$work/gateway-helm" --skip-crds \
  --namespace adapter-eg-system -f scripts/k3s/controller.yaml --wait --timeout 3m
lab create -f scripts/k3s/gateway-class.yaml
lab wait --for=condition=Accepted gatewayclass/adapter-lab --timeout=90s
```

For subsequent tests, label the disposable app namespace
`adapter-k8s.dev/gateway=lab` before deploying. Configure `gatewayApiExposure` with
`className: "adapter-lab"`, one TLS hostname and a matching `tlsSecretName`.
Allow ingress from pods labeled `app.kubernetes.io/name=envoy` in
`adapter-eg-system`. Set `envoyNativeRouting({ gatewayClassName: "adapter-lab", controllerName: "adapter-k8s.dev/lab-gateway" })`.
After deploying the generated chart, check the live HTTPS configuration with
the app namespace and Helm release name in `ns` and `release`.

```bash
kubectl --context=k3s-lab wait --for=condition=Accepted gatewayclass/adapter-lab --timeout=90s
kubectl --context=k3s-lab -n "$ns" get gateway,httproute,envoyextensionpolicy,clienttrafficpolicy -o json |
  node scripts/k3s/check-gateway.mjs "$release"
```

The checker requires current-generation status for both listeners, the redirect,
the HTTPS route and both Envoy policies. Run it again after cutover and rollback.
Changes to a referenced certificate or Service can leave the Gateway generation
unchanged. Verify the data path separately through the ClusterIP proxy. Forward its ports from
`adapter-eg-system` to loopback and preserve the TLS hostname with curl.

```bash
# In another terminal, set proxy to the generated Envoy Service name.
kubectl --context=k3s-lab -n adapter-eg-system port-forward --address 127.0.0.1 \
  "svc/$proxy" 18080:80 18443:443
# For the lab fixture with proxy rewrite /visit -> /lab
curl --noproxy '*' -i --connect-to next.lab.test::127.0.0.1:18080 http://next.lab.test/visit
curl --noproxy '*' -i --connect-to next.lab.test::127.0.0.1:18443 --cacert "$ca" https://next.lab.test/visit
```

On 2026-12-13, Next.js 16.5.1 returned the expected 301 redirect. All 685
HTTP/2 samples through the rewrite returned 200 with the expected proxy header,
build ID and pod identity (329 blue, 45 green, 311 restored blue). Both replicas
of each build served requests. Envoy reported zero failed ext_proc streams over
h2c. The test used digest-pinned images from the generated Dockerfiles, a
node-local registry and a Helm post-renderer to retain blue and pin the app
workloads to one node. We switched the two Service selectors manually after
readiness and restored the original Helm revision. CLI deploy state, public
DNS, public load balancing and multi-node image distribution remain untested
by this check.

Delete the disposable Gateway before removing the app namespace so the controller
can clean up its proxy. Keep the controller and class for subsequent tests.

### Multi-node CLI lifecycle on k3s-lab

Use the controller setup above. This command expects a workstation outside the
cluster with kubectl, Helm, crane, OpenSSL, tar and HTTP/2-capable curl on PATH.
Set `KUBECTL` to the absolute binary path if a version manager shadows kubectl.
Run from the repository root with the test dependencies installed.

```bash
# Optional if crane is missing and Go is available
go install github.com/google/go-containerregistry/cmd/crane@v0.20.6
export PATH="$(go env GOPATH)/bin:$PATH"

npm run build
npm run test:e2e:k3s:lifecycle -- k3s-lab
```

The harness requires the explicit lab context, verifies the kube-system UID and
uses a temporary kubeconfig overlay. It creates a disposable namespace, an
internal registry and a loopback host port relay on each eligible Linux/amd64
node. It requires at least two schedulable nodes, NetworkPolicy support and
permission to create those resources. Run one copy at a time on this lab.
Kaniko builds the generated Dockerfiles in the cluster. The default test runs
`deploy --skip-build --skip-push` twice and `rollback` once. The CLI resolves
image digests using crane. No local container daemon is required.

The test compares the cluster and local deploy state, checks increasing
generations, validates both active selectors and matches running container
image IDs against the builder digests on each rollout. It checks Gateway status
and samples HTTPS through a local port-forward during promotion and rollback.
Each request carries a fresh UUID. The fixture's proxy reports each execution
to a separate pod in the test namespace so draining app pods cannot take the
observations with them. The harness matches the counter log to the client
samples and fails on missing events, unknown IDs or repeats within one tier.
It reports cross-tier execution separately because local resolution is required
when the pool cannot verify the routing decision.
Allow several minutes for the final pod termination grace periods. If the
process is killed without running its exit trap, delete only the printed
`adapter-cli-…` namespace on `k3s-lab`.

On 2026-12-13 the CLI completed blue deploy, green deploy and rollback on
K3s v1.37.3 with Next.js 16.5.1 and Envoy Gateway 1.8.3. Local and cluster state
agreed at generations 1, 2 and 3. Both the routing service and the pool ran
the expected images on at least two nodes at each checkpoint. The outgoing
pool's desired replica count reached zero after each switch. All 718 sampled
HTTP/2 requests passed, with the observed sequence blue → green → blue.
In a follow-up run with the counter, all 710 requests passed. Of those, 478 ran
middleware only at the edge and 232 ran it at both the edge and the pool.
None ran only at the pool or twice within one tier. The counter adds a network
round trip per execution. These counts describe one K3s rollout and do not
estimate the frequency on GKE.

#### Valkey freshness on promotion and rollback

Use the same K3s lifecycle setup and run these modes one at a time.

```bash
npm run test:e2e:k3s:lifecycle -- k3s-lab cache
npm run test:e2e:k3s:lifecycle -- k3s-lab cache-standby
```

Both modes create an isolated Valkey pod and use a shared product revision in the
counter pod. The dynamic product route caches a revision and a random identifier
with Next's `unstable_cache`. Reads through the Gateway must return the intended
build and revision on the first attempt. A second read must reuse the identifier
to rule out a pass caused by skipping the cache entirely.

The `cache` mode parks blue at zero replicas. Green increments the revision and
expires the product tag before rollback. The `cache-standby` mode keeps one blue
replica and first mutates the record through a POST directly to that pod. Green
must observe the change. The test warms blue again before the green mutation
and verifies the first blue read after rollback. Direct standby requests exercise
the retained runtime independently of browser Server Action routing. Neither mode
tests CDN purges or migration from old images.

Both modes also hold a second green read open across the mutation. That request
must return the older revision it captured. The next two reads of the same key
must show the new revision and reuse the same identifier.

On 2026-12-20 the standby run verified revision 2 on green after the blue
mutation and revision 3 on blue after rollback. The scale-to-zero run also
exercised the held read. It returned revision 1, then both subsequent reads
and the first read after rollback returned revision 2. The standby run preceded
the addition of the held read.

#### Origin routing

To test the same application with routing in the origin, run
`npm run test:e2e:k3s:lifecycle -- k3s-lab portable`. This mode uses
`portableRouting()` with the same Gateway, TLS, two-replica pool, proxy
rewrite and request counter. It checks both routes, rejects native routing
policies and a routing Deployment, and requires a single pool execution
for every monitored request. On 2026-12-13 the portable run verified
blue → green → blue at generations 1, 2 and 3. All 322 HTTP/2 requests
returned the expected rewrite and reported one pool execution each.
The native and portable runs sampled different numbers of requests because
portable mode has no routing Deployment to roll out. This experiment covers
a single-pool rewrite and does not establish exactly-once delivery for retries
or multi-pool requests.

The default native run now exercises automatic build mismatch handling.
The harness requires evidence of pool execution and ten consecutive edge
responses after each rollout. It reports cross-tier duplicates separately.
On 2026-12-13, all 1,162 requests passed. The counter recorded 553 edge-only
and 609 pool-only requests. No request ID appeared twice. The monitoring
window includes the wait for the projected build ID to refresh, so the totals
and proportions are specific to this run.

During the same experiment, separate samples of ready pods and EndpointSlices
showed both builds behind the routing Service while both builds had ready
pool pods. The active origin and pool Services still exposed only the outgoing
pool build in 21 such samples during promotion and 21 during rollback. These
observations show why checking for a healthy same-build peer cannot guarantee
the destination of a request. The experiment did not cover GKE backend overlap
or an old routing pod continuing to receive requests after the selector switch.

The fixture's public DNS list is empty. TLS verification uses the test CA and
Gateway hostname. The CLI's local container build and push path, public DNS
and a public load balancer are outside this test.

### Cutover failure tests

These optional K3s modes each add a failed green deploy before the normal
promotion and rollback. Each mode edits a generated template only in the
temporary app. The CLI must hit the expected Deployment's progress deadline.

```bash
npm run test:e2e:k3s:lifecycle -- k3s-lab stall-pool
npm run test:e2e:k3s:lifecycle -- k3s-lab stall-routing
npm run test:e2e:k3s:lifecycle -- k3s-lab stall-partial
npm run test:e2e:k3s:lifecycle -- k3s-lab stall-secondary
```

- `stall-pool` adds a readiness gate with no controller. The test checks that
  the containers are healthy but the pods are waiting on that gate.
- `stall-routing` sets the incoming routing image to an absent digest in the
  disposable registry. The test checks for a pull failure for that digest.
- `stall-partial` allows only the first green routing replica to pass readiness
  after both green app replicas are ready. The second routing replica remains
  unready. The monitor compares the middleware build with the responding app
  build on each request.
- `stall-secondary` builds two pools with two replicas each from a shared base image.
  The test holds the incoming secondary pool behind a readiness gate while
  the incoming default pool rolls out. Both pool Services and the origin must
  still select blue after the failure. Each request to `/visit` or
  `/visit-secondary` must return the matching pool's pod and middleware
  revision. The monitor checks blue → green → blue independently for each
  pool because their Service selectors can switch at different times.

Before retrying, the harness compares the local state with its pre-fault copy
and the cluster ConfigMap, checks every active Service selector, verifies blue's
running image digests, and rejects any probe that failed or reached green.
It restores the original template and retries the same build without
rebuilding the images. The controller's 50-second progress deadline can
expire well before the CLI's overall rollout wait budget.

On 2026-12-13 the stalled pool left blue serving at generation 1. Retry
promoted green at generation 2 and rollback restored blue at generation 3.
All 1,059 rewrite probes succeeded.

Both routing faults followed the same generation sequence with two healthy
green app replicas. In the missing-image run, Kubernetes reported two ready
routing replicas while the incoming pod was in `ImagePullBackOff`. Both
ready replicas belonged to blue. The partial run had only one ready green
routing replica. Neither fault admitted green app traffic before the retry.

| Routing fault     | Successful rewrites | Edge only | Pool only | Revision mismatches | Duplicate executions |
| ----------------- | ------------------: | --------: | --------: | ------------------: | -------------------: |
| Missing image     |               1,525 |     1,020 |       505 |                   0 |                    0 |
| Partial readiness |               1,710 |     1,016 |       694 |                   0 |                    0 |

Counts span the failed deployment, successful retry and rollback. Each
monitored response identified the same build in middleware and the handler.
These observations apply to the single-pool fixture and its sampled requests.

The two-pool run on 2026-12-13 held the secondary pool at zero ready replicas
with both green default replicas available. All three Services retained blue.
The retry and rollback reached generations 2 and 3. The monitor observed
742 default and 741 secondary responses with matching app and middleware
builds. There were 853 edge-only and 630 pool-only executions. No request ID
appeared twice. This demonstrates per-pool ordering in this sample. Separate
Service mutations can still expose different revisions across pools.

The separate GKE sandbox test evicted one incoming replica through the
Kubernetes Eviction API during a rollback. We verified the live warmup
annotation, the pod UID, and two ready replicas in each build before eviction.
The CLI aborted, restored the routing tier and original selector, removed
temporary labels and the recovery annotation, and left generation 77 unchanged.
Both builds retained capacity for retry. The first post-abort suite passed
29/30. One rewrite returned the expected body but its middleware marker
identified the pool. The strict rerun passed 30/30 and 100 subsequent targeted
requests reported the edge. We also observed pool execution during a normal
rollback while the routing service and pools were switching builds. The per-tier
marker is needed to distinguish that fallback from an edge rewrite.

The retry with the additional final pod check committed generation 78 on
rollback and 79 on roll-forward. Both strict suites passed 30/30. Across
the failed rollback, retry and roll-forward, all 1,169 public HTTPS probes
to `/from-mw` returned the expected rewrite. A separate sample taken during
the retry and roll-forward counted 262 edge markers and 81 pool markers,
ending with 48 consecutive edge markers. These were separate requests at
different sampling intervals. They cannot establish a fleet-wide fallback
rate or how many times middleware ran for a particular request.

The live eviction occurred during warmup. Fake-clock tests in
`tests/cutover/service-selector.test.ts` cover the narrower timing cases
where a pod disappears during the last health read or a successful health
response arrives after the deadline.

### Interrupted rollback on GKE

On 2026-12-13 the sandbox rollback CLI received SIGKILL after the live Service
showed the expected overlap selector and recovery annotation. The next rollback
refused the unfinished warm-up. Cluster and local state still matched at
generation 79. Both builds had two ready, labelled replicas. Recovery was
manual using the [conditional restore procedure](lifecycle.md). The Service
selector was restored from a pre-test snapshot and all four temporary pod
labels were removed.

The retry committed generation 80 and the roll-forward committed generation 81.
Both passed all 30 flagship tests with strict edge dispatch enabled. All 741
public HTTPS probes to `/from-mw` returned the expected rewrite across the
experiment. Two ready pool replicas and two ready routing replicas matched
the original image digests. The separate case where Kubernetes applies a
final selector patch and its response is lost was simulated in
`tests/cutover/service-selector.test.ts`.

A second SIGKILL experiment exercised `rollback --resume-warmup` on the
same single-pool sandbox at generation 81. The CLI resumed using the label
from the interrupted Service without a manual patch. The rollback committed
generation 82 and the roll-forward committed generation 83. Both strict
suites passed 30/30 and all 731 public rewrite probes succeeded. Replaying
the old label failed and left generation 83 unchanged. The original Service
UID and selector matched the pre-test snapshot, and no recovery marker or
temporary pod label remained.

The remaining sections preserve the available historical receipts and explain what each layer cannot observe.
Kubernetes 1.33 is a technical schema floor, not a security-lifecycle claim: upstream ended support
for 1.33 on 2026-06-28. The k3s 1.30.6 deployment below is useful historical evidence, but it
predates the current versioned composition-plan gate and sits outside the release promise. The
schema gate therefore targets 1.33, and production guidance remains to use an upstream-supported
minor.

## The layers

The opt-in middle cache has separate Go transport tests. Run `npm run test:middle-cache`
with Go 1.26 or newer to check authorization on warm-cache and conditional requests,
per-request headers and cookies, bounded eviction, path containment, streaming and
WebSocket forwarding under the race detector. CI runs this command's Go equivalent in
the Go build image. Node tests cover the handoff trust boundary and image staging.
These checks do not establish live-cluster behavior or performance for this option.

### 1. Unit and schema suites

Covers the adapter, both runtime tiers (pool server and routing service), the CLI, and the emitted
templates. Several template tests render through real Helm. The separate schema gate renders
portable Ingress, generic Envoy, and GKE profiles with pinned Helm 3.18.6, then uses pinned
kubeconform 0.7.0 in strict mode against the minimum supported Kubernetes 1.33 schemas pinned at
`yannh/kubernetes-json-schema@5a69f83`. It skips only the named external
CRD kinds (`Gateway`, `HTTPRoute`, `ClientTrafficPolicy`, `EnvoyExtensionPolicy`,
`HealthCheckPolicy`, and `GCPHTTPFilter`); native Deployments, Services, HPAs, policies, RBAC, Jobs,
Secrets, ConfigMaps, and Ingresses must validate.

The 2026-08-27 receipt is: portable Ingress 13 valid / 0 skipped; generic Envoy 14 valid /
5 external-CRD objects skipped; GKE 17 valid / 5 external-CRD objects skipped. All three report
0 invalid and 0 errors, and the command prints these counts on every run.

**Cannot see:** anything about a live cluster, load balancer, CDN, or CRD controller. Schema tests
prove the chart renders and its native resources match the pinned Kubernetes schemas; they cannot
prove a controller accepts or programs an external CRD.

### 2. Upstream Next.js e2e suite—two topologies

The upstream conformance suite (1,082 suites, run in the adapter deploy mode upstream uses)
runs against this adapter in two configurations.

**Pool topology** — the harness starts the pool server only. This is the strongest evidence
that handler invocation via `import()` is faithful to `next start` semantics across the
framework's surface area:

```text
Next.js:        v16.3.0-canary.97 (367e5215)
adapter-k8s:    70a1c94b60c39931213afab33d2b811a3661e673
run date:       2026-08-27
result:         3,441 passed / 0 failed / 1,018 pending / 6 todo / 1,082 suites
reproduce:      NEXT_TEST_CONCURRENCY=4 npm run test:e2e -- "" v16.3.0-canary.97
```

One suite redeployed after a concurrent host-port collision (`EADDRINUSE`) and then passed; no
assertion needed a retry. The two client-navigation timing races in the July receipt
(`i18n-support-same-page-hash-change`, `rewrites-manual-href-as`) both passed on their first attempt.

**Full cluster topology** — the same suite through the production request path: Envoy
Gateway → ext_proc routing service → pool, with a shared Valkey incremental cache, deployed
to a local k3d cluster per suite. This is the configuration the pool-only harness
structurally cannot see, and it now runs the entire suite:

```text
Next.js:        v16.3.0-canary.97 (367e5215)
run date:       2026-08-04
result:         ~4,438 passed / 27 failed / 1,082 suites
reproduce:      bash scripts/e2e-lanes.sh 6 24   — ~3-4.5h, 6 concurrent lanes
```

The pass count is approximate because intermittent client-navigation timing races shift a
handful of results between runs (see the "Timing races" group below); the failure set above
is from the recorded run.

**The 27 failures:**

| Group                                                                                                                                                      | Count | Status                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server-action suites (`app-action` 5, `app-action-node-middleware` 5, `action-forward-loop` 1)                                                             | 11    | The action machinery itself is verified live (browser and curl); these failures are tied to deploy-harness conditions and remain under investigation |
| Timing and fixture cases (`cached-navigations` 2, `prerender` 2, `vary-params-base-dynamic`, `catch-error`, `catch-error-react-compiler`, `client-params`) | 8     | Cached navigation, prerender, and segment-prefetch handling are resolved; exact replica-local exclusions are documented below                        |
| PPR resume-data consistency (`resume-data-cache`)                                                                                                          | 1     | Resolved after this receipt; the release candidate passed 5/5 on k3d with two replicas and retry 0 on 2026-08-28                                     |
| `cache-components-prerender-matrix`                                                                                                                        | 3     | Resolved after this receipt; the 2026-08-28 two-replica smoke passed the complete 60-case matrix on retry 0                                          |
| Singletons (`metadata-navigation`, `no-duplicate-headers-middleware`, `non-ascii-cache-tags`, `cache-components-allow-otel-spans`)                         | 4     | `non-ascii-cache-tags` is resolved (6/6, two replicas, retry 0 on 2026-08-28); `no-duplicate-headers-middleware` is a documented divergence          |

**Cannot see:** the real load balancer, CEL match-condition evaluation as GCP performs it,
Cloud CDN interaction, or behaviour under load—both topologies are functional suites, not
load tests.

**2026-08-28 release smoke.** A fresh packed adapter was deployed through Envoy Gateway,
ext_proc, two pool replicas, and in-cluster Valkey on k3s `v1.35.5+k3s1` with Envoy Gateway
1.5.4. It closed the substantive failures represented in the historical table rather than
relabeling that old full run:

- `cache-components-prerender-matrix`: 60/60, retry 0
- `partial-fallback-shell-upgrade`: passed, retry 0
- `resume-data-cache`: 5/5, retry 0
- `non-ascii-cache-tags`: 6/6, retry 0
- `prerender`: 63/63 after restoring the missing deploy cache policy, retry 0
- `cached-navigations`: 14/14 after moving Valkey invalidation I/O outside Next's staged-render
  boundary, retry 0
- `vary-params-base-dynamic`: 15/15 after restoring `x-nextjs-postponed: 2` on materialized
  segment-prefetch responses, retry 0
- both middleware-general files, fallback-shells, sub-shell generation, actions, interception,
  not-found, metadata, prefetch, rewrite, basePath, and i18n selections passed

The focused follow-up ran on Node 24 with `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64` and passed
31/31 at retry 0: `cached-navigations` 14/14, `vary-params-base-dynamic` 15/15, and the two
one-case cached-navigation runtime-prefetch variants.

Three additional replica-local case exclusions are explicit in
`test/deploy-tests-manifest.adapter-k8s.json`: one
GSSP deduplication assertion and the normal/compiler catch-error retry assertions store state in
module globals, so a retry routed to another replica correctly observes that replica's first call.
All three pass under the fixture's intended single-process `next start` baseline. The unfiltered
upstream baselines also passed `cached-navigations` 14/14 and `prerender` 63/63.

### 3. `adapter-k8s emulate`—the ext_proc path locally

Envoy → routing service → pool server, wired the way GKE wires it, on one machine. Verified by hand against the e2e fixture: all routes serve, `x-mw-executed` confirms middleware ran at the edge, RSC negotiation returns a flight payload, and the internal dispatch headers do not leak to the client.

`emulate` is the quick local way to inspect this path by hand; for automated coverage of
the same topology, the full upstream suite runs against a real cluster (layer 2, cluster
topology).

**Cannot see:** the real load balancer, CEL match-condition evaluation as GCP performs it, Cloud CDN interaction, or NetworkPolicy enforcement.

### 4. Live deployments

The layer that finds what the others structurally cannot.

- **GKE**: the flagship HTTPS suite contains 30 tests. Of these, 28 run by default and two stronger edge-dispatch assertions require `E2E_ASSERT_EDGE_DISPATCH=1`. The dated 2026-07-29 receipt above covered 26 checks; it is not evidence for tests added afterwards. This layer exercises deploy → rollback → roll-forward across the full request path, CDN behavior, and cutover mechanics. Illustrative of why it exists: a run caught a rollback that named a manifest snapshot after the wrong build—surfaced only because the routing pod refuses to start on a manifest that does not match its own image. The K3s lifecycle harness also exercises a routing rollout and rollback. Only the GKE run verifies Google backend health and Cloud CDN invalidation.
- **Generic provider**: the historical live receipts used the legacy `provider.generic` spelling, which compiled through the same target components but did not directly prove a user-authored `defineTarget(...)` contract. They covered k3s (k3d, k3s v1.30.6) and a Scaleway managed cluster—3× **arm64** nodes, **Cilium**, Kubernetes v1.36.1, Envoy Gateway v1.5.4—using the routing-service image unchanged from the GKE build. On both, the public request path returned `200 / 200 / 200 / 404` for `/`, `/ssr`, `/api/hello`, `/nope` with `x-mw-executed` present, proving middleware ran **at the edge** through `EnvoyExtensionPolicy` rather than in the pool. Two properties can only be checked here:
  - **NetworkPolicy is enforced, not merely accepted.** A pool pod attempting `routing-service:8443`—the unauthenticated routing endpoint that can issue a valid dispatch proof for a caller-chosen request—was refused on both clusters (`ECONNREFUSED` on k3s, timeout on Cilium). Some CNIs accept policy objects and ignore them, which would make the whole in-cluster h2c posture decorative.
  - **Fail-closed is real.** With the routing service scaled to zero, requests returned 500 rather than being delivered with middleware silently skipped.
- **Cross-platform builds**: the Scaleway nodes are arm64 while the build host is x86, so that deployment also exercises `ADAPTER_K8S_TARGET_PLATFORM`, arm64 native-package staging, and digest pinning of the single-platform image. The adapter does not publish a multi-architecture image index.
- **Container runtimes**: docker, podman, and nerdctl are each validated by deploying the repo's e2e fixture to a live GKE cluster, not just by unit tests. This layer is why the digest resolution is registry-first: podman rewrites manifests on push, so its _local_ digest can differ from what the registry stored, and deploying that value yields `ImagePullBackOff`.

## Semantics verified end-to-end

The specific behaviors the architecture exists to get right, each confirmed against live multi-replica infrastructure:

| Behavior                                                                                           | Verified                                                                    |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Middleware runs for every non-cached request, at the edge, with no edge compute platform           | GKE (traffic extension) and generic (EnvoyExtensionPolicy)                  |
| `use cache` entries shared across replicas                                                         | Live, multi-pod                                                             |
| `revalidateTag` / `revalidatePath` on one pod seen by all                                          | Live, multi-pod—including regeneration of a baked PPR shell and an ISR page |
| PPR: static shell served, dynamic holes resumed pool-native, tail never CDN-cached                 | Live, behind Cloud CDN                                                      |
| Cross-deploy CDN correctness: a new build never serves the previous build's stale same-URL content | Live, via per-build cache-tag invalidation on cutover                       |
| Blue/green cutover and symmetric rollback, including the routing tier                              | Live, GKE                                                                   |

## Known coverage gaps

- **Already-open tabs can lose access to old build artifacts after cutover.** A local
  Chromium comparison on 2026-09-17 with Next.js 16.3.4 exercised both promotion and
  rollback against the pool runtime and `next start`. Navigation recovered onto the
  current build, and current-build Server Actions worked. Previously unrequested lazy
  chunks returned 404 with `ChunkLoadError`; stale Server Action IDs returned 404 with
  `UnrecognizedActionError`. The comparison produced the same results with explicit
  per-build deployment IDs. Neither failure automatically recovered. Enabling previous-build
  retention now passes navigation, cold-chunk, stale-action, and current-action browser
  checks in both cutover directions. The baseline without retention remains red.
  This comparison switches a loopback proxy
  between production builds; it does not verify Kubernetes, Envoy, or CDN behavior.
- **Native routing during GKE promotion.** On December 13, 2026, an upgrade
  from state without a projected build ID served 341 successful middleware
  rewrites during deployment and verification. Final response headers identified
  182 pool and 159 edge responses. All 86 denial probes returned the expected
  403 and body. These headers identify the final tier only. The K3s fixture
  above counts individual middleware executions. Both app replicas and both
  routing replicas matched the published image digests. The active selector,
  cluster state and local state agreed at generation 84. All 30 deployed
  fixture tests passed with edge dispatch required.
- **Previous-build retention on live GKE.** A three-build run on September 17, 2026
  exercised promotion, rollback, and superseded-build cleanup with middleware, the middle
  cache, Envoy compression, and Cloud CDN enabled. All 61,824 continuous public probes
  succeeded. Old tabs loaded cold chunks and ran actions once; middleware denied retained
  requests; both shared and changed action IDs reached the correct build. After expiry,
  an old chunk and an unknown action ID returned 404 without mutation replay. The final
  fixture passed all 30 live checks and all 33 doctor checks. The load-balancer error
  query returned no 5xx entries. This covers one pool and successful cloud operations;
  standby capacity remained one replica after expiry. That run predates automatic scale-down.
- **Automatic retention expiry on live GKE.** On September 18, 2026, the scheduled cleanup
  job scaled the previous build to zero on its first run after the serving deadline,
  about 33 seconds later. After all standby pods terminated, rollback restored two pods,
  verified serving readiness, and moved traffic successfully. All 30 live checks passed
  after rollback. The expiry and rollback phases recorded 26,262 public probes without
  errors. This verifies one pool under successful cloud operations; unit tests cover
  stale cleanup racing rollback and ambiguous cluster state.
  The initial deployment did expose a separate routing-service drain problem: two HTTP
  500s and nineteen 504s over 33 seconds coincided with the last old routing pod shutting
  down. Load-balancer logs identified ext_proc `UNAVAILABLE` and `DEADLINE_EXCEEDED`,
  before cleanup changed any replica counts. Zero-error deployment remains unproven.
- **Routing readiness withdrawal on live GKE.** A follow-up on September 18, 2026
  deployed two updated builds and rolled back under 51,126 normal requests and 9,426
  middleware-denial requests. GKE reported the outgoing routing endpoints unhealthy
  13–20 seconds after readiness
  withdrawal; all four updated outgoing pods finished draining at 120 seconds without
  forced teardown. The initial migration had no probe failures. The next deployment
  produced four HTTP 504s, and rollback produced one, all confirmed as ext_proc
  `DEADLINE_EXCEEDED`. All five occurred on the one-request-per-second keep-alive lane;
  the faster request lanes and middleware-denial probes stayed clean. The rollback
  timeout preceded routing readiness withdrawal, so pod shutdown alone does not explain
  the remaining failures. Both updated builds and the restored build passed all 30 live
  checks. Zero-error cutover is still unresolved.
- **Callout timeout follow-up.** Request-ID tracing on the same fixture reproduced
  two 504s in 11,548 requests without pod shutdown, including a fresh frontend
  connection. Keeping a withdrawn pod alive produced one timeout in 15,250 requests;
  that request reached a healthy pod after its public deadline, and Node wrote its
  response about 2ms later. These failures are not explained by shutdown alone.
  The default GKE callout deadline was also corrected from 4s to 5s around the existing
  4000ms handler budget. A subsequent five-minute sample passed 10,669 requests, all
  30 live tests, and 32 doctor checks. The cause of the delivery delay remains unresolved.
- **Full cutover repeat with the five-second default.** Later on September 18, 2026,
  two fresh deployments and rollback ran under 106,419 normal requests and 10,506
  middleware-denial checks. Eight normal requests failed: three HTTP 500s with ext_proc
  `UNAVAILABLE` and five HTTP 504s with `DEADLINE_EXCEEDED`. The first deployment had
  four failures, the second one, and rollback three. All denial checks passed.
  This run added fresh-connection probes to the earlier page, asset, and keep-alive
  workload, so its failure rate is not a controlled before/after comparison.
  All six outgoing routing pods became unhealthy in GCP within 11–19 seconds of
  readiness withdrawal and completed their 120-second drain without forced teardown.
  Each deployed or restored build passed all 30 live checks; final doctor passed 32/32.
  Three correlated failures took 4.4–5.1 seconds to reach Node, which wrote responses
  2–5ms later with no queued writes and available HTTP/2 flow-control capacity.
  One used stream 1091 on an established session, so new connection setup alone
  cannot explain the failures. The earliest 500 also preceded readiness withdrawal
  and the traffic-extension update. The five-second default is verified through
  deployment and rollback, but zero-error cutover remains unresolved. Temporary
  diagnostic observers and inspector listeners were removed afterward.
- **Full-topology runs are operator-initiated, not per-commit CI.** The cluster-topology
  suite (layer 2) covers the ext_proc path end to end, but it runs on a local k3d cluster
  when a maintainer launches it—hours, not minutes. Pull requests are gated by the unit,
  type, lint, build, package, and schema checks in CI. Maintainers run the ~35-minute smoke subset
  (`scripts/e2e-smoke.sh`) for release-candidate batches and full runs when the routing or runtime
  boundary changes; neither local suite is a per-commit GitHub check.
- **The dated full-topology receipt had 27 failures** (0.6% of the suite; see the table in
  layer 2). The 2026-08-28 release smoke closed the cache, PPR, prerender, and cached-navigation
  failures it re-ran, including the 60-case partial-fallback matrix. The replica-local fixture
  assertions are documented above. The old table remains a historical receipt until another
  complete 1,082-suite cluster run replaces it.
- **Performance under load remains unverified.** The [local timing smoke](#warm-loopback-latency) measures serial requests. Throughput and saturation remain open.
- **The generic provider is younger** than the GKE one and has correspondingly less real-world exposure, though it passes the same unit suite and its live verification covered the full request path.
- **Portable rollout continuity is data-plane tested, not yet cluster-rollout verified.** A
  Docker-gated suite runs real Envoy in front of an old/new pool selector. It differentially
  verifies disabled total route timeouts, an old-build finite stream completing through cutover,
  SSE ending cleanly and resuming from `Last-Event-ID` on the new build, and WebSocket `1001`
  followed by a new-build reconnect. It does not replace a live Kubernetes EndpointSlice,
  controller, or involuntary node-loss test.
- **WebSocket Route Handlers are transport-tested, not yet framework-e2e verified.** The pool has
  real-socket coverage for generated `upgradeHandler` dispatch, trusted and local routing,
  cross-pool tunnelling, repeated handshake headers, bounded shutdown, and the portable rollout
  path above. The public
  `NextResponse.upgrade()` API and its upstream e2e fixture are still experimental/unpublished;
  that suite must pass against the exact Next branch before this support is called framework
  verified.

## Reproducing

- Unit suite: `npm test`
- Native Kubernetes chart schemas: `npm run test:schema`
- Upstream Next.js e2e (pool topology): `NEXT_TEST_CONCURRENCY=4 bash scripts/e2e-local.sh "" v16.3.0-canary.97`—expect ~17 minutes
- Upstream Next.js e2e (full cluster topology): `bash scripts/e2e-k3d-bootstrap.sh` once, then `bash scripts/e2e-lanes.sh 6 24`—expect 3–4.5 hours; `bash scripts/e2e-smoke.sh` runs the ~32-suite sensitive subset in ~35 minutes
- ext_proc path locally: `npx adapter-k8s emulate` in `fixtures/main`
- Live suite: `E2E_BASE_URL=https://<host> npm run test:e2e:live` against a deployed release
- Edge tier actually in use: add `E2E_ASSERT_EDGE_DISPATCH=1` to the live suite. It asserts the middleware that produced a response ran in the ext_proc tier — i.e. the pool VERIFIED the per-request dispatch proof rather than failing safe to local re-resolution, which is correct but silent and would otherwise leave the edge tier doing nothing but adding a hop. Requires a deployment built from the current `fixtures/main`

Response compression has a real Envoy transport suite:
`ADAPTER_K8S_CONTAINER_CLI=podman npx vitest run tests/emit/compression.integration.test.ts`.
It defaults to Docker and skips when no runtime is available. The Linux-only suite uses
loopback sockets and host networking, verifies codec negotiation and decoded payloads,
streaming, range exclusions, response metadata and signed dispatch headers.

### Warm loopback latency

From a checkout with dependencies installed, pass the trusted local tarball
under test. To build a fresh one instead, run `npm pack` first.

```sh
mkdir -p reports
node scripts/perf-local.mjs ./next-community-adapter-k8s-0.1.0.tgz > reports/adapter-latency.json
```

The script builds two isolated copies of the main fixture's routes, proxy and
public assets with the same cache-component settings. One runs under
`next start`. The other uses the archive's staged portable pool. Both bind to
ephemeral loopback ports. Each response must pass its status and content checks.
The script also checks the pool's middleware marker for matched success cases.

For each server and path, it discards five warmups and times 40 requests
through the end of the response body. The servers alternate going first.
One request runs at a time with at least 100 ms between requests. The JSON
includes the archive SHA-256, raw milliseconds and nearest-rank p50 and p95.

This measures warm local requests with identity encoding. It excludes TLS,
proxies, shared cache, cold starts and overlapping requests. Host activity and
the small sample size can move the percentiles. Use an isolated load test
before setting capacity or latency targets.

#### Timing smoke on 2026-12-13

The main fixture returned the expected result for all 900 requests across
four paths to the application. The table reports end-to-end median / p95 in
milliseconds for 40 timed requests after five warmups per cell.

| Request            |   next start | Portable pool |     K3s Envoy |     GKE HTTPS |
| ------------------ | -----------: | ------------: | ------------: | ------------: |
| Static text        |  1.82 / 2.87 |   1.92 / 3.10 |   4.59 / 5.32 | 58.62 / 70.48 |
| JSON               |  3.79 / 5.55 |  4.26 / 10.10 |   6.61 / 7.77 | 63.80 / 73.63 |
| Middleware rewrite | 5.02 / 10.99 |   2.61 / 4.55 |   6.20 / 7.29 | 64.84 / 71.57 |
| SSR                | 8.25 / 15.89 |  8.54 / 13.20 | 11.38 / 13.73 | 72.70 / 86.87 |
| Middleware denial  |  2.48 / 6.33 |   2.53 / 4.68 |   3.94 / 4.78 | 54.06 / 60.98 |

The first two columns used the local script at draft `63cee82`. Separate
probes 300 ms apart used the same assertions with an edge marker on matched
successes. K3s used the draft build, kubectl port-forward, the two-replica
Helm setup and Valkey. Envoy counted 225 replies and zero failures. GKE
used the already deployed generation 84 fixture over the public network.
Network distance, deployment builds, caches and background load differ.
These timings cannot isolate routing overhead or predict sustained capacity.

### Browser continuity across builds

```sh
E2E_CONTINUITY_NEXT_VERSION=16.3.4 npm run test:e2e:continuity
```

Add `E2E_CONTINUITY_RETENTION=1` to build both fixtures with retention enabled and run
the four adapter browser checks. This mode creates a signed local retention index and
tests the real forwarding path; it does not run the Kubernetes publication procedure.
Hermetic HTTP tests separately check middleware denial, index tampering, expiry, cookie
preservation, concurrent reads, and no mutation replay after a reset. Cutover tests check
publication order, signatures, and standby capacity against a scripted cluster.

This maintainer command builds and packs the adapter once, installs the pinned Next
version into two temporary copies of `fixtures/main`, and builds them with distinct
content and Server Action IDs. It starts both builds under the pool server and
`next start`, then uses a private headless Chromium profile and a loopback proxy to
switch the serving build while a tab stays open. Both A-to-B promotion and B-to-A
rollback run even if one direction fails. It also checks current-build Server Actions
as a control. No cluster credentials or deployment are needed.

Use Node 24 and a Chromium installation. Set `CHROMIUM_PATH` if the binary is not
`/usr/bin/chromium`. Dependency installation needs registry access. The command fails
when continuity breaks; it is separate from the hermetic unit suite and currently
reports the known failures above. Browser caching is disabled to exercise cold asset
requests. Successful warm-cache behavior is not evidence that old assets remain
available at the origin.

Set `E2E_CONTINUITY_DEPLOYMENT_IDS=1` to give the builds explicit `continuity-A` and
`continuity-B` deployment IDs. Set `E2E_CONTINUITY_KEEP=1` to retain temporary build
artifacts and logs; the command prints their location. To compare existing local HTTP
origins built with `NEXT_PUBLIC_CONTINUITY_VERSION=A` and `B`, run only the test:

```sh
E2E_CONTINUITY_A=http://127.0.0.1:3001 E2E_CONTINUITY_B=http://127.0.0.1:3002 \
  npx vitest run --config vitest.e2e-live.config.ts tests/e2e/live/continuity.test.ts
```

## See also

- [Reviewed failures](./reviewed-failures.md) — testing two inverted encoded-slash assertions separately
- [Targets](./targets.md) — the topologies these layers verify
- [Lifecycle](./lifecycle.md) — the cutover and rollback mechanics under test
- [CI/CD](./ci-cd.md) — running deploys from your own pipeline
