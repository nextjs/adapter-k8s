import { it, expect } from "vitest";
import { checkRollout, checkStalledPool, injectRolloutFault } from "../scripts/k3s/rollout.mjs";

function fixture() {
  const state = { buildId: "green", previousBuildId: "blue", generation: 2 };
  const images = {
    pool: "registry/pool@sha256:" + "a".repeat(64),
    routing: "registry/routing@sha256:" + "b".repeat(64),
  };
  const pod = (nodeName: string, role: "pool" | "routing") => ({
    metadata: { name: role + nodeName },
    spec: {
      nodeName,
      containers: [
        { name: role === "pool" ? "pool-server" : "routing-service", image: images[role] },
      ],
    },
    status: {
      containerStatuses: [
        { name: role === "pool" ? "pool-server" : "routing-service", imageID: images[role] },
      ],
      conditions: [{ type: "Ready", status: "True" }],
    },
  });
  return {
    state,
    cluster: { ...state },
    expected: "green",
    lastGeneration: 1,
    previous: "blue",
    images,
    selectors: ["green", "green"],
    pods: ["one", "two"].flatMap((n) => [pod(n, "pool"), pod(n, "routing")]),
  };
}
it("requires the expected digest on ready replicas across nodes", () => {
  expect(() => checkRollout(fixture())).not.toThrow();
});
it.each([
  (f: ReturnType<typeof fixture>) => (f.lastGeneration = 2),
  (f: ReturnType<typeof fixture>) => (f.pods[0]!.status.containerStatuses[0]!.imageID = "stale"),
  (f: ReturnType<typeof fixture>) => f.cluster.generation--,
  (f: ReturnType<typeof fixture>) => (f.state.previousBuildId = "green"),
  (f: ReturnType<typeof fixture>) => (f.selectors[1] = "blue"),
  (f: ReturnType<typeof fixture>) => (f.pods[2]!.spec.nodeName = "one"),
  (f: ReturnType<typeof fixture>) =>
    (f.pods[1]!.spec.containers[0]!.image = "registry/routing:green"),
  (f: ReturnType<typeof fixture>) => (f.pods[2]!.status.conditions[0]!.status = "False"),
  (f: ReturnType<typeof fixture>) =>
    Object.assign(f.pods[0]!.metadata, { deletionTimestamp: "now" }),
])("rejects a partial cutover or stale replica %#", (mutate) => {
  const f = fixture();
  mutate(f);
  expect(() => checkRollout(f)).toThrow();
});

function stalledPool() {
  const deployment = {
    metadata: { name: "probe-default-green", generation: 2 },
    spec: { replicas: 2 },
    status: {
      observedGeneration: 2,
      conditions: [{ type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded" }],
    },
  };
  const pods = ["one", "two"].map((name) => ({
    metadata: { name, labels: { "app.kubernetes.io/version": "green" } },
    spec: { readinessGates: [{ conditionType: "adapter-k8s.dev/hold" }] },
    status: {
      conditions: [
        { type: "ContainersReady", status: "True" },
        { type: "Ready", status: "False", reason: "ReadinessGatesNotReady" },
      ],
    },
  }));
  return { deployment, pods };
}
it("distinguishes the deliberate rollout stall from a broken build", () => {
  const { deployment, pods } = stalledPool();
  expect(() => checkStalledPool(deployment, pods, "green")).not.toThrow();
});
it.each([
  (f: ReturnType<typeof stalledPool>) => f.deployment.status.observedGeneration--,
  (f: ReturnType<typeof stalledPool>) =>
    (f.deployment.status.conditions[0]!.reason = "ReplicaSetUpdated"),
  (f: ReturnType<typeof stalledPool>) => f.pods.pop(),
  (f: ReturnType<typeof stalledPool>) => (f.pods[0]!.status.conditions[0]!.status = "False"),
  (f: ReturnType<typeof stalledPool>) =>
    (f.pods[1]!.metadata.labels["app.kubernetes.io/version"] = "blue"),
  (f: ReturnType<typeof stalledPool>) =>
    (f.pods[0]!.spec.readinessGates[0]!.conditionType = "other"),
  (f: ReturnType<typeof stalledPool>) => (f.pods[1]!.status.conditions[1]!.status = "True"),
])("rejects unrelated deployment failures %#", (mutate) => {
  const f = stalledPool();
  mutate(f);
  expect(() => checkStalledPool(f.deployment, f.pods, "green")).toThrow();
});

const template = `spec:
  minReadySeconds: 30
  template:
    spec:
      automountServiceAccountToken: false
      containers:
        - name: routing-service
          image: "registry/routing-service{{ .Values.tag }}"
`;

it("limits the fault to one generated chart template and preserves Helm interpolation elsewhere", () => {
  const pool = injectRolloutFault(template, "stall-pool");
  expect(pool).toContain("progressDeadlineSeconds: 50");
  expect(pool).toContain("adapter-k8s.dev/hold");
  expect(pool).toContain("{{ .Values.tag }}");
  const routing = injectRolloutFault(template, "stall-routing");
  expect(routing).toContain("progressDeadlineSeconds: 50");
  expect(routing).toContain("registry/routing-service@sha256:" + "0".repeat(64));
  expect(routing).not.toContain("adapter-k8s.dev/hold");
});
it.each([
  [template.repeat(2), "stall-pool"],
  [template.replace("minReadySeconds", "unknown"), "stall-routing"],
  [template.replace("routing-service{{", "wrong{{"), "stall-routing"],
  [template.replace("automountServiceAccountToken", "other"), "stall-pool"],
  [template, "unknown"],
])("refuses a missing or ambiguous injection point %#", (text, mode) => {
  expect(() => injectRolloutFault(text, mode)).toThrow(/fault/i);
});

it("checks both portable selectors and rejects an unexpected routing tier", () => {
  const f = { ...fixture(), portable: true };
  expect(() => checkRollout(f)).toThrow();
  f.pods = f.pods.filter((p) => p.spec.containers[0]!.name === "pool-server");
  expect(() => checkRollout(f)).not.toThrow();
  f.selectors[1] = "blue";
  expect(() => checkRollout(f)).toThrow();
});

it("holds only the selected routing revision, leaving startup probes and rollback usable", () => {
  const health = `          startupProbe:
            httpGet:
              path: /readyz
              port: 8081
          readinessProbe:
            httpGet:
              path: /readyz
              port: 8081
`;
  const result = injectRolloutFault(template + health, "stall-partial", "green");
  expect(result).toContain("startupProbe:\n            httpGet:");
  expect(result).toContain("readinessProbe:\n            exec:");
  expect(result).toContain("green");
  expect(() => injectRolloutFault(template + health, "stall-partial", "bad/name")).toThrow();
  expect(() => injectRolloutFault(template + health + health, "stall-partial", "green")).toThrow();
});
