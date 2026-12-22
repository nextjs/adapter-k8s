import { it, expect, vi } from "vitest";
import { snapshotRevertSelectors } from "../../src/cutover/traffic.js";
import { unfinishedWarmup } from "../../src/cutover/service-selector.js";
import { execCapture } from "../../src/cli/exec.js";

vi.mock("../../src/cli/exec.js");

const key = "adapter-k8s.io/warm-" + "0".repeat(32);
const marker = "adapter-k8s.io/backend-warmup";
const version = "app.kubernetes.io/version";
const shared = { "app.kubernetes.io/name": "probe", zone: "north" };
const original = { ...shared, "app.kubernetes.io/component": "web", [version]: "blue" };
const next = { ...original, [version]: "green" };

function fixture() {
  const args = {
    releaseName: "probe",
    namespace: "default",
    poolNames: ["web"],
    currentPoolNames: ["web"],
    state: { buildId: "blue", previousBuildId: "green" },
    previousBuildId: "green",
    resumeLabel: key,
    expectedUid: "svc",
  };
  const live = {
    metadata: {
      uid: "svc",
      annotations: {
        [marker]: JSON.stringify({ original, next, label: key }),
        "cloud.google.com/neg-status": '{"network_endpoint_groups":{"3000":"neg"}}',
      },
    },
    spec: { selector: { ...shared, [key]: "1" } },
  };
  const source = { args, live, origin: "" };
  vi.mocked(execCapture)
    .mockReset()
    .mockImplementation(async (_, argv) => ({
      exitCode: 0,
      stderr: "",
      stdout: argv.includes("probe-origin") ? source.origin : JSON.stringify(live),
    }));
  return source;
}
it("binds the resume pin to live constraints, state and Service identity", async () => {
  const f = fixture();
  const plan = await snapshotRevertSelectors(f.args);
  expect(plan.originalSelectors.get("probe-web")).toEqual(original);
  expect(plan.resume).toEqual({ label: key, uid: "svc" });
});
type Source = ReturnType<typeof fixture>;
it.each([
  (f: Source) => {
    f.args.expectedUid = "another";
  },
  (f: Source) => {
    f.live.metadata.annotations[marker] = "{";
  },
  (f: Source) => {
    f.live.metadata.annotations[marker] = JSON.stringify({
      original,
      next: { ...next, [version]: "other" },
      label: key,
    });
  },
  (f: Source) => {
    f.live.metadata.annotations["cloud.google.com/neg-status"] = "";
  },
  (f: Source) => {
    f.live.spec.selector.zone = "south";
  },
  (f: Source) => {
    Object.assign(f.live.spec.selector, { [key]: "0" });
  },
  (f: Source) => {
    f.args.resumeLabel = "adapter-k8s.io/warm-" + "1".repeat(32);
  },
  (f: Source) => {
    f.args.state.buildId = "pink";
  },
  (f: Source) => {
    f.args.currentPoolNames.push("other");
  },
  (f: Source) => {
    f.origin = "service/probe-origin";
  },
])("refuses a stale or ambiguous resume before any patch %#", async (change) => {
  const f = fixture();
  change(f);
  await expect(snapshotRevertSelectors(f.args)).rejects.toThrow(/Cannot resume warm-up/);
  expect(vi.mocked(execCapture).mock.calls.every(([, args]) => args[0] === "get")).toBe(true);
});

it("does not treat a completed staging-fence annotation as an unfinished warm-up", () => {
  expect(
    unfinishedWarmup("probe-web", original, {
      "adapter-k8s.io/backend-warmup-fence": key,
    }),
  ).toBeUndefined();
});
