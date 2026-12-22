import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fc, it } from "@fast-check/vitest";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";

vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: vi.fn(),
    execCaptureStdin: vi.fn(),
    execOrThrow: vi.fn(),
  };
});

import { execCapture, execCaptureStdin } from "../../src/cli/exec.js";
import { runDestroy } from "../../src/cli/destroy.js";
import {
  canonicalCompositionPlanJson,
  fingerprintCompositionPlan,
  type CompositionPlan,
} from "../../src/composition-plan/index.js";
import { compositionPlanConfigMapName } from "../../src/emit/templates/composition-plan-configmap.js";
import {
  compileTarget,
  defineResourceComponent,
  defineTarget,
  kubernetesCluster,
  manualExposure,
} from "../../src/target/index.js";

const RELEASE = "retry-app";
const NAMESPACE = "apps";
const CURRENT_BUILD = "build-b";
const PREVIOUS_BUILD = "build-a";
const CURRENT_OBJECT = "planned-cm-b";
const PREVIOUS_OBJECT = "planned-cm-a";
const EXTERNAL_ADDRESS = "retry-app-ext-ip";

type FailureTarget =
  | "helm"
  | "deployments"
  | "hpas"
  | "planned-get"
  | "planned-delete"
  | "routing-snapshots"
  | "build-inventory"
  | "internal-secrets"
  | "external-cleanup"
  | "cluster-state"
  | "composition-plans-all"
  | "composition-plans-partial";

const ALL_FAILURE_TARGETS: readonly FailureTarget[] = [
  "helm",
  "deployments",
  "hpas",
  "planned-get",
  "planned-delete",
  "routing-snapshots",
  "build-inventory",
  "internal-secrets",
  "external-cleanup",
  "cluster-state",
  "composition-plans-all",
  "composition-plans-partial",
];

interface ClusterPlannedObject {
  uid: string;
  releaseLabel: string | undefined;
  /** True when the object does not belong to this release (foreign/unlabeled) — NEVER deletable. */
  foreign: boolean;
  /** The destroy-run epoch when a TOCTOU race replaced this object; must NOT be deleted in that epoch. */
  replacedInRun?: number;
}

interface ToctouRace {
  newUid: string;
  newReleaseLabel: string | undefined;
}

interface MockCluster {
  tmpDir: string;
  localStatePath: string;
  planB: CompositionPlan;
  planA: CompositionPlan;
  helmReleasePresent: boolean;
  retainedDeploymentsPresent: boolean;
  retainedHpasPresent: boolean;
  routingSnapshotsPresent: boolean;
  buildInventoryPresent: boolean;
  internalSecretsPresent: boolean;
  externalAddressPresent: boolean;
  clusterState: Record<string, unknown> | null;
  planConfigMaps: Map<string, CompositionPlan>;
  plannedObjects: Map<string, ClusterPlannedObject>;
  toctouOnGet: Map<string, ToctouRace>;
  activeFailures: Set<FailureTarget>;
  deletedProtectedObjects: string[];
  destroyRunCount: number;
  uidCounter: number;
}

interface DestroyModel {
  activeFailures: Set<FailureTarget>;
  foreignObjects: Set<string>;
  toctouArmed: Set<string>;
  completedCleanly: boolean;
}

function buildPlan(options: {
  buildId: string;
  objectName: string;
  externalAddress?: string;
}): CompositionPlan {
  const component = defineResourceComponent({
    name: `comp-${options.buildId}`,
    build(context) {
      return {
        objects: [
          {
            apiVersion: "v1",
            kind: "ConfigMap",
            resource: "configmaps",
            metadata: { name: options.objectName, namespace: context.namespace },
            body: { data: { build: options.buildId } },
          },
        ],
        ...(options.externalAddress
          ? {
              externalCleanup: [
                {
                  kind: "gcp-global-address" as const,
                  projectId: "proj-retry-123",
                  name: options.externalAddress,
                },
              ],
            }
          : {}),
      };
    },
  });
  return compileTarget(
    defineTarget({
      cluster: kubernetesCluster(),
      exposure: manualExposure({
        hosts: [{ hostname: "retry.example.com", tls: { enabled: false } }],
      }),
      resources: [component],
    }),
    {
      releaseName: RELEASE,
      namespace: NAMESPACE,
      buildId: options.buildId,
      imageRegistry: "ghcr.io/example/retry-app",
      pools: ["default"],
      defaultPool: "default",
      failurePolicy: "closed",
      cache: "none",
    },
  ).plan;
}

function planConfigMapJson(value: CompositionPlan): string {
  return JSON.stringify({
    metadata: {
      annotations: {
        "adapter-k8s.dev/composition-digest": fingerprintCompositionPlan(value),
      },
    },
    data: { "plan.json": canonicalCompositionPlanJson(value) },
  });
}

function createClusterFixture(createdDirs: string[]): MockCluster {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-destroy-prop-"));
  createdDirs.push(tmpDir);
  const adapterDir = path.join(tmpDir, ".k8s-adapter");
  const outputDir = path.join(adapterDir, "output");
  mkdirSync(outputDir, { recursive: true });

  const planB = buildPlan({
    buildId: CURRENT_BUILD,
    objectName: CURRENT_OBJECT,
    externalAddress: EXTERNAL_ADDRESS,
  });
  const planA = buildPlan({
    buildId: PREVIOUS_BUILD,
    objectName: PREVIOUS_OBJECT,
  });

  // Only current build B exists locally; previous build A's plan lives ONLY in the cluster.
  writeFileSync(path.join(outputDir, "composition-plan.json"), canonicalCompositionPlanJson(planB));
  writeFileSync(
    path.join(outputDir, "build-metadata.json"),
    JSON.stringify({
      buildId: CURRENT_BUILD,
      compositionPlan: {
        digest: fingerprintCompositionPlan(planB),
        targetFingerprint: planB.target.fingerprint,
      },
    }),
  );

  const initialState = {
    buildId: CURRENT_BUILD,
    previousBuildId: PREVIOUS_BUILD,
    generation: 2,
    compositionPlans: {
      [CURRENT_BUILD]: {
        digest: fingerprintCompositionPlan(planB),
        targetFingerprint: planB.target.fingerprint,
      },
      [PREVIOUS_BUILD]: {
        digest: fingerprintCompositionPlan(planA),
        targetFingerprint: planA.target.fingerprint,
      },
    },
  };
  const localStatePath = path.join(adapterDir, "state.json");
  writeFileSync(localStatePath, JSON.stringify(initialState));

  const cluster: MockCluster = {
    tmpDir,
    localStatePath,
    planB,
    planA,
    helmReleasePresent: true,
    retainedDeploymentsPresent: true,
    retainedHpasPresent: true,
    routingSnapshotsPresent: true,
    buildInventoryPresent: true,
    internalSecretsPresent: true,
    externalAddressPresent: true,
    clusterState: structuredClone(initialState),
    planConfigMaps: new Map([
      [compositionPlanConfigMapName(RELEASE, CURRENT_BUILD), planB],
      [compositionPlanConfigMapName(RELEASE, PREVIOUS_BUILD), planA],
    ]),
    plannedObjects: new Map([
      [CURRENT_OBJECT, { uid: "uid-b-initial", releaseLabel: RELEASE, foreign: false }],
      [PREVIOUS_OBJECT, { uid: "uid-a-initial", releaseLabel: RELEASE, foreign: false }],
    ]),
    toctouOnGet: new Map(),
    activeFailures: new Set(),
    deletedProtectedObjects: [],
    destroyRunCount: 0,
    uidCounter: 1,
  };

  bindClusterMocks(cluster);
  return cluster;
}

function bindClusterMocks(cluster: MockCluster): void {
  const discovery = new Map<string, Array<{ name: string; kind: string }>>([
    [
      "/api/v1",
      [
        { name: "services", kind: "Service" },
        { name: "configmaps", kind: "ConfigMap" },
      ],
    ],
    ["/apis/apps/v1", [{ name: "deployments", kind: "Deployment" }]],
    [
      "/apis/autoscaling/v2",
      [{ name: "horizontalpodautoscalers", kind: "HorizontalPodAutoscaler" }],
    ],
    ["/apis/policy/v1", [{ name: "poddisruptionbudgets", kind: "PodDisruptionBudget" }]],
    ["/apis/networking.k8s.io/v1", [{ name: "networkpolicies", kind: "NetworkPolicy" }]],
    ["/apis/discovery.k8s.io/v1", [{ name: "endpointslices", kind: "EndpointSlice" }]],
  ]);

  vi.mocked(execCapture).mockImplementation(async (command, args) => {
    if (command === "helm" && args[0] === "uninstall") {
      if (cluster.activeFailures.has("helm")) {
        return { exitCode: 1, stdout: "", stderr: "transient helm timeout" };
      }
      if (!cluster.helmReleasePresent) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Error: uninstall: Release not loaded: release: not found",
        };
      }
      cluster.helmReleasePresent = false;
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    if (
      command === "gcloud" &&
      args[0] === "compute" &&
      args[1] === "addresses" &&
      args[2] === "delete"
    ) {
      if (cluster.activeFailures.has("external-cleanup")) {
        return { exitCode: 1, stdout: "", stderr: "transient GCP 503" };
      }
      if (!cluster.externalAddressPresent) {
        return { exitCode: 1, stdout: "", stderr: "ERROR: resource was not found" };
      }
      cluster.externalAddressPresent = false;
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    if (command === "kubectl") {
      if (args.join(" ") === "config current-context") {
        return { exitCode: 0, stdout: "prop-cluster\n", stderr: "" };
      }
      if (args[0] === "get" && args[1] === "--raw") {
        const rawPath = args[2]!;
        if (rawPath === "/version") {
          return { exitCode: 0, stdout: JSON.stringify({ gitVersion: "v1.35.0" }), stderr: "" };
        }
        if (discovery.has(rawPath)) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ resources: discovery.get(rawPath) }),
            stderr: "",
          };
        }
      }
      if (args[0] === "get" && args[1] === "configmap") {
        const name = args[2]!;
        if (name === `${RELEASE}-adapter-state`) {
          return cluster.clusterState
            ? {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: { "state.json": JSON.stringify(cluster.clusterState) },
                }),
                stderr: "",
              }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        const plan = cluster.planConfigMaps.get(name);
        return plan
          ? { exitCode: 0, stdout: planConfigMapJson(plan), stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "get" && args[1] === "configmaps") {
        const name = args[2]!;
        if (cluster.activeFailures.has("planned-get")) {
          return { exitCode: 1, stdout: "", stderr: "transient apiserver 500 on get" };
        }
        const current = cluster.plannedObjects.get(name);
        if (!current) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        const response = {
          exitCode: 0,
          stdout: JSON.stringify({
            metadata: {
              name,
              namespace: NAMESPACE,
              uid: current.uid,
              labels:
                current.releaseLabel !== undefined
                  ? { "adapter-k8s.dev/release": current.releaseLabel }
                  : {},
            },
          }),
          stderr: "",
        };
        // Simulate a concurrent replacement racing strictly AFTER `kubectl get` returned
        // and BEFORE `kubectl delete --raw` reaches the API server!
        const race = cluster.toctouOnGet.get(name);
        if (race) {
          cluster.toctouOnGet.delete(name);
          cluster.plannedObjects.set(name, {
            uid: race.newUid,
            releaseLabel: race.newReleaseLabel,
            foreign: race.newReleaseLabel !== RELEASE,
            replacedInRun: cluster.destroyRunCount,
          });
        }
        return response;
      }
      if (args[0] === "get" && args.includes("json")) {
        return { exitCode: 0, stdout: JSON.stringify({ items: [] }), stderr: "" };
      }
      if (args[0] === "delete") {
        const kind = args[1]!;
        const selector = args.includes("-l") ? (args[args.indexOf("-l") + 1] ?? "") : "";
        if (kind === "deployment") {
          if (cluster.activeFailures.has("deployments")) {
            return { exitCode: 1, stdout: "", stderr: "transient deployment delete error" };
          }
          cluster.retainedDeploymentsPresent = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (kind === "hpa") {
          if (cluster.activeFailures.has("hpas")) {
            return { exitCode: 1, stdout: "", stderr: "transient hpa delete error" };
          }
          cluster.retainedHpasPresent = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (kind === "secret" && selector.includes("internal-secret")) {
          if (cluster.activeFailures.has("internal-secrets")) {
            return { exitCode: 1, stdout: "", stderr: "transient secret delete error" };
          }
          cluster.internalSecretsPresent = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (kind === "configmap" && selector.includes("routing-manifest-snapshot")) {
          if (cluster.activeFailures.has("routing-snapshots")) {
            return { exitCode: 1, stdout: "", stderr: "transient snapshot delete error" };
          }
          cluster.routingSnapshotsPresent = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (kind === "configmap" && selector.includes("retained-build-inventory")) {
          if (cluster.activeFailures.has("build-inventory")) {
            return { exitCode: 1, stdout: "", stderr: "transient inventory delete error" };
          }
          cluster.buildInventoryPresent = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (kind === "configmap" && selector.includes("app.kubernetes.io/managed-by=adapter-k8s")) {
          if (cluster.activeFailures.has("cluster-state")) {
            return { exitCode: 1, stdout: "", stderr: "transient state cm delete error" };
          }
          cluster.clusterState = null;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (
          kind === "configmap" &&
          selector.includes("app.kubernetes.io/component=composition-plan")
        ) {
          if (cluster.activeFailures.has("composition-plans-all")) {
            return { exitCode: 1, stdout: "", stderr: "transient composition-plan delete error" };
          }
          if (cluster.activeFailures.has("composition-plans-partial")) {
            // Simulate partial label-sweep failure: previous build A's ConfigMap gets deleted
            // before an apiserver error aborts the sweep with current build B still remaining.
            cluster.planConfigMaps.delete(compositionPlanConfigMapName(RELEASE, PREVIOUS_BUILD));
            return {
              exitCode: 1,
              stdout: "",
              stderr: "transient apiserver timeout mid-sweep",
            };
          }
          cluster.planConfigMaps.clear();
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      }
    }

    return { exitCode: 0, stdout: "", stderr: "" };
  });

  vi.mocked(execCaptureStdin).mockImplementation(async (command, args, stdin) => {
    if (command === "kubectl" && args[0] === "delete" && args[1] === "--raw") {
      if (cluster.activeFailures.has("planned-delete")) {
        return { exitCode: 1, stdout: "", stderr: "transient apiserver 503 on delete" };
      }
      const rawPath = args[2]!;
      const name = rawPath.split("/").pop()!;
      const existing = cluster.plannedObjects.get(name);
      if (!existing) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Error from server (NotFound): configmaps "${name}" not found`,
        };
      }
      const options = JSON.parse(stdin) as {
        kind?: string;
        apiVersion?: string;
        preconditions?: { uid?: string };
      };
      expect(options.kind).toBe("DeleteOptions");
      expect(options.apiVersion).toBe("v1");
      expect(typeof options.preconditions?.uid).toBe("string");
      if (options.preconditions?.uid !== existing.uid) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Error from server (Conflict): Precondition failed: UID in precondition: ${options.preconditions?.uid}, UID in object meta: ${existing.uid}`,
        };
      }
      // Deletion matched exact UID — verify we NEVER delete a foreign object OR an object
      // replaced via TOCTOU during this very destroy invocation.
      if (existing.foreign || existing.replacedInRun === cluster.destroyRunCount) {
        cluster.deletedProtectedObjects.push(`${name}@${existing.uid}`);
      }
      cluster.plannedObjects.delete(name);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  });
}

async function invokeDestroy(cluster: MockCluster): Promise<"complete" | "incomplete"> {
  cluster.destroyRunCount += 1;
  try {
    await runDestroy({ projectDir: cluster.tmpDir, releaseName: RELEASE, yes: true });
    return "complete";
  } catch (err) {
    if (err instanceof Error && err.message === "process.exit(1)") {
      return "incomplete";
    }
    // Any other throw (such as "Committed composition plan for build-a is missing") is a
    // retry deadlock bug and MUST fail the property!
    throw err;
  }
}

class SetTransientFailuresCommand implements fc.AsyncCommand<DestroyModel, MockCluster> {
  constructor(readonly targets: FailureTarget[]) {}
  check(): boolean {
    return true;
  }
  async run(m: DestroyModel, r: MockCluster): Promise<void> {
    m.activeFailures = new Set(this.targets);
    r.activeFailures = new Set(this.targets);
  }
  toString(): string {
    return `SetTransientFailures(${this.targets.join(",")})`;
  }
}

class ClearTransientFailuresCommand implements fc.AsyncCommand<DestroyModel, MockCluster> {
  check(): boolean {
    return true;
  }
  async run(m: DestroyModel, r: MockCluster): Promise<void> {
    m.activeFailures.clear();
    r.activeFailures.clear();
  }
  toString(): string {
    return "ClearTransientFailures()";
  }
}

type ExternalAbsentResource =
  | "helm"
  | "internal-secrets"
  | "routing-snapshots"
  | "external-address"
  | "obj-b"
  | "obj-a";

class ConcurrentExternalDeleteCommand implements fc.AsyncCommand<DestroyModel, MockCluster> {
  constructor(readonly resource: ExternalAbsentResource) {}
  check(): boolean {
    return true;
  }
  async run(m: DestroyModel, r: MockCluster): Promise<void> {
    switch (this.resource) {
      case "helm":
        r.helmReleasePresent = false;
        break;
      case "internal-secrets":
        r.internalSecretsPresent = false;
        break;
      case "routing-snapshots":
        r.routingSnapshotsPresent = false;
        break;
      case "external-address":
        r.externalAddressPresent = false;
        break;
      case "obj-b":
        if (!r.plannedObjects.get(CURRENT_OBJECT)?.foreign) {
          r.plannedObjects.delete(CURRENT_OBJECT);
          r.toctouOnGet.delete(CURRENT_OBJECT);
          m.toctouArmed.delete(CURRENT_OBJECT);
        }
        break;
      case "obj-a":
        if (!r.plannedObjects.get(PREVIOUS_OBJECT)?.foreign) {
          r.plannedObjects.delete(PREVIOUS_OBJECT);
          r.toctouOnGet.delete(PREVIOUS_OBJECT);
          m.toctouArmed.delete(PREVIOUS_OBJECT);
        }
        break;
    }
  }
  toString(): string {
    return `ConcurrentExternalDelete(${this.resource})`;
  }
}

type ReplacementMode =
  | "foreign-label"
  | "unlabeled"
  | "toctou-race-foreign"
  | "toctou-race-same-label";

class ReplacePlannedObjectCommand implements fc.AsyncCommand<DestroyModel, MockCluster> {
  constructor(
    readonly objectName: typeof CURRENT_OBJECT | typeof PREVIOUS_OBJECT,
    readonly mode: ReplacementMode,
  ) {}
  check(m: Readonly<DestroyModel>): boolean {
    // Only replace objects while destroy hasn't already finished cleanly.
    return !m.completedCleanly;
  }
  async run(m: DestroyModel, r: MockCluster): Promise<void> {
    const newUid = `uid-replaced-${++r.uidCounter}`;
    if (this.mode === "foreign-label" || this.mode === "unlabeled") {
      r.toctouOnGet.delete(this.objectName);
      m.toctouArmed.delete(this.objectName);
      r.plannedObjects.set(this.objectName, {
        uid: newUid,
        releaseLabel: this.mode === "foreign-label" ? "other-release" : undefined,
        foreign: true,
      });
      m.foreignObjects.add(this.objectName);
      return;
    }
    // TOCTOU race: only arm if an owned (non-foreign) object currently exists to be read.
    const existing = r.plannedObjects.get(this.objectName);
    if (existing && !existing.foreign) {
      r.toctouOnGet.set(this.objectName, {
        newUid,
        newReleaseLabel: this.mode === "toctou-race-same-label" ? RELEASE : "other-release",
      });
      m.toctouArmed.add(this.objectName);
    }
  }
  toString(): string {
    return `ReplacePlannedObject(${this.objectName}, ${this.mode})`;
  }
}

class RunDestroyCommand implements fc.AsyncCommand<DestroyModel, MockCluster> {
  check(): boolean {
    return true;
  }
  async run(m: DestroyModel, r: MockCluster): Promise<void> {
    const outcome = await invokeDestroy(r);

    // Core safety invariant #1: a replaced / foreign object is NEVER deleted.
    expect(r.deletedProtectedObjects).toEqual([]);

    // Any armed TOCTOU race that fired with a foreign label promoted that object to foreign.
    for (const [name, obj] of r.plannedObjects) {
      if (obj.foreign) m.foreignObjects.add(name);
    }
    for (const name of m.toctouArmed) {
      if (!r.toctouOnGet.has(name)) m.toctouArmed.delete(name);
    }

    if (outcome === "complete") {
      m.completedCleanly = true;
      // Core safety invariant #2: on clean exit, every adapter-owned resource, cluster state,
      // composition-plan ConfigMap, and local deploy-state file is gone.
      expect(r.helmReleasePresent).toBe(false);
      expect(r.retainedDeploymentsPresent).toBe(false);
      expect(r.retainedHpasPresent).toBe(false);
      expect(r.routingSnapshotsPresent).toBe(false);
      expect(r.buildInventoryPresent).toBe(false);
      expect(r.internalSecretsPresent).toBe(false);
      expect(r.externalAddressPresent).toBe(false);
      expect(r.clusterState).toBeNull();
      expect(r.planConfigMaps.size).toBe(0);
      expect(existsSync(r.localStatePath)).toBe(false);
      for (const obj of r.plannedObjects.values()) {
        expect(obj.foreign).toBe(true);
      }
    } else {
      // Incomplete destroy must preserve local state whenever it was present before.
      // (Note: once a previous destroy already succeeded and removed local state, a later
      // failed retry naturally has no local state to preserve.)
      if (!m.completedCleanly) {
        expect(existsSync(r.localStatePath)).toBe(true);
      }
      // If any Phase 1 step failed, cluster state and composition-plan ConfigMaps MUST NOT
      // have been prematurely deleted!
      const phase1Failed =
        m.activeFailures.has("helm") ||
        m.activeFailures.has("deployments") ||
        m.activeFailures.has("hpas") ||
        m.activeFailures.has("planned-get") ||
        m.activeFailures.has("planned-delete") ||
        m.activeFailures.has("routing-snapshots") ||
        m.activeFailures.has("build-inventory") ||
        m.activeFailures.has("internal-secrets") ||
        m.activeFailures.has("external-cleanup");
      if (phase1Failed && !m.completedCleanly && r.clusterState !== null) {
        // Both build-a and build-b plan ConfigMaps remain intact while Phase 1 is failing.
        expect(r.planConfigMaps.size).toBe(2);
      }
    }
  }
  toString(): string {
    return "RunDestroy()";
  }
}

describe("destroy retry, composition-plan durability, and UID TOCTOU properties", () => {
  const createdDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (createdDirs.length > 0) {
      rmSync(createdDirs.pop()!, { recursive: true, force: true });
    }
  });

  const arbFailureSubset = fc.subarray([...ALL_FAILURE_TARGETS], { minLength: 1, maxLength: 4 });
  const arbAbsentResource = fc.constantFrom<ExternalAbsentResource>(
    "helm",
    "internal-secrets",
    "routing-snapshots",
    "external-address",
    "obj-b",
    "obj-a",
  );
  const arbObjectName = fc.constantFrom<typeof CURRENT_OBJECT | typeof PREVIOUS_OBJECT>(
    CURRENT_OBJECT,
    PREVIOUS_OBJECT,
  );
  const arbReplacementMode = fc.constantFrom<ReplacementMode>(
    "foreign-label",
    "unlabeled",
    "toctou-race-foreign",
    "toctou-race-same-label",
  );

  const arbCommands = fc.commands(
    [
      arbFailureSubset.map((targets) => new SetTransientFailuresCommand(targets)),
      fc.constant(new ClearTransientFailuresCommand()),
      arbAbsentResource.map((res) => new ConcurrentExternalDeleteCommand(res)),
      fc
        .tuple(arbObjectName, arbReplacementMode)
        .map(([name, mode]) => new ReplacePlannedObjectCommand(name, mode)),
      fc.constant(new RunDestroyCommand()),
    ],
    { maxCommands: 12 },
  );

  it.prop([arbCommands], { numRuns: 60 })(
    "stateful model: retries never deadlock on missing cluster plans, never delete replaced/foreign objects, and always converge once faults clear",
    async (cmds) => {
      const cluster = createClusterFixture(createdDirs);
      const model: DestroyModel = {
        activeFailures: new Set(),
        foreignObjects: new Set(),
        toctouArmed: new Set(),
        completedCleanly: false,
      };

      await fc.asyncModelRun(() => ({ model, real: cluster }), cmds);

      // Final convergence check: clear all transient faults and any unarmed TOCTOU races.
      cluster.activeFailures.clear();
      cluster.toctouOnGet.clear();
      model.activeFailures.clear();
      model.toctouArmed.clear();

      // Any foreign/unlabeled replacement object remaining in cluster must STILL
      // not be deleted by retry!
      const foreignBlocking = [...cluster.plannedObjects.entries()].filter(
        ([, obj]) => obj.foreign,
      );
      if (foreignBlocking.length > 0) {
        const res = await invokeDestroy(cluster);
        expect(cluster.deletedProtectedObjects).toEqual([]);
        // If that foreign object is still referenced by active plans, destroy refuses to
        // falsely claim clean completion; once operator removes/resolves the foreign object,
        // retry converges cleanly.
        if (res === "incomplete") {
          for (const [name] of foreignBlocking) {
            cluster.plannedObjects.delete(name);
          }
          expect(await invokeDestroy(cluster)).toBe("complete");
        }
      } else {
        expect(await invokeDestroy(cluster)).toBe("complete");
      }

      expect(cluster.deletedProtectedObjects).toEqual([]);
      expect(cluster.helmReleasePresent).toBe(false);
      expect(cluster.retainedDeploymentsPresent).toBe(false);
      expect(cluster.retainedHpasPresent).toBe(false);
      expect(cluster.routingSnapshotsPresent).toBe(false);
      expect(cluster.buildInventoryPresent).toBe(false);
      expect(cluster.internalSecretsPresent).toBe(false);
      expect(cluster.externalAddressPresent).toBe(false);
      expect(cluster.clusterState).toBeNull();
      expect(cluster.planConfigMaps.size).toBe(0);
      expect(existsSync(cluster.localStatePath)).toBe(false);
    },
  );

  it.prop([fc.constantFrom(...ALL_FAILURE_TARGETS)], { numRuns: ALL_FAILURE_TARGETS.length * 2 })(
    "every single-step failure (including partial composition-plan sweep) recovers cleanly on the very next retry",
    async (failureTarget) => {
      const cluster = createClusterFixture(createdDirs);
      cluster.activeFailures.add(failureTarget);

      // First run fails on the injected step without throwing a missing-plan deadlock.
      expect(await invokeDestroy(cluster)).toBe("incomplete");
      expect(existsSync(cluster.localStatePath)).toBe(true);
      expect(cluster.deletedProtectedObjects).toEqual([]);

      // Verify state is valid JSON on disk (even after partial composition-plan sweep).
      expect(() => JSON.parse(readFileSync(cluster.localStatePath, "utf-8"))).not.toThrow();

      // Clear transient fault and retry: MUST converge cleanly on the next run!
      cluster.activeFailures.clear();
      expect(await invokeDestroy(cluster)).toBe("complete");

      expect(cluster.helmReleasePresent).toBe(false);
      expect(cluster.internalSecretsPresent).toBe(false);
      expect(cluster.externalAddressPresent).toBe(false);
      expect(cluster.plannedObjects.size).toBe(0);
      expect(cluster.clusterState).toBeNull();
      expect(cluster.planConfigMaps.size).toBe(0);
      expect(existsSync(cluster.localStatePath)).toBe(false);

      // A further idempotent retry after full teardown also succeeds cleanly.
      expect(await invokeDestroy(cluster)).toBe("complete");
    },
  );
});
