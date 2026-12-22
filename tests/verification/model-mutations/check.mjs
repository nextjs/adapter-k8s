// Apply one fault at a time to disposable model copies. Each fault exercises
// an intended ordering or accounting guarantee, without touching production.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { counterexample } from "./trace.mjs";
import { scenarios } from "./scenarios.mjs";

const [, , mode, logPath] = process.argv;
const replay = mode === "--replay";
assert((!mode || replay) && process.argv.length <= 4, "Usage: check.mjs [--replay [trace.log]]");
const targets = Object.entries(scenarios);
const traces = {};
if (logPath) {
  const log = readFileSync(logPath, "utf8");
  const target = targets.find(([, { invariant }]) =>
    log.includes("Invariant " + invariant + " is violated."),
  );
  assert(target, "No supported replay invariant in " + logPath);
  const [name, { invariant }] = target;
  traces[name] = counterexample(log, invariant);
  console.log(name, invariant, traces[name].join(" → "));
} else {
  const dir = mkdtempSync(join(tmpdir(), "adapter-models-"));
  try {
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    for (const [
      name,
      {
        invariant,
        mutation: [before, after],
      },
    ] of targets) {
      const file = name + ".tla.ts";
      const source = readFileSync(new URL("../../model-check/" + file, import.meta.url), "utf8");
      assert.equal(source.split(before).length, 2, "Review mutation for " + name);
      writeFileSync(join(dir, file), source.replace(before, after));
      const cli = process.env.ADAPTER_K8S_TLA_CLI;
      const result = spawnSync(
        cli ? process.execPath : "tla",
        [...(cli ? [cli] : []), "-noGenerateSpecTE", file],
        { cwd: dir, encoding: "utf8" },
      );
      if (result.error) throw result.error;
      const log = result.stdout + result.stderr;
      const violated = log.match(/Invariant (\w+) is violated/);
      if (violated) {
        const steps = counterexample(log, invariant);
        traces[name] = steps;
        console.log(name, violated[1], steps.join(" → "));
      } else if (result.status === 0 && log.includes("No error has been found")) {
        console.error(name, "SURVIVED");
        process.exitCode = 1;
      } else throw Error(log);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (replay && !process.exitCode) {
  assert.equal(Object.keys(traces).length, logPath ? 1 : targets.length);
  const reportDir = mkdtempSync(join(tmpdir(), "adapter-replay-"));
  try {
    const report = join(reportDir, "results.json");
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const result = spawnSync(
      process.execPath,
      [
        join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        ...new Set(Object.keys(traces).map((name) => scenarios[name].file)),
        "-t",
        "TLA replay: (" + Object.keys(traces).join("|") + ") ",
        "--reporter=default",
        "--reporter=json",
        "--outputFile.json=" + report,
      ],
      {
        cwd: root,
        stdio: "inherit",
        env: { ...process.env, ADAPTER_K8S_MODEL_TRACES: JSON.stringify(traces) },
      },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    if (result.status === 0) {
      // A renamed or skipped test must not leave a generated schedule untested.
      const { testResults } = JSON.parse(readFileSync(report, "utf8"));
      const passed = testResults
        .flatMap((suite) => suite.assertionResults)
        .filter((test) => test.status === "passed")
        .map((test) => /^TLA replay: (\S+) /.exec(test.title)?.[1]);
      assert.deepEqual(passed.sort(), Object.keys(traces).sort(), "Incomplete replay coverage");
    }
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}
