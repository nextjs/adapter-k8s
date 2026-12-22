// tests/cutover/edge.test.ts
import { replaySteps } from "../verification/model-mutations/replay.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");

import { execCapture, execCaptureStdin } from "../../src/cli/exec.js";
import { revertRoutingServiceToBuild } from "../../src/cutover/edge.js";
import { sanitizeK8sName } from "../../src/emit/templates/utils.js";

const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
const IMAGE = `registry.example/proj/routing-service@sha256:${"c".repeat(64)}`;
const UID = "routing-uid-1";

function liveDeployment(
  buildId: string,
  versionLabel = sanitizeK8sName(buildId),
  meta: { uid?: string; resourceVersion?: string; generation?: number; manifestCm?: string } = {},
) {
  return {
    metadata: {
      uid: meta.uid ?? UID,
      name: "rel-routing-service",
      resourceVersion: meta.resourceVersion ?? "10",
      generation: meta.generation ?? 2,
    },
    spec: {
      template: {
        metadata: {
          labels: {
            "app.kubernetes.io/name": "rel",
            "app.kubernetes.io/component": "routing-service",
            "app.kubernetes.io/version": versionLabel,
          },
        },
        spec: {
          containers: [
            {
              name: "routing-service",
              image: IMAGE,
              env: [
                { name: "NEXT_BUILD_ID", value: buildId },
                {
                  name: "INTERNAL_HEADER_SECRET",
                  valueFrom: { secretKeyRef: { name: `rel-ihs-${buildId}`, key: "secret" } },
                },
              ],
            },
          ],
          volumes: [
            {
              name: "routing-manifest",
              configMap: { name: meta.manifestCm ?? "rel-routing-manifest" },
            },
          ],
          nodeSelector: { "kubernetes.io/arch": "amd64" },
        },
      },
    },
  };
}

function ownedReplicaSet(buildId: string) {
  return {
    metadata: {
      name: `rel-routing-service-${buildId}`,
      ownerReferences: [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          name: "rel-routing-service",
          uid: UID,
          controller: true,
        },
      ],
    },
    spec: liveDeployment(buildId).spec,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(execCaptureStdin).mockResolvedValue(ok());
});

describe("revertRoutingServiceToBuild — version label & scoped ReplicaSet query", () => {
  it("restores app.kubernetes.io/version label and scopes replicasets listing by label selector", async () => {
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        return ok(JSON.stringify(liveDeployment("build-new")));
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("9build-old")] }));
      }
      if (args[0] === "get" && args[1] === "secret") return ok(`secret/${args[2]}`);
      if (args[0] === "get" && args[1] === "configmap") return ok(`configmap/${args[2]}`);
      if (args[0] === "patch" || args[0] === "rollout") return ok();
      throw new Error(`unexpected kubectl ${args.join(" ")}`);
    });

    await revertRoutingServiceToBuild({
      releaseName: "rel",
      namespace: "apps",
      targetBuildId: "9build-old",
      registry: "registry.example/proj",
      retainCurrentManifest: false,
    });

    const rsCall = vi
      .mocked(execCapture)
      .mock.calls.find(([, a]) => a[0] === "get" && a[1] === "replicasets");
    expect(rsCall?.[1]).toEqual(
      expect.arrayContaining([
        "get",
        "replicasets",
        "-n",
        "apps",
        "-l",
        "app.kubernetes.io/name=rel,app.kubernetes.io/component=routing-service",
      ]),
    );

    const patchCall = vi.mocked(execCapture).mock.calls.find(([, a]) => a[0] === "patch");
    const patchBody = JSON.parse(patchCall![1][patchCall![1].indexOf("-p") + 1]!);
    expect(patchBody.spec.template.metadata.labels["app.kubernetes.io/version"]).toBe(
      sanitizeK8sName("9build-old"),
    );
  });

  it("restores the prior app.kubernetes.io/version label when rollout fails", async () => {
    let rollouts = 0;
    let currentDep = liveDeployment("build-new", "build-new", {
      resourceVersion: "10",
      generation: 2,
    });
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        return ok(JSON.stringify(currentDep));
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("build-old")] }));
      }
      if (args[0] === "get" && args[1] === "secret") return ok(`secret/${args[2]}`);
      if (args[0] === "get" && args[1] === "configmap") return ok(`configmap/${args[2]}`);
      if (args[0] === "patch") {
        const body = JSON.parse(args[args.indexOf("-p") + 1]!);
        const nextBuild = body.spec.template.spec.containers[0].env.find(
          (e: { name: string }) => e.name === "NEXT_BUILD_ID",
        ).value;
        const nextManifest = body.spec.template.spec.volumes?.[0]?.configMap?.name;
        currentDep = liveDeployment(
          nextBuild,
          body.spec.template.metadata.labels["app.kubernetes.io/version"],
          {
            resourceVersion: String(Number(currentDep.metadata.resourceVersion) + 1),
            generation: currentDep.metadata.generation + 1,
            manifestCm: nextManifest ?? currentDep.spec.template.spec.volumes[0]!.configMap.name,
          },
        );
        return ok(JSON.stringify(currentDep));
      }
      if (args[0] === "rollout") {
        rollouts++;
        return rollouts === 1 ? { exitCode: 1, stdout: "", stderr: "timed out" } : ok();
      }
      throw new Error(`unexpected kubectl ${args.join(" ")}`);
    });

    await expect(
      revertRoutingServiceToBuild({
        releaseName: "rel",
        namespace: "apps",
        targetBuildId: "build-old",
        registry: "registry.example/proj",
        retainCurrentManifest: false,
      }),
    ).rejects.toThrow(/did not roll out.*restored to what it was serving before/s);

    const patches = vi
      .mocked(execCapture)
      .mock.calls.filter(([, a]) => a[0] === "patch")
      .map(([, a]) => JSON.parse(a[a.indexOf("-p") + 1]!));
    expect(patches).toHaveLength(2);
    expect(patches[0].metadata).toEqual({ uid: UID, resourceVersion: "10" });
    expect(patches[0].spec.template.metadata.labels["app.kubernetes.io/version"]).toBe("build-old");
    expect(patches[1].metadata).toEqual({ uid: UID, resourceVersion: "11" });
    expect(patches[1].spec.template.metadata.labels["app.kubernetes.io/version"]).toBe("build-new");
  });
});

describe("revertRoutingServiceToBuild — snapshot fail-closed & competing mutation guards", () => {
  it("fails closed when the retained manifest snapshot lookup exits non-zero (never degrades to image-only)", async () => {
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        return ok(JSON.stringify(liveDeployment("build-new")));
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("build-old")] }));
      }
      if (args[0] === "get" && args[1] === "configmap") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Error from server (Forbidden): configmaps forbidden",
        };
      }
      throw new Error(`unexpected kubectl ${args.join(" ")}`);
    });

    await expect(
      revertRoutingServiceToBuild({
        releaseName: "rel",
        namespace: "apps",
        targetBuildId: "build-old",
        registry: "registry.example/proj",
        retainCurrentManifest: false,
      }),
    ).rejects.toThrow(/Refusing an image-only revert on an unreadable snapshot/);

    expect(vi.mocked(execCapture).mock.calls.some(([, a]) => a[0] === "patch")).toBe(false);
  });

  it("surfaces ambiguity when a failed forward PATCH actually mutated the live Deployment", async () => {
    let depReads = 0;
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        depReads++;
        // First read sees build-new; post-failure readback sees build-old (patch committed after timeout!).
        return ok(
          JSON.stringify(
            depReads === 1
              ? liveDeployment("build-new", "build-new", { resourceVersion: "10", generation: 2 })
              : liveDeployment("build-old", "build-old", { resourceVersion: "11", generation: 3 }),
          ),
        );
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("build-old")] }));
      }
      if (args[0] === "get" && args[1] === "secret") return ok(`secret/${args[2]}`);
      if (args[0] === "get" && args[1] === "configmap") return ok(`configmap/${args[2]}`);
      if (args[0] === "patch") return { exitCode: 1, stdout: "", stderr: "client timeout" };
      throw new Error(`unexpected kubectl ${args.join(" ")}`);
    });

    await expect(
      revertRoutingServiceToBuild({
        releaseName: "rel",
        namespace: "apps",
        targetBuildId: "build-old",
        registry: "registry.example/proj",
        retainCurrentManifest: false,
      }),
    ).rejects.toThrow(
      /patch outcome was ambiguous.*now serving build build-old.*DIFFERENT builds/s,
    );
  });

  it("does not falsely claim untouched when a failed forward PATCH leaves resourceVersion unchanged", async () => {
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        return ok(
          JSON.stringify(
            liveDeployment("build-new", "build-new", { resourceVersion: "10", generation: 2 }),
          ),
        );
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("build-old")] }));
      }
      if (args[0] === "get" && args[1] === "secret") return ok(`secret/${args[2]}`);
      if (args[0] === "get" && args[1] === "configmap") return ok(`configmap/${args[2]}`);
      if (args[0] === "patch") return { exitCode: 1, stdout: "", stderr: "connection reset" };
      throw new Error(`unexpected kubectl ${args.join(" ")}`);
    });

    await expect(
      revertRoutingServiceToBuild({
        releaseName: "rel",
        namespace: "apps",
        targetBuildId: "build-old",
        registry: "registry.example/proj",
        retainCurrentManifest: false,
      }),
    ).rejects.toThrow(/timed-out request may still be in flight/);
  });

  it("refuses to overwrite a newer competing Deployment generation during failed-rollout restoration", async () => {
    let depReads = 0;
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        depReads++;
        if (depReads === 1) {
          return ok(
            JSON.stringify(
              liveDeployment("build-new", "build-new", { resourceVersion: "10", generation: 2 }),
            ),
          );
        }
        // Competing writer deployed build-newer (generation 4) while rollout was waiting!
        return ok(
          JSON.stringify(
            liveDeployment("build-newer", "build-newer", {
              resourceVersion: "13",
              generation: 4,
              manifestCm: "rel-routing-manifest-newer",
            }),
          ),
        );
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("build-old")] }));
      }
      if (args[0] === "get" && args[1] === "secret") return ok(`secret/${args[2]}`);
      if (args[0] === "get" && args[1] === "configmap") return ok(`configmap/${args[2]}`);
      if (args[0] === "patch") {
        return ok(
          JSON.stringify(
            liveDeployment("build-old", "build-old", { resourceVersion: "11", generation: 3 }),
          ),
        );
      }
      if (args[0] === "rollout") return { exitCode: 1, stdout: "", stderr: "timed out" };
      throw new Error(`unexpected kubectl ${args.join(" ")}`);
    });

    await expect(
      revertRoutingServiceToBuild({
        releaseName: "rel",
        namespace: "apps",
        targetBuildId: "build-old",
        registry: "registry.example/proj",
        retainCurrentManifest: false,
      }),
    ).rejects.toThrow(
      /competing mutation took ownership.*refusing to overwrite a newer Deployment/s,
    );

    // Only the initial forward patch ran; restoreRoutingSpec refused to issue a second patch.
    const patches = vi.mocked(execCapture).mock.calls.filter(([, a]) => a[0] === "patch");
    expect(patches).toHaveLength(1);
  });

  it("refuses to overwrite a recreated Deployment (changed UID) during failed-rollout restoration", async () => {
    let depReads = 0;
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        depReads++;
        if (depReads === 1) {
          return ok(
            JSON.stringify(
              liveDeployment("build-new", "build-new", {
                uid: UID,
                resourceVersion: "10",
                generation: 2,
              }),
            ),
          );
        }
        return ok(
          JSON.stringify(
            liveDeployment("build-old", "build-old", {
              uid: "recreated-uid-2",
              resourceVersion: "20",
              generation: 1,
            }),
          ),
        );
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("build-old")] }));
      }
      if (args[0] === "get" && args[1] === "secret") return ok(`secret/${args[2]}`);
      if (args[0] === "get" && args[1] === "configmap") return ok(`configmap/${args[2]}`);
      if (args[0] === "patch") {
        return ok(
          JSON.stringify(
            liveDeployment("build-old", "build-old", {
              uid: UID,
              resourceVersion: "11",
              generation: 3,
            }),
          ),
        );
      }
      if (args[0] === "rollout") return { exitCode: 1, stdout: "", stderr: "timed out" };
      throw new Error(`unexpected kubectl ${args.join(" ")}`);
    });

    await expect(
      revertRoutingServiceToBuild({
        releaseName: "rel",
        namespace: "apps",
        targetBuildId: "build-old",
        registry: "registry.example/proj",
        retainCurrentManifest: false,
      }),
    ).rejects.toThrow(/Deployment UID changed.*refusing to overwrite a newer Deployment/s);

    expect(vi.mocked(execCapture).mock.calls.filter(([, a]) => a[0] === "patch")).toHaveLength(1);
  });

  it("TLA replay: edge-recovery never reports restoration after two failed rollouts", async () => {
    const steps = replaySteps("edge-recovery");
    steps.take("initSnapPresent");
    let currentDep = liveDeployment("build-new", "build-new", {
      resourceVersion: "10",
      generation: 2,
    });
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        steps.take(
          currentDep.metadata.generation === 2 ? "w1ReadLiveAndHistory" : "w1RestoreReadLive",
        );
        return ok(JSON.stringify(currentDep));
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("build-old")] }));
      }
      if (args[0] === "get" && args[1] === "secret") return ok(`secret/${args[2]}`);
      if (args[0] === "get" && args[1] === "configmap") {
        steps.take("w1CheckSnapshot");
        return ok(`configmap/${args[2]}`);
      }
      if (args[0] === "patch") {
        const forward = currentDep.metadata.generation === 2;
        steps.take(forward ? "w1SendForwardPatch" : "w1ApplyRestorePatch");
        const body = JSON.parse(args[args.indexOf("-p") + 1]!);
        const nextBuild = body.spec.template.spec.containers[0].env.find(
          (e: { name: string }) => e.name === "NEXT_BUILD_ID",
        ).value;
        expect(nextBuild).toBe(forward ? "build-old" : "build-new");
        expect(body.metadata).toMatchObject({
          uid: UID,
          resourceVersion: currentDep.metadata.resourceVersion,
        });
        if (forward) steps.take("apiProcessW1ForwardPatch");
        const nextManifest = body.spec.template.spec.volumes?.[0]?.configMap?.name;
        currentDep = liveDeployment(
          nextBuild,
          body.spec.template.metadata.labels["app.kubernetes.io/version"],
          {
            resourceVersion: String(Number(currentDep.metadata.resourceVersion) + 1),
            generation: currentDep.metadata.generation + 1,
            manifestCm: nextManifest ?? currentDep.spec.template.spec.volumes[0]!.configMap.name,
          },
        );
        return ok(JSON.stringify(currentDep));
      }
      if (args[0] === "rollout") {
        steps.take(
          currentDep.metadata.generation === 3 ? "w1ForwardRolloutFail" : "w1RestoreRolloutFail",
        );
        return { exitCode: 1, stdout: "", stderr: "exceeded progress deadline" };
      }
      throw new Error(`unexpected kubectl ${args.join(" ")}`);
    });

    await expect(
      revertRoutingServiceToBuild({
        releaseName: "rel",
        namespace: "apps",
        targetBuildId: "build-old",
        registry: "registry.example/proj",
        retainCurrentManifest: false,
      }),
    ).rejects.toThrow(/restoration patch was applied, but its rollout did not complete/);

    steps.done();
    expect(vi.mocked(execCapture).mock.calls.filter(([, a]) => a[0] === "rollout")).toHaveLength(2);
  });
});
