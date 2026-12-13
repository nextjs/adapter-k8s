import { it, expect } from "vitest";
import { summarize, checkPhases } from "../scripts/k3s/lifecycle/executions.mjs";

it("counts both tiers independent of order and preserves same-tier repeats", () => {
  expect(
    summarize("blue pod a\ngreen pod b\nblue pod c\n", [
      "b pool",
      "a edge",
      "b edge",
      "c pool",
      "c pool",
    ]),
  ).toEqual({ edge: 1, pool: 0, both: 1, repeated: 1 });
});
it.each([[], ["b edge"], ["a other"], ["a edge", "b pool"]])(
  "rejects incomplete correlation %#",
  (...events) => {
    expect(() => summarize("blue pod a", events)).toThrow();
  },
);

it("distinguishes a pool-only resolution from a cross-tier repeat", () => {
  expect(summarize("green pod a", ["a pool"])).toEqual({
    edge: 0,
    pool: 1,
    both: 0,
    repeated: 0,
  });
});

it("rejects reuse of a request ID across builds", () => {
  expect(() => summarize("blue pod a\ngreen pod a", ["a edge", "a pool"])).toThrow(
    /duplicate request ID/,
  );
});

const samples = [
  "blue probe-default-1 a edge",
  "blue probe-secondary-1 b edge",
  "green probe-default-2 c pool",
  "blue probe-secondary-1 d pool",
  "green probe-default-2 e edge",
  "green probe-secondary-2 f edge",
  "blue probe-default-1 g pool",
  "blue probe-secondary-1 h pool",
];
it("tracks each pool independently during staggered selector changes", () => {
  expect(checkPhases(samples.join("\n"), true)).toEqual({ default: 4, secondary: 4 });
});
it.each([
  samples.filter((s) => !s.includes("secondary")),
  samples.filter((s) => !s.startsWith("green probe-secondary")),
  [...samples, "ERROR"],
  [...samples, "green probe-default-2 i edge"],
  [...samples, "green probe-unknown-3 i edge"],
])("rejects missing, erroneous, or oscillating responses %#", (...lines) => {
  expect(() => checkPhases(lines.join("\n"), true)).toThrow();
});
