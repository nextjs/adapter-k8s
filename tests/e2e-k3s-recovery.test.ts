import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it, expect, afterEach, beforeEach } from "vitest";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "k3s-recovery-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function write(name: string, body: string) {
  const path = join(dir, name);
  writeFileSync(path, body, { mode: 0o700 });
  return path;
}
function bash(script: string, env: Record<string, string> = {}) {
  return spawnSync("bash", ["-euo", "pipefail", "-c", script], {
    cwd: dir,
    timeout: 5000,
    encoding: "utf8",
    env: { ...process.env, ...env, PATH: dir + ":" + process.env.PATH },
  });
}

it.each([false, true])(
  "follows the fixture worker beyond 620s and retires its forward on worker loss (%s)",
  (lost) => {
    const run = "d".repeat(32);
    const ns = "adapter-e2e-" + run + "-abcde";
    mkdirSync(join(dir, "live"));
    write("live/" + ns, dir + "\n");
    write(".adapter-forward.log", "lost connection secret-value");
    const kubectl = write(
      "kubectl",
      `#!/bin/bash
case "$*" in
  *port-forward*) exec sleep 4;;
  *"get pods"*|*"get events"*) echo "$*";;
  *"delete namespace"*) echo "$*" > deleted;;
esac`,
    );
    // Set the shell clock past the old cap, then retire the marker after a
    // successful supervisor poll. Simulate PID reuse by changing the birth stamp.
    const result = bash(
      `
 SECONDS=800
 sleep(){ touch polled; rm "live/$K3S_TEST_NAMESPACE"; }
 source "$HOOK" forward`,
      {
        HOOK: resolve("scripts/k3s/suite-fixture.sh"),
        KUBECTL: kubectl,
        K3S_TEST_CONTEXT: "k3s-lab",
        K3S_TEST_FIXTURE: "helm",
        K3S_SUITE_RUN: run,
        K3S_SUITE_DIR: dir,
        K3S_TEST_NAMESPACE: ns,
        K3S_WORKER_PID: String(process.pid),
        K3S_WORKER_ID: lost ? "stale" : "",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(dir, "polled"))).toBe(!lost);
    expect(existsSync(join(dir, "failed"))).toBe(lost);
    if (lost) {
      expect(readFileSync(join(dir, "deleted"), "utf8")).toContain(
        "--field-selector=metadata.name=" + ns,
      );
      const info = readFileSync(join(dir, ns + ".diagnostics"), "utf8");
      expect(info).toContain("lost connection");
      expect(info).not.toContain("secret-value");
      expect(info).toContain("--context=k3s-lab --namespace=" + ns);
      expect(info).toContain("get events --field-selector=type=Warning");
    }
  },
);

it.each(["truncate", "lost-reply", "missing-entry"])(
  "publishes a fully extracted stage after %s",
  (fault) => {
    mkdirSync(join(dir, "stage"));
    mkdirSync(join(dir, "context"));
    write(fault === "missing-entry" ? "context/other" : "context/pool-server.cjs", "complete");
    // Exercise the actual init-container command against an isolated emptyDir.
    const helpers = readFileSync("scripts/k3s/deploy-helm.sh", "utf8").split(
      "\ninstall_fixture >&2",
    )[0]!;
    const result = bash(
      helpers.replaceAll("/stage/", "./stage/") +
        `
 sleep(){ :; }
 in_pod_namespace(){
   case "$1 $2" in
    "get pods") echo pod/test;;
    "get pod/test") if [[ -f stage/ready ]]; then echo 0; fi;;
    "exec -i")
      echo attempt >> attempts
      shift 6
      if [[ $FAULT == truncate && $(wc -l < attempts) == 1 ]]; then
        head -c 8 | "$@"
      else
        "$@" || return 1
        [[ $FAULT != lost-reply ]]
      fi;;
    wait*) :;;
    *) exit 99;;
   esac
 }
 stage_replicas default context 1`,
      { FAULT: fault },
    );
    const missing = fault === "missing-entry";
    expect(result.status, result.stderr).toBe(missing ? 1 : 0);
    expect(readFileSync(join(dir, "attempts"), "utf8").trim().split("\n")).toHaveLength(
      fault === "lost-reply" ? 1 : 2,
    );
    expect(existsSync(join(dir, "stage/ready"))).toBe(!missing);
    expect(existsSync(join(dir, "stage/app"))).toBe(!missing);
    if (!missing)
      expect(readFileSync(join(dir, "stage/app/pool-server.cjs"), "utf8")).toBe("complete");
  },
);

it.each([
  ["exit", "port-forward exited"],
  ["status", "/healthz returned HTTP 503"],
  ["snapshot", "stats snapshot failed"],
])("identifies the failing gateway check (%s)", (fault, message) => {
  mkdirSync(join(dir, "scripts/k3s"), { recursive: true });
  write("scripts/e2e-setup-common.sh", "DEPLOY_LOG=.adapter-deploy.log\n");
  write("scripts/k3s/deploy-helm.sh", "");
  for (const name of [
    "pools/default/context/pool-server.cjs",
    "routing-service/context/routing-service.cjs",
  ]) {
    const path = ".k8s-adapter/output/" + name;
    mkdirSync(join(dir, path, ".."), { recursive: true });
    write(path, "fixture");
  }
  write("curl", "#!/bin/bash\nif [[ $FAULT == status ]]; then echo 503; else echo 200; fi");
  write("sleep", "#!/bin/bash\n/bin/sleep .005");
  const kubectl = write(
    "kubectl",
    `#!/bin/bash
 if [[ $* != *port-forward* || $FAULT == exit ]]; then exit 1; fi
 echo 'Forwarding from 127.0.0.1:12345 -> 8080'
 exec /bin/sleep 3`,
  );
  const result = bash('bash "$DEPLOY"', {
    DEPLOY: resolve("scripts/e2e-k3s-deploy.sh"),
    FAULT: fault,
    KUBECTL: kubectl,
    K3S_TEST_CONTEXT: "k3s-lab",
    K3S_TEST_NAMESPACE: "test",
    K3S_TEST_FIXTURE: "helm",
    K3S_SUITE_RUN: "",
    ADAPTER_DIR: dir,
  });
  expect(result.status).toBe(1);
  expect(readFileSync(join(dir, ".adapter-deploy.log"), "utf8")).toContain(message);
});

it("copies adapter.config.mjs with forwarded suite env into a monorepo subproject and stages from APP_PROJECT_DIR", () => {
  mkdirSync(join(dir, "scripts/k3s"), { recursive: true });
  mkdirSync(join(dir, "apps/web/.k8s-adapter/output/pools/default/context"), { recursive: true });
  mkdirSync(join(dir, "apps/web/.k8s-adapter/output/routing-service/context"), { recursive: true });
  write("vercel.json", JSON.stringify({ outputDirectory: "apps/web/.next" }));
  write(
    "scripts/e2e-cluster-env.mjs",
    readFileSync(resolve("scripts/e2e-cluster-env.mjs"), "utf8"),
  );
  write(
    "scripts/e2e-setup-common.sh",
    `DEPLOY_LOG=.adapter-deploy.log\nAPP_PROJECT_DIR="$PWD/apps/web"\n`,
  );
  write("scripts/k3s/deploy-helm.sh", `printf '%s' "$stage" > stage-path.txt\n`);
  write("apps/web/.k8s-adapter/output/pools/default/context/pool-server.cjs", "fixture");
  write("apps/web/.k8s-adapter/output/routing-service/context/routing-service.cjs", "fixture");
  const baseline = join(dir, "env-baseline");
  writeFileSync(
    baseline,
    Object.keys(process.env)
      .concat([
        "DEPLOY",
        "KUBECTL",
        "ADAPTER_DIR",
        "K3S_TEST_CONTEXT",
        "K3S_TEST_NAMESPACE",
        "K3S_TEST_FIXTURE",
        "K3S_SUITE_RUN",
      ])
      .join("\n") + "\n",
  );
  write("curl", "#!/bin/bash\necho 200");
  write("sleep", "#!/bin/bash\n/bin/sleep .005");
  const kubectl = write(
    "kubectl",
    `#!/bin/bash
if [[ $* == *port-forward* ]]; then
  echo 'Forwarding from 127.0.0.1:12345 -> 8080'
  exec /bin/sleep 3
fi
exit 0`,
  );
  const result = bash('bash "$DEPLOY"', {
    DEPLOY: resolve("scripts/e2e-k3s-deploy.sh"),
    KUBECTL: kubectl,
    K3S_TEST_CONTEXT: "k3s-lab",
    K3S_TEST_NAMESPACE: "test",
    K3S_TEST_FIXTURE: "helm",
    K3S_SUITE_RUN: "",
    ADAPTER_DIR: dir,
    ADAPTER_K8S_E2E_ENV_SNAPSHOT: baseline,
    MIDDLEWARE_TEST: "from-suite",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("http://localhost:12345");
  const subConfig = readFileSync(join(dir, "apps/web/adapter.config.mjs"), "utf8");
  expect(subConfig).toContain('env: {"MIDDLEWARE_TEST":"from-suite"}');
  expect(readFileSync(join(dir, "stage-path.txt"), "utf8")).toBe(
    join(dir, "apps/web/.k8s-adapter/output"),
  );
});
