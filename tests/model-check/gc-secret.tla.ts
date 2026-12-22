// GC has a valid reference snapshot for A/B. A newer deploy installs C
// before the Secret list returns. Only displaced D belongs to this sweep.
const restrictToDisplaced = true;
let referencesRead = false;
let installed = false;
let listed = false;
let deleted = false;
export const readReferences = () => {
  if (!referencesRead) referencesRead = true;
};
export const installC = () => {
  if (referencesRead && !listed) installed = true;
};
export const listSecrets = () => {
  if (referencesRead && installed) listed = true;
};
export const prune = () => {
  if (listed && !restrictToDisplaced) deleted = true;
};
export const newDeploymentKeepsSecret = () => !installed || !deleted;
