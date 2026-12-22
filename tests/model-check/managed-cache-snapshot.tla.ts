// A retry has durable coordinates but the provider instance and old claim
// are already gone. A second host can claim the same coordinates while
// the first host is waiting for the provider's NOT_FOUND response.
const snapshotFirst = true;
let read = false;
let absent = false;
let finished = false;
let liveUid = 0;
let snapshotUid = 0;
let claimed = false;

export const readClaim = () => {
  if (!read && (snapshotFirst || absent)) {
    snapshotUid = liveUid;
    read = true;
  }
};

export const observeAbsent = () => {
  if (!absent && (!snapshotFirst || read)) absent = true;
};

export const claimAfterAbsence = () => {
  if (absent && !claimed && !finished) {
    liveUid = 1;
    claimed = true;
  }
};

export const finishCleanup = () => {
  if (read && absent && !finished) {
    if (snapshotUid !== 0 && liveUid === snapshotUid) liveUid = 0;
    finished = true;
  }
};

export const preserveClaimAfterAbsence = () => !claimed || liveUid === 1;
