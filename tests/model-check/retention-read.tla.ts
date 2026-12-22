// Tick 0 captures old bytes. Tick 1 expires the reader TTL. Tick 2
// represents a completed projection/drain and standby retirement.
const checkReadAge = true;
let tick = 0;
let reading = false;
let started = -1;
let capturedOld = false;
let projected = false;
let retired = false;
let done = false;
let staleAuthorization = false;
export const startRead = () => {
  if (!reading && !done) {
    reading = true;
    started = tick;
    capturedOld = !projected;
  }
};
export const publishShorterIndex = () => {
  if (!projected && tick === 0) projected = true;
};
export const advance = () => {
  if (tick < 2) tick += 1;
};
export const retireStandby = () => {
  if (projected && tick === 2) retired = true;
};
export const finishRead = () => {
  if (reading) {
    if (capturedOld && retired && (!checkReadAge || tick < started + 1)) staleAuthorization = true;
    reading = false;
    done = true;
  }
};
export const retiredStandbyIsNeverAuthorized = () => !staleAuthorization;
