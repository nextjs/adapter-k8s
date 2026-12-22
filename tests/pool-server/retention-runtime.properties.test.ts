// tests/pool-server/retention-runtime.properties.test.ts
//
// Stateful fast-check property tests for runtime build retention publication,
// delayed ConfigMap projection, concurrent reader consistency, failure/corruption
// cache eviction, and standby-expiry-vs-index deadline monotonicity across
// crashes at every step of prepare(), resume(), and complete().
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Deterministic virtual clock driving Date.now() and node:timers/promises delay().
const virtualClock = { now: 1_750_000_000_000 };

vi.mock("node:timers/promises", () => ({
  setTimeout: vi.fn(async (ms = 0) => {
    virtualClock.now += Math.max(0, Number(ms) || 0);
    await Promise.resolve();
  }),
}));

vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: vi.fn(),
    execCaptureStdin: vi.fn(),
  };
});

import { execCapture, execCaptureStdin, type ExecCaptureResult } from "../../src/cli/exec.js";
import { prepareRetention } from "../../src/cutover/retention.js";
import { protectRetentionBuild } from "../../src/cutover/retention-expiry.js";
import {
  RETENTION_MAX_BYTES,
  createRetentionReader,
  inventorySignature,
  signRetention,
  type BuildInventory,
  type RetainedBuild,
} from "../../src/retention.js";
import {
  RETENTION_EXPIRY_ANNOTATION,
  cleanupExpiredRetention,
  parseExpiryMarker,
  type CleanupApi,
  type ClusterObject,
} from "../../src/retention-expiry.js";
import { retentionName } from "../../src/emit/templates/retention.js";
import {
  INTERNAL_SECRET_KEY,
  internalSecretName,
} from "../../src/emit/templates/internal-secret.js";
import { sanitizeK8sName } from "../../src/emit/templates/utils.js";

const RELEASE = "app";
const NAMESPACE = "prod";

// =============================================================================
// Shared Fixtures & Reference Oracle
// =============================================================================

const BUILD_IDS = ["builda", "buildb", "buildc"] as const;
type BuildKey = (typeof BUILD_IDS)[number];

const SHARED_ASSET = "/_next/static/immutable/chunks/shared.js";
const BUILD_ASSETS: Record<BuildKey, string[]> = {
  builda: [SHARED_ASSET, "/_next/static/immutable/chunks/only-a.js"],
  buildb: [SHARED_ASSET, "/_next/static/immutable/chunks/only-b.js"],
  buildc: [SHARED_ASSET, "/_next/static/immutable/chunks/only-c.js"],
};

const SHARED_ACTION = "0".repeat(40);
const BUILD_ACTIONS: Record<BuildKey, string[]> = {
  builda: [SHARED_ACTION, "a".repeat(40)],
  buildb: [SHARED_ACTION, "b".repeat(40)],
  buildc: [SHARED_ACTION, "c".repeat(40)],
};

const ALL_QUERY_PATHS = [
  SHARED_ASSET,
  "/_next/static/immutable/chunks/only-a.js",
  "/_next/static/immutable/chunks/only-b.js",
  "/_next/static/immutable/chunks/only-c.js",
  "/dashboard",
  "/api/health",
] as const;

const ALL_QUERY_ACTIONS = [
  undefined,
  SHARED_ACTION,
  "a".repeat(40),
  "b".repeat(40),
  "c".repeat(40),
  "f".repeat(40),
] as const;

const ALL_QUERY_METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE"] as const;

interface ReaderQuery {
  pathname: string;
  method: string;
  deploymentId?: string | undefined;
  dplParam?: string | undefined;
  action?: string | undefined;
}

function buildQueryUrl(q: ReaderQuery): URL {
  const url = new URL(`http://app.local${q.pathname}`);
  if (q.dplParam) url.searchParams.set("dpl", q.dplParam);
  return url;
}

/** Pure reference oracle for createRetentionReader given a decoded, verified build pair. */
function expectedForwardTarget(
  ownBuildId: string,
  pair: readonly [RetainedBuild, RetainedBuild] | null,
  now: number,
  q: ReaderQuery,
): string | undefined {
  if (!pair) return undefined;
  const own = pair.find((b) => b.buildId === ownBuildId && b.expiresAt > now);
  const peer = pair.find((b) => b.buildId !== ownBuildId && b.expiresAt > now);
  if (!own || !peer) return undefined;
  const hint = q.deploymentId || q.dplParam || undefined;
  if (hint && own.deploymentId && hint === own.deploymentId) return undefined;
  if (
    hint &&
    peer.deploymentId &&
    hint === peer.deploymentId &&
    q.method === "POST" &&
    q.action &&
    peer.actions.includes(q.action)
  ) {
    return peer.buildId;
  }
  if (
    (q.method === "GET" || q.method === "HEAD") &&
    !own.assets.includes(q.pathname) &&
    peer.assets.includes(q.pathname)
  ) {
    return peer.buildId;
  }
  if (
    q.method === "POST" &&
    q.action &&
    !own.actions.includes(q.action) &&
    peer.actions.includes(q.action)
  ) {
    return peer.buildId;
  }
  return undefined;
}

/** Parse and verify a single build's record from an index.json string using its secret. */
function decodeVerifiedPair(
  raw: string | null,
  buildId: string,
  secret: string,
): [RetainedBuild, RetainedBuild] | null {
  if (raw === null || Buffer.byteLength(raw, "utf8") > RETENTION_MAX_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!Object.hasOwn(parsed, buildId)) return null;
    const record = (parsed as Record<string, { payload?: unknown; signature?: unknown }>)[buildId];
    if (typeof record?.payload !== "string" || typeof record.signature !== "string") return null;
    const builds = JSON.parse(record.payload) as RetainedBuild[];
    if (!Array.isArray(builds) || builds.length !== 2) return null;
    if (signRetention(builds, secret).signature !== record.signature) return null;
    return [builds[0]!, builds[1]!];
  } catch {
    return null;
  }
}

// =============================================================================
// In-Memory Retention Cluster Simulator (with Real Projected Pod Files)
// =============================================================================

type FaultPoint =
  | "none"
  | "prepare:replace"
  | "prepare:waitForIndex"
  | "prepare:setExpiry"
  | "complete:beforeReplace"
  | "complete:afterFirstStep"
  | "complete:midPoolSetExpiry"
  | "complete:afterWaitForIndex";

interface SimulatedDeployment {
  name: string;
  pool: string;
  buildId: BuildKey;
  uid: string;
  resourceVersion: number;
  replicas: number;
  annotations: Record<string, string>;
}

interface SimulatedPod {
  name: string;
  buildId: BuildKey;
  filePath: string;
  projectedContent: string | null;
  reader: ReturnType<typeof createRetentionReader>;
}

interface SimulatedState {
  buildId: BuildKey;
  previousBuildId: BuildKey | null;
  generation: number;
  poolTopologies: Record<string, string[]>;
}

class RetentionClusterSim {
  readonly tmpDir: string;
  readonly pools: string[];
  readonly graceByBuild: Record<BuildKey, number>;
  readonly secrets: Record<BuildKey, string>;
  readonly inventories: Record<BuildKey, BuildInventory>;

  indexConfigMap: {
    metadata: {
      name: string;
      namespace: string;
      resourceVersion: string;
      labels: Record<string, string>;
    };
    data: { "index.json": string };
  } | null = null;

  deployments = new Map<string, SimulatedDeployment>();
  services = new Map<string, BuildKey>();
  pods = new Map<string, SimulatedPod>();
  cleanupRoleTargets = new Set<string>();
  state: SimulatedState;

  // Fault injection state for the current prepareRetention / complete() operation.
  activeFault: FaultPoint = "none";
  inComplete = false;
  completePhaseCalls = 0;
  projectionLagPolls = 0;
  currentPollCount = 0;
  setExpiryPatchCount = 0;

  // Call trace for ordering assertions.
  opLog: Array<{ op: string; detail: string; now: number }> = [];

  // Pending post-selector-switch resume state (when traffic switched before state commit).
  pendingResume: { incoming: BuildKey; outgoing: BuildKey } | null = null;

  constructor(options: {
    pools: readonly string[];
    graceByBuild: Record<BuildKey, number>;
    projectionLagPolls: number;
  }) {
    this.tmpDir = mkdtempSync(path.join(os.tmpdir(), "retention-prop-"));
    this.pools = [...options.pools];
    this.graceByBuild = options.graceByBuild;
    this.projectionLagPolls = options.projectionLagPolls;

    this.secrets = {
      builda: "secret-a-0123456789abcdef",
      buildb: "secret-b-0123456789abcdef",
      buildc: "secret-c-0123456789abcdef",
    };

    this.inventories = {
      builda: this.makeInventory("builda"),
      buildb: this.makeInventory("buildb"),
      buildc: this.makeInventory("buildc"),
    };

    // Initial live cluster state: builda is serving on all pools; all three builds'
    // Deployments exist in the cluster (buildb/buildc warm at 1 replica when promoted).
    for (const buildId of BUILD_IDS) {
      for (const pool of this.pools) {
        const name = sanitizeK8sName(`${RELEASE}-${pool}-${buildId}`);
        this.deployments.set(name, {
          name,
          pool,
          buildId,
          uid: `uid-${name}`,
          resourceVersion: 1,
          replicas: buildId === "builda" ? 2 : 1,
          annotations: {},
        });
      }
      const podName = sanitizeK8sName(`${RELEASE}-${this.pools[0]!}-${buildId}-pod`);
      const filePath = path.join(this.tmpDir, `${podName}-index.json`);
      this.pods.set(podName, {
        name: podName,
        buildId,
        filePath,
        projectedContent: null,
        reader: createRetentionReader({
          file: filePath,
          buildId,
          secret: this.secrets[buildId],
        }),
      });
    }

    for (const pool of this.pools) {
      this.services.set(sanitizeK8sName(`${RELEASE}-${pool}`), "builda");
    }

    this.state = {
      buildId: "builda",
      previousBuildId: null,
      generation: 1,
      poolTopologies: { builda: [...this.pools] },
    };
  }

  private makeInventory(buildId: BuildKey): BuildInventory {
    return {
      buildId,
      deploymentId: `dpl-${buildId}`,
      defaultPool: this.pools[0]!,
      pools: [...this.pools],
      gracePeriodSeconds: this.graceByBuild[buildId],
      assets: [...BUILD_ASSETS[buildId]],
      actions: [...BUILD_ACTIONS[buildId]],
    };
  }

  cleanup(): void {
    rmSync(this.tmpDir, { recursive: true, force: true });
  }

  /** Project the current ConfigMap contents onto a specific pod (or all pods). */
  projectPod(podName?: string): void {
    const content = this.indexConfigMap?.data["index.json"] ?? null;
    for (const pod of this.pods.values()) {
      if (podName && pod.name !== podName) continue;
      pod.projectedContent = content;
      if (content === null) {
        if (existsSync(pod.filePath)) unlinkSync(pod.filePath);
      } else {
        writeFileSync(pod.filePath, content, "utf8");
      }
    }
  }

  /** Return all currently active Services' version if they agree, otherwise null. */
  activeServiceBuild(): BuildKey | null {
    const versions = new Set(this.services.values());
    return versions.size === 1 ? [...versions][0]! : null;
  }

  /**
   * CORE SAFETY INVARIANT:
   * Whenever a standby build exists (committed state has active !== previous AND all
   * Services point to active AND standby still has replicas > 0), EVERY pool Deployment
   * of that standby build MUST have an expiry annotation >= EVERY reader-visible deadline
   * for active -> standby (both in the ConfigMap and in every ready active-build pod's
   * projected file).
   */
  assertDeadlineInvariant(context: string): void {
    const standby = this.state.previousBuildId;
    const active = this.state.buildId;
    if (!standby || standby === active) return;
    if (this.activeServiceBuild() !== active) return;

    // Collect every deadline that the active build's readers can observe for `standby`:
    // 1) Published ConfigMap
    // 2) Every ready pod of `active` (its projected file)
    const activeDeadlines: Array<{ source: string; expiresAt: number }> = [];
    const inspectRaw = (source: string, raw: string | null) => {
      const pair = decodeVerifiedPair(raw, active, this.secrets[active]);
      if (!pair) return;
      const peer = pair.find((b) => b.buildId === standby);
      if (peer) activeDeadlines.push({ source, expiresAt: peer.expiresAt });
    };
    inspectRaw("configmap", this.indexConfigMap?.data["index.json"] ?? null);
    for (const pod of this.pods.values()) {
      if (pod.buildId === active) {
        inspectRaw(`pod:${pod.name}`, pod.projectedContent);
      }
    }
    if (activeDeadlines.length === 0) return;

    const maxReaderDeadline = Math.max(...activeDeadlines.map((d) => d.expiresAt));

    for (const pool of this.pools) {
      const depName = sanitizeK8sName(`${RELEASE}-${pool}-${standby}`);
      // Only enforce against pools for which the retention-cleanup Role currently holds
      // scale authority (runRevert revokes the Role before calling protectRetentionBuild).
      if (!this.cleanupRoleTargets.has(depName)) continue;
      const dep = this.deployments.get(depName)!;
      const marker = parseExpiryMarker(dep.annotations[RETENTION_EXPIRY_ANNOTATION]);
      expect(
        marker,
        `[${context}] standby ${depName} must carry a valid expiry marker whenever active ${active} retains it`,
      ).toBeDefined();
      expect(marker!.buildId, `[${context}] marker buildId mismatch on ${depName}`).toBe(standby);
      expect(
        marker!.expiresAt,
        `[${context}] standby ${depName} cleanup deadline (${marker!.expiresAt}) < reader-visible deadline (${maxReaderDeadline}) from ${JSON.stringify(activeDeadlines)}`,
      ).toBeGreaterThanOrEqual(maxReaderDeadline);
    }
  }

  /** Arm the retention-cleanup Role strictly to the given standby build's Deployments (or clear). */
  setCleanupRoleTargets(standbyBuildId: BuildKey | null): void {
    this.cleanupRoleTargets.clear();
    if (!standbyBuildId) return;
    for (const pool of this.pools) {
      this.cleanupRoleTargets.add(sanitizeK8sName(`${RELEASE}-${pool}-${standbyBuildId}`));
    }
  }

  /** Build a CleanupApi backed by this simulated cluster for real cleanupExpiredRetention(). */
  cleanupApi(): CleanupApi {
    return {
      get: async (apiPath: string): Promise<ClusterObject> => {
        if (apiPath.includes(`/configmaps/${RELEASE}-adapter-state`)) {
          return {
            metadata: { name: `${RELEASE}-adapter-state` },
            data: { "state.json": JSON.stringify(this.state) },
          };
        }
        if (apiPath.includes("/deployments?")) {
          const items: ClusterObject[] = [...this.deployments.values()].map((d) => ({
            metadata: {
              name: d.name,
              uid: d.uid,
              resourceVersion: String(d.resourceVersion),
              labels: {
                "app.kubernetes.io/name": RELEASE,
                "app.kubernetes.io/component": d.pool,
                "app.kubernetes.io/version": sanitizeK8sName(d.buildId),
              },
              annotations: { ...d.annotations },
            },
            spec: { replicas: d.replicas },
          }));
          return { metadata: { name: "" }, items };
        }
        if (apiPath.includes("/services?")) {
          const items: ClusterObject[] = [...this.services.entries()].map(([name, buildId]) => ({
            metadata: { name },
            spec: { selector: { "app.kubernetes.io/version": sanitizeK8sName(buildId) } },
          }));
          return { metadata: { name: "" }, items };
        }
        if (apiPath.includes("/horizontalpodautoscalers?")) {
          return { metadata: { name: "" }, items: [] };
        }
        throw new Error(`Unexpected CleanupApi GET ${apiPath}`);
      },
      patch: async (apiPath: string, operations: unknown[]): Promise<void> => {
        const match = /\/deployments\/([^/]+)\/scale$/.exec(apiPath);
        if (!match) throw new Error(`Unexpected CleanupApi PATCH ${apiPath}`);
        const depName = match[1]!;
        if (!this.cleanupRoleTargets.has(depName)) {
          throw Object.assign(new Error("forbidden"), { status: 403 });
        }
        const dep = this.deployments.get(depName);
        if (!dep) throw Object.assign(new Error("not found"), { status: 404 });
        for (const op of operations as Array<{ op: string; path: string; value: unknown }>) {
          if (op.op === "test" && op.path === "/metadata/uid" && dep.uid !== op.value) {
            throw Object.assign(new Error("uid conflict"), { status: 409 });
          }
          if (
            op.op === "test" &&
            op.path === "/metadata/resourceVersion" &&
            String(dep.resourceVersion) !== op.value
          ) {
            throw Object.assign(new Error("rv conflict"), { status: 409 });
          }
        }
        dep.replicas = 0;
        dep.resourceVersion++;
      },
    };
  }

  /** Install kubectl mocks bound to this cluster simulator. */
  installKubectlMocks(): void {
    const ok = (stdout = ""): ExecCaptureResult => ({ exitCode: 0, stdout, stderr: "" });
    const fail = (stderr: string): ExecCaptureResult => ({ exitCode: 1, stdout: "", stderr });

    vi.mocked(execCaptureStdin).mockImplementation(async (_cmd, args, stdin) => {
      const verb = args[0];
      if (this.inComplete) {
        this.completePhaseCalls++;
        if (this.activeFault === "complete:beforeReplace") {
          return fail("injected complete:beforeReplace failure");
        }
        if (this.activeFault === "complete:afterFirstStep" && this.completePhaseCalls >= 2) {
          return fail("injected complete:afterFirstStep failure on replace");
        }
      } else if (this.activeFault === "prepare:replace") {
        return fail("injected prepare:replace failure");
      }

      const next = JSON.parse(stdin) as {
        metadata: {
          name: string;
          namespace: string;
          resourceVersion?: string;
          labels: Record<string, string>;
        };
        data: { "index.json": string };
      };
      if (
        verb === "replace" &&
        this.indexConfigMap &&
        next.metadata.resourceVersion &&
        next.metadata.resourceVersion !== this.indexConfigMap.metadata.resourceVersion
      ) {
        return fail("Conflict: resourceVersion mismatch");
      }
      const nextRv = this.indexConfigMap
        ? String(Number(this.indexConfigMap.metadata.resourceVersion) + 1)
        : "1";
      this.indexConfigMap = {
        metadata: {
          name: next.metadata.name,
          namespace: next.metadata.namespace,
          resourceVersion: nextRv,
          labels: { ...next.metadata.labels },
        },
        data: { "index.json": next.data["index.json"] },
      };
      this.currentPollCount = 0;
      this.opLog.push({ op: "index-replace", detail: verb ?? "", now: virtualClock.now });
      this.assertDeadlineInvariant(`after index ${verb} (inComplete=${this.inComplete})`);
      return ok();
    });

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "configmap") {
        const name = args[2]!;
        if (name === retentionName(RELEASE)) {
          return ok(this.indexConfigMap ? JSON.stringify(this.indexConfigMap) : "");
        }
        for (const buildId of BUILD_IDS) {
          if (name === retentionName(RELEASE, buildId)) {
            const payload = JSON.stringify(this.inventories[buildId]);
            return ok(
              JSON.stringify({
                metadata: {
                  name,
                  labels: { "app.kubernetes.io/name": RELEASE },
                },
                data: {
                  "inventory.json": payload,
                  signature: inventorySignature(payload, this.secrets[buildId]),
                },
              }),
            );
          }
        }
        return ok("");
      }

      if (args[0] === "get" && args[1] === "secret") {
        const name = args[2]!;
        for (const buildId of BUILD_IDS) {
          if (name === internalSecretName(RELEASE, buildId)) {
            return ok(
              JSON.stringify({
                data: {
                  [INTERNAL_SECRET_KEY]: Buffer.from(this.secrets[buildId]).toString("base64"),
                },
              }),
            );
          }
        }
        return ok("");
      }

      if (args[0] === "get" && args[1] === "pods") {
        if (!this.inComplete && this.activeFault === "prepare:waitForIndex") {
          return fail("injected prepare:waitForIndex failure");
        }
        if (this.inComplete && this.activeFault === "complete:afterWaitForIndex") {
          // Simulate projection completing on pods, then failing before any subsequent step.
          this.projectPod();
          return fail("injected complete:afterWaitForIndex failure");
        }
        this.currentPollCount++;
        // Delayed projection: only project ConfigMap to pod files once enough polls elapsed.
        if (this.currentPollCount > this.projectionLagPolls) {
          this.projectPod();
        }
        const items = [...this.pods.values()].map((p) => ({
          metadata: {
            name: p.name,
            labels: { "app.kubernetes.io/version": sanitizeK8sName(p.buildId) },
          },
          status: { conditions: [{ type: "Ready", status: "True" }] },
          spec: { containers: [{ name: "pool-server" }] },
        }));
        return ok(JSON.stringify({ items }));
      }

      if (args[0] === "exec") {
        const podName = args[1]!;
        const expectedDigest = args.at(-1)!;
        const pod = this.pods.get(podName);
        if (!pod || pod.projectedContent === null) return fail("not projected");
        const actualDigest = createHash("sha256").update(pod.projectedContent).digest("hex");
        this.opLog.push({
          op: "pod-probe",
          detail: `${podName}:${actualDigest === expectedDigest ? "match" : "lag"}`,
          now: virtualClock.now,
        });
        return actualDigest === expectedDigest ? ok() : fail("digest mismatch");
      }

      if (args[0] === "patch" && args[1] === "deployment") {
        const depName = args[2]!;
        if (!this.inComplete && this.activeFault === "prepare:setExpiry") {
          return fail("injected prepare:setExpiry failure");
        }
        if (this.inComplete) {
          // Count each setRetentionExpiry call (first pool patch increments phase counter).
          if (this.setExpiryPatchCount === 0) this.completePhaseCalls++;
          this.setExpiryPatchCount++;
          if (this.activeFault === "complete:afterFirstStep" && this.completePhaseCalls >= 2) {
            return fail("injected complete:afterFirstStep failure on setExpiry");
          }
          if (this.activeFault === "complete:midPoolSetExpiry" && this.setExpiryPatchCount >= 2) {
            return fail("injected complete:midPoolSetExpiry failure on second pool");
          }
        }
        const dep = this.deployments.get(depName);
        if (!dep) return fail("deployment not found");
        const body = JSON.parse(args[args.indexOf("-p") + 1]!) as {
          metadata?: { annotations?: Record<string, string> };
        };
        Object.assign(dep.annotations, body.metadata?.annotations ?? {});
        dep.resourceVersion++;
        this.opLog.push({
          op: "set-expiry",
          detail: `${depName}=${dep.annotations[RETENTION_EXPIRY_ANNOTATION] ?? ""}`,
          now: virtualClock.now,
        });
        this.assertDeadlineInvariant(`after set-expiry ${depName} (inComplete=${this.inComplete})`);
        return ok();
      }

      return ok();
    });
  }

  /** Ensure all pool Deployments for a build are scaled up (ready for promotion/rollback). */
  warmBuild(buildId: BuildKey): void {
    for (const pool of this.pools) {
      const dep = this.deployments.get(sanitizeK8sName(`${RELEASE}-${pool}-${buildId}`))!;
      dep.replicas = Math.max(dep.replicas, 2);
    }
  }

  /** Park outgoing build to 1 standby replica (retention mode) or 0 (non-retained). */
  setStandbyReplicas(buildId: BuildKey, replicas: number): void {
    for (const pool of this.pools) {
      const dep = this.deployments.get(sanitizeK8sName(`${RELEASE}-${pool}-${buildId}`))!;
      dep.replicas = replicas;
    }
  }

  /** Switch all active pool Services to target build. */
  switchServices(target: BuildKey): void {
    for (const svcName of this.services.keys()) {
      this.services.set(svcName, target);
    }
  }

  /** Commit new active/previous state. */
  commitState(active: BuildKey, previous: BuildKey): void {
    this.state = {
      buildId: active,
      previousBuildId: previous,
      generation: this.state.generation + 1,
      poolTopologies: {
        [active]: [...this.pools],
        [previous]: [...this.pools],
      },
    };
  }
}

// =============================================================================
// Suite 1: Stateful 3-Build Promotion, Rollback, Crash & Cleanup Model
// =============================================================================

interface ClusterModel {
  active: BuildKey;
  previous: BuildKey | null;
  pendingResume: { incoming: BuildKey; outgoing: BuildKey } | null;
  scaledToZero: Set<BuildKey>;
}

const faultArb = fc.constantFrom<FaultPoint>(
  "none",
  "prepare:replace",
  "prepare:waitForIndex",
  "prepare:setExpiry",
  "complete:beforeReplace",
  "complete:afterFirstStep",
  "complete:midPoolSetExpiry",
  "complete:afterWaitForIndex",
);

const queryArb: fc.Arbitrary<ReaderQuery> = fc.record({
  pathname: fc.constantFrom(...ALL_QUERY_PATHS),
  method: fc.constantFrom(...ALL_QUERY_METHODS),
  deploymentId: fc.constantFrom(undefined, "dpl-builda", "dpl-buildb", "dpl-buildc", "dpl-ancient"),
  dplParam: fc.constantFrom(undefined, "dpl-builda", "dpl-buildb", "dpl-buildc"),
  action: fc.constantFrom(...ALL_QUERY_ACTIONS),
});

class PromoteBuildCommand implements fc.AsyncCommand<ClusterModel, RetentionClusterSim> {
  constructor(
    readonly target: BuildKey,
    readonly fault: FaultPoint,
    readonly cutoverDelayMs: number,
    readonly crashBeforeCommit: boolean,
  ) {}

  check(m: Readonly<ClusterModel>): boolean {
    // Forward promotion targets a build other than active and current standby
    // (reverting to the current standby is modeled by RollbackCommand, which
    // revokes the cleanup Role before protecting/scaling up the rollback target).
    return !m.pendingResume && m.active !== this.target && m.previous !== this.target;
  }

  async run(m: ClusterModel, sim: RetentionClusterSim): Promise<void> {
    const outgoing = m.active;
    const incoming = this.target;
    sim.warmBuild(incoming);

    // Protect incoming build before warming, just like runCutover does.
    sim.activeFault = "none";
    sim.inComplete = false;
    await protectRetentionBuild(RELEASE, NAMESPACE, incoming, sim.pools);

    sim.activeFault = this.fault;
    sim.inComplete = false;
    sim.completePhaseCalls = 0;
    sim.setExpiryPatchCount = 0;

    let handle: Awaited<ReturnType<typeof prepareRetention>> = null;
    try {
      handle = await prepareRetention(RELEASE, NAMESPACE, incoming, outgoing, "prepare");
    } catch {
      // Aborted before selector cutover: traffic never switched.
      sim.activeFault = "none";
      sim.assertDeadlineInvariant(`after failed prepare ${outgoing}->${incoming}`);
      return;
    }

    // Cutover takes some bounded time before state commits and complete() runs.
    virtualClock.now += this.cutoverDelayMs;
    sim.switchServices(incoming);
    m.scaledToZero.delete(incoming);

    if (this.crashBeforeCommit) {
      // Interrupted between selector switch and state commit; a later ResumeCommand recovers.
      sim.pendingResume = { incoming, outgoing };
      m.pendingResume = { incoming, outgoing };
      sim.activeFault = "none";
      return;
    }

    sim.commitState(incoming, outgoing);
    sim.setStandbyReplicas(outgoing, 1);
    sim.setCleanupRoleTargets(outgoing);
    m.active = incoming;
    m.previous = outgoing;
    m.scaledToZero.delete(outgoing);
    sim.assertDeadlineInvariant(`after commit ${outgoing}->${incoming}`);

    if (handle) {
      sim.inComplete = true;
      sim.completePhaseCalls = 0;
      sim.setExpiryPatchCount = 0;
      await handle.complete();
      sim.inComplete = false;
    }
    sim.activeFault = "none";
    sim.assertDeadlineInvariant(`after complete ${outgoing}->${incoming}`);
  }

  toString(): string {
    return `Promote(${this.target}, fault=${this.fault}, delay=${this.cutoverDelayMs}ms, crashBeforeCommit=${this.crashBeforeCommit})`;
  }
}

class ResumePromotionCommand implements fc.AsyncCommand<ClusterModel, RetentionClusterSim> {
  constructor(
    readonly fault: FaultPoint,
    readonly resumeDelayMs: number,
  ) {}

  check(m: Readonly<ClusterModel>): boolean {
    return m.pendingResume !== null;
  }

  async run(m: ClusterModel, sim: RetentionClusterSim): Promise<void> {
    const pending = m.pendingResume!;
    virtualClock.now += this.resumeDelayMs;

    sim.activeFault = this.fault;
    sim.inComplete = false;
    sim.completePhaseCalls = 0;
    sim.setExpiryPatchCount = 0;

    const handle = await prepareRetention(
      RELEASE,
      NAMESPACE,
      pending.incoming,
      pending.outgoing,
      "resume",
    );

    sim.commitState(pending.incoming, pending.outgoing);
    m.active = pending.incoming;
    m.previous = pending.outgoing;
    m.pendingResume = null;
    sim.pendingResume = null;

    if (handle) {
      sim.setStandbyReplicas(pending.outgoing, 1);
      sim.setCleanupRoleTargets(pending.outgoing);
      m.scaledToZero.delete(pending.outgoing);
      sim.assertDeadlineInvariant(`after resume commit ${pending.outgoing}->${pending.incoming}`);
      sim.inComplete = true;
      sim.completePhaseCalls = 0;
      sim.setExpiryPatchCount = 0;
      await handle.complete();
      sim.inComplete = false;
    } else {
      // Provisional deadline already expired before retry -> park outgoing to 0.
      sim.setCleanupRoleTargets(null);
      sim.setStandbyReplicas(pending.outgoing, 0);
      m.scaledToZero.add(pending.outgoing);
    }

    sim.activeFault = "none";
    sim.assertDeadlineInvariant(`after resume complete ${pending.outgoing}->${pending.incoming}`);
  }

  toString(): string {
    return `Resume(fault=${this.fault}, delay=${this.resumeDelayMs}ms)`;
  }
}

class RollbackCommand implements fc.AsyncCommand<ClusterModel, RetentionClusterSim> {
  constructor(
    readonly fault: FaultPoint,
    readonly cutoverDelayMs: number,
  ) {}

  check(m: Readonly<ClusterModel>): boolean {
    return !m.pendingResume && m.previous !== null && m.previous !== m.active;
  }

  async run(m: ClusterModel, sim: RetentionClusterSim): Promise<void> {
    const incoming = m.previous!;
    const outgoing = m.active;
    // Mirrors runRevert: revoke retention-cleanup Role scale authority BEFORE
    // protecting/scaling up the rollback target so cleanup can never touch it.
    sim.setCleanupRoleTargets(null);
    sim.warmBuild(incoming);
    sim.activeFault = "none";
    sim.inComplete = false;
    await protectRetentionBuild(RELEASE, NAMESPACE, incoming, sim.pools);

    sim.activeFault = this.fault;
    sim.completePhaseCalls = 0;
    sim.setExpiryPatchCount = 0;

    let handle: Awaited<ReturnType<typeof prepareRetention>> = null;
    try {
      handle = await prepareRetention(RELEASE, NAMESPACE, incoming, outgoing, "prepare");
    } catch {
      sim.activeFault = "none";
      sim.assertDeadlineInvariant(`after failed rollback prepare ${outgoing}->${incoming}`);
      return;
    }

    virtualClock.now += this.cutoverDelayMs;
    sim.switchServices(incoming);
    sim.commitState(incoming, outgoing);
    sim.setStandbyReplicas(outgoing, 1);
    sim.setCleanupRoleTargets(outgoing);
    m.active = incoming;
    m.previous = outgoing;
    m.scaledToZero.delete(incoming);
    m.scaledToZero.delete(outgoing);
    sim.assertDeadlineInvariant(`after rollback commit ${outgoing}->${incoming}`);

    if (handle) {
      sim.inComplete = true;
      sim.completePhaseCalls = 0;
      sim.setExpiryPatchCount = 0;
      await handle.complete();
      sim.inComplete = false;
    }
    sim.activeFault = "none";
    sim.assertDeadlineInvariant(`after rollback complete ${outgoing}->${incoming}`);
  }

  toString(): string {
    return `Rollback(fault=${this.fault}, delay=${this.cutoverDelayMs}ms)`;
  }
}

class AdvanceClusterClockCommand implements fc.AsyncCommand<ClusterModel, RetentionClusterSim> {
  constructor(readonly deltaMs: number) {}

  check(): boolean {
    return true;
  }

  async run(_m: ClusterModel, sim: RetentionClusterSim): Promise<void> {
    virtualClock.now += this.deltaMs;
    sim.assertDeadlineInvariant(`after clock +${this.deltaMs}ms`);
  }

  toString(): string {
    return `AdvanceClock(${this.deltaMs}ms)`;
  }
}

class ProjectDelayedPodCommand implements fc.AsyncCommand<ClusterModel, RetentionClusterSim> {
  constructor(readonly buildId: BuildKey) {}

  check(): boolean {
    return true;
  }

  async run(_m: ClusterModel, sim: RetentionClusterSim): Promise<void> {
    const podName = sanitizeK8sName(`${RELEASE}-${sim.pools[0]!}-${this.buildId}-pod`);
    sim.projectPod(podName);
    sim.assertDeadlineInvariant(`after delayed projection on ${podName}`);
  }

  toString(): string {
    return `ProjectPod(${this.buildId})`;
  }
}

class RunCleanupCronCommand implements fc.AsyncCommand<ClusterModel, RetentionClusterSim> {
  check(): boolean {
    return true;
  }

  async run(m: ClusterModel, sim: RetentionClusterSim): Promise<void> {
    if (sim.cleanupRoleTargets.size === 0) return;
    const scaled = await cleanupExpiredRetention(
      sim.cleanupApi(),
      RELEASE,
      NAMESPACE,
      virtualClock.now,
    );
    if (scaled > 0 && sim.state.previousBuildId) {
      const retired = sim.state.previousBuildId;
      m.scaledToZero.add(retired);

      // CRITICAL INVARIANT: The instant retention-cleanup scales the standby to 0,
      // NO active-build reader may authorize forwarding to that retired build!
      const activePod = sim.pods.get(
        sanitizeK8sName(`${RELEASE}-${sim.pools[0]!}-${sim.state.buildId}-pod`),
      )!;
      const peerAsset = BUILD_ASSETS[retired][1]!;
      const peerAction = BUILD_ACTIONS[retired][1]!;
      const [assetVerdict, actionVerdict] = await Promise.all([
        activePod.reader(new URL(`http://app.local${peerAsset}`), "GET"),
        activePod.reader(new URL("http://app.local/form"), "POST", `dpl-${retired}`, peerAction),
      ]);
      expect(
        assetVerdict?.buildId,
        `Active reader forwarded asset to already-scaled-to-zero standby ${retired}!`,
      ).not.toBe(retired);
      expect(
        actionVerdict?.buildId,
        `Active reader forwarded action to already-scaled-to-zero standby ${retired}!`,
      ).not.toBe(retired);
    }
    sim.assertDeadlineInvariant(`after cleanup (scaled=${scaled})`);
  }

  toString(): string {
    return "RunCleanupCron()";
  }
}

class QueryActiveReadersCommand implements fc.AsyncCommand<ClusterModel, RetentionClusterSim> {
  constructor(readonly queries: ReaderQuery[]) {}

  check(m: Readonly<ClusterModel>): boolean {
    return !m.pendingResume;
  }

  async run(m: ClusterModel, sim: RetentionClusterSim): Promise<void> {
    const active = sim.state.buildId;
    const activePod = sim.pods.get(sanitizeK8sName(`${RELEASE}-${sim.pools[0]!}-${active}-pod`))!;

    // Advance past 250ms cache TTL so readers observe the currently projected file cleanly,
    // or verify within TTL — here we query concurrently without forcing TTL advance so
    // both cached and refreshed paths are exercised across the command trace.
    const results = await Promise.all(
      this.queries.map((q) =>
        activePod.reader(buildQueryUrl(q), q.method, q.deploymentId, q.action),
      ),
    );

    const projectedPair = decodeVerifiedPair(
      activePod.projectedContent,
      active,
      sim.secrets[active],
    );

    for (let i = 0; i < this.queries.length; i++) {
      const q = this.queries[i]!;
      const actual = results[i];

      if (actual) {
        // 1. Expired records NEVER authorize forwarding.
        expect(actual.expiresAt).toBeGreaterThan(virtualClock.now);
        // 2. Never forward to self.
        expect(actual.buildId).not.toBe(active);
        // 3. Never forward to a build that cleanup already scaled to 0.
        expect(m.scaledToZero.has(actual.buildId as BuildKey)).toBe(false);
        // 4. Only eligible peer assets or peer actions may be forwarded.
        const isEligibleAsset =
          (q.method === "GET" || q.method === "HEAD") &&
          !BUILD_ASSETS[active].includes(q.pathname) &&
          actual.assets.includes(q.pathname);
        const hint = q.deploymentId || q.dplParam || undefined;
        const isEligibleAction =
          q.method === "POST" &&
          Boolean(q.action) &&
          actual.actions.includes(q.action!) &&
          (!BUILD_ACTIONS[active].includes(q.action!) || hint === actual.deploymentId);
        expect(hint).not.toBe(`dpl-${active}`);
        expect(isEligibleAsset || isEligibleAction).toBe(true);
        // 5. Public history is bounded to the active build's immediate previous build
        //    (never a 3rd ancient build).
        if (m.previous) {
          expect(actual.buildId).toBe(m.previous);
        }
      }

      // If projected file is null or expired, actual MUST be undefined.
      if (!projectedPair || projectedPair.some((b) => b.expiresAt <= virtualClock.now)) {
        // Note: if the reader's 250ms cache had an unexpired entry before projection updated,
        // `actual` could still be non-null ONLY if that cached entry itself is still unexpired
        // and not scaled to zero (checked above).
        if (actual) {
          expect(actual.expiresAt).toBeGreaterThan(virtualClock.now);
        }
      }
    }
  }

  toString(): string {
    return `QueryActiveReaders(n=${this.queries.length})`;
  }
}

// =============================================================================
// Suite 2: Stateful Reader Cache, Corruption, Tampering & Concurrency Model
// =============================================================================

type CorruptKind =
  | "missing"
  | "malformed-json"
  | "null-root"
  | "array-root"
  | "missing-own-key"
  | "tampered-payload"
  | "wrong-secret"
  | "bad-sig-hex"
  | "array-sig"
  | "oversized"
  | "https-origin"
  | "origin-with-creds"
  | "origin-with-path"
  | "duplicate-build"
  | "invalid-inventory"
  | "expired-peer"
  | "expired-own";

interface ReaderModel {
  // Currently persisted file on disk: either a valid pair or null (corrupt/unusable).
  diskPair: [RetainedBuild, RetainedBuild] | null;
  // What the reader currently holds in memory, and when its cache window started.
  cachedPair: [RetainedBuild, RetainedBuild] | null;
  cacheStart: number;
  cacheExpiry: number;
  initialized: boolean;
}

interface ReaderEnv {
  dir: string;
  file: string;
  secret: string;
  ownBuildId: string;
  peerBuildId: string;
  reader: ReturnType<typeof createRetentionReader>;
}

function makeReaderPair(
  ownBuildId: string,
  peerBuildId: string,
  ownAssets: string[],
  peerAssets: string[],
  ownActions: string[],
  peerActions: string[],
  ownExpiresAt: number,
  peerExpiresAt: number,
): [RetainedBuild, RetainedBuild] {
  return [
    {
      buildId: ownBuildId,
      deploymentId: `dpl-${ownBuildId}`,
      defaultPool: "web",
      pools: ["web"],
      gracePeriodSeconds: 300,
      assets: ownAssets,
      actions: ownActions,
      origin: `http://app-web-${ownBuildId}:3000`,
      expiresAt: ownExpiresAt,
    },
    {
      buildId: peerBuildId,
      deploymentId: `dpl-${peerBuildId}`,
      defaultPool: "web",
      pools: ["web"],
      gracePeriodSeconds: 300,
      assets: peerAssets,
      actions: peerActions,
      origin: `http://app-web-${peerBuildId}:3000`,
      expiresAt: peerExpiresAt,
    },
  ];
}

class WriteValidIndexCommand implements fc.AsyncCommand<ReaderModel, ReaderEnv> {
  constructor(
    readonly ttlMs: number,
    readonly peerHasExtraAsset: boolean,
    readonly peerHasExtraAction: boolean,
  ) {}

  check(): boolean {
    return true;
  }

  async run(m: ReaderModel, env: ReaderEnv): Promise<void> {
    const expiresAt = virtualClock.now + this.ttlMs;
    const pair = makeReaderPair(
      env.ownBuildId,
      env.peerBuildId,
      [SHARED_ASSET, "/_next/static/immutable/chunks/only-b.js"],
      this.peerHasExtraAsset
        ? [SHARED_ASSET, "/_next/static/immutable/chunks/only-a.js"]
        : [SHARED_ASSET],
      [SHARED_ACTION, "b".repeat(40)],
      this.peerHasExtraAction ? [SHARED_ACTION, "a".repeat(40)] : [SHARED_ACTION],
      expiresAt,
      expiresAt,
    );
    const signed = signRetention(pair, env.secret);
    writeFileSync(env.file, JSON.stringify({ [env.ownBuildId]: signed }), "utf8");
    m.diskPair = pair;
  }

  toString(): string {
    return `WriteValidIndex(ttl=${this.ttlMs}, asset=${this.peerHasExtraAsset}, action=${this.peerHasExtraAction})`;
  }
}

class WriteCorruptIndexCommand implements fc.AsyncCommand<ReaderModel, ReaderEnv> {
  constructor(readonly kind: CorruptKind) {}

  check(): boolean {
    return true;
  }

  async run(m: ReaderModel, env: ReaderEnv): Promise<void> {
    const validPair = makeReaderPair(
      env.ownBuildId,
      env.peerBuildId,
      [SHARED_ASSET],
      [SHARED_ASSET, "/_next/static/immutable/chunks/only-a.js"],
      [SHARED_ACTION],
      [SHARED_ACTION, "a".repeat(40)],
      virtualClock.now + 60_000,
      virtualClock.now + 60_000,
    );

    switch (this.kind) {
      case "missing":
        if (existsSync(env.file)) unlinkSync(env.file);
        m.diskPair = null;
        return;
      case "malformed-json":
        writeFileSync(env.file, "{not-valid-json", "utf8");
        m.diskPair = null;
        return;
      case "null-root":
        writeFileSync(env.file, "null", "utf8");
        m.diskPair = null;
        return;
      case "array-root":
        writeFileSync(env.file, "[]", "utf8");
        m.diskPair = null;
        return;
      case "missing-own-key":
        writeFileSync(
          env.file,
          JSON.stringify({ otherbuild: signRetention(validPair, env.secret) }),
          "utf8",
        );
        m.diskPair = null;
        return;
      case "tampered-payload": {
        const signed = signRetention(validPair, env.secret);
        signed.payload = signed.payload.replace("only-a.js", "evil-a.js");
        writeFileSync(env.file, JSON.stringify({ [env.ownBuildId]: signed }), "utf8");
        m.diskPair = null;
        return;
      }
      case "wrong-secret": {
        const signed = signRetention(validPair, "wrong-secret-key");
        writeFileSync(env.file, JSON.stringify({ [env.ownBuildId]: signed }), "utf8");
        m.diskPair = null;
        return;
      }
      case "bad-sig-hex": {
        const signed = signRetention(validPair, env.secret);
        signed.signature = "z".repeat(64);
        writeFileSync(env.file, JSON.stringify({ [env.ownBuildId]: signed }), "utf8");
        m.diskPair = null;
        return;
      }
      case "array-sig": {
        const signed = signRetention(validPair, env.secret);
        writeFileSync(
          env.file,
          JSON.stringify({
            [env.ownBuildId]: { payload: signed.payload, signature: [signed.signature] },
          }),
          "utf8",
        );
        m.diskPair = null;
        return;
      }
      case "oversized": {
        const pad = " ".repeat(RETENTION_MAX_BYTES + 64);
        const signed = signRetention(validPair, env.secret);
        writeFileSync(env.file, pad + JSON.stringify({ [env.ownBuildId]: signed }), "utf8");
        m.diskPair = null;
        return;
      }
      case "https-origin": {
        const bad = structuredClone(validPair);
        bad[1].origin = "https://app-web-builda:3000";
        writeFileSync(
          env.file,
          JSON.stringify({ [env.ownBuildId]: signRetention(bad, env.secret) }),
          "utf8",
        );
        m.diskPair = null;
        return;
      }
      case "origin-with-creds": {
        const bad = structuredClone(validPair);
        bad[1].origin = "http://user:pass@app-web-builda:3000";
        writeFileSync(
          env.file,
          JSON.stringify({ [env.ownBuildId]: signRetention(bad, env.secret) }),
          "utf8",
        );
        m.diskPair = null;
        return;
      }
      case "origin-with-path": {
        const bad = structuredClone(validPair);
        bad[1].origin = "http://app-web-builda:3000/prefix";
        writeFileSync(
          env.file,
          JSON.stringify({ [env.ownBuildId]: signRetention(bad, env.secret) }),
          "utf8",
        );
        m.diskPair = null;
        return;
      }
      case "duplicate-build": {
        const bad = structuredClone(validPair);
        bad[1].buildId = env.ownBuildId;
        writeFileSync(
          env.file,
          JSON.stringify({ [env.ownBuildId]: signRetention(bad, env.secret) }),
          "utf8",
        );
        m.diskPair = null;
        return;
      }
      case "invalid-inventory": {
        const bad = structuredClone(validPair);
        bad[1].gracePeriodSeconds = 9999;
        writeFileSync(
          env.file,
          JSON.stringify({ [env.ownBuildId]: signRetention(bad, env.secret) }),
          "utf8",
        );
        m.diskPair = null;
        return;
      }
      case "expired-peer": {
        const exp = structuredClone(validPair);
        exp[1].expiresAt = virtualClock.now;
        writeFileSync(
          env.file,
          JSON.stringify({ [env.ownBuildId]: signRetention(exp, env.secret) }),
          "utf8",
        );
        m.diskPair = exp;
        return;
      }
      case "expired-own": {
        const exp = structuredClone(validPair);
        exp[0].expiresAt = virtualClock.now;
        writeFileSync(
          env.file,
          JSON.stringify({ [env.ownBuildId]: signRetention(exp, env.secret) }),
          "utf8",
        );
        m.diskPair = exp;
        return;
      }
    }
  }

  toString(): string {
    return `WriteCorruptIndex(${this.kind})`;
  }
}

class StepReaderClockCommand implements fc.AsyncCommand<ReaderModel, ReaderEnv> {
  constructor(readonly deltaMs: number) {}

  check(): boolean {
    return true;
  }

  async run(): Promise<void> {
    virtualClock.now = Math.max(1_000_000, virtualClock.now + this.deltaMs);
  }

  toString(): string {
    return `StepClock(${this.deltaMs}ms)`;
  }
}

class ConcurrentReaderBatchCommand implements fc.AsyncCommand<ReaderModel, ReaderEnv> {
  constructor(readonly queries: ReaderQuery[]) {}

  check(): boolean {
    return true;
  }

  async run(m: ReaderModel, env: ReaderEnv): Promise<void> {
    const now = virtualClock.now;
    const shouldRefresh = !m.initialized || now >= m.cacheExpiry || now < m.cacheStart;
    if (shouldRefresh) {
      m.cachedPair = m.diskPair;
      m.cacheStart = now;
      m.cacheExpiry = now + 250;
      m.initialized = true;
    }

    const actuals = await Promise.all(
      this.queries.map((q) => env.reader(buildQueryUrl(q), q.method, q.deploymentId, q.action)),
    );

    for (let i = 0; i < this.queries.length; i++) {
      const q = this.queries[i]!;
      const expected = expectedForwardTarget(env.ownBuildId, m.cachedPair, now, q);
      expect(
        actuals[i]?.buildId,
        `Query #${i} (${JSON.stringify(q)}) at t=${now}, shouldRefresh=${shouldRefresh}`,
      ).toBe(expected);
    }
  }

  toString(): string {
    return `ConcurrentBatch(n=${this.queries.length})`;
  }
}

// =============================================================================
// Test Suites
// =============================================================================

describe("runtime retention publication & reader consistency (property tests)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    virtualClock.now = 1_750_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => virtualClock.now);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("maintains standby deadline >= reader-visible deadline across 3-build histories, rollbacks, delayed projections, crashes, and cleanup", async () => {
    const commandArb = fc.commands(
      [
        fc
          .tuple(
            fc.constantFrom<BuildKey>("builda", "buildb", "buildc"),
            faultArb,
            fc.integer({ min: 0, max: 300_000 }),
            fc.boolean(),
          )
          .map(([t, f, d, c]) => new PromoteBuildCommand(t, f, d, c)),
        fc
          .tuple(faultArb, fc.integer({ min: 0, max: 4_000_000 }))
          .map(([f, d]) => new ResumePromotionCommand(f, d)),
        fc
          .tuple(faultArb, fc.integer({ min: 0, max: 300_000 }))
          .map(([f, d]) => new RollbackCommand(f, d)),
        fc
          .oneof(
            fc.integer({ min: 1, max: 400 }),
            fc.integer({ min: 1_000, max: 120_000 }),
            fc.integer({ min: 300_000, max: 4_000_000 }),
          )
          .map((d) => new AdvanceClusterClockCommand(d)),
        fc
          .constantFrom<BuildKey>("builda", "buildb", "buildc")
          .map((b) => new ProjectDelayedPodCommand(b)),
        fc.constant(new RunCleanupCronCommand()),
        fc
          .array(queryArb, { minLength: 1, maxLength: 8 })
          .map((qs) => new QueryActiveReadersCommand(qs)),
      ],
      { maxCommands: 16 },
    );

    const graceArb = fc.oneof(
      fc.integer({ min: 1, max: 600 }),
      fc.integer({ min: 3480, max: 3600 }),
      fc.integer({ min: 601, max: 3479 }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(["web"], ["web", "api"]),
        fc.record({ builda: graceArb, buildb: graceArb, buildc: graceArb }),
        fc.integer({ min: 0, max: 2 }),
        commandArb,
        async (pools, graceByBuild, projectionLagPolls, cmds) => {
          virtualClock.now = 1_750_000_000_000;
          const sim = new RetentionClusterSim({ pools, graceByBuild, projectionLagPolls });
          sim.installKubectlMocks();
          try {
            const model: ClusterModel = {
              active: "builda",
              previous: null,
              pendingResume: null,
              scaledToZero: new Set(),
            };
            await fc.asyncModelRun(() => ({ model, real: sim }), cmds);
          } finally {
            sim.cleanup();
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("discards obsolete cached state on any corrupt/tampered/oversized/missing refresh, enforces expiry immediately, and coalesces concurrent readers", async () => {
    const corruptKindArb = fc.constantFrom<CorruptKind>(
      "missing",
      "malformed-json",
      "null-root",
      "array-root",
      "missing-own-key",
      "tampered-payload",
      "wrong-secret",
      "bad-sig-hex",
      "array-sig",
      "oversized",
      "https-origin",
      "origin-with-creds",
      "origin-with-path",
      "duplicate-build",
      "invalid-inventory",
      "expired-peer",
      "expired-own",
    );

    const readerCmdsArb = fc.commands(
      [
        fc
          .tuple(
            fc.oneof(fc.integer({ min: 1, max: 500 }), fc.integer({ min: 1_000, max: 60_000 })),
            fc.boolean(),
            fc.boolean(),
          )
          .map(([ttl, a, act]) => new WriteValidIndexCommand(ttl, a, act)),
        corruptKindArb.map((kind) => new WriteCorruptIndexCommand(kind)),
        fc
          .oneof(
            fc.integer({ min: -500, max: -1 }), // backward NTP clock step
            fc.integer({ min: 0, max: 249 }), // within 250ms cache TTL
            fc.integer({ min: 250, max: 1_000 }), // past 250ms cache TTL
            fc.integer({ min: 60_000, max: 120_000 }), // past record expiry
          )
          .map((d) => new StepReaderClockCommand(d)),
        fc
          .array(queryArb, { minLength: 1, maxLength: 12 })
          .map((qs) => new ConcurrentReaderBatchCommand(qs)),
      ],
      { maxCommands: 20 },
    );

    await fc.assert(
      fc.asyncProperty(readerCmdsArb, async (cmds) => {
        virtualClock.now = 1_750_000_000_000;
        const dir = mkdtempSync(path.join(os.tmpdir(), "retention-reader-prop-"));
        const file = path.join(dir, "index.json");
        const secret = "reader-prop-secret-0123456789";
        const ownBuildId = "buildb";
        const peerBuildId = "builda";
        const env: ReaderEnv = {
          dir,
          file,
          secret,
          ownBuildId,
          peerBuildId,
          reader: createRetentionReader({ file, buildId: ownBuildId, secret }),
        };
        const model: ReaderModel = {
          diskPair: null,
          cachedPair: null,
          cacheStart: 0,
          cacheExpiry: 0,
          initialized: false,
        };
        try {
          await fc.asyncModelRun(() => ({ model, real: env }), cmds);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 100 },
    );
  });

  it("always orders setRetentionExpiry and index replacement safely in complete() for both extending and shortening deadlines across crashes", async () => {
    const completeFaultArb = fc.constantFrom<FaultPoint>(
      "none",
      "complete:beforeReplace",
      "complete:afterFirstStep",
      "complete:midPoolSetExpiry",
      "complete:afterWaitForIndex",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3600 }),
        fc.integer({ min: 0, max: 3_500_000 }),
        fc.constantFrom(["web"], ["web", "api"], ["web", "api", "static"]),
        fc.constantFrom<"prepare" | "resume">("prepare", "resume"),
        completeFaultArb,
        async (gracePeriodSeconds, cutoverElapsedMs, pools, mode, fault) => {
          virtualClock.now = 1_750_000_000_000;
          const sim = new RetentionClusterSim({
            pools,
            graceByBuild: {
              builda: gracePeriodSeconds,
              buildb: gracePeriodSeconds,
              buildc: gracePeriodSeconds,
            },
            projectionLagPolls: 1,
          });
          sim.installKubectlMocks();
          try {
            // 1. Run prepare for builda -> buildb (always succeeds cleanly).
            sim.warmBuild("buildb");
            const prepHandle = await prepareRetention(
              RELEASE,
              NAMESPACE,
              "buildb",
              "builda",
              "prepare",
            );
            expect(prepHandle).not.toBeNull();
            const provisionalDeadline = decodeVerifiedPair(
              sim.indexConfigMap!.data["index.json"],
              "buildb",
              sim.secrets.buildb,
            )![0].expiresAt;

            // Advance time across cutover.
            virtualClock.now += cutoverElapsedMs;
            sim.switchServices("buildb");

            let completeFn: (() => Promise<void>) | null;
            if (mode === "resume") {
              const resumed = await prepareRetention(
                RELEASE,
                NAMESPACE,
                "buildb",
                "builda",
                "resume",
              );
              if (!resumed) {
                // Provisional deadline expired before resume; standby cannot be renewed.
                expect(provisionalDeadline).toBeLessThanOrEqual(virtualClock.now);
                return;
              }
              completeFn = resumed.complete;
            } else {
              completeFn = prepHandle!.complete;
            }

            sim.commitState("buildb", "builda");
            sim.setStandbyReplicas("builda", 1);
            sim.setCleanupRoleTargets("builda");
            sim.assertDeadlineInvariant("before complete()");

            // 2. Prime the active pod's reader cache BEFORE complete() runs, so we also
            //    verify that waitForIndex's 300ms cache-drain allowance expires any cached
            //    provisional deadline before cleanup can retire the standby.
            const activePod = sim.pods.get(sanitizeK8sName(`${RELEASE}-${pools[0]!}-buildb-pod`))!;
            const primed = await activePod.reader(
              new URL(`http://app.local${BUILD_ASSETS.builda[1]!}`),
              "GET",
            );
            expect(primed?.buildId).toBe("builda");

            // 3. Run complete() with fault injection and record operation ordering.
            sim.opLog = [];
            const expectedFinal = virtualClock.now + (gracePeriodSeconds + 120) * 1000;
            const extending = expectedFinal > provisionalDeadline;

            sim.activeFault = fault;
            sim.inComplete = true;
            sim.completePhaseCalls = 0;
            sim.setExpiryPatchCount = 0;
            await completeFn();
            sim.inComplete = false;
            sim.activeFault = "none";

            // Invariant holds after complete() regardless of fault!
            sim.assertDeadlineInvariant(`after complete(fault=${fault}, extending=${extending})`);

            // On clean completion, verify exact ordering direction:
            // - Extending: set-expiry MUST precede index-replace.
            // - Shortening/equal: index-replace (and pod-probe) MUST precede set-expiry.
            if (fault === "none") {
              const firstReplace = sim.opLog.findIndex((e) => e.op === "index-replace");
              const firstExpiry = sim.opLog.findIndex((e) => e.op === "set-expiry");
              const lastProbe = sim.opLog.findLastIndex((e) => e.op === "pod-probe");
              expect(firstReplace).toBeGreaterThanOrEqual(0);
              expect(firstExpiry).toBeGreaterThanOrEqual(0);
              if (extending) {
                expect(firstExpiry).toBeLessThan(firstReplace);
              } else {
                expect(firstReplace).toBeLessThan(firstExpiry);
                expect(lastProbe).toBeLessThan(firstExpiry);
              }
            }

            // Advance clock to 1ms BEFORE any published deadline: cleanup MUST NOT scale standby!
            const currentPair = decodeVerifiedPair(
              sim.indexConfigMap!.data["index.json"],
              "buildb",
              sim.secrets.buildb,
            )!;
            const publishedDeadline = currentPair[0].expiresAt;
            if (virtualClock.now < publishedDeadline) {
              virtualClock.now = publishedDeadline - 1;
              const scaledEarly = await cleanupExpiredRetention(
                sim.cleanupApi(),
                RELEASE,
                NAMESPACE,
                virtualClock.now,
              );
              expect(scaledEarly).toBe(0);
            }

            // Advance clock to the earliest pool standby expiry: once ANY standby pool
            // becomes eligible for cleanup scale-to-0, the primed reader MUST NOT
            // authorize forwarding to that retired standby!
            const poolExpiries = pools.map((p) => {
              const dep = sim.deployments.get(sanitizeK8sName(`${RELEASE}-${p}-builda`))!;
              return parseExpiryMarker(dep.annotations[RETENTION_EXPIRY_ANNOTATION])!.expiresAt;
            });
            const minExpiry = Math.min(...poolExpiries);
            const maxExpiry = Math.max(...poolExpiries);
            expect(minExpiry).toBeGreaterThanOrEqual(publishedDeadline);

            virtualClock.now = Math.max(virtualClock.now, minExpiry);
            const scaledAtMin = await cleanupExpiredRetention(
              sim.cleanupApi(),
              RELEASE,
              NAMESPACE,
              virtualClock.now,
            );
            expect(scaledAtMin).toBeGreaterThanOrEqual(1);
            const afterMinExpiry = await activePod.reader(
              new URL(`http://app.local${BUILD_ASSETS.builda[1]!}`),
              "GET",
            );
            expect(afterMinExpiry).toBeUndefined();

            let totalScaled = scaledAtMin;
            if (maxExpiry > minExpiry) {
              virtualClock.now = Math.max(virtualClock.now, maxExpiry);
              totalScaled += await cleanupExpiredRetention(
                sim.cleanupApi(),
                RELEASE,
                NAMESPACE,
                virtualClock.now,
              );
            }
            expect(totalScaled).toBe(pools.length);
          } finally {
            sim.cleanup();
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("recovers from corrupt prior index ConfigMaps in prepare mode and strictly rejects them in resume mode", async () => {
    const corruptPriorArb = fc.constantFrom(
      "{truncated",
      "null",
      "[]",
      '"string"',
      JSON.stringify({ builda: { payload: "{bad", signature: "a".repeat(64) } }),
      JSON.stringify({ builda: { payload: "[]", signature: "0".repeat(64) } }),
      JSON.stringify({
        builda: { payload: "[]", signature: ["0".repeat(64)] },
        buildb: { payload: "{bad", signature: "0".repeat(64) },
      }),
    );

    await fc.assert(
      fc.asyncProperty(corruptPriorArb, async (corruptJson) => {
        virtualClock.now = 1_750_000_000_000;
        const sim = new RetentionClusterSim({
          pools: ["web"],
          graceByBuild: { builda: 300, buildb: 300, buildc: 300 },
          projectionLagPolls: 0,
        });
        sim.installKubectlMocks();
        try {
          sim.indexConfigMap = {
            metadata: {
              name: retentionName(RELEASE),
              namespace: NAMESPACE,
              resourceVersion: "7",
              labels: {
                "app.kubernetes.io/name": RELEASE,
                "app.kubernetes.io/component": "retention-index",
                "app.kubernetes.io/managed-by": "adapter-k8s",
              },
            },
            data: { "index.json": corruptJson },
          };

          // Resume mode MUST strictly reject corrupt prior index state.
          await expect(
            prepareRetention(RELEASE, NAMESPACE, "buildb", "builda", "resume"),
          ).rejects.toThrow(/Cannot resume promotion/);

          // Prepare mode MUST cleanly replace corrupt prior index state with verified records.
          const handle = await prepareRetention(RELEASE, NAMESPACE, "buildb", "builda", "prepare");
          expect(handle).not.toBeNull();
          const pair = decodeVerifiedPair(
            sim.indexConfigMap!.data["index.json"],
            "buildb",
            sim.secrets.buildb,
          );
          expect(pair).not.toBeNull();
          expect(pair!.map((b) => b.buildId).sort()).toEqual(["builda", "buildb"]);
        } finally {
          sim.cleanup();
        }
      }),
      { numRuns: 30 },
    );
  });
});
