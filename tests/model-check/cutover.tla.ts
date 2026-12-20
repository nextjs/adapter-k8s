// Bounded model of one two-Service promotion. A is serving, B and C are
// competing builds. Each exported mutator is a possible next action. A crash
// leaves the durable selectors and state unchanged, so any action may run on
// a retry. This models the ordering and compare-and-swap checks in
// src/cutover/run.ts and src/cutover/traffic.ts, not their Kubernetes I/O.

let readyB = false;
let readyC = false;
let activeB = true;
let activeC = true;
let firstService: "A" | "B" | "C" = "A";
let secondService: "A" | "B" | "C" = "A";
let committed: "A" | "B" | "C" = "A";

export const verifyB = () => {
  readyB = true;
};
export const verifyC = () => {
  readyC = true;
};
export const interruptB = () => {
  activeB = false;
};
export const interruptC = () => {
  activeC = false;
};

// The first selector's old-value check lets only one candidate start a
// cutover. The second may still be A after an interruption.
export const switchBFirst = () => {
  if (activeB && readyB && committed === "A" && firstService === "A") firstService = "B";
};
export const switchCFirst = () => {
  if (activeC && readyC && committed === "A" && firstService === "A") firstService = "C";
};
export const switchBSecond = () => {
  if (activeB && readyB && committed === "A" && firstService === "B" && secondService === "A") {
    secondService = "B";
  }
};
export const switchCSecond = () => {
  if (activeC && readyC && committed === "A" && firstService === "C" && secondService === "A") {
    secondService = "C";
  }
};

// A failed state write changes nothing. A retry can commit only after both
// selectors identify the same candidate. A partial split is held for repair.
export const commitB = () => {
  if (committed === "A" && firstService === "B" && secondService === "B") committed = "B";
};
export const commitC = () => {
  if (committed === "A" && firstService === "C" && secondService === "C") committed = "C";
};

export const onlyReadyBuildsServe = () =>
  ((firstService !== "B" && secondService !== "B") || readyB) &&
  ((firstService !== "C" && secondService !== "C") || readyC);
export const commitFollowsCompleteSwitch = () =>
  committed === "A" || (firstService === committed && secondService === committed);
export const competingBuildsNeverSplitTraffic = () =>
  !(firstService === "B" && secondService === "C") &&
  !(firstService === "C" && secondService === "B");
