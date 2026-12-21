# Verification

This package is unpublished and experimental. The matrix below scopes every support claim to the specific versions and topologies actually exercised.

## Verification summary

| Status           | Profile / capability                           | Latest evidence                                                                                                                                                                                                   | Scope and boundary                                                                                                                                                                                                                                                            |
| ---------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Passing          | Unit, schema, audit, build, and packed package | `npm run release:check` (unit suite, Helm 3.18.6 + kubeconform 0.7.0 against Kubernetes 1.33 schemas, packed tarball install)                                                                                     | External CRDs (`Gateway`, `HTTPRoute`, Envoy/GKE CRDs) are skipped in schema checks; Docker tests skip without Docker.                                                                                                                                                        |
| Passing          | Next.js 16.3 canary pool runtime               | Upstream `v16.3.0-canary.97`: 3,441 passed / 0 failed across 1,082 suites (pool-local); 2026-08-28 two-replica k3d cache/PPR smoke passed                                                                         | Pool-local run excludes load balancer/CDN; full cluster run had historical failures closed in the smoke subset.                                                                                                                                                               |
| Passing          | Next.js 16.5.1 upstream e2e suite (K3s & GKE)  | Multi-replica K3s (Dec 21): **4,802 passed / 0 failed** across 1,273 files (`1,001` verified deployments, `2h07m`); GKE Standard on `diode-scratch` (Dec 21): **4,801 / 4,802** combined on-demand (`~$2.30/run`) | Raw skip rate is 56.4% (`~6,160` upstream Next.js `dev`/`start` skips); adapter-owned skip rate is **0.93%** (`45` cases + `7` files; **0** unimplemented-feature skips after closing `cache-components-allow-otel-spans`). See [reviewed-failures.md](reviewed-failures.md). |
| Passing          | Live GKE Autopilot (Next.js 16.5.1)            | 2026-12-13 on GKE `1.35.8-gke.1796003`: 30/30 flagship HTTPS checks across deploy -> rollback -> roll-forward with edge dispatch                                                                                  | Reused existing cluster/CDN/Memorystore; intermittent `ext_proc` 500/504 during cutover remains unresolved.                                                                                                                                                                   |
| Passing          | Live Envoy Gateway on K3s and Scaleway         | K3s v1.37.3 + Envoy Gateway 1.8.3 (Next 16.5.1, multi-node CLI lifecycle + fault injection); Scaleway K8s 1.36.1 arm64 + Cilium + EG 1.5.4                                                                        | Does not imply other Gateway API controllers support `ext_proc`.                                                                                                                                                                                                              |
| Passing          | Portable Gateway API (`portableRouting()`)     | K3s v1.37.3 deploy -> rollback -> roll-forward with Gateway API + TLS (322/322 HTTP/2 requests, 1 pool execution each)                                                                                            | `ingress-nginx` Ingress objects are schema-tested; its live controller matrix is untested.                                                                                                                                                                                    |
| Transport-tested | Experimental WebSocket `upgradeHandler`        | Real-socket unit and Docker-gated Envoy rollout tests                                                                                                                                                             | No stable Next.js public API or upstream framework e2e fixture yet.                                                                                                                                                                                                           |
| Partial          | Latency and load behavior                      | [Warm loopback timing smoke](#warm-loopback-latency) (serial requests only)                                                                                                                                       | No sustained load, saturation, or capacity benchmarks.                                                                                                                                                                                                                        |
| Deferred         | AWS/EKS targets and external proxy origins     | Provider-neutral target interfaces exist                                                                                                                                                                          | No AWS provisioning or non-Service `RoutingOrigin` proxy is implemented.                                                                                                                                                                                                      |

**Node.js and Kubernetes floors:** Node 20.16 is the build/CLI floor (`process.getBuiltinModule`); Node 24 is the pool/routing runtime floor (inline regex modifier groups in generated manifests), pinned in emitted images and required for local `emulate`. Kubernetes 1.33 is the chart schema validation floor, not a security-support recommendation—run a supported Kubernetes minor in production.

## Next.js 16.5.1 verification

### Upstream e2e suite (2026-12-13)

Both runs executed the same 1,279 test files against Next.js `v16.5.1` (`22ab0798`) with 4 workers:

| Topology                              | Passed | Failed | Pending | Failed files | Retries |
| ------------------------------------- | -----: | -----: | ------: | -----------: | ------: |
| Pool-local                            |  4,779 |     71 |   6,169 |           28 |       2 |
| [Helm on K3s](#upstream-suite-on-k3s) |  4,460 |    390 |   6,169 |           85 |       0 |

- **Overlap:** 61 failing assertions failed in both topologies; 10 failed only locally, and 329 failed only on K3s.
- **Pool-local signals:** Includes 23 middleware OpenTelemetry tracing mismatches (Next only creates a synthetic `Next.request` root span when no host span is active; the pool can already have an active span), 10 assertions blocked by deployment failures, 6 unexpected passes of expected-failure tests, and 5 compression checks (pool-local omits the Envoy compression sidecar; all 5 compression checks passed behind Envoy on K3s).
- **K3s signals:** Includes 147 failures from fixtures that failed to deploy (91 Envoy listener startup, 33 pod readiness timeouts) and 38 tests requiring the runtime log streaming API. All 22 cached-navigation checks passed, and 986 traffic checks succeeded across deployments.

### Multi-replica K3s and GKE Standard baselines (2026-12-21)

After landing the Valkey cross-replica `use cache`, `route-cache` staging, `build-seed-index` segment-data/content-type, and durable `onCacheEntryV2` PPR persistence fixes:

| Topology (`v16.5.1`, `workers=4`, `retries=2`)                        | Duration |      Passed |  Failed | Deploy-eligible skips (adapter) | Upstream skips (`dev`/`start`) |
| --------------------------------------------------------------------- | -------: | ----------: | ------: | ------------------------------: | -----------------------------: |
| Multi-replica Helm on K3s (`k3s-lab` LAN)                             |  `2h07m` |   **4,802** |   **0** |    45 cases + 7 files _(0.93%)_ |           ~6,160 _(56.0% raw)_ |
| Multi-replica Helm on GKE Standard (`diode-scratch`, `us-central1-a`) |  `3h30m` | **4,801**\* | **1**\* |    45 cases + 7 files _(0.93%)_ |           ~6,160 _(56.0% raw)_ |

\*The full `3h30m` GKE Spot sweep (`2 x e2-standard-8`) hit a single Spot preemption at hour 3:15 (`42/44` failures from Konnectivity `No agent available`); switching the default pool to on-demand (`e2e-workers`, `~$2.30/run`) and re-verifying all 9 affected suites passed `8/9` (`102/103` assertions, `0` deployment/preemption errors), leaving `1` WAN 60s browser timeout in `parallel-routes-and-interception` (`trailingSlash: false`, passes in `2.4s` on K3s LAN). Additionally, `cache-components-allow-otel-spans` was subsequently closed via durable `onCacheEntryV2` Valkey persistence, un-skipped from `test/deploy-tests-manifest.adapter-k8s.json`, and verified `4/4` at retry 0 in both pool-local and multi-replica K3s alongside all `ensure-static` suites (`58/58`). See [reviewed-failures.md](reviewed-failures.md#complete-adapter-manifest-skip-audit) for the full per-entry audit and owning unit tests.

### K3s follow-up (2026-12-16, historical)

At `8c16453`, the four-worker run resumed after interruption and collected all 1,279 files without retries. Across those files, 4,369 tests passed, 481 failed in 88 files, and 6,169 were pending. Deployment errors affected 230 failures. Of 138 newly failing tests compared with December 13, 131 passed on a separate two-worker rerun.

After the cache and harness fixes, a targeted rerun of five files at `4b7b5e0` recorded 75 passes, 70 failures (down from 117), and 17 pending tests. A further trace rerun with the same adapter artifact could read all logs, but 22 middleware trace assertions still failed. These targeted results do not establish a new full-suite baseline.

### Local parity

**Local `next start` parity checks (2026-12-12):** All five repo fixtures built and compared against `next start` on Node 24 + Next.js 16.5.1 (localized rewrites, Pages data requests, encoded catch-all params, Edge rewrites, middleware, POST bodies, RSC navigation). Two known differences remain:

- An RSC request missing its `_rsc` query parameter returns an uncacheable response from the adapter instead of Next's redirect (normal `?_rsc` requests match).
- App Route handlers receive repeated destination query values from rewrites rather than only the original request query.

### Live GKE fixture runs (2026-12-13)

- **Flagship release lifecycle (GKE Autopilot `1.35.8-gke.1796003`):** Deployed Next.js 16.5.1 through managed Gateway, GKE traffic extension, Cloud CDN, and Memorystore, then ran rollback and roll-forward. All 30/30 flagship HTTPS tests passed at every checkpoint with `E2E_ASSERT_EDGE_DISPATCH=1`, alongside 996/996 continuous HTTPS rewrite probes and matching local/cluster deploy state.
- **Additional live runtime suites:** Ephemeral GKE pods behind local Envoy and Valkey passed Pages (`5/5`), Edge (`5/5`), i18n rewrite (`2/2`), and Chromium interception (`1/1`).
- **GKE rollback fault and interruption drills:**
  - Evicting an incoming pod during GKE NEG warm-up caused rollback to abort, restore the routing tier and original selector, clear temporary labels and the warmup annotation, and preserve deploy state; subsequent retry and roll-forward passed 30/30 and 1,169/1,169 continuous probes.
  - Sending `SIGKILL` during NEG warm-up left both builds serving safely; both manual conditional restoration and `rollback --resume-warmup <label>` recovered cleanly and passed 30/30 checks on retry and roll-forward (replaying a stale warmup label failed closed).

### Multi-node K3s lifecycle and fault injection (2026-12-13)

Exercised on K3s `v1.37.3` with Envoy Gateway `1.8.3` and Next.js `16.5.1` across two nodes using Kaniko-built digest-pinned images:

- **Native routing (`envoyNativeRouting()`):** Blue -> green -> blue lifecycle verified state generations, selectors, running digests, and 0 outgoing replicas after cutover. With automatic build-mismatch deferral enabled, 1,162/1,162 HTTP/2 requests passed (553 edge-only, 609 pool-only, 0 duplicate executions). (Prior to build-mismatch deferral, rollout overlap observed cross-tier duplicate middleware executions, which is why middleware side effects must stay idempotent.)
- **Portable routing (`portableRouting()`):** Blue -> green -> blue passed 322/322 HTTP/2 requests with exactly one pool execution each and no routing Deployment or Envoy policies.
- **Cutover fault injection:** Four fault modes (`stall-pool`, `stall-routing` missing digest, `stall-partial` single ready routing replica, and `stall-secondary` two-pool readiness stall) all blocked promotion before moving any active Service selector, preserved blue state and digests, and succeeded on retry and rollback with zero revision mismatches.

## Test layers and what each covers

### 1. Unit, Go transport, and chart schema suites

- **Unit tests (`npm test`):** Covers adapter hooks, pool server, routing service, CLI, and Helm template rendering.
- **Middle-cache Go tests (`npm run test:middle-cache`):** Runs Go race-detector tests (Go >= 1.26) covering middleware authorization on warm/conditional hits, per-request headers/cookies, eviction caps, path containment, streaming, and WebSocket forwarding.
- **Compression integration (`tests/emit/compression.integration.test.ts`):** Linux Docker/Podman suite against real Envoy verifying Brotli/Zstd/gzip negotiation, streaming flushes, range/small-body exclusions, and signed dispatch headers.
- **Schema gate (`npm run test:schema`):** Renders portable Ingress, generic Envoy, and GKE charts with pinned Helm 3.18.6 and validates native Kubernetes objects in strict mode with kubeconform 0.7.0 against Kubernetes 1.33 schemas (skipping only external CRDs: `Gateway`, `HTTPRoute`, `ClientTrafficPolicy`, `EnvoyExtensionPolicy`, `HealthCheckPolicy`, `GCPHTTPFilter`).

_Blind spots:_ Cannot observe live CRD controllers, load balancers, CNI policy enforcement, or CDN behavior.

### 2. Upstream Next.js e2e suite (16.3.x baseline and 16.5.1)

- **Pool-local topology (`npm run test:e2e`):** Tests handler invocation via `import()` directly against the pool server. On `v16.3.0-canary.97` (2026-08-27): 3,441 passed / 0 failed across 1,082 suites.
- **Full cluster topology (`k3d` / `k3s`):** Runs the suite behind Envoy Gateway -> `ext_proc` routing service -> two pool replicas + Valkey. The 2026-08-28 two-replica k3s smoke (`v16.3.0-canary.97`, Envoy Gateway 1.5.4) passed `cache-components-prerender-matrix` (60/60), `partial-fallback-shell-upgrade`, `resume-data-cache` (5/5), `non-ascii-cache-tags` (6/6), `prerender` (63/63), `cached-navigations` (14/14), and `vary-params-base-dynamic` (15/15) at retry 0. Three replica-local upstream tests that rely on module-global state across retries are excluded in `test/deploy-tests-manifest.adapter-k8s.json` (all three pass under single-process `next start`).

### 3. Local emulation (`adapter-k8s emulate`)

Runs Envoy -> routing service -> pool server on one machine to isolate application/middleware behavior from cluster issues. Does not exercise real load balancers, GCP CEL matching, Cloud CDN, or NetworkPolicy enforcement.

### 4. Live cluster verification

Covers end-to-end properties no local test can observe:

- **NetworkPolicy enforcement:** Verified on k3s (`ECONNREFUSED`) and Scaleway/Cilium (timeout) that a pool pod cannot connect to `routing-service:8443`.
- **Fail-closed middleware:** Scaling the routing service to zero returns `500` rather than bypassing middleware.
- **Cross-architecture builds & runtimes:** Scaleway ARM64 deploys verified `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64` from an x86 host; `docker`, `podman`, and `nerdctl` were each validated against live GKE deploys (which surfaced Podman's manifest rewrite on push and motivated registry-first digest lookup).
- **End-to-end semantics verified live:** Edge middleware via GKE traffic extension and `EnvoyExtensionPolicy`; cross-replica `use cache`, `revalidateTag`, and `revalidatePath` (including PPR shells and ISR); PPR shell + pool-native resume behind Cloud CDN; per-build CDN tag purge on cutover; blue/green cutover and symmetric rollback; and opt-in previous-build retention + automated CronJob expiry on live GKE.

## Known coverage gaps

- **Intermittent GKE `ext_proc` 500/504 errors during cutover remain unresolved:** Live GKE tests with continuous traffic (September 2026, >100k requests across deploys and rollbacks) confirmed routing readiness withdrawal marks GKE endpoints unhealthy in 11–20s and drains cleanly at 120s, and raised the default GKE callout deadline to 5s (around a 4s handler budget). However, sporadic `UNAVAILABLE` (500) and `DEADLINE_EXCEEDED` (504) errors still occurred (~8 in 106k requests, including requests that took 4.4–5.1s to reach Node before Node replied in 2–5ms, and some occurring outside pod shutdown). Zero-error GKE cutover is not yet proven.
- **Next.js 16.5.1 upstream e2e skip accounting:** Multi-replica K3s is at **0 failures** (`4,802 / 4,802`), and on-demand GKE Standard is at **4,801 / 4,802** (1 WAN browser timeout). Raw pending count (`~6,205 / 11,008`) is ~99.3% upstream Next.js `dev`/`start`-only skips; our adapter overlays exclude `45` cases + `7` files (all intentional invariants, stricter-than-Vercel parity, multi-replica HA, or `port-forward` loopback limits — audited in [reviewed-failures.md](reviewed-failures.md#complete-adapter-manifest-skip-audit)).
- **Full-topology e2e runs are manual, not per-commit CI:** PRs run unit, type, lint, build, package, and schema checks; cluster e2e suites are maintainer-run.
- **Open-tab continuity requires opt-in retention:** Without `retention: { enabled: true }`, already-open browser tabs hit `404` (`ChunkLoadError` / `UnrecognizedActionError`) for unrequested lazy chunks and stale Server Action IDs across cutover (matching `next start`). Enabling retention passes local Chromium continuity checks in both directions and was verified live on GKE for a single pool.
- **Portable rollout continuity is data-plane tested:** A Docker-gated Envoy test verifies disabled route timeouts, finite stream completion, clean SSE EOF + `Last-Event-ID` resume, and WebSocket `1001` reconnect across cutover, but does not replace live Kubernetes EndpointSlice or involuntary node-loss tests.
- **WebSocket Route Handlers are transport-tested only:** Upstream `NextResponse.upgrade()` and its framework e2e suite are still unpublished.
- **No load or saturation benchmarks:** Only serial warm-loopback latency has been measured (below).

## Reproducing checks

### Core suites

```bash
npm test
npm run test:schema
npm run test:middle-cache
npm run release:check
```

- Pool-local upstream Next.js e2e (~17 min): `NEXT_TEST_CONCURRENCY=4 bash scripts/e2e-local.sh "" v16.3.0-canary.97`
- Pool-local Next.js 16.5.1 runtime-log/tracing subset: `NEXT_TEST_RETRIES=0 npm run test:e2e -- '(otel-span-end|on-request-error-render-scope|otel-middleware-trace)' v16.5.1`
- Full k3d cluster upstream e2e (~3–4.5 hours): `bash scripts/e2e-k3d-bootstrap.sh`, then `bash scripts/e2e-lanes.sh 6 24` (or `bash scripts/e2e-smoke.sh` for the ~35-minute subset)
- Local `ext_proc` path: `npx adapter-k8s emulate` in `fixtures/main`
- Live GKE suite: `E2E_BASE_URL=https://<host> E2E_ASSERT_EDGE_DISPATCH=1 npm run test:e2e:live`
- Envoy compression transport suite (Linux + Docker/Podman): `ADAPTER_K8S_CONTAINER_CLI=podman npx vitest run tests/emit/compression.integration.test.ts`

### K3s lab harnesses

Single-pod and multi-pod Helm checks (replace `k3s-lab` with your disposable cluster context; requires Node 24, `kubectl`, `tar`, `curl`, plus Helm 3, OpenSSL, and Gateway API v1 CRDs for `helm`):

```bash
npm run test:e2e:k3s -- k3s-lab rewrite
npm run test:e2e:k3s -- k3s-lab compression
npm run test:e2e:k3s -- k3s-lab revalidation   # diagnostic; currently exits nonzero (matches next start)
npm run test:e2e:k3s -- k3s-lab helm
```

#### Upstream suite on K3s

Requires a separate prepared Next.js `v16.5.1` checkout (do not share the checkout used by `e2e-local.sh`) and a lab cluster with Helm, Gateway API, and Envoy Gateway CRDs:

```bash
export NEXTJS_DIR=/absolute/path/to/private/next.js
export ADAPTER_K8S_PREBUILT_TARBALL=/absolute/path/to/adapter.tgz
npm run test:e2e:k3s:suite -- k3s-lab 'test/e2e/compression/compression.test.ts' 1
npm run test:e2e:k3s:suite -- k3s-lab --full 4
```

Results and checksums are written under `reports/k3s-suite-*`. Check both the wrapper exit code and Jest totals; if forcibly killed, clean up namespaces labeled with the printed run ID.

#### Upstream suite on GKE Standard

Runs the same isolated multi-replica Helm + Envoy + Valkey suite harness against a zonal GKE Standard cluster with a `$0`-idle on-demand worker pool (`0 -> 2 x e2-standard-8 -> 0`, or opt-in Spot via `--spot`) and an isolated temporary `KUBECONFIG`:

```bash
# 1. One-time bootstrap (creates a 0-node Dataplane V2 + Gateway API standard cluster
#    labeled adapter-k8s-e2e=true and a 0-node on-demand worker pool e2e-workers)
npm run test:e2e:gke:suite -- bootstrap --project <gcp-project> --zone us-central1-a

# 2. Run a targeted suite or the full 1,273-suite sweep (scales 0 -> 2 -> 0 automatically)
npm run test:e2e:gke:suite -- run --project <gcp-project> --zone us-central1-a \
  --pattern 'test/e2e/compression/compression.test.ts' --workers 1
npm run test:e2e:gke:suite -- run --project <gcp-project> --zone us-central1-a \
  --pattern --full --workers 4 --retries 2

# Optional: shard --full across CI matrix jobs (--group i/n + --skip-scale),
# preview commands without cloud changes (--dry-run), or use a throwaway cluster (--ephemeral)
npm run test:e2e:gke:suite -- run --project <gcp-project> --pattern --full --group 1/4 --skip-scale
npm run test:e2e:gke:suite -- run --project <gcp-project> --dry-run
npm run test:e2e:gke:suite -- run --project <gcp-project> --ephemeral --pattern --full

# Tear down the bootstrapped cluster when no longer needed
npm run test:e2e:gke:suite -- destroy --project <gcp-project> --zone us-central1-a
```

`run` and `destroy` refuse any cluster that does not carry the `adapter-k8s-e2e=true` GCP resource label, sweep all `adapter-k8s.dev/suite=<run>` namespaces on exit, scale the node pool back to `0` (or delete the ephemeral cluster), and remove the temporary kubeconfig and auth-plugin token cache before writing evidence under `reports/gke-suite-*`. All flags also accept environment variables (`GCP_PROJECT`, `GCP_ZONE`, `GKE_CLUSTER`, `GKE_NODE_POOL`, `NEXTJS_REF`, `SUITE_PATTERN`, `TEST_GROUP`, `GKE_SKIP_SCALE`, `NEXT_TEST_CONCURRENCY`, `NEXT_TEST_RETRIES`) for non-interactive CI runs.

#### Live Envoy Gateway and multi-node CLI lifecycle on K3s

Install Envoy Gateway `1.8.3` into a dedicated lab namespace (`adapter-eg-system`) on a cluster with Gateway API v1.7 CRDs:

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

Then run the multi-node lifecycle or fault-injection harnesses (requires `kubectl`, `helm`, `crane`, `openssl`, `tar`, HTTP/2 `curl`, and >= 2 schedulable Linux/amd64 nodes):

```bash
npm run build
npm run test:e2e:k3s:lifecycle -- k3s-lab
npm run test:e2e:k3s:lifecycle -- k3s-lab portable
npm run test:e2e:k3s:lifecycle -- k3s-lab cache
npm run test:e2e:k3s:lifecycle -- k3s-lab cache-standby
npm run test:e2e:k3s:lifecycle -- k3s-lab stall-pool
npm run test:e2e:k3s:lifecycle -- k3s-lab stall-routing
npm run test:e2e:k3s:lifecycle -- k3s-lab stall-partial
npm run test:e2e:k3s:lifecycle -- k3s-lab stall-secondary
```

To inspect Gateway and Envoy policy status manually for a test release:

```bash
kubectl --context=k3s-lab -n "$ns" get gateway,httproute,envoyextensionpolicy,clienttrafficpolicy -o json |
  node scripts/k3s/check-gateway.mjs "$release"
```

### Browser continuity across builds

Tests open-tab navigation, cold lazy chunks, and Server Actions across local A->B promotion and B->A rollback using headless Chromium (requires Node 24 and Chromium; set `CHROMIUM_PATH` if not `/usr/bin/chromium`):

```bash
E2E_CONTINUITY_NEXT_VERSION=16.5.1 npm run test:e2e:continuity
# With previous-build retention enabled:
E2E_CONTINUITY_NEXT_VERSION=16.5.1 E2E_CONTINUITY_RETENTION=1 npm run test:e2e:continuity
```

Optional env vars: `E2E_CONTINUITY_DEPLOYMENT_IDS=1` (explicit deployment IDs), `E2E_CONTINUITY_KEEP=1` (retain temporary artifacts), or `E2E_CONTINUITY_A` / `E2E_CONTINUITY_B` to compare two already-running origins directly with `npx vitest run --config vitest.e2e-live.config.ts tests/e2e/live/continuity.test.ts`.

### Warm loopback latency

Run `scripts/perf-local.mjs` against a packed tarball (`npm pack`) to compare warm serial requests (`next start` vs. portable pool, 5 warmups + 40 timed identity-encoded requests spaced 100ms apart):

```bash
mkdir -p reports
node scripts/perf-local.mjs ./next-community-adapter-k8s-0.1.0.tgz > reports/adapter-latency.json
```

Sample smoke from 2026-12-13 (end-to-end p50 / p95 in ms; 40 serial requests per cell):

| Request            |   next start | Portable pool |     K3s Envoy |     GKE HTTPS |
| ------------------ | -----------: | ------------: | ------------: | ------------: |
| Static text        |  1.82 / 2.87 |   1.92 / 3.10 |   4.59 / 5.32 | 58.62 / 70.48 |
| JSON               |  3.79 / 5.55 |  4.26 / 10.10 |   6.61 / 7.77 | 63.80 / 73.63 |
| Middleware rewrite | 5.02 / 10.99 |   2.61 / 4.55 |   6.20 / 7.29 | 64.84 / 71.57 |
| SSR                | 8.25 / 15.89 |  8.54 / 13.20 | 11.38 / 13.73 | 72.70 / 86.87 |
| Middleware denial  |  2.48 / 6.33 |   2.53 / 4.68 |   3.94 / 4.78 | 54.06 / 60.98 |

K3s used `kubectl port-forward` to a two-replica Helm setup with Valkey; GKE ran over the public network. These figures exclude concurrency, cold starts, TLS overhead on local columns, and sustained load—do not use them for capacity sizing.

## See also

- [Reviewed failures](./reviewed-failures.md) — testing seven inverted upstream assertions separately
- [Targets](./targets.md) — topologies under test
- [Lifecycle](./lifecycle.md) — cutover and rollback mechanics
- [CI/CD](./ci-cd.md) — running deployments outside the CLI
