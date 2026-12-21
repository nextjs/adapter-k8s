# Reviewing the encoded-slash deploy tests

Next.js 16.5.1 inverts two assertions in [prerender-encoding](https://github.com/vercel/next.js/blob/v16.5.1/test/e2e/app-dir/prerender-encoding/prerender-encoding.test.ts#L35) for adapter deployments.
Jest reports a passing test body as a failure and an assertion failure as a pass.
The canonical adapter suite excludes both by name. This optional pool-local run measures
them separately and leaves the canonical suite and its totals unchanged.

## Run the pilot

Use Node 24, pnpm, Bash, `flock`, `tar` and `sha256sum`. Ensure Node and pnpm resolve on PATH from temporary fixture directories as well as the project root. Start with a **private copy** of a
checkout prepared by `scripts/e2e-local.sh` for `v16.5.1` and an already packed adapter.
The checkout and the harness preparation stamp must both identify Next commit
`22ab07987c4de8e903097dd651c3a8ee99816a2a`. The script rejects the default local
and K3s checkout paths. Keep the private copy idle while the lane runs.

```sh
NEXTJS_DIR=/absolute/path/to/private-next \
ADAPTER_K8S_PREBUILT_TARBALL=/absolute/path/to/adapter.tgz \
bash scripts/e2e-reviewed.sh
```

The script extracts the committed fixture into a unique temporary directory in the
private checkout, verifies its source digest and removes only the two inversion
comments. The original fixture stays untouched. The existing local runner uses
one worker, zero retries and the frozen tarball. All five named assertions must
pass exactly once, including the two encoded-slash cases. The runner must exit
successfully and both deployment and cleanup must report success.

Keep the printed `reports/reviewed-*` directory private. It contains the input
digests, run plan, tarball, hook receipts, logs, Jest result and runner exit code
when available. Only a successful lane writes a verdict. A pass covers local
routing. Kubernetes and gateway behavior need independent evidence.

## Inspect an older unmodified Jest report

```sh
node scripts/e2e-reviewed.mjs inspect /path/to/prerender-encoding.test.ts.results.json
```

This diagnostic requires both exact Jest inversion errors, three ordinary passes
and consistent suite totals. Missing or pending cases, retries, unrelated failures
and ordinary passes for the inverted cases fail inspection. The JSON alone cannot
verify the checkout, runner exit code or deployment. Never use inspection to
override a failed run. Review the fixture, version pins and Jest error shape
together before extending the pilot to another Next release.
