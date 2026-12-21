# Reviewing inverted deploy tests

Next.js 16.5.1 inverts seven assertions in four fixtures for adapter deployments.
Jest reports a passing test body as a failure and an assertion failure as a pass.
The canonical adapter suite excludes these cases by name. This optional pool-local run measures
them separately and leaves the canonical suite and its totals unchanged.

| Fixture                                                                                                                                                                                 | Reviewed behavior                                          | Reviewed cases | Total assertions | Deployments |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------: | ---------------: | ----------: |
| [prerender-encoding](https://github.com/vercel/next.js/blob/v16.5.1/test/e2e/app-dir/prerender-encoding/prerender-encoding.test.ts#L35)                                                 | Encoded slash on exact and fallback paths                  |              2 |                5 |           1 |
| [metadata-streaming-parallel-routes](https://github.com/vercel/next.js/blob/v16.5.1/test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts#L42) | Server bundle with parallel route metadata off and on      |              2 |               16 |           2 |
| [rsc-contract](https://github.com/vercel/next.js/blob/v16.5.1/test/e2e/routing-server/router/rsc-contract/rsc-contract.test.ts#L122)                                                    | Proxy on image optimization with RSC validation on and off |              2 |               22 |           2 |
| [expire-time](https://github.com/vercel/next.js/blob/v16.5.1/test/e2e/app-dir/expire-time/expire-time.test.ts#L21)                                                                      | Blocking revalidation once the entry expires               |              1 |                1 |           1 |

## Run the pilot

Use Node 24, pnpm, Bash, `flock`, `tar` and `sha256sum`. Ensure Node and pnpm resolve on PATH from temporary fixture directories as well as the project root. Start with a **private copy** of a
checkout prepared by `scripts/e2e-local.sh` for `v16.5.1` and an already packed adapter.
The checkout and the harness preparation stamp must both identify Next commit
`22ab07987c4de8e903097dd651c3a8ee99816a2a`. The script rejects the default local
and K3s checkout paths. Keep the private copy idle while the lane runs.

```sh
NEXTJS_DIR=/absolute/path/to/private-next \
ADAPTER_K8S_PREBUILT_TARBALL=/absolute/path/to/adapter.tgz \
bash scripts/e2e-reviewed.sh all
```

Use a fixture name from the table instead of `all` to run one suite. Omitting the
argument selects `prerender-encoding`. The full lane runs each fixture in sequence
and collects evidence for the remaining fixtures even if one fails. Any failed
fixture makes the overall command fail.

The script extracts each committed fixture into a unique temporary directory in the
private checkout and verifies its source digest. It removes only the reviewed
`@gate` comments or selects ordinary `it` for the `expire-time` alias. The
original fixture stays untouched. The existing local runner uses one worker, zero
runner retries and the frozen tarball. All 44 named assertions must pass exactly
once across the four suites. The runner must exit successfully and every deployment
and cleanup must report success. The metadata tests need local access to the emitted
server bundle. The expiry test includes a ten-second wait.

On 2026-12-21, the pinned pool-local run passed all 44 assertions across six
deployments. This includes seven assertions whose original gate or alias inverts
the result under deploy mode. The four fixture verdicts and runner logs are in
the ignored `reports/reviewed-*` evidence directories.

Keep the printed `reports/reviewed-*` directory private. It contains the input
digests, run plan, tarball, hook receipts, logs, Jest result and runner exit code
when available. Only a successful lane writes a verdict. A pass covers local
routing. Kubernetes and gateway behavior need independent evidence.

## Inspect an older unmodified Jest report

```sh
node scripts/e2e-reviewed.mjs inspect /path/to/prerender-encoding.test.ts.results.json
```

This diagnostic covers only `prerender-encoding`. It requires both exact Jest inversion errors, three ordinary passes
and consistent suite totals. Missing or pending cases, retries, unrelated failures
and ordinary passes for the inverted cases fail inspection. The JSON alone cannot
verify the checkout, runner exit code or deployment. Never use inspection to
override a failed run. Review the fixture, version pins and Jest error shape
together before extending the pilot to another Next release.

## Complete adapter manifest skip audit

Across Next.js `v16.5.1`'s `test/e2e` tree (`1,280` files; `11,008` assertions across the `1,273` files run in multi-replica K3s/GKE mode), `~6,160` assertions (`~99.3%` of all pending assertions) are skipped upstream by Next.js itself (`next dev` / `next start`-only guards and `test/deploy-tests-manifest.json`).

Our adapter adds **zero** unimplemented-feature skips — the final genuine adapter gap (`cache-components-allow-otel-spans` durable cross-replica persistence of shell-less `fallback: null` PPR entries via `onCacheEntryV2`) was closed and removed from the manifest. Every remaining adapter overlay entry (`35` cases + `7` whole-file excludes in `test/deploy-tests-manifest.adapter-k8s.json`, `10` cases in `test/deploy-tests-manifest.adapter-k8s.k3s.json`, and `4` pool-local-only cases in `test/deploy-tests-manifest.adapter-k8s.pool-local.json`) is enforced by `tests/e2e-skip-invariants.test.ts` to carry a durable rationale and is cross-covered below.

### Shared overlay (`test/deploy-tests-manifest.adapter-k8s.json` — 35 cases, 7 files)

| Category                                                                |            Count | Upstream suites                                                                                                                                                                                         | Why excluded                                                                                                                                                      | Owning adapter test(s)                                                                                                             |
| ----------------------------------------------------------------------- | ---------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Inverted `@gate` / `.failing` tests (adapter passes where Vercel fails) |          7 cases | `prerender-encoding` (2), `metadata-streaming-parallel-routes` (2), `rsc-contract` (2), `expire-time` (1)                                                                                               | Next.js expects failure under deploy mode; adapter passes and triggers Jest `.failing` error                                                                      | `scripts/e2e-reviewed.sh`, `tests/e2e-skip-invariants.test.ts`, `tests/routing.properties.test.ts`                                 |
| Stricter / `next start`-parity behavior vs Vercel CDN quirks            |          5 cases | `avif-svg-signature-confusion` (2), `revalidation-sync-io` (2), `incremental-cache-path-traversal` (1)                                                                                                  | Adapter matches `next start` (400 on `<!--ftypavif--><svg>`, 500 on failed blocking revalidation, single-segment `%2F` preservation) instead of Vercel CDN quirks | `tests/pool-server/index.image.test.ts`, `tests/e2e-skip-invariants.test.ts`, `tests/pool-server/dispatch-http.properties.test.ts` |
| Upstream `process.env.VERCEL` / `conditions.vercel` test gates          |          2 cases | `non-ascii-cache-item-name` (1), `metadata-streaming-cache-components-wildcard-bots` (1)                                                                                                                | Upstream fixture/test checks Vercel-specific env/condition instead of `isNextDeploy` / `conditions.adapter`                                                       | `tests/pool-server/valkey-cache/incremental-cache-handler.test.ts`, `tests/pool-server/ppr-invocation-decision.test.ts`            |
| OTel pod vs serverless trace shape                                      |         12 cases | `otel-middleware-trace` (12 of 26 cases; other 14 pass)                                                                                                                                                 | Long-lived K8s pods register `instrumentation.ts` eagerly at boot and emit an `adapter-k8s.pool.request` parent span                                              | `tests/telemetry.test.ts`                                                                                                          |
| Multi-replica HA vs process-local module globals                        |          7 cases | `app-action` (2), `app-action-node-middleware` (2), `catch-error` (1), `catch-error-react-compiler` (1), `getserversideprops` (1)                                                                       | Fixtures store counters/`hasThrown` in a Node module global expecting two HTTP requests to hit one process; all 7 pass single-replica                             | `tests/pool-server/valkey-cache/*.integration.test.ts` (shared Valkey state across replicas)                                       |
| Intentional K8s / security file exclusions                              |          6 files | 4 `output: 'export'` suites; `nx-handling`, `upward-distdir` (2 `distDir` escape suites)                                                                                                                | Static export emits no server entrypoints for K8s pools; S20 rejects `distDir` escaping `projectDir`                                                              | `tests/adapter-config.test.ts`, `tests/emit/templates/deployment.test.ts`, `tests/pipeline/images.test.ts`                         |
| Upstream / external service bugs                                        | 2 cases + 1 file | `third-parties/basic` (1 — live Google GTM 404), `actions-allowed-origins` (1 — `deployUsingCustomScript()` drops `forcedPort`), `next-dist-client-esm-import` (1 file — upstream Turbopack Rust panic) | External or upstream Next.js test-harness defects unrelated to adapter runtime                                                                                    | Tracked upstream; all sibling cases remain enabled                                                                                 |

### Cluster Helm overlay (`test/deploy-tests-manifest.adapter-k8s.k3s.json` — 10 cases)

| Category                                   |   Count | Upstream suites                                                                                                                                                                                      | Why excluded                                                                                                                                                 | Owning adapter test(s)                                                                      |
| ------------------------------------------ | ------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `kubectl port-forward` loopback self-fetch | 9 cases | `actions-streaming` (1), `front-redirect-issue` (1), `proxy-request-with-middleware` (2), `relay-graphql-swc-single-project` (1), `relay-graphql-swc-multi-project` (2), `next-after-app-deploy` (2) | Fixture server/middleware curls `http://localhost:<ephemeral-host-port>` from inside a cluster pod; unreachable over pod loopback (all 9 pass in pool-local) | Covered by pool-local `npm run test:e2e` and `tests/pool-server/dispatch-streaming.test.ts` |
| Middleware CDN security invariant          |  1 case | `no-duplicate-headers-middleware` (1)                                                                                                                                                                | Pool forces `Cache-Control: no-cache` on middleware-covered responses so CDNs cannot cache and bypass middleware                                             | `tests/e2e-skip-invariants.test.ts`, `tests/pool-server/cache-policy.test.ts`               |

### Pool-local overlay (`test/deploy-tests-manifest.adapter-k8s.pool-local.json` — 4 cases)

| Category                                            |   Count | Upstream suites   | Why excluded                                                                                                            | Owning adapter test(s)                                                 |
| --------------------------------------------------- | ------: | ----------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Envoy compression sidecar absent in bare pool-local | 4 cases | `compression` (4) | Bare `pool-server` omits the Envoy compression sidecar; all compression checks run and pass behind Envoy on K3s and GKE | `tests/emit/compression.integration.test.ts`, K3s & GKE cluster suites |
