import assert from "node:assert/strict";

// A pool can switch before its peer. Enforce monotonic progress separately
// so the other pool cannot mask a missing or oscillating revision.
export function checkPhases(samples, secondary) {
  const phases = new Map([["default", []]]);
  if (secondary) phases.set("secondary", []);
  const counts = {};
  for (const line of samples.trim().split("\n")) {
    const [version, pod] = line.split(" ");
    const pool = pod?.match(/^probe-(default|secondary)-/)?.[1];
    const history = phases.get(pool);
    assert.ok(history, "unexpected sample: " + line);
    if (history.at(-1) !== version) history.push(version);
    counts[pool] = (counts[pool] ?? 0) + 1;
  }
  for (const [pool, history] of phases) {
    assert.deepEqual(history, ["blue", "green", "blue"], pool + " transitions");
  }
  return counts;
}

export function summarize(samples, events) {
  const byId = new Map();
  for (const sample of samples.trim().split("\n")) {
    const id = sample.split(" ")[2];
    assert.ok(id && !byId.has(id), "missing or duplicate request ID");
    byId.set(id, []);
  }
  for (const event of events) {
    const [id, tier] = event.split(" ");
    assert.ok(byId.has(id) && (tier === "edge" || tier === "pool"), "unexpected middleware event");
    byId.get(id).push(tier);
  }
  const counts = { edge: 0, pool: 0, both: 0, repeated: 0 };
  for (const tiers of byId.values()) {
    assert.ok(tiers.length, "missing middleware event");
    if (new Set(tiers).size !== tiers.length) counts.repeated++;
    else if (tiers.length === 2) counts.both++;
    else counts[tiers[0]]++;
  }
  return counts;
}
