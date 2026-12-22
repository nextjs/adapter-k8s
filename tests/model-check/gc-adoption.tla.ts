// A was displaced when GC listed it. Another promotion can reinstall A
// before the delete reaches the API server.
const preconditioned = true;
let companion = true;
let companionRv = 1;
let snapCompanionRv = 0;
let deletedDeployment = false;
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
    snapCompanionRv = companionRv;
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
    companion = true;
    companionRv += 1;
  }
};
export const recreateBuild = () => {
  if (listed && !exists) {
    exists = true;
    uid += 1;
    rv += 1;
    adopted = true;
    companion = true;
    companionRv += 1;
  }
};
export const applyDelete = () => {
  if (sent && !done) {
    if (!preconditioned || (rv === snapshot && uid === snapUid)) {
      exists = false;
      deletedDeployment = true;
    }
    done = true;
  }
};
export const adoptedBuildSurvives = () => !adopted || exists;

export const deleteCompanion = () => {
  if (deletedDeployment && (!preconditioned || companionRv === snapCompanionRv)) companion = false;
};
export const adoptedBuildKeepsCompanion = () => !adopted || companion;
