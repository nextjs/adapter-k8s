import { replaySteps } from "../verification/model-mutations/replay.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/cli/exec.js");
vi.mock("../../src/cutover/gke-backends.js");
import { execCapture } from "../../src/cli/exec.js";
import { GkeBackends } from "../../src/cutover/gke-backends.js";
import { replaceServiceSelector } from "../../src/cutover/service-selector.js";

const original = {
  "app.kubernetes.io/name": "app",
  "app.kubernetes.io/component": "web",
  "app.kubernetes.io/version": "old",
};
const next = { ...original, "app.kubernetes.io/version": "new" };
const annotations = {
  "cloud.google.com/neg-status": JSON.stringify({
    network_endpoint_groups: { "3000": "fixture-neg" },
  }),
};
const opts = {
  writer: "attempt-1",
  namespace: "default",
  service: "app-web",
  original,
  next,
  annotations,
  projectId: "my-project",
};
const oldPod = {
  metadata: { name: "old-pod", uid: "old-uid" },
  status: { podIP: "10.0.0.1", conditions: [{ type: "Ready", status: "True" }] },
};
const newPod = {
  metadata: { name: "new-pod", uid: "new-uid" },
  status: { podIP: "10.0.0.2", conditions: [{ type: "Ready", status: "True" }] },
};
let selector: Record<string, string>;
let serviceUid: string | undefined;
let serviceRv: number | undefined;
let writer: string | undefined;
let fenceAnnotation: string | undefined;
let patches: Record<string, string>[];
let fencePatches: unknown[];
let labels: Map<string, Set<string>>;
let health: ReturnType<typeof vi.fn>;
let failFinal: boolean;
let failRestore: boolean;
let failFence: boolean;
let stageOutcome:
  | "ok"
  | "timeout-inflight"
  | "timeout-then-commit-before-fence"
  | "rv-bumped-reject";
let delayedStagePatch: { op: string; path: string; value?: unknown }[] | undefined;
let missingPod: boolean;
let recovery: string | undefined;
let unlabelled: boolean;
let loseFinalResponse: boolean;
let competingSelector: boolean;
const ok = (value: unknown = "") => ({
  exitCode: 0,
  stdout: typeof value === "string" ? value : JSON.stringify(value),
  stderr: "",
});

function applyServiceJsonPatch(patch: { op: string; path: string; value?: unknown }[]): boolean {
  let nextSelector = selector;
  let nextRecovery = recovery;
  let nextFence = fenceAnnotation;
  let nextWriter = writer;
  for (const op of patch) {
    if (op.path === "/spec/selector") {
      if (op.op === "test") {
        if (JSON.stringify(op.value) !== JSON.stringify(selector)) return false;
      } else if (op.op === "replace") {
        nextSelector = op.value as Record<string, string>;
      }
      continue;
    }
    if (op.path === "/metadata/annotations/adapter-k8s.io~1selector-writer") {
      if (op.op === "add") nextWriter = op.value as string;
      else if (op.op === "test" && nextWriter !== op.value) return false;
      continue;
    }
    if (op.path === "/metadata/uid") {
      if (op.op === "test" && op.value !== serviceUid) return false;
      continue;
    }
    if (op.path === "/metadata/resourceVersion") {
      if (
        op.op === "test" &&
        op.value !== (serviceRv === undefined ? undefined : String(serviceRv))
      )
        return false;
      continue;
    }
    if (op.path === "/metadata/annotations/adapter-k8s.io~1backend-warmup") {
      if (op.op === "add") nextRecovery = op.value as string;
      else if (op.op === "test" && nextRecovery !== op.value) return false;
      else if (op.op === "remove") nextRecovery = undefined;
      continue;
    }
    if (op.path === "/metadata/annotations/adapter-k8s.io~1backend-warmup-fence") {
      if (op.op === "add") nextFence = op.value as string;
      continue;
    }
    throw new Error(`Unexpected Service JSON patch path: ${op.path}`);
  }
  selector = nextSelector;
  writer = nextWriter;
  recovery = nextRecovery;
  fenceAnnotation = nextFence;
  if (serviceRv !== undefined) serviceRv += 1;
  return true;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  selector = { ...original };
  serviceUid = "service-uid";
  serviceRv = 1;
  fenceAnnotation = undefined;
  writer = undefined;
  patches = [];
  fencePatches = [];
  labels = new Map();
  failFinal = false;
  failRestore = false;
  failFence = false;
  stageOutcome = "ok";
  delayedStagePatch = undefined;
  missingPod = false;
  recovery = undefined;
  unlabelled = false;
  loseFinalResponse = false;
  competingSelector = false;
  health = vi.fn().mockResolvedValue(new Set(["10.0.0.2"]));
  vi.mocked(GkeBackends).mockImplementation(
    class {
      discover = vi.fn().mockResolvedValue([{ name: "backend" }]);
      healthy = health;
    } as any,
  );
  vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
    if (args[0] === "get" && args[1] === "pods") {
      const target = args[args.indexOf("-l") + 1]!.includes("version=new");
      if (recovery) {
        const label = JSON.parse(recovery).label;
        const items = (target ? [newPod] : [oldPod]).map((p) => ({
          ...p,
          metadata: { ...p.metadata, labels: target && unlabelled ? {} : { [label]: "1" } },
        }));
        return ok({ items: target && missingPod ? [] : items });
      }
      return ok({ items: target ? (missingPod ? [] : [newPod]) : [oldPod] });
    }
    if (args[0] === "get" && args[1] === "service") {
      const serviceAnnotations: Record<string, string> = {};
      if (writer !== undefined) serviceAnnotations["adapter-k8s.io/selector-writer"] = writer;
      if (recovery !== undefined) serviceAnnotations["adapter-k8s.io/backend-warmup"] = recovery;
      if (fenceAnnotation !== undefined)
        serviceAnnotations["adapter-k8s.io/backend-warmup-fence"] = fenceAnnotation;
      return ok({
        metadata: {
          ...(serviceUid !== undefined ? { uid: serviceUid } : {}),
          ...(serviceRv !== undefined ? { resourceVersion: String(serviceRv) } : {}),
          annotations: serviceAnnotations,
        },
        spec: { selector },
      });
    }
    const patch = JSON.parse(args[args.indexOf("-p") + 1]!) as {
      op: string;
      path: string;
      value?: unknown;
    }[];
    if (args[1] === "pod") {
      const name = args[2]!;
      expect(patch[0]).toEqual({
        op: "test",
        path: "/metadata/uid",
        value: name === "old-pod" ? "old-uid" : "new-uid",
      });
      const operation = patch.at(-1)!;
      const set = labels.get(name) ?? new Set<string>();
      if (operation.op === "add") set.add(operation.path);
      else set.delete(operation.path);
      labels.set(name, set);
      return ok();
    }
    const isFencePatch = patch.some(
      (op) => op.path === "/metadata/annotations/adapter-k8s.io~1backend-warmup-fence",
    );
    if (isFencePatch) {
      fencePatches.push(patch);
      if (stageOutcome === "timeout-then-commit-before-fence" && delayedStagePatch) {
        expect(applyServiceJsonPatch(delayedStagePatch)).toBe(true);
        delayedStagePatch = undefined;
      }
      if (failFence) return { exitCode: 1, stdout: "", stderr: "fence patch failed" };
      if (!applyServiceJsonPatch(patch))
        return { exitCode: 1, stdout: "", stderr: "fence precondition conflict" };
      return ok();
    }
    expect(patch[0]).toEqual({ op: "test", path: "/spec/selector", value: selector });
    const proposed = patch[1]!.value as Record<string, string>;
    const isStagingPatch = patch.some(
      (op) => op.op === "add" && op.path === "/metadata/annotations/adapter-k8s.io~1backend-warmup",
    );
    if (isStagingPatch && stageOutcome !== "ok") {
      if (stageOutcome === "rv-bumped-reject") {
        if (serviceRv !== undefined) serviceRv += 1;
        return { exitCode: 1, stdout: "", stderr: "resourceVersion conflict" };
      }
      delayedStagePatch = patch;
      return { exitCode: 1, stdout: "", stderr: "client timeout while staging patch in flight" };
    }
    if (competingSelector && proposed["app.kubernetes.io/version"] === "new") {
      selector = { ...next };
      if (serviceRv !== undefined) serviceRv += 1;
      return { exitCode: 1, stdout: "", stderr: "selector changed concurrently" };
    }
    if (
      (failFinal && proposed["app.kubernetes.io/version"] === "new") ||
      (failRestore && proposed["app.kubernetes.io/version"] === "old")
    )
      return { exitCode: 1, stdout: "", stderr: "patch failed" };
    if (!applyServiceJsonPatch(patch))
      return { exitCode: 1, stdout: "", stderr: "selector precondition conflict" };
    patches.push(proposed);
    if (loseFinalResponse && proposed["app.kubernetes.io/version"] === "new")
      return { exitCode: 1, stdout: "", stderr: "response lost after applying patch" };
    return ok();
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GKE Service cutover", () => {
  it("recognizes an adopted selector after losing the reply to a no-op retry", async () => {
    selector = { ...next };
    writer = "older-attempt";
    loseFinalResponse = true;
    const result = await replaceServiceSelector({ ...opts, annotations: {}, original: next });
    expect(result.exitCode).toBe(0);
    expect(writer).toBe(opts.writer);
  });

  it("does not claim another writer's matching destination on a direct patch failure", async () => {
    competingSelector = true;
    writer = "other-attempt";
    const result = await replaceServiceSelector({ ...opts, annotations: {} });
    expect(result.uncertain).toBe(true);
    expect(selector).toEqual(next);
    expect(writer).toBe("other-attempt");
  });

  it("rejects stale undo before admitting the old build into NEG overlap", async () => {
    writer = "later-attempt";
    const result = await replaceServiceSelector({ ...opts, undo: true });
    expect(result.exitCode).toBe(1);
    expect(patches).toHaveLength(0);
    expect(selector).toEqual(original);
    expect(recovery).toBeUndefined();
    expect(writer).toBe("later-attempt");
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("does not invent a backend for GKE's automatic ingress annotation on an internal Service", async () => {
    const result = await replaceServiceSelector({
      ...opts,
      annotations: { "cloud.google.com/neg": '{"ingress":true}' },
    });
    expect(result.exitCode).toBe(0);
    expect(patches).toEqual([next]);
    expect(GkeBackends).not.toHaveBeenCalled();
    expect(labels.size).toBe(0);
  });

  it.each([
    '{"exposed_ports":{"3000":{}}}',
    '{"ingress":true,"exposed_ports":{"3000":{}}}',
    "broken-json",
  ])("refuses incomplete or malformed NEG configuration %s", async (configuration) => {
    const result = await replaceServiceSelector({
      ...opts,
      annotations: { "cloud.google.com/neg": configuration },
    });
    expect(result.exitCode).not.toBe(0);
    expect(patches).toHaveLength(0);
    expect(selector).toEqual(original);
  });

  it("TLA replay: gke-neg-warmup keeps both builds after one healthy observation", async () => {
    const steps = replaySteps("gke-neg-warmup");
    const capture = vi.mocked(execCapture).getMockImplementation()!;
    vi.mocked(execCapture).mockImplementation(async (cmd, args, options) => {
      if (args[0] === "get" && args[1] === "service" && steps.peek() === "cliLabelPods") {
        expect(labels.get("old-pod")?.size).toBe(1);
        expect(labels.get("new-pod")?.size).toBe(1);
        steps.take("cliLabelPods");
        steps.take("cliReadServiceBeforeStage");
      }
      const staging = args[0] === "patch" && args[1] === "service" && !recovery;
      if (staging) steps.take("cliSendStagingPatch");
      const reply = await capture(cmd, args, options);
      if (staging && reply.exitCode === 0) steps.take("apiApplyStageReplyOk");
      return reply;
    });
    health.mockImplementationOnce(async () => {
      steps.take("gkeEnableDrainingAndHealth");
      steps.take("cliPollHealth");
      return new Set(["10.0.0.2"]);
    });
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(0);
    // At the mutant's final PATCH boundary, the real Service must still
    // overlap. Continue the clock to ensure the real promotion also succeeds.
    steps.take("cliSendFinalPatch");
    steps.take("apiApplyFinalReplyOk");
    steps.done();
    expect(health).toHaveBeenCalledTimes(1);
    expect(patches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(patches).toHaveLength(1);
    expect(selector["app.kubernetes.io/version"]).toBeUndefined();
    const key = Object.keys(selector).find((k) => k.startsWith("adapter-k8s.io/warm-"))!;
    expect(key).toBeTruthy();
    expect(JSON.parse(recovery!)).toEqual({ original, next, label: key });
    expect(labels.get("old-pod")!.size).toBe(1);
    expect(labels.get("new-pod")!.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).exitCode).toBe(0);
    expect(selector).toEqual(next);
    expect(recovery).toBeUndefined();
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("checks middleware after GKE discovery and labelling, before admitting green", async () => {
    const confirmRouting = async () => {
      if (labels.get("new-pod")?.size) throw new Error("routing unavailable");
    };
    const pending = replaceServiceSelector({ ...opts, confirmRouting });
    await vi.advanceTimersByTimeAsync(30000);
    expect((await pending).exitCode).toBe(1);
    expect(patches).toHaveLength(0);
    expect(selector).toEqual(original);
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("restores the outgoing selector if middleware stops serving during GKE overlap", async () => {
    const confirmRouting = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("routing unavailable"));
    const pending = replaceServiceSelector({ ...opts, confirmRouting });
    await vi.advanceTimersByTimeAsync(30000);
    expect((await pending).exitCode).toBe(1);
    expect(selector).toEqual(original);
    expect(recovery).toBeUndefined();
    expect(patches).toHaveLength(2);
    expect(patches).not.toContainEqual(next);
  });

  it("resets the propagation interval when any attached backend loses health", async () => {
    health.mockResolvedValueOnce(new Set(["10.0.0.2"])).mockResolvedValueOnce(new Set());
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(patches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await result).exitCode).toBe(0);
  });

  it("restores the exact old selector on a bounded health timeout", async () => {
    health.mockResolvedValue(new Set());
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await result).exitCode).toBe(1);
    expect(selector).toEqual(original);
    expect(recovery).toBeUndefined();
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("restores the selector when the final patch fails", async () => {
    failFinal = true;
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await result).exitCode).toBe(1);
    expect(selector).toEqual(original);
  });

  it("keeps labels and capacity if recovery cannot safely restore the selector", async () => {
    failFinal = true;
    failRestore = true;
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await result).stderr).toContain("both builds in place");
    expect([...labels.values()].every((s) => s.size === 1)).toBe(true);
    expect(selector["app.kubernetes.io/version"]).toBeUndefined();
    expect(JSON.parse(recovery!).original).toEqual(original);
  });

  it("accepts a confirmed final patch after a lost response without a cold switch back", async () => {
    loseFinalResponse = true;
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await result).exitCode).toBe(0);
    expect(selector).toEqual(next);
    expect(patches).toHaveLength(2);
    expect(recovery).toBeUndefined();
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("does not undo another writer's matching destination before our final patch", async () => {
    health.mockImplementationOnce(async () => {
      selector = { ...next };
      recovery = undefined;
      throw new Error("backend read failed");
    });
    const result = await replaceServiceSelector(opts);
    expect(result.exitCode).toBe(1);
    expect(selector).toEqual(next);
    expect(patches).toHaveLength(1);
  });

  it("does not claim a matching destination with an outstanding recovery marker", async () => {
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(29_999);
    competingSelector = true;
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).exitCode).toBe(1);
    expect(selector).toEqual(next);
    expect(recovery).toBeDefined();
    expect(patches).toHaveLength(1);
  });

  it("rechecks pod identity when the final backend response races an eviction", async () => {
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(29_999);
    // The GKE backend can still report a healthy IP after the pod has left.
    health.mockImplementationOnce(async () => {
      missingPod = true;
      return new Set(["10.0.0.2"]);
    });
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).stderr).toContain("Incoming pod set changed");
    expect(selector).toEqual(original);
    expect(recovery).toBeUndefined();
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("does not promote on a healthy response arriving after the warmup deadline", async () => {
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(29_999);
    health.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 300_000);
      return new Set(["10.0.0.2"]);
    });
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).stderr).toContain("did not stabilize");
    expect(selector).toEqual(original);
    expect(recovery).toBeUndefined();
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("aborts if a verified incoming pod disappears during warm-up", async () => {
    const result = replaceServiceSelector(opts);
    await vi.advanceTimersByTimeAsync(1);
    missingPod = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await result).stderr).toContain("Incoming pod set changed");
    expect(selector).toEqual(original);
  });

  it("fails closed without cloud identity before mutating endpoints", async () => {
    expect((await replaceServiceSelector({ ...opts, projectId: undefined })).exitCode).toBe(1);
    expect(execCapture).not.toHaveBeenCalled();
  });

  it("leaves generic Service cutovers as a single selector CAS", async () => {
    expect((await replaceServiceSelector({ ...opts, annotations: {} })).exitCode).toBe(0);
    expect(execCapture).toHaveBeenCalledTimes(1);
    expect(selector).toEqual(next);
    expect(GkeBackends).not.toHaveBeenCalled();
  });

  it("fences a timed-out staging PATCH by advancing resourceVersion before stripping pod labels", async () => {
    stageOutcome = "timeout-inflight";
    const result = await replaceServiceSelector(opts);
    expect(result.exitCode).toBe(1);
    expect(result.uncertain).toBe(false);
    expect(fencePatches).toHaveLength(1);
    expect(selector).toEqual(original);
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
    // If the delayed staging PATCH arrives after cleanup, its RV precondition MUST fail
    // so the Service can never flip to an unlabelled overlap selector selecting zero pods.
    expect(delayedStagePatch).toBeDefined();
    expect(applyServiceJsonPatch(delayedStagePatch!)).toBe(false);
    expect(selector).toEqual(original);
  });

  it("restores overlap cleanly if a delayed staging PATCH commits right before the fence PATCH", async () => {
    stageOutcome = "timeout-then-commit-before-fence";
    const result = await replaceServiceSelector(opts);
    expect(result.exitCode).toBe(1);
    expect(result.uncertain).toBe(false);
    expect(fencePatches).toHaveLength(1);
    expect(selector).toEqual(original);
    expect(recovery).toBeUndefined();
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("retains pod labels and returns uncertain if the fence PATCH fails while RV has not moved", async () => {
    stageOutcome = "timeout-inflight";
    failFence = true;
    const result = await replaceServiceSelector(opts);
    expect(result.exitCode).toBe(1);
    expect(result.uncertain).toBe(true);
    expect(result.stderr).toContain("leaving warm-up labels");
    expect([...labels.values()].every((s) => s.size === 1)).toBe(true);
    // Even if the delayed staging PATCH later commits, both pods still carry the overlap label.
    expect(applyServiceJsonPatch(delayedStagePatch!)).toBe(true);
    expect([...labels.values()].every((s) => s.size === 1)).toBe(true);
  });

  it("retains pod labels and returns uncertain if staging PATCH had no resourceVersion fence", async () => {
    serviceRv = undefined;
    stageOutcome = "timeout-inflight";
    const result = await replaceServiceSelector(opts);
    expect(result.exitCode).toBe(1);
    expect(result.uncertain).toBe(true);
    expect(fencePatches).toHaveLength(0);
    expect([...labels.values()].every((s) => s.size === 1)).toBe(true);
  });

  it("skips the fence PATCH and cleans up labels when readback proves RV already moved past stageRv", async () => {
    stageOutcome = "rv-bumped-reject";
    const result = await replaceServiceSelector(opts);
    expect(result.exitCode).toBe(1);
    expect(result.uncertain).toBe(false);
    expect(fencePatches).toHaveLength(0);
    expect(selector).toEqual(original);
    expect([...labels.values()].every((s) => s.size === 0)).toBe(true);
  });
});

it.each([
  { original: { ...original, "adapter-k8s.io/warm-abc": "1" } },
  { next: { ...next, "adapter-k8s.io/warm-abc": "1" } },
  { annotations: { "adapter-k8s.io/backend-warmup": "" } },
])("rejects interrupted overlap before touching pods or selectors %j", async (change) => {
  await expect(
    replaceServiceSelector({ ...opts, annotations: {}, ...change }),
  ).resolves.toMatchObject({
    exitCode: 1,
    stderr: expect.stringMatching(/unfinished backend warm-up/),
  });
  expect(execCapture).not.toHaveBeenCalled();
});

describe("resuming a verified interrupted rollback", () => {
  const label = "adapter-k8s.io/warm-" + "a".repeat(32);
  function interrupted() {
    selector = { "app.kubernetes.io/name": "app", [label]: "1" };
    recovery = JSON.stringify({ original, next, label });
    return {
      ...opts,
      resume: { label, uid: "service-uid" },
      annotations: { ...annotations, "adapter-k8s.io/backend-warmup": recovery },
    };
  }
  it("waits a fresh stable interval and completes only the existing overlap", async () => {
    const pending = replaceServiceSelector(interrupted());
    await vi.advanceTimersByTimeAsync(29999);
    expect(patches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).exitCode).toBe(0);
    expect(patches).toEqual([next]);
    expect(recovery).toBeUndefined();
    expect(
      vi.mocked(execCapture).mock.calls.filter(([, a]) => a[0] === "patch" && a[1] === "pod"),
    ).toHaveLength(2);
  });
  it("checks committed state again after backend propagation and stops on a new generation", async () => {
    const pending = replaceServiceSelector({
      ...interrupted(),
      confirmState: async () => {
        throw new Error("generation changed");
      },
    });
    await vi.advanceTimersByTimeAsync(30000);
    expect((await pending).stderr).toContain("generation changed");
    expect(recovery).toBeDefined();
    expect(vi.mocked(execCapture).mock.calls.some(([, a]) => a[0] === "patch")).toBe(false);
  });
  it("keeps the original marker and labelled pods on health failure", async () => {
    health.mockRejectedValueOnce(new Error("health unavailable"));
    const result = await replaceServiceSelector(interrupted());
    expect(result.stderr).toContain("health unavailable");
    expect(recovery).toBeDefined();
    expect(vi.mocked(execCapture).mock.calls.some(([, a]) => a[0] === "patch")).toBe(false);
  });
  it("rejects an incoming replacement without the overlap label", async () => {
    const params = interrupted();
    unlabelled = true;
    const result = await replaceServiceSelector(params);
    expect(result.stderr).toMatch(/overlap pod/);
    expect(vi.mocked(execCapture).mock.calls.some(([, a]) => a[0] === "patch")).toBe(false);
  });
});
