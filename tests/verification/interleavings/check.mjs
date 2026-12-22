import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { counterexample } from "../model-mutations/trace.mjs";

const dir = mkdtempSync(join(tmpdir(), "adapter-interleavings-"));
try {
  for (const [model, invariant, policies] of [
    ["claim-reuse", "singlePaidRegion", ["current", "touch", "exclusive"]],
    ["rollback-hpa", "servingTargetHasAutoscaler", ["current", "cas", "noop", "guarded"]],
  ]) {
    const source = readFileSync(
      new URL(`../../model-check/${model}.tla.ts`, import.meta.url),
      "utf8",
    );
    for (const policy of policies) {
      const file = `${model}-${policy}.tla.ts`;
      const original = model === "claim-reuse" ? "exclusive" : "guarded";
      writeFileSync(
        join(dir, file),
        source.replace(JSON.stringify(original), JSON.stringify(policy)),
      );
      const run = spawnSync(process.env.ADAPTER_K8S_TLA_CLI || "tla", ["-noGenerateSpecTE", file], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60000,
      });
      if (run.error) throw run.error;
      const log = run.stdout + run.stderr;
      if (policy === "exclusive" || policy === "guarded") {
        assert.equal(run.status, 0, log);
        assert.match(log, /Model checking completed. No error has been found/, log);
        console.log(file, "bounded check passed");
      } else {
        console.log(file, counterexample(log, invariant).join(" → "));
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
