// tests/cutover/edge.test.ts
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");

import { execCapture, execCaptureStdin } from "../../src/cli/exec.js";
import { revertRoutingServiceToBuild } from "../../src/cutover/edge.js";
import { sanitizeK8sName } from "../../src/emit/templates/utils.js";

const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
const IMAGE = `registry.example/proj/routing-service@sha256:${"c".repeat(64)}`;
const UID = "routing-uid-1";

function liveDeployment(buildId: string, versionLabel = sanitizeK8sName(buildId)) {
  return {
    metadata: { uid: UID, name: "rel-routing-service" },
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
          volumes: [{ name: "routing-manifest", configMap: { name: "rel-routing-manifest" } }],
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
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "deployment") {
        return ok(JSON.stringify(liveDeployment("build-new", "build-new")));
      }
      if (args[0] === "get" && args[1] === "replicasets") {
        return ok(JSON.stringify({ items: [ownedReplicaSet("build-old")] }));
      }
      if (args[0] === "get" && args[1] === "secret") return ok(`secret/${args[2]}`);
      if (args[0] === "get" && args[1] === "configmap") return ok(`configmap/${args[2]}`);
      if (args[0] === "patch") return ok();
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
    ).rejects.toThrow(/did not roll out/);

    const patches = vi
      .mocked(execCapture)
      .mock.calls.filter(([, a]) => a[0] === "patch")
      .map(([, a]) => JSON.parse(a[a.indexOf("-p") + 1]!));
    expect(patches).toHaveLength(2);
    expect(patches[0].spec.template.metadata.labels["app.kubernetes.io/version"]).toBe("build-old");
    expect(patches[1].spec.template.metadata.labels["app.kubernetes.io/version"]).toBe("build-new");
  });
});
