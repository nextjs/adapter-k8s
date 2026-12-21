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
