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
const bundle = "should only bundle the selected metadata resolution implementation";
const metadataCases = [
  bundle,
  "should only insert metadata once for parallel routes when slots match",
  "should only insert metadata once for parallel routes when there is a missing slot",
  "should still render metadata if children is not rendered in parallel routes layout",
];
const parallelCases = [
  "should prefer children when it defines metadata",
  "should prefer a named slot when children does not define metadata",
  "should ignore metadata errors from unrendered slots",
  "should start generators in every branch before their parent resolves",
  "should replay a viewport error without waiting for metadata in the same outlet",
  "should prefer the deeper named slot metadata",
  "should use lexical slot order to break depth ties",
  "should prefer a real named slot over an implicit children fallback",
];
const rscCases = [
  "serves HTML for documents and invalid RSC header values",
  "handles a missing discriminator according to the configured policy",
  "handles a wrong discriminator according to the configured policy",
  "advertises HTML versus RSC variability to caches",
  ...[
    "/",
    "/api/ping",
    "/handler",
    "/marker.txt",
    "an advertised framework chunk",
    "image optimization",
  ].map((target) => "runs Proxy without a matcher on " + target),
  "corrects a missing segment-prefetch discriminator without losing request context",
];

// Keep the complete list of neighboring cases. A missing describe.each variant or a renamed
// test must be a failure even if the upstream runner exits successfully.
const plans = {
  "prerender-encoding": {
    directory: "test/e2e/app-dir/prerender-encoding",
    sourceSha,
    deployments: 1,
    names: [...controls, ...reviewed].map((title) => "prerender-encoding " + title),
  },
  "metadata-streaming-parallel-routes": {
    directory: "test/e2e/app-dir/metadata-streaming-parallel-routes",
    sourceSha: "84ffd2d78c4f23925e27d1604f2ea26190bbe5afb892465cb72773e9025c2791",
    deployments: 2,
    names: [false, true].flatMap((enabled) =>
      [...metadataCases, ...(enabled ? parallelCases : [])].map(
        (title) => `app-dir - metadata-streaming (parallelRouteMetadata: ${enabled}) ${title}`,
      ),
    ),
  },
  "rsc-contract": {
    directory: "test/e2e/routing-server/router/rsc-contract",
    sourceSha: "6d3462bbace660d90e8340321d1df1f6cd95f0e2d3f673504cd8e30e79e7c3d9",
    deployments: 2,
    names: [true, false].flatMap((enabled) =>
      rscCases.map((title) => `RSC cache discriminator validation=${enabled} ${title}`),
    ),
  },
  "expire-time": {
    directory: "test/e2e/app-dir/expire-time",
    sourceSha: "8eafe4edec08a243f84f76f54b800b13b070d4d2d1bb6a12662721ec4ce374ee",
    deployments: 1,
    names: ["expire-time should do a blocking revalidation when the cache entry has expired"],
  },
};

export function plan(id) {
  requireEvidence(Object.hasOwn(plans, id), "Unreviewed fixture");
  return plans[id];
}

function requireEvidence(condition, reason) {
  if (!condition) throw new Error(reason);
}

// Preserve the source line numbers. Only remove known inversions in a disposable copy.
export function positiveCopy(source, id = "prerender-encoding") {
  const digest = createHash("sha256").update(source).digest("hex");
  requireEvidence(digest === plan(id).sourceSha, "Unreviewed " + id + " source");
  if (id === "expire-time") {
    return source.replace("isNextDeploy ? it.failing : it", "it");
  }
  return source.replace(/^ +\/\/ @gate !deploy(?: \|\| !adapter)?$/gm, "");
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
export function judge(report, positiveSuite, id = "prerender-encoding") {
  const { names } = plan(id);
  const raw = positiveSuite === undefined;
  requireEvidence(
    !raw || id === "prerender-encoding",
    "Raw inspection only covers prerender-encoding",
  );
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
  requireEvidence(
    Array.isArray(rows) && rows.length === names.length,
    "Unexpected assertion count",
  );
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
  const [, , command, file, suite, id] = process.argv;
  if (command === "plan" && file) {
    const { directory, deployments, names } = plan(file);
    console.log(directory, deployments, names.length);
  } else if (command === "prepare" && file) {
    process.stdout.write(positiveCopy(readFileSync(file, "utf8"), suite));
  } else if (command === "inspect" && file && !suite) {
    judge(JSON.parse(readFileSync(file, "utf8")));
    console.log(
      "Two exact Jest inversions and three controls observed. Diagnostic only, no run verdict.",
    );
  } else if (command === "verify" && file && suite) {
    judge(JSON.parse(readFileSync(file, "utf8")), suite, id);
  } else {
    throw new Error("Usage: node scripts/e2e-reviewed.mjs inspect <original-suite.results.json>");
  }
}
