import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PROJECT = "my-e2e-proj-1";
const ZONE = "us-central1-a";
const CLUSTER = "adapter-k8s-e2e";
const NODE_POOL = "e2e-workers";
const EXPECTED_CONTEXT = `gke_${PROJECT}_${ZONE}_${CLUSTER}`;

describe("e2e-gke-suite.sh argument validation and dry-run", () => {
  it.each([
    [[]],
    [["unknown", "--project", PROJECT]],
    [["run"]],
    [["run", "--project", "INVALID_PROJECT"]],
    [["run", "--project", PROJECT, "--zone", "us-central1"]],
    [["run", "--project", PROJECT, "--cluster", "Bad_Cluster"]],
    [["run", "--project", PROJECT, "--node-pool", "Bad_Pool"]],
    [["run", "--project", PROJECT, "--nodes", "9"]],
    [["run", "--project", PROJECT, "--workers", "5"]],
    [["run", "--project", PROJECT, "--group", "0/4"]],
    [["run", "--project", PROJECT, "--group", "5/4"]],
    [["run", "--project", PROJECT, "--group", "bad"]],
    [["run", "--project", PROJECT, "--retries", "6"]],
    [["run", "--project", PROJECT, "--nextjs-ref", "-bad"]],
    [["run", "--project", PROJECT, "--ephemeral", "--keep-nodes"]],
    [["run", "--project", PROJECT, "--ephemeral", "--skip-scale"]],
    [["bootstrap", "--project", PROJECT, "--ephemeral"]],
    [["bootstrap", "--project", PROJECT, "--skip-scale"]],
    [["destroy", "--project", PROJECT, "--keep-nodes"]],
  ])("rejects invalid arguments %j", (args) => {
    const result = spawnSync("bash", ["scripts/e2e-gke-suite.sh", ...args], {
      encoding: "utf8",
      env: { ...process.env, GCP_PROJECT: "" },
    });
    expect(result.status).toBe(2);
  });

  it("supports --dry-run for bootstrap, run, ephemeral run, and destroy", () => {
    const boot = spawnSync(
      "bash",
      ["scripts/e2e-gke-suite.sh", "bootstrap", "--project", PROJECT, "--zone", ZONE, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(boot.status, boot.stderr).toBe(0);
    expect(boot.stdout).toContain("container clusters create");
    expect(boot.stdout).toContain("--num-nodes=0");
    expect(boot.stdout).toContain("--enable-dataplane-v2");
    expect(boot.stdout).toContain("--gateway-api=standard");
    expect(boot.stdout).toContain("--labels=adapter-k8s-e2e=true");
    expect(boot.stdout).toContain("container node-pools create");
    expect(boot.stdout).not.toContain("--spot");

    const bootSpot = spawnSync(
      "bash",
      [
        "scripts/e2e-gke-suite.sh",
        "bootstrap",
        "--project",
        PROJECT,
        "--zone",
        ZONE,
        "--spot",
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    expect(bootSpot.status, bootSpot.stderr).toBe(0);
    expect(bootSpot.stdout).toContain("--spot");

    const run = spawnSync(
      "bash",
      [
        "scripts/e2e-gke-suite.sh",
        "run",
        "--project",
        PROJECT,
        "--zone",
        ZONE,
        "--group",
        "2/4",
        "--on-demand",
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("container clusters resize");
    expect(run.stdout).toContain("--num-nodes=2");
    expect(run.stdout).toContain("--num-nodes=0");
    expect(run.stdout).toContain("gateways.gateway.networking.k8s.io");
    expect(run.stdout).toContain("e2e-local.sh '' v16.5.1 2/4");

    const eph = spawnSync(
      "bash",
      ["scripts/e2e-gke-suite.sh", "run", "--project", PROJECT, "--ephemeral", "--dry-run"],
      { encoding: "utf8" },
    );
    expect(eph.status, eph.stderr).toBe(0);
    expect(eph.stdout).toContain("--labels=adapter-k8s-e2e=true,adapter-k8s-ephemeral=true");
    expect(eph.stdout).toContain("container clusters delete");

    const destroy = spawnSync(
      "bash",
      ["scripts/e2e-gke-suite.sh", "destroy", "--project", PROJECT, "--zone", ZONE, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(destroy.status, destroy.stderr).toBe(0);
    expect(destroy.stdout).toContain("container clusters describe");
    expect(destroy.stdout).toContain("container clusters delete");
  });
});

interface HarnessOpts {
  args: string[];
  fault?: string;
  clusterExists?: boolean;
  clusterLabel?: string;
  poolExists?: boolean;
  readyNodes?: number;
  missingCrds?: boolean;
  githubOutput?: boolean;
  extraEnv?: Record<string, string>;
}

function runHarness(opts: HarnessOpts) {
  const dir = mkdtempSync(join(tmpdir(), "gke-suite-"));
  try {
    for (const d of [
      "repo/scripts/k3s",
      ".adapter-k8s-e2e/next.js-gke/test",
      ".adapter-k8s-e2e/next.js-gke/.git",
      ".adapter-k8s-e2e/next.js-gke/node_modules",
      "bin",
    ]) {
      mkdirSync(join(dir, d), { recursive: true });
    }
    for (const file of [
      "e2e-gke-suite.sh",
      "e2e-run-tmpdir.sh",
      "e2e-aggregate-results.mjs",
      "k3s/suite-fixture.sh",
    ]) {
      copyFileSync("scripts/" + file, join(dir, "repo/scripts", file));
    }

    const write = (rel: string, data: string) =>
      writeFileSync(join(dir, rel), data, { mode: 0o700 });

    write("adapter.tgz", "fixture");
    write("bin/helm", "#!/bin/bash\nexit 0");
    write("bin/curl", "#!/bin/bash\nexit 0");
    write("bin/openssl", "#!/bin/bash\nexit 0");
    write("bin/npm", "#!/bin/bash\nexit 0");

    // Fake gcloud recording every invocation and honoring state flags.
    write(
      "bin/gcloud",
      `#!/bin/bash
set -euo pipefail
echo "$*" >> "$GCLOUD_CALLS"
case "$*" in
  *"container clusters describe"*)
    if [[ "$MOCK_CLUSTER_EXISTS" != "1" ]]; then
      echo "ERROR: Not found" >&2
      exit 1
    fi
    printf '%s\tRUNNING\n' "$MOCK_CLUSTER_LABEL"
    ;;
  *"container node-pools describe"*)
    if [[ "$MOCK_POOL_EXISTS" != "1" ]]; then
      echo "ERROR: Pool not found" >&2
      exit 1
    fi
    echo "RUNNING"
    ;;
  *"container clusters get-credentials"*)
    cluster="$4"
    project=""
    location=""
    for arg in "$@"; do
      case "$arg" in
        --project=*) project="\${arg#--project=}" ;;
        --location=*) location="\${arg#--location=}" ;;
      esac
    done
    ctx="gke_\${project}_\${location}_\${cluster}"
    printf 'current-context: %s\n' "$ctx" > "\${KUBECONFIG:?}"
    ;;
  *"container clusters create"*|*"container node-pools create"*|*"container clusters resize"*|*"container clusters delete"*)
    exit 0
    ;;
  *)
    echo "Unexpected gcloud call: $*" >&2
    exit 99
    ;;
esac
`,
    );

    // Fake kubectl recording every invocation + KUBECONFIG path.
    write(
      "bin/kubectl",
      `#!/bin/bash
set -euo pipefail
if [[ "$*" == "version --client" ]]; then
  echo "Client Version: v1.33.0"
  exit 0
fi
echo "\${KUBECONFIG:-<unset>} :: $*" >> "$KUBECTL_CALLS"
case "$*" in
  "config current-context")
    # Simulate gke-gcloud-auth-plugin writing a sibling OAuth token cache next to KUBECONFIG.
    touch "$(dirname "\${KUBECONFIG:?}")/gke_gcloud_auth_plugin_cache"
    sed -n 's/^current-context: //p' "\${KUBECONFIG:?}"
    ;;
  *"get nodes"*)
    for ((i=0; i<MOCK_READY_NODES; i++)); do echo "True"; done
    ;;
  *"get crd"*)
    [[ "$MOCK_MISSING_CRDS" != "1" ]]
    ;;
  *create*)
    cat >/dev/null
    echo "adapter-e2e-$K3S_SUITE_RUN-abcde"
    ;;
  *"exec pool"*)
    [[ "$FAULT" != "stats" ]]
    ;;
esac
`,
    );

    // Fake deploy script verifying the exact GKE isolated kubeconfig/context contract.
    write(
      "repo/scripts/e2e-k3s-deploy.sh",
      `#!/bin/bash
set -euo pipefail
[[ "$K3S_TEST_FIXTURE" == helm ]]
[[ "$K3S_TEST_CONTEXT" == "$HELM_KUBECONTEXT" ]]
[[ "$KUBECONFIG" == "$K3S_SUITE_DIR/kubeconfig" ]]
[[ -f "$KUBECONFIG" ]]
[[ "$(cat "$ADAPTER_K8S_PREBUILT_TARBALL")" == fixture ]]
if [[ "$FAULT" == abort ]]; then exit 42; fi
echo http://localhost:31966
`,
    );

    // Fake e2e-local.sh driving one fixture deploy + cleanup cycle.
    write(
      "repo/scripts/e2e-local.sh",
      `#!/bin/bash
set -euo pipefail
[[ "$NEXT_TEST_CONCURRENCY" == "2" && "$NEXT_TEST_RETRIES" == "1" ]]
[[ -n "$3" ]]
echo "$3" > "$K3S_SUITE_DIR/received-group"
[[ -s "\${ADAPTER_K8S_E2E_ENV_SNAPSHOT:-}" ]]
export ADAPTER_DIR="$PWD"
cd "$TMPDIR"
echo '{"numTotalTests":3,"numPassedTests":3}' > "$NEXTJS_DIR/test/gke.results.json"
NEXT_TEST_DEPLOY_URL=$("$NEXT_TEST_DEPLOY_SCRIPT_PATH")
export NEXT_TEST_DEPLOY_URL
if [[ "$FAULT" != lost ]]; then "$NEXT_TEST_CLEANUP_SCRIPT_PATH" || true; fi
`,
    );

    const ghOutputPath = opts.githubOutput ? join(dir, "github_output") : "";
    if (ghOutputPath) writeFileSync(ghOutputPath, "");

    const result = spawnSync("bash", ["repo/scripts/e2e-gke-suite.sh", ...opts.args], {
      cwd: dir,
      timeout: 10_000,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: join(dir, "bin") + ":" + process.env.PATH,
        GCLOUD: join(dir, "bin/gcloud"),
        KUBECTL: join(dir, "bin/kubectl"),
        GCLOUD_CALLS: join(dir, "gcloud.calls"),
        KUBECTL_CALLS: join(dir, "kubectl.calls"),
        ADAPTER_K8S_PREBUILT_TARBALL: join(dir, "adapter.tgz"),
        NEXTJS_DIR: join(dir, ".adapter-k8s-e2e/next.js-gke"),
        GKE_NODE_READY_TIMEOUT: "2",
        GKE_NODE_POLL_INTERVAL: "0.1",
        MOCK_CLUSTER_EXISTS: opts.clusterExists === false ? "0" : "1",
        MOCK_CLUSTER_LABEL: opts.clusterLabel ?? "true",
        MOCK_POOL_EXISTS: opts.poolExists === false ? "0" : "1",
        MOCK_READY_NODES: String(opts.readyNodes ?? 2),
        MOCK_MISSING_CRDS: opts.missingCrds ? "1" : "0",
        FAULT: opts.fault ?? "",
        GITHUB_OUTPUT: ghOutputPath,
        ...opts.extraEnv,
      },
    });

    const readLines = (rel: string) =>
      existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8").trim().split("\n") : [];

    const reportsDir = join(dir, "repo/reports");
    const suiteDirs = existsSync(reportsDir)
      ? readdirSync(reportsDir).map((name) => join(reportsDir, name))
      : [];
    const kubeconfigsLeft = suiteDirs.filter(
      (d) =>
        existsSync(join(d, "kubeconfig")) || existsSync(join(d, "gke_gcloud_auth_plugin_cache")),
    );

    return {
      result,
      gcloudCalls: readLines("gcloud.calls"),
      kubectlCalls: readLines("kubectl.calls"),
      kubeconfigsLeft,
      githubOutput: ghOutputPath ? readFileSync(ghOutputPath, "utf8") : "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("e2e-gke-suite.sh bootstrap and destroy", () => {
  it("bootstraps a 0-node Dataplane V2 + Gateway API cluster and on-demand worker pool by default", () => {
    const { result, gcloudCalls } = runHarness({
      args: ["bootstrap", "--project", PROJECT, "--zone", ZONE],
      clusterExists: false,
      poolExists: false,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(gcloudCalls.some((c) => c.includes("container clusters create"))).toBe(true);
    expect(gcloudCalls.some((c) => c.includes("--num-nodes=0"))).toBe(true);
    expect(gcloudCalls.some((c) => c.includes("--enable-dataplane-v2"))).toBe(true);
    expect(gcloudCalls.some((c) => c.includes("--gateway-api=standard"))).toBe(true);
    expect(gcloudCalls.some((c) => c.includes("--labels=adapter-k8s-e2e=true"))).toBe(true);
    expect(gcloudCalls.some((c) => c.includes("container node-pools create"))).toBe(true);
    expect(gcloudCalls.some((c) => c.includes("--spot"))).toBe(false);
  });

  it("supports --spot opt-in during bootstrap", () => {
    const { result, gcloudCalls } = runHarness({
      args: ["bootstrap", "--project", PROJECT, "--zone", ZONE, "--spot"],
      clusterExists: false,
      poolExists: false,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(
      gcloudCalls.some((c) => c.includes("container node-pools create") && c.includes("--spot")),
    ).toBe(true);
  });

  it("refuses to bootstrap or destroy an existing cluster lacking adapter-k8s-e2e=true", () => {
    for (const cmd of ["bootstrap", "destroy"]) {
      const { result, gcloudCalls } = runHarness({
        args: [cmd, "--project", PROJECT, "--zone", ZONE],
        clusterExists: true,
        clusterLabel: "",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("adapter-k8s-e2e=true");
      expect(gcloudCalls.some((c) => c.includes("delete") || c.includes("create"))).toBe(false);
    }
  });

  it("destroys a labeled suite cluster with --quiet", () => {
    const { result, gcloudCalls } = runHarness({
      args: ["destroy", "--project", PROJECT, "--zone", ZONE],
      clusterExists: true,
      clusterLabel: "true",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(gcloudCalls.at(-1)).toContain(
      `container clusters delete ${CLUSTER} --project=${PROJECT} --location=${ZONE} --quiet`,
    );
  });
});

describe("e2e-gke-suite.sh run lifecycle and fail-closed safety", () => {
  it("scales 0 -> 2 -> 0, uses isolated kubeconfig, verifies traffic, sweeps namespaces, and emits GITHUB_OUTPUT", () => {
    const { result, gcloudCalls, kubectlCalls, kubeconfigsLeft, githubOutput } = runHarness({
      args: [
        "run",
        "--project",
        PROJECT,
        "--zone",
        ZONE,
        "--workers",
        "2",
        "--retries",
        "1",
        "--pattern",
        "--full",
      ],
      githubOutput: true,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("suites=1 tests=3 passed=3");
    expect(kubeconfigsLeft).toEqual([]);

    // Verify scale up -> credentials -> scale back down to 0
    const resizeUp = gcloudCalls.findIndex(
      (c) => c.includes("container clusters resize") && c.includes("--num-nodes=2"),
    );
    const creds = gcloudCalls.findIndex((c) => c.includes("container clusters get-credentials"));
    const resizeDown = gcloudCalls.findIndex(
      (c) => c.includes("container clusters resize") && c.includes("--num-nodes=0"),
    );
    expect(resizeUp).toBeGreaterThan(-1);
    expect(creds).toBeGreaterThan(resizeUp);
    expect(resizeDown).toBeGreaterThan(creds);

    // Every kubectl call used the isolated suite kubeconfig and pinned GKE context
    expect(kubectlCalls.length).toBeGreaterThan(0);
    for (const line of kubectlCalls) {
      expect(line).toMatch(/gke-suite-[^/]+\/kubeconfig :: /);
      if (!line.includes("config current-context")) {
        expect(line).toContain(`--context=${EXPECTED_CONTEXT}`);
      }
    }
    expect(kubectlCalls.at(-1)).toMatch(
      /delete namespace --selector=adapter-k8s\.dev\/suite=[a-f0-9]{32} /,
    );

    expect(githubOutput).toContain("evidence_dir=");
    expect(githubOutput).toContain("summary=suites=1 tests=3 passed=3");
  });

  it("refuses to touch a cluster without adapter-k8s-e2e=true before resizing or fetching creds", () => {
    const { result, gcloudCalls, kubectlCalls } = runHarness({
      args: ["run", "--project", PROJECT, "--zone", ZONE, "--workers", "2", "--retries", "1"],
      clusterLabel: "false",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("adapter-k8s-e2e=true");
    expect(gcloudCalls).toHaveLength(1);
    expect(kubectlCalls).toHaveLength(0);
  });

  it.each(["stats", "abort", "lost"])(
    "sweeps namespaces, scales pool back to 0, and removes kubeconfig on %s fault",
    (fault) => {
      const { result, gcloudCalls, kubectlCalls, kubeconfigsLeft } = runHarness({
        args: ["run", "--project", PROJECT, "--zone", ZONE, "--workers", "2", "--retries", "1"],
        fault,
      });
      expect(result.status).toBe(1);
      expect(kubeconfigsLeft).toEqual([]);
      expect(kubectlCalls.at(-1)).toMatch(
        /delete namespace --selector=adapter-k8s\.dev\/suite=[a-f0-9]{32} /,
      );
      expect(gcloudCalls.at(-1)).toContain(
        `container clusters resize ${CLUSTER} --project=${PROJECT} --location=${ZONE} --node-pool=${NODE_POOL} --num-nodes=0 --quiet`,
      );
    },
  );

  it("scales pool back to 0 if nodes time out or Gateway API CRDs are missing", () => {
    const timeout = runHarness({
      args: ["run", "--project", PROJECT, "--zone", ZONE, "--workers", "2", "--retries", "1"],
      readyNodes: 1,
    });
    expect(timeout.result.status).toBe(1);
    expect(timeout.result.stderr).toContain("Timed out waiting for 2 Ready node(s)");
    expect(timeout.gcloudCalls.at(-1)).toContain("--num-nodes=0");
    expect(timeout.kubeconfigsLeft).toEqual([]);

    const noCrds = runHarness({
      args: ["run", "--project", PROJECT, "--zone", ZONE, "--workers", "2", "--retries", "1"],
      missingCrds: true,
    });
    expect(noCrds.result.status).toBe(1);
    expect(noCrds.result.stderr).toContain("Gateway API v1 CRDs");
    expect(noCrds.gcloudCalls.at(-1)).toContain("--num-nodes=0");
    expect(noCrds.kubeconfigsLeft).toEqual([]);
  });

  it("honors --keep-nodes by skipping scale-to-0 while still sweeping namespaces and removing kubeconfig", () => {
    const { result, gcloudCalls, kubectlCalls, kubeconfigsLeft } = runHarness({
      args: [
        "run",
        "--project",
        PROJECT,
        "--zone",
        ZONE,
        "--workers",
        "2",
        "--retries",
        "1",
        "--keep-nodes",
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(kubeconfigsLeft).toEqual([]);
    expect(result.stderr).toContain("--keep-nodes was set");
    expect(gcloudCalls.some((c) => c.includes("--num-nodes=0"))).toBe(false);
    expect(kubectlCalls.at(-1)).toMatch(
      /delete namespace --selector=adapter-k8s\.dev\/suite=[a-f0-9]{32} /,
    );
  });

  it("supports --skip-scale and --group for sharded CI matrix runs", () => {
    const { result, gcloudCalls, kubectlCalls, kubeconfigsLeft } = runHarness({
      args: [
        "run",
        "--project",
        PROJECT,
        "--zone",
        ZONE,
        "--workers",
        "2",
        "--retries",
        "1",
        "--group",
        "3/4",
        "--skip-scale",
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(kubeconfigsLeft).toEqual([]);
    expect(gcloudCalls.some((c) => c.includes("container clusters resize"))).toBe(false);
    expect(kubectlCalls.at(-1)).toMatch(
      /delete namespace --selector=adapter-k8s\.dev\/suite=[a-f0-9]{32} /,
    );
  });

  it("creates and always deletes an ephemeral cluster on both success and failure", () => {
    for (const fault of ["", "abort"]) {
      const { result, gcloudCalls, kubeconfigsLeft } = runHarness({
        args: [
          "run",
          "--project",
          PROJECT,
          "--zone",
          ZONE,
          "--ephemeral",
          "--workers",
          "2",
          "--retries",
          "1",
        ],
        fault,
      });
      expect(result.status).toBe(fault ? 1 : 0);
      expect(kubeconfigsLeft).toEqual([]);
      const createCall = gcloudCalls.find((c) => c.includes("container clusters create"));
      const deleteCall = gcloudCalls.at(-1);
      expect(createCall).toContain("--labels=adapter-k8s-e2e=true,adapter-k8s-ephemeral=true");
      const createdName = createCall?.match(
        /container clusters create (adapter-e2e-[a-f0-9]{8})/,
      )?.[1];
      expect(createdName).toBeTruthy();
      expect(deleteCall).toContain(
        `container clusters delete ${createdName} --project=${PROJECT} --location=${ZONE} --quiet`,
      );
    }
  });
});
