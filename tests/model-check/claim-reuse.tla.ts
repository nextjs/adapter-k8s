// Retry after the provider removed R1 but the claim delete failed.
// Separate hosts have separate local infrastructure.json records.
// Atomic acquisition of a dedicated operation ConfigMap serializes cloud writes.
// Both readers take it before reading the identity. Rejected contenders retry
// from scratch. The model collapses acquisition and that first read.
// "current" is the original unguarded protocol. "touch" increments only RV.
// "expiry" lifts exclusivity after a crash, while a create can still complete.
const policy: string = "exclusive";
let claim: "R1" | "R2" | "none" = "R1";
let rv = 1;
let snapshot = 0;
let cleanup: "idle" | "read" | "absent" | "done" = "idle";
let provision: "idle" | "claimed" | "checked" | "submitted" | "crashed" | "done" = "idle";
let paidR1 = false;
let paidR2 = false;

export const readClaimForCleanup = () => {
  if (
    cleanup === "idle" &&
    (policy === "current" ||
      policy === "touch" ||
      provision === "idle" ||
      provision === "done" ||
      (policy === "expiry" && provision === "crashed"))
  ) {
    snapshot = rv;
    cleanup = "read";
  }
};

export const observeProviderAbsent = () => {
  if (cleanup === "read" && !paidR1) cleanup = "absent";
};

export const deleteObservedClaim = () => {
  if (cleanup === "absent") {
    if (claim === "R1" && rv === snapshot) claim = "none";
    cleanup = "done";
  }
};

export const reuseSameClaim = () => {
  if (
    provision === "idle" &&
    claim === "R1" &&
    (policy === "current" || policy === "touch" || cleanup === "idle" || cleanup === "done")
  ) {
    if (policy === "touch") rv += 1;
    provision = "claimed";
  }
};

export const describeBeforeCreate = () => {
  if (provision === "claimed" && !paidR1) provision = "checked";
};

export const submitCreate = () => {
  if (provision === "checked") provision = "submitted";
};

export const crashDuringCreate = () => {
  if (provision === "submitted") provision = "crashed";
};

// A timeout cannot revoke an in-flight provider write. After a crash,
// recovery requires the operator to verify that the writer has stopped
// and the provider operation has settled before releasing the mutex.
export const createR1 = () => {
  if (provision === "submitted" || provision === "crashed") {
    paidR1 = true;
    provision = "done";
  }
};

// Operator confirmed terminal failure. No late provider completion is possible.
export const recoverAbortedCreate = () => {
  if (provision === "crashed") provision = "done";
};

// A third host with no local R1 coordinates can now acquire a different
// region. No other actor targets R2, so collapse its describe and create.
export const claimAndCreateR2 = () => {
  if (claim === "none") {
    claim = "R2";
    paidR2 = true;
  }
};

export const singlePaidRegion = () => !(paidR1 && paidR2);
