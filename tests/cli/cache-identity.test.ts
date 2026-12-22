import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");

import * as exec from "../../src/cli/exec.js";
import {
  claimManagedCacheIdentity,
  withManagedCacheOperation,
  deleteManagedCacheIdentity,
  managedCacheIdentityName,
  readManagedCacheIdentity,
} from "../../src/cli/cache-identity.js";

const ok = (stdout = ""): exec.ExecCaptureResult => ({ exitCode: 0, stdout, stderr: "" });

function identity(
  projectId = "project-one",
  region = "us-central1",
  extraMeta?: { uid?: string; resourceVersion?: string },
) {
  return JSON.stringify({
    metadata: {
      ...extraMeta,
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

  it("fails closed when the operation ConfigMap create returned no UID", async () => {
    vi.mocked(exec.execCaptureStdin).mockResolvedValueOnce(ok());
    const run = vi.fn();
    await expect(withManagedCacheOperation("my-app", "apps", "provision", run)).rejects.toThrow(
      /Missing operation UID/,
    );
    expect(run).not.toHaveBeenCalled();
    expect(exec.execCaptureStdin).toHaveBeenCalledTimes(1);
  });

  it("cannot release a replacement operation after a concurrent recovery", async () => {
    vi.mocked(exec.execCaptureStdin).mockResolvedValueOnce(ok("old-uid")).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "Conflict",
    });
    await expect(
      withManagedCacheOperation("my-app", "apps", "cleanup", async () => {}),
    ).rejects.toThrow(/Conflict/);
    const calls = vi.mocked(exec.execCaptureStdin).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[1]).toContain("/api/v1/namespaces/apps/configmaps/my-app-cache-operation");
    expect(JSON.parse(calls[1]![2]).preconditions).toEqual({ uid: "old-uid" });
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
    expect(create?.[1]).toEqual(["create", "-f", "-", "-o", "jsonpath={.metadata.uid}"]);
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

  it("extracts uid and resourceVersion when reading a claim ConfigMap", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(
      ok(identity("project-one", "us-central1", { uid: "uid-123", resourceVersion: "99" })),
    );

    expect(await readManagedCacheIdentity("my-app", "default")).toEqual({
      projectId: "project-one",
      region: "us-central1",
      uid: "uid-123",
      resourceVersion: "99",
    });
  });

  it("deletes a matching claim ConfigMap using Kubernetes DeleteOptions uid+resourceVersion preconditions", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(
      ok(identity("project-one", "us-central1", { uid: "uid-abc", resourceVersion: "42" })),
    );
    vi.mocked(exec.execCaptureStdin).mockResolvedValueOnce(ok('{"status":"Success"}'));

    const res = await deleteManagedCacheIdentity({
      releaseName: "my-app",
      namespace: "apps",
      expected: { projectId: "project-one", region: "us-central1" },
    });

    expect(res).toEqual({ ok: true, alreadyAbsent: false });
    const delCall = vi.mocked(exec.execCaptureStdin).mock.calls[0];
    expect(delCall?.[0]).toBe("kubectl");
    expect(delCall?.[1]).toEqual([
      "delete",
      "--raw",
      "/api/v1/namespaces/apps/configmaps/my-app-cache-identity",
      "-f",
      "-",
    ]);
    expect(JSON.parse(delCall?.[2] ?? "{}")).toEqual({
      apiVersion: "v1",
      kind: "DeleteOptions",
      preconditions: { uid: "uid-abc", resourceVersion: "42" },
    });
  });

  it("refuses to delete a replacement claim whose coordinates differ", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(
      ok(identity("project-two", "europe-west1", { uid: "uid-new", resourceVersion: "100" })),
    );

    const res = await deleteManagedCacheIdentity({
      releaseName: "my-app",
      namespace: "apps",
      expected: { projectId: "project-one", region: "us-central1" },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.detail).toMatch(/refusing to delete a replacement claim/i);
    expect(exec.execCaptureStdin).not.toHaveBeenCalled();
  });

  it("refuses unguarded deletion when the claim ConfigMap carries neither uid nor resourceVersion", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(ok(identity("project-one", "us-central1")));

    const res = await deleteManagedCacheIdentity({
      releaseName: "my-app",
      namespace: "apps",
      expected: { projectId: "project-one", region: "us-central1" },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.detail).toMatch(/no uid or resourceVersion/i);
    expect(exec.execCaptureStdin).not.toHaveBeenCalled();
  });

  it("fails closed on 409 Conflict precondition failure when a concurrent replacement changed UID/RV", async () => {
    vi.mocked(exec.execCaptureStdin).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr:
        'Error from server (Conflict): Operation cannot be fulfilled on configmaps "my-app-cache-identity": the UID in the precondition (uid-old) does not match the UID in record (uid-new)',
    });

    const res = await deleteManagedCacheIdentity({
      releaseName: "my-app",
      namespace: "apps",
      expected: { projectId: "project-one", region: "us-central1" },
      snapshot: {
        projectId: "project-one",
        region: "us-central1",
        uid: "uid-old",
        resourceVersion: "7",
      },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.detail).toMatch(/Conflict|UID/i);
  });

  it("treats an already-absent claim (null snapshot or 404 on preconditioned delete) as idempotent success", async () => {
    const nullSnap = await deleteManagedCacheIdentity({
      releaseName: "my-app",
      namespace: "apps",
      expected: { projectId: "project-one", region: "us-central1" },
      snapshot: null,
    });
    expect(nullSnap).toEqual({ ok: true, alreadyAbsent: true });
    expect(exec.execCaptureStdin).not.toHaveBeenCalled();

    vi.mocked(exec.execCaptureStdin).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: 'Error from server (NotFound): configmaps "my-app-cache-identity" not found',
    });
    const notFound = await deleteManagedCacheIdentity({
      releaseName: "my-app",
      namespace: "apps",
      expected: { projectId: "project-one", region: "us-central1" },
      snapshot: {
        projectId: "project-one",
        region: "us-central1",
        uid: "uid-1",
        resourceVersion: "1",
      },
    });
    expect(notFound).toEqual({ ok: true, alreadyAbsent: true });
  });
});
