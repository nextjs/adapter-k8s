// Bounded model of GKE NEG warm-up, late-committing staging PATCH fencing,
// pod overlap label cleanup, NEG health stability, and interrupted resume:
//   - src/cutover/service-selector.ts (replaceServiceSelector, verifyWarmup, unfinishedWarmup)
//   - src/cutover/gke-backends.ts (GkeBackends.discover, GkeBackends.healthy)
//
// Models:
//   - Kubernetes API server for a GKE NEG Service with monotonic resourceVersion (svcRv),
//     Deployment-like identity (svcUid), selector, recovery annotation, and fence annotation.
//   - Delayed / in-flight PATCH delivery (client timeout after sending PATCH while the request
//     is still queued in-flight and may commit later if its RV/UID/selector test still matches).
//   - Outgoing and incoming pods with temporary warm-up labels and mid-warmup pod eviction.
//   - GKE NEG connection-draining gate + consecutive healthy window (STABLE_MS) + stale IP health.
//   - Interrupted crash during overlap followed by `rollback --resume-warmup` racing a newer transition.

// --- Kubernetes Service state ---
let svcUid: 1 | 2 = 1;
let svcRv = 1;
let svcSelector: "old" | "overlap1" | "new" | "other" = "old";
let svcMarker: "none" | "m1" | "m2" = "none";
let svcFence: "none" | "f1" = "none";
let stateGen: 1 | 2 = 1;

// --- Pod state (1 outgoing pod, 1 incoming pod) ---
let oldPodLabel1 = false;
let newPodLabel1 = false;
let oldPodEvicted = false;
let newPodEvicted = false;

// --- GKE NEG backend health state ---
let negDrainingOk = false;
let negHealthy = false;
let stableTicks: 0 | 1 | 2 = 0;

// --- In-flight / delayed PATCHes at the API server ---
let inFlightStage = false;
let inFlightStageRv = 0;
let inFlightStageUid = 0;

let inFlightFence = false;
let inFlightFenceRv = 0;
let inFlightFenceUid = 0;

let inFlightFinal = false;
let inFlightFinalUid = 0;

// --- Primary cutover CLI / Job session ---
let cliPhase:
  | "idle"
  | "labelled"
  | "readForStage"
  | "stageSent"
  | "warming"
  | "finalSent"
  | "stageFailed"
  | "fenceSent"
  | "fenceFailed"
  | "warmupFailed"
  | "finalFailed"
  | "cleaning"
  | "abortedUncertain"
  | "crashed"
  | "done" = "idle";

let cliStageRv = 0;
let cliStageUid = 0;
let cliPromoted = false;
let cliCleanedLabels = false;

// --- Interrupted recovery session (`rollback --resume-warmup`) ---
let resumePhase: "idle" | "warming" | "finalSent" | "done" | "aborted" = "idle";
let resumeExpectedGen = 1;
let resumeExpectedUid = 1;
let resumeStableTicks: 0 | 1 | 2 = 0;

// --- Safety violation latches (invariants require all false) ---
let cleanedWhileStageCommittable = false;
let promotedWithoutFreshVerification = false;
let resumeOverwroteNewer = false;

// Bound non-essential external perturbation steps to keep state space crisp (<3s).
let externalEventUsed = false;

function stagePatchStillCommittable(): boolean {
  return (
    inFlightStage &&
    svcSelector === "old" &&
    svcRv === inFlightStageRv &&
    svcUid === inFlightStageUid
  );
}

// --- Primary cutover lifecycle ---

// Step 1: Discover NEG, list ready outgoing & incoming pods, apply warm-up label to both pods.
export const cliLabelPods = () => {
  if (cliPhase === "idle" && !oldPodEvicted && !newPodEvicted) {
    oldPodLabel1 = true;
    newPodLabel1 = true;
    cliPhase = "labelled";
  }
};

// Step 2: Re-read live Service right before staging to capture resourceVersion and UID
// (verifies selector === "old" and no unfinishedWarmup marker).
export const cliReadServiceBeforeStage = () => {
  if (cliPhase === "labelled" && svcSelector === "old" && svcMarker === "none") {
    cliStageRv = svcRv;
    cliStageUid = svcUid;
    cliPhase = "readForStage";
  }
};

// Step 2-abort: If Service already changed before staging, skip staging and clean up labels.
export const cliAbortBeforeStage = () => {
  if (cliPhase === "labelled" && (svcSelector !== "old" || svcMarker !== "none")) {
    cliPhase = "cleaning";
  }
};

// Step 3: Send RV+UID-fenced staging PATCH:
//   test /spec/selector == old, test /metadata/resourceVersion == cliStageRv,
//   test /metadata/uid == cliStageUid, replace selector = overlap1, add marker = m1.
export const cliSendStagingPatch = () => {
  if (cliPhase === "readForStage") {
    inFlightStage = true;
    inFlightStageRv = cliStageRv;
    inFlightStageUid = cliStageUid;
    cliPhase = "stageSent";
  }
};

// Step 3a (normal): API server applies in-flight staging PATCH and CLI receives exitCode 0.
export const apiApplyStageReplyOk = () => {
  if (cliPhase === "stageSent" && inFlightStage) {
    if (svcSelector === "old" && svcRv === inFlightStageRv && svcUid === inFlightStageUid) {
      svcSelector = "overlap1";
      svcMarker = "m1";
      svcRv += 1;
      inFlightStage = false;
      cliPhase = "warming";
    } else {
      // Deterministic server rejection (e.g., RV or selector changed concurrently).
      inFlightStage = false;
      cliPhase = "stageFailed";
    }
  }
};

// Step 3b (timeout): CLI times out waiting for staging PATCH; request REMAINS in-flight!
export const cliStagePatchTimesOut = () => {
  if (cliPhase === "stageSent" && inFlightStage) {
    cliPhase = "stageFailed";
  }
};

// Delayed API server delivery of an in-flight staging PATCH at any later point!
export const apiDeliverDelayedStagePatch = () => {
  if (inFlightStage && cliPhase !== "stageSent") {
    if (svcSelector === "old" && svcRv === inFlightStageRv && svcUid === inFlightStageUid) {
      svcSelector = "overlap1";
      svcMarker = "m1";
      svcRv += 1;
    }
    inFlightStage = false;
  }
};

// --- Staging failure catch & fencing protocol ---

// Catch readback after staging failure:
//   - If selector === "old" and marker === "none":
//     - If svcRv !== cliStageRv (RV already moved past the in-flight PATCH's RV precondition):
//       safe to clean up labels!
//     - If svcRv === cliStageRv: DO NOT clean up labels! Send atomic fence PATCH to bump svcRv.
//   - If selector === "overlap1": restore overlap1 -> old (clears marker, bumps svcRv).
//   - Otherwise (another selector/marker): leave labels in place and return uncertain.
export const cliStageFailedReadback = () => {
  if (cliPhase === "stageFailed") {
    if (svcSelector === "old" && svcMarker === "none" && svcUid === cliStageUid) {
      if (svcRv !== cliStageRv) {
        cliPhase = "cleaning";
      } else {
        inFlightFence = true;
        inFlightFenceRv = cliStageRv;
        inFlightFenceUid = cliStageUid;
        cliPhase = "fenceSent";
      }
    } else if (svcSelector === "overlap1" && svcMarker === "m1" && svcUid === cliStageUid) {
      // Delayed staging PATCH already committed before readback; restore overlap -> old.
      cliPhase = "warmupFailed";
    } else {
      cliPhase = "abortedUncertain";
    }
  }
};

// Fence PATCH completes cleanly: atomically tests selector==old && rv==cliStageRv && uid==cliStageUid,
// adds fence annotation, and bumps svcRv so any delayed staging PATCH is permanently invalidated!
export const apiApplyFenceReplyOk = () => {
  if (cliPhase === "fenceSent" && inFlightFence) {
    if (svcSelector === "old" && svcRv === inFlightFenceRv && svcUid === inFlightFenceUid) {
      svcFence = "f1";
      svcRv += 1;
      inFlightFence = false;
      cliPhase = "cleaning";
    } else {
      // Rejected (e.g., delayed staging PATCH committed right before fence!) -> re-read!
      inFlightFence = false;
      cliPhase = "fenceFailed";
    }
  }
};

// Fence PATCH times out (remains in flight) -> CLI re-reads Service.
export const cliFencePatchTimesOut = () => {
  if (cliPhase === "fenceSent" && inFlightFence) {
    cliPhase = "fenceFailed";
  }
};

// Delayed delivery of in-flight fence PATCH.
export const apiDeliverDelayedFencePatch = () => {
  if (inFlightFence && cliPhase !== "fenceSent") {
    if (svcSelector === "old" && svcRv === inFlightFenceRv && svcUid === inFlightFenceUid) {
      svcFence = "f1";
      svcRv += 1;
    }
    inFlightFence = false;
  }
};

// Re-read after failed/timed-out fence PATCH:
//   - If selector === "overlap1" -> restore overlap -> old.
//   - If selector === "old" && marker === "none" && svcRv !== cliStageRv -> fenced, safe to clean!
//   - Otherwise (svcRv still === cliStageRv or unknown) -> refuse cleanup, stay uncertain!
export const cliFenceFailedReadback = () => {
  if (cliPhase === "fenceFailed") {
    if (svcSelector === "overlap1" && svcMarker === "m1" && svcUid === cliStageUid) {
      cliPhase = "warmupFailed";
    } else if (
      svcSelector === "old" &&
      svcMarker === "none" &&
      svcUid === cliStageUid &&
      svcRv !== cliStageRv
    ) {
      cliPhase = "cleaning";
    } else {
      cliPhase = "abortedUncertain";
    }
  }
};

// --- NEG warm-up polling & health stability ---

export const gkeEnableDrainingAndHealth = () => {
  if ((cliPhase === "warming" || resumePhase === "warming") && (!negDrainingOk || !negHealthy)) {
    negDrainingOk = true;
    negHealthy = true;
  }
};

export const gkeLoseHealth = () => {
  if ((cliPhase === "warming" || resumePhase === "warming") && negHealthy) {
    negHealthy = false;
  }
};

// Poll during primary warm-up: requires checkIncoming (!newPodEvicted) + draining >= 60s + healthy.
export const cliPollHealth = () => {
  if (cliPhase === "warming" && stableTicks < 2) {
    if (newPodEvicted) {
      stableTicks = 0;
      cliPhase = "warmupFailed";
      return;
    }
    if (negDrainingOk && negHealthy) {
      stableTicks = stableTicks === 0 ? 1 : 2;
    } else {
      stableTicks = 0;
    }
  }
};

// Warm-up bounded timeout -> abort and restore overlap -> old.
export const cliWarmupTimeout = () => {
  if (cliPhase === "warming") {
    cliPhase = "warmupFailed";
  }
};

// Process / Job crashes during overlap (leaves overlap1 + m1 + pod labels intact for resume).
export const cliCrashDuringWarmup = () => {
  if (cliPhase === "warming") {
    cliPhase = "crashed";
  }
};

// Final promotion check: re-verifies pod identity (!newPodEvicted) after STABLE_MS (stableTicks === 2).
export const cliSendFinalPatch = () => {
  if (cliPhase === "warming" && stableTicks === 2) {
    if (newPodEvicted) {
      cliPhase = "warmupFailed";
      return;
    }
    if (!negDrainingOk) {
      promotedWithoutFreshVerification = true;
    }
    inFlightFinal = true;
    inFlightFinalUid = cliStageUid;
    cliPhase = "finalSent";
  }
};

export const apiApplyFinalReplyOk = () => {
  if (cliPhase === "finalSent" && inFlightFinal) {
    if (svcSelector === "overlap1" && svcMarker === "m1" && svcUid === inFlightFinalUid) {
      svcSelector = "new";
      svcMarker = "none";
      svcRv += 1;
      inFlightFinal = false;
      cliPromoted = true;
      cliPhase = "cleaning";
    } else {
      inFlightFinal = false;
      cliPhase = "finalFailed";
    }
  }
};

export const cliFinalPatchTimesOut = () => {
  if (cliPhase === "finalSent" && inFlightFinal) {
    cliPhase = "finalFailed";
  }
};

export const apiDeliverDelayedFinalPatch = () => {
  if (inFlightFinal && cliPhase !== "finalSent") {
    if (svcSelector === "overlap1" && svcMarker === "m1" && svcUid === inFlightFinalUid) {
      svcSelector = "new";
      svcMarker = "none";
      svcRv += 1;
    }
    inFlightFinal = false;
  }
};

// Catch readback after final PATCH failure:
//   - If selector === "new" && uid matches && no unfinishedWarmup -> promotion succeeded! Clean up.
//   - If selector === "overlap1" -> restore overlap1 -> old (clears marker, invalidates inFlightFinal).
//   - Otherwise -> retain labels, return uncertain.
export const cliFinalFailedReadback = () => {
  if (cliPhase === "finalFailed") {
    if (svcSelector === "new" && svcMarker === "none" && svcUid === cliStageUid) {
      cliPromoted = true;
      cliPhase = "cleaning";
    } else if (svcSelector === "overlap1" && svcMarker === "m1" && svcUid === cliStageUid) {
      cliPhase = "warmupFailed";
    } else {
      cliPhase = "abortedUncertain";
    }
  }
};

// Restore overlap1 -> old with clearRecovery (succeeds or fails).
export const cliRestoreOverlapOk = () => {
  if (cliPhase === "warmupFailed") {
    if (svcSelector === "overlap1" && svcMarker === "m1" && svcUid === cliStageUid) {
      svcSelector = "old";
      svcMarker = "none";
      svcRv += 1;
      cliPhase = "cleaning";
    } else {
      cliPhase = "abortedUncertain";
    }
  }
};

export const cliRestoreOverlapFail = () => {
  if (cliPhase === "warmupFailed") {
    cliPhase = "abortedUncertain";
  }
};

// Cleanup removes temporary warm-up labels from both pods (only reached when safe!).
export const cliCleanupLabels = () => {
  if (cliPhase === "cleaning") {
    if (stagePatchStillCommittable()) {
      cleanedWhileStageCommittable = true;
    }
    oldPodLabel1 = false;
    newPodLabel1 = false;
    cliCleanedLabels = true;
    cliPhase = cliPromoted ? "done" : "abortedUncertain";
  }
};

// --- External events (evictions & competing newer transitions) ---

// Incoming or outgoing pod evicted while GKE health may still report its old IP healthy.
export const evictIncomingPod = () => {
  if (
    !externalEventUsed &&
    !newPodEvicted &&
    (cliPhase === "warming" || resumePhase === "warming")
  ) {
    externalEventUsed = true;
    newPodEvicted = true;
    newPodLabel1 = false;
  }
};

export const evictOutgoingPodDuringResume = () => {
  if (!externalEventUsed && !oldPodEvicted && resumePhase === "warming") {
    externalEventUsed = true;
    oldPodEvicted = true;
    oldPodLabel1 = false;
  }
};

// Competing writer mutates Service selector before or during staging (invalidates cliStageRv).
export const competingMutationDuringStage = () => {
  if (
    !externalEventUsed &&
    svcSelector === "old" &&
    (cliPhase === "labelled" || cliPhase === "readForStage" || cliPhase === "stageSent")
  ) {
    externalEventUsed = true;
    svcSelector = "other";
    svcRv += 1;
  }
};

// Competing writer completes a newer transition or recreates the Service during interrupted overlap
// (including right between resume's confirmState check and its final PATCH hitting the API server!).
export const competingTransitionDuringCrash = () => {
  if (
    !externalEventUsed &&
    cliPhase === "crashed" &&
    (resumePhase === "idle" || resumePhase === "warming" || resumePhase === "finalSent")
  ) {
    externalEventUsed = true;
    svcSelector = "other";
    svcMarker = "none";
    stateGen = 2;
    svcRv += 1;
  }
};

export const competingRecreateService = () => {
  if (
    !externalEventUsed &&
    cliPhase === "crashed" &&
    (resumePhase === "idle" || resumePhase === "warming" || resumePhase === "finalSent")
  ) {
    externalEventUsed = true;
    svcUid = 2;
    svcSelector = "other";
    svcMarker = "m2";
    stateGen = 2;
    svcRv += 1;
  }
};

// --- Interrupted resume (`rollback --resume-warmup`) ---

export const resumeVerifyAndStart = () => {
  if (
    cliPhase === "crashed" &&
    resumePhase === "idle" &&
    svcSelector === "overlap1" &&
    svcMarker === "m1" &&
    svcUid === 1 &&
    !oldPodEvicted &&
    !newPodEvicted &&
    oldPodLabel1 &&
    newPodLabel1
  ) {
    resumeExpectedGen = stateGen;
    resumeExpectedUid = svcUid;
    resumeStableTicks = 0;
    resumePhase = "warming";
  }
};

export const resumePollHealth = () => {
  if (resumePhase === "warming" && resumeStableTicks < 2) {
    if (newPodEvicted || !newPodLabel1) {
      // Failed resume MUST leave existing overlap and labels untouched!
      resumePhase = "aborted";
      return;
    }
    if (negDrainingOk && negHealthy) {
      resumeStableTicks = resumeStableTicks === 0 ? 1 : 2;
    } else {
      resumeStableTicks = 0;
    }
  }
};

// Resume promotion step 1: confirmState (stateGen === resumeExpectedGen) + re-check outgoing &
// incoming pods -> send final CAS PATCH (test selector==overlap1 && uid==resumeExpectedUid && marker==m1).
export const resumeCheckAndSendFinal = () => {
  if (resumePhase === "warming" && resumeStableTicks === 2) {
    if (
      stateGen !== resumeExpectedGen ||
      oldPodEvicted ||
      newPodEvicted ||
      !oldPodLabel1 ||
      !newPodLabel1
    ) {
      resumePhase = "aborted";
      return;
    }
    resumePhase = "finalSent";
  }
};

// Resume promotion step 2: API server evaluates the final CAS PATCH.
// Even if a competing transition happened right after confirmState, the CAS on
// (selector === "overlap1" && marker === "m1" && uid === resumeExpectedUid) rejects cleanly!
export const apiApplyResumeFinal = () => {
  if (resumePhase === "finalSent") {
    if (svcSelector === "overlap1" && svcMarker === "m1" && svcUid === resumeExpectedUid) {
      if (stateGen !== resumeExpectedGen) {
        resumeOverwroteNewer = true;
      }
      svcSelector = "new";
      svcMarker = "none";
      svcRv += 1;
      oldPodLabel1 = false;
      newPodLabel1 = false;
      resumePhase = "done";
    } else {
      resumePhase = "aborted";
    }
  }
};

// --- Safety Invariants ---

// 1. A live overlap1 selector ALWAYS has matching labelled pod capacity (never stripped by cleanup).
export const liveOverlapAlwaysHasLabelledCapacity = () =>
  svcSelector !== "overlap1" ||
  ((oldPodEvicted || oldPodLabel1) && (newPodEvicted || newPodLabel1));

// 2. Cleanup NEVER strips warm-up labels while an in-flight staging PATCH can still commit,
//    and applying the fence annotation always advances svcRv past the initial revision.
export const cleanupNeverStripsLabelsForCommittableStaging = () =>
  !cleanedWhileStageCommittable &&
  (svcFence === "none" || svcRv > 1) &&
  (!stagePatchStillCommittable() || (oldPodLabel1 && (newPodEvicted || newPodLabel1)));

// 3. Final promotion requires verified pod identities and stable NEG health (with draining enabled).
export const finalPromotionRequiresVerifiedHealth = () =>
  !promotedWithoutFreshVerification &&
  (!cliPromoted || (stableTicks === 2 && negDrainingOk)) &&
  (resumePhase !== "done" || (resumeStableTicks === 2 && negDrainingOk));

// 4. Interrupted recovery NEVER overwrites a newer transition or recreated Service.
export const interruptedRecoveryNeverOverwritesNewer = () =>
  !resumeOverwroteNewer &&
  !(resumePhase === "done" && (stateGen !== resumeExpectedGen || svcUid !== resumeExpectedUid));

// 5. Successful completion leaves no stray recovery marker or warm-up labels.
export const cleanTerminalCompletion = () =>
  (cliPhase !== "done" ||
    (svcMarker === "none" && !oldPodLabel1 && !newPodLabel1 && cliCleanedLabels)) &&
  (resumePhase !== "done" || (svcMarker === "none" && !oldPodLabel1 && !newPodLabel1));
