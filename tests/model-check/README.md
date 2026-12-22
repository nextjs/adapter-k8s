# TLA-ts state models

Bounded state-machine models verified exhaustively with `tla@0.0.22` (TLC2 in TypeScript):

- `cutover.tla.ts` — two-Service promotion with competing builds B and C, readiness gates, interrupted attempts, selector CAS, and state-commit retry (`src/cutover/run.ts`, `src/cutover/traffic.ts`).
- `cutover-lifecycle.tla.ts` — full blue/green cutover + rollback lifecycle with two-Service partial-switch recovery, in-place routing-edge updates, outgoing HPA deletion before scale-to-0, displaced-build GC, N21 local/cluster state split reconciliation, GitOps `failedPromotions` poison pill, and rollback-target Deployment fencing (`src/cutover/run.ts`, `src/cutover/traffic.ts`, `src/cutover/edge.ts`, `src/cutover/gc.ts`, `src/cli/state.ts`, `src/cutover/job-main.ts`).
- `edge-recovery.tla.ts` — routing-edge recovery under competing mutations, Deployment UID/RV/generation fencing, fail-closed snapshot lookup vs. absence, ambiguous PATCH readback, and rollout verification (`src/cutover/edge.ts`, `src/cutover/routing-history.ts`).
- `gke-neg-warmup.tla.ts` — GKE NEG backend warm-up and interrupted overlap with Service UID/RV-fenced staging PATCHes, delayed PATCH commit vs. label cleanup, NEG health stability, and `--resume-warmup` recovery (`src/cutover/service-selector.ts`, `src/cutover/gke-backends.ts`).
- `managed-cache.tla.ts` — managed Memorystore cache lifecycle across two deploy hosts, re-init preservation, fail-closed describe checks, UID/RV-preconditioned claim ConfigMap cleanup, and destroy retries (`src/cli/cache-identity.ts`, `src/cli/provision-cache.ts`, `src/cli/managed-cache-cleanup.ts`, `src/cli/init.ts`).
- `managed-cache-snapshot.tla.ts` — recovery when the old cache and claim are absent, with a concurrent same-coordinate claim after the provider observes absence (`src/cli/managed-cache-cleanup.ts`).
- `pool-drain.tla.ts` — pool-server graceful drain and protocol-aware terminal accounting across finite HTTP, SSE, upgrading/local WebSockets, and cross-pool WebSocket tunnels tracked by `ClientBoundFrameCursor` (`src/pool-server/server.ts`, `src/pool-server/websocket-frame-cursor.ts`).
- `retention-expiry.tla.ts` — build-retention lifecycle across post-cutover cleanup, concurrent rollback, and the independent `retention-cleanup` CronJob, checking monotonic `(generation, phase)` Role fencing and `/scale` `resourceVersion` CAS (`src/retention-expiry.ts`, `src/cutover/retention-expiry.ts`, `src/cutover/run.ts`, `src/cli/rollback.ts`).
- `valkey-coherence.tla.ts` — multi-replica Valkey shared-cache coherence across skewed/backward-stepping clocks, `TAG_MANIFEST_CLOCK_FIELD` high-water monotonicity, `tagEpoch` write fencing, hard vs. SWR-profiled tag invalidations, and Replica 2's local staging front (`src/pool-server/valkey-cache/tag-manifest.ts`, `use-cache-handler.ts`, `incremental-cache-handler.ts`).

Run all models with Node 24 or newer:

```sh
npm run test:model
```

Or run a single model directly:

```sh
npx --yes --package tla@0.0.22 tla -noGenerateSpecTE tests/model-check/cutover.tla.ts
```

These models exhaustively check protocol ordering and concurrency invariants; they do not execute Kubernetes or Valkey I/O or prove implementation equivalence. Keep the mocked unit, property, and integration tests alongside them for exact error handling and wire behavior. Node 20 cannot run `tla@0.0.22`.

## Replay counterexamples against the implementation

Run `npm run test:model:replay` to generate one failing schedule per model in
disposable copies and replay them through Vitest. To replay a supported TLC log
directly, run `npm run test:model:replay -- /path/to/trace.log`. The
[replay guide](../verification/model-mutations/README.md) describes the
supported invariants and which effects run through the CLI, pool server and cache handler.

Additional overlap models cover same-coordinate cache claim reuse and interrupted
provider writes (claim-reuse), delayed HPA deletion during rollback (rollback-hpa),
retry adoption followed by delayed selector undo and routing recovery (selector-undo),
and new Secret installation after a GC reference snapshot (gc-secret).

These models split API reads and writes that the larger lifecycle model groups
into one action. The cache model requires operator-confirmed resolution after an
ambiguous cloud write. It does not establish liveness or safety with older CLIs
that do not participate in the operation lock.


The retention-read model splits file capture, projection publication, cache-drain
time, standby retirement, and read completion. It checks that a stalled read cannot
authorize a retired peer after the start-anchored TTL. Its generated counterexample
is replayed by retention-slow-read.test.ts.
