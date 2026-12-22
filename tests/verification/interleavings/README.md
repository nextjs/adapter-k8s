# Overlapping cleanup and recovery

The positive models live in tests/model-check and run in CI. Their mutations
and real-function replays are registered in tests/verification/model-mutations.

Run from the repository root with tla@0.0.22 available. The optional
ADAPTER_K8S_TLA_CLI variable accepts an absolute path to its executable.

```sh
npm run test:model
npm run test:model:replay
node tests/verification/interleavings/check.mjs
```

The first two commands check all models and replay generated counterexamples
against corrected functions. The last command compares alternative protocols
for cache claims and rollback autoscalers. These are bounded safety checks.

The selector-undo model covers a partial rollback, a concurrent retry that
commits, and a delayed undo. Each selector switch records its attempt token,
including a retry that adopts the same destination. The delayed undo must
still own the token before it can change traffic. If undo ownership cannot be
confirmed, recovery leaves the routing tier unchanged as well. A separate real
function regression verifies that it stays on the retry's committed build.

The gc-secret model covers workload references read before a new build installs
its Secret. Cleanup only deletes a positively displaced build's Secret.
A reference snapshot alone cannot classify new builds as abandoned.

## Reusing a managed cache claim

Start with a claim left behind after the provider removed the instance.
Cleanup reads the claim and observes absence. A deploy on another host
reuses the claim without changing its version. Cleanup can now delete it
with valid preconditions. The deploy creates in us-central1 and a host
without local coordinates can claim and create in europe-west1.

The touch variant updates the version on reuse. Cleanup can still take its
snapshot after the update and before cloud creation. The exclusive variant
serializes claim reuse through creation against the entire cleanup attempt.
It only covers the absent-provider path and one deploy per region. Crash
recovery, delayed cloud completion and lock expiry remain open.

## Losing an autoscaler during rollback

Start with B serving and cleanup of A in flight. After the last state
check, hold the HPA delete until rollback has protected the Deployment
and read the HPA. Deliver it immediately before or after the HPA patch.
Both replays verify that the Service and committed state point to A
before checking that its HPA exists.

The cas variant checks the HPA version on delete. A delete that wins
before the patch still leaves rollback free to switch traffic after a
warning. The guarded variant additionally blocks the switch on patch
failure and assumes every successful patch changes the version. The noop
variant drops that last assumption and exposes a late delete. This is a
model sensitivity check. The in-memory API advances versions on patch.
The model covers one cleanup and one rollback, with no other writers,
and checks safety only. It permits rollback to stop indefinitely.
