import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { judge, positiveCopy } from "../scripts/e2e-reviewed.mjs";

const original = "test/e2e/app-dir/prerender-encoding/prerender-encoding.test.ts";
const refusal =
  "Failing test passed even though it was supposed to fail. Remove `.failing` to remove error.";
const names = [
  "should respond with the prerendered page correctly",
  "should serve an exact closed catch-all path containing a literal percent",
  "should serve an open catch-all fallback containing a literal percent",
  "should preserve an encoded slash in an exact closed catch-all path",
  "should preserve an encoded slash in an open catch-all fallback",
];
function report(positive = false) {
  const assertionResults = names.map((title, i) => {
    const failed = i >= 3 && !positive;
    return {
      fullName: "prerender-encoding " + title,
      invocations: 1,
      status: failed ? "failed" : "passed",
      failureDetails: failed ? [{ message: refusal }] : [],
      failureMessages: failed
        ? ["Error: " + refusal + "\n    at failingFn (/next/test/lib/gate/runtime.ts:509:14)"]
        : [],
    };
  });
  return {
    wasInterrupted: false,
    numRuntimeErrorTestSuites: 0,
    snapshot: { failure: false },
    numTotalTestSuites: 1,
    numTotalTests: 5,
    numFailedTests: positive ? 0 : 2,
    numPassedTests: positive ? 5 : 3,
    numFailedTestSuites: positive ? 0 : 1,
    numPendingTests: 0,
    numTodoTests: 0,
    success: positive,
    testResults: [
      { name: "/next/" + original, assertionResults, status: positive ? "passed" : "failed" },
    ],
  };
}

it("only accepts the two exact inverted outcomes in a raw report", () => {
  judge(report());
  expect(() => judge(report(true))).toThrow();
  expect(() => judge(report(), original)).toThrow();
  expect(() => positiveCopy(" // @gate !deploy")).toThrow(/Unreviewed/);
});

it.each([
  "skip",
  "missing",
  "duplicate",
  "neighbor",
  "retry",
  "different",
  "extra",
  "stack",
  "hook",
  "interrupted",
  "counts",
  "suite",
])("rejects %s in a reviewed report", (fault) => {
  const r = report();
  const rows = r.testResults[0]!.assertionResults;
  const gate = rows[3]!;
  switch (fault) {
    case "skip":
      gate.status = "pending";
      break;
    case "missing":
      rows.pop();
      break;
    case "duplicate":
      rows[4] = gate;
      break;
    case "neighbor":
      rows[0]!.status = "failed";
      break;
    case "retry":
      gate.invocations++;
      break;
    case "different":
      gate.failureDetails[0]!.message = "deployment failed";
      break;
    case "extra":
      gate.failureMessages.push("another error");
      break;
    case "stack":
      gate.failureMessages[0] = "Error: " + refusal + "\n    at unrelated";
      break;
    case "hook":
      r.numRuntimeErrorTestSuites++;
      break;
    case "interrupted":
      r.wasInterrupted = true;
      break;
    case "counts":
      r.numPassedTests++;
      break;
    case "suite":
      r.testResults[0]!.name += ".another";
      break;
  }
  expect(() => judge(r)).toThrow();
});

// A private fake checkout and stub local runner exercise shell status handling without Next or a cluster.
it.each([
  ["ok", 0],
  ["runner", 37],
  ["cleanup", 1],
  ["deploy", 1],
  ["missing", 1],
  ["sha", 2],
])("reviewed lane handles %s", (fault, code) => {
  const dir = mkdtempSync(join(tmpdir(), "reviewed-"));
  const write = (p: string, data: string) => writeFileSync(join(dir, p), data, { mode: 0o700 });
  try {
    for (const d of [
      "repo/scripts",
      "repo/test",
      "bin",
      ".adapter-k8s-e2e",
      "next/.git",
      "next/node_modules",
      "next/test/e2e/app-dir",
      "archive",
    ]) {
      mkdirSync(join(dir, d), { recursive: true });
    }
    const sha = "22ab07987c4de8e903097dd651c3a8ee99816a2a";
    write(".adapter-k8s-e2e/.prep-done-15b61b4354b14b07", sha);
    write("adapter.tgz", "frozen");
    write("next/test/deploy-tests-manifest.json", "{}");
    write("repo/test/deploy-tests-manifest.adapter-k8s.json", "{}");
    write(
      "bin/git",
      `#!/bin/bash
case "$3" in
  rev-parse) echo "${fault === "sha" ? "other" : sha}" ;;
  archive) tar -cf - -C "$ROOT/archive" . ;;
  diff) exit 0 ;;
  *) exit 99 ;;
esac`,
    );
    const source = "  // @gate !deploy\nbody1\n  // @gate !deploy || !adapter\nbody2\n";
    write("archive/prerender-encoding.test.ts", source);
    copyFileSync("scripts/e2e-reviewed.sh", join(dir, "repo/scripts/e2e-reviewed.sh"));
    // Only pin the synthetic fixture in the temporary copy.
    write(
      "repo/scripts/e2e-reviewed.mjs",
      readFileSync("scripts/e2e-reviewed.mjs", "utf8").replace(
        /const sourceSha = "[a-f0-9]{64}"/,
        'const sourceSha = "' + createHash("sha256").update(source).digest("hex") + '"',
      ),
    );
    write("repo/scripts/e2e-deploy.sh", '[[ "$FAULT" != deploy ]]');
    write("repo/scripts/e2e-cleanup.sh", '[[ "$FAULT" != cleanup ]]');
    write("positive.json", JSON.stringify(report(true)));
    write(
      "repo/scripts/e2e-local.sh",
      `set -euo pipefail
export ADAPTER_DIR="$ROOT/repo"
[[ $2 == v16.5.1 && $NEXT_TEST_RETRIES == 0 && ! -v NEXT_TEST_DEPLOY_URL ]]
f=$(echo "$NEXTJS_DIR"/test/e2e/app-dir/reviewed-*/prerender-encoding.test.ts)
suite=\${f#"$NEXTJS_DIR/"}
[[ $suite =~ $1 && $(cat "$f") == $'\\nbody1\\n\\nbody2' ]]
"$NEXT_TEST_DEPLOY_SCRIPT_PATH" || true
"$NEXT_TEST_CLEANUP_SCRIPT_PATH" || true
if [[ $FAULT != missing ]]; then sed "s|\${ORIGINAL}|$suite|" "$ROOT/positive.json" > "$f.results.json"; fi
if [[ $FAULT == runner ]]; then exit 37; fi`,
    );
    const r = spawnSync("bash", ["repo/scripts/e2e-reviewed.sh"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        NODE_ENV: process.env.NODE_ENV ?? "test",
        PATH: join(dir, "bin") + ":" + process.env.PATH,
        ROOT: dir,
        FAULT: fault,
        ORIGINAL: original,
        ADAPTER_K8S_PREBUILT_TARBALL: join(dir, "adapter.tgz"),
        NEXTJS_DIR: join(dir, "next"),
        NEXT_TEST_DEPLOY_URL: "unrelated",
      },
    });
    expect(r.status, r.stderr).toBe(code);
    expect(readdirSync(join(dir, "next/test/e2e/app-dir"))).toEqual([]);
    expect(r.stdout.includes("Five ordinary passes")).toBe(code === 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
