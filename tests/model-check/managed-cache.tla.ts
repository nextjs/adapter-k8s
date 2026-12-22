// Bounded model of the managed-cache (Memorystore) lifecycle across:
//   1. Deploy Host 1 (targeting coordinates R1, owning local .k8s-adapter/infrastructure.json)
//   2. Deploy Host 2 (concurrent host targeting either conflicting/replacement R2 OR a new
//      same-coordinate replacement claim R1 with a fresh Kubernetes UID)
//   3. Operator re-init (`adapter-k8s init` rewriting infrastructure.json)
//   4. Teardown / Cleanup (`cleanupManagedCache` with UID/RV-preconditioned claim deletion)
//   5. Asynchronous GCP Memorystore state transitions, describe timeouts/errors, and crashes
//
// Models:
//   - src/cli/cache-identity.ts (atomic claim ConfigMap + UID/RV-preconditioned delete)
//   - src/cli/provision-cache.ts (fail-closed describeInstance before create + reuse on retry)
//   - src/cli/managed-cache-cleanup.ts (pre-delete claim snapshot + recovery-safe clear order)
//   - src/cli/init.ts + src/cli/scaffold.ts (preserving cache coordinates/pending across re-init)

// Kubernetes coordination ConfigMap (`<release>-cache-identity`) with UID and resourceVersion.
let claimCoord: "none" | "R1" | "R2" = "none";
let claimUid = 0;
let claimRv = 0;
let nextUid = 1;

// GCP Memorystore instances per coordinate (absent | creating | ready).
let cloudR1: "absent" | "creating" | "ready" = "absent";
let cloudR2: "absent" | "creating" | "ready" = "absent";

// Currently serving cache coordinate and the claim UID authorized to back it.
let servingCoord: "none" | "R1" | "R2" = "none";
let servingClaimUid = 0;

// Host 1 local `.k8s-adapter/infrastructure.json` managed-cache state.
let infraCoord: "none" | "R1" | "R2" = "none";
let infraPending = false;
let reinitDone = false;

// Deploy Host 1 (targets R1, supports crash/timeout and retry convergence).
let h1Pc: "idle" | "claimed" | "markedPending" | "described" | "creating" | "ready" | "crashed" =
  "idle";
let h1ClaimUid = 0;
let h1Faults = 0;

// Deploy Host 2 (can target R2 concurrently OR replace R1 with a fresh UID after teardown).
let h2Pc: "idle" | "claimed" | "described" | "creating" | "done" = "idle";
let h2Target: "none" | "R1" | "R2" = "none";
let h2ClaimUid = 0;
let h2Faults = 0;

// Cleanup / destroy actor tearing down R1 (captures UID/RV snapshot before cloud delete).
let cleanPc: "idle" | "snapshotted" | "deletedCloud" | "done" = "idle";
let cleanSnapCoord: "none" | "R1" | "R2" = "none";
let cleanSnapUid = 0;
let cleanSnapRv = 0;
let cleanFaults = 0;
let editedClaimPending = false;

// Audit flag: true if any host ever issues `gcloud redis instances create` while an instance
// already exists at either coordinate (proving retry converges without duplicate provisioning).
let duplicateCreateAttempted = false;

// --- Deploy Host 1 (coordinate R1) ---

// Step 1: Atomically claim R1 in Kubernetes (`claimManagedCacheIdentity`).
// Refuses if local infra or cluster claim already pins R2.
export const h1ClaimR1 = () => {
  if (
    (h1Pc === "idle" || h1Pc === "crashed") &&
    (infraCoord === "none" || infraCoord === "R1") &&
    servingCoord !== "R2" &&
    cleanPc === "idle"
  ) {
    if (claimCoord === "none" && nextUid <= 2) {
      claimCoord = "R1";
      claimUid = nextUid;
      claimRv = nextUid;
      h1ClaimUid = nextUid;
      nextUid += 1;
      h1Pc = "claimed";
    } else if (claimCoord === "R1") {
      h1ClaimUid = claimUid;
      h1Pc = "claimed";
    }
  }
};

// Step 2: Persist intent (`cacheRegion`, `cacheProjectId`, `cacheProvisioningPending="true"`)
// in local infrastructure.json BEFORE calling GCP.
export const h1WritePendingInfra = () => {
  if (h1Pc === "claimed") {
    if (infraCoord === "none") {
      infraCoord = "R1";
      infraPending = true;
    }
    h1Pc = "markedPending";
  }
};

// Step 3a: `describeInstance` returns proven NOT_FOUND (may create) or existing instance (reuse).
export const h1DescribeR1 = () => {
  if (h1Pc === "markedPending") {
    if (cloudR1 === "absent") {
      h1Pc = "described";
    } else if (cloudR1 === "creating") {
      // Retry converges by waiting on the existing creating instance (no duplicate create).
      h1Pc = "creating";
    } else {
      // Retry converges by reusing the existing ready instance.
      h1Pc = "ready";
    }
  }
};

// Step 3b: `describeInstance` hits a transient error / timeout — MUST fail closed (never treat
// transient error as NOT_FOUND and never fall through to `instances create`).
export const h1DescribeTransientError = () => {
  if (h1Pc === "markedPending" && h1Faults < 1) {
    h1Faults += 1;
    h1Pc = "crashed";
  }
};

// Step 4: `gcloud redis instances create R1` (only reachable after proven NOT_FOUND).
export const h1CreateR1 = () => {
  if (h1Pc === "described") {
    if (cloudR1 !== "absent" || cloudR2 !== "absent") {
      duplicateCreateAttempted = true;
    }
    cloudR1 = "creating";
    h1Pc = "creating";
  }
};

// Step 4b: Host 1 crashes or times out while GCP asynchronously finishes creating R1.
export const h1CrashDuringCreate = () => {
  if (h1Pc === "creating" && h1Faults < 1) {
    h1Faults += 1;
    h1Pc = "crashed";
  }
};

// Step 5: Memorystore R1 reaches READY; Host 1 promotes pending marker and serves on R1.
export const h1PromoteReadyR1 = () => {
  if ((h1Pc === "creating" || h1Pc === "ready") && cloudR1 === "ready") {
    infraPending = false;
    servingCoord = "R1";
    servingClaimUid = h1ClaimUid;
    h1Pc = "idle";
  }
};

// --- Operator Re-init (`adapter-k8s init`) ---

// Re-running init rewrites infrastructure.json while preserving cacheProjectId, cacheRegion,
// and cacheProvisioningPending so billable state stays discoverable after crash or re-init.
export const operatorReinitPreservesCacheState = () => {
  if (!reinitDone && infraCoord !== "none") {
    // State preserved verbatim: infraCoord and infraPending remain intact.
    reinitDone = true;
  }
};

// --- Asynchronous GCP Memorystore transitions ---

export const gcpFinishCreateR1 = () => {
  if (cloudR1 === "creating") {
    cloudR1 = "ready";
  }
};

export const gcpFinishCreateR2 = () => {
  if (cloudR2 === "creating") {
    cloudR2 = "ready";
  }
};

// --- Cleanup / Destroy of R1 (`cleanupManagedCache`) ---

// Operator transitions off R1 (e.g., destroy or cutover to external/disabled cache).
export const operatorUnserveR1 = () => {
  if (servingCoord === "R1" && servingClaimUid === h1ClaimUid && h1Pc === "idle") {
    servingCoord = "none";
    servingClaimUid = 0;
  }
};

// Step 1: Cleanup starts for an unserving/crashed R1 and snapshots the claim ConfigMap's
// coordinates, UID, and resourceVersion BEFORE deleting the cloud instance.
export const cleanSnapshotBeforeCloudDelete = () => {
  if (
    cleanPc === "idle" &&
    infraCoord === "R1" &&
    servingCoord !== "R1" &&
    (h1Pc === "idle" || h1Pc === "crashed")
  ) {
    cleanSnapCoord = claimCoord;
    cleanSnapUid = claimUid;
    cleanSnapRv = claimRv;
    cleanPc = "snapshotted";
  }
};

// Step 2a: Cloud delete fails/times out -> abort cleanly without deleting claim or local coords.
export const cleanCloudDeleteFail = () => {
  if (cleanPc === "snapshotted" && cleanFaults < 1) {
    cleanFaults += 1;
    cleanSnapCoord = "none";
    cleanSnapUid = 0;
    cleanSnapRv = 0;
    cleanPc = "idle";
  }
};

// Step 2b: Cloud delete succeeds (or confirms R1 already absent).
export const cleanDeleteCloudR1 = () => {
  if (cleanPc === "snapshotted" && servingCoord !== "R1") {
    cloudR1 = "absent";
    cleanPc = "deletedCloud";
  }
};

// An in-place metadata update advances only resourceVersion. Replacement
// alone changes both identifiers and cannot distinguish a UID-only delete.
export const editClaimAfterCloudDelete = () => {
  if (
    cleanPc === "deletedCloud" &&
    claimCoord === "R1" &&
    claimUid === cleanSnapUid &&
    claimRv === cleanSnapRv
  ) {
    claimRv += 1;
    editedClaimPending = true;
  }
};

// Concurrent race: while stale cleanup 1 is paused after snapshotting claim uid=1 and R1 is
// already absent in GCP, another operator finishes releasing claim uid=1 so Host 2 can create
// a replacement claim (either R2 OR a fresh R1 with uid=2) before cleanup 1 issues its delete.
export const concurrentReleaseR1Claim = () => {
  if (
    cleanPc === "deletedCloud" &&
    cloudR1 === "absent" &&
    servingCoord === "none" &&
    claimCoord === "R1" &&
    claimUid === 1 &&
    nextUid <= 2
  ) {
    claimCoord = "none";
    editedClaimPending = false;
    claimUid = 0;
    claimRv = 0;
  }
};

// Step 3: Delete claim ConfigMap using `DeleteOptions.preconditions: { uid, resourceVersion }`.
// Only clears local infrastructure.json coordinates if deletion succeeds or claim was absent.
export const cleanDeleteClaimPreconditioned = () => {
  if (cleanPc === "deletedCloud") {
    if (cleanSnapCoord === "none") {
      // No claim existed when teardown started: never touch any claim created afterward.
      infraCoord = "none";
      infraPending = false;
      cleanPc = "done";
    } else if (cleanSnapCoord !== "R1") {
      // Snapshot already belonged to a different coordinate: refuse to delete replacement claim.
      cleanPc = "done";
    } else if (claimCoord === "none") {
      // 404 NotFound: claim already gone -> idempotent success.
      infraCoord = "none";
      infraPending = false;
      cleanPc = "done";
    } else if (claimUid === cleanSnapUid && claimRv === cleanSnapRv) {
      // Precondition matched: atomically delete this exact claim generation.
      claimCoord = "none";
      claimUid = 0;
      claimRv = 0;
      infraCoord = "none";
      infraPending = false;
      cleanPc = "done";
    } else {
      // 409 Conflict: UID/RV moved (replacement claim exists — even with the SAME coordinates
      // R1!) -> refuse to delete replacement, preserve local coords for operator visibility.
      cleanPc = "done";
    }
    cleanSnapCoord = "none";
    cleanSnapUid = 0;
    cleanSnapRv = 0;
  }
};

// --- Deploy Host 2 (conflicting R2 host OR post-teardown replacement for R1 or R2) ---

// Step 1a: Atomically claim R2. Succeeds ONLY when no claim exists (or R2 already claimed).
export const h2ClaimR2 = () => {
  if (h2Pc === "idle" && servingCoord !== "R1") {
    if (claimCoord === "none" && nextUid <= 2) {
      claimCoord = "R2";
      claimUid = nextUid;
      claimRv = nextUid;
      h2Target = "R2";
      h2ClaimUid = nextUid;
      nextUid += 1;
      h2Pc = "claimed";
    } else if (claimCoord === "R2") {
      h2Target = "R2";
      h2ClaimUid = claimUid;
      h2Pc = "claimed";
    }
  }
};

// Step 1b: Atomically claim a fresh replacement R1 (uid=2) after claim uid=1 was released.
// Directly tests that stale cleanup holding cleanSnapUid=1 cannot delete a same-coordinate
// replacement claim with uid=2.
export const h2ClaimReplacementR1 = () => {
  if (
    h2Pc === "idle" &&
    cleanPc === "deletedCloud" &&
    claimCoord === "none" &&
    cloudR1 === "absent" &&
    servingCoord === "none" &&
    nextUid === 2
  ) {
    claimCoord = "R1";
    claimUid = nextUid;
    claimRv = nextUid;
    h2Target = "R1";
    h2ClaimUid = nextUid;
    nextUid += 1;
    h2Pc = "claimed";
  }
};

// Step 2a: Describe target instance (fail-closed before create).
export const h2DescribeTarget = () => {
  if (h2Pc === "claimed") {
    const cloud = h2Target === "R1" ? cloudR1 : cloudR2;
    if (cloud === "absent") {
      h2Pc = "described";
    } else if (cloud === "creating") {
      h2Pc = "creating";
    } else {
      servingCoord = h2Target;
      servingClaimUid = h2ClaimUid;
      h2Pc = "done";
    }
  }
};

// Step 2b: Transient describe error on Host 2 fails closed without calling create.
export const h2DescribeTransientError = () => {
  if (h2Pc === "claimed" && h2Faults < 1) {
    h2Faults += 1;
    h2Pc = "idle";
  }
};

// Step 3: Create target instance after proven absence.
export const h2CreateTarget = () => {
  if (h2Pc === "described") {
    if (cloudR1 !== "absent" || cloudR2 !== "absent") {
      duplicateCreateAttempted = true;
    }
    if (h2Target === "R1") {
      cloudR1 = "creating";
    } else {
      cloudR2 = "creating";
    }
    h2Pc = "creating";
  }
};

// Step 4: Serve on target once READY.
export const h2PromoteReadyTarget = () => {
  if (h2Pc === "creating") {
    if (h2Target === "R1" && cloudR1 === "ready") {
      servingCoord = "R1";
      servingClaimUid = h2ClaimUid;
      h2Pc = "done";
    } else if (h2Target === "R2" && cloudR2 === "ready") {
      servingCoord = "R2";
      servingClaimUid = h2ClaimUid;
      h2Pc = "done";
    }
  }
};

// --- Safety Invariants ---

// 1. At most one authorized paid Memorystore instance ever exists for the release.
export const atMostOneAuthorizedPaidCache = () => !(cloudR1 !== "absent" && cloudR2 !== "absent");

// 2. Every billable cloud operation remains discoverable after crash, timeout, or re-init
//    via either the cluster coordination claim or durable local infrastructure.json state.
export const billableOperationAlwaysDiscoverable = () =>
  (cloudR1 === "absent" || claimCoord === "R1" || infraCoord === "R1") &&
  (cloudR2 === "absent" || claimCoord === "R2");

// 3. Stale cleanup cannot delete a replacement claim (even same-coordinate!) or a serving cache.
export const cleanupPreservesReplacementAndServing = () =>
  (servingCoord !== "R1" ||
    (cloudR1 === "ready" && claimCoord === "R1" && claimUid === servingClaimUid)) &&
  (servingCoord !== "R2" ||
    (cloudR2 === "ready" && claimCoord === "R2" && claimUid === servingClaimUid)) &&
  (h2Pc === "idle" || (claimCoord === h2Target && claimUid === h2ClaimUid));

// 4. Retry converges without duplicate provisioning (never creates while an instance exists).
export const retryConvergesWithoutDuplicateProvisioning = () => !duplicateCreateAttempted;

// 5. Local pending marker never exists without paired durable cache coordinates.
export const pendingMarkerAlwaysHasCoordinates = () => !infraPending || infraCoord !== "none";

// Only the independent release above may remove an edited claim. Stale
// cleanup must retain both the claim and its local retry coordinates.
export const cleanupPreservesEditedClaim = () =>
  !editedClaimPending || (claimCoord === "R1" && infraCoord === "R1");
