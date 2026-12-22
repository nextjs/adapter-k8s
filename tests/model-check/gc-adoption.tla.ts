// A was displaced when GC listed it. Another promotion can reinstall A
// before the delete reaches the API server.
const preconditioned = true;
let snapshot = 0;
let rv = 1;
let uid = 1;
let snapUid = 0;
let listed = false;
let sent = false;
let done = false;
let adopted = false;
let exists = true;
export const listDisplacedDeployment = () => {
  if (!listed) {
    snapshot = rv;
    snapUid = uid;
    listed = true;
  }
};
export const sendDelete = () => {
  if (listed && !sent) sent = true;
};
export const adoptBuild = () => {
  if (listed && exists && !adopted) {
    rv += 1;
    adopted = true;
  }
};
export const recreateBuild = () => {
  if (listed && !exists) {
    exists = true;
    uid += 1;
    rv += 1;
    adopted = true;
  }
};
export const applyDelete = () => {
  if (sent && !done) {
    if (!preconditioned || (rv === snapshot && uid === snapUid)) exists = false;
    done = true;
  }
};
export const adoptedBuildSurvives = () => !adopted || exists;
