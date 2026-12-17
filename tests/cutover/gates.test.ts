// tests/cutover/gates.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");

import { execCapture } from "../../src/cli/exec.js";
import {
  poolRolloutWaitBudget,
  waitPoolRollouts,
  waitPreviousBuildServing,
  waitReadyCapacity,
  type GateContext,
} from "../../src/cutover/gates.js";
import { CutoverExitError } from "../../src/cutover/inputs.js";
import { poolResourceNames, sanitizeK8sName } from "../../src/emit/templates/utils.js";

const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr = "error") => ({ exitCode: 1, stdout: "", stderr });

function makeCtx(overrides: Partial<GateContext> = {}): GateContext {
  return {
    releaseName: "rel",
    namespace: "default",
    buildId: "buildn",
    safeBuildId: sanitizeK8sName("buildn"),
    previousBuildId: "buildm",
    poolRolloutWait: poolRolloutWaitBudget(),
    deps: {
      restoreEdgeToPreviousBuild: vi.fn(async () => ({
        attempted: true,
        restored: true,
        error: "",
      })),
      edgeStatusLines: vi.fn(() => ["  edge restored"]),
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("waitPoolRollouts", () => {
  it("polls until every expected pool Deployment appears, then waits rollout status on each", async () => {
    const ctx = makeCtx();
    let listCalls = 0;
    const rolloutTargets: string[] = [];
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployments") {
        listCalls++;
        // First poll only sees ssr (simulates GitOps reconciler still applying api).
        return listCalls === 1
          ? ok("rel-ssr-buildn\nrel-routing-service\n")
          : ok("rel-ssr-buildn\nrel-api-buildn\nrel-routing-service\n");
      }
      if (args[0] === "rollout") {
        rolloutTargets.push(args[2]!);
        return ok();
      }
      return fail(`unexpected ${args.join(" ")}`);
    });

    await waitPoolRollouts(ctx, ["ssr", "api"], { pollIntervalMs: 1, maxDiscoveryAttempts: 5 });

    expect(listCalls).toBe(2);
    expect(rolloutTargets).toEqual(["deployment/rel-ssr-buildn", "deployment/rel-api-buildn"]);
    expect(ctx.deps.restoreEdgeToPreviousBuild).not.toHaveBeenCalled();
  });

  it("retries transient kubectl get deployments errors before failing closed", async () => {
    const ctx = makeCtx();
    let calls = 0;
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployments") {
        calls++;
        return calls === 1 ? fail("temporary apiserver timeout") : ok("rel-ssr-buildn\n");
      }
      if (args[0] === "rollout") return ok();
      return fail(`unexpected ${args.join(" ")}`);
    });

    await expect(
      waitPoolRollouts(ctx, ["ssr"], { pollIntervalMs: 1, maxDiscoveryAttempts: 3 }),
    ).resolves.toBeUndefined();
    expect(calls).toBe(2);
    expect(ctx.deps.restoreEdgeToPreviousBuild).not.toHaveBeenCalled();
  });

  it("fails closed and restores edge when kubectl get deployments exits non-zero persistently", async () => {
    const ctx = makeCtx();
    vi.mocked(execCapture).mockResolvedValue(fail("deployments.apps is forbidden"));

    await expect(
      waitPoolRollouts(ctx, ["ssr"], { pollIntervalMs: 1, maxDiscoveryAttempts: 3 }),
    ).rejects.toThrow(/Could not list expected pool Deployments/);
    expect(ctx.deps.restoreEdgeToPreviousBuild).toHaveBeenCalledTimes(1);
  });

  it("fails closed and restores edge when expected pool Deployments never appear (no silent pass on 0)", async () => {
    const ctx = makeCtx();
    vi.mocked(execCapture).mockResolvedValue(ok(""));

    await expect(
      waitPoolRollouts(ctx, ["ssr", "api"], { pollIntervalMs: 1, maxDiscoveryAttempts: 2 }),
    ).rejects.toThrow(
      /Expected pool Deployment\(s\) for build "buildn" did not appear: rel-ssr-buildn, rel-api-buildn/,
    );
    expect(ctx.deps.restoreEdgeToPreviousBuild).toHaveBeenCalledTimes(1);
  });
});

describe("waitReadyCapacity", () => {
  it("excludes Terminating and terminal (Failed/Succeeded) pods from readiness and health checks", async () => {
    const ctx = makeCtx();
    const restoreWarmedHpas = vi.fn(async () => {});
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "pods") {
        // Two healthy Running pods, plus one Terminating (NotReady), one Failed, one Succeeded.
        // Without filtering, Terminating/Failed pods would set allHealthy=false and block cutover.
        return ok(
          [
            "rel-ssr-buildn-a|True|ssr||Running",
            "rel-ssr-buildn-b|True|ssr||Running",
            "rel-ssr-buildn-old|False|ssr|2026-11-28T00:00:00Z|Running",
            "rel-ssr-buildn-evicted|False|ssr||Failed",
            "rel-ssr-buildn-done|False|ssr||Succeeded",
          ].join("\n") + "\n",
        );
      }
      return fail(`unexpected ${args.join(" ")}`);
    });

    await expect(
      waitReadyCapacity(ctx, new Map([["ssr", 2]]), restoreWarmedHpas),
    ).resolves.toBeUndefined();
    expect(ctx.deps.restoreEdgeToPreviousBuild).not.toHaveBeenCalled();
  });

  it("does not count Ready Terminating or terminal pods toward capacity target", async () => {
    const ctx = makeCtx();
    const restoreWarmedHpas = vi.fn(async () => {});
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "pods" && args.join(" ").includes("/component}")) {
        return ok(
          [
            "rel-ssr-buildn-a|True|ssr||Running",
            "rel-ssr-buildn-term|True|ssr|2026-11-28T00:00:00Z|Running",
          ].join("\n") + "\n",
        );
      }
      if (args[0] === "get" && args[1] === "pods") {
        return ok("rel-ssr-buildn-a|Running\n");
      }
      if (args[0] === "exec") return ok("200 OK");
      if (args[0] === "logs") return ok("pool started");
      return ok();
    });

    vi.useFakeTimers();
    const run = waitReadyCapacity(ctx, new Map([["ssr", 2]]), restoreWarmedHpas);
    const assertion = expect(run).rejects.toBeInstanceOf(CutoverExitError);
    for (let i = 0; i < 30; i++) await vi.advanceTimersByTimeAsync(5000);
    await assertion;

    expect(restoreWarmedHpas).toHaveBeenCalledTimes(1);
    const execCall = vi.mocked(execCapture).mock.calls.find(([, a]) => a[0] === "exec");
    const logsCall = vi.mocked(execCapture).mock.calls.find(([, a]) => a[0] === "logs");
    expect(execCall?.[1]).toEqual(expect.arrayContaining(["-c", "pool-server"]));
    expect(logsCall?.[1]).toEqual(expect.arrayContaining(["-c", "pool-server"]));
  });
});

describe("waitPreviousBuildServing", () => {
  it("matches rollback pods by app.kubernetes.io/component even when 63-char Deployment names truncate pod prefixes, and passes -c pool-server", async () => {
    const longRelease = "a".repeat(32);
    const longBuild = "b".repeat(32);
    const { deployment } = poolResourceNames(longRelease, "ssr", longBuild);
    expect(deployment.length).toBe(63);
    // Kubernetes truncates the pod prefix when the Deployment name hits 63 chars, so the pod
    // name does NOT start with `${deployment}-`.
    const truncatedPodName = `${deployment.slice(0, 47)}-7d9f8c6b5-abcde`;
    expect(truncatedPodName.startsWith(`${deployment}-`)).toBe(false);

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "pods") {
        return ok(
          [
            `${truncatedPodName}-term|ssr|2026-11-28T00:00:00Z|Running`,
            `${truncatedPodName}-failed|ssr||Failed`,
            `${truncatedPodName}|ssr||Running`,
          ].join("\n") + "\n",
        );
      }
      if (args[0] === "exec") return ok();
      return fail(`unexpected ${args.join(" ")}`);
    });

    await expect(
      waitPreviousBuildServing({
        releaseName: longRelease,
        namespace: "default",
        previousBuildId: longBuild,
        safePreviousBuild: sanitizeK8sName(longBuild),
        previousDeploys: [{ name: deployment, pool: "ssr" }],
        pollIntervalMs: 1,
        maxServeAttempts: 2,
      }),
    ).resolves.toBeUndefined();

    const execCalls = vi.mocked(execCapture).mock.calls.filter(([, a]) => a[0] === "exec");
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]![1]).toEqual(
      expect.arrayContaining(["exec", truncatedPodName, "-n", "default", "-c", "pool-server"]),
    );
  });
});
