import { it, expect } from "vitest";
import { summarize } from "../scripts/k3s/lifecycle/executions.mjs";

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
