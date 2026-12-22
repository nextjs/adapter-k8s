// B serves two pools. First rollback to A fails on its second Service.
// A second rollback can adopt a mixed snapshot as a retry before undo lands.
let first: "start" | "partial" | "undo" | "done" = "start";
let retry: "idle" | "snapshot" | "one" | "both" | "committed" = "idle";
const preserveEdgeOnRejectedUndo = true;
let edgeA = true;
let undoRejected = false;
let adopted = false;
let oneA = false;
let twoA = false;
let replicasB = 2;
export const switchFirstPool = () => {
  if (first === "start") {
    oneA = true;
    first = "partial";
  }
};
export const secondPatchFailsAndUndoSent = () => {
  if (first === "partial" && !twoA) first = "undo";
};
export const retrySnapshotsMixedSelectors = () => {
  if (first === "undo" && retry === "idle") retry = "snapshot";
};
export const retryAdoptsFirstPool = () => {
  if (retry === "snapshot" && oneA) {
    adopted = true;
    retry = "one";
  }
};
export const retrySwitchesSecondPool = () => {
  if (retry === "one") {
    twoA = true;
    retry = "both";
  }
};
export const retryCommitsAndScalesDown = () => {
  if (retry === "both") {
    retry = "committed";
    replicasB = 0;
  }
};
export const delayedUndo = () => {
  if (first === "undo" && oneA && !adopted) {
    oneA = false;
    first = "done";
  }
};
export const rejectDelayedUndo = () => {
  if (first === "undo" && adopted) {
    undoRejected = true;
    first = "done";
  }
};
export const restoreOldEdge = () => {
  if (undoRejected && !preserveEdgeOnRejectedUndo) edgeA = false;
};
export const committedRetryKeepsEdge = () => retry !== "committed" || edgeA;
export const activeSelectorsHaveCapacity = () => replicasB > 0 || (oneA && twoA);
