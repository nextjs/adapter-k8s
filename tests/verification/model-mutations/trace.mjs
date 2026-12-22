// TLC2 prints state assignments too. Only named actions cross the boundary
// into Vitest. Never interpret values or executable text from a model log.
import assert from "node:assert/strict";

export function counterexample(log, invariant) {
  const violations = [...log.matchAll(/^Error: Invariant (\w+) is violated\./gm)];
  assert.deepEqual(
    violations.map((m) => m[1]),
    [invariant],
    log,
  );
  const states = log.split(/\r?\n/).filter((line) => line.startsWith("State "));
  assert.equal(states.shift(), "State 1: <Initial predicate>");
  assert(states.length > 0, "No transitions in counterexample");
  return states.map((line, index) => {
    const step = /^State (\d+): <(\w+) line .*?>$/.exec(line);
    assert(step && Number(step[1]) === index + 2, "Invalid trace step: " + line);
    return step[2];
  });
}
