# TLA-ts mutation experiment

Run from the repository root on Node 24. Check the unmodified models first.
An existing failure could otherwise be mistaken for detection of a mutation.

```sh
npm run test:model
npm exec --yes --package=tla@0.0.22 -- node tests/verification/model-mutations/check.mjs
```

The runner makes one edit per model in a temporary directory. It requires
a counterexample for each edit. A clean model check means the fault survived.
A tool error or missing edit site fails the experiment. These are faults in
the models themselves. The results measure which behaviors the invariants can
distinguish, independently of whether the implementation follows the model.

| Model                  | Deliberate change                                       | Invariant that caught it                 |
| ---------------------- | ------------------------------------------------------- | ---------------------------------------- |
| Cutover                | Switch first Service before readiness                   | onlyReadyBuildsServe                     |
| Cutover lifecycle      | Ignore Deployment resourceVersion when parking A        | protectionPreservesCapacityUntilWake     |
| Edge recovery          | Report restoration despite a failed restoration rollout | restoredClaimRequiresVerifiedRollout     |
| GKE NEG warm-up        | Promote after one stable poll                           | finalPromotionRequiresVerifiedHealth     |
| Managed cache          | Guard claim deletion with UID alone                     | cleanupPreservesEditedClaim              |
| Managed cache snapshot | Read the claim after observing provider absence         | preserveClaimAfterAbsence                |
| Pool drain             | Count forced SSE as forced HTTP                         | sseNeverMisclassifiedAsHttpForced        |
| Retention expiry       | Skip Role resourceVersion check                         | roleNeverTargetsCommittedServingBuild    |
| Valkey coherence       | Accept a render with mismatched epoch                   | valkeyNeverFreshWithPreInvalidationValue |

Two mutations survived on f7acd87. Rollback could restore lost capacity
before switching traffic, so the serving invariant missed a stale scale
between protection and wake-up. Recording capacity at protection catches
this without requiring an already parked build to be running. In the cache
model, every replacement changed UID and resourceVersion together. A new
in-place edit advances only resourceVersion.

## Replay against the implementation

```sh
npm run test:model:replay
npm run test:model:replay -- /path/to/trace.log
```

The first command generates one counterexample per model with the pinned
checker. The second accepts one saved TLC log with a supported invariant.
The runner extracts numbered action names, passes the schedule to Vitest,
and checks the real implementation against the safety property. A failure
in the deliberately weakened model is expected. A failure in the implementation
replay is a regression or an unsupported change to the schedule.

Each scenario maps a specific sequence of named actions to a test fixture.
Vitest supplies the concrete data. The runner checks that exactly one test
passed for every requested scenario, including when given a single log.

### Cutover and routing

- **onlyReadyBuildsServe** starts at the first attempted switch without prior
  verification. The cutover orchestrator gets one ready pod for a pool that
  needs six. It must abort before patching a Service or committing state.
- **protectionPreservesCapacityUntilWake** starts cleanup with the promotion
  prefix represented by committed inputs. The mock holds the last Deployment
  GET reply while the real rollback protection function patches the target.
  The old resourceVersion must prevent scale-down.
- **restoredClaimRequiresVerifiedRollout** makes both the forward and restore
  rollouts fail. The test checks the UID and resourceVersion on both patches
  and the CLI diagnostic after the second rollout fails.
- **finalPromotionRequiresVerifiedHealth** observes the overlap selector and
  labels at the first healthy poll. The faulty model promotes then. The real
  selector must wait for 30 seconds of continuous health on a simulated clock.

### Managed cache and retention

- **preserveClaimAfterAbsence** starts with no cloud instance or claim.
  A second host claims the same coordinates while the provider's NOT_FOUND
  response is in flight. Cleanup must leave that new claim intact.
- **cleanupPreservesEditedClaim** uses the stateful suite's ProvisionCmd to
  reproduce a failed describe with a pending local marker. The mock edits
  the claim in place at the cloud response boundary. Cleanup must see a
  resourceVersion conflict and retain the claim and local retry coordinates.
- **roleNeverTargetsCommittedServingBuild** holds the deploy's Role GET reply
  while rollback revokes scale authority. The deployed code must send a
  precondition that makes the delayed arm fail. The replay checks the Role
  at the modeled commit boundary. It does not scale pods or switch traffic.

### Pool and cache handler

- **sseNeverMisclassifiedAsHttpForced** pauses a loopback client to keep the
  SSE response backpressured. The test observes the real server ending and
  destroying the stream and checks that only the forced SSE counter advances.
- **valkeyNeverFreshWithPreInvalidationValue** prepares a render, invalidates
  its tag on a peer, then tries to store the obsolete body in the same
  millisecond. The in-memory Valkey mock checks the handler's epoch argument.
  A new preflight must let a replacement through. This checks the handler
  protocol. Executing the actual Lua requires separate integration tests.

### Scope

The runner reads action names in order. It does not evaluate TLC state values
or infer new action mappings. External calls use local mocks. Some tests
consume setup actions as fixture inputs or check the boundary where the
faulty model diverges from production. An unsupported order, missing action
or unconsumed suffix fails the replay. Regular `npm test` uses the schedules
in [scenarios.mjs](scenarios.mjs) without starting TLC. The same file lists
the mutation, invariant and Vitest file for each scenario.

Both claim replays failed on f7acd87 because the CLI read the claim after
the provider lookup. Taking the snapshot first closes that window. The
snapshot does not serialize two hosts reusing an unchanged claim or make
a cloud delete atomic with Kubernetes operations.
