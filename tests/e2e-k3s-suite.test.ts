import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { verifyTraffic } from "../scripts/k3s/stats.cjs";

it.each([[], ["other", "--full"], ["k3s-lab"], ["k3s-lab", "--full", "5"]])(
  "rejects an implicit or incorrect cluster or unsafe worker count %#",
  (...args) => {
    const result = spawnSync("bash", ["scripts/e2e-k3s-suite.sh", ...args], { encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
  },
);

function run(fault = "") {
  const dir = mkdtempSync(join(tmpdir(), "k3s-suite-"));
  const sha = "22ab07987c4de8e903097dd651c3a8ee99816a2a";
  try {
    for (const d of [
      "repo/scripts/k3s",
      ".adapter-k8s-e2e",
      "next/test",
      "next/.git",
      "next/node_modules",
      "bin",
    ]) {
      mkdirSync(join(dir, d), { recursive: true });
    }
    for (const file of [
      "e2e-k3s-suite.sh",
      "e2e-run-tmpdir.sh",
      "e2e-aggregate-results.mjs",
      "k3s/suite-fixture.sh",
    ]) {
      copyFileSync("scripts/" + file, join(dir, "repo/scripts", file));
    }
    const write = (file: string, data: string) =>
      writeFileSync(join(dir, file), data, { mode: 0o700 });
    write("adapter.tgz", "fixture");
    write(".adapter-k8s-e2e/.prep-done-15b61b4354b14b07", sha);
    write("next/test/old.results.json", "stale");
    write("bin/git", "#!/bin/bash\necho " + sha);
    write("bin/helm", "#!/bin/bash\nexit 3");
    write("bin/curl", "#!/bin/bash\nexit 0");
    write(
      "bin/kubectl",
      `#!/bin/bash
echo "$*" >> "$CALLS"
case "$*" in
  *create*) cat >/dev/null; echo "adapter-e2e-$K3S_SUITE_RUN-abcde";;
  *"exec pool"*) [[ $FAULT != stats ]];;
esac
`,
    );
    write(
      "repo/scripts/e2e-k3s-deploy.sh",
      `set -eu
[[ "$K3S_TEST_CONTEXT" == k3s-lab && "$HELM_KUBECONTEXT" == k3s-lab && "$K3S_TEST_FIXTURE" == helm ]]
[[ "$(cat "$ADAPTER_K8S_PREBUILT_TARBALL")" == fixture ]]
if [[ $FAULT == abort ]]; then exit 42; fi
echo http://localhost:31966
`,
    );
    write(
      "repo/scripts/e2e-local.sh",
      `set -euo pipefail
[[ -z $1 && $2 == v16.5.1 && $NEXT_TEST_CONCURRENCY == 2 && -z \${NEXT_TEST_DEPLOY_URL:-} ]]
[[ -s "\${ADAPTER_K8S_E2E_ENV_SNAPSHOT:-}" ]]
export ADAPTER_DIR=$PWD
cd "$TMPDIR"
echo '{"numTotalTests":1,"numPassedTests":1}' > "$NEXTJS_DIR/test/new.results.json"
NEXT_TEST_DEPLOY_URL=$("$NEXT_TEST_DEPLOY_SCRIPT_PATH")
export NEXT_TEST_DEPLOY_URL
if [[ $FAULT != lost ]]; then "$NEXT_TEST_CLEANUP_SCRIPT_PATH" || true; fi
`,
    );
    const result = spawnSync("bash", ["repo/scripts/e2e-k3s-suite.sh", "k3s-lab", "--full", "2"], {
      cwd: dir,
      timeout: 5000,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: join(dir, "bin") + ":" + process.env.PATH,
        KUBECTL: join(dir, "bin/kubectl"),
        CALLS: join(dir, "calls"),
        NEXTJS_DIR: join(dir, "next"),
        ADAPTER_K8S_PREBUILT_TARBALL: join(dir, "adapter.tgz"),
        NEXT_TEST_DEPLOY_URL: "https://unused.invalid",
        FAULT: fault,
      },
    });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    return { result, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("archives fresh results and sweeps only the selected run", () => {
  const { result, calls } = run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("suites=1 tests=1 passed=1");
  expect(calls.every((line) => line.startsWith("--context=k3s-lab "))).toBe(true);
  expect(calls[1]).toContain("exec pool -c runtime -- node /config/stats.cjs helm");
  const label = calls.at(-1)!.match(/--selector=adapter-k8s.dev\/suite=([a-f0-9]{32}) /)?.[1];
  expect(label).toBeTruthy();
  expect(calls.at(-2)).toContain("--field-selector=metadata.name=adapter-e2e-" + label + "-abcde");
});

it.each(["stats", "abort", "lost"])("fails closed and sweeps its own namespaces on %s", (fault) => {
  const { result, calls } = run(fault);
  expect(result.status).toBe(1);
  if (fault === "stats") expect(result.stderr).toMatch(/traffic verification failed.*adapter-e2e-/);
  expect(calls.at(-1)).toMatch(/delete namespace --selector=adapter-k8s.dev\/suite=[a-f0-9]{32} /);
  if (fault !== "lost")
    expect(calls.at(-2)).toContain("--field-selector=metadata.name=adapter-e2e-");
});

it("withdraws a port-forward owned by the fixture when its lease ends", () => {
  const dir = mkdtempSync(join(tmpdir(), "k3s-forward-"));
  const run = "a".repeat(32);
  const namespace = "adapter-e2e-" + run + "-ab123";
  try {
    mkdirSync(join(dir, "live"));
    writeFileSync(join(dir, "live", namespace), "");
    const fake = join(dir, "kubectl");
    writeFileSync(
      fake,
      `#!/bin/bash
set -e
[[ $* == "--context=k3s-lab --namespace=$K3S_TEST_NAMESPACE port-forward --address 127.0.0.1 pod/pool :8080" ]]
trap 'echo stopped > "$K3S_SUITE_DIR/stopped"; exit' TERM
rm "$K3S_SUITE_DIR/live/$K3S_TEST_NAMESPACE"
for _ in {1..35}; do sleep .1; done
`,
      { mode: 0o700 },
    );
    const result = spawnSync("bash", ["scripts/k3s/suite-fixture.sh", "forward"], {
      env: {
        ...process.env,
        KUBECTL: fake,
        K3S_TEST_CONTEXT: "k3s-lab",
        K3S_TEST_FIXTURE: "helm",
        K3S_SUITE_RUN: run,
        K3S_SUITE_DIR: dir,
        K3S_TEST_NAMESPACE: namespace,
      },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(dir, "stopped"), "utf8")).toBe("stopped\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("tags zero-message, zero-error checks with NO_TRAFFIC while rejecting failures and TLS errors strictly", () => {
  const ready = { messages: 2, failures: 0, gzip: 0, handshakes: 1, tlsErrors: 0 };
  let err: (Error & { code?: string }) | undefined;
  try {
    verifyTraffic(ready, ready, "helm");
  } catch (e) {
    err = e as Error & { code?: string };
  }
  expect(err?.message).toMatch(/ext_proc/);
  expect(err?.code).toBe("NO_TRAFFIC");

  for (const bad of [
    { ...ready, failures: 1 },
    { ...ready, handshakes: 0 },
    { ...ready, tlsErrors: 1 },
    { ...ready, messages: 5, failures: 1 },
    { ...ready, messages: 5, handshakes: 0 },
    { ...ready, messages: 5, tlsErrors: 1 },
  ]) {
    let badErr: (Error & { code?: string }) | undefined;
    try {
      verifyTraffic(ready, bad, "helm");
    } catch (e) {
      badErr = e as Error & { code?: string };
    }
    expect(badErr).toBeInstanceOf(Error);
    expect(badErr?.code).toBeUndefined();
  }
});

it.each([
  ["already-verified", 0, 1, 0, true, false],
  ["setup-only-nudged", 3, 0, 0, true, true],
  ["setup-only-curl-failed", 3, 1, 0, false, true],
  ["setup-only-still-zero", 3, 0, 3, false, true],
  ["hard-stats-failure", 1, 0, 0, false, false],
])(
  "handles cleanup traffic verification for %s",
  (_label, firstRc, curlRc, secondRc, shouldPass, expectCurl) => {
    const dir = mkdtempSync(join(tmpdir(), "k3s-cleanup-"));
    const runId = "b".repeat(32);
    const ns = "adapter-e2e-" + runId + "-abcde";
    try {
      mkdirSync(join(dir, "live"));
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "live", ns), dir + "\n");
      writeFileSync(join(dir, ".adapter-k3s-" + runId), ns + "\n");
      writeFileSync(
        join(dir, "bin/curl"),
        `#!/bin/bash
echo "$*" >> "$CURL_CALLS"
exit ${curlRc}
`,
        { mode: 0o700 },
      );
      writeFileSync(
        join(dir, "bin/kubectl"),
        `#!/bin/bash
case "$*" in
  *"exec pool"*)
    count=0
    if [[ -f "$EXEC_COUNT" ]]; then count=$(cat "$EXEC_COUNT"); fi
    count=$((count + 1))
    echo "$count" > "$EXEC_COUNT"
    if [[ $count -eq 1 ]]; then exit ${firstRc}; else exit ${secondRc}; fi
    ;;
  *"delete namespace"*) exit 0;;
esac
`,
        { mode: 0o700 },
      );
      const result = spawnSync(
        "bash",
        [join(process.cwd(), "scripts/k3s/suite-fixture.sh"), "cleanup"],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: 5000,
          env: {
            ...process.env,
            PATH: join(dir, "bin") + ":" + process.env.PATH,
            KUBECTL: join(dir, "bin/kubectl"),
            CURL_CALLS: join(dir, "curl-calls"),
            EXEC_COUNT: join(dir, "exec-count"),
            K3S_TEST_CONTEXT: "k3s-lab",
            K3S_TEST_FIXTURE: "helm",
            K3S_SUITE_RUN: runId,
            K3S_SUITE_DIR: dir,
            NEXT_TEST_DEPLOY_URL: "http://localhost:31966",
          },
        },
      );
      expect(result.status, result.stderr).toBe(shouldPass ? 0 : 1);
      expect(existsSync(join(dir, "curl-calls"))).toBe(expectCurl);
      expect(existsSync(join(dir, "verified"))).toBe(shouldPass);
      expect(existsSync(join(dir, "failed"))).toBe(!shouldPass);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
