import { replaySteps } from "../verification/model-mutations/replay.js";
// tests/cutover/stateful-cutover.properties.test.ts
//
// Track 1: Stateful property testing (fast-check `fc.commands` / `fc.asyncModelRun`) for
// blue/green cutover, rollback, state persistence / ConfigMap CAS, competing builds, and
// post-cutover GC cleanup against an in-memory Kubernetes API server mock.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fc from "fast-check";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";

vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: vi.fn(),
    execCaptureStdin: vi.fn(),
    execOrThrow: vi.fn(),
  };
});

vi.mock("../../src/cli/cdn-invalidate.js", () => ({
  invalidateCdnBuildTag: vi.fn(async () => undefined),
}));

import {
  execCapture,
  execCaptureStdin,
  execOrThrow,
  type ExecCaptureResult,
} from "../../src/cli/exec.js";
import {
  readState,
  writeState,
  removeLocalState,
  ClusterStateReadError,
  ClusterStateWriteError,
  type AdapterState,
  type StateWrite,
} from "../../src/cli/state.js";
import { runCutover, runRevert } from "../../src/cutover/run.js";
import { switchTrafficToNewBuild } from "../../src/cutover/traffic.js";
import { scaleDownPreviousBuild, gcSupersededResources } from "../../src/cutover/gc.js";
import { inspectSelectorPromotionState } from "../../src/cutover/from-cluster.js";
import { createEdgeRecovery, revertRoutingServiceToBuild } from "../../src/cutover/edge.js";
import {
  CutoverExitError,
  type CutoverDeps,
  type CutoverInputs,
  type PoolDeploy,
  type RevertInputs,
} from "../../src/cutover/inputs.js";
import {
  ADAPTER_RELEASE_LABEL,
  poolResourceNames,
  sanitizeK8sName,
} from "../../src/emit/templates/utils.js";
import {
  INTERNAL_SECRET_COMPONENT,
  INTERNAL_SECRET_KEY,
  internalSecretName,
} from "../../src/emit/templates/internal-secret.js";
import {
  ROUTING_MANIFEST_SNAPSHOT_COMPONENT,
  ROUTING_MANIFEST_VOLUME_NAME,
  routingManifestSnapshotName,
  routingServiceDeploymentName,
} from "../../src/emit/templates/routing-manifest-configmap.js";
import {
  EMIT_METADATA_COMPONENT,
  emitMetadataConfigMapName,
} from "../../src/emit/templates/cutover-job.js";
import { cdnTagForBuildId } from "../../src/cdn-tags.js";
import type { PoolScaling } from "../../src/cli/build-policy.js";

// =============================================================================
// In-Memory Kubernetes API Server Mock
// =============================================================================

interface K8sMetadata {
  name: string;
  namespace: string;
  uid: string;
  resourceVersion: string;
  generation?: number;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: Array<{
    apiVersion: string;
    kind: string;
    name: string;
    uid: string;
    controller: boolean;
  }>;
}

interface K8sConfigMap {
  apiVersion: "v1";
  kind: "ConfigMap";
  metadata: K8sMetadata;
  data?: Record<string, string>;
}

interface K8sSecret {
  apiVersion: "v1";
  kind: "Secret";
  metadata: K8sMetadata;
  data?: Record<string, string>;
}

interface K8sService {
  apiVersion: "v1";
  kind: "Service";
  metadata: K8sMetadata;
  spec: {
    selector: Record<string, string>;
  };
}

interface K8sContainerEnv {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string } };
}

interface K8sContainer {
  name: string;
  image?: string;
  env?: K8sContainerEnv[];
}

interface K8sVolume {
  name: string;
  configMap?: { name: string };
}

interface K8sDeployment {
  apiVersion: "apps/v1";
  kind: "Deployment";
  metadata: K8sMetadata;
  spec: {
    replicas: number;
    template: {
      metadata: { labels: Record<string, string> };
      spec: {
        nodeSelector?: Record<string, string>;
        containers: K8sContainer[];
        volumes?: K8sVolume[];
      };
    };
  };
  status: {
    observedGeneration: number;
    replicas: number;
    updatedReplicas: number;
    readyReplicas: number;
    availableReplicas: number;
  };
  /** Test-only flag to simulate unhealthy pods / stuck rollout. */
  __unhealthy?: boolean;
}

interface K8sReplicaSet {
  apiVersion: "apps/v1";
  kind: "ReplicaSet";
  metadata: K8sMetadata;
  spec: {
    template: K8sDeployment["spec"]["template"];
  };
}

interface K8sHpa {
  apiVersion: "autoscaling/v2";
  kind: "HorizontalPodAutoscaler";
  metadata: K8sMetadata;
  spec: {
    scaleTargetRef: { apiVersion?: string; kind: string; name: string };
    minReplicas: number;
    maxReplicas: number;
    targetCPUUtilizationPercentage?: number;
  };
  status: {
    desiredReplicas: number;
  };
}

interface K8sJob {
  apiVersion: "batch/v1";
  kind: "Job";
  metadata: K8sMetadata;
  status?: {
    active?: number;
    conditions?: Array<{ type: string; status: string }>;
  };
}

type K8sObject =
  | K8sConfigMap
  | K8sSecret
  | K8sService
  | K8sDeployment
  | K8sReplicaSet
  | K8sHpa
  | K8sJob
  | { apiVersion?: string; kind?: string; metadata: K8sMetadata; [k: string]: unknown };

type ResourceStoreName =
  | "configmaps"
  | "secrets"
  | "services"
  | "deployments"
  | "replicasets"
  | "hpas"
  | "jobs"
  | "roles"
  | "poddisruptionbudgets"
  | "healthcheckpolicies"
  | "gcpbackendpolicies"
  | "envoyextensionpolicies";

interface KubectlHookContext {
  verb: string;
  args: string[];
  stdin?: string;
}

function normalizeKind(raw: string): ResourceStoreName | "pods" | null {
  switch (raw.toLowerCase()) {
    case "cm":
    case "configmap":
    case "configmaps":
      return "configmaps";
    case "secret":
    case "secrets":
      return "secrets";
    case "svc":
    case "service":
    case "services":
      return "services";
    case "deploy":
    case "deployment":
    case "deployments":
      return "deployments";
    case "rs":
    case "replicaset":
    case "replicasets":
      return "replicasets";
    case "hpa":
    case "hpas":
    case "horizontalpodautoscaler":
    case "horizontalpodautoscalers":
      return "hpas";
    case "pod":
    case "pods":
      return "pods";
    case "job":
    case "jobs":
      return "jobs";
    case "role":
    case "roles":
      return "roles";
    case "pdb":
    case "poddisruptionbudget":
    case "poddisruptionbudgets":
      return "poddisruptionbudgets";
    case "healthcheckpolicy":
    case "healthcheckpolicies":
      return "healthcheckpolicies";
    case "gcpbackendpolicy":
    case "gcpbackendpolicies":
      return "gcpbackendpolicies";
    case "envoyextensionpolicy":
    case "envoyextensionpolicies":
      return "envoyextensionpolicies";
    default:
      return null;
  }
}

function singularKind(store: ResourceStoreName): string {
  switch (store) {
    case "configmaps":
      return "configmap";
    case "secrets":
      return "secret";
    case "services":
      return "service";
    case "deployments":
      return "deployment";
    case "replicasets":
      return "replicaset";
    case "hpas":
      return "horizontalpodautoscaler";
    case "jobs":
      return "job";
    case "roles":
      return "role";
    case "poddisruptionbudgets":
      return "poddisruptionbudget";
    case "healthcheckpolicies":
      return "healthcheckpolicy";
    case "gcpbackendpolicies":
      return "gcpbackendpolicy";
    case "envoyextensionpolicies":
      return "envoyextensionpolicy";
  }
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

function decodePointerSegment(seg: string): string {
  return seg.replaceAll("~1", "/").replaceAll("~0", "~");
}

function getJsonPointer(root: unknown, pointer: string): { exists: boolean; value: unknown } {
  if (pointer === "" || pointer === "/") return { exists: true, value: root };
  const parts = pointer.split("/").slice(1).map(decodePointerSegment);
  let cur: unknown = root;
  for (const part of parts) {
    if (!cur || typeof cur !== "object" || !(part in (cur as Record<string, unknown>))) {
      return { exists: false, value: undefined };
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return { exists: true, value: cur };
}

function applyJsonPatch(
  target: Record<string, unknown>,
  ops: Array<{ op: string; path: string; value?: unknown }>,
): { ok: boolean; error?: string; result?: Record<string, unknown> } {
  const copy = clone(target);
  // Evaluate tests and mutations in order on the copy; on any error discard copy (atomic).
  for (const op of ops) {
    const parts = op.path.split("/").slice(1).map(decodePointerSegment);
    if (op.op === "test") {
      const got = getJsonPointer(copy, op.path);
      if (!got.exists || !isDeepStrictEqual(got.value, op.value)) {
        return {
          ok: false,
          error: `the server rejected our request due to an error in our request: test failed at ${op.path}`,
        };
      }
      continue;
    }
    if (parts.length === 0) return { ok: false, error: `invalid patch path ${op.path}` };
    let parent: Record<string, unknown> = copy;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i]!;
      const next = parent[key];
      if (!next || typeof next !== "object") {
        if (op.op === "add") {
          parent[key] = {};
        } else {
          return { ok: false, error: `missing parent path for ${op.path}` };
        }
      }
      parent = parent[key] as Record<string, unknown>;
    }
    const leaf = parts[parts.length - 1]!;
    if (op.op === "replace") {
      if (!(leaf in parent)) return { ok: false, error: `replace target missing: ${op.path}` };
      parent[leaf] = clone(op.value);
    } else if (op.op === "add") {
      parent[leaf] = clone(op.value);
    } else if (op.op === "remove") {
      if (!(leaf in parent)) return { ok: false, error: `remove target missing: ${op.path}` };
      delete parent[leaf];
    } else {
      return { ok: false, error: `unsupported json patch op ${op.op}` };
    }
  }
  return { ok: true, result: copy };
}

function deepMergePatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out = clone(target);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      delete out[k];
    } else if (
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof out[k] === "object" &&
      out[k] !== null &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMergePatch(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = clone(v);
    }
  }
  return out;
}

function applyDeploymentStrategicPatch(
  deploy: K8sDeployment,
  patch: Record<string, unknown>,
): K8sDeployment {
  const out = clone(deploy);
  const pSpec = (patch.spec as Record<string, unknown> | undefined) ?? {};
  const pTmpl = (pSpec.template as Record<string, unknown> | undefined) ?? {};
  const pTmplMeta = (pTmpl.metadata as Record<string, unknown> | undefined) ?? {};
  const pLabels = pTmplMeta.labels as Record<string, string> | undefined;
  if (pLabels) {
    out.spec.template.metadata.labels = { ...out.spec.template.metadata.labels, ...pLabels };
  }
  const pPodSpec = (pTmpl.spec as Record<string, unknown> | undefined) ?? {};
  if (pPodSpec.nodeSelector && typeof pPodSpec.nodeSelector === "object") {
    out.spec.template.spec.nodeSelector = {
      ...out.spec.template.spec.nodeSelector,
      ...(pPodSpec.nodeSelector as Record<string, string>),
    };
  }
  if (Array.isArray(pPodSpec.containers)) {
    for (const pc of pPodSpec.containers as Array<Record<string, unknown>>) {
      const existing = out.spec.template.spec.containers.find((c) => c.name === pc.name);
      if (!existing) continue;
      if (typeof pc.image === "string") existing.image = pc.image;
      if (Array.isArray(pc.env)) {
        const envList = existing.env ?? [];
        for (const pe of pc.env as Array<Record<string, unknown>>) {
          const idx = envList.findIndex((e) => e.name === pe.name);
          if (pe.$patch === "delete") {
            if (idx >= 0) envList.splice(idx, 1);
          } else {
            const cleaned: K8sContainerEnv = {
              name: String(pe.name),
            };
            if (pe.value !== undefined) cleaned.value = String(pe.value);
            if (pe.valueFrom !== undefined) {
              cleaned.valueFrom = clone(pe.valueFrom) as NonNullable<K8sContainerEnv["valueFrom"]>;
            }
            if (idx >= 0) envList[idx] = cleaned;
            else envList.push(cleaned);
          }
        }
        existing.env = envList;
      }
    }
  }
  if (Array.isArray(pPodSpec.volumes)) {
    const vols = out.spec.template.spec.volumes ?? [];
    for (const pv of pPodSpec.volumes as K8sVolume[]) {
      const idx = vols.findIndex((v) => v.name === pv.name);
      if (idx >= 0) vols[idx] = clone(pv);
      else vols.push(clone(pv));
    }
    out.spec.template.spec.volumes = vols;
  }
  const nextGen = (out.metadata.generation ?? 1) + 1;
  out.metadata.generation = nextGen;
  out.status.observedGeneration = nextGen;
  return out;
}

function matchesLabelSelector(
  labels: Record<string, string> | undefined,
  selector: string,
): boolean {
  if (!selector.trim()) return true;
  const map = labels ?? {};
  for (const clause of selector.split(",")) {
    const trimmed = clause.trim();
    if (!trimmed) continue;
    const neq = trimmed.indexOf("!=");
    if (neq >= 0) {
      const k = trimmed.slice(0, neq);
      const v = trimmed.slice(neq + 2);
      if (map[k] === v) return false;
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq >= 0) {
      const k = trimmed.slice(0, eq);
      const v = trimmed.slice(eq + 1);
      if (map[k] !== v) return false;
    }
  }
  return true;
}

function evalJsonPathExpr(obj: unknown, expr: string): string {
  // Handle conditions[?(@.type=="Ready")].status
  if (expr === '.status.conditions[?(@.type=="Ready")].status') {
    const conds = (obj as { status?: { conditions?: Array<{ type: string; status: string }> } })
      ?.status?.conditions;
    return conds?.find((c) => c.type === "Ready")?.status ?? "";
  }
  // Split dotted path respecting escaped dots `\.`
  const segments: string[] = [];
  let cur = "";
  const stripped = expr.startsWith(".") ? expr.slice(1) : expr;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (ch === "\\" && stripped[i + 1] === ".") {
      cur += ".";
      i++;
    } else if (ch === ".") {
      segments.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur) segments.push(cur);
  let val: unknown = obj;
  for (const seg of segments) {
    if (val === null || val === undefined || typeof val !== "object") return "";
    val = (val as Record<string, unknown>)[seg];
  }
  if (val === null || val === undefined) return "";
  return String(val);
}

function renderJsonPath(template: string, obj: unknown): string {
  // Strip leading `jsonpath=`
  const raw = template.startsWith("jsonpath=") ? template.slice("jsonpath=".length) : template;
  const rangeMatch = /^\{range \.items\[\*\]\}(.*)\{end\}$/.exec(raw);
  if (rangeMatch) {
    const body = rangeMatch[1]!;
    const items = (obj as { items?: unknown[] })?.items ?? [];
    return items.map((item) => renderJsonPathSingle(body, item)).join("");
  }
  return renderJsonPathSingle(raw, obj);
}

function renderJsonPathSingle(body: string, obj: unknown): string {
  let out = "";
  let i = 0;
  while (i < body.length) {
    if (body[i] === "{") {
      const end = body.indexOf("}", i);
      if (end === -1) break;
      const token = body.slice(i + 1, end);
      if (token === '"\\n"' || token === "'\\n'") {
        out += "\n";
      } else {
        out += evalJsonPathExpr(obj, token);
      }
      i = end + 1;
    } else {
      out += body[i];
      i++;
    }
  }
  return out;
}

class InMemoryK8sCluster {
  private rvCounter = 1;
  private uidCounter = 1;
  readonly stores: Record<ResourceStoreName, Map<string, K8sObject>> = {
    configmaps: new Map(),
    secrets: new Map(),
    services: new Map(),
    deployments: new Map(),
    replicasets: new Map(),
    hpas: new Map(),
    jobs: new Map(),
    roles: new Map(),
    poddisruptionbudgets: new Map(),
    healthcheckpolicies: new Map(),
    gcpbackendpolicies: new Map(),
    envoyextensionpolicies: new Map(),
  };

  /** Optional hook executed before any kubectl command (for fault injection / race scheduling). */
  beforeOp:
    | ((
        ctx: KubectlHookContext,
      ) => Promise<ExecCaptureResult | undefined> | ExecCaptureResult | undefined)
    | undefined = undefined;
  /** Optional observer invoked whenever a ConfigMap is created or replaced. */
  onConfigMapWrite: ((cm: K8sConfigMap) => void) | undefined = undefined;
  /** Optional observer invoked whenever a Secret or ConfigMap is deleted. */
  onResourceDelete:
    | ((kind: ResourceStoreName, namespace: string, name: string) => void)
    | undefined = undefined;
  /** Routing build IDs whose routing-service image is intentionally broken (for D2 rollout failures). */
  readonly unhealthyRoutingBuilds = new Set<string>();
  /** Trace of all mutating operations for debugging counterexamples. */
  readonly opLog: string[] = [];

  nextRv(): string {
    return String(this.rvCounter++);
  }

  nextUid(): string {
    return `uid-${this.uidCounter++}`;
  }

  key(namespace: string, name: string): string {
    return `${namespace}/${name}`;
  }

  put<T extends K8sObject>(store: ResourceStoreName, obj: T): T {
    const stored = clone(obj);
    stored.metadata.namespace = stored.metadata.namespace || "default";
    stored.metadata.uid = stored.metadata.uid || this.nextUid();
    stored.metadata.resourceVersion = this.nextRv();
    this.stores[store].set(this.key(stored.metadata.namespace, stored.metadata.name), stored);
    return stored;
  }

  get<T extends K8sObject>(
    store: ResourceStoreName,
    namespace: string,
    name: string,
  ): T | undefined {
    const obj = this.stores[store].get(this.key(namespace, name));
    return obj ? (clone(obj) as T) : undefined;
  }

  list<T extends K8sObject>(
    store: ResourceStoreName,
    namespace: string,
    labelSelector?: string,
  ): T[] {
    const items: T[] = [];
    for (const obj of this.stores[store].values()) {
      if (obj.metadata.namespace !== namespace) continue;
      if (labelSelector && !matchesLabelSelector(obj.metadata.labels, labelSelector)) continue;
      items.push(clone(obj) as T);
    }
    return items;
  }

  /** Dynamically synthesize Pods from live Deployments so pod labels/counts stay consistent. */
  synthesizePods(namespace: string, labelSelector?: string) {
    const pods: Array<{
      metadata: {
        name: string;
        uid: string;
        labels: Record<string, string>;
        deletionTimestamp?: string;
      };
      spec: { containers: K8sContainer[] };
      status: {
        phase: string;
        podIP: string;
        conditions: Array<{ type: string; status: string }>;
      };
      __unhealthy?: boolean;
    }> = [];
    for (const raw of this.stores.deployments.values()) {
      const deploy = raw as K8sDeployment;
      if (deploy.metadata.namespace !== namespace) continue;
      const labels = deploy.spec.template.metadata.labels;
      if (labelSelector && !matchesLabelSelector(labels, labelSelector)) continue;
      const count = Math.max(0, deploy.spec.replicas);
      for (let i = 0; i < count; i++) {
        pods.push({
          metadata: {
            name: `${deploy.metadata.name}-pod-${i}`,
            uid: `${deploy.metadata.uid}-pod-${i}`,
            labels: clone(labels),
          },
          spec: { containers: clone(deploy.spec.template.spec.containers) },
          status: {
            phase: "Running",
            podIP: `10.0.${(i % 250) + 1}.${(pods.length % 250) + 1}`,
            conditions: [{ type: "Ready", status: deploy.__unhealthy ? "False" : "True" }],
          },
          ...(deploy.__unhealthy !== undefined ? { __unhealthy: deploy.__unhealthy } : {}),
        });
      }
    }
    return pods;
  }

  /** Record a ReplicaSet revision for the routing Deployment so `readTrustedRoutingRevision` passes. */
  recordRoutingReplicaSet(deploy: K8sDeployment): void {
    const rsName = `${deploy.metadata.name}-rs-${deploy.metadata.generation ?? 1}`;
    const rs: K8sReplicaSet = {
      apiVersion: "apps/v1",
      kind: "ReplicaSet",
      metadata: {
        name: rsName,
        namespace: deploy.metadata.namespace,
        uid: this.nextUid(),
        resourceVersion: this.nextRv(),
        labels: {
          "app.kubernetes.io/name": deploy.metadata.labels?.["app.kubernetes.io/name"] ?? "",
          "app.kubernetes.io/component": "routing-service",
        },
        ownerReferences: [
          {
            apiVersion: "apps/v1",
            kind: "Deployment",
            name: deploy.metadata.name,
            uid: deploy.metadata.uid,
            controller: true,
          },
        ],
      },
      spec: { template: clone(deploy.spec.template) },
    };
    this.stores.replicasets.set(this.key(deploy.metadata.namespace, rsName), rs);
  }

  /** Seed a build's Deployments, HPAs, Secret, ConfigMaps, and optionally routing-service + active Services. */
  installBuild(opts: {
    releaseName: string;
    namespace: string;
    buildId: string;
    pools: string[];
    defaultPool: string;
    hasPortableOrigin: boolean;
    hasRoutingTier: boolean;
    replicasPerPool?: number;
    hpaMin?: number;
    hpaMax?: number;
    unhealthyPools?: string[];
    unhealthyRouting?: boolean;
    createActiveServicesPointingTo?: string | undefined;
    registry?: string;
    routingDigest?: string;
    /** Retain live routing manifest snapshot for previous build before Helm overwrites stable CM. */
    retainRoutingSnapshotFor?: string;
  }): void {
    const {
      releaseName,
      namespace,
      buildId,
      pools,
      defaultPool,
      hasPortableOrigin,
      hasRoutingTier,
      replicasPerPool = 2,
      hpaMin = 1,
      hpaMax = 5,
      unhealthyPools = [],
      unhealthyRouting = false,
      createActiveServicesPointingTo,
      registry = "us-central1-docker.pkg.dev/proj/nextjs",
      routingDigest = `sha256:${buildId
        .replace(/[^0-9a-f]/gi, "a")
        .padEnd(64, "0")
        .slice(0, 64)}`,
      retainRoutingSnapshotFor,
    } = opts;
    const safeBuildId = sanitizeK8sName(buildId);
    const unhealthySet = new Set(unhealthyPools);

    // 1. Per-build internal dispatch Secret (N87)
    const secName = internalSecretName(releaseName, buildId);
    this.put<K8sSecret>("secrets", {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: secName,
        namespace,
        uid: this.nextUid(),
        resourceVersion: "",
        labels: {
          "app.kubernetes.io/name": releaseName,
          "app.kubernetes.io/component": INTERNAL_SECRET_COMPONENT,
          [ADAPTER_RELEASE_LABEL]: releaseName,
        },
        annotations: { "helm.sh/resource-policy": "keep" },
      },
      data: {
        [INTERNAL_SECRET_KEY]: Buffer.from(`secret-for-${buildId}`).toString("base64"),
      },
    });

    // 2. Per-build emit-metadata ConfigMap
    const emitMetaName = emitMetadataConfigMapName(releaseName, buildId);
    this.put<K8sConfigMap>("configmaps", {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: emitMetaName,
        namespace,
        uid: this.nextUid(),
        resourceVersion: "",
        labels: {
          "app.kubernetes.io/name": releaseName,
          "app.kubernetes.io/component": EMIT_METADATA_COMPONENT,
          [ADAPTER_RELEASE_LABEL]: releaseName,
        },
        annotations: { "helm.sh/resource-policy": "keep" },
      },
      data: { "emit-metadata.json": JSON.stringify({ buildId }) },
    });

    // 3. Per-pool Deployments, versioned Services, and HPAs
    for (const pool of pools) {
      const { deployment, hpa } = poolResourceNames(releaseName, pool, buildId);
      const isUnhealthy = unhealthySet.has(pool);
      const labels = {
        [ADAPTER_RELEASE_LABEL]: releaseName,
        "app.kubernetes.io/name": releaseName,
        "app.kubernetes.io/component": pool,
        "app.kubernetes.io/version": safeBuildId,
      };
      this.put<K8sDeployment>("deployments", {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: {
          name: deployment,
          namespace,
          uid: this.nextUid(),
          resourceVersion: "",
          generation: 1,
          labels,
        },
        spec: {
          replicas: replicasPerPool,
          template: {
            metadata: { labels },
            spec: {
              containers: [
                {
                  name: "pool-server",
                  image: `${registry}/pool-${pool}@${routingDigest}`,
                  env: [
                    { name: "RELEASE_NAME", value: releaseName },
                    { name: "POOL_NAME", value: pool },
                    { name: "NEXT_BUILD_ID", value: buildId },
                    {
                      name: "INTERNAL_HEADER_SECRET",
                      valueFrom: { secretKeyRef: { name: secName, key: INTERNAL_SECRET_KEY } },
                    },
                  ],
                },
              ],
            },
          },
        },
        status: {
          observedGeneration: 1,
          replicas: replicasPerPool,
          updatedReplicas: replicasPerPool,
          readyReplicas: isUnhealthy ? 0 : replicasPerPool,
          availableReplicas: isUnhealthy ? 0 : replicasPerPool,
        },
        __unhealthy: isUnhealthy,
      });

      this.put<K8sService>("services", {
        apiVersion: "v1",
        kind: "Service",
        metadata: {
          name: deployment,
          namespace,
          uid: this.nextUid(),
          resourceVersion: "",
          labels,
        },
        spec: {
          selector: {
            "app.kubernetes.io/name": releaseName,
            "app.kubernetes.io/component": pool,
            "app.kubernetes.io/version": safeBuildId,
          },
        },
      });

      this.put<K8sHpa>("hpas", {
        apiVersion: "autoscaling/v2",
        kind: "HorizontalPodAutoscaler",
        metadata: {
          name: hpa,
          namespace,
          uid: this.nextUid(),
          resourceVersion: "",
          labels,
          annotations: {},
        },
        spec: {
          scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: deployment },
          minReplicas: hpaMin,
          maxReplicas: hpaMax,
          targetCPUUtilizationPercentage: 80,
        },
        status: { desiredReplicas: replicasPerPool },
      });

      // Active stable Service (only created if absent or explicitly requested)
      const activeSvcName = sanitizeK8sName(`${releaseName}-${pool}`);
      const existingSvc = this.get<K8sService>("services", namespace, activeSvcName);
      if (!existingSvc || createActiveServicesPointingTo) {
        const targetVersion = sanitizeK8sName(createActiveServicesPointingTo ?? buildId);
        this.put<K8sService>("services", {
          apiVersion: "v1",
          kind: "Service",
          metadata: {
            name: activeSvcName,
            namespace,
            uid: existingSvc?.metadata.uid ?? this.nextUid(),
            resourceVersion: "",
            labels: {
              "app.kubernetes.io/name": releaseName,
              "app.kubernetes.io/component": pool,
              [ADAPTER_RELEASE_LABEL]: releaseName,
            },
            annotations: {
              "meta.helm.sh/release-name": releaseName,
              "meta.helm.sh/release-namespace": namespace,
            },
          },
          spec: {
            selector: {
              "app.kubernetes.io/name": releaseName,
              "app.kubernetes.io/component": pool,
              "app.kubernetes.io/version": targetVersion,
            },
          },
        });
      }
    }

    if (hasPortableOrigin) {
      const originSvcName = sanitizeK8sName(`${releaseName}-origin`);
      const existingOrigin = this.get<K8sService>("services", namespace, originSvcName);
      if (!existingOrigin || createActiveServicesPointingTo) {
        const targetVersion = sanitizeK8sName(createActiveServicesPointingTo ?? buildId);
        this.put<K8sService>("services", {
          apiVersion: "v1",
          kind: "Service",
          metadata: {
            name: originSvcName,
            namespace,
            uid: existingOrigin?.metadata.uid ?? this.nextUid(),
            resourceVersion: "",
            labels: {
              "app.kubernetes.io/name": releaseName,
              "app.kubernetes.io/component": "origin",
              [ADAPTER_RELEASE_LABEL]: releaseName,
            },
            annotations: {
              "meta.helm.sh/release-name": releaseName,
              "meta.helm.sh/release-namespace": namespace,
            },
          },
          spec: {
            selector: {
              "app.kubernetes.io/name": releaseName,
              "app.kubernetes.io/component": defaultPool,
              "app.kubernetes.io/version": targetVersion,
            },
          },
        });
      }
    }

    // 4. Routing tier (stable Deployment + stable manifest CM + per-build snapshot CM + ReplicaSet history)
    if (hasRoutingTier) {
      if (retainRoutingSnapshotFor) {
        const prevSnapName = routingManifestSnapshotName(releaseName, retainRoutingSnapshotFor);
        if (!this.get("configmaps", namespace, prevSnapName)) {
          this.put<K8sConfigMap>("configmaps", {
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: {
              name: prevSnapName,
              namespace,
              uid: this.nextUid(),
              resourceVersion: "",
              labels: {
                "app.kubernetes.io/name": releaseName,
                "app.kubernetes.io/managed-by": "adapter-k8s",
                "app.kubernetes.io/component": ROUTING_MANIFEST_SNAPSHOT_COMPONENT,
              },
              annotations: {
                "helm.sh/resource-policy": "keep",
                "adapter-k8s/build-id": retainRoutingSnapshotFor,
              },
            },
            data: { "manifest.json": JSON.stringify({ buildId: retainRoutingSnapshotFor }) },
          });
        }
      }

      const stableManifestName = sanitizeK8sName(`${releaseName}-routing-manifest`);
      this.put<K8sConfigMap>("configmaps", {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: {
          name: stableManifestName,
          namespace,
          uid: this.nextUid(),
          resourceVersion: "",
          labels: { "app.kubernetes.io/name": releaseName },
        },
        data: { "manifest.json": JSON.stringify({ buildId }) },
      });

      const snapName = routingManifestSnapshotName(releaseName, buildId);
      this.put<K8sConfigMap>("configmaps", {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: {
          name: snapName,
          namespace,
          uid: this.nextUid(),
          resourceVersion: "",
          labels: {
            "app.kubernetes.io/name": releaseName,
            "app.kubernetes.io/managed-by": "adapter-k8s",
            "app.kubernetes.io/component": ROUTING_MANIFEST_SNAPSHOT_COMPONENT,
          },
          annotations: {
            "helm.sh/resource-policy": "keep",
            "adapter-k8s/build-id": buildId,
          },
        },
        data: { "manifest.json": JSON.stringify({ buildId }) },
      });

      if (unhealthyRouting) this.unhealthyRoutingBuilds.add(buildId);
      const routingDeployName = routingServiceDeploymentName(releaseName);
      const prevRouting = this.get<K8sDeployment>("deployments", namespace, routingDeployName);
      const nextGen = (prevRouting?.metadata.generation ?? 0) + 1;
      const routingDeploy = this.put<K8sDeployment>("deployments", {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: {
          name: routingDeployName,
          namespace,
          uid: prevRouting?.metadata.uid ?? this.nextUid(),
          resourceVersion: "",
          generation: nextGen,
          labels: {
            "app.kubernetes.io/name": releaseName,
            "app.kubernetes.io/component": "routing-service",
            "app.kubernetes.io/version": safeBuildId,
          },
        },
        spec: {
          replicas: 2,
          template: {
            metadata: {
              labels: {
                "app.kubernetes.io/name": releaseName,
                "app.kubernetes.io/component": "routing-service",
                "app.kubernetes.io/version": safeBuildId,
              },
            },
            spec: {
              nodeSelector: { "kubernetes.io/arch": "amd64" },
              containers: [
                {
                  name: "routing-service",
                  image: `${registry}/routing-service@${routingDigest}`,
                  env: [
                    { name: "NEXT_BUILD_ID", value: buildId },
                    {
                      name: "INTERNAL_HEADER_SECRET",
                      valueFrom: { secretKeyRef: { name: secName, key: INTERNAL_SECRET_KEY } },
                    },
                  ],
                },
              ],
              volumes: [
                { name: ROUTING_MANIFEST_VOLUME_NAME, configMap: { name: stableManifestName } },
              ],
            },
          },
        },
        status: {
          observedGeneration: nextGen,
          replicas: 2,
          updatedReplicas: 2,
          readyReplicas: unhealthyRouting ? 0 : 2,
          availableReplicas: unhealthyRouting ? 0 : 2,
        },
        __unhealthy: unhealthyRouting,
      });
      this.recordRoutingReplicaSet(routingDeploy);
    }
  }

  /** Execute a mocked kubectl command against this in-memory cluster. */
  async runKubectl(args: string[], stdin?: string): Promise<ExecCaptureResult> {
    const verb = args[0] ?? "";
    if (this.beforeOp) {
      const override = await this.beforeOp({
        verb,
        args,
        ...(stdin !== undefined ? { stdin } : {}),
      });
      if (override) return override;
    }

    const nsIdx = args.indexOf("-n");
    const argNamespace = nsIdx >= 0 ? args[nsIdx + 1]! : "default";
    const ignoreNotFound = args.includes("--ignore-not-found");

    if (verb === "get") {
      const kindRaw = args[1] ?? "";
      const kind = normalizeKind(kindRaw);
      if (!kind) return { exitCode: 1, stdout: "", stderr: `unknown resource type ${kindRaw}` };

      const maybeName = args[2] && !args[2].startsWith("-") ? args[2] : undefined;
      const lIdx = args.indexOf("-l");
      const labelSelector = lIdx >= 0 ? args[lIdx + 1] : undefined;
      const oIdx = args.indexOf("-o");
      const outputFmt = oIdx >= 0 ? args[oIdx + 1]! : "json";

      if (kind === "pods") {
        const pods = this.synthesizePods(argNamespace, labelSelector);
        const listObj = { apiVersion: "v1", kind: "PodList", items: pods };
        if (outputFmt === "json")
          return { exitCode: 0, stdout: JSON.stringify(listObj), stderr: "" };
        if (outputFmt.startsWith("jsonpath=")) {
          return { exitCode: 0, stdout: renderJsonPath(outputFmt, listObj), stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: pods.map((p) => `pod/${p.metadata.name}`).join("\n"),
          stderr: "",
        };
      }

      if (maybeName) {
        const obj = this.get(kind, argNamespace, maybeName);
        if (!obj) {
          if (ignoreNotFound) return { exitCode: 0, stdout: "", stderr: "" };
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Error from server (NotFound): ${kind} "${maybeName}" not found`,
          };
        }
        if (outputFmt === "json") return { exitCode: 0, stdout: JSON.stringify(obj), stderr: "" };
        if (outputFmt === "name") {
          return {
            exitCode: 0,
            stdout: `${singularKind(kind)}/${obj.metadata.name}\n`,
            stderr: "",
          };
        }
        if (outputFmt.startsWith("jsonpath=")) {
          return { exitCode: 0, stdout: renderJsonPath(outputFmt, obj), stderr: "" };
        }
        return { exitCode: 0, stdout: JSON.stringify(obj), stderr: "" };
      }

      const items = this.list(kind, argNamespace, labelSelector);
      const listObj = { apiVersion: "v1", kind: "List", items };
      if (outputFmt === "json") return { exitCode: 0, stdout: JSON.stringify(listObj), stderr: "" };
      if (outputFmt === "name") {
        return {
          exitCode: 0,
          stdout: items.map((i) => `${singularKind(kind)}/${i.metadata.name}`).join("\n"),
          stderr: "",
        };
      }
      if (outputFmt.startsWith("jsonpath=")) {
        return { exitCode: 0, stdout: renderJsonPath(outputFmt, listObj), stderr: "" };
      }
      return { exitCode: 0, stdout: JSON.stringify(listObj), stderr: "" };
    }

    if (verb === "create" || verb === "replace" || verb === "apply") {
      if (!stdin) return { exitCode: 1, stdout: "", stderr: `missing stdin for kubectl ${verb}` };
      let obj: K8sObject;
      try {
        obj = JSON.parse(stdin) as K8sObject;
      } catch (e) {
        return { exitCode: 1, stdout: "", stderr: `invalid json: ${String(e)}` };
      }
      const store = normalizeKind(obj.kind ?? "");
      if (!store || store === "pods") {
        return { exitCode: 1, stdout: "", stderr: `unsupported kind ${obj.kind}` };
      }
      const namespace = nsIdx >= 0 ? argNamespace : obj.metadata.namespace || "default";
      obj.metadata.namespace = namespace;
      const existing = this.get(store, namespace, obj.metadata.name);

      if (verb === "create") {
        if (existing) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Error from server (AlreadyExists): ${store} "${obj.metadata.name}" already exists`,
          };
        }
        const saved = this.put(store, obj);
        this.opLog.push(
          `create ${store}/${saved.metadata.name} rv=${saved.metadata.resourceVersion}`,
        );
        if (store === "configmaps") this.onConfigMapWrite?.(saved as K8sConfigMap);
        return {
          exitCode: 0,
          stdout: `${singularKind(store)}/${saved.metadata.name} created\n`,
          stderr: "",
        };
      }

      if (verb === "replace") {
        if (!existing) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Error from server (NotFound): ${store} "${obj.metadata.name}" not found`,
          };
        }
        if (
          obj.metadata.resourceVersion &&
          obj.metadata.resourceVersion !== existing.metadata.resourceVersion
        ) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Operation cannot be fulfilled on ${store} "${obj.metadata.name}": the object has been modified`,
          };
        }
        obj.metadata.uid = existing.metadata.uid;
        const saved = this.put(store, obj);
        this.opLog.push(
          `replace ${store}/${saved.metadata.name} rv=${saved.metadata.resourceVersion}`,
        );
        if (store === "configmaps") this.onConfigMapWrite?.(saved as K8sConfigMap);
        return {
          exitCode: 0,
          stdout: `${singularKind(store)}/${saved.metadata.name} replaced\n`,
          stderr: "",
        };
      }

      // apply
      if (existing) obj.metadata.uid = existing.metadata.uid;
      const saved = this.put(store, obj);
      this.opLog.push(`apply ${store}/${saved.metadata.name} rv=${saved.metadata.resourceVersion}`);
      if (store === "configmaps") this.onConfigMapWrite?.(saved as K8sConfigMap);
      return {
        exitCode: 0,
        stdout: `${singularKind(store)}/${saved.metadata.name} configured\n`,
        stderr: "",
      };
    }

    if (verb === "patch") {
      const store = normalizeKind(args[1] ?? "");
      const name = args[2] ?? "";
      if (!store || store === "pods") {
        return { exitCode: 1, stdout: "", stderr: `unsupported patch kind ${args[1]}` };
      }
      const existing = this.get(store, argNamespace, name);
      if (!existing) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Error from server (NotFound): ${store} "${name}" not found`,
        };
      }
      const typeArg = args.find((a) => a.startsWith("--type=")) ?? "--type=strategic";
      const patchType = typeArg.slice("--type=".length);
      const pIdx = args.indexOf("-p");
      const rawPatch = pIdx >= 0 ? args[pIdx + 1]! : "";
      let parsedPatch: unknown;
      try {
        parsedPatch = JSON.parse(rawPatch);
      } catch (e) {
        return { exitCode: 1, stdout: "", stderr: `invalid patch JSON: ${String(e)}` };
      }

      if (patchType === "json") {
        const applied = applyJsonPatch(
          existing as unknown as Record<string, unknown>,
          parsedPatch as Array<{ op: string; path: string; value?: unknown }>,
        );
        if (!applied.ok || !applied.result) {
          return { exitCode: 1, stdout: "", stderr: applied.error ?? "json patch failed" };
        }
        const saved = this.put(store, applied.result as unknown as K8sObject);
        this.opLog.push(`patch(json) ${store}/${name} rv=${saved.metadata.resourceVersion}`);
        return { exitCode: 0, stdout: `${singularKind(store)}/${name} patched\n`, stderr: "" };
      }

      if (patchType === "merge") {
        const patchObj = parsedPatch as Record<string, unknown>;
        const patchRv = (patchObj.metadata as Record<string, unknown> | undefined)?.resourceVersion;
        if (typeof patchRv === "string" && patchRv !== existing.metadata.resourceVersion) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Operation cannot be fulfilled on ${store} "${name}": the object has been modified`,
          };
        }
        const merged = deepMergePatch(existing as unknown as Record<string, unknown>, patchObj);
        const saved = this.put(store, merged as unknown as K8sObject);
        this.opLog.push(`patch(merge) ${store}/${name} rv=${saved.metadata.resourceVersion}`);
        if (args.includes("jsonpath={.metadata.deletionTimestamp}"))
          return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: `${singularKind(store)}/${name} patched\n`, stderr: "" };
      }

      if (patchType === "strategic" && store === "deployments") {
        const updated = applyDeploymentStrategicPatch(
          existing as K8sDeployment,
          parsedPatch as Record<string, unknown>,
        );
        if (updated.metadata.labels?.["app.kubernetes.io/component"] === "routing-service") {
          const nextBuild = updated.spec.template.spec.containers
            .find((c) => c.name === "routing-service")
            ?.env?.find((e) => e.name === "NEXT_BUILD_ID")?.value;
          const isUnhealthy = nextBuild ? this.unhealthyRoutingBuilds.has(nextBuild) : false;
          updated.__unhealthy = isUnhealthy;
          updated.status.readyReplicas = isUnhealthy ? 0 : updated.spec.replicas;
          updated.status.availableReplicas = isUnhealthy ? 0 : updated.spec.replicas;
        }
        const saved = this.put<K8sDeployment>("deployments", updated);
        if (saved.metadata.labels?.["app.kubernetes.io/component"] === "routing-service") {
          this.recordRoutingReplicaSet(saved);
        }
        this.opLog.push(`patch(strategic) deployment/${name} rv=${saved.metadata.resourceVersion}`);
        return { exitCode: 0, stdout: `deployment.apps/${name} patched\n`, stderr: "" };
      }

      const merged = deepMergePatch(
        existing as unknown as Record<string, unknown>,
        parsedPatch as Record<string, unknown>,
      );
      const saved = this.put(store, merged as unknown as K8sObject);
      this.opLog.push(`patch(${patchType}) ${store}/${name} rv=${saved.metadata.resourceVersion}`);
      return { exitCode: 0, stdout: `${singularKind(store)}/${name} patched\n`, stderr: "" };
    }

    if (verb === "scale") {
      const target = args[1] ?? "";
      const [, name] = target.split("/");
      const repArg = args.find((a) => a.startsWith("--replicas=")) ?? "--replicas=0";
      const replicas = Number(repArg.slice("--replicas=".length));
      if (!name || !Number.isInteger(replicas) || replicas < 0) {
        return { exitCode: 1, stdout: "", stderr: `invalid scale args: ${args.join(" ")}` };
      }
      const existing = this.get<K8sDeployment>("deployments", argNamespace, name);
      if (!existing) {
        return { exitCode: 1, stdout: "", stderr: `deployment "${name}" not found` };
      }
      const rvArg = args.find((a) => a.startsWith("--resource-version="));
      if (rvArg) {
        const expectedRv = rvArg.slice("--resource-version=".length);
        if (existing.metadata.resourceVersion !== expectedRv) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Error from server (Conflict): resourceVersion mismatch (${expectedRv} vs ${existing.metadata.resourceVersion})`,
          };
        }
      }
      existing.spec.replicas = replicas;
      existing.status.replicas = replicas;
      existing.status.updatedReplicas = replicas;
      existing.status.readyReplicas = existing.__unhealthy ? 0 : replicas;
      existing.status.availableReplicas = existing.__unhealthy ? 0 : replicas;
      this.put("deployments", existing);
      this.opLog.push(`scale deployment/${name} replicas=${replicas}`);
      return { exitCode: 0, stdout: `deployment.apps/${name} scaled\n`, stderr: "" };
    }

    if (verb === "autoscale") {
      const deployName = args[2] ?? "";
      const nameArg =
        args.find((a) => a.startsWith("--name="))?.slice("--name=".length) ?? deployName;
      const min = Number(args.find((a) => a.startsWith("--min="))?.slice("--min=".length) ?? "1");
      const max = Number(args.find((a) => a.startsWith("--max="))?.slice("--max=".length) ?? "3");
      const cpuRaw = args.find((a) => a.startsWith("--cpu="))?.slice("--cpu=".length) ?? "80%";
      const cpu = Number(cpuRaw.replace(/%$/, ""));
      const deploy = this.get<K8sDeployment>("deployments", argNamespace, deployName);
      if (!deploy)
        return { exitCode: 1, stdout: "", stderr: `deployment "${deployName}" not found` };
      this.put<K8sHpa>("hpas", {
        apiVersion: "autoscaling/v2",
        kind: "HorizontalPodAutoscaler",
        metadata: {
          name: nameArg,
          namespace: argNamespace,
          uid: this.nextUid(),
          resourceVersion: "",
          labels: clone(deploy.metadata.labels ?? {}),
          annotations: {},
        },
        spec: {
          scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: deployName },
          minReplicas: min,
          maxReplicas: max,
          targetCPUUtilizationPercentage: cpu,
        },
        status: { desiredReplicas: Math.max(min, deploy.spec.replicas) },
      });
      this.opLog.push(`autoscale hpa/${nameArg} min=${min} max=${max}`);
      return {
        exitCode: 0,
        stdout: `horizontalpodautoscaler.autoscaling/${nameArg} autoscaled\n`,
        stderr: "",
      };
    }

    if (verb === "delete" && args[1] === "--raw") {
      const match =
        /^\/api(?:s\/(?:autoscaling\/v2|apps\/v1|networking.gke.io\/v1)|\/v1)\/namespaces\/([^/]+)\/(horizontalpodautoscalers|deployments|services|healthcheckpolicies)\/([^/]+)$/.exec(
          args[2] ?? "",
        );
      if (!match || !stdin || args[3] !== "-f" || args[4] !== "-")
        throw new Error("Unsupported raw DELETE");
      const [, namespace, resource, name] = match;
      const store =
        resource === "deployments"
          ? "deployments"
          : resource === "services"
            ? "services"
            : resource === "healthcheckpolicies"
              ? "healthcheckpolicies"
              : "hpas";
      const existing = this.get(store, namespace!, name!);
      if (!existing) return { exitCode: 1, stdout: "", stderr: "NotFound" };
      const { preconditions } = JSON.parse(stdin);
      if (
        preconditions.uid !== existing.metadata.uid ||
        preconditions.resourceVersion !== existing.metadata.resourceVersion
      )
        return { exitCode: 1, stdout: "", stderr: "Conflict" };
      this.stores[store].delete(this.key(namespace!, name!));
      this.opLog.push(`delete ${store}/${name}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    if (verb === "delete") {
      const store = normalizeKind(args[1] ?? "");
      const name = args[2] ?? "";
      if (!store || store === "pods") {
        return { exitCode: 1, stdout: "", stderr: `unsupported delete kind ${args[1]}` };
      }
      const k = this.key(argNamespace, name);
      if (!this.stores[store].has(k)) {
        if (ignoreNotFound) return { exitCode: 0, stdout: "", stderr: "" };
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Error from server (NotFound): ${store} "${name}" not found`,
        };
      }
      this.stores[store].delete(k);
      this.opLog.push(`delete ${store}/${name}`);
      this.onResourceDelete?.(store, argNamespace, name);
      return { exitCode: 0, stdout: `${singularKind(store)} "${name}" deleted\n`, stderr: "" };
    }

    if (verb === "rollout") {
      const target = args[2] ?? "";
      const [, name] = target.split("/");
      const deploy = name ? this.get<K8sDeployment>("deployments", argNamespace, name) : undefined;
      if (!deploy) return { exitCode: 1, stdout: "", stderr: `deployment "${name}" not found` };
      if (deploy.__unhealthy) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `deployment "${name}" exceeded its progress deadline`,
        };
      }
      return { exitCode: 0, stdout: `deployment "${name}" successfully rolled out\n`, stderr: "" };
    }

    if (verb === "annotate" || verb === "label") {
      const store = normalizeKind(args[1] ?? "");
      const name = args[2] ?? "";
      if (!store || store === "pods")
        return { exitCode: 1, stdout: "", stderr: `unsupported ${verb} kind` };
      const existing = this.get(store, argNamespace, name);
      if (!existing) return { exitCode: 1, stdout: "", stderr: `${store} "${name}" not found` };
      const targetMap =
        verb === "annotate"
          ? (existing.metadata.annotations = existing.metadata.annotations ?? {})
          : (existing.metadata.labels = existing.metadata.labels ?? {});
      for (const a of args.slice(3)) {
        if (a.startsWith("-") || a === argNamespace) continue;
        const eq = a.indexOf("=");
        if (eq > 0) targetMap[a.slice(0, eq)] = a.slice(eq + 1);
      }
      this.put(store, existing);
      return { exitCode: 0, stdout: `${singularKind(store)}/${name} ${verb}d\n`, stderr: "" };
    }

    if (verb === "exec") {
      const podName = args[1] ?? "";
      const pods = this.synthesizePods(argNamespace);
      const pod = pods.find((p) => p.metadata.name === podName);
      if (!pod || pod.__unhealthy) {
        return { exitCode: 1, stdout: "", stderr: `pod ${podName} unhealthy or missing` };
      }
      return { exitCode: 0, stdout: "200 ok\n", stderr: "" };
    }

    return { exitCode: 1, stdout: "", stderr: `unhandled kubectl command: ${args.join(" ")}` };
  }

  /** Bind Vitest exec mocks to this in-memory cluster instance. */
  wireMocks(): void {
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => this.runKubectl(args));
    vi.mocked(execCaptureStdin).mockImplementation(async (_cmd, args, stdin) =>
      this.runKubectl(args, stdin),
    );
    vi.mocked(execOrThrow).mockImplementation(async (_cmd, args) => {
      const res = await this.runKubectl(args);
      if (res.exitCode !== 0) {
        throw new Error(`kubectl ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr}`);
      }
    });
  }

  /** Return all active (stable) Services for the release: `<release>-<pool>` and optional `<release>-origin`. */
  getActiveServices(
    releaseName: string,
    namespace: string,
    pools: string[],
    hasPortableOrigin: boolean,
  ): K8sService[] {
    const names = [
      ...pools.map((p) => sanitizeK8sName(`${releaseName}-${p}`)),
      ...(hasPortableOrigin ? [sanitizeK8sName(`${releaseName}-origin`)] : []),
    ];
    const out: K8sService[] = [];
    for (const n of names) {
      const svc = this.get<K8sService>("services", namespace, n);
      if (svc) out.push(svc);
    }
    return out;
  }

  /** Read the cluster's committed AdapterState directly from the state ConfigMap (if present). */
  getCommittedState(
    releaseName: string,
    namespace: string,
  ): {
    state: AdapterState;
    committedBuild: string | undefined;
    resourceVersion: string;
  } | null {
    const cm = this.get<K8sConfigMap>("configmaps", namespace, `${releaseName}-adapter-state`);
    if (!cm?.data?.["state.json"]) return null;
    return {
      state: JSON.parse(cm.data["state.json"]) as AdapterState,
      committedBuild: cm.data["committed-build"],
      resourceVersion: cm.metadata.resourceVersion,
    };
  }

  /**
   * Assert core cluster safety invariants:
   * 1. Every active Service's selector matches an existing Deployment's pod template labels with replicas > 0.
   * 2. No split traffic: all active Services select the same `app.kubernetes.io/version`.
   * 3. Every live or retained Deployment's referenced Secrets and ConfigMaps still exist in the cluster.
   * 4. No HPA retains a stale `adapter-k8s.io/warm-floor` annotation after an operation settles.
   */
  assertClusterInvariants(opts: {
    releaseName: string;
    namespace: string;
    activePools: string[];
    hasPortableOrigin: boolean;
    allowUncommittedSwitch?: boolean;
    checkHpasClean?: boolean;
  }): void {
    const {
      releaseName,
      namespace,
      activePools,
      hasPortableOrigin,
      allowUncommittedSwitch = false,
      checkHpasClean = true,
    } = opts;
    const activeServices = this.getActiveServices(
      releaseName,
      namespace,
      activePools,
      hasPortableOrigin,
    );
    expect(activeServices.length).toBeGreaterThan(0);

    const deployments = this.list<K8sDeployment>("deployments", namespace);
    const versions = new Set<string>();

    // Invariant 1: Every active Service selector matches an existing live Deployment's pod labels.
    for (const svc of activeServices) {
      const sel = svc.spec.selector;
      const version = sel["app.kubernetes.io/version"];
      expect(typeof version).toBe("string");
      versions.add(version!);
      const matchingDeploy = deployments.find((d) => {
        const podLabels = d.spec.template.metadata.labels;
        return Object.entries(sel).every(([k, v]) => podLabels[k] === v);
      });
      expect(
        matchingDeploy,
        `Active Service ${svc.metadata.name} selector ${JSON.stringify(sel)} must match an existing Deployment's pod labels`,
      ).toBeDefined();
      expect(
        matchingDeploy!.spec.replicas,
        `Deployment ${matchingDeploy!.metadata.name} backing active Service ${svc.metadata.name} must have replicas > 0`,
      ).toBeGreaterThan(0);
    }

    // Invariant 2: No split traffic across builds.
    expect(
      versions.size,
      `Active Services must not split traffic across multiple builds (found: ${[...versions].join(", ")})`,
    ).toBe(1);

    // Invariant 3: Committed state agrees with live selectors (when not in an intentional crash-before-commit state).
    const committed = this.getCommittedState(releaseName, namespace);
    if (committed) {
      expect(committed.committedBuild).toBe(committed.state.buildId);
      if (!allowUncommittedSwitch) {
        const [servingVersion] = [...versions];
        expect(servingVersion).toBe(sanitizeK8sName(committed.state.buildId));
      }
    }

    // Invariant 4: Every surviving Deployment's Secret and ConfigMap references exist (GC referential integrity).
    for (const deploy of deployments) {
      for (const c of deploy.spec.template.spec.containers) {
        for (const e of c.env ?? []) {
          const secName = e.valueFrom?.secretKeyRef?.name;
          if (secName) {
            expect(
              this.get("secrets", namespace, secName),
              `Secret "${secName}" referenced by Deployment "${deploy.metadata.name}" was deleted`,
            ).toBeDefined();
          }
        }
      }
      for (const v of deploy.spec.template.spec.volumes ?? []) {
        const cmName = v.configMap?.name;
        if (cmName) {
          expect(
            this.get("configmaps", namespace, cmName),
            `ConfigMap "${cmName}" mounted by Deployment "${deploy.metadata.name}" was deleted`,
          ).toBeDefined();
        }
      }
    }

    // Invariant 5: Warmed HPA bounds are restored after settled operations.
    if (checkHpasClean) {
      for (const hpa of this.list<K8sHpa>("hpas", namespace)) {
        expect(
          hpa.metadata.annotations?.["adapter-k8s.io/warm-floor"],
          `HPA "${hpa.metadata.name}" leaked temporary warm-floor annotation`,
        ).toBeUndefined();
      }
    }
  }
}

// =============================================================================
// Shared Arbitraries & Test Fixtures
// =============================================================================

const RELEASE = "rel";
const NS = "apps";
const REGISTRY = "us-central1-docker.pkg.dev/proj/nextjs";

/** Valid build IDs including digit-prefixed IDs that exercise sanitizeK8sName's `b-` prefix. */
const buildIdArb = fc
  .tuple(fc.constantFrom("b", "0", "2026", "v1", "9f", "rc"), fc.stringMatching(/^[a-z0-9]{3,8}$/))
  .map(([prefix, tail]) => `${prefix}-${tail}`);

const hex64Arb = fc.stringMatching(/^[0-9a-f]{64}$/);
const digestArb = hex64Arb.map((h) => `sha256:${h}`);

const poolSetArb: fc.Arbitrary<string[]> = fc
  .constantFrom<readonly string[]>(["ssr"], ["ssr", "api"], ["ssr", "api", "static"])
  .map((p) => [...p]);

function makeCutoverDeps(
  cluster: InMemoryK8sCluster,
  opts: {
    releaseName: string;
    namespace: string;
    buildId: string;
    previousBuildId: string | null;
    state: AdapterState | null;
    onTrafficSwitched?: () => void;
  },
): CutoverDeps {
  const recovery = createEdgeRecovery({
    releaseName: opts.releaseName,
    namespace: opts.namespace,
    buildId: opts.buildId,
    previousBuildId: opts.previousBuildId,
    registry: REGISTRY,
    targetImageDigest: opts.previousBuildId
      ? opts.state?.routingImageDigests?.[opts.previousBuildId]
      : undefined,
    targetPlatform: opts.previousBuildId
      ? opts.state?.targetPlatforms?.[opts.previousBuildId]
      : undefined,
    revertRoutingService: revertRoutingServiceToBuild,
  });
  recovery.markHelmMutationAttempted();
  void cluster;
  return {
    restoreEdgeToPreviousBuild: () => recovery.restoreEdgeToPreviousBuild(),
    edgeStatusLines: (r) => recovery.edgeStatusLines(r),
    ...(opts.onTrafficSwitched ? { onTrafficSwitched: opts.onTrafficSwitched } : {}),
  };
}

function makePoolDeploys(releaseName: string, pools: string[], buildId: string): PoolDeploy[] {
  return pools.map((pool) => {
    const names = poolResourceNames(releaseName, pool, buildId);
    return { pool, name: names.deployment, hpa: names.hpa };
  });
}

// Suppress verbose console output during high-iteration property runs.
let logSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errSpy.mockRestore();
});

// =============================================================================
// 1. State Serialization / Deserialization / ConfigMap CAS Properties
// =============================================================================

describe("state persistence & ConfigMap CAS properties (src/cli/state.ts)", () => {
  const scalingEntryArb = fc
    .tuple(
      fc.integer({ min: 1, max: 10 }),
      fc.integer({ min: 0, max: 20 }),
      fc.integer({ min: 10, max: 95 }),
    )
    .map(([min, extra, targetCPU]) => ({ min, max: min + extra, targetCPU }));

  const validStateWriteArb = fc
    .record({
      buildId: buildIdArb,
      previousBuildId: fc.option(buildIdArb, { nil: null }),
      pools: poolSetArb,
      hasPrevPools: fc.boolean(),
      routingDigest: fc.option(digestArb, { nil: undefined }),
      platform: fc.constantFrom("linux/amd64" as const, "linux/arm64" as const),
      cdnInvalidationEnabled: fc.option(fc.boolean(), { nil: undefined }),
      readinessPathSupported: fc.option(fc.boolean(), { nil: undefined }),
      failedPromotions: fc.option(fc.array(buildIdArb, { minLength: 0, maxLength: 3 }), {
        nil: undefined,
      }),
      scalingEntries: fc.array(scalingEntryArb, { minLength: 3, maxLength: 3 }),
      includeScaling: fc.boolean(),
    })
    .map((r) => {
      const prev = r.previousBuildId === r.buildId ? null : r.previousBuildId;
      const poolTopologies: Record<string, string[]> = {
        [r.buildId]: [...r.pools],
        ...(prev && r.hasPrevPools ? { [prev]: [...r.pools] } : {}),
      };
      const buildScaling: PoolScaling = {};
      r.pools.forEach((p, idx) => {
        buildScaling[p] = r.scalingEntries[idx]!;
      });
      const payload: Omit<StateWrite, "basedOnGeneration"> = {
        buildId: r.buildId,
        previousBuildId: prev,
        poolTopologies,
        cdnTags: {
          [r.buildId]: cdnTagForBuildId(r.buildId),
          ...(prev ? { [prev]: cdnTagForBuildId(prev) } : {}),
        },
        targetPlatforms: {
          [r.buildId]: r.platform,
          ...(prev ? { [prev]: r.platform } : {}),
        },
        ...(r.routingDigest ? { routingImageDigests: { [r.buildId]: r.routingDigest } } : {}),
        ...(r.includeScaling ? { poolScaling: { [r.buildId]: buildScaling } } : {}),
        ...(r.cdnInvalidationEnabled !== undefined
          ? { cdnInvalidationEnabled: r.cdnInvalidationEnabled }
          : {}),
        ...(r.readinessPathSupported !== undefined
          ? { readinessPathSupported: r.readinessPathSupported }
          : {}),
        ...(r.failedPromotions ? { failedPromotions: r.failedPromotions } : {}),
      };
      return payload;
    });

  it("round-trips arbitrary valid AdapterState through dual-store and clusterOnly with monotonic generation", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(validStateWriteArb, { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        async (writes, clusterOnly) => {
          const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-state-prop-"));
          try {
            const cluster = new InMemoryK8sCluster();
            cluster.wireMocks();

            let lastGen: number | null = null;
            for (const w of writes) {
              await writeState(tmpDir, { ...w, basedOnGeneration: lastGen }, RELEASE, NS, {
                clusterOnly,
              });
              const read = await readState(tmpDir, RELEASE, { namespace: NS, clusterOnly });
              expect(read).not.toBeNull();
              expect(read).toMatchObject(w);
              expect(read!.generation).toBe((lastGen ?? 0) + 1);
              expect(typeof read!.updatedAt).toBe("string");

              const rawCm = cluster.getCommittedState(RELEASE, NS);
              expect(rawCm).not.toBeNull();
              expect(rawCm!.committedBuild).toBe(w.buildId);
              expect(rawCm!.state.generation).toBe(read!.generation);

              if (clusterOnly) {
                expect(existsSync(path.join(tmpDir, ".k8s-adapter", "state.json"))).toBe(false);
              }
              lastGen = read!.generation!;
            }
          } finally {
            rmSync(tmpDir, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("stateful fc.commands model: dual-store + cluster-only reads, writes, external commits, and outages", async () => {
    interface StateModel {
      cluster: { state: AdapterState; rv: string } | null;
      local: AdapterState | null;
      lastObservedGen: number | null;
      maxClusterGenSeen: number;
    }

    interface StateReal {
      cluster: InMemoryK8sCluster;
      tmpDir: string;
    }

    class CommitWriteCmd implements fc.AsyncCommand<StateModel, StateReal> {
      constructor(
        readonly buildId: string,
        readonly clusterOnly: boolean,
        readonly useStaleBase: boolean,
      ) {}
      check(m: Readonly<StateModel>) {
        // Avoid triggering a deliberate StateDisagreementError when local and cluster already diverged at equal gen
        if (!this.clusterOnly && m.local && m.cluster) {
          const lg = m.local.generation ?? 0;
          const cg = m.cluster.state.generation ?? 0;
          if (lg === cg && m.local.buildId !== m.cluster.state.buildId) return false;
        }
        return true;
      }
      async run(m: StateModel, r: StateReal) {
        const clusterGen = m.cluster?.state.generation ?? 0;
        const localGen = this.clusterOnly ? 0 : (m.local?.generation ?? 0);
        const currentBest =
          this.clusterOnly || !m.local
            ? (m.cluster?.state ?? null)
            : !m.cluster
              ? m.local
              : (m.cluster.state.generation ?? 0) >= (m.local.generation ?? 0)
                ? m.cluster.state
                : m.local;
        const basedOnGeneration =
          this.useStaleBase && clusterGen > 1 ? clusterGen - 1 : (currentBest?.generation ?? null);

        const prevBuildId = currentBest?.buildId ?? null;
        const shouldRejectStale = basedOnGeneration !== null && clusterGen > basedOnGeneration;

        if (shouldRejectStale) {
          const err = await writeState(
            r.tmpDir,
            { buildId: this.buildId, previousBuildId: prevBuildId, basedOnGeneration },
            RELEASE,
            NS,
            { clusterOnly: this.clusterOnly },
          ).catch((e) => e);
          expect(err).toBeInstanceOf(ClusterStateWriteError);
          expect((err as ClusterStateWriteError).concurrent).toBe(true);
          // Neither cluster nor local should have been overwritten by the stale write!
          const liveCm = r.cluster.getCommittedState(RELEASE, NS);
          expect(liveCm?.state.generation ?? 0).toBe(clusterGen);
          if (!this.clusterOnly && m.local) {
            const diskLocal = JSON.parse(
              readFileSync(path.join(r.tmpDir, ".k8s-adapter", "state.json"), "utf-8"),
            ) as AdapterState;
            expect(diskLocal.generation).toBe(m.local.generation);
            expect(diskLocal.buildId).toBe(m.local.buildId);
          }
          return;
        }

        await writeState(
          r.tmpDir,
          { buildId: this.buildId, previousBuildId: prevBuildId, basedOnGeneration },
          RELEASE,
          NS,
          { clusterOnly: this.clusterOnly },
        );
        const expectedGen = Math.max(localGen, clusterGen, basedOnGeneration ?? 0) + 1;
        const liveCm = r.cluster.getCommittedState(RELEASE, NS);
        expect(liveCm).not.toBeNull();
        expect(liveCm!.state.buildId).toBe(this.buildId);
        expect(liveCm!.state.generation).toBe(expectedGen);
        expect(liveCm!.committedBuild).toBe(this.buildId);
        expect(expectedGen).toBeGreaterThan(m.maxClusterGenSeen);

        m.cluster = { state: liveCm!.state, rv: liveCm!.resourceVersion };
        if (!this.clusterOnly) {
          m.local = liveCm!.state;
        }
        m.lastObservedGen = expectedGen;
        m.maxClusterGenSeen = expectedGen;
      }
      toString() {
        return `CommitWrite(${this.buildId}, clusterOnly=${this.clusterOnly}, stale=${this.useStaleBase})`;
      }
    }

    class ExternalClusterCommitCmd implements fc.AsyncCommand<StateModel, StateReal> {
      constructor(readonly buildId: string) {}
      check() {
        return true;
      }
      async run(m: StateModel, r: StateReal) {
        const nextGen = (m.cluster?.state.generation ?? 0) + 1;
        const nextState: AdapterState = {
          buildId: this.buildId,
          previousBuildId: m.cluster?.state.buildId ?? null,
          generation: nextGen,
          updatedAt: new Date().toISOString(),
        };
        const existing = r.cluster.get<K8sConfigMap>("configmaps", NS, `${RELEASE}-adapter-state`);
        const saved = r.cluster.put<K8sConfigMap>("configmaps", {
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: {
            name: `${RELEASE}-adapter-state`,
            namespace: NS,
            uid: existing?.metadata.uid ?? r.cluster.nextUid(),
            resourceVersion: "",
            labels: {
              "app.kubernetes.io/name": RELEASE,
              "app.kubernetes.io/managed-by": "adapter-k8s",
            },
          },
          data: {
            "state.json": JSON.stringify(nextState),
            "committed-build": nextState.buildId,
          },
        });
        m.cluster = { state: nextState, rv: saved.metadata.resourceVersion };
        m.maxClusterGenSeen = Math.max(m.maxClusterGenSeen, nextGen);
      }
      toString() {
        return `ExternalClusterCommit(${this.buildId})`;
      }
    }

    class ClusterOutageOnDualWriteCmd implements fc.AsyncCommand<StateModel, StateReal> {
      constructor(readonly buildId: string) {}
      check(m: Readonly<StateModel>) {
        // Requires a known generation so local write stays strictly above cluster (N69).
        return m.cluster !== null || m.local !== null;
      }
      async run(m: StateModel, r: StateReal) {
        const bestGen = Math.max(m.cluster?.state.generation ?? 0, m.local?.generation ?? 0);
        const prevBuild =
          (m.cluster?.state.generation ?? 0) >= (m.local?.generation ?? 0)
            ? (m.cluster?.state.buildId ?? m.local?.buildId ?? null)
            : (m.local?.buildId ?? null);

        r.cluster.beforeOp = ({ verb }) => {
          if (verb === "get" || verb === "replace" || verb === "create") {
            return { exitCode: 1, stdout: "", stderr: "Unable to connect to the server" };
          }
          return undefined;
        };
        try {
          await expect(
            writeState(
              r.tmpDir,
              { buildId: this.buildId, previousBuildId: prevBuild, basedOnGeneration: bestGen },
              RELEASE,
              NS,
            ),
          ).rejects.toBeInstanceOf(ClusterStateWriteError);
        } finally {
          r.cluster.beforeOp = undefined;
        }

        // Dual-store N21/N69 recovery: local MUST be written with bestGen + 1 while cluster stayed unchanged.
        const diskLocal = JSON.parse(
          readFileSync(path.join(r.tmpDir, ".k8s-adapter", "state.json"), "utf-8"),
        ) as AdapterState;
        expect(diskLocal.buildId).toBe(this.buildId);
        expect(diskLocal.generation).toBe(bestGen + 1);
        m.local = diskLocal;

        // Re-reading after connectivity returns MUST pick the newer local state!
        const reconciled = await readState(r.tmpDir, RELEASE, { namespace: NS });
        expect(reconciled?.buildId).toBe(this.buildId);
        expect(reconciled?.generation).toBe(bestGen + 1);
      }
      toString() {
        return `ClusterOutageOnDualWrite(${this.buildId})`;
      }
    }

    class TransientClusterReadFailureCmd implements fc.AsyncCommand<StateModel, StateReal> {
      check() {
        return true;
      }
      async run(_m: StateModel, r: StateReal) {
        r.cluster.beforeOp = ({ verb }) => {
          if (verb === "get") {
            return { exitCode: 1, stdout: "", stderr: "Forbidden" };
          }
          return undefined;
        };
        try {
          // N20: unreadable cluster state must NEVER return null ("no deploys yet").
          await expect(readState(r.tmpDir, RELEASE, { namespace: NS })).rejects.toBeInstanceOf(
            ClusterStateReadError,
          );
          await expect(
            readState(r.tmpDir, RELEASE, { namespace: NS, clusterOnly: true }),
          ).rejects.toBeInstanceOf(ClusterStateReadError);
        } finally {
          r.cluster.beforeOp = undefined;
        }
      }
      toString() {
        return "TransientClusterReadFailure()";
      }
    }

    class ClearLocalStateCmd implements fc.AsyncCommand<StateModel, StateReal> {
      check() {
        return true;
      }
      async run(m: StateModel, r: StateReal) {
        removeLocalState(r.tmpDir);
        m.local = null;
        const read = await readState(r.tmpDir, RELEASE, { namespace: NS });
        expect(read?.buildId ?? null).toBe(m.cluster?.state.buildId ?? null);
      }
      toString() {
        return "ClearLocalState()";
      }
    }

    const stateCmds = fc.commands(
      [
        fc
          .tuple(buildIdArb, fc.boolean(), fc.boolean())
          .map(([b, co, stale]) => new CommitWriteCmd(b, co, stale)),
        buildIdArb.map((b) => new ExternalClusterCommitCmd(b)),
        buildIdArb.map((b) => new ClusterOutageOnDualWriteCmd(b)),
        fc.constant(new TransientClusterReadFailureCmd()),
        fc.constant(new ClearLocalStateCmd()),
      ],
      { maxCommands: 15 },
    );

    await fc.assert(
      fc.asyncProperty(stateCmds, async (cmds) => {
        const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-state-model-"));
        try {
          const cluster = new InMemoryK8sCluster();
          cluster.wireMocks();
          const setup = () => ({
            model: {
              cluster: null,
              local: null,
              lastObservedGen: null,
              maxClusterGenSeen: 0,
            } as StateModel,
            real: { cluster, tmpDir },
          });
          await fc.asyncModelRun(setup, cmds);
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
      { numRuns: 25 },
    );
  });

  // ---------------------------------------------------------------------------
  // Real-bug-hunting CAS concurrency properties for src/cli/state.ts
  // ---------------------------------------------------------------------------

  it("N23 / S19 (clusterOnly): concurrent first deploys (basedOnGeneration: null) must not silently overwrite each other", async () => {
    await fc.assert(
      fc.asyncProperty(buildIdArb, buildIdArb, async (buildB, buildC) => {
        fc.pre(buildB !== buildC);
        const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-state-cas-first-"));
        try {
          const cluster = new InMemoryK8sCluster();
          cluster.wireMocks();

          // Both deploys start on an empty cluster: both readState() -> null -> basedOnGeneration: null.
          expect(await readState(tmpDir, RELEASE, { namespace: NS, clusterOnly: true })).toBeNull();

          // Deploy B commits first.
          await writeState(
            tmpDir,
            { buildId: buildB, previousBuildId: null, basedOnGeneration: null },
            RELEASE,
            NS,
            { clusterOnly: true },
          );
          expect(cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(buildB);

          // Deploy C now reaches writeState with basedOnGeneration: null (from its initial readState -> null).
          // It MUST fail with ClusterStateWriteError { concurrent: true } rather than re-reading B's
          // resourceVersion and silently overwriting B with generation 2!
          const err = await writeState(
            tmpDir,
            { buildId: buildC, previousBuildId: null, basedOnGeneration: null },
            RELEASE,
            NS,
            { clusterOnly: true },
          ).catch((e) => e);

          expect(err).toBeInstanceOf(ClusterStateWriteError);
          expect((err as ClusterStateWriteError).concurrent).toBe(true);
          expect(cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(buildB);
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
      { numRuns: 10 },
    );
  });

  it("N23 (dual-store): a 409 ConfigMap CAS conflict must NOT poison local state.json with the losing build", async () => {
    await fc.assert(
      fc.asyncProperty(buildIdArb, buildIdArb, buildIdArb, async (buildA, buildB, buildC) => {
        fc.pre(buildA !== buildB && buildB !== buildC && buildA !== buildC);
        const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-state-cas-dual-"));
        try {
          const cluster = new InMemoryK8sCluster();
          cluster.wireMocks();

          // Initial committed state: build A at generation 1 in both cluster and local.
          await writeState(
            tmpDir,
            { buildId: buildA, previousBuildId: null, basedOnGeneration: null },
            RELEASE,
            NS,
          );

          // Deploy C runs dual-store writeState based on generation 1.
          // Right before C's `kubectl replace` reaches the API server, concurrent deploy B commits
          // generation 2 to the cluster (moving resourceVersion).
          let injectedB = false;
          cluster.beforeOp = ({ verb }) => {
            if (verb === "replace" && !injectedB) {
              injectedB = true;
              const existing = cluster.get<K8sConfigMap>(
                "configmaps",
                NS,
                `${RELEASE}-adapter-state`,
              )!;
              const stateB: AdapterState = {
                buildId: buildB,
                previousBuildId: buildA,
                generation: 2,
                updatedAt: new Date().toISOString(),
              };
              cluster.put<K8sConfigMap>("configmaps", {
                ...existing,
                data: {
                  "state.json": JSON.stringify(stateB),
                  "committed-build": buildB,
                },
              });
            }
            return undefined;
          };

          const err = await writeState(
            tmpDir,
            { buildId: buildC, previousBuildId: buildA, basedOnGeneration: 1 },
            RELEASE,
            NS,
          ).catch((e) => e);
          cluster.beforeOp = undefined;

          expect(err).toBeInstanceOf(ClusterStateWriteError);
          expect((err as ClusterStateWriteError).concurrent).toBe(true);

          // Cluster holds the winner (B, gen 2).
          expect(cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(buildB);

          // Next readState MUST succeed and return the winner (B) — NOT throw StateDisagreementError
          // because the losing writeState poisoned local state.json with { buildId: C, generation: 2 }!
          const observed = await readState(tmpDir, RELEASE, { namespace: NS });
          expect(observed?.buildId).toBe(buildB);
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
      { numRuns: 10 },
    );
  });
});

// =============================================================================
// 2. Stateful Blue/Green Cutover, Crash Recovery, Rollback & GC Model (fc.asyncModelRun)
// =============================================================================

describe("stateful blue/green cutover, rollback, crash-recovery & GC model", () => {
  interface CutoverModel {
    currentBuildId: string;
    previousBuildId: string | null;
    currentPools: string[];
    previousPools: string[];
    allKnownBuilds: string[];
    generation: number;
    hasPortableOrigin: boolean;
    hasRoutingTier: boolean;
    /** When non-null, a prior deploy switched selectors to this build and crashed before E2 state commit. */
    pendingUncommittedBuild: {
      buildId: string;
      pools: string[];
      defaultPool: string;
      previousBuildId: string;
      previousPools: string[];
      stateAtStart: AdapterState;
    } | null;
    buildCounter: number;
  }

  interface CutoverReal {
    cluster: InMemoryK8sCluster;
    tmpDir: string;
    commitOrderingViolations: string[];
  }

  function nextBuildId(m: CutoverModel, prefix: string): string {
    m.buildCounter += 1;
    return `${prefix}-${m.buildCounter}`;
  }

  function buildCutoverInputsFor(
    m: CutoverModel,
    r: CutoverReal,
    opts: {
      buildId: string;
      pools: string[];
      state: AdapterState | null;
      previousBuildId: string | null;
      previousPools: string[];
      skipCleanup?: boolean;
      selectorsAlreadySwitched?: boolean;
      stateStore?: "dual" | "cluster-only";
    },
  ): CutoverInputs {
    const prevReplicas = new Map<string, number>();
    if (opts.previousBuildId) {
      for (const p of opts.previousPools) {
        const { deployment } = poolResourceNames(RELEASE, p, opts.previousBuildId);
        const dep = r.cluster.get<K8sDeployment>("deployments", NS, deployment);
        if (dep && dep.spec.replicas > 0) prevReplicas.set(p, dep.spec.replicas);
      }
    }
    const digest = `sha256:${opts.buildId
      .replace(/[^0-9a-f]/gi, "a")
      .padEnd(64, "0")
      .slice(0, 64)}`;
    return {
      projectDir: r.tmpDir,
      stateStore: opts.stateStore ?? "cluster-only",
      releaseName: RELEASE,
      namespace: NS,
      buildId: opts.buildId,
      previousBuildId: opts.previousBuildId,
      pools: opts.pools,
      previousPools: opts.previousPools,
      defaultPool: opts.pools[0]!,
      hasPortableOrigin: m.hasPortableOrigin,
      hasRoutingTier: m.hasRoutingTier,
      hasHealthCheckPolicy: false,
      hasRetentionCleanup: false,
      previousReplicasByPool: prevReplicas,
      state: opts.state,
      compositionSnapshot: null,
      imageDigests: m.hasRoutingTier ? { routingService: digest } : {},
      builtTargetPlatform: "linux/amd64",
      unretainedManifestBuild: null,
      projectId: undefined,
      outputDir: r.tmpDir,
      hasRouteExtJob: false,
      hasEnvoyExtensionPolicy: false,
      cdnEnabled: false,
      ...(opts.skipCleanup ? { skipCleanup: true } : {}),
      ...(opts.selectorsAlreadySwitched ? { selectorsAlreadySwitched: true } : {}),
    };
  }

  class DeploySuccessCmd implements fc.AsyncCommand<CutoverModel, CutoverReal> {
    constructor(
      readonly prefix: string,
      readonly skipCleanup: boolean,
      readonly outgoingScaleBoost: number,
    ) {}
    check(m: Readonly<CutoverModel>) {
      return m.pendingUncommittedBuild === null;
    }
    async run(m: CutoverModel, r: CutoverReal) {
      const buildId = nextBuildId(m, this.prefix);
      const state = await readState(r.tmpDir, RELEASE, { namespace: NS, clusterOnly: true });
      expect(state?.buildId).toBe(m.currentBuildId);

      // Simulate autoscaler having scaled outgoing build above new build's HPA min (exercises D6 warmUpHpas + restoreWarmedHpas!)
      if (this.outgoingScaleBoost > 0) {
        for (const p of m.currentPools) {
          const { deployment } = poolResourceNames(RELEASE, p, m.currentBuildId);
          const dep = r.cluster.get<K8sDeployment>("deployments", NS, deployment);
          if (dep) {
            dep.spec.replicas = 2 + this.outgoingScaleBoost;
            dep.status.replicas = dep.spec.replicas;
            dep.status.readyReplicas = dep.spec.replicas;
            r.cluster.put("deployments", dep);
          }
        }
      }

      const pools = [...m.currentPools];
      r.cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        pools,
        defaultPool: pools[0]!,
        hasPortableOrigin: m.hasPortableOrigin,
        hasRoutingTier: m.hasRoutingTier,
        replicasPerPool: 1,
        hpaMin: 1,
        hpaMax: 3,
        retainRoutingSnapshotFor: m.currentBuildId,
      });

      const inputs = buildCutoverInputsFor(m, r, {
        buildId,
        pools,
        state,
        previousBuildId: m.currentBuildId,
        previousPools: m.currentPools,
        skipCleanup: this.skipCleanup,
      });
      const deps = makeCutoverDeps(r.cluster, {
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        previousBuildId: m.currentBuildId,
        state,
      });

      await runCutover(inputs, deps);

      m.previousBuildId = m.currentBuildId;
      m.previousPools = [...m.currentPools];
      m.currentBuildId = buildId;
      m.currentPools = pools;
      m.generation += 1;
      m.allKnownBuilds.push(buildId);

      expect(r.commitOrderingViolations).toEqual([]);
      r.cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: m.currentPools,
        hasPortableOrigin: m.hasPortableOrigin,
      });
    }
    toString() {
      return `DeploySuccess(${this.prefix}, skipCleanup=${this.skipCleanup}, boost=${this.outgoingScaleBoost})`;
    }
  }

  class DeployFailPreSwitchCmd implements fc.AsyncCommand<CutoverModel, CutoverReal> {
    constructor(
      readonly prefix: string,
      readonly failKind: "pool-rollout" | "routing-rollout" | "hpa-missing",
    ) {}
    check(m: Readonly<CutoverModel>) {
      if (m.pendingUncommittedBuild !== null) return false;
      if (this.failKind === "routing-rollout" && !m.hasRoutingTier) return false;
      return true;
    }
    async run(m: CutoverModel, r: CutoverReal) {
      const buildId = nextBuildId(m, this.prefix);
      const state = await readState(r.tmpDir, RELEASE, { namespace: NS, clusterOnly: true });
      const pools = [...m.currentPools];

      r.cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        pools,
        defaultPool: pools[0]!,
        hasPortableOrigin: m.hasPortableOrigin,
        hasRoutingTier: m.hasRoutingTier,
        unhealthyPools: this.failKind === "pool-rollout" ? [pools[0]!] : [],
        unhealthyRouting: this.failKind === "routing-rollout",
        retainRoutingSnapshotFor: m.currentBuildId,
      });
      if (this.failKind === "hpa-missing") {
        const { hpa } = poolResourceNames(RELEASE, pools[0]!, buildId);
        r.cluster.stores.hpas.delete(r.cluster.key(NS, hpa));
      }

      const inputs = buildCutoverInputsFor(m, r, {
        buildId,
        pools,
        state,
        previousBuildId: m.currentBuildId,
        previousPools: m.currentPools,
      });
      let switched = false;
      const deps = makeCutoverDeps(r.cluster, {
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        previousBuildId: m.currentBuildId,
        state,
        onTrafficSwitched: () => {
          switched = true;
        },
      });

      await expect(runCutover(inputs, deps)).rejects.toThrow();
      expect(switched).toBe(false);

      // State and active Services MUST still point at m.currentBuildId!
      const postState = r.cluster.getCommittedState(RELEASE, NS);
      expect(postState?.state.buildId).toBe(m.currentBuildId);
      expect(postState?.state.generation).toBe(m.generation);
      expect(r.commitOrderingViolations).toEqual([]);
      r.cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: m.currentPools,
        hasPortableOrigin: m.hasPortableOrigin,
      });
    }
    toString() {
      return `DeployFailPreSwitch(${this.prefix}, ${this.failKind})`;
    }
  }

  class DeployFailMidSelectorSwitchCmd implements fc.AsyncCommand<CutoverModel, CutoverReal> {
    constructor(readonly prefix: string) {}
    check(m: Readonly<CutoverModel>) {
      const totalSvcs = m.currentPools.length + (m.hasPortableOrigin ? 1 : 0);
      return m.pendingUncommittedBuild === null && totalSvcs >= 2;
    }
    async run(m: CutoverModel, r: CutoverReal) {
      const buildId = nextBuildId(m, this.prefix);
      const state = await readState(r.tmpDir, RELEASE, { namespace: NS, clusterOnly: true });
      const pools = [...m.currentPools];

      r.cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        pools,
        defaultPool: pools[0]!,
        hasPortableOrigin: m.hasPortableOrigin,
        hasRoutingTier: m.hasRoutingTier,
        retainRoutingSnapshotFor: m.currentBuildId,
      });

      // Fail the 2nd active Service selector patch (leaving the 2nd Service unmodified at original,
      // so switchTrafficToNewBuild must cleanly revert the 1st Service back to m.currentBuildId).
      let svcPatches = 0;
      r.cluster.beforeOp = ({ verb, args }) => {
        if (verb === "patch" && args[1] === "service") {
          svcPatches++;
          if (svcPatches === 2) {
            return { exitCode: 1, stdout: "", stderr: "apiserver webhook rejected patch" };
          }
        }
        return undefined;
      };

      const inputs = buildCutoverInputsFor(m, r, {
        buildId,
        pools,
        state,
        previousBuildId: m.currentBuildId,
        previousPools: m.currentPools,
      });
      const deps = makeCutoverDeps(r.cluster, {
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        previousBuildId: m.currentBuildId,
        state,
      });

      try {
        await expect(runCutover(inputs, deps)).rejects.toBeInstanceOf(CutoverExitError);
      } finally {
        r.cluster.beforeOp = undefined;
      }

      // First Service must have been rolled back; state must NOT have moved; HPAs must be restored.
      expect(r.cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(m.currentBuildId);
      expect(r.cluster.getCommittedState(RELEASE, NS)?.state.generation).toBe(m.generation);
      expect(r.commitOrderingViolations).toEqual([]);
      r.cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: m.currentPools,
        hasPortableOrigin: m.hasPortableOrigin,
      });
    }
    toString() {
      return `DeployFailMidSelectorSwitch(${this.prefix})`;
    }
  }

  class DeployCrashAfterSwitchBeforeCommitCmd implements fc.AsyncCommand<
    CutoverModel,
    CutoverReal
  > {
    constructor(readonly prefix: string) {}
    check(m: Readonly<CutoverModel>) {
      return m.pendingUncommittedBuild === null;
    }
    async run(m: CutoverModel, r: CutoverReal) {
      const buildId = nextBuildId(m, this.prefix);
      const state = (await readState(r.tmpDir, RELEASE, { namespace: NS, clusterOnly: true }))!;
      const pools = [...m.currentPools];

      r.cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        pools,
        defaultPool: pools[0]!,
        hasPortableOrigin: m.hasPortableOrigin,
        hasRoutingTier: m.hasRoutingTier,
        retainRoutingSnapshotFor: m.currentBuildId,
      });

      // Simulate transient API failure on the E2 state ConfigMap replace after E1 switched all Services!
      let switched = false;
      r.cluster.beforeOp = ({ verb, stdin }) => {
        if (
          (verb === "replace" || verb === "create") &&
          stdin?.includes(`${RELEASE}-adapter-state`)
        ) {
          return { exitCode: 1, stdout: "", stderr: "apiserver timeout during state commit" };
        }
        return undefined;
      };

      const inputs = buildCutoverInputsFor(m, r, {
        buildId,
        pools,
        state,
        previousBuildId: m.currentBuildId,
        previousPools: m.currentPools,
      });
      const deps = makeCutoverDeps(r.cluster, {
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        previousBuildId: m.currentBuildId,
        state,
        onTrafficSwitched: () => {
          switched = true;
        },
      });

      try {
        await expect(runCutover(inputs, deps)).rejects.toBeInstanceOf(CutoverExitError);
      } finally {
        r.cluster.beforeOp = undefined;
      }

      // E1 succeeded, so onTrafficSwitched fired and selectors all point at buildId; E2 did not commit.
      expect(switched).toBe(true);
      expect(r.cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(m.currentBuildId);
      const promoState = await inspectSelectorPromotionState({
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        pools,
        hasPortableOrigin: m.hasPortableOrigin,
      });
      expect(promoState).toBe("all");

      m.pendingUncommittedBuild = {
        buildId,
        pools,
        defaultPool: pools[0]!,
        previousBuildId: m.currentBuildId,
        previousPools: [...m.currentPools],
        stateAtStart: state,
      };
      r.cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: pools,
        hasPortableOrigin: m.hasPortableOrigin,
        allowUncommittedSwitch: true,
      });
    }
    toString() {
      return `DeployCrashAfterSwitchBeforeCommit(${this.prefix})`;
    }
  }

  class RetryAfterCrashCmd implements fc.AsyncCommand<CutoverModel, CutoverReal> {
    check(m: Readonly<CutoverModel>) {
      return m.pendingUncommittedBuild !== null;
    }
    async run(m: CutoverModel, r: CutoverReal) {
      const pending = m.pendingUncommittedBuild!;
      const promoState = await inspectSelectorPromotionState({
        releaseName: RELEASE,
        namespace: NS,
        buildId: pending.buildId,
        pools: pending.pools,
        hasPortableOrigin: m.hasPortableOrigin,
      });
      expect(promoState).toBe("all");

      const state = await readState(r.tmpDir, RELEASE, { namespace: NS, clusterOnly: true });
      const inputs = buildCutoverInputsFor(m, r, {
        buildId: pending.buildId,
        pools: pending.pools,
        state,
        previousBuildId: pending.previousBuildId,
        previousPools: pending.previousPools,
        selectorsAlreadySwitched: true,
      });
      const deps = makeCutoverDeps(r.cluster, {
        releaseName: RELEASE,
        namespace: NS,
        buildId: pending.buildId,
        previousBuildId: pending.previousBuildId,
        state,
      });

      await runCutover(inputs, deps);

      m.previousBuildId = pending.previousBuildId;
      m.previousPools = pending.previousPools;
      m.currentBuildId = pending.buildId;
      m.currentPools = pending.pools;
      m.generation += 1;
      m.allKnownBuilds.push(pending.buildId);
      m.pendingUncommittedBuild = null;

      expect(r.commitOrderingViolations).toEqual([]);
      r.cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: m.currentPools,
        hasPortableOrigin: m.hasPortableOrigin,
      });
    }
    toString() {
      return "RetryAfterCrash()";
    }
  }

  class RollbackCmd implements fc.AsyncCommand<CutoverModel, CutoverReal> {
    constructor(readonly failMidSwitch: boolean) {}
    check(m: Readonly<CutoverModel>) {
      if (m.pendingUncommittedBuild !== null || m.previousBuildId === null) return false;
      if (this.failMidSwitch && m.currentPools.length + (m.hasPortableOrigin ? 1 : 0) < 2) {
        return false;
      }
      return true;
    }
    async run(m: CutoverModel, r: CutoverReal) {
      const state = (await readState(r.tmpDir, RELEASE, { namespace: NS, clusterOnly: true }))!;
      expect(state.buildId).toBe(m.currentBuildId);
      expect(state.previousBuildId).toBe(m.previousBuildId);

      const scalingByPool = new Map<string, { min: number; max: number; targetCPU: number }>(
        m.previousPools.map((p) => [p, { min: 1, max: 4, targetCPU: 80 }]),
      );

      const revertInputs: RevertInputs = {
        projectDir: r.tmpDir,
        releaseName: RELEASE,
        namespace: NS,
        currentBuildId: m.currentBuildId,
        previousBuildId: m.previousBuildId!,
        poolNames: [...m.previousPools],
        currentPoolNames: [...m.currentPools],
        previousDeploys: makePoolDeploys(RELEASE, m.previousPools, m.previousBuildId!),
        currentDeploys: makePoolDeploys(RELEASE, m.currentPools, m.currentBuildId),
        scalingByPool,
        state,
        targetComposition: null,
        registry: REGISTRY,
        projectId: undefined,
        outputDir: r.tmpDir,
        cdnEnabled: false,
      };

      if (this.failMidSwitch) {
        let svcPatches = 0;
        r.cluster.beforeOp = ({ verb, args }) => {
          if (verb === "patch" && args[1] === "service") {
            svcPatches++;
            if (svcPatches === 2) {
              return { exitCode: 1, stdout: "", stderr: "transient selector patch error" };
            }
          }
          return undefined;
        };
        try {
          await expect(runRevert(revertInputs)).rejects.toBeInstanceOf(CutoverExitError);
        } finally {
          r.cluster.beforeOp = undefined;
        }
        // State and Services remain on m.currentBuildId.
        expect(r.cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(m.currentBuildId);
        expect(r.cluster.getCommittedState(RELEASE, NS)?.state.generation).toBe(m.generation);
      } else {
        await runRevert(revertInputs);
        const oldCurr = m.currentBuildId;
        const oldCurrPools = m.currentPools;
        m.currentBuildId = m.previousBuildId!;
        m.currentPools = m.previousPools;
        m.previousBuildId = oldCurr;
        m.previousPools = oldCurrPools;
        m.generation += 1;

        expect(r.cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(m.currentBuildId);
        expect(r.cluster.getCommittedState(RELEASE, NS)?.state.previousBuildId).toBe(
          m.previousBuildId,
        );
      }

      expect(r.commitOrderingViolations).toEqual([]);
      r.cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: m.currentPools,
        hasPortableOrigin: m.hasPortableOrigin,
      });
    }
    toString() {
      return `Rollback(failMidSwitch=${this.failMidSwitch})`;
    }
  }

  class StandaloneGcSweepCmd implements fc.AsyncCommand<CutoverModel, CutoverReal> {
    check(m: Readonly<CutoverModel>) {
      return m.pendingUncommittedBuild === null;
    }
    async run(m: CutoverModel, r: CutoverReal) {
      // Pick an older displaced build (if any) that is neither current nor previous.
      const displaced =
        m.allKnownBuilds.find((b) => b !== m.currentBuildId && b !== m.previousBuildId) ?? null;

      await gcSupersededResources({
        displacedBuildId: displaced,
        releaseName: RELEASE,
        namespace: NS,
        buildId: m.currentBuildId,
        previousBuildId: m.previousBuildId,
        pools: m.currentPools,
        previousPools: m.previousPools,
        hasPortableOrigin: m.hasPortableOrigin,
        hasHealthCheckPolicy: false,
      });

      // Live and retained builds' Deployments, Secrets, and ConfigMaps MUST remain intact.
      r.cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: m.currentPools,
        hasPortableOrigin: m.hasPortableOrigin,
      });
      if (m.previousBuildId) {
        expect(
          r.cluster.get("secrets", NS, internalSecretName(RELEASE, m.previousBuildId)),
        ).toBeDefined();
        if (m.hasRoutingTier) {
          expect(
            r.cluster.get(
              "configmaps",
              NS,
              routingManifestSnapshotName(RELEASE, m.previousBuildId),
            ),
          ).toBeDefined();
        }
      }
    }
    toString() {
      return "StandaloneGcSweep()";
    }
  }

  it("maintains all blue/green invariants across arbitrary deploy, crash, retry, rollback, and GC sequences", async () => {
    const lifecycleCmds = fc.commands(
      [
        fc
          .tuple(
            fc.constantFrom("b", "0", "9x", "rel"),
            fc.boolean(),
            fc.integer({ min: 0, max: 3 }),
          )
          .map(([p, skip, boost]) => new DeploySuccessCmd(p, skip, boost)),
        fc
          .tuple(
            fc.constantFrom("bad", "0bad"),
            fc.constantFrom(
              "pool-rollout" as const,
              "routing-rollout" as const,
              "hpa-missing" as const,
            ),
          )
          .map(([p, kind]) => new DeployFailPreSwitchCmd(p, kind)),
        fc.constantFrom("mid", "7mid").map((p) => new DeployFailMidSelectorSwitchCmd(p)),
        fc.constantFrom("cr", "4cr").map((p) => new DeployCrashAfterSwitchBeforeCommitCmd(p)),
        fc.constant(new RetryAfterCrashCmd()),
        fc.boolean().map((failMid) => new RollbackCmd(failMid)),
        fc.constant(new StandaloneGcSweepCmd()),
      ],
      { maxCommands: 12 },
    );

    await fc.assert(
      fc.asyncProperty(
        poolSetArb,
        fc.boolean(),
        fc.boolean(),
        lifecycleCmds,
        async (initialPools, hasPortableOrigin, hasRoutingTier, cmds) => {
          const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-cutover-model-"));
          try {
            const cluster = new InMemoryK8sCluster();
            cluster.wireMocks();
            const commitOrderingViolations: string[] = [];

            const initialBuildId = "0-init";
            cluster.installBuild({
              releaseName: RELEASE,
              namespace: NS,
              buildId: initialBuildId,
              pools: initialPools,
              defaultPool: initialPools[0]!,
              hasPortableOrigin,
              hasRoutingTier,
              createActiveServicesPointingTo: initialBuildId,
            });
            await writeState(
              tmpDir,
              {
                buildId: initialBuildId,
                previousBuildId: null,
                poolTopologies: { [initialBuildId]: [...initialPools] },
                cdnTags: { [initialBuildId]: cdnTagForBuildId(initialBuildId) },
                targetPlatforms: { [initialBuildId]: "linux/amd64" },
                ...(hasPortableOrigin
                  ? { defaultPools: { [initialBuildId]: initialPools[0]! } }
                  : {}),
                basedOnGeneration: null,
              },
              RELEASE,
              NS,
              { clusterOnly: true },
            );

            // Enforce commit-ordering invariant on EVERY ConfigMap state write!
            cluster.onConfigMapWrite = (cm) => {
              if (cm.metadata.name !== `${RELEASE}-adapter-state`) return;
              const raw = cm.data?.["state.json"];
              if (!raw) return;
              const written = JSON.parse(raw) as AdapterState;
              const expectedVersion = sanitizeK8sName(written.buildId);
              const svcs = cluster.getActiveServices(RELEASE, NS, initialPools, hasPortableOrigin);
              for (const svc of svcs) {
                const liveVersion = svc.spec.selector["app.kubernetes.io/version"];
                if (liveVersion !== expectedVersion) {
                  commitOrderingViolations.push(
                    `State committed build "${written.buildId}" (${expectedVersion}) while Service "${svc.metadata.name}" still selected "${liveVersion}"`,
                  );
                }
              }
            };

            const setup = () => ({
              model: {
                currentBuildId: initialBuildId,
                previousBuildId: null,
                currentPools: [...initialPools],
                previousPools: [],
                allKnownBuilds: [initialBuildId],
                generation: 1,
                hasPortableOrigin,
                hasRoutingTier,
                pendingUncommittedBuild: null,
                buildCounter: 0,
              } as CutoverModel,
              real: { cluster, tmpDir, commitOrderingViolations },
            });

            await fc.asyncModelRun(setup, cmds);
            expect(commitOrderingViolations).toEqual([]);
          } finally {
            rmSync(tmpDir, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

// =============================================================================
// 3. Competing Builds & Concurrent Cutover / Rollback Races
// =============================================================================

describe("competing builds & concurrent cutover/rollback races", () => {
  /**
   * Deterministic 2-slot coroutine scheduler using AsyncLocalStorage: runs two async tasks
   * concurrently, pausing each before every kubectl call and releasing whichever slot (0 or 1)
   * the generated `schedule` boolean array selects whenever both tasks are blocked at a call.
   */
  async function runInterleaved(
    cluster: InMemoryK8sCluster,
    schedule: boolean[],
    taskA: () => Promise<unknown>,
    taskB: () => Promise<unknown>,
  ): Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]> {
    const slotStorage = new AsyncLocalStorage<0 | 1>();
    const pending: [(() => void) | null, (() => void) | null] = [null, null];
    const done: [boolean, boolean] = [false, false];
    let step = 0;

    const tryWake = () => {
      if (pending[0] && pending[1]) {
        const pick: 0 | 1 = schedule[step++ % schedule.length] ? 0 : 1;
        const fn = pending[pick]!;
        pending[pick] = null;
        fn();
      } else if (pending[0] && done[1]) {
        const fn = pending[0];
        pending[0] = null;
        fn();
      } else if (pending[1] && done[0]) {
        const fn = pending[1];
        pending[1] = null;
        fn();
      }
    };

    const prevHook = cluster.beforeOp;
    cluster.beforeOp = async (ctx) => {
      const slot = slotStorage.getStore();
      if (slot !== undefined) {
        await new Promise<void>((resolve) => {
          pending[slot] = resolve;
          queueMicrotask(tryWake);
        });
      }
      if (prevHook) return prevHook(ctx);
      return undefined;
    };

    try {
      const runSlot = (slot: 0 | 1, fn: () => Promise<unknown>) =>
        slotStorage.run(slot, async () => {
          try {
            return await fn();
          } finally {
            done[slot] = true;
            queueMicrotask(tryWake);
          }
        });
      const results = await Promise.allSettled([runSlot(0, taskA), runSlot(1, taskB)]);
      return results as [PromiseSettledResult<unknown>, PromiseSettledResult<unknown>];
    } finally {
      cluster.beforeOp = prevHook;
    }
  }

  it("competing builds (same pool order) never split traffic and restore warmed HPAs on abort", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 8, maxLength: 32 }),
        fc.boolean(),
        async (schedule, hasPortableOrigin) => {
          const cluster = new InMemoryK8sCluster();
          cluster.wireMocks();
          const pools = ["ssr", "api"];
          const buildA = "build-a";
          const buildB = "build-b";
          const buildC = "build-c";

          cluster.installBuild({
            releaseName: RELEASE,
            namespace: NS,
            buildId: buildA,
            pools,
            defaultPool: "ssr",
            hasPortableOrigin,
            hasRoutingTier: false,
            createActiveServicesPointingTo: buildA,
          });
          cluster.installBuild({
            releaseName: RELEASE,
            namespace: NS,
            buildId: buildB,
            pools,
            defaultPool: "ssr",
            hasPortableOrigin,
            hasRoutingTier: false,
          });
          cluster.installBuild({
            releaseName: RELEASE,
            namespace: NS,
            buildId: buildC,
            pools,
            defaultPool: "ssr",
            hasPortableOrigin,
            hasRoutingTier: false,
          });

          let restoredB = false;
          let restoredC = false;
          const noopDeps = (): CutoverDeps => ({
            restoreEdgeToPreviousBuild: async () => ({
              attempted: false,
              restored: false,
              error: "",
            }),
            edgeStatusLines: () => [],
          });

          const [resB, resC] = await runInterleaved(
            cluster,
            schedule,
            () =>
              switchTrafficToNewBuild({
                releaseName: RELEASE,
                namespace: NS,
                safeBuildId: sanitizeK8sName(buildB),
                expectedCurrentBuildId: buildA,
                pools,
                hasPortableOrigin,
                defaultPool: "ssr",
                deps: noopDeps(),
                restoreWarmedHpas: async () => {
                  restoredB = true;
                },
              }),
            () =>
              switchTrafficToNewBuild({
                releaseName: RELEASE,
                namespace: NS,
                safeBuildId: sanitizeK8sName(buildC),
                expectedCurrentBuildId: buildA,
                pools,
                hasPortableOrigin,
                defaultPool: "ssr",
                deps: noopDeps(),
                restoreWarmedHpas: async () => {
                  restoredC = true;
                },
              }),
          );

          // At most one competing build can succeed.
          const successes = [resB, resC].filter((r) => r.status === "fulfilled").length;
          expect(successes).toBeLessThanOrEqual(1);

          // Competing builds B and C must NEVER split traffic across Services.
          const liveVersions = new Set(
            cluster
              .getActiveServices(RELEASE, NS, pools, hasPortableOrigin)
              .map((s) => s.spec.selector["app.kubernetes.io/version"]),
          );
          expect(
            !(
              liveVersions.has(sanitizeK8sName(buildB)) && liveVersions.has(sanitizeK8sName(buildC))
            ),
            `Traffic split between competing builds B and C: ${[...liveVersions].join(", ")}`,
          ).toBe(true);

          // N67: any aborted competitor MUST have restored its warmed HPAs before exiting!
          if (resB.status === "rejected") {
            expect(
              restoredB,
              "Aborted build B leaked warmed HPAs without calling restoreWarmedHpas()",
            ).toBe(true);
          }
          if (resC.status === "rejected") {
            expect(
              restoredC,
              "Aborted build C leaked warmed HPAs without calling restoreWarmedHpas()",
            ).toBe(true);
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("competing builds with DIFFERENT pool orderings must NOT split traffic across Services", async () => {
    const cluster = new InMemoryK8sCluster();
    cluster.wireMocks();
    const buildA = "build-a";
    const buildB = "build-b";
    const buildC = "build-c";

    cluster.installBuild({
      releaseName: RELEASE,
      namespace: NS,
      buildId: buildA,
      pools: ["ssr", "api"],
      defaultPool: "ssr",
      hasPortableOrigin: false,
      hasRoutingTier: false,
      createActiveServicesPointingTo: buildA,
    });
    cluster.installBuild({
      releaseName: RELEASE,
      namespace: NS,
      buildId: buildB,
      pools: ["ssr", "api"],
      defaultPool: "ssr",
      hasPortableOrigin: false,
      hasRoutingTier: false,
    });
    cluster.installBuild({
      releaseName: RELEASE,
      namespace: NS,
      buildId: buildC,
      pools: ["api", "ssr"],
      defaultPool: "ssr",
      hasPortableOrigin: false,
      hasRoutingTier: false,
    });

    const noopDeps = (): CutoverDeps => ({
      restoreEdgeToPreviousBuild: async () => ({ attempted: false, restored: false, error: "" }),
      edgeStatusLines: () => [],
    });

    // Lock-step interleaving: both read both Services (4 gets), then B patches rel-ssr while C patches rel-api!
    await runInterleaved(
      cluster,
      [true, false, true, false, true, false, true, false],
      () =>
        switchTrafficToNewBuild({
          releaseName: RELEASE,
          namespace: NS,
          safeBuildId: sanitizeK8sName(buildB),
          expectedCurrentBuildId: buildA,
          pools: ["ssr", "api"],
          hasPortableOrigin: false,
          defaultPool: "ssr",
          deps: noopDeps(),
          restoreWarmedHpas: async () => {},
        }),
      () =>
        switchTrafficToNewBuild({
          releaseName: RELEASE,
          namespace: NS,
          safeBuildId: sanitizeK8sName(buildC),
          expectedCurrentBuildId: buildA,
          pools: ["api", "ssr"],
          hasPortableOrigin: false,
          defaultPool: "ssr",
          deps: noopDeps(),
          restoreWarmedHpas: async () => {},
        }),
    );

    const liveVersions = new Set(
      cluster
        .getActiveServices(RELEASE, NS, ["ssr", "api"], false)
        .map((s) => s.spec.selector["app.kubernetes.io/version"]),
    );
    expect(
      !(liveVersions.has(sanitizeK8sName(buildB)) && liveVersions.has(sanitizeK8sName(buildC))),
      `Competing builds with different pool orderings split traffic: ${JSON.stringify(
        cluster
          .getActiveServices(RELEASE, NS, ["ssr", "api"], false)
          .map((s) => [s.metadata.name, s.spec.selector["app.kubernetes.io/version"]]),
      )}`,
    ).toBe(true);
  });

  it("concurrent rollback (B→A) must NOT overwrite a deploy (B→C) that already switched selectors before state commit", async () => {
    await fc.assert(
      fc.asyncProperty(
        buildIdArb,
        buildIdArb,
        buildIdArb,
        poolSetArb,
        async (buildA, buildB, buildC, pools) => {
          fc.pre(
            sanitizeK8sName(buildA) !== sanitizeK8sName(buildB) &&
              sanitizeK8sName(buildB) !== sanitizeK8sName(buildC) &&
              sanitizeK8sName(buildA) !== sanitizeK8sName(buildC),
          );
          const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-race-revert-"));
          try {
            const cluster = new InMemoryK8sCluster();
            cluster.wireMocks();

            // Build A was previous, Build B is currently serving & committed at gen 2.
            cluster.installBuild({
              releaseName: RELEASE,
              namespace: NS,
              buildId: buildA,
              pools,
              defaultPool: pools[0]!,
              hasPortableOrigin: false,
              hasRoutingTier: false,
            });
            cluster.installBuild({
              releaseName: RELEASE,
              namespace: NS,
              buildId: buildB,
              pools,
              defaultPool: pools[0]!,
              hasPortableOrigin: false,
              hasRoutingTier: false,
              createActiveServicesPointingTo: buildB,
            });
            await writeState(
              tmpDir,
              {
                buildId: buildB,
                previousBuildId: buildA,
                poolTopologies: { [buildA]: [...pools], [buildB]: [...pools] },
                basedOnGeneration: null,
              },
              RELEASE,
              NS,
              { clusterOnly: true },
            );
            const stateAtStart = (await readState(tmpDir, RELEASE, {
              namespace: NS,
              clusterOnly: true,
            }))!;

            // Build C finishes E1 selector switch (all active Services now select C), BEFORE E2 state commit!
            cluster.installBuild({
              releaseName: RELEASE,
              namespace: NS,
              buildId: buildC,
              pools,
              defaultPool: pools[0]!,
              hasPortableOrigin: false,
              hasRoutingTier: false,
            });
            await switchTrafficToNewBuild({
              releaseName: RELEASE,
              namespace: NS,
              safeBuildId: sanitizeK8sName(buildC),
              expectedCurrentBuildId: buildB,
              pools,
              hasPortableOrigin: false,
              defaultPool: pools[0]!,
              deps: {
                restoreEdgeToPreviousBuild: async () => ({
                  attempted: false,
                  restored: false,
                  error: "",
                }),
                edgeStatusLines: () => [],
              },
              restoreWarmedHpas: async () => {},
            });

            // Now a concurrent rollback (B → A) that read `stateAtStart` runs `runRevert`.
            // Because active Services already point at buildC (NOT buildB!), rollback MUST refuse
            // to overwrite buildC's live selectors!
            const revertResult = await runRevert({
              projectDir: tmpDir,
              releaseName: RELEASE,
              namespace: NS,
              currentBuildId: buildB,
              previousBuildId: buildA,
              poolNames: [...pools],
              currentPoolNames: [...pools],
              previousDeploys: makePoolDeploys(RELEASE, pools, buildA),
              currentDeploys: makePoolDeploys(RELEASE, pools, buildB),
              scalingByPool: new Map(pools.map((p) => [p, { min: 1, max: 3, targetCPU: 80 }])),
              state: stateAtStart,
              targetComposition: null,
              registry: REGISTRY,
              projectId: undefined,
              outputDir: tmpDir,
              cdnEnabled: false,
            })
              .then(() => "succeeded" as const)
              .catch(() => "rejected" as const);

            expect(
              revertResult,
              `Rollback B→A silently overwrote live Services already switched to buildC (${buildC})!`,
            ).toBe("rejected");
            for (const svc of cluster.getActiveServices(RELEASE, NS, pools, false)) {
              expect(svc.spec.selector["app.kubernetes.io/version"]).toBe(sanitizeK8sName(buildC));
            }
          } finally {
            rmSync(tmpDir, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: 10 },
    );
  });
});

// =============================================================================
// 4. GC Referential Integrity Properties (src/cutover/gc.ts)
// =============================================================================

describe("GC referential integrity properties (src/cutover/gc.ts)", () => {
  it("GC never deletes Secrets or ConfigMaps referenced by live, retained, warming, or failed-to-delete Deployments", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(buildIdArb, {
          minLength: 4,
          maxLength: 4,
          selector: (b) => sanitizeK8sName(b),
        }),
        poolSetArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (builds, pools, hasPortableOrigin, failDeployDelete, corruptDeployList) => {
          const [displacedBuild, prevBuild, currBuild, warmingBuild] = builds as [
            string,
            string,
            string,
            string,
          ];
          const cluster = new InMemoryK8sCluster();
          cluster.wireMocks();

          // Install 4 builds: displaced (superseded), previous (rollback target), current (live),
          // and warming (concurrent uncommitted deploy in progress).
          for (const b of [displacedBuild, prevBuild, currBuild, warmingBuild]) {
            cluster.installBuild({
              releaseName: RELEASE,
              namespace: NS,
              buildId: b,
              pools,
              defaultPool: pools[0]!,
              hasPortableOrigin,
              hasRoutingTier: true,
              createActiveServicesPointingTo: b === currBuild ? currBuild : undefined,
            });
          }

          // Also attach a foreign unowned Deployment & Secret in the same namespace with release label
          // to verify S30 ownership guard.
          const foreignSecretName = internalSecretName(RELEASE, "foreign-99");
          cluster.put<K8sSecret>("secrets", {
            apiVersion: "v1",
            kind: "Secret",
            metadata: {
              name: foreignSecretName,
              namespace: NS,
              uid: cluster.nextUid(),
              resourceVersion: "",
              labels: {
                "app.kubernetes.io/name": RELEASE,
                "app.kubernetes.io/component": INTERNAL_SECRET_COMPONENT,
              },
            },
            data: { [INTERNAL_SECRET_KEY]: Buffer.from("foreign").toString("base64") },
          });
          cluster.put<K8sDeployment>("deployments", {
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: {
              name: `${RELEASE}-custom-foreign`,
              namespace: NS,
              uid: cluster.nextUid(),
              resourceVersion: "",
              generation: 1,
              labels: { "app.kubernetes.io/name": RELEASE },
            },
            spec: {
              replicas: 1,
              template: {
                metadata: { labels: { "app.kubernetes.io/name": RELEASE } },
                spec: {
                  containers: [
                    {
                      name: "other",
                      env: [
                        {
                          name: "INTERNAL_HEADER_SECRET",
                          valueFrom: {
                            secretKeyRef: { name: foreignSecretName, key: INTERNAL_SECRET_KEY },
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            },
            status: {
              observedGeneration: 1,
              replicas: 1,
              updatedReplicas: 1,
              readyReplicas: 1,
              availableReplicas: 1,
            },
          });

          // Point routing-service Deployment back at currBuild (installBuild left it on warmingBuild).
          const routingDeploy = cluster.get<K8sDeployment>(
            "deployments",
            NS,
            routingServiceDeploymentName(RELEASE),
          )!;
          routingDeploy.spec.template.spec.containers[0]!.env = [
            { name: "NEXT_BUILD_ID", value: currBuild },
            {
              name: "INTERNAL_HEADER_SECRET",
              valueFrom: {
                secretKeyRef: {
                  name: internalSecretName(RELEASE, currBuild),
                  key: INTERNAL_SECRET_KEY,
                },
              },
            },
          ];
          cluster.put("deployments", routingDeploy);

          // Optional fault injection: fail deployment delete OR corrupt deployment list.
          cluster.beforeOp = ({ verb, args }) => {
            if (failDeployDelete && verb === "delete" && args[1] === "deployment") {
              return { exitCode: 1, stdout: "", stderr: "RBAC denied deleting deployment" };
            }
            if (corruptDeployList && verb === "get" && args[1] === "deployments") {
              return { exitCode: 1, stdout: "", stderr: "apiserver temporarily unavailable" };
            }
            return undefined;
          };

          await gcSupersededResources({
            displacedBuildId: displacedBuild,
            releaseName: RELEASE,
            namespace: NS,
            buildId: currBuild,
            previousBuildId: prevBuild,
            pools,
            previousPools: pools,
            hasPortableOrigin,
            hasHealthCheckPolicy: false,
          });
          cluster.beforeOp = undefined;

          // 1. Current, previous, warming, and foreign Deployments MUST survive.
          for (const keepBuild of [currBuild, prevBuild, warmingBuild]) {
            for (const p of pools) {
              const { deployment } = poolResourceNames(RELEASE, p, keepBuild);
              expect(
                cluster.get("deployments", NS, deployment),
                `GC deleted Deployment ${deployment} belonging to non-displaced build ${keepBuild}`,
              ).toBeDefined();
            }
            expect(
              cluster.get("secrets", NS, internalSecretName(RELEASE, keepBuild)),
              `GC deleted Secret for build ${keepBuild}`,
            ).toBeDefined();
            expect(
              cluster.get("configmaps", NS, routingManifestSnapshotName(RELEASE, keepBuild)),
              `GC deleted routing manifest snapshot for build ${keepBuild}`,
            ).toBeDefined();
            expect(
              cluster.get("configmaps", NS, emitMetadataConfigMapName(RELEASE, keepBuild)),
              `GC deleted emit-metadata ConfigMap for build ${keepBuild}`,
            ).toBeDefined();
          }
          expect(cluster.get("deployments", NS, `${RELEASE}-custom-foreign`)).toBeDefined();
          expect(cluster.get("secrets", NS, foreignSecretName)).toBeDefined();

          // 2. Every surviving Deployment's referenced Secrets and ConfigMaps MUST exist!
          // (Even when displaced Deployment failed to delete — its Secret must NOT be deleted!)
          for (const deploy of cluster.list<K8sDeployment>("deployments", NS)) {
            for (const c of deploy.spec.template.spec.containers) {
              for (const e of c.env ?? []) {
                const secName = e.valueFrom?.secretKeyRef?.name;
                if (secName) {
                  expect(
                    cluster.get("secrets", NS, secName),
                    `GC deleted Secret "${secName}" still referenced by surviving Deployment "${deploy.metadata.name}"`,
                  ).toBeDefined();
                }
              }
            }
            for (const v of deploy.spec.template.spec.volumes ?? []) {
              const cmName = v.configMap?.name;
              if (cmName) {
                expect(
                  cluster.get("configmaps", NS, cmName),
                  `GC deleted ConfigMap "${cmName}" still mounted by Deployment "${deploy.metadata.name}"`,
                ).toBeDefined();
              }
            }
          }

          // 3. When no fault was injected, the displaced build's Deployment, Secret, and snapshots WERE cleaned up.
          if (!failDeployDelete && !corruptDeployList) {
            for (const p of pools) {
              const { deployment } = poolResourceNames(RELEASE, p, displacedBuild);
              expect(cluster.get("deployments", NS, deployment)).toBeUndefined();
            }
            expect(
              cluster.get("secrets", NS, internalSecretName(RELEASE, displacedBuild)),
            ).toBeUndefined();
            expect(
              cluster.get("configmaps", NS, routingManifestSnapshotName(RELEASE, displacedBuild)),
            ).toBeUndefined();
            expect(
              cluster.get("configmaps", NS, emitMetadataConfigMapName(RELEASE, displacedBuild)),
            ).toBeUndefined();
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  it("TLA replay: gc-secret GC preserves a dispatch Secret installed after its workload snapshot", async () => {
    const cluster = new InMemoryK8sCluster();
    cluster.wireMocks();
    const pools = ["ssr"];
    for (const buildId of ["build-a", "build-b"])
      cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        pools,
        defaultPool: "ssr",
        hasPortableOrigin: false,
        hasRoutingTier: false,
        createActiveServicesPointingTo: "build-b",
      });
    const steps = replaySteps("gc-secret");
    let installed = false;
    cluster.beforeOp = ({ verb, args }) => {
      if (verb === "get" && args[1] === "secrets" && !installed) {
        steps.take("readReferences");
        steps.take("installC");
        installed = true;
        cluster.installBuild({
          releaseName: RELEASE,
          namespace: NS,
          buildId: "build-c",
          pools,
          defaultPool: "ssr",
          hasPortableOrigin: false,
          hasRoutingTier: false,
        });
      }
    };
    await gcSupersededResources({
      displacedBuildId: null,
      releaseName: RELEASE,
      namespace: NS,
      buildId: "build-b",
      previousBuildId: "build-a",
      pools,
      previousPools: pools,
      hasPortableOrigin: false,
      hasHealthCheckPolicy: false,
    });
    steps.take("listSecrets");
    steps.take("prune");
    steps.done();
    expect(installed).toBe(true);
    expect(cluster.get("secrets", NS, internalSecretName(RELEASE, "build-c"))).toBeDefined();
  });

  it("GC preserves a displaced build adopted by a newer promotion before deletion", async () => {
    const cluster = new InMemoryK8sCluster();
    cluster.wireMocks();
    const pools = ["ssr"];
    for (const buildId of ["build-a", "build-b", "build-c"])
      cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        pools,
        defaultPool: "ssr",
        hasPortableOrigin: false,
        hasRoutingTier: false,
        createActiveServicesPointingTo: "build-c",
      });
    const target = poolResourceNames(RELEASE, "ssr", "build-a").deployment;
    let adopted = false;
    cluster.beforeOp = ({ verb, args }) => {
      if (verb === "delete" && args[1] === "--raw" && args[2]?.endsWith("/" + target)) {
        adopted = true;
        cluster.installBuild({
          releaseName: RELEASE,
          namespace: NS,
          buildId: "build-a",
          pools,
          defaultPool: "ssr",
          hasPortableOrigin: false,
          hasRoutingTier: false,
          createActiveServicesPointingTo: "build-a",
        });
      }
    };
    await gcSupersededResources({
      displacedBuildId: "build-a",
      releaseName: RELEASE,
      namespace: NS,
      buildId: "build-c",
      previousBuildId: "build-b",
      pools,
      previousPools: pools,
      hasPortableOrigin: false,
      hasHealthCheckPolicy: false,
    });
    expect(adopted).toBe(true);
    expect(cluster.get("deployments", NS, target)).toBeDefined();
    cluster.assertClusterInvariants({
      releaseName: RELEASE,
      namespace: NS,
      activePools: pools,
      hasPortableOrigin: false,
    });
  });

  it("GC preserves a displaced build recreated after Deployment deletion before companion cleanup", async () => {
    const cluster = new InMemoryK8sCluster();
    cluster.wireMocks();
    const pools = ["ssr"];
    for (const buildId of ["build-a", "build-b", "build-c"])
      cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId,
        pools,
        defaultPool: "ssr",
        hasPortableOrigin: false,
        hasRoutingTier: false,
        createActiveServicesPointingTo: "build-c",
      });
    const target = poolResourceNames(RELEASE, "ssr", "build-a").deployment;
    let adopted = false;
    cluster.beforeOp = ({ verb, args }) => {
      if (
        verb === "delete" &&
        args[1] === "--raw" &&
        args[2]?.endsWith("/" + poolResourceNames(RELEASE, "ssr", "build-a").hpa)
      ) {
        adopted = true;
        cluster.installBuild({
          releaseName: RELEASE,
          namespace: NS,
          buildId: "build-a",
          pools,
          defaultPool: "ssr",
          hasPortableOrigin: false,
          hasRoutingTier: false,
          createActiveServicesPointingTo: "build-a",
        });
      }
    };
    await gcSupersededResources({
      displacedBuildId: "build-a",
      releaseName: RELEASE,
      namespace: NS,
      buildId: "build-c",
      previousBuildId: "build-b",
      pools,
      previousPools: pools,
      hasPortableOrigin: false,
      hasHealthCheckPolicy: false,
    });
    expect(adopted).toBe(true);
    expect(cluster.get("deployments", NS, target)).toBeDefined();
    expect(cluster.get("hpas", NS, poolResourceNames(RELEASE, "ssr", "build-a").hpa)).toBeDefined();
    cluster.assertClusterInvariants({
      releaseName: RELEASE,
      namespace: NS,
      activePools: pools,
      hasPortableOrigin: false,
    });
  });

  it("GC never deletes a routing-manifest snapshot ConfigMap still mounted by the live routing-service Deployment", async () => {
    const cluster = new InMemoryK8sCluster();
    cluster.wireMocks();
    const pools = ["ssr"];
    const displacedBuild = "build-old";
    const prevBuild = "build-prev";
    const currBuild = "build-curr";

    for (const b of [displacedBuild, prevBuild, currBuild]) {
      cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId: b,
        pools,
        defaultPool: "ssr",
        hasPortableOrigin: false,
        hasRoutingTier: true,
        createActiveServicesPointingTo: b === currBuild ? currBuild : undefined,
      });
    }

    // Suppose the live routing-service Deployment is still mounting `displacedBuild`'s snapshot
    // ConfigMap (e.g. partial rollback/recovery or image-only revert state).
    const mountedSnapshot = routingManifestSnapshotName(RELEASE, displacedBuild);
    const routingDeploy = cluster.get<K8sDeployment>(
      "deployments",
      NS,
      routingServiceDeploymentName(RELEASE),
    )!;
    routingDeploy.spec.template.spec.volumes = [
      { name: ROUTING_MANIFEST_VOLUME_NAME, configMap: { name: mountedSnapshot } },
    ];
    cluster.put("deployments", routingDeploy);

    await gcSupersededResources({
      displacedBuildId: displacedBuild,
      releaseName: RELEASE,
      namespace: NS,
      buildId: currBuild,
      previousBuildId: prevBuild,
      pools,
      previousPools: pools,
      hasPortableOrigin: false,
      hasHealthCheckPolicy: false,
    });

    expect(
      cluster.get("configmaps", NS, mountedSnapshot),
      `GC deleted ConfigMap "${mountedSnapshot}" while live Deployment "${routingDeploy.metadata.name}" still mounts it!`,
    ).toBeDefined();
  });

  for (const order of ["before", "after"]) {
    it(
      (order === "before" ? "TLA replay: rollback-hpa " : "") +
        "delete " +
        order +
        " rollback PATCH cannot strip the serving autoscaler",
      async () => {
        const steps = order === "before" ? replaySteps("rollback-hpa") : undefined;
        const tmp = mkdtempSync(path.join(os.tmpdir(), "adapter-hpa-race-"));
        try {
          const cluster = new InMemoryK8sCluster();
          cluster.wireMocks();
          const pools = ["ssr"];
          const a = "build-a",
            b = "build-b";
          const { hpa, deployment } = poolResourceNames(RELEASE, "ssr", a);
          for (const buildId of [a, b])
            cluster.installBuild({
              releaseName: RELEASE,
              namespace: NS,
              buildId,
              pools,
              defaultPool: "ssr",
              hasPortableOrigin: false,
              hasRoutingTier: false,
              createActiveServicesPointingTo: b,
            });
          await writeState(
            tmp,
            { buildId: b, previousBuildId: a, basedOnGeneration: null },
            RELEASE,
            NS,
            { clusterOnly: true },
          );
          const state = (await readState(tmp, RELEASE, { namespace: NS, clusterOnly: true }))!;
          const api = cluster.runKubectl.bind(cluster);
          let deletion: ExecCaptureResult | undefined;
          cluster.beforeOp = async ({ verb, args, stdin: body }) => {
            if (verb === "get" && args[1] === "hpa" && args[2] === hpa) steps?.take("readOwnedHpa");
            if (verb !== "delete" || args[1] !== "--raw" || !args[2]?.endsWith("/" + hpa)) return;
            steps?.take("sendDeleteAfterStateCheck");
            // Hold the DELETE while the rollback takes ownership of the Deployment.
            cluster.beforeOp = undefined;
            cluster.runKubectl = async (inner, stdin) => {
              if (inner[0] === "scale" && inner[1] === "deployment/" + deployment)
                steps?.take("protectAndWakeA");
              if (inner[0] === "patch" && inner[1] === "service") steps?.take("switchToA");
              if (inner[0] !== "patch" || inner[1] !== "hpa" || inner[2] !== hpa)
                return api(inner, stdin);
              steps?.take("lookupAutoscaler");
              if (order === "before") {
                steps?.take("applyDelete");
                deletion = await api(args, body);
              }
              steps?.take("widenAutoscaler");
              const patch = await api(inner, stdin);
              if (order === "after") deletion = await api(args, body);
              return patch;
            };
            await runRevert({
              projectDir: tmp,
              releaseName: RELEASE,
              namespace: NS,
              currentBuildId: b,
              previousBuildId: a,
              poolNames: pools,
              currentPoolNames: pools,
              previousDeploys: makePoolDeploys(RELEASE, pools, a),
              currentDeploys: makePoolDeploys(RELEASE, pools, b),
              scalingByPool: new Map([["ssr", { min: 1, max: 3, targetCPU: 80 }]]),
              state,
              targetComposition: null,
              registry: REGISTRY,
              projectId: undefined,
              outputDir: tmp,
              cdnEnabled: false,
            });
            return deletion;
          };
          await scaleDownPreviousBuild({
            releaseName: RELEASE,
            namespace: NS,
            buildId: b,
            previousBuildId: a,
            previousPools: pools,
            expectedGeneration: state.generation!,
            stillCurrent: async () => cluster.getCommittedState(RELEASE, NS)?.state.buildId === b,
          });
          steps?.done();
          expect(deletion?.exitCode, cluster.opLog.join("\n")).toBe(order === "before" ? 0 : 1);
          if (order === "after")
            expect(
              cluster.get("hpas", NS, hpa)?.metadata.annotations?.[
                "adapter-k8s.io/rollback-hpa-fence"
              ],
            ).toBeTruthy();
          expect(cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(a);
          expect(
            cluster.getActiveServices(RELEASE, NS, pools, false)[0]?.spec.selector[
              "app.kubernetes.io/version"
            ],
          ).toBe(a);
          expect(cluster.get("hpas", NS, hpa), cluster.opLog.join("\n")).toBeDefined();
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      },
    );
  }
  it("TLA replay: selector-undo delayed undo cannot strand a retry's active Service", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "adapter-selector-race-"));
    try {
      const cluster = new InMemoryK8sCluster();
      cluster.wireMocks();
      const pools = ["ssr", "api"];
      const a = "build-a",
        b = "build-b";

      for (const buildId of [a, b])
        cluster.installBuild({
          releaseName: RELEASE,
          namespace: NS,
          buildId,
          pools,
          defaultPool: "ssr",
          hasPortableOrigin: false,
          hasRoutingTier: false,
          createActiveServicesPointingTo: b,
        });
      await writeState(
        tmp,
        { buildId: b, previousBuildId: a, basedOnGeneration: null },
        RELEASE,
        NS,
        { clusterOnly: true },
      );
      const state = (await readState(tmp, RELEASE, { namespace: NS, clusterOnly: true }))!;
      const rollback = () =>
        runRevert({
          projectDir: tmp,
          releaseName: RELEASE,
          namespace: NS,
          currentBuildId: b,
          previousBuildId: a,
          poolNames: pools,
          currentPoolNames: pools,
          previousDeploys: makePoolDeploys(RELEASE, pools, a),
          currentDeploys: makePoolDeploys(RELEASE, pools, b),
          scalingByPool: new Map(pools.map((pool) => [pool, { min: 1, max: 3, targetCPU: 80 }])),
          state,
          targetComposition: null,
          registry: REGISTRY,
          projectId: undefined,
          outputDir: tmp,
          cdnEnabled: false,
        });

      const steps = replaySteps("selector-undo");
      let patches = 0;
      cluster.beforeOp = async ({ verb, args }) => {
        if (verb !== "patch" || args[1] !== "service") return undefined;
        patches++;
        if (patches === 1) steps.take("switchFirstPool");
        if (patches === 2) {
          steps.take("secondPatchFailsAndUndoSent");
          return { exitCode: 1, stdout: "", stderr: "second Service unavailable" };
        }
        if (patches === 3) {
          // The first command has sent its undo. Let the retry finish first.
          steps.take("retrySnapshotsMixedSelectors");
          cluster.beforeOp = ({ verb, args }) => {
            if (verb === "patch" && args[1] === "service") {
              steps.take(
                args[2] === "rel-ssr" ? "retryAdoptsFirstPool" : "retrySwitchesSecondPool",
              );
            }
          };
          await rollback();
          steps.take("retryCommitsAndScalesDown");
          expect(cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(a);
          const outgoing = poolResourceNames(RELEASE, "ssr", b).deployment;
          expect(cluster.get<K8sDeployment>("deployments", NS, outgoing)?.spec.replicas).toBe(0);
          steps.take("delayedUndo");
        }
        return undefined;
      };
      await expect(rollback()).rejects.toBeInstanceOf(CutoverExitError);
      steps.done();
      expect(patches).toBe(3);
      expect(cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(a);
      cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: pools,
        hasPortableOrigin: false,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("delayed recovery keeps the routing tier on the committed retry", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "adapter-selector-race-"));
    try {
      const cluster = new InMemoryK8sCluster();
      cluster.wireMocks();
      const pools = ["ssr", "api"];
      const a = "build-a",
        b = "build-b";

      for (const buildId of [a, b])
        cluster.installBuild({
          releaseName: RELEASE,
          namespace: NS,
          buildId,
          pools,
          defaultPool: "ssr",
          hasPortableOrigin: false,
          hasRoutingTier: true,
          createActiveServicesPointingTo: b,
        });
      await writeState(
        tmp,
        { buildId: b, previousBuildId: a, basedOnGeneration: null },
        RELEASE,
        NS,
        { clusterOnly: true },
      );
      const state = (await readState(tmp, RELEASE, { namespace: NS, clusterOnly: true }))!;
      const rollback = () =>
        runRevert({
          projectDir: tmp,
          releaseName: RELEASE,
          namespace: NS,
          currentBuildId: b,
          previousBuildId: a,
          poolNames: pools,
          currentPoolNames: pools,
          previousDeploys: makePoolDeploys(RELEASE, pools, a),
          currentDeploys: makePoolDeploys(RELEASE, pools, b),
          scalingByPool: new Map(pools.map((pool) => [pool, { min: 1, max: 3, targetCPU: 80 }])),
          state,
          targetComposition: null,
          registry: REGISTRY,
          projectId: undefined,
          outputDir: tmp,
          cdnEnabled: false,
        });

      const steps = replaySteps("selector-undo");
      let patches = 0;
      cluster.beforeOp = async ({ verb, args }) => {
        if (verb !== "patch" || args[1] !== "service") return undefined;
        patches++;
        if (patches === 1) steps.take("switchFirstPool");
        if (patches === 2) {
          steps.take("secondPatchFailsAndUndoSent");
          return { exitCode: 1, stdout: "", stderr: "second Service unavailable" };
        }
        if (patches === 3) {
          // The first command has sent its undo. Let the retry finish first.
          steps.take("retrySnapshotsMixedSelectors");
          cluster.beforeOp = ({ verb, args }) => {
            if (verb === "patch" && args[1] === "service") {
              steps.take(
                args[2] === "rel-ssr" ? "retryAdoptsFirstPool" : "retrySwitchesSecondPool",
              );
            }
          };
          await rollback();
          steps.take("retryCommitsAndScalesDown");
          expect(cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(a);
          const outgoing = poolResourceNames(RELEASE, "ssr", b).deployment;
          expect(cluster.get<K8sDeployment>("deployments", NS, outgoing)?.spec.replicas).toBe(0);
          steps.take("delayedUndo");
        }
        return undefined;
      };
      await expect(rollback()).rejects.toBeInstanceOf(CutoverExitError);
      steps.done();
      expect(patches).toBe(3);
      expect(cluster.getCommittedState(RELEASE, NS)?.state.buildId).toBe(a);
      expect(
        cluster.get<K8sDeployment>("deployments", NS, routingServiceDeploymentName(RELEASE))?.spec
          .template.metadata.labels["app.kubernetes.io/version"],
      ).toBe(a);
      cluster.assertClusterInvariants({
        releaseName: RELEASE,
        namespace: NS,
        activePools: pools,
        hasPortableOrigin: false,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rollback state write preserves valid poolScaling schema (isAdapterState) even when prior state carries extra poolScaling keys", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-revert-scaling-"));
    try {
      const cluster = new InMemoryK8sCluster();
      cluster.wireMocks();
      const pools = ["ssr"];
      const buildA = "build-a";
      const buildB = "build-b";
      const buildOld = "build-old";

      cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId: buildA,
        pools,
        defaultPool: "ssr",
        hasPortableOrigin: false,
        hasRoutingTier: false,
      });
      cluster.installBuild({
        releaseName: RELEASE,
        namespace: NS,
        buildId: buildB,
        pools,
        defaultPool: "ssr",
        hasPortableOrigin: false,
        hasRoutingTier: false,
        createActiveServicesPointingTo: buildB,
      });

      const initialState: AdapterState = {
        buildId: buildB,
        previousBuildId: buildA,
        generation: 3,
        poolTopologies: {
          [buildOld]: ["ssr"],
          [buildA]: ["ssr"],
          [buildB]: ["ssr"],
        },
        poolScaling: {
          [buildOld]: { ssr: { min: 1, max: 3, targetCPU: 80 } },
          [buildA]: { ssr: { min: 1, max: 3, targetCPU: 80 } },
          [buildB]: { ssr: { min: 1, max: 3, targetCPU: 80 } },
        },
      };
      // Write valid initial state to cluster CM (all 3 keys exist in both poolTopologies & poolScaling).
      const { generation: _g, ...body } = initialState;
      await writeState(tmpDir, { ...body, basedOnGeneration: null }, RELEASE, NS, {
        clusterOnly: true,
      });
      const readBefore = (await readState(tmpDir, RELEASE, {
        namespace: NS,
        clusterOnly: true,
      }))!;

      await runRevert({
        projectDir: tmpDir,
        releaseName: RELEASE,
        namespace: NS,
        currentBuildId: buildB,
        previousBuildId: buildA,
        poolNames: ["ssr"],
        currentPoolNames: ["ssr"],
        previousDeploys: makePoolDeploys(RELEASE, ["ssr"], buildA),
        currentDeploys: makePoolDeploys(RELEASE, ["ssr"], buildB),
        scalingByPool: new Map([["ssr", { min: 1, max: 3, targetCPU: 80 }]]),
        state: readBefore,
        targetComposition: null,
        registry: REGISTRY,
        projectId: undefined,
        outputDir: tmpDir,
        cdnEnabled: false,
      });

      // The state written by runRevert MUST remain readable by readState (not fail isAdapterState
      // because poolTopologies was pruned to [A, B] while poolScaling kept buildOld)!
      const readAfter = await readState(tmpDir, RELEASE, { namespace: NS, clusterOnly: true });
      expect(readAfter?.buildId).toBe(buildA);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
