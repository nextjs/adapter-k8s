#!/usr/bin/env node
// Runs every bounded TLA-ts state model under tests/model-check/*.tla.ts.
// Requires Node >= 24 (tla@0.0.22 does not run on Node 20).

import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TLA_PACKAGE = "tla@0.0.22";
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const modelDir = path.join(rootDir, "tests", "model-check");

const major = Number(process.versions.node.split(".")[0]);
if (!Number.isInteger(major) || major < 24) {
  console.error(
    `test:model requires Node 24 or newer (found ${process.versions.node}); ${TLA_PACKAGE} cannot run on Node 20.`,
  );
  process.exit(1);
}

const requested = process.argv.slice(2);
const specs =
  requested.length > 0
    ? requested.map((p) => path.resolve(rootDir, p))
    : readdirSync(modelDir)
        .filter((f) => f.endsWith(".tla.ts"))
        .sort()
        .map((f) => path.join(modelDir, f));

if (specs.length === 0) {
  console.error(`No *.tla.ts models found in ${modelDir}`);
  process.exit(1);
}

const localTlaCli = process.env.ADAPTER_K8S_TLA_CLI;

for (const spec of specs) {
  const rel = path.relative(rootDir, spec);
  console.log(`\n=== Model checking ${rel} ===`);
  const cmd = localTlaCli ? process.execPath : "npx";
  const args = localTlaCli
    ? [localTlaCli, "-noGenerateSpecTE", spec]
    : ["--yes", "--package", TLA_PACKAGE, "tla", "-noGenerateSpecTE", spec];
  const result = spawnSync(cmd, args, { stdio: "inherit", cwd: rootDir });
  if (result.error) {
    console.error(`Failed to execute ${cmd}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

console.log(`\nAll ${specs.length} TLA-ts model(s) passed.`);
