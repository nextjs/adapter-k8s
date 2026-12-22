// Bounded model of routing-edge recovery under competing mutations:
//   - src/cutover/edge.ts (readRoutingServingConfig, revertRoutingServiceToBuild, restoreRoutingSpec)
//   - src/cutover/routing-history.ts (readTrustedRoutingRevision)
//   - src/routing-service/index.ts (assertManifestMatchesImage startup parity check)
//
// Models:
//   - Kubernetes Deployment controller with UID (depUid), monotonic resourceVersion (depRv,
//     bumped on BOTH spec patches and status updates), and monotonic generation (depGen, bumped
//     ONLY on spec patches).
//   - Authorized workload revision tuple (image, Secret, arch) + manifest snapshot availability
//     ("present" vs "absent" vs "transientError").
//   - Writer 1 (revertRoutingServiceToBuild B -> A) with ambiguous/in-flight forward PATCH,
//     rollout wait, and ownership-fenced restoreRoutingSpec (UID + generation + RV CAS + rollout).
//   - Writer 2 (competing deploy/recovery moving Deployment to C or recreating the Deployment).

// --- Kubernetes Deployment state ---
let depUid: 1 | 2 = 1;
let depRv = 1;
let depGen = 1;
let depBuild: "B" | "A" | "C" = "B";
let depImage: "imgB" | "imgA" | "imgC" = "imgB";
let depSecret: "secB" | "secA" | "secC" = "secB";
let depArch: "arm64" | "amd64" = "arm64";
let depManifest: "cmB" | "snapA" | "cmC" = "cmB";

// --- Cluster snapshot & provenance state ---
// Chosen non-deterministically at start from "present" | "absent" | "transientError".
let snapMode: "unset" | "present" | "absent" | "transientError" = "unset";
let secretAExists = true;

// --- Writer 1 (revertRoutingServiceToBuild B -> A) ---
let w1Phase:
  | "idle"
  | "readLive"
  | "checkedSnap"
  | "patchSent"
  | "patchFailed"
  | "waitingRollout"
  | "restoreRead"
  | "restorePatchSent"
  | "restoreRollout"
  | "done"
  | "failedRefused"
  | "failedUntouched"
  | "failedAmbiguous"
  | "failedRestored"
  | "failedUnrestored" = "idle";

let w1PriorUid = 0;
let w1PriorRv = 0;
let w1HaveSnap = false;
let w1PatchedGen = 0;
let w1RestoreRv = 0;
let w1RestoreUid = 0;
let w1RestoreRolloutVerified = false;

// In-flight forward PATCH for Writer 1 (ambiguous client timeout while queued at API server).
let w1InFlight = false;
let w1InFlightUid = 0;
let w1InFlightRv = 0;
let w1InFlightHaveSnap = false;

// In-flight restore PATCH for Writer 1 (ambiguous client timeout while queued at API server).
let w1RestoreInFlight = false;

// --- Writer 2 (competing mutation to build C or Deployment recreation) ---
let w2Done = false;
let w2CommittedBuildC = false;
let w2RecreatedUid = false;

// --- Controller status update (bumps depRv without bumping depGen) ---
let controllerStatusTicks = 0;

// --- Safety violation latches (invariants require all false) ---
let imageOnlyOnSnapError = false;
let overwroteNewerDeployment = false;
let falseCleanUntouchedClaim = false;

// Helper: does mounted manifest match the image (production assertManifestMatchesImage)?
function manifestMatchesImage(): boolean {
  return (
    (depImage === "imgA" && depManifest === "snapA") ||
    (depImage === "imgB" && depManifest === "cmB") ||
    (depImage === "imgC" && depManifest === "cmC")
  );
}

// Helper: does the live Deployment match Writer 1's captured prior spec B?
function matchesPriorSpecB(): boolean {
  return (
    depUid === w1PriorUid &&
    depBuild === "B" &&
    depImage === "imgB" &&
    depSecret === "secB" &&
    depArch === "arm64" &&
    depManifest === "cmB"
  );
}

// Helper: can Writer 1's in-flight forward PATCH still commit at the API server?
function w1ForwardPatchStillCommittable(): boolean {
  return w1InFlight && depUid === w1InFlightUid && depRv === w1InFlightRv;
}

// --- Initial environment choice for snapA lookup ---

export const initSnapPresent = () => {
  if (snapMode === "unset") snapMode = "present";
};

export const initSnapAbsent = () => {
  if (snapMode === "unset") snapMode = "absent";
};

export const initSnapTransientError = () => {
  if (snapMode === "unset") snapMode = "transientError";
};

// --- Writer 1: revertRoutingServiceToBuild (B -> A) ---

// Step 1: Read live Deployment config + UID + resourceVersion + generation, and authorize
// target revision tuple (imgA, secA, amd64) from Deployment-owned ReplicaSet history.
export const w1ReadLiveAndHistory = () => {
  if (snapMode !== "unset" && w1Phase === "idle" && depBuild === "B") {
    w1PriorUid = depUid;
    w1PriorRv = depRv;
    w1Phase = "readLive";
  }
};

// Step 2: Check retained manifest snapshot ConfigMap (--ignore-not-found).
//   - transientError (exitCode !== 0) MUST fail closed before patching!
//   - absent (exitCode === 0, empty stdout) allows legacy image-only fallback.
//   - present (exitCode === 0, non-empty stdout) mounts snapA alongside imgA/secA/amd64.
export const w1CheckSnapshot = () => {
  if (w1Phase === "readLive") {
    if (snapMode === "transientError") {
      // Fail closed — never treat a failed kubectl lookup as snapshot absence.
      w1Phase = "failedRefused";
      return;
    }
    if (!secretAExists) {
      w1Phase = "failedRefused";
      return;
    }
    w1HaveSnap = snapMode === "present";
    w1Phase = "checkedSnap";
  }
};

// Step 3: Send strategic-merge PATCH pinned to metadata.uid + metadata.resourceVersion.
export const w1SendForwardPatch = () => {
  if (w1Phase === "checkedSnap") {
    if (!w1HaveSnap && snapMode === "transientError") {
      imageOnlyOnSnapError = true;
    }
    w1InFlight = true;
    w1InFlightUid = w1PriorUid;
    w1InFlightRv = w1PriorRv;
    w1InFlightHaveSnap = w1HaveSnap;
    w1Phase = "patchSent";
  }
};

// Step 3a: API server processes forward PATCH synchronously and replies.
export const apiProcessW1ForwardPatch = () => {
  if (w1Phase === "patchSent" && w1InFlight) {
    if (depUid === w1InFlightUid && depRv === w1InFlightRv) {
      if (w2CommittedBuildC || w2RecreatedUid) {
        overwroteNewerDeployment = true;
      }
      depBuild = "A";
      depImage = "imgA";
      depSecret = "secA";
      depArch = "amd64";
      if (w1InFlightHaveSnap) {
        depManifest = "snapA";
      }
      depGen += 1;
      depRv += 1;
      w1PatchedGen = depGen;
      w1InFlight = false;
      w1Phase = "waitingRollout";
    } else {
      // 409 Conflict / UID mismatch: rejected cleanly before mutating Deployment.
      w1InFlight = false;
      w1Phase = "patchFailed";
    }
  }
};

// Step 3b: Client times out waiting for forward PATCH; request REMAINS in-flight!
export const w1ForwardPatchTimesOut = () => {
  if (w1Phase === "patchSent" && w1InFlight) {
    w1Phase = "patchFailed";
  }
};

// Delayed API server delivery of Writer 1's timed-out forward PATCH.
export const apiDeliverDelayedW1ForwardPatch = () => {
  if (w1InFlight && w1Phase !== "patchSent") {
    if (depUid === w1InFlightUid && depRv === w1InFlightRv) {
      if (w2CommittedBuildC || w2RecreatedUid) {
        overwroteNewerDeployment = true;
      }
      depBuild = "A";
      depImage = "imgA";
      depSecret = "secA";
      depArch = "amd64";
      if (w1InFlightHaveSnap) {
        depManifest = "snapA";
      }
      depGen += 1;
      depRv += 1;
    }
    w1InFlight = false;
  }
};

// Step 3-catch: Verify live Deployment state after a failed forward PATCH!
//   - Only claim "cleanly untouched" when live spec matches priorSpecB AND depRv !== w1PriorRv
//     (proving our RV-pinned patch can NEVER commit late).
//   - If live Deployment changed OR depRv === w1PriorRv (patch could still be in flight),
//     surface ambiguity ("failedAmbiguous") instead of claiming untouched!
export const w1PatchFailedReadback = () => {
  if (w1Phase === "patchFailed") {
    if (matchesPriorSpecB() && depRv !== w1PriorRv) {
      if (w1ForwardPatchStillCommittable()) {
        falseCleanUntouchedClaim = true;
      }
      w1Phase = "failedUntouched";
    } else {
      w1Phase = "failedAmbiguous";
    }
  }
};

// Step 4a: Forward rollout succeeds ONLY when mounted manifest matches image (assertManifestMatchesImage)
// and Deployment is still on A.
export const w1ForwardRolloutOk = () => {
  if (
    w1Phase === "waitingRollout" &&
    depBuild === "A" &&
    depGen === w1PatchedGen &&
    manifestMatchesImage()
  ) {
    w1Phase = "done";
  }
};

// Step 4b: Forward rollout fails/times out (e.g., mismatched manifest on absent snap, crashloop,
// or slow rollout) -> begin ownership-checked restoreRoutingSpec.
export const w1ForwardRolloutFail = () => {
  if (w1Phase === "waitingRollout") {
    w1Phase = "restoreRead";
  }
};

// Step 5a (restoreRoutingSpec): Read live Deployment BEFORE patching!
//   Refuse to restore if:
//   - Deployment UID changed (recreated Deployment), OR
//   - Deployment generation moved past w1PatchedGen (competing spec mutation!), OR
//   - Live build is neither our patched build "A" nor prior "B".
//   Otherwise capture live depRv + depUid for optimistic CAS on the restore PATCH.
export const w1RestoreReadLive = () => {
  if (w1Phase === "restoreRead") {
    if (
      depUid !== w1PriorUid ||
      depGen !== w1PatchedGen ||
      (depBuild !== "A" && depBuild !== "B")
    ) {
      w1Phase = "failedUnrestored";
      return;
    }
    w1RestoreUid = depUid;
    w1RestoreRv = depRv;
    w1RestoreInFlight = true;
    w1Phase = "restorePatchSent";
  }
};

// Step 5b: Apply RV+UID-pinned restore PATCH back to exact priorSpec B.
export const w1ApplyRestorePatch = () => {
  if (w1Phase === "restorePatchSent" && w1RestoreInFlight) {
    if (depUid === w1RestoreUid && depRv === w1RestoreRv) {
      if (w2CommittedBuildC || w2RecreatedUid) {
        overwroteNewerDeployment = true;
      }
      depBuild = "B";
      depImage = "imgB";
      depSecret = "secB";
      depArch = "arm64";
      depManifest = "cmB";
      depGen += 1;
      depRv += 1;
      w1RestoreInFlight = false;
      w1Phase = "restoreRollout";
    } else {
      // Competing mutation or controller update raced between restoreRead and restorePatch:
      // 409 Conflict — do NOT claim restored!
      w1RestoreInFlight = false;
      w1Phase = "failedUnrestored";
    }
  }
};

// Step 5b-timeout: Restore PATCH times out at CLI while remaining in-flight; CLI reports unrestored.
export const w1RestorePatchTimesOut = () => {
  if (w1Phase === "restorePatchSent" && w1RestoreInFlight) {
    w1Phase = "failedUnrestored";
  }
};

// Delayed delivery of timed-out restore PATCH: RV+UID CAS guarantees it can never overwrite C or UID 2.
export const apiDeliverDelayedW1RestorePatch = () => {
  if (w1RestoreInFlight && w1Phase !== "restorePatchSent") {
    if (depUid === w1RestoreUid && depRv === w1RestoreRv) {
      if (w2CommittedBuildC || w2RecreatedUid) {
        overwroteNewerDeployment = true;
      }
      depBuild = "B";
      depImage = "imgB";
      depSecret = "secB";
      depArch = "arm64";
      depManifest = "cmB";
      depGen += 1;
      depRv += 1;
    }
    w1RestoreInFlight = false;
  }
};

// Step 5c: Verify restoration rollout status before claiming recovery succeeded!
export const w1RestoreRolloutOk = () => {
  if (w1Phase === "restoreRollout" && depBuild === "B" && manifestMatchesImage()) {
    w1RestoreRolloutVerified = true;
    w1Phase = "failedRestored";
  }
};

export const w1RestoreRolloutFail = () => {
  if (w1Phase === "restoreRollout") {
    w1RestoreRolloutVerified = false;
    w1Phase = "failedUnrestored";
  }
};

// --- Writer 2: Competing mutations ---

// Competing deploy/recovery patches Deployment to build C (bumps depGen and depRv).
export const w2DeployBuildC = () => {
  if (snapMode !== "unset" && !w2Done) {
    w2Done = true;
    w2CommittedBuildC = true;
    depBuild = "C";
    depImage = "imgC";
    depSecret = "secC";
    depArch = "arm64";
    depManifest = "cmC";
    depGen += 1;
    depRv += 1;
  }
};

// Competing operator deletes & recreates the Deployment with a new UID (depUid = 2).
export const w2RecreateDeployment = () => {
  if (snapMode !== "unset" && !w2Done) {
    w2Done = true;
    w2RecreatedUid = true;
    depUid = 2;
    depBuild = "C";
    depImage = "imgC";
    depSecret = "secC";
    depArch = "arm64";
    depManifest = "cmC";
    depGen = 1;
    depRv += 1;
  }
};

// --- Kubernetes Deployment controller status reconciliation ---
// Bumps depRv WITHOUT bumping depGen (tests that status updates don't break generation tracking
// while still invalidating stale RV-pinned patches).
export const controllerUpdateStatus = () => {
  if (snapMode !== "unset" && controllerStatusTicks < 1) {
    controllerStatusTicks += 1;
    depRv += 1;
  }
};

// --- Safety Invariants ---

// 1. Stale recovery NEVER overwrites a newer deployment (build C or recreated UID).
export const staleRecoveryNeverOverwritesNewer = () => !overwroteNewerDeployment;

// 2. Successful recovery preserves full (image, Secret, arch, manifest) pairing.
export const successfulRecoveryPreservesTuple = () => {
  if (w1Phase === "done") {
    return (
      w2CommittedBuildC ||
      w2RecreatedUid ||
      (depBuild === "A" &&
        depImage === "imgA" &&
        depSecret === "secA" &&
        depArch === "amd64" &&
        depManifest === "snapA")
    );
  }
  if (w1Phase === "failedRestored") {
    return (
      w2CommittedBuildC ||
      w2RecreatedUid ||
      (depBuild === "B" &&
        depImage === "imgB" &&
        depSecret === "secB" &&
        depArch === "arm64" &&
        depManifest === "cmB")
    );
  }
  return true;
};

// 3. Failed snapshot lookup (transient error) NEVER triggers an image-only rollback.
export const failedSnapshotNeverTriggersImageOnly = () =>
  !imageOnlyOnSnapError && !(snapMode === "transientError" && w1InFlight);

// 4. Ambiguous PATCH NEVER claims clean untouched state when the Deployment changed or
//    the in-flight PATCH can still commit.
export const ambiguousPatchNeverClaimsCleanUntouched = () =>
  !falseCleanUntouchedClaim &&
  (w1Phase !== "failedUntouched" ||
    (!w1ForwardPatchStillCommittable() &&
      (w2CommittedBuildC || w2RecreatedUid || matchesPriorSpecB())));

// 5. Claiming "restored" requires verified restoration rollout, not merely a 200 PATCH.
export const restoredClaimRequiresVerifiedRollout = () =>
  w1Phase !== "failedRestored" || w1RestoreRolloutVerified;
