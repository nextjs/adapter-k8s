import { readFileSync } from "node:fs";
import { scenarios } from "./scenarios.mjs";
import { expect, it } from "vitest";
import { counterexample } from "./trace.mjs";

const trace = [
  "Error: Invariant preserved is violated.",
  "State 1: <Initial predicate>",
  "State 2: <readClaim line 1, col 1 to line 1, col 8 of module ProgramCode>",
  "State 3: <finishCleanup line 2, col 1 to line 2, col 8 of module ProgramCode>",
].join("\r\n");

it("extracts actions in TLC order and rejects a different invariant or missing state", () => {
  expect(counterexample(trace, "preserved")).toEqual(["readClaim", "finishCleanup"]);
  expect(() => counterexample(trace, "different")).toThrow();
  expect(() => counterexample(trace.replace("State 3", "State 4"), "preserved")).toThrow();
});

it("keeps each saved replay tied to its model actions and a single mutation site", () => {
  for (const [name, { invariant, mutation, steps }] of Object.entries(scenarios)) {
    const source = readFileSync(
      new URL(`../../model-check/${name}.tla.ts`, import.meta.url),
      "utf8",
    );
    expect(source.split(mutation[0]!), name).toHaveLength(2);
    for (const symbol of [invariant, ...steps]) {
      expect(source, name).toContain(`export const ${symbol} =`);
    }
  }
});
