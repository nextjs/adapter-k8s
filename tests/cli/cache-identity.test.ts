import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");

import * as exec from "../../src/cli/exec.js";
import {
  claimManagedCacheIdentity,
  managedCacheIdentityName,
  readManagedCacheIdentity,
} from "../../src/cli/cache-identity.js";

const ok = (stdout = ""): exec.ExecCaptureResult => ({ exitCode: 0, stdout, stderr: "" });

function identity(projectId = "project-one", region = "us-central1") {
  return JSON.stringify({
    metadata: {
      labels: {
        "app.kubernetes.io/name": "my-app",
        "app.kubernetes.io/component": "managed-cache-identity",
        "adapter-k8s.dev/release": "my-app",
      },
    },
    data: { projectId, region },
  });
}

describe("managed cache identity coordination", () => {
  beforeEach(() => {
    vi.mocked(exec.execCapture).mockReset().mockResolvedValue(ok());
    vi.mocked(exec.execCaptureStdin).mockReset();
  });

  it("uses a release-scoped Kubernetes name", () => {
    expect(managedCacheIdentityName("my-app")).toBe("my-app-cache-identity");
    expect(managedCacheIdentityName("a".repeat(40))).toHaveLength(55);
  });

  it("claims an absent identity with an atomic ConfigMap create (without creating an existing namespace)", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(ok());
    vi.mocked(exec.execCaptureStdin).mockResolvedValueOnce(ok("configmap/my-app-cache-identity\n"));

    await claimManagedCacheIdentity("my-app", "apps", {
      projectId: "project-one",
      region: "us-central1",
    });

    // Namespace-scoped RBAC compatibility: never calls `kubectl create namespace` when the
    // namespace already exists.
    expect(exec.execCapture).toHaveBeenCalledTimes(1);
    const create = vi.mocked(exec.execCaptureStdin).mock.calls[0];
    expect(create?.[1]).toEqual(["create", "-f", "-"]);
    expect(JSON.parse(create?.[2] ?? "{}")).toMatchObject({
      metadata: {
        name: "my-app-cache-identity",
        namespace: "apps",
        labels: {
          "app.kubernetes.io/name": "my-app",
          "app.kubernetes.io/component": "managed-cache-identity",
          "adapter-k8s.dev/release": "my-app",
        },
      },
      data: { projectId: "project-one", region: "us-central1" },
    });
  });

  it.each(["AlreadyExists", "already exists"])(
    "bootstraps a missing namespace and continues when namespace create races with %s",
    async (stderr) => {
      vi.mocked(exec.execCapture)
        .mockResolvedValueOnce(ok()) // readManagedCacheIdentity -> absent
        .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr }); // create namespace -> AlreadyExists
      vi.mocked(exec.execCaptureStdin)
        .mockResolvedValueOnce({
          exitCode: 1,
          stdout: "",
          stderr: 'Error from server (NotFound): namespaces "apps" not found',
        })
        .mockResolvedValueOnce(ok("configmap/my-app-cache-identity\n"));
      await claimManagedCacheIdentity("my-app", "apps", {
        projectId: "project-one",
        region: "us-central1",
      });
      expect(exec.execCapture).toHaveBeenCalledWith(
        "kubectl",
        ["create", "namespace", "apps"],
        expect.any(Object),
      );
      expect(exec.execCaptureStdin).toHaveBeenCalledTimes(2);
    },
  );

  it("stops before claiming infrastructure when missing namespace creation is forbidden", async () => {
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "namespaces is forbidden" });
    vi.mocked(exec.execCaptureStdin).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: 'Error from server (NotFound): namespaces "apps" not found',
    });
    await expect(
      claimManagedCacheIdentity("my-app", "apps", {
        projectId: "project-one",
        region: "us-central1",
      }),
    ).rejects.toThrow("Could not create managed-cache namespace apps: namespaces is forbidden");
    expect(exec.execCaptureStdin).toHaveBeenCalledTimes(1);
  });

  it("accepts an existing identity only when coordinates and ownership match", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(ok(identity()));

    await claimManagedCacheIdentity("my-app", "default", {
      projectId: "project-one",
      region: "us-central1",
    });

    expect(vi.mocked(exec.execCapture)).toHaveBeenCalledTimes(1);
  });

  it("rejects a concurrent claim for different paid coordinates", async () => {
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(ok()) // initial read -> absent
      .mockResolvedValueOnce(ok(identity("project-two", "europe-west1"))); // post-race read
    vi.mocked(exec.execCaptureStdin).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "AlreadyExists",
    });

    await expect(
      claimManagedCacheIdentity("my-app", "default", {
        projectId: "project-one",
        region: "us-central1",
      }),
    ).rejects.toThrow(/already claims project-two\/europe-west1/);
  });

  it("rejects a foreign ConfigMap instead of treating it as infrastructure state", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(
      ok(
        JSON.stringify({
          metadata: { labels: { "app.kubernetes.io/name": "someone-else" } },
          data: { projectId: "project-one", region: "us-central1" },
        }),
      ),
    );

    await expect(readManagedCacheIdentity("my-app", "default")).rejects.toThrow(
      /foreign or incomplete ownership/,
    );
  });
});
