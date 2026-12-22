// Start at B serving and A awaiting cleanup. The state generation stays
// unchanged until rollback commits. Split the reads and writes in gc.ts
// and run.ts that the lifecycle model treats as atomic transitions.
const policy: string = "guarded";
let cleanup: "idle" | "read" | "sent" | "done" = "idle";
let rollback: "idle" | "protected" | "seen" | "ready" | "serving" = "idle";
let hpa = true;
let rv = 1;
let snapshot = 0;
let widenFailed = false;

export const readOwnedHpa = () => {
  if (cleanup === "idle" && rollback === "idle") {
    snapshot = rv;
    cleanup = "read";
  }
};

export const sendDeleteAfterStateCheck = () => {
  if (cleanup === "read" && rollback !== "serving") cleanup = "sent";
};

export const applyDelete = () => {
  if (cleanup === "sent") {
    if (policy === "current" || snapshot === rv) hpa = false;
    cleanup = "done";
  }
};

export const protectAndWakeA = () => {
  if (rollback === "idle") rollback = "protected";
};

export const lookupAutoscaler = () => {
  if (rollback === "protected") {
    if (hpa) rollback = "seen";
    else {
      // Only one cleanup attempt. Once deleted, recreating is safe.
      hpa = true;
      rv += 1;
      rollback = "ready";
    }
  }
};

export const widenAutoscaler = () => {
  if (rollback === "seen") {
    if (hpa) {
      // Explore an already-wide HPA whose PATCH leaves the version unchanged.
      if (policy !== "noop") rv += 1;
    } else if (policy === "guarded" || policy === "noop") {
      // A fresh read confirms absence. Recreate before switching traffic.
      hpa = true;
      rv += 1;
    } else widenFailed = true;
    // The original failed PATCH logged a warning and continues.
    if (!widenFailed || (policy !== "guarded" && policy !== "noop")) rollback = "ready";
  }
};

export const switchToA = () => {
  if (rollback === "ready") rollback = "serving";
};

export const servingTargetHasAutoscaler = () => rollback !== "serving" || hpa;
