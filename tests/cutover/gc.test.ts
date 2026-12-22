// tests/cutover/gc.test.ts
import { replaySteps } from "../verification/model-mutations/replay.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");
vi.mock("../../src/cli/stable-pool-resources.js", () => ({
  cleanupRetainedStablePoolResources: vi.fn(async () => ({ deleted: [], failures: [] })),
}));

import { execCapture, execCaptureStdin } from "../../src/cli/exec.js";
import { gcSupersededResources, scaleDownPreviousBuild } from "../../src/cutover/gc.js";
import {
  protectRetentionBuild,
  ROLLBACK_TARGET_GEN_ANNOTATION,
} from "../../src/cutover/retention-expiry.js";
import { CUTOVER_JOB_COMPONENT, cutoverJobName } from "../../src/emit/templates/cutover-job.js";
import { retentionName } from "../../src/emit/templates/retention.js";
import {
  ADAPTER_RELEASE_LABEL,
  poolResourceNames,
  sanitizeK8sName,
} from "../../src/emit/templates/utils.js";

const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });

function ownedDeployment(release: string, pool: string, buildId: string) {
  const { deployment } = poolResourceNames(release, pool, buildId);
  return {
    metadata: {
      name: deployment,
      uid: "uid-" + deployment,
      resourceVersion: "1",
      labels: {
        [ADAPTER_RELEASE_LABEL]: release,
        "app.kubernetes.io/name": release,
        "app.kubernetes.io/component": pool,
        "app.kubernetes.io/version": sanitizeK8sName(buildId),
      },
    },
    spec: {
      template: {
        spec: {
          containers: [
            {
              name: "pool-server",
              env: [
                { name: "RELEASE_NAME", value: release },
                { name: "POOL_NAME", value: pool },
                { name: "NEXT_BUILD_ID", value: buildId },
              ],
            },
          ],
        },
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("gcSupersededResources", () => {
  it("deletes ownership-verified superseded HPAs alongside Deployments and preserves unowned HPAs", async () => {
    const ownedOld = poolResourceNames("rel", "ssr", "build-old");
    const foreignOld = poolResourceNames("rel", "api", "build-old");
    const deleted: string[] = [];
    vi.mocked(execCaptureStdin).mockImplementation(async (_cmd, args, body) => {
      expect(JSON.parse(body).preconditions).toMatchObject({ resourceVersion: "1" });
      deleted.push(
        (args[2]!.includes("/deployments/") ? "deployment:" : "hpa:") + args[2]!.split("/").at(-1),
      );
      return ok();
    });

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployments") {
        return ok(
          JSON.stringify({
            items: [
              ownedDeployment("rel", "ssr", "build-old"),
              ownedDeployment("rel", "api", "build-old"),
            ],
          }),
        );
      }
      if (args[0] === "get" && args[1] === "hpa" && args[2] === ownedOld.hpa) {
        return ok(
          JSON.stringify({
            metadata: {
              name: ownedOld.hpa,
              uid: "hpa-uid",
              resourceVersion: "1",
              labels: {
                [ADAPTER_RELEASE_LABEL]: "rel",
                "app.kubernetes.io/name": "rel",
                "app.kubernetes.io/component": "ssr",
                "app.kubernetes.io/version": "build-old",
              },
            },
            spec: {
              scaleTargetRef: {
                apiVersion: "apps/v1",
                kind: "Deployment",
                name: ownedOld.deployment,
              },
            },
          }),
        );
      }
      if (args[0] === "get" && args[1] === "hpa" && args[2] === foreignOld.hpa) {
        return ok(
          JSON.stringify({
            metadata: { name: foreignOld.hpa, labels: { "app.kubernetes.io/name": "rel" } },
            spec: { scaleTargetRef: { kind: "Deployment", name: "someone-elses-deploy" } },
          }),
        );
      }
      if (args[0] === "delete") {
        deleted.push(`${args[1]}:${args[2]}`);
        return ok();
      }
      if (args[0] === "get" && args.includes("json")) return ok(JSON.stringify({ items: [] }));
      return ok("");
    });

    await gcSupersededResources({
      displacedBuildId: "build-old",
      releaseName: "rel",
      namespace: "default",
      buildId: "build-new",
      previousBuildId: "build-prev",
      pools: ["ssr", "api"],
      previousPools: ["ssr", "api"],
      hasPortableOrigin: false,
      hasHealthCheckPolicy: false,
    });

    expect(deleted).toContain(`deployment:${ownedOld.deployment}`);
    expect(deleted).toContain(`hpa:${ownedOld.hpa}`);
    expect(deleted).not.toContain(`hpa:${foreignOld.hpa}`);
  });

  it("sweeps completed and failed cutover-job Jobs that are neither active nor current/previous", async () => {
    const curJob = cutoverJobName("rel", "build-new");
    const prevJob = cutoverJobName("rel", "build-prev");
    const oldCompleteJob = cutoverJobName("rel", "build-old-1");
    const oldFailedJob = `${cutoverJobName("rel", "build-old-2")}-force`;
    const oldActiveJob = cutoverJobName("rel", "build-old-3");
    const oldPendingJob = cutoverJobName("rel", "build-old-4");
    const deletedJobs: string[] = [];

    const makeJob = (
      name: string,
      status: { active?: number; conditions?: Array<{ type: string; status: string }> },
    ) => ({
      metadata: {
        name,
        labels: {
          "app.kubernetes.io/name": "rel",
          "app.kubernetes.io/component": CUTOVER_JOB_COMPONENT,
        },
      },
      status,
    });

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      const j = args.join(" ");
      if (
        args[0] === "get" &&
        args[1] === "jobs" &&
        j.includes(`component=${CUTOVER_JOB_COMPONENT}`)
      ) {
        return ok(
          JSON.stringify({
            items: [
              makeJob(curJob, { conditions: [{ type: "Complete", status: "True" }] }),
              makeJob(`${curJob}-force`, { conditions: [{ type: "Complete", status: "True" }] }),
              makeJob(prevJob, { conditions: [{ type: "Complete", status: "True" }] }),
              makeJob(`${prevJob}-force`, { conditions: [{ type: "Failed", status: "True" }] }),
              makeJob(oldCompleteJob, { conditions: [{ type: "Complete", status: "True" }] }),
              makeJob(oldFailedJob, { conditions: [{ type: "Failed", status: "True" }] }),
              makeJob(oldActiveJob, {
                active: 1,
                conditions: [{ type: "Failed", status: "True" }],
              }),
              makeJob(oldPendingJob, { active: 0, conditions: [] }),
            ],
          }),
        );
      }
      if (args[0] === "delete" && args[1] === "job") {
        deletedJobs.push(args[2]!);
        return ok();
      }
      if (args[0] === "get" && args.includes("json")) return ok(JSON.stringify({ items: [] }));
      return ok("");
    });

    await gcSupersededResources({
      displacedBuildId: "build-old",
      releaseName: "rel",
      namespace: "default",
      buildId: "build-new",
      previousBuildId: "build-prev",
      pools: ["ssr"],
      previousPools: ["ssr"],
      hasPortableOrigin: false,
      hasHealthCheckPolicy: false,
    });

    expect(deletedJobs).toEqual([oldCompleteJob, oldFailedJob]);
  });

  it("isolates malformed retained-build-inventory ConfigMaps so valid stale inventories are still deleted", async () => {
    const staleValidCm = retentionName("rel", "build-stale");
    const deletedCms: string[] = [];

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      const j = args.join(" ");
      if (args[0] === "get" && args[1] === "configmaps" && j.includes("retained-build-inventory")) {
        return ok(
          JSON.stringify({
            items: [
              {
                metadata: {
                  name: "rel-retention-corrupt",
                  labels: { "app.kubernetes.io/name": "rel" },
                },
                data: { "inventory.json": "{not valid json" },
              },
              {
                metadata: { name: staleValidCm, labels: { "app.kubernetes.io/name": "rel" } },
                data: { "inventory.json": JSON.stringify({ buildId: "build-stale" }) },
              },
            ],
          }),
        );
      }
      if (args[0] === "delete" && args[1] === "configmap") {
        deletedCms.push(args[2]!);
        return ok();
      }
      if (args[0] === "get" && args.includes("json")) return ok(JSON.stringify({ items: [] }));
      return ok("");
    });

    await gcSupersededResources({
      displacedBuildId: "build-stale",
      releaseName: "rel",
      namespace: "default",
      buildId: "build-new",
      previousBuildId: "build-prev",
      pools: ["ssr"],
      previousPools: ["ssr"],
      hasPortableOrigin: false,
      hasHealthCheckPolicy: false,
    });

    expect(deletedCms).toEqual([staleValidCm]);
  });
});

describe("scaleDownPreviousBuild rollback-target fencing (cutover-lifecycle.tla.ts)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("aborts HPA deletion and scale-down when rollback already stamped rollback-target-gen", async () => {
    const mutated: string[] = [];
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        return ok(
          JSON.stringify({
            metadata: {
              name: "rel-ssr-build-a",
              resourceVersion: "42",
              annotations: { [ROLLBACK_TARGET_GEN_ANNOTATION]: "2" },
            },
          }),
        );
      }
      if (args[0] === "delete" || args[0] === "scale") {
        mutated.push(args.join(" "));
      }
      return ok("");
    });

    await scaleDownPreviousBuild({
      stillCurrent: async () => true,
      expectedGeneration: 2,
      releaseName: "rel",
      namespace: "default",
      buildId: "build-b",
      previousBuildId: "build-a",
      previousPools: ["ssr"],
      replicas: 0,
    });

    expect(mutated).toEqual([]);
  });

  it("TLA replay: cutover-lifecycle preserves capacity when rollback protects A after the scale read", async () => {
    const steps = replaySteps("cutover-lifecycle");
    // Project the completed promotion onto cleanup's inputs. Both Services now
    // select B and the recovered state names A as the outgoing generation.
    for (const action of [
      "deployHelmUpgrade",
      "deployWarmAndVerifyB",
      "deploySwitchSvc1ToB",
      "deploySwitchSvc2ToB",
      "recoverPostSwitchCommit",
      "deployRestoreWarmedHpaB",
    ])
      steps.take(action);
    const scaleArgs: string[][] = [];
    let rv = 11;
    let replicas = 2;
    let hasHpa = true;
    const deployment = ownedDeployment("rel", "ssr", "build-a");
    vi.mocked(execCaptureStdin).mockImplementation(async (_cmd, args, stdin) => {
      expect(args[2]).toBe(
        "/apis/autoscaling/v2/namespaces/default/horizontalpodautoscalers/rel-ssr-build-a-hpa",
      );
      expect(JSON.parse(stdin).preconditions).toEqual({ uid: "hpa", resourceVersion: "10" });
      steps.take("deployDeleteHpaA");
      hasHpa = false;
      return ok();
    });
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        const snapshot = ok(
          JSON.stringify({ metadata: { ...deployment.metadata, resourceVersion: String(rv) } }),
        );
        if (!hasHpa) {
          steps.take("deployReadAForScale");
          if (steps.peek() === "rollbackProtectA") {
            await protectRetentionBuild("rel", "default", "build-a", ["ssr"], 2);
          }
        }
        return snapshot;
      }
      if (args[0] === "get" && args[1] === "hpa")
        return ok(
          JSON.stringify({
            metadata: { ...deployment.metadata, name: args[2], uid: "hpa", resourceVersion: "10" },
            spec: {
              scaleTargetRef: {
                apiVersion: "apps/v1",
                kind: "Deployment",
                name: deployment.metadata.name,
              },
            },
          }),
        );
      if (args[0] === "patch" && args[1] === "deployment") {
        steps.take("rollbackProtectA");
        expect(args[2]).toBe(deployment.metadata.name);
        const body = JSON.parse(args[args.indexOf("-p") + 1]!);
        expect(body.metadata.annotations[ROLLBACK_TARGET_GEN_ANNOTATION]).toBe("2");
        rv++;
        return ok();
      }
      if (args[0] === "scale") {
        steps.take("deployScaleAToZero");
        scaleArgs.push([...args]);
        const required = args.find((a) => a.startsWith("--resource-version="));
        if (required && required !== `--resource-version=${rv}`)
          return { exitCode: 1, stdout: "", stderr: "Conflict" };
        replicas = 0;
        return ok("scaled");
      }
      throw new Error("unexpected cleanup call: " + args[0]);
    });

    await scaleDownPreviousBuild({
      stillCurrent: async () => true,
      expectedGeneration: 2,
      releaseName: "rel",
      namespace: "default",
      buildId: "build-b",
      previousBuildId: "build-a",
      previousPools: ["ssr"],
      replicas: 0,
    });

    steps.done();
    expect(replicas).toBe(2);
    expect(scaleArgs).toEqual([
      [
        "scale",
        "deployment/rel-ssr-build-a",
        "-n",
        "default",
        "--replicas=0",
        "--resource-version=11",
      ],
    ]);
  });
});
