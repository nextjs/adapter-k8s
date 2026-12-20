# Cutover state model

`cutover.tla.ts` checks a bounded two-Service promotion with competing builds B and C.
It explores readiness, interrupted attempts, selector changes, and a retry of the
state commit after both Services switched. The invariants require ready backends
before selection, a complete selector switch before state commit, and no split
between competing builds.

Run with Node 24 or newer and `tla@0.0.22`:

```sh
npx --yes --package tla@0.0.22 tla tests/model-check/cutover.tla.ts
```

The model checks the ordering assumptions in `src/cutover/run.ts` and
`src/cutover/traffic.ts`. It does not execute Kubernetes calls or prove the
implementation matches the model. Keep the corresponding mocked cutover tests
for exact error and retry behavior. Node 20 cannot run this version of `tla`.
