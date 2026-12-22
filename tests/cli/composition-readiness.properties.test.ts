import { fc, it } from "@fast-check/vitest";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";

vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: vi.fn(),
    execOrThrow: vi.fn(),
  };
});

import { EXEC_TIMEOUTS, execCapture } from "../../src/cli/exec.js";
import {
  evaluateCompositionPlanReadiness,
  evaluateKubernetesReadiness,
  waitForCompositionPlanReadiness,
} from "../../src/cli/composition-plan.js";
import {
  parseCompositionPlan,
  type CompositionPlan,
  type RoutingReadiness,
} from "../../src/composition-plan/index.js";

const RELEASE = "prop-app";
const NAMESPACE = "prop-ns";
const BUILD = "build-prop-1";
const TARGET_FP: `sha256:${string}` = `sha256:${"b".repeat(64)}`;

function ok(stdout: string) {
  return { exitCode: 0, stdout, stderr: "" };
}

function planWithReadiness(readiness: RoutingReadiness[]): CompositionPlan {
  return parseCompositionPlan({
    apiVersion: "adapter-k8s.nextjs.org/v1alpha1",
    kind: "CompositionPlan",
    metadata: { releaseName: RELEASE, namespace: NAMESPACE, buildId: BUILD },
    target: {
      fingerprint: TARGET_FP,
      identity: { kind: "unverified", requireExplicitConfirmation: true },
      access: { kind: "kubeconfig-current-context", requireExplicitConfirmation: true },
      registry: {
        repository: "ghcr.io/example/prop-app",
        authentication: { kind: "ambient-credentials" },
        digestLookup: { kind: "oci-distribution" },
      },
    },
    requirements: {
      kubernetes: {
        minimumVersion: "1.33.0",
        resources: [{ apiVersion: "v1", resource: "services", optional: false }],
      },
    },
    operations: {
      resources: { objects: [], readiness },
      network: {
        podCidrs: { kind: "not-required" },
        nodeCidrs: { kind: "kubernetes-node-addresses", addressTypes: ["InternalIP"] },
        missingSourcePolicy: "fail",
      },
      cache: { kind: "none" },
      cdn: { kind: "none" },
      routing: {
        protocol: "pool-local-v1",
        failurePolicy: "closed",
        dataplane: {
          kind: "portable-http-origin",
          service: { name: `${RELEASE}-origin`, namespace: NAMESPACE, port: 3000 },
          targetPool: "default",
          readiness: [],
        },
      },
      cleanup: {
        kubernetes: { strategy: "adapter-release-v1", contributedObjects: [] },
        external: [],
        retained: [],
      },
      diagnostics: [],
      telemetry: [],
      logs: [
        {
          kind: "kubernetes-pods",
          namespace: NAMESPACE,
          selector: { releaseName: RELEASE },
          containers: "all",
        },
      ],
    },
  });
}

// ---------------------------------------------------------------------------
// Independent reference oracles
// ---------------------------------------------------------------------------

interface ConditionDoc {
  type: string;
  status?: string;
  observedGeneration?: number;
  message?: string;
  reason?: string;
}

interface ParentRefDoc {
  group?: string | undefined;
  kind?: string | undefined;
  namespace?: string | undefined;
  name?: string | undefined;
  sectionName?: string | undefined;
  port?: number | undefined;
}

interface ParentStatusDoc {
  controllerName: string;
  parentRef?: ParentRefDoc;
  conditions: ConditionDoc[];
}

function oracleParentKey(parentRef: ParentRefDoc | undefined, defaultNs: string): string {
  if (!parentRef) return "<missing>";
  const group = parentRef.group !== undefined ? parentRef.group : "gateway.networking.k8s.io";
  const kind = parentRef.kind && parentRef.kind.length > 0 ? parentRef.kind : "Gateway";
  const namespace =
    parentRef.namespace && parentRef.namespace.length > 0 ? parentRef.namespace : defaultNs;
  const name = parentRef.name ?? "";
  const sectionName = parentRef.sectionName ?? "";
  const port = parentRef.port ?? null;
  return `${group}|${kind}|${namespace}|${name}|${sectionName}|${String(port)}`;
}

function oracleConditionOwnersReady(options: {
  generation: number | undefined;
  owners: Array<{ conditions: ConditionDoc[] }>;
  conditionType: string;
  expectedStatus: "True";
}): boolean {
  if (options.owners.length === 0) return false;
  if (options.generation === undefined) return false;
  for (const owner of options.owners) {
    const cond = owner.conditions.find((c) => c.type === options.conditionType);
    if (!cond) return false;
    if (cond.status !== options.expectedStatus) return false;
    if (cond.observedGeneration !== options.generation) return false;
  }
  return true;
}

function oracleDeploymentReady(doc: {
  metadata?: { generation?: number };
  spec?: { replicas?: number };
  status?: {
    observedGeneration?: number;
    replicas?: number;
    updatedReplicas?: number;
    availableReplicas?: number;
    unavailableReplicas?: number;
  };
}): boolean {
  const gen = doc.metadata?.generation;
  const obs = doc.status?.observedGeneration;
  if (gen === undefined || obs === undefined || obs < gen) return false;
  const desired = doc.spec?.replicas !== undefined ? Math.max(1, doc.spec.replicas) : 1;
  const updated = doc.status?.updatedReplicas ?? 0;
  const available = doc.status?.availableReplicas ?? 0;
  const total = doc.status?.replicas;
  const unavailable = doc.status?.unavailableReplicas ?? 0;
  if (updated < desired) return false;
  if (total !== undefined && total > updated) return false;
  if (available < updated) return false;
  if (unavailable > 0) return false;
  return true;
}

interface PollStep {
  latencyMs: number;
  outcome: "ready" | "not-ready" | "final-failure" | "error";
}

function oracleWaitSimulation(options: {
  startMs: number;
  timeoutSeconds: number;
  pollIntervalMs: number;
  steps: PollStep[];
}): {
  result: "pass" | "timeout" | "final-failure";
  pollCount: number;
} {
  const deadline = options.startMs + options.timeoutSeconds * 1_000;
  const interval = Math.max(0, options.pollIntervalMs);
  let now = options.startMs;
  let pollCount = 0;

  while (now < deadline) {
    const step = options.steps[pollCount] ?? { latencyMs: 0, outcome: "not-ready" as const };
    pollCount += 1;
    now += step.latencyMs;
    if (now > deadline) {
      return { result: "timeout", pollCount };
    }
    if (step.outcome === "ready") {
      return { result: "pass", pollCount };
    }
    if (step.outcome === "final-failure") {
      return { result: "final-failure", pollCount };
    }
    const remaining = deadline - now;
    if (remaining <= 0) {
      return { result: "timeout", pollCount };
    }
    now += Math.min(interval, remaining);
  }
  return { result: "timeout", pollCount };
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const arbController = fc.constantFrom("ctrl-alpha", "ctrl-beta", "ctrl-gamma");
const arbCondStatus = fc.constantFrom("True", "False", "Unknown", undefined);
const arbGen = fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined });

function arbCondition(baseGen: number | undefined, type: string): fc.Arbitrary<ConditionDoc> {
  const genChoices =
    baseGen !== undefined
      ? fc.constantFrom(undefined, baseGen - 1, baseGen, baseGen + 1)
      : fc.constantFrom(undefined, 1, 2);
  return fc.tuple(arbCondStatus, genChoices).map(([status, observedGeneration]) => ({
    type,
    ...(status !== undefined ? { status } : {}),
    ...(observedGeneration !== undefined ? { observedGeneration } : {}),
  }));
}

const arbParentRef: fc.Arbitrary<ParentRefDoc | undefined> = fc.option(
  fc.record(
    {
      group: fc.constantFrom(undefined, "", "gateway.networking.k8s.io"),
      kind: fc.constantFrom(undefined, "Gateway", "Service"),
      namespace: fc.constantFrom(undefined, NAMESPACE, "other-ns"),
      name: fc.constantFrom("gw-a", "gw-b", "gw-c"),
      sectionName: fc.constantFrom(undefined, "http", "https"),
      port: fc.constantFrom(undefined, 80, 443),
    },
    { requiredKeys: ["name"] },
  ),
  { nil: undefined },
);

function arbParentEntry(baseGen: number | undefined): fc.Arbitrary<ParentStatusDoc> {
  return fc
    .tuple(
      arbController,
      arbParentRef,
      fc.boolean(),
      arbCondition(baseGen, "Accepted"),
      fc.boolean(),
      arbCondition(baseGen, "ResolvedRefs"),
    )
    .map(([controllerName, parentRef, hasAccepted, accepted, hasResolved, resolved]) => {
      const conditions: ConditionDoc[] = [];
      if (hasAccepted) conditions.push(accepted);
      if (hasResolved) conditions.push(resolved);
      return {
        controllerName,
        ...(parentRef !== undefined ? { parentRef } : {}),
        conditions,
      };
    });
}

describe("composition-plan readiness differential properties", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.prop(
    [
      arbGen.chain((generation) =>
        fc.record({
          generation: fc.constant(generation),
          objectNamespace: fc.constantFrom(undefined, NAMESPACE),
          parents: fc.array(arbParentEntry(generation), { minLength: 0, maxLength: 8 }),
          controllerFilter: fc.option(arbController, { nil: undefined }),
          minimumCount: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
          conditionType: fc.constantFrom("Accepted", "ResolvedRefs"),
        }),
      ),
    ],
    { numRuns: 200 },
  )(
    "HTTPRoute parents readiness matches independent reference oracle and deduplicates duplicate controllers per canonical parentRef",
    async (scenario) => {
      const readiness: Extract<RoutingReadiness, { kind: "kubernetes-condition" }> = {
        kind: "kubernetes-condition",
        object: {
          apiVersion: "gateway.networking.k8s.io/v1",
          resource: "httproutes",
          name: "prop-routes",
          namespace: NAMESPACE,
        },
        conditionsAt: {
          kind: "parents",
          ...(scenario.controllerFilter ? { controllerName: scenario.controllerFilter } : {}),
          ...(scenario.minimumCount !== undefined ? { minimumCount: scenario.minimumCount } : {}),
        },
        condition: {
          type: scenario.conditionType,
          status: "True",
          observedGeneration: "must-equal-metadata-generation",
        },
        timeoutSeconds: 30,
      };

      const doc = {
        metadata: {
          ...(scenario.generation !== undefined ? { generation: scenario.generation } : {}),
          ...(scenario.objectNamespace ? { namespace: scenario.objectNamespace } : {}),
        },
        status: { parents: scenario.parents },
      };

      vi.mocked(execCapture).mockResolvedValue(ok(JSON.stringify(doc)));
      const actual = await evaluateKubernetesReadiness(readiness);

      const matching = scenario.controllerFilter
        ? scenario.parents.filter((p) => p.controllerName === scenario.controllerFilter)
        : scenario.parents;
      const defaultNs = scenario.objectNamespace ?? NAMESPACE;
      const distinctParents = new Set(matching.map((p) => oracleParentKey(p.parentRef, defaultNs)));
      const meetsCount =
        scenario.minimumCount === undefined || distinctParents.size >= scenario.minimumCount;
      const expectedReady =
        meetsCount &&
        oracleConditionOwnersReady({
          generation: scenario.generation,
          owners: matching,
          conditionType: scenario.conditionType,
          expectedStatus: "True",
        });

      expect(actual.ready).toBe(expectedReady);
      expect(actual.final).toBe(expectedReady);

      // Anti-spoofing invariant: cloning an existing parent entry under another controller
      // must NEVER flip readiness from false to true!
      if (!expectedReady && scenario.parents.length > 0) {
        const clone = {
          ...scenario.parents[0]!,
          controllerName: "ctrl-extra-clone",
          conditions: [
            {
              type: scenario.conditionType,
              status: "True",
              ...(scenario.generation !== undefined
                ? { observedGeneration: scenario.generation }
                : {}),
            },
          ],
        };
        vi.mocked(execCapture).mockResolvedValue(
          ok(
            JSON.stringify({
              ...doc,
              status: { parents: [...scenario.parents, clone] },
            }),
          ),
        );
        const clonedResult = await evaluateKubernetesReadiness(readiness);
        expect(clonedResult.ready).toBe(false);
      }
    },
  );

  it.prop(
    [
      fc.record({
        generation: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
        specReplicas: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
        observedGeneration: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
        statusReplicas: fc.option(fc.integer({ min: 0, max: 8 }), { nil: undefined }),
        updatedReplicas: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
        availableReplicas: fc.option(fc.integer({ min: 0, max: 8 }), { nil: undefined }),
        unavailableReplicas: fc.option(fc.integer({ min: 0, max: 4 }), { nil: undefined }),
      }),
    ],
    { numRuns: 200 },
  )(
    "Deployment readiness matches independent rollout oracle and never accepts old/stale replicas",
    async (s) => {
      const readiness: Extract<RoutingReadiness, { kind: "kubernetes-deployment-available" }> = {
        kind: "kubernetes-deployment-available",
        object: {
          apiVersion: "apps/v1",
          resource: "deployments",
          name: "prop-proxy",
          namespace: NAMESPACE,
        },
        timeoutSeconds: 60,
      };
      const doc = {
        metadata: s.generation !== undefined ? { generation: s.generation } : {},
        spec: s.specReplicas !== undefined ? { replicas: s.specReplicas } : {},
        status: {
          ...(s.observedGeneration !== undefined
            ? { observedGeneration: s.observedGeneration }
            : {}),
          ...(s.statusReplicas !== undefined ? { replicas: s.statusReplicas } : {}),
          ...(s.updatedReplicas !== undefined ? { updatedReplicas: s.updatedReplicas } : {}),
          ...(s.availableReplicas !== undefined ? { availableReplicas: s.availableReplicas } : {}),
          ...(s.unavailableReplicas !== undefined
            ? { unavailableReplicas: s.unavailableReplicas }
            : {}),
        },
      };

      vi.mocked(execCapture).mockResolvedValue(ok(JSON.stringify(doc)));
      const actual = await evaluateKubernetesReadiness(readiness);
      const expected = oracleDeploymentReady(doc);

      expect(actual.ready).toBe(expected);
      expect(actual.final).toBe(false);

      // Explicit rollout safety invariants:
      const desired = s.specReplicas !== undefined ? Math.max(1, s.specReplicas) : 1;
      const updated = s.updatedReplicas ?? 0;
      if (
        s.generation === undefined ||
        s.observedGeneration === undefined ||
        s.observedGeneration < s.generation
      ) {
        expect(actual.ready).toBe(false);
      }
      if (updated < desired) {
        expect(actual.ready).toBe(false);
      }
      if (s.statusReplicas !== undefined && s.statusReplicas > updated) {
        expect(actual.ready).toBe(false);
      }
    },
  );

  it.prop(
    [
      fc.record({
        gatewayGen: arbGen,
        gatewayStatus: arbCondStatus,
        gatewayObs: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
        certGen: arbGen,
        certStatus: arbCondStatus,
        certObs: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
        policyGen: arbGen,
        policyAncestors: fc.array(
          fc.record({
            controllerName: arbController,
            status: arbCondStatus,
            obs: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
          }),
          { minLength: 0, maxLength: 5 },
        ),
        jobComplete: fc.constantFrom("True", "False", undefined),
        jobFailed: fc.constantFrom("True", "False", undefined),
        slices: fc.array(
          fc.array(
            fc.record({
              ready: fc.constantFrom(true, false, undefined),
              terminating: fc.constantFrom(true, false, undefined),
            }),
            { minLength: 0, maxLength: 4 },
          ),
          { minLength: 0, maxLength: 3 },
        ),
        minEndpoints: fc.integer({ min: 1, max: 5 }),
      }),
    ],
    { numRuns: 150 },
  )(
    "Gateway, Certificate, EnvoyExtensionPolicy ancestors, Job, and EndpointSlice readiness match independent oracles",
    async (s) => {
      const targetController = "ctrl-alpha";
      const readinessList: RoutingReadiness[] = [
        {
          kind: "kubernetes-condition",
          object: {
            apiVersion: "gateway.networking.k8s.io/v1",
            resource: "gateways",
            name: "prop-gw",
            namespace: NAMESPACE,
          },
          conditionsAt: { kind: "object" },
          condition: {
            type: "Programmed",
            status: "True",
            observedGeneration: "must-equal-metadata-generation",
          },
          timeoutSeconds: 30,
        },
        {
          kind: "kubernetes-condition",
          object: {
            apiVersion: "cert-manager.io/v1",
            resource: "certificates",
            name: "prop-cert",
            namespace: NAMESPACE,
          },
          conditionsAt: { kind: "object" },
          condition: {
            type: "Ready",
            status: "True",
            observedGeneration: "must-equal-metadata-generation",
          },
          timeoutSeconds: 30,
        },
        {
          kind: "kubernetes-condition",
          object: {
            apiVersion: "gateway.envoyproxy.io/v1alpha1",
            resource: "envoyextensionpolicies",
            name: "prop-policy",
            namespace: NAMESPACE,
          },
          conditionsAt: { kind: "ancestors", controllerName: targetController },
          condition: {
            type: "Accepted",
            status: "True",
            observedGeneration: "must-equal-metadata-generation",
          },
          timeoutSeconds: 30,
        },
        {
          kind: "kubernetes-job-complete",
          object: {
            apiVersion: "batch/v1",
            resource: "jobs",
            name: "prop-job",
            namespace: NAMESPACE,
          },
          timeoutSeconds: 30,
        },
        {
          kind: "kubernetes-service-endpoints",
          service: { name: "prop-svc", namespace: NAMESPACE, port: 3000 },
          minimumReady: s.minEndpoints,
        },
      ];

      vi.mocked(execCapture).mockImplementation((async (_cmd: string, args: string[]) => {
        const raw = args.at(-1)!;
        if (raw.includes("/gateways/")) {
          return ok(
            JSON.stringify({
              metadata: s.gatewayGen !== undefined ? { generation: s.gatewayGen } : {},
              status: {
                conditions: [
                  {
                    type: "Programmed",
                    ...(s.gatewayStatus !== undefined ? { status: s.gatewayStatus } : {}),
                    ...(s.gatewayObs !== undefined ? { observedGeneration: s.gatewayObs } : {}),
                  },
                ],
              },
            }),
          );
        }
        if (raw.includes("/certificates/")) {
          return ok(
            JSON.stringify({
              metadata: s.certGen !== undefined ? { generation: s.certGen } : {},
              status: {
                conditions: [
                  {
                    type: "Ready",
                    ...(s.certStatus !== undefined ? { status: s.certStatus } : {}),
                    ...(s.certObs !== undefined ? { observedGeneration: s.certObs } : {}),
                  },
                ],
              },
            }),
          );
        }
        if (raw.includes("/envoyextensionpolicies/")) {
          return ok(
            JSON.stringify({
              metadata: s.policyGen !== undefined ? { generation: s.policyGen } : {},
              status: {
                ancestors: s.policyAncestors.map((a) => ({
                  controllerName: a.controllerName,
                  conditions: [
                    {
                      type: "Accepted",
                      ...(a.status !== undefined ? { status: a.status } : {}),
                      ...(a.obs !== undefined ? { observedGeneration: a.obs } : {}),
                    },
                  ],
                })),
              },
            }),
          );
        }
        if (raw.includes("/jobs/")) {
          const conditions: ConditionDoc[] = [];
          if (s.jobComplete !== undefined) {
            conditions.push({ type: "Complete", status: s.jobComplete });
          }
          if (s.jobFailed !== undefined) {
            conditions.push({ type: "Failed", status: s.jobFailed });
          }
          return ok(JSON.stringify({ status: { conditions } }));
        }
        if (raw.includes("/endpointslices?")) {
          return ok(
            JSON.stringify({
              items: s.slices.map((eps) => ({
                endpoints: eps.map((ep) => ({
                  conditions: {
                    ...(ep.ready !== undefined ? { ready: ep.ready } : {}),
                    ...(ep.terminating !== undefined ? { terminating: ep.terminating } : {}),
                  },
                })),
              })),
            }),
          );
        }
        throw new Error(`unexpected raw path: ${raw}`);
      }) as never);

      const checks = await evaluateCompositionPlanReadiness(planWithReadiness(readinessList));
      expect(checks).toHaveLength(5);

      const gwReady =
        s.gatewayGen !== undefined && s.gatewayStatus === "True" && s.gatewayObs === s.gatewayGen;
      const certReady =
        s.certGen !== undefined && s.certStatus === "True" && s.certObs === s.certGen;
      const matchingAncestors = s.policyAncestors.filter(
        (a) => a.controllerName === targetController,
      );
      const policyReady =
        s.policyGen !== undefined &&
        matchingAncestors.length > 0 &&
        matchingAncestors.every((a) => a.status === "True" && a.obs === s.policyGen);
      const jobReady = s.jobFailed !== "True" && s.jobComplete === "True";
      const readyEndpoints = s.slices
        .flat()
        .filter((ep) => ep.ready !== false && ep.terminating !== true).length;
      const endpointsReady = readyEndpoints >= s.minEndpoints;

      expect(checks.map((c) => c.status)).toEqual([
        gwReady ? "pass" : "fail",
        certReady ? "pass" : "fail",
        policyReady ? "pass" : "fail",
        jobReady ? "pass" : "fail",
        endpointsReady ? "pass" : "fail",
      ]);

      // Verify Job Failed=True reports final: true directly via evaluateKubernetesReadiness.
      const jobEval = await evaluateKubernetesReadiness(readinessList[3]! as never);
      expect(jobEval.final).toBe(s.jobFailed === "True");
    },
  );

  it.prop(
    [
      fc.record({
        startMs: fc.integer({ min: 1_000, max: 100_000 }),
        timeoutSeconds: fc.constantFrom(-1, 0, 1, 2, 3, 5),
        pollIntervalMs: fc.constantFrom(100, 250, 500, 1_500, 3_000),
        steps: fc.array(
          fc.record({
            latencyMs: fc.constantFrom(0, 50, 200, 500, 1_000, 1_500, 3_000),
            outcome: fc.constantFrom<PollStep["outcome"]>(
              "ready",
              "not-ready",
              "final-failure",
              "error",
            ),
          }),
          { minLength: 1, maxLength: 10 },
        ),
      }),
    ],
    { numRuns: 150 },
  )(
    "waitForCompositionPlanReadiness matches fake-clock deadline oracle, rejects late readiness, and bounds poll timeouts",
    async (scenario) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(scenario.startMs);
        const deadline = scenario.startMs + scenario.timeoutSeconds * 1_000;

        // Build a valid parsed plan, then override timeoutSeconds in memory so we can also
        // exercise defensive <= 0 budgets alongside positive budgets.
        const basePlan = planWithReadiness([
          {
            kind: "kubernetes-job-complete",
            object: {
              apiVersion: "batch/v1",
              resource: "jobs",
              name: "prop-wait-job",
              namespace: NAMESPACE,
            },
            timeoutSeconds: Math.max(1, scenario.timeoutSeconds),
          },
        ]);
        const targetReadiness = basePlan.operations.resources.readiness[0] as Extract<
          RoutingReadiness,
          { kind: "kubernetes-job-complete" }
        >;
        targetReadiness.timeoutSeconds = scenario.timeoutSeconds;

        let pollIdx = 0;
        const observedPollTimeouts: Array<{
          timeoutMs: number | undefined;
          remainingAtStart: number;
        }> = [];

        vi.mocked(execCapture).mockImplementation((async (
          _cmd: string,
          _args: string[],
          opts?: { timeoutMs?: number },
        ) => {
          const remainingAtStart = deadline - Date.now();
          observedPollTimeouts.push({ timeoutMs: opts?.timeoutMs, remainingAtStart });
          const step = scenario.steps[pollIdx] ?? { latencyMs: 0, outcome: "not-ready" as const };
          pollIdx += 1;
          if (step.latencyMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, step.latencyMs));
          }
          switch (step.outcome) {
            case "ready":
              return ok(
                JSON.stringify({ status: { conditions: [{ type: "Complete", status: "True" }] } }),
              );
            case "not-ready":
              return ok(JSON.stringify({ status: { conditions: [] } }));
            case "final-failure":
              return ok(
                JSON.stringify({
                  status: {
                    conditions: [{ type: "Failed", status: "True", reason: "BackoffLimit" }],
                  },
                }),
              );
            case "error":
              return { exitCode: 1, stdout: "", stderr: "transient apiserver error" };
          }
        }) as never);

        const expected = oracleWaitSimulation(scenario);

        let actualResult: "pass" | "timeout" | "final-failure" = "pass";
        const waiter = waitForCompositionPlanReadiness(basePlan, {
          pollIntervalMs: scenario.pollIntervalMs,
        }).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("did not become ready within")) {
            actualResult = "timeout";
          } else if (msg.includes("failed:")) {
            actualResult = "final-failure";
          } else {
            throw err;
          }
        });

        await vi.runAllTimersAsync();
        await waiter;

        expect(actualResult).toBe(expected.result);
        expect(pollIdx).toBe(expected.pollCount);

        // Zero polls may run when timeoutSeconds <= 0.
        if (scenario.timeoutSeconds <= 0) {
          expect(pollIdx).toBe(0);
        }

        // Every poll started strictly before the deadline and received a bounded timeout.
        for (const call of observedPollTimeouts) {
          expect(call.remainingAtStart).toBeGreaterThan(0);
          expect(call.timeoutMs).toBeDefined();
          expect(call.timeoutMs!).toBeLessThanOrEqual(call.remainingAtStart);
          expect(call.timeoutMs!).toBeLessThanOrEqual(EXEC_TIMEOUTS.kubectl);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
