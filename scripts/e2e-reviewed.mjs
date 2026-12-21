// A narrow pilot. Changing the Next ref requires reviewing both the test source and gate semantics.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const original = "test/e2e/app-dir/prerender-encoding/prerender-encoding.test.ts";
const sourceSha = "ae7c3fd30a2f2ad8821626434b5031cee570f9f6e7863997b054b4b83fd952cd";
const refusal =
  "Failing test passed even though it was supposed to fail. Remove `.failing` to remove error.";
const controls = [
  "should respond with the prerendered page correctly",
  "should serve an exact closed catch-all path containing a literal percent",
  "should serve an open catch-all fallback containing a literal percent",
];
const reviewed = [
  "should preserve an encoded slash in an exact closed catch-all path",
  "should preserve an encoded slash in an open catch-all fallback",
];
const names = [...controls, ...reviewed].map((title) => "prerender-encoding " + title);

function requireEvidence(condition, reason) {
  if (!condition) throw new Error(reason);
}

// Preserve the source line numbers. Only remove the two known inversions in a disposable copy.
export function positiveCopy(source) {
  const digest = createHash("sha256").update(source).digest("hex");
  requireEvidence(digest === sourceSha, "Unreviewed prerender-encoding source");
  return source.replace(/^  \/\/ @gate !deploy(?: \|\| !adapter)?$/gm, "");
}

function isRefusal(row) {
  const messages = row.failureMessages;
  if (
    row.status !== "failed" ||
    messages?.length !== 1 ||
    typeof messages[0] !== "string" ||
    row.failureDetails?.length !== 1 ||
    row.failureDetails[0]?.message !== refusal
  )
    return false;
  const [first, ...stack] = messages[0].split("\n");
  return (
    first === "Error: " + refusal &&
    stack.every((line) => /^ +at /.test(line)) &&
    stack.some((line) => line.includes("/test/lib/gate/runtime.ts:"))
  );
}

// Raw Jest success for a static false @gate means the body failed. Archived reports can
// demonstrate the symptom, but cannot establish the runner exit, checkout or cleanup.
export function judge(report, positiveSuite) {
  const raw = positiveSuite === undefined;
  const suite = raw ? original : positiveSuite;
  const result = report?.testResults?.[0];
  requireEvidence(
    report?.wasInterrupted === false &&
      report.numRuntimeErrorTestSuites === 0 &&
      report.snapshot?.failure === false &&
      report.numTotalTestSuites === 1 &&
      report.testResults?.length === 1 &&
      result?.name?.endsWith("/" + suite),
    "Missing or invalid suite",
  );
  const rows = result.assertionResults;
  requireEvidence(Array.isArray(rows) && rows.length === names.length, "Expected five assertions");
  for (const [i, name] of names.entries()) {
    const matches = rows.filter((row) => row.fullName === name);
    const row = matches[0];
    requireEvidence(
      matches.length === 1 && row.invocations === 1,
      "Missing, duplicated or retried assertion",
    );
    const ok =
      raw && i >= controls.length
        ? isRefusal(row)
        : row.status === "passed" &&
          row.failureDetails?.length === 0 &&
          row.failureMessages?.length === 0;
    requireEvidence(ok, "Unexpected outcome for " + name);
  }
  const failures = raw ? reviewed.length : 0;
  requireEvidence(
    report.numTotalTests === names.length &&
      report.numFailedTests === failures &&
      report.numPassedTests === names.length - failures &&
      report.numFailedTestSuites === Number(raw) &&
      report.numPendingTests === 0 &&
      report.numTodoTests === 0 &&
      report.success === !raw &&
      result.status === (raw ? "failed" : "passed"),
    "Inconsistent Jest totals",
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , command, file, suite] = process.argv;
  if (command === "prepare" && file && !suite) {
    process.stdout.write(positiveCopy(readFileSync(file, "utf8")));
  } else if (command === "inspect" && file && !suite) {
    judge(JSON.parse(readFileSync(file, "utf8")));
    console.log(
      "Two exact Jest inversions and three controls observed. Diagnostic only, no run verdict.",
    );
  } else if (command === "verify" && file && suite) {
    judge(JSON.parse(readFileSync(file, "utf8")), suite);
  } else {
    throw new Error("Usage: node scripts/e2e-reviewed.mjs inspect <original-suite.results.json>");
  }
}
