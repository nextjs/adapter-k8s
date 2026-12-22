// Bounded end-to-end model of blue/green cutover, in-place routing-edge updates,
// two-Service partial-switch recovery, outgoing HPA preservation/deletion, displaced-build GC,
// post-switch local/cluster state split (N21), GitOps failedPromotions poison-pill gating,
// and rollback (runRevert).
//
// Models:
//   - src/cutover/run.ts (runCutover, runRevert)
//   - src/cutover/traffic.ts (canonical two-Service CAS + partial-failure selector rollback)
//   - src/cutover/edge.ts (in-place routing-service Deployment + retained manifest snapshot)
//   - src/cutover/gc.ts (HPA delete before scale-to-0; GC retires only displaced A0, never active/prev)
//   - src/cli/state.ts (N21 generation-ordered local vs cluster ConfigMap reconciliation)
//   - src/cutover/job-main.ts (selectorsAlreadySwitched resume + failedPromotions poison pill)

// Two active Services (primary pool + secondary/origin pool). Starts with A serving, A0 parked
// as the prior rollback target (which will become displaced once A->B commits).
let svc1: "A" | "B" = "A";
let svc2: "A" | "B" = "A";
let edgeBuild: "A" | "B" = "A";

// Displaced build A0 (former rollback target of A; GC'd only after A->B commits).
let existsA0 = true;
let secretA0 = true;

// Build A (currently serving at gen 1).
let replicasA = 2;
let hpaA = true;
let rvA = 1;
let rollbackTargetGenA = 0;
// A can already be parked when rollback begins. Remember actual capacity so
// rollbackScaleUpA cannot hide a stale scale between protection and wake-up.
let replicasAtProtection = 0;
let rollbackAborts = 0;
let secretA = true;
let snapshotA = false;

// Candidate build B.
let replicasB = 0;
let readyB = false;
let hpaB = false;
let hpaWarmedB = false;
let secretB = false;
let snapshotB = false;

// Dual state stores (cluster ConfigMap + operator local .k8s-adapter/state.json).
let clusterBuild: "A" | "B" = "A";
let clusterPrev: "A0" | "A" | "B" = "A0";
let clusterGen = 1;

let localBuild: "none" | "A" | "B" = "A";
let localPrev: "A0" | "A" | "B" = "A0";
let localGen = 1;

// GitOps poison pill in cluster state ConfigMap (failedPromotions includes B).
let poisonedB = false;

// Deploy A->B lifecycle stage.
let deployPhase:
  | "idle"
  | "upgraded"
  | "warmed"
  | "svc1Switched"
  | "switched"
  | "localCommitted"
  | "clusterCommitted"
  | "restoredHpaB"
  | "deletedHpaA"
  | "readAForScale"
  | "scaledA"
  | "done" = "idle";
let deploySnapRvA = 0;

// Rollback B->A lifecycle stage.
let rollbackPhase:
  | "idle"
  | "protectedA"
  | "scaledA"
  | "edgeReverted"
  | "svc1Reverted"
  | "switched"
  | "committed"
  | "deletedHpaB"
  | "done" = "idle";

// --- Deploy A -> B ---

// Step 1: Retain A's routing manifest snapshot, transfer A's HPA out of Helm, and run
// `helm upgrade` which creates B's Deployment/HPA/Secret and updates the in-place edge to B.
export const deployHelmUpgrade = () => {
  if (
    deployPhase === "idle" &&
    !poisonedB &&
    svc1 === "A" &&
    svc2 === "A" &&
    clusterBuild === "A"
  ) {
    snapshotA = true;
    replicasB = 2;
    hpaB = true;
    secretB = true;
    edgeBuild = "B";
    deployPhase = "upgraded";
  }
};

// Step 2: Gate D6 warms B's HPA and D7 verifies B's pods serving /readyz.
export const deployWarmAndVerifyB = () => {
  if (deployPhase === "upgraded") {
    hpaWarmedB = true;
    readyB = true;
    deployPhase = "warmed";
  }
};

// Pre-switch abort (gate failure or timeout): restores edge to A, restores warmed HPA B,
// and records B in failedPromotions (GitOps Job poison pill).
export const deployAbortPreSwitch = () => {
  if (deployPhase === "upgraded" || deployPhase === "warmed") {
    edgeBuild = "A";
    hpaWarmedB = false;
    poisonedB = true;
    deployPhase = "idle";
  }
};

// Operator clears poison pill via FORCE_PROMOTION=true after fixing the build/cluster issue.
export const operatorForceRetryB = () => {
  if (deployPhase === "idle" && poisonedB && svc1 === "A" && svc2 === "A") {
    poisonedB = false;
  }
};

// Step 3a (E1): Switch primary Service (svc1) to B.
export const deploySwitchSvc1ToB = () => {
  if (deployPhase === "warmed" && readyB && edgeBuild === "B" && replicasB > 0 && svc1 === "A") {
    svc1 = "B";
    deployPhase = "svc1Switched";
  }
};

// Step 3b-fail (E1 partial failure): svc2 patch fails -> traffic.ts reverts svc1 back to A,
// restores edge to A, restores warmed HPA B, and aborts WITHOUT committing state.
export const deployPartialSwitchRevert = () => {
  if (deployPhase === "svc1Switched" && svc1 === "B" && svc2 === "A") {
    svc1 = "A";
    edgeBuild = "A";
    hpaWarmedB = false;
    poisonedB = true;
    deployPhase = "idle";
  }
};

// Step 3b (E1): Switch secondary/origin Service (svc2) to B.
export const deploySwitchSvc2ToB = () => {
  if (deployPhase === "svc1Switched" && svc1 === "B" && svc2 === "A" && replicasB > 0) {
    svc2 = "B";
    deployPhase = "switched";
  }
};

// Step 4a (E2): Write local state first (atomic tmp+rename).
export const deployWriteLocalState = () => {
  if (deployPhase === "switched") {
    localBuild = "B";
    localPrev = "A";
    localGen = clusterGen + 1;
    deployPhase = "localCommitted";
  }
};

// Step 4b (E2): Cluster ConfigMap write succeeds.
export const deployWriteClusterStateOk = () => {
  if (deployPhase === "localCommitted") {
    clusterBuild = "B";
    clusterPrev = "A";
    clusterGen = localGen;
    deployPhase = "clusterCommitted";
  }
};

// Step 4b-fail (N21 / N67): Cluster ConfigMap write fails after selector switch!
// Local is at B gen=2 while cluster is still at A gen=1. Warmed HPA B is restored on
// the catch path, and B is NEVER poison-pilled because traffic already switched.
export const deployWriteClusterStateFail = () => {
  if (deployPhase === "localCommitted") {
    hpaWarmedB = false;
    deployPhase = "switched";
  }
};

// CI / fresh-checkout scenario: local state file is absent (gitignored); cluster ConfigMap
// is the only store.
export const dropLocalStateFile = () => {
  if (deployPhase === "switched" && localBuild === "B" && clusterBuild === "A") {
    localBuild = "none";
    localGen = 0;
  }
};

// Recovery retry (either CLI reconciling localGen > clusterGen, or GitOps Job detecting
// selectorsAlreadySwitched === true when svc1 === B && svc2 === B): commits cluster state
// without reverting edge or poisoning B.
export const recoverPostSwitchCommit = () => {
  if (deployPhase === "switched" && svc1 === "B" && svc2 === "B" && clusterBuild === "A") {
    clusterBuild = "B";
    clusterPrev = "A";
    clusterGen = 2;
    if (localBuild !== "none") {
      localBuild = "B";
      localPrev = "A";
      localGen = 2;
    }
    deployPhase = "clusterCommitted";
  }
};

// Step 5 (E3): Restore warmed HPA bounds on B after state is durable.
export const deployRestoreWarmedHpaB = () => {
  if (deployPhase === "clusterCommitted") {
    hpaWarmedB = false;
    deployPhase = "restoredHpaB";
  }
};

// Step 6 (E5): Delete outgoing HPA A BEFORE scaling A to 0 (guarded by stillCurrent +
// rollbackTargetGenA < 2 so an in-progress rollback targeting A aborts stale cleanup).
export const deployDeleteHpaA = () => {
  if (
    deployPhase === "restoredHpaB" &&
    clusterBuild === "B" &&
    clusterPrev === "A" &&
    clusterGen === 2 &&
    rollbackTargetGenA < 2
  ) {
    hpaA = false;
    deployPhase = "deletedHpaA";
  }
};

// Step 7a (E5): Read Deployment A's resourceVersion & rollbackTargetGen fence before scaling.
export const deployReadAForScale = () => {
  if (
    deployPhase === "deletedHpaA" &&
    !hpaA &&
    clusterBuild === "B" &&
    clusterPrev === "A" &&
    clusterGen === 2 &&
    rollbackTargetGenA < 2
  ) {
    deploySnapRvA = rvA;
    deployPhase = "readAForScale";
  }
};

// Step 7b (E5): Park A at 0 replicas using JSON-Patch CAS on Deployment A's resourceVersion
// (if rollback bumped rvA via protectRetentionBuild in the meantime, CAS fails cleanly).
export const deployScaleAToZero = () => {
  if (deployPhase === "readAForScale") {
    if (rvA === deploySnapRvA && !hpaA) {
      replicasA = 0;
      rvA += 1;
    }
    deploySnapRvA = 0;
    deployPhase = "scaledA";
  }
};

// Step 8 (E6): GC retires ONLY displaced build A0 (guarded by stillCurrent: gen===2).
export const deployGcDisplacedA0 = () => {
  if (
    deployPhase === "scaledA" &&
    clusterBuild === "B" &&
    clusterPrev === "A" &&
    clusterGen === 2
  ) {
    existsA0 = false;
    secretA0 = false;
    deployPhase = "done";
  }
};

// --- Rollback B -> A (runRevert) ---

// Step 0: protectRetentionBuild stamps rollbackTargetGen=2 on Deployment A (bumping rvA)
// BEFORE scaling A up, recreating HPA A, or touching edge/Services.
export const rollbackProtectA = () => {
  if (
    rollbackPhase === "idle" &&
    clusterBuild === "B" &&
    clusterPrev === "A" &&
    clusterGen === 2 &&
    svc1 === "B" &&
    svc2 === "B"
  ) {
    rollbackTargetGenA = 2;
    replicasAtProtection = replicasA;
    rvA += 1;
    rollbackPhase = "protectedA";
  }
};

// Step 1: Scale A back up and recreate its HPA before touching edge or selectors.
export const rollbackScaleUpA = () => {
  if (rollbackPhase === "protectedA") {
    replicasA = 2;
    hpaA = true;
    rvA += 1;
    snapshotB = true;
    rollbackPhase = "scaledA";
  }
};

// Rollback abort before switching selectors: leave B serving cleanly (bounded to 1 abort/retry).
export const rollbackAbortPreSwitch = () => {
  if (rollbackAborts < 1 && (rollbackPhase === "scaledA" || rollbackPhase === "edgeReverted")) {
    edgeBuild = "B";
    rollbackAborts += 1;
    rollbackPhase = "idle";
  }
};

// Step 2 (3b): Revert in-place routing-service Deployment to A (requires secretA & snapshotA).
export const rollbackRevertEdgeToA = () => {
  if (rollbackPhase === "scaledA" && secretA && snapshotA && replicasA > 0) {
    edgeBuild = "A";
    rollbackPhase = "edgeReverted";
  }
};

// Step 3a (4): Flip svc1 back to A.
export const rollbackSwitchSvc1ToA = () => {
  if (rollbackPhase === "edgeReverted" && edgeBuild === "A" && replicasA > 0 && svc1 === "B") {
    svc1 = "A";
    rollbackPhase = "svc1Reverted";
  }
};

// Step 3b-fail: svc2 flip fails -> restore svc1 and edge back to B (bounded to 1 abort/retry).
export const rollbackPartialSwitchRestore = () => {
  if (rollbackAborts < 1 && rollbackPhase === "svc1Reverted" && svc1 === "A" && svc2 === "B") {
    svc1 = "B";
    edgeBuild = "B";
    rollbackAborts += 1;
    rollbackPhase = "idle";
  }
};

// Step 3b (4): Flip svc2 back to A.
export const rollbackSwitchSvc2ToA = () => {
  if (rollbackPhase === "svc1Reverted" && svc1 === "A" && svc2 === "B" && replicasA > 0) {
    svc2 = "A";
    rollbackPhase = "switched";
  }
};

// Step 4 (4b): Commit swapped state (buildId=A, previousBuildId=B, gen=3).
export const rollbackCommitState = () => {
  if (rollbackPhase === "switched") {
    clusterBuild = "A";
    clusterPrev = "B";
    clusterGen = 3;
    if (localBuild !== "none") {
      localBuild = "A";
      localPrev = "B";
      localGen = 3;
    }
    rollbackPhase = "committed";
  }
};

// Step 5 (5): Delete HPA B BEFORE scaling B to 0 (deleting HPA B also removes any warmed bounds).
export const rollbackDeleteHpaB = () => {
  if (rollbackPhase === "committed" && clusterBuild === "A" && svc1 === "A" && svc2 === "A") {
    hpaB = false;
    hpaWarmedB = false;
    rollbackPhase = "deletedHpaB";
  }
};

export const rollbackScaleBToZeroAndFinish = () => {
  if (rollbackPhase === "deletedHpaB" && !hpaB && clusterBuild === "A") {
    replicasB = 0;
    rollbackPhase = "done";
  }
};

// --- Safety Invariants ---

// 1. Neither active Service ever selects a build with 0 replicas.
export const activeServicesAlwaysHaveRunningPods = () =>
  (svc1 === "A" ? replicasA > 0 : replicasB > 0) && (svc2 === "A" ? replicasA > 0 : replicasB > 0);

// 2. The build running on the routing edge always has its per-build dispatch Secret intact,
//    and GC never deletes A0 while A0 is still recorded as clusterPrev.
export const edgeSecretAndRollbackTargetIntact = () =>
  (edgeBuild === "A" ? secretA : secretB) &&
  (clusterPrev !== "A0" || (existsA0 && secretA0)) &&
  (clusterPrev !== "A" || (secretA && snapshotA)) &&
  (clusterPrev !== "B" || (secretB && snapshotB));

// 3. No build is ever parked at 0 replicas while its HPA is still live (would fight scale=0).
export const neverZeroReplicasWithLiveHpa = () =>
  !(replicasA === 0 && hpaA) && !(replicasB === 0 && hpaB);

export const protectionPreservesCapacityUntilWake = () =>
  rollbackPhase !== "protectedA" || replicasA >= replicasAtProtection;

// 4. A build selected by any active Service is never recorded in failedPromotions (poison pill).
export const neverPoisonServingBuild = () => !(poisonedB && (svc1 === "B" || svc2 === "B"));

// 5. N21 reconciliation: whenever local and cluster state disagree, the higher generation
//    always identifies the build that is actually serving on both Services, and carries a
//    valid previous-build pointer.
export const higherGenerationMatchesServing = () => {
  if (localBuild === "none" || localBuild === clusterBuild) return true;
  const chosen = localGen > clusterGen ? localBuild : clusterBuild;
  const chosenPrev = localGen > clusterGen ? localPrev : clusterPrev;
  return chosen === svc1 && chosen === svc2 && chosenPrev !== chosen;
};

// 6. Quiescent consistency: once a full deploy or rollback completes, both Services, edge,
//    and committed state agree and temporary HPA warm-up bounds are cleared.
export const quiescentStateConsistent = () => {
  if (deployPhase === "done" && rollbackPhase === "idle") {
    return svc1 === "B" && svc2 === "B" && edgeBuild === "B" && clusterBuild === "B" && !hpaWarmedB;
  }
  if (rollbackPhase === "done") {
    return svc1 === "A" && svc2 === "A" && edgeBuild === "A" && clusterBuild === "A" && !hpaWarmedB;
  }
  return true;
};
