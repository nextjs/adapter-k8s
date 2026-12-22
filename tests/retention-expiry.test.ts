import { describe, expect, it, vi } from "vitest";
import { replaySteps } from "./verification/model-mutations/replay.js";
import {
  cleanupExpiredRetention,
  RETENTION_EXPIRY_ANNOTATION,
  type ClusterObject,
  type CleanupApi,
} from "../src/retention-expiry.js";
import { renderRetentionCleanup } from "../src/emit/templates/retention-cleanup.js";

function cluster() {
  const state = {
    buildId: "new",
    previousBuildId: "old",
    generation: 2,
    poolTopologies: { new: ["web"], old: ["web"] },
  };
  const deployment: ClusterObject = {
    metadata: {
      name: "rel-web-old",
      uid: "old-uid",
      resourceVersion: "10",
      labels: {
        "app.kubernetes.io/name": "rel",
        "app.kubernetes.io/component": "web",
        "app.kubernetes.io/version": "old",
      },
      annotations: {
        [RETENTION_EXPIRY_ANNOTATION]: JSON.stringify({ buildId: "old", expiresAt: 1000 }),
      },
    },
    spec: { replicas: 1 },
  };
  const services: ClusterObject[] = [
    { metadata: { name: "rel-web" }, spec: { selector: { "app.kubernetes.io/version": "new" } } },
  ];
  const hpas: ClusterObject[] = [];
  let beforePatch = () => {};
  let beforeStateRead = () => {};
  const api: CleanupApi = {
    get: vi.fn(async (path: string) => {
      if (path.includes("/configmaps/")) {
        beforeStateRead();
        return {
          metadata: { name: "rel-adapter-state" },
          data: { "state.json": JSON.stringify(state) },
        };
      }
      if (path.includes("/deployments?"))
        return { metadata: { name: "" }, items: [structuredClone(deployment)] };
      if (path.includes("/services?")) return { metadata: { name: "" }, items: services };
      if (path.includes("/horizontalpodautoscalers?"))
        return { metadata: { name: "" }, items: hpas };
      throw new Error(`Unexpected path ${path}`);
    }),
    patch: vi.fn(async (path, operations) => {
      beforePatch();
      expect(path).toBe("/apis/apps/v1/namespaces/ns/deployments/rel-web-old/scale");
      for (const op of operations as { op: string; path: string; value: unknown }[]) {
        if (op.op === "test") {
          const field = op.path.split("/").at(-1)! as "uid" | "resourceVersion";
          if (deployment.metadata[field] !== op.value)
            throw Object.assign(new Error("conflict"), { status: 409 });
        }
      }
      deployment.spec!.replicas = 0;
      deployment.metadata.resourceVersion = "11";
    }),
  };
  return {
    api,
    state,
    deployment,
    services,
    hpas,
    onPatch(fn: () => void) {
      beforePatch = fn;
    },
    onStateRead(fn: () => void) {
      beforeStateRead = fn;
    },
  };
}

describe("retention expiry", () => {
  it("scales an expired standby once and preserves its rollback resources", async () => {
    const c = cluster();
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 1000)).toBe(1);
    expect(c.deployment.spec!.replicas).toBe(0);
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 1001)).toBe(0);
    expect(c.api.patch).toHaveBeenCalledTimes(1);
    expect(c.deployment.metadata.annotations![RETENTION_EXPIRY_ANNOTATION]).toBeDefined();
  });
  it("waits until the deadline", async () => {
    const c = cluster();
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 999)).toBe(0);
    expect(c.api.patch).not.toHaveBeenCalled();
  });
  it("does not retire a still-active build after an interrupted preparation", async () => {
    const c = cluster();
    c.state.buildId = "old";
    c.state.previousBuildId = "new";
    c.services[0]!.spec!.selector!["app.kubernetes.io/version"] = "old";
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 5000)).toBe(0);
    expect(c.api.patch).not.toHaveBeenCalled();
  });
  it.each([undefined, "warm-up", "old"])(
    "refuses selector disagreement or overlap: %s",
    async (version) => {
      const c = cluster();
      c.services[0]!.spec!.selector!["app.kubernetes.io/version"] = version;
      expect(await cleanupExpiredRetention(c.api, "rel", "ns", 5000)).toBe(0);
      expect(c.api.patch).not.toHaveBeenCalled();
    },
  );
  it("checks the portable origin too", async () => {
    const c = cluster();
    c.services.push({
      metadata: { name: "rel-origin" },
      spec: { selector: { "app.kubernetes.io/version": "old" } },
    });
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 5000)).toBe(0);
  });
  it("does not fight an HPA", async () => {
    const c = cluster();
    c.hpas.push({
      metadata: { name: "custom" },
      spec: { scaleTargetRef: { name: "rel-web-old" } },
    });
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 5000)).toBe(0);
  });
  it.each(["bad", '{"buildId":"old","expiresAt":null}', '{"buildId":"../old","expiresAt":1}'])(
    "refuses invalid markers: %s",
    async (raw) => {
      const c = cluster();
      c.deployment.metadata.annotations![RETENTION_EXPIRY_ANNOTATION] = raw;
      expect(await cleanupExpiredRetention(c.api, "rel", "ns", 5000)).toBe(0);
    },
  );
  it("abandons a snapshot after the deploy state changes", async () => {
    const c = cluster();
    let reads = 0;
    c.onStateRead(() => {
      if (++reads === 2) c.state.generation++;
    });
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 5000)).toBe(0);
    expect(c.api.patch).not.toHaveBeenCalled();
  });
  it("cannot scale a rollback target after its expiry marker is renewed", async () => {
    const c = cluster();
    c.onPatch(() => {
      c.deployment.metadata.annotations![RETENTION_EXPIRY_ANNOTATION] = JSON.stringify({
        buildId: "old",
        expiresAt: 3_600_000,
      });
      c.deployment.metadata.resourceVersion = "20";
      c.deployment.spec!.replicas = 2;
    });
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 5000)).toBe(0);
    expect(c.deployment.spec!.replicas).toBe(2);
  });
  it("cannot scale a Deployment recreated under the same name", async () => {
    const c = cluster();
    c.onPatch(() => {
      c.deployment.metadata.uid = "replacement";
      c.deployment.spec!.replicas = 2;
    });
    expect(await cleanupExpiredRetention(c.api, "rel", "ns", 5000)).toBe(0);
    expect(c.deployment.spec!.replicas).toBe(2);
  });
  it("keeps capacity when the API cannot prove state", async () => {
    const c = cluster();
    vi.mocked(c.api.get).mockRejectedValueOnce(new Error("unavailable"));
    await expect(cleanupExpiredRetention(c.api, "rel", "ns", 5000)).rejects.toThrow("unavailable");
    expect(c.api.patch).not.toHaveBeenCalled();
  });
  it("does not treat an RBAC failure as successful cleanup", async () => {
    const c = cluster();
    vi.mocked(c.api.patch).mockRejectedValueOnce(
      Object.assign(new Error("forbidden"), { status: 403 }),
    );
    await expect(cleanupExpiredRetention(c.api, "rel", "ns", 5000)).rejects.toThrow("forbidden");
    expect(c.deployment.spec!.replicas).toBe(1);
  });
});

it("renders a bounded, credential-isolated cleanup job using the pinned pool image", () => {
  const yaml = renderRetentionCleanup({
    releaseName: "rel",
    buildId: "new",
    poolName: "web",
    nodeArchitecture: "arm64",
    imageDigest: "sha256:" + "a".repeat(64),
    pullSecrets: ["registry-auth"],
  });
  expect(yaml).toContain("kind: CronJob");
  expect(yaml).toContain("concurrencyPolicy: Forbid");
  expect(yaml).toContain("activeDeadlineSeconds: 90");
  expect(yaml).toContain("/app/retention-cleanup.cjs");
  expect(yaml).toContain("image.repository }}@sha256:");
  expect(yaml).toContain("registry-auth");
  expect(yaml).toContain("automountServiceAccountToken: false");
  expect(yaml).not.toContain('resources: ["secrets"]');
  // deployments/scale is gated on .Values.retention.scaleTargets and bound by resourceNames (CWE-266).
  expect(yaml).toContain("{{- if and .Values.retention .Values.retention.scaleTargets }}");
  expect(yaml).toContain('resources: ["deployments/scale"]');
  expect(yaml).toContain("resourceNames:");
  expect(yaml).toContain('verbs: ["patch"]');
  expect(yaml).toContain("readOnlyRootFilesystem: true");
});

it("omits deployments/scale entirely when scaleTargets is empty and constrains resourceNames when set (CWE-266)", () => {
  const empty = renderRetentionCleanup({
    releaseName: "rel",
    buildId: "new",
    poolName: "web",
    nodeArchitecture: "amd64",
    scaleTargets: [],
  });
  expect(empty).not.toContain('resources: ["deployments/scale"]');

  const scoped = renderRetentionCleanup({
    releaseName: "rel",
    buildId: "new",
    poolName: "web",
    nodeArchitecture: "amd64",
    scaleTargets: ["rel-web-old1"],
  });
  expect(scoped).toContain('resources: ["deployments/scale"]');
  expect(scoped).toContain('- "rel-web-old1"');
  expect(scoped).toContain('verbs: ["patch"]');
  expect(scoped).not.toContain('verbs: ["get", "patch"]');
});

it("syncRetentionCleanupScaleTargets arms standby resourceNames post-cutover and revokes them on rollback (M2)", async () => {
  const { syncRetentionCleanupScaleTargets } = await import("../src/cutover/retention-expiry.js");
  const exec = await import("../src/cli/exec.js");
  const spy = vi.spyOn(exec, "execCapture");
  try {
    const baseRole = {
      rules: [
        {
          apiGroups: [""],
          resources: ["configmaps"],
          resourceNames: ["rel-adapter-state"],
          verbs: ["get"],
        },
        { apiGroups: ["apps"], resources: ["deployments"], verbs: ["list"] },
      ],
    };
    const patches: Array<Record<string, unknown>> = [];
    spy.mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "role") {
        return { exitCode: 0, stdout: JSON.stringify(baseRole), stderr: "" };
      }
      if (args[0] === "patch" && args[1] === "role") {
        patches.push(JSON.parse(args[args.indexOf("-p") + 1]!) as Record<string, unknown>);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const armed = await syncRetentionCleanupScaleTargets({
      releaseName: "rel",
      namespace: "prod",
      scaleTargets: ["rel-web-old"],
    });
    expect(armed).toBe("patched");
    expect(patches[0]).toEqual({
      rules: [
        ...baseRole.rules,
        {
          apiGroups: ["apps"],
          resources: ["deployments/scale"],
          resourceNames: ["rel-web-old"],
          verbs: ["patch"],
        },
      ],
    });

    // Clearing on rollback removes the deployments/scale rule completely.
    const cleared = await syncRetentionCleanupScaleTargets({
      releaseName: "rel",
      namespace: "prod",
      scaleTargets: [],
    });
    expect(cleared).toBe("patched");
    expect(patches[1]).toEqual({ rules: baseRole.rules });

    // Missing retention Role returns "not-found"; RBAC/API errors return "failed".
    spy.mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });
    expect(
      await syncRetentionCleanupScaleTargets({
        releaseName: "rel",
        namespace: "prod",
        scaleTargets: [],
      }),
    ).toBe("not-found");

    spy.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "forbidden" });
    expect(
      await syncRetentionCleanupScaleTargets({
        releaseName: "rel",
        namespace: "prod",
        scaleTargets: [],
      }),
    ).toBe("failed");
  } finally {
    spy.mockRestore();
  }
});

it("syncRetentionCleanupScaleTargets enforces monotonic (generation, phase) fencing against stale arms", async () => {
  const { RETENTION_SCALE_FENCE_ANNOTATION, syncRetentionCleanupScaleTargets } =
    await import("../src/cutover/retention-expiry.js");
  const exec = await import("../src/cli/exec.js");
  const spy = vi.spyOn(exec, "execCapture");
  try {
    let role: {
      metadata: { resourceVersion: string; annotations?: Record<string, string> };
      rules: Array<Record<string, unknown>>;
    } = {
      metadata: { resourceVersion: "1" },
      rules: [
        {
          apiGroups: [""],
          resources: ["configmaps"],
          resourceNames: ["rel-adapter-state"],
          verbs: ["get"],
        },
      ],
    };
    let patchCount = 0;
    spy.mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "role") {
        return { exitCode: 0, stdout: JSON.stringify(role), stderr: "" };
      }
      if (args[0] === "patch" && args[1] === "role") {
        const patch = JSON.parse(args[args.indexOf("-p") + 1]!) as {
          metadata?: { resourceVersion?: string; annotations?: Record<string, string> };
          rules: Array<Record<string, unknown>>;
        };
        if (
          patch.metadata?.resourceVersion &&
          patch.metadata.resourceVersion !== role.metadata.resourceVersion
        ) {
          return { exitCode: 1, stdout: "", stderr: "Conflict" };
        }
        patchCount++;
        role = {
          metadata: {
            resourceVersion: String(Number(role.metadata.resourceVersion) + 1),
            annotations: {
              ...role.metadata.annotations,
              ...patch.metadata?.annotations,
            },
          },
          rules: patch.rules,
        };
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    // 1. Deploy A->B (gen=1) arms standby A.
    expect(
      await syncRetentionCleanupScaleTargets({
        releaseName: "rel",
        namespace: "prod",
        scaleTargets: ["rel-web-a"],
        fence: { generation: 1, phase: "arm" },
      }),
    ).toBe("patched");
    expect(role.metadata.annotations?.[RETENTION_SCALE_FENCE_ANNOTATION]).toBe("1:arm");

    // 2. Rollback B->A (at gen=1) revokes scale authority before touching traffic.
    expect(
      await syncRetentionCleanupScaleTargets({
        releaseName: "rel",
        namespace: "prod",
        scaleTargets: [],
        fence: { generation: 1, phase: "revoke" },
      }),
    ).toBe("patched");
    expect(role.metadata.annotations?.[RETENTION_SCALE_FENCE_ANNOTATION]).toBe("1:revoke");

    // 3. Stale post-cutover arm at gen=1 (the retention-expiry.tla.ts counterexample) MUST be refused.
    const patchesBeforeStale = patchCount;
    expect(
      await syncRetentionCleanupScaleTargets({
        releaseName: "rel",
        namespace: "prod",
        scaleTargets: ["rel-web-a"],
        fence: { generation: 1, phase: "arm" },
      }),
    ).toBe("stale");
    expect(patchCount).toBe(patchesBeforeStale);

    // 4. Rollback commits gen=2 and arms standby B; a stale gen=1 revoke is refused.
    expect(
      await syncRetentionCleanupScaleTargets({
        releaseName: "rel",
        namespace: "prod",
        scaleTargets: ["rel-web-b"],
        fence: { generation: 2, phase: "arm" },
      }),
    ).toBe("patched");
    expect(
      await syncRetentionCleanupScaleTargets({
        releaseName: "rel",
        namespace: "prod",
        scaleTargets: [],
        fence: { generation: 1, phase: "revoke" },
      }),
    ).toBe("stale");
  } finally {
    spy.mockRestore();
  }
});

it("TLA replay: retention-expiry rejects a delayed arm after rollback revokes the Role", async () => {
  const { syncRetentionCleanupScaleTargets, RETENTION_SCALE_FENCE_ANNOTATION: key } =
    await import("../src/cutover/retention-expiry.js");
  const exec = await import("../src/cli/exec.js");
  const steps = replaySteps("retention-expiry");
  const common = { releaseName: "rel", namespace: "prod" };
  let role = {
    metadata: { resourceVersion: "1", annotations: {} as Record<string, string> },
    rules: [] as unknown[],
  };
  const spy = vi.spyOn(exec, "execCapture");
  try {
    steps.take("deployCheckStillCurrent");
    spy.mockImplementation(async (cmd, args) => {
      expect([cmd, args[1]]).toEqual(["kubectl", "role"]);
      if (args[0] === "get") {
        const stdout = JSON.stringify(role);
        if (steps.peek() === "deployReadRole") {
          steps.take("deployReadRole");
          // Hold the original GET reply while the other actor reads and patches.
          steps.take("rollbackRevokeRole");
          expect(
            await syncRetentionCleanupScaleTargets({
              ...common,
              scaleTargets: [],
              fence: { generation: 1, phase: "revoke" },
            }),
          ).toBe("patched");
        }
        return { exitCode: 0, stdout, stderr: "" };
      }
      expect(args[0]).toBe("patch");
      const patch = JSON.parse(args[args.indexOf("-p") + 1]!);
      if (patch.metadata?.annotations?.[key] === "1:arm") steps.take("deployPatchRoleA");
      const rv = patch.metadata?.resourceVersion;
      if (rv && rv !== role.metadata.resourceVersion)
        return { exitCode: 1, stdout: "", stderr: "Conflict" };
      role = {
        ...patch,
        metadata: {
          ...patch.metadata,
          resourceVersion: String(Number(role.metadata.resourceVersion) + 1),
        },
      };
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    expect(
      await syncRetentionCleanupScaleTargets({
        ...common,
        scaleTargets: ["rel-web-a"],
        fence: { generation: 1, phase: "arm" },
      }),
    ).toBe("failed");
    // Only the Role effects are replayed. These model actions bring A back
    // into service without further Role changes.
    for (const action of [
      "rollbackProtectA",
      "rollbackScaleUpA",
      "rollbackSwitchTrafficToA",
      "rollbackCommitState",
    ])
      steps.take(action);
    steps.done();
    expect(role.metadata.annotations[key]).toBe("1:revoke");
    expect(role.rules).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});
