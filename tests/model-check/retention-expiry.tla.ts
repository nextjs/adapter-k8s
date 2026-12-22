// Bounded model of the build-retention expiry lifecycle across three concurrent actors:
//   1. Post-cutover cleanup of Deploy A->B (src/cutover/run.ts: cleanupStillCurrent,
//      armStandbyCleanup, scaleDownPreviousBuild)
//   2. Concurrent Rollback B->A (src/cli/rollback.ts: syncRetentionCleanupScaleTargets([]),
//      src/cutover/run.ts: protectRetentionBuild, scale-up, selector flip, state commit,
//      armStandbyCleanup([B]), scaleDownCurrentBuild)
//   3. Independent retention-cleanup CronJob (src/retention-expiry.ts: snapshot list of
//      Deployments/Services/HPAs, state re-read, and JSON-Patch UID/RV CAS on /scale)
//
// Starts right after Deploy A->B has switched Services to B and committed state
// (buildId=B, previousBuildId=A, gen=1), with A still carrying its pre-cutover
// provisional expiry marker (rvA=1). Models crashes/stalls, clock expiry, RBAC Role
// narrowing, and Kubernetes resourceVersion CAS.

let serving: "A" | "B" = "B";
let stateBuild: "A" | "B" = "B";
let statePrev: "A" | "B" = "A";
let stateGen = 1;

// Deployment A (outgoing standby) and B (currently serving).
let replicasA = 2;
let hpaA = true;
let rvA = 1;
let expiryA: "armed" | "fresh" | "expired" = "armed";

let replicasB = 2;
let hpaB = true;
let rvB = 1;
let expiryB: "none" | "fresh" | "expired" = "none";

// retention-cleanup Role's apps/deployments/scale resourceNames, resourceVersion, and
// monotonic (generation, phase) fence annotation (`adapter-k8s.io/scale-fence`).
let roleTarget: "none" | "A" | "B" = "none";
let roleRv = 1;
let roleFenceGen = 0;
let roleFencePhase: "arm" | "revoke" = "arm";

// Actor 1: Deploy A->B post-cutover cleanup (run.ts lines 481-499).
let deployPc: "idle" | "checkedState" | "readRole" | "armedRole" | "deletedHpa" | "done" = "idle";
let deploySnapRoleRv = 0;
let deploySnapRoleFenceGen = 0;
let deploySnapRoleFencePhase: "arm" | "revoke" = "arm";

// Actor 2: Rollback B->A (rollback.ts:493 + run.ts:524-918).
let rollbackPc:
  | "idle"
  | "revokedRole"
  | "protectedA"
  | "scaledA"
  | "switchedToA"
  | "committed"
  | "armedRoleB"
  | "done" = "idle";

// Actor 3: retention-cleanup CronJob (src/retention-expiry.ts).
let cronPc: "idle" | "readState" | "listedObjects" | "checkedServices" | "recheckedState" = "idle";
let cronSnapBuild: "A" | "B" = "B";
let cronSnapPrev: "A" | "B" = "A";
let cronSnapGen = 0;
let cronSnapRvA = 0;
let cronSnapExpiredA = false;
let cronSnapHpaA = true;
let cronSnapRvB = 0;
let cronSnapExpiredB = false;
let cronSnapHpaB = true;

// --- Clock ---
export const expireMarkerA = () => {
  if (expiryA === "armed") {
    expiryA = "expired";
  }
};

export const expireMarkerB = () => {
  if (expiryB === "fresh") {
    expiryB = "expired";
  }
};

// --- Actor 1: Deploy A->B post-cutover cleanup ---
// Mirrors run.ts:482-499 (cleanupStillCurrent -> syncRetentionCleanupScaleTargets -> scaleDownPreviousBuild).
export const deployCheckStillCurrent = () => {
  if (deployPc === "idle" && stateBuild === "B" && statePrev === "A" && stateGen === 1) {
    deployPc = "checkedState";
  }
};

export const deployReadRole = () => {
  if (deployPc === "checkedState") {
    deploySnapRoleRv = roleRv;
    deploySnapRoleFenceGen = roleFenceGen;
    deploySnapRoleFencePhase = roleFencePhase;
    deployPc = "readRole";
  }
};

export const deployPatchRoleA = () => {
  if (deployPc === "readRole") {
    // Fence check for arm at gen=1: allowed iff 1 > snapGen || (1 === snapGen && snapPhase === "arm").
    const fenceAllowed =
      1 > deploySnapRoleFenceGen ||
      (1 === deploySnapRoleFenceGen && deploySnapRoleFencePhase === "arm");
    if (fenceAllowed && roleRv === deploySnapRoleRv) {
      roleTarget = "A";
      roleFenceGen = 1;
      roleFencePhase = "arm";
      roleRv += 1;
    }
    // Whether patched, fenced ("stale"), or 409 conflict, armStandbyCleanup finishes and proceeds.
    deployPc = "armedRole";
  }
};

export const deployDeleteHpaA = () => {
  if (deployPc === "armedRole" && stateBuild === "B" && statePrev === "A" && stateGen === 1) {
    hpaA = false;
    deployPc = "deletedHpa";
  }
};

export const deployScaleAToStandby = () => {
  if (deployPc === "deletedHpa" && stateBuild === "B" && statePrev === "A" && stateGen === 1) {
    replicasA = 1;
    rvA += 1;
    deployPc = "done";
  }
};

export const deployAbortCleanup = () => {
  if (deployPc !== "done") {
    deployPc = "done";
  }
};

// --- Actor 2: Rollback B->A ---
// Mirrors rollback.ts:493 (revoke Role first) -> runRevert (protect A, scale A + HPA,
// flip selector to A, commit state gen=2, arm Role [B], delete HPA B, scale B to 1).
export const rollbackRevokeRole = () => {
  if (rollbackPc === "idle" && stateBuild === "B" && statePrev === "A" && stateGen === 1) {
    // Fence check for revoke at gen=1: allowed iff 1 >= roleFenceGen.
    if (1 >= roleFenceGen) {
      roleTarget = "none";
      roleFenceGen = 1;
      roleFencePhase = "revoke";
      roleRv += 1;
      rollbackPc = "revokedRole";
    }
  }
};

export const rollbackProtectA = () => {
  if (rollbackPc === "revokedRole") {
    expiryA = "fresh";
    rvA += 1;
    rollbackPc = "protectedA";
  }
};

export const rollbackScaleUpA = () => {
  if (rollbackPc === "protectedA") {
    replicasA = 2;
    hpaA = true;
    rvA += 1;
    rollbackPc = "scaledA";
  }
};

export const rollbackSwitchTrafficToA = () => {
  if (
    rollbackPc === "scaledA" &&
    stateBuild === "B" &&
    statePrev === "A" &&
    stateGen === 1 &&
    replicasA > 0
  ) {
    // prepareRetention arms provisional expiry on outgoing B before selector flip.
    expiryB = "fresh";
    rvB += 1;
    serving = "A";
    rollbackPc = "switchedToA";
  }
};

export const rollbackCommitState = () => {
  if (rollbackPc === "switchedToA") {
    stateBuild = "A";
    statePrev = "B";
    stateGen = 2;
    rollbackPc = "committed";
  }
};

export const rollbackArmRoleB = () => {
  if (rollbackPc === "committed" && stateBuild === "A" && statePrev === "B" && stateGen === 2) {
    const fenceAllowed = 2 > roleFenceGen || (2 === roleFenceGen && roleFencePhase === "arm");
    if (fenceAllowed) {
      roleTarget = "B";
      roleFenceGen = 2;
      roleFencePhase = "arm";
      roleRv += 1;
    }
    rollbackPc = "armedRoleB";
  }
};

export const rollbackParkB = () => {
  if (rollbackPc === "armedRoleB" && stateBuild === "A" && statePrev === "B" && stateGen === 2) {
    hpaB = false;
    replicasB = 1;
    rvB += 1;
    rollbackPc = "done";
  }
};

// --- Actor 3: retention-cleanup CronJob (src/retention-expiry.ts) ---
export const cronReadState = () => {
  if (cronPc === "idle") {
    cronSnapBuild = stateBuild;
    cronSnapPrev = statePrev;
    cronSnapGen = stateGen;
    cronPc = "readState";
  }
};

export const cronListObjects = () => {
  if (cronPc === "readState") {
    // Capture Deployment RV/expiry and HPA presence BEFORE checking Services.
    cronSnapRvA = rvA;
    cronSnapExpiredA = expiryA === "expired";
    cronSnapHpaA = hpaA;
    cronSnapRvB = rvB;
    cronSnapExpiredB = expiryB === "expired";
    cronSnapHpaB = hpaB;
    cronPc = "listedObjects";
  }
};

export const cronCheckServices = () => {
  if (cronPc === "listedObjects") {
    if (serving === cronSnapBuild) {
      cronPc = "checkedServices";
    } else {
      cronPc = "idle";
    }
  }
};

export const cronRecheckState = () => {
  if (cronPc === "checkedServices") {
    if (stateBuild === cronSnapBuild && statePrev === cronSnapPrev && stateGen === cronSnapGen) {
      cronPc = "recheckedState";
    } else {
      cronPc = "idle";
    }
  }
};

export const cronScaleExpiredPrev = () => {
  if (cronPc === "recheckedState") {
    if (
      cronSnapPrev === "A" &&
      cronSnapExpiredA &&
      !cronSnapHpaA &&
      roleTarget === "A" &&
      rvA === cronSnapRvA &&
      replicasA > 0
    ) {
      replicasA = 0;
      rvA += 1;
    } else if (
      cronSnapPrev === "B" &&
      cronSnapExpiredB &&
      !cronSnapHpaB &&
      roleTarget === "B" &&
      rvB === cronSnapRvB &&
      replicasB > 0
    ) {
      replicasB = 0;
      rvB += 1;
    }
    cronPc = "idle";
  }
};

// --- Safety Invariants ---

// 1. The active serving build ALWAYS has running pods (CronJob or stale cleanup never drains it).
export const servingBuildAlwaysHasReplicas = () =>
  serving === "A" ? replicasA > 0 : replicasB > 0;

// 2. Neither build is ever scaled to 0 while its HPA still exists.
export const neverZeroReplicasWithLiveHpa = () =>
  !(replicasA === 0 && hpaA) && !(replicasB === 0 && hpaB);

// 3. CWE-266 / M2 least-privilege invariant: once rollback has committed A as serving,
// the retention-cleanup Role must not grant deployments/scale on the active serving build.
export const roleNeverTargetsCommittedServingBuild = () =>
  !(rollbackPc === "committed" && roleTarget === "A") &&
  !(rollbackPc === "armedRoleB" && roleTarget === "A") &&
  !(rollbackPc === "done" && roleTarget === "A");
