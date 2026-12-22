// Stateful fast-check property suite for the managed-cache lifecycle:
//   - claimManagedCacheIdentity / readManagedCacheIdentity / deleteManagedCacheIdentity
//   - provisionMemorystore (fail-closed describeInstance, retry convergence)
//   - cleanupManagedCache (pre-delete claim snapshot + UID/RV precondition)
//   - runInit + generateInfrastructureJson (re-init cache state preservation)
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

import {
  claimManagedCacheIdentity,
  withManagedCacheOperation,
  managedCacheIdentityName,
  readManagedCacheIdentity,
} from "../../src/cli/cache-identity.js";
import { execCapture, execCaptureStdin, type ExecCaptureResult } from "../../src/cli/exec.js";
import { replaySteps } from "../verification/model-mutations/replay.js";
import { runInit } from "../../src/cli/init.js";
import { cleanupManagedCache } from "../../src/cli/managed-cache-cleanup.js";
import {
  CACHE_OWNER_LABEL_KEY,
  buildDeleteMemorystoreCommand,
  cacheInstanceName,
  cacheOwnerFingerprint,
  provisionMemorystore,
} from "../../src/cli/provision-cache.js";
import { generateInfrastructureJson } from "../../src/cli/scaffold.js";

const RELEASE = "prop-app";
const NAMESPACE = "apps";
const CLUSTER = `${RELEASE}-cluster`;

interface CacheCoord {
  projectId: string;
  region: string;
}

const COORD_A: CacheCoord = { projectId: "proj-alpha", region: "us-central1" };
const COORD_B: CacheCoord = { projectId: "proj-beta", region: "europe-west1" };

interface SimulatedClaim {
  projectId: string;
  region: string;
  uid: string;
  resourceVersion: string;
  labels: Record<string, string>;
}

interface SimulatedCloudInstance {
  name: string;
  projectId: string;
  region: string;
  state: "READY";
  host: string;
  port: number;
  owner: string;
}

type DescribeFault = "none" | "scoped-timeout" | "scoped-empty" | "legacy-timeout";

interface LifecycleWorld {
  tmpDir: string;
  infraPath: string;
  claim: SimulatedClaim | null;
  operationUid: string | null;
  nextUid: number;
  nextRv: number;
  cloud: Map<string, SimulatedCloudInstance>;
  createAttemptsByKey: Map<string, number>;
  duplicateCreateDetected: boolean;
  describeFault: DescribeFault;
  cloudDeleteFails: boolean;
  k8sDeleteRbacDenied: boolean;
  replaceClaimDuringNextCloudDelete: CacheCoord | null;
}

function cloudKey(projectId: string, region: string, name: string): string {
  return `${projectId}/${region}/${name}`;
}

function readLocalInfra(infraPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(infraPath, "utf-8")) as Record<string, unknown>;
}

function createWorld(): LifecycleWorld {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-cache-prop-"));
  const adapterDir = path.join(tmpDir, ".k8s-adapter");
  mkdirSync(adapterDir, { recursive: true });
  const infraPath = path.join(adapterDir, "infrastructure.json");
  writeFileSync(
    infraPath,
    generateInfrastructureJson({
      projectId: COORD_A.projectId,
      region: COORD_A.region,
      hosts: ["app.example.com"],
      gcsBucket: "prop-app-static",
      containerRegistry: "us-central1-docker.pkg.dev/proj-alpha/nextjs",
      gatewayName: `${RELEASE}-gateway`,
      routeExtensionName: `${RELEASE}-route-ext`,
      releaseName: RELEASE,
      namespace: NAMESPACE,
    }),
  );

  const world: LifecycleWorld = {
    tmpDir,
    infraPath,
    claim: null,
    operationUid: null,
    nextUid: 1,
    nextRv: 1,
    cloud: new Map(),
    createAttemptsByKey: new Map(),
    duplicateCreateDetected: false,
    describeFault: "none",
    cloudDeleteFails: false,
    k8sDeleteRbacDenied: false,
    replaceClaimDuringNextCloudDelete: null,
  };

  installWorldMocks(world);
  return world;
}

function installWorldMocks(world: LifecycleWorld): void {
  const claimName = managedCacheIdentityName(RELEASE);
  const rawClaimPath = `/api/v1/namespaces/${NAMESPACE}/configmaps/${claimName}`;
  const legacyName = cacheInstanceName(RELEASE);

  const flagValue = (args: string[], flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  vi.mocked(execCapture).mockImplementation(async (cmd, args): Promise<ExecCaptureResult> => {
    // --- kubectl ---
    if (cmd === "kubectl") {
      if (args[0] === "get" && args[1] === "configmap" && args[2] === claimName) {
        if (!world.claim) return { exitCode: 0, stdout: "", stderr: "" };
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: {
              name: claimName,
              namespace: NAMESPACE,
              uid: world.claim.uid,
              resourceVersion: world.claim.resourceVersion,
              labels: world.claim.labels,
            },
            data: {
              projectId: world.claim.projectId,
              region: world.claim.region,
            },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    // --- gcloud ---
    if (cmd === "gcloud") {
      // Redis Memorystore operations
      if (args[0] === "redis" && args[1] === "instances") {
        const op = args[2];
        const name = args[3]!;
        const region = flagValue(args, "--region")!;
        const projectId = flagValue(args, "--project")!;
        const key = cloudKey(projectId, region, name);

        if (op === "describe") {
          const fmt = args.find((a) => a.startsWith("--format=")) ?? "";
          if (fmt.includes("value(state,host,port)")) {
            if (name !== legacyName && world.describeFault === "scoped-timeout") {
              return { exitCode: 1, stdout: "", stderr: "ERROR: DEADLINE_EXCEEDED: timed out" };
            }
            if (name !== legacyName && world.describeFault === "scoped-empty") {
              return { exitCode: 0, stdout: "  \n", stderr: "" };
            }
            if (name === legacyName && world.describeFault === "legacy-timeout") {
              return { exitCode: 1, stdout: "", stderr: "dial tcp: i/o timeout" };
            }
            const inst = world.cloud.get(key);
            if (!inst) {
              return { exitCode: 1, stdout: "", stderr: "NOT_FOUND: instance was not found" };
            }
            return { exitCode: 0, stdout: `${inst.state} ${inst.host} ${inst.port}`, stderr: "" };
          }
          if (fmt.includes("authEnabled")) {
            const inst = world.cloud.get(key);
            if (!inst) return { exitCode: 1, stdout: "", stderr: "NOT_FOUND" };
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                authEnabled: true,
                transitEncryptionMode: "SERVER_AUTHENTICATION",
                memorySizeGb: 1,
                tier: "BASIC",
                authorizedNetwork: `projects/${projectId}/global/networks/default`,
                connectMode: "DIRECT_PEERING",
                labels: { [CACHE_OWNER_LABEL_KEY]: inst.owner },
              }),
              stderr: "",
            };
          }
          if (fmt.includes("serverCaCerts")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                serverCaCerts: [{ cert: "-----BEGIN CERTIFICATE-----\n" }],
              }),
              stderr: "",
            };
          }
          if (fmt.includes("json(labels)")) {
            const inst = world.cloud.get(key);
            if (!inst) {
              return { exitCode: 1, stdout: "", stderr: "NOT_FOUND: instance was not found" };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ labels: { [CACHE_OWNER_LABEL_KEY]: inst.owner } }),
              stderr: "",
            };
          }
        }

        if (op === "get-auth-string") {
          return { exitCode: 0, stdout: "mock-auth-token\n", stderr: "" };
        }

        if (op === "create") {
          if (world.cloud.has(key) || world.cloud.size > 0) {
            world.duplicateCreateDetected = true;
          }
          world.createAttemptsByKey.set(key, (world.createAttemptsByKey.get(key) ?? 0) + 1);
          const labelArg = args.find((a) => a.startsWith(`--labels=${CACHE_OWNER_LABEL_KEY}=`));
          const owner = labelArg ? labelArg.split("=")[2]! : "";
          world.cloud.set(key, {
            name,
            projectId,
            region,
            state: "READY",
            host: "10.1.0.1",
            port: 6379,
            owner,
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        }

        if (op === "delete") {
          if (world.cloudDeleteFails) {
            return { exitCode: 1, stdout: "", stderr: "DEADLINE_EXCEEDED: delete timed out" };
          }
          world.cloud.delete(key);
          // Simulate a concurrent host releasing the old claim and installing a fresh
          // replacement claim while this cleanup's slow cloud delete was in flight.
          if (world.replaceClaimDuringNextCloudDelete) {
            const replacement = world.replaceClaimDuringNextCloudDelete;
            world.replaceClaimDuringNextCloudDelete = null;
            world.claim = {
              projectId: replacement.projectId,
              region: replacement.region,
              uid: `uid-${world.nextUid++}`,
              resourceVersion: String(world.nextRv++),
              labels: {
                "app.kubernetes.io/name": RELEASE,
                "app.kubernetes.io/component": "managed-cache-identity",
                "adapter-k8s.dev/release": RELEASE,
              },
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      }

      // All other gcloud calls (used by runInit / services enable) succeed idempotently.
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    return { exitCode: 0, stdout: "", stderr: "" };
  });

  vi.mocked(execCaptureStdin).mockImplementation(
    async (cmd, args, stdin): Promise<ExecCaptureResult> => {
      const operationName = RELEASE + "-cache-operation";
      if (
        cmd === "kubectl" &&
        args[0] === "create" &&
        JSON.parse(stdin).metadata.name === operationName
      ) {
        if (world.operationUid) return { exitCode: 1, stdout: "", stderr: "AlreadyExists" };
        world.operationUid = "op-" + world.nextUid++;
        return { exitCode: 0, stdout: world.operationUid, stderr: "" };
      }
      if (
        cmd === "kubectl" &&
        args[0] === "delete" &&
        args[2] === "/api/v1/namespaces/" + NAMESPACE + "/configmaps/" + operationName
      ) {
        if (JSON.parse(stdin).preconditions.uid !== world.operationUid)
          return { exitCode: 1, stdout: "", stderr: "Conflict" };
        world.operationUid = null;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === "kubectl" && args[0] === "create" && args[1] === "-f") {
        if (world.claim) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Error from server (AlreadyExists): configmaps "${claimName}" already exists`,
          };
        }
        const manifest = JSON.parse(stdin) as {
          metadata: { labels: Record<string, string> };
          data: { projectId: string; region: string };
        };
        world.claim = {
          projectId: manifest.data.projectId,
          region: manifest.data.region,
          uid: `uid-${world.nextUid++}`,
          resourceVersion: String(world.nextRv++),
          labels: manifest.metadata.labels,
        };
        return { exitCode: 0, stdout: `configmap/${claimName} created\n`, stderr: "" };
      }

      if (
        cmd === "kubectl" &&
        args[0] === "delete" &&
        args[1] === "--raw" &&
        args[2] === rawClaimPath
      ) {
        if (world.k8sDeleteRbacDenied) {
          return { exitCode: 1, stdout: "", stderr: "Error from server (Forbidden): RBAC denied" };
        }
        if (!world.claim) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Error from server (NotFound): configmaps "${claimName}" not found`,
          };
        }
        const opts = JSON.parse(stdin) as {
          preconditions?: { uid?: string; resourceVersion?: string };
        };
        const preUid = opts.preconditions?.uid;
        const preRv = opts.preconditions?.resourceVersion;
        if (
          (preUid && preUid !== world.claim.uid) ||
          (preRv && preRv !== world.claim.resourceVersion)
        ) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Error from server (Conflict): UID/RV precondition failed (wanted uid=${preUid} rv=${preRv}, current uid=${world.claim.uid} rv=${world.claim.resourceVersion})`,
          };
        }
        world.claim = null;
        return { exitCode: 0, stdout: '{"status":"Success"}', stderr: "" };
      }

      return { exitCode: 0, stdout: "", stderr: "" };
    },
  );
}

function assertWorldInvariants(world: LifecycleWorld): void {
  // 1. At most one paid Memorystore instance exists for the release across all coordinates.
  expect(world.cloud.size).toBeLessThanOrEqual(1);

  // 2. No duplicate create ever fired while a paid instance already existed.
  expect(world.duplicateCreateDetected).toBe(false);

  // 3. Local infrastructure.json cache markers are always well-formed (paired coords; pending
  //    never exists without coords).
  const infra = readLocalInfra(world.infraPath);
  const hasProject = typeof infra.cacheProjectId === "string";
  const hasRegion = typeof infra.cacheRegion === "string";
  expect(hasProject).toBe(hasRegion);
  if (infra.cacheProvisioningPending !== undefined) {
    expect(infra.cacheProvisioningPending).toBe("true");
    expect(hasProject && hasRegion).toBe(true);
  }

  // 4. Every live billable cloud instance remains discoverable via either the cluster claim
  //    or durable local infrastructure.json coordinates.
  for (const inst of world.cloud.values()) {
    const claimMatches =
      world.claim !== null &&
      world.claim.projectId === inst.projectId &&
      world.claim.region === inst.region;
    const infraMatches =
      infra.cacheProjectId === inst.projectId && infra.cacheRegion === inst.region;
    expect(claimMatches || infraMatches).toBe(true);
  }
}

interface Model {
  localCoord: CacheCoord | null;
  localPending: boolean;
}

class ProvisionCmd implements fc.AsyncCommand<Model, LifecycleWorld> {
  constructor(
    readonly coord: CacheCoord,
    readonly describeFault: DescribeFault,
  ) {}
  check(): boolean {
    return true;
  }
  async run(model: Model, world: LifecycleWorld): Promise<void> {
    world.describeFault = this.describeFault;
    const infra = readLocalInfra(world.infraPath);

    // Mirror deploy.ts guard: refuse coordinate mismatch against durable local infra.
    if (
      typeof infra.cacheRegion === "string" &&
      (infra.cacheRegion !== this.coord.region || infra.cacheProjectId !== this.coord.projectId)
    ) {
      assertWorldInvariants(world);
      return;
    }

    let claimed = false;
    try {
      await claimManagedCacheIdentity(RELEASE, NAMESPACE, this.coord);
      claimed = true;
    } catch {
      // Conflicting cluster claim must block before any local/cloud mutation.
      expect(world.claim).not.toBeNull();
      expect(
        world.claim!.projectId !== this.coord.projectId ||
          world.claim!.region !== this.coord.region,
      ).toBe(true);
    }

    if (claimed) {
      if (!infra.cacheRegion) {
        infra.cacheProjectId = this.coord.projectId;
        infra.cacheRegion = this.coord.region;
        infra.cacheProvisioningPending = "true";
        writeFileSync(world.infraPath, JSON.stringify(infra, null, 2));
        model.localCoord = this.coord;
        model.localPending = true;
      }

      const createsBefore = Array.from(world.createAttemptsByKey.values()).reduce(
        (a, b) => a + b,
        0,
      );
      const instanceAlreadyExisted = world.cloud.size > 0;
      let provisioned = false;
      try {
        await provisionMemorystore({
          projectId: this.coord.projectId,
          region: this.coord.region,
          releaseName: RELEASE,
          clusterName: CLUSTER,
          namespace: NAMESPACE,
          auth: true,
          log: () => {},
        });
        provisioned = true;
      } catch {
        // Transient describe errors MUST fail closed without ever invoking instances create.
        const createsAfter = Array.from(world.createAttemptsByKey.values()).reduce(
          (a, b) => a + b,
          0,
        );
        expect(createsAfter).toBe(createsBefore);
      }

      if (provisioned) {
        // If a transient describe error was injected on an absent instance, it MUST NOT succeed.
        if (!instanceAlreadyExisted && this.describeFault !== "none") {
          throw new Error(`provisionMemorystore succeeded despite fault=${this.describeFault}`);
        }
        if (infra.cacheProvisioningPending) {
          delete infra.cacheProvisioningPending;
          writeFileSync(world.infraPath, JSON.stringify(infra, null, 2));
          model.localPending = false;
        }
      }
    }

    world.describeFault = "none";
    assertWorldInvariants(world);
  }
  toString(): string {
    return `Provision(${this.coord.projectId}/${this.coord.region}, fault=${this.describeFault})`;
  }
}

class ReinitCmd implements fc.AsyncCommand<Model, LifecycleWorld> {
  constructor(readonly initCoord: CacheCoord) {}
  check(): boolean {
    return true;
  }
  async run(model: Model, world: LifecycleWorld): Promise<void> {
    const before = readLocalInfra(world.infraPath);
    await runInit({
      projectId: this.initCoord.projectId,
      region: this.initCoord.region,
      hosts: ["app.example.com"],
      bucket: "prop-app-static",
      registry: `${this.initCoord.region}-docker.pkg.dev/${this.initCoord.projectId}/nextjs`,
      releaseName: RELEASE,
      namespace: NAMESPACE,
      projectDir: world.tmpDir,
      iamRetryDelayMs: 0,
    });
    const after = readLocalInfra(world.infraPath);

    // Re-init MUST preserve cacheProjectId, cacheRegion, and cacheProvisioningPending verbatim.
    expect(after.cacheProjectId).toBe(before.cacheProjectId);
    expect(after.cacheRegion).toBe(before.cacheRegion);
    expect(after.cacheProvisioningPending).toBe(before.cacheProvisioningPending);
    expect(after.cacheProjectId).toBe(model.localCoord?.projectId);
    expect(after.cacheRegion).toBe(model.localCoord?.region);
    expect(after.cacheProvisioningPending === "true").toBe(model.localPending);

    assertWorldInvariants(world);
  }
  toString(): string {
    return `Reinit(${this.initCoord.projectId}/${this.initCoord.region})`;
  }
}

class CleanupCmd implements fc.AsyncCommand<Model, LifecycleWorld> {
  constructor(
    readonly cloudDeleteFails: boolean,
    readonly k8sDeleteRbacDenied: boolean,
    readonly replaceClaimDuringCloudDelete: CacheCoord | null,
  ) {}
  check(model: Readonly<Model>): boolean {
    return model.localCoord !== null;
  }
  async run(model: Model, world: LifecycleWorld): Promise<void> {
    const coord = model.localCoord!;
    const tenant = {
      projectId: coord.projectId,
      clusterName: CLUSTER,
      namespace: NAMESPACE,
      releaseName: RELEASE,
    };
    const scopedName = cacheInstanceName(RELEASE, tenant);
    const owner = cacheOwnerFingerprint(tenant);
    const infra = readLocalInfra(world.infraPath);

    const claimExistedBefore = world.claim !== null;
    const cloudExistedBefore = world.cloud.has(cloudKey(coord.projectId, coord.region, scopedName));

    world.cloudDeleteFails = this.cloudDeleteFails;
    world.k8sDeleteRbacDenied = this.k8sDeleteRbacDenied;
    world.replaceClaimDuringNextCloudDelete =
      cloudExistedBefore && !this.cloudDeleteFails ? this.replaceClaimDuringCloudDelete : null;

    const result = await cleanupManagedCache({
      releaseName: RELEASE,
      namespace: NAMESPACE,
      deletion: buildDeleteMemorystoreCommand(RELEASE, coord.region, coord.projectId, tenant),
      ownership: {
        instanceName: scopedName,
        projectId: coord.projectId,
        region: coord.region,
        expectedOwner: owner,
      },
      infrastructure: infra as {
        cacheProjectId?: string;
        cacheRegion?: string;
        cacheProvisioningPending?: string;
      },
      infrastructurePath: world.infraPath,
    });

    world.cloudDeleteFails = false;
    world.k8sDeleteRbacDenied = false;
    world.replaceClaimDuringNextCloudDelete = null;

    if (cloudExistedBefore && this.cloudDeleteFails) {
      expect(result.status).toBe("cloud-delete-failed");
      // The simulated timeout resolves without deleting the instance. Model
      // operator recovery after verifying provider quiescence before retry.
      expect(world.operationUid).not.toBeNull();
      world.operationUid = null;
      // Local coordinates MUST remain intact for retry.
      expect(readLocalInfra(world.infraPath).cacheRegion).toBe(coord.region);
    } else if (
      cloudExistedBefore &&
      this.replaceClaimDuringCloudDelete !== null &&
      claimExistedBefore
    ) {
      // A replacement claim appeared during cloud delete (with a fresh UID/RV — even if same
      // coordinates!). Stale cleanup MUST fail closed with 409 Conflict and leave the replacement
      // claim intact!
      expect(result.status).toBe("identity-delete-failed");
      expect(world.claim).not.toBeNull();
      expect(world.claim!.projectId).toBe(this.replaceClaimDuringCloudDelete.projectId);
      expect(world.claim!.region).toBe(this.replaceClaimDuringCloudDelete.region);
    } else if (
      cloudExistedBefore &&
      this.replaceClaimDuringCloudDelete !== null &&
      !claimExistedBefore
    ) {
      // No claim existed when cleanup started (snapshot === null): cleanup MUST NOT delete the
      // newly created replacement claim that appeared during cloud delete!
      expect(world.claim).not.toBeNull();
      expect(world.claim!.projectId).toBe(this.replaceClaimDuringCloudDelete.projectId);
      expect(world.claim!.region).toBe(this.replaceClaimDuringCloudDelete.region);
      if (result.status === "cleared") {
        model.localCoord = null;
        model.localPending = false;
      }
    } else if (result.status === "cleared") {
      model.localCoord = null;
      model.localPending = false;
      const after = readLocalInfra(world.infraPath);
      expect(after).not.toHaveProperty("cacheProjectId");
      expect(after).not.toHaveProperty("cacheRegion");
      expect(after).not.toHaveProperty("cacheProvisioningPending");
    }

    assertWorldInvariants(world);
  }
  toString(): string {
    return `Cleanup(cloudFail=${this.cloudDeleteFails}, rbacFail=${this.k8sDeleteRbacDenied}, race=${
      this.replaceClaimDuringCloudDelete
        ? `${this.replaceClaimDuringCloudDelete.projectId}/${this.replaceClaimDuringCloudDelete.region}`
        : "none"
    })`;
  }
}

describe("managed-cache lifecycle stateful properties", () => {
  const createdDirs: string[] = [];

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  const provision = (coord: CacheCoord) =>
    withManagedCacheOperation(RELEASE, NAMESPACE, "provision", async (setWritePending) => {
      await claimManagedCacheIdentity(RELEASE, NAMESPACE, coord);
      return provisionMemorystore({
        ...coord,
        releaseName: RELEASE,
        clusterName: CLUSTER,
        namespace: NAMESPACE,
        auth: true,
        setWritePending,
        log: () => {},
      });
    });

  const cleanupR1 = () => {
    const tenant = {
      projectId: COORD_A.projectId,
      clusterName: CLUSTER,
      namespace: NAMESPACE,
      releaseName: RELEASE,
    };
    return cleanupManagedCache({
      releaseName: RELEASE,
      namespace: NAMESPACE,
      deletion: buildDeleteMemorystoreCommand(RELEASE, COORD_A.region, COORD_A.projectId, tenant),
      ownership: {
        ...COORD_A,
        instanceName: cacheInstanceName(RELEASE, tenant),
        expectedOwner: cacheOwnerFingerprint(tenant),
      },
    });
  };

  it("TLA replay: claim-reuse serializes same-coordinate retries with cleanup", async () => {
    const steps = replaySteps("claim-reuse");
    const world = createWorld();
    createdDirs.push(world.tmpDir);
    // Simulate a retry after the provider is gone but the old claim remains.
    await claimManagedCacheIdentity(RELEASE, NAMESPACE, COORD_A);
    const prior = world.claim;
    const capture = vi.mocked(execCapture).getMockImplementation()!;
    vi.mocked(execCapture).mockImplementation(async (cmd, args, opts) => {
      const reply = await capture(cmd, args, opts);
      if (cmd === "gcloud" && args[2] === "describe" && steps.peek() === "observeProviderAbsent") {
        steps.take("observeProviderAbsent");
        expect(reply.stderr).toContain("NOT_FOUND");
        steps.take("reuseSameClaim");
        await expect(provision(COORD_A)).rejects.toThrow(/AlreadyExists/);
        expect(world.claim).toEqual(prior);
        expect(world.cloud.size).toBe(0);
      }
      return reply;
    });
    steps.take("readClaimForCleanup");
    const cleanup = await cleanupR1();
    steps.take("deleteObservedClaim");
    expect(cleanup.status).toBe("cleared");
    expect(world.claim).toBeNull();
    // The rejected operation must restart at claim acquisition. It cannot
    // resume with the stale claim after the cleanup has completed.
    steps.take("describeBeforeCreate");
    steps.take("submitCreate");
    await provision(COORD_A);
    steps.take("createR1");
    expect(world.claim?.uid).not.toBe(prior?.uid);
    steps.take("claimAndCreateR2");
    await expect(provision({ ...COORD_A, region: COORD_B.region })).rejects.toThrow(
      /already claims/,
    );
    expect([...world.cloud.values()].map((v) => v.region)).toEqual([COORD_A.region]);
    expect(world.operationUid).toBeNull();
    steps.done();
  });

  it("blocks cleanup during a create and after an ambiguous provider timeout", async () => {
    const world = createWorld();
    createdDirs.push(world.tmpDir);
    const capture = vi.mocked(execCapture).getMockImplementation()!;
    vi.mocked(execCapture).mockImplementation(async (cmd, args, opts) => {
      if (cmd === "gcloud" && args[2] === "create") {
        expect((await cleanupR1()).status).toBe("cloud-delete-failed");
        return { exitCode: 124, timedOut: true, stdout: "", stderr: "timed out" };
      }
      return capture(cmd, args, opts);
    });
    await expect(provision(COORD_A)).rejects.toThrow(/timed out/);
    expect(world.operationUid).not.toBeNull();
    expect((await cleanupR1()).status).toBe("cloud-delete-failed");
    await expect(provision(COORD_B)).rejects.toThrow(/AlreadyExists/);
    expect(world.claim).toMatchObject(COORD_A);
  });

  for (const name of ["managed-cache-snapshot", "managed-cache"] as const) {
    it(`TLA replay: ${name} preserves a concurrent claim change`, async () => {
      const steps = replaySteps(name);
      const world = createWorld();
      createdDirs.push(world.tmpDir);
      const model: Model = { localCoord: null, localPending: false };
      if (steps.peek() === "h1ClaimR1") {
        // ProvisionCmd implements these three actions as one host operation.
        steps.take("h1ClaimR1");
        steps.take("h1WritePendingInfra");
        steps.take("h1DescribeTransientError");
        await new ProvisionCmd(COORD_A, "scoped-timeout").run(model, world);
        expect(model.localPending).toBe(true);
        expect(world.claim).toMatchObject(COORD_A);
        steps.take("cleanSnapshotBeforeCloudDelete");
      }

      // Interleave the second host at the provider response boundary. The
      // first host chooses its own snapshot point, even if the mutant read late.
      const capture = vi.mocked(execCapture).getMockImplementation()!;
      let concurrentClaim: SimulatedClaim | null = null;
      vi.mocked(execCapture).mockImplementation(async (cmd, args, opts) => {
        const reply = await capture(cmd, args, opts);
        if (cmd === "gcloud" && args[2] === "describe") {
          expect(reply.stderr).toContain("NOT_FOUND");
          if (steps.peek() === "observeAbsent") {
            steps.take("observeAbsent");
            steps.take("claimAfterAbsence");
            expect(world.claim).toBeNull();
            await claimManagedCacheIdentity(RELEASE, NAMESPACE, COORD_A);
            steps.take("readClaim"); // internal action of the faulty model
          } else {
            steps.take("cleanDeleteCloudR1");
            steps.take("editClaimAfterCloudDelete");
            world.claim!.resourceVersion = String(world.nextRv++);
          }
          concurrentClaim = { ...world.claim! };
        }
        return reply;
      });

      const tenant = {
        projectId: COORD_A.projectId,
        clusterName: CLUSTER,
        namespace: NAMESPACE,
        releaseName: RELEASE,
      };
      const result = await cleanupManagedCache({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        deletion: buildDeleteMemorystoreCommand(RELEASE, COORD_A.region, COORD_A.projectId, tenant),
        ownership: {
          instanceName: cacheInstanceName(RELEASE, tenant),
          ...COORD_A,
          expectedOwner: cacheOwnerFingerprint(tenant),
        },
        infrastructure: readLocalInfra(world.infraPath),
        infrastructurePath: world.infraPath,
      });
      expect(concurrentClaim).not.toBeNull();
      expect(world.claim).toEqual(concurrentClaim);
      if (name === "managed-cache") {
        steps.take("cleanDeleteClaimPreconditioned");
        expect(result.status).toBe("identity-delete-failed");
        expect(readLocalInfra(world.infraPath).cacheProvisioningPending).toBe("true");
      } else {
        steps.take("finishCleanup");
        expect(result).toEqual({ status: "cleared", cloudAlreadyAbsent: true });
      }
      steps.done();
      assertWorldInvariants(world);
    });
  }

  it.prop(
    [
      fc.commands(
        [
          fc
            .tuple(
              fc.constantFrom(COORD_A, COORD_B),
              fc.constantFrom<DescribeFault>(
                "none",
                "none",
                "scoped-timeout",
                "scoped-empty",
                "legacy-timeout",
              ),
            )
            .map(([coord, fault]) => new ProvisionCmd(coord, fault)),
          fc.constantFrom(COORD_A, COORD_B).map((coord) => new ReinitCmd(coord)),
          fc
            .tuple(
              fc.boolean(),
              fc.boolean(),
              fc.constantFrom<CacheCoord | null>(null, null, COORD_A, COORD_B),
            )
            .map(([cloudFail, rbacFail, race]) => new CleanupCmd(cloudFail, rbacFail, race)),
        ],
        { maxCommands: 12 },
      ),
    ],
    { numRuns: 45 },
  )(
    "preserves single-cache exclusion, discoverability across re-init/crashes, and UID/RV claim protection",
    async (cmds) => {
      const world = createWorld();
      createdDirs.push(world.tmpDir);
      const model: Model = { localCoord: null, localPending: false };

      await fc.asyncModelRun(() => ({ model, real: world }), cmds);
      assertWorldInvariants(world);

      // Final read consistency check against K8s claim.
      const observedClaim = await readManagedCacheIdentity(RELEASE, NAMESPACE);
      if (world.claim === null) {
        expect(observedClaim).toBeNull();
      } else {
        expect(observedClaim).toEqual({
          projectId: world.claim.projectId,
          region: world.claim.region,
          uid: world.claim.uid,
          resourceVersion: world.claim.resourceVersion,
        });
      }
    },
  );

  it.prop(
    [
      fc.constantFrom(
        "ERROR: DEADLINE_EXCEEDED: timed out",
        "PERMISSION_DENIED: caller lacks redis.instances.get",
        "dial tcp 10.0.0.1:443: i/o timeout",
        "INTERNAL: 503 service unavailable",
        "",
      ),
      fc.boolean(),
    ],
    { numRuns: 30 },
  )(
    "never creates a duplicate scoped instance when legacy describe fails transiently",
    async (stderr, emptyStdoutOnZero) => {
      const legacyName = cacheInstanceName(RELEASE);
      const tenant = {
        projectId: COORD_A.projectId,
        clusterName: CLUSTER,
        namespace: NAMESPACE,
        releaseName: RELEASE,
      };
      const scopedName = cacheInstanceName(RELEASE, tenant);
      let createCalled = false;

      vi.mocked(execCapture).mockImplementation(async (_cmd, args): Promise<ExecCaptureResult> => {
        const joined = args.join(" ");
        if (joined.includes("services enable")) return { exitCode: 0, stdout: "", stderr: "" };
        if (joined.includes(`describe ${scopedName}`)) {
          return { exitCode: 1, stdout: "", stderr: "NOT_FOUND: instance was not found" };
        }
        if (joined.includes(`describe ${legacyName}`)) {
          return emptyStdoutOnZero
            ? { exitCode: 0, stdout: "   \n", stderr: "" }
            : { exitCode: 1, stdout: "", stderr };
        }
        if (joined.includes("instances create")) {
          createCalled = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      await expect(
        provisionMemorystore({
          projectId: COORD_A.projectId,
          region: COORD_A.region,
          releaseName: RELEASE,
          clusterName: CLUSTER,
          namespace: NAMESPACE,
          auth: true,
          log: () => {},
        }),
      ).rejects.toThrow(/Could not check legacy Memorystore instance.*Refusing to create/i);
      expect(createCalled).toBe(false);
    },
  );

  it.prop(
    [
      fc.constantFrom("cache-proj-1", "cache-proj-2", "my-prod-project"),
      fc.constantFrom("us-central1", "europe-west1", "asia-east1"),
      fc.boolean(),
      fc.constantFrom("init-proj-a", "init-proj-b"),
      fc.constantFrom("us-east1", "us-west1"),
    ],
    { numRuns: 30 },
  )(
    "generateInfrastructureJson preserves arbitrary valid managed-cache markers across re-init",
    (cacheProjectId, cacheRegion, pending, newProjectId, newRegion) => {
      const generated = JSON.parse(
        generateInfrastructureJson({
          projectId: newProjectId,
          region: newRegion,
          hosts: ["app.example.com"],
          gcsBucket: "prop-bucket",
          containerRegistry: `${newRegion}-docker.pkg.dev/${newProjectId}/nextjs`,
          gatewayName: `${RELEASE}-gateway`,
          routeExtensionName: `${RELEASE}-route-ext`,
          releaseName: RELEASE,
          namespace: NAMESPACE,
          cacheProjectId,
          cacheRegion,
          ...(pending ? { cacheProvisioningPending: "true" } : {}),
        }),
      ) as Record<string, unknown>;

      expect(generated.projectId).toBe(newProjectId);
      expect(generated.region).toBe(newRegion);
      expect(generated.cacheProjectId).toBe(cacheProjectId);
      expect(generated.cacheRegion).toBe(cacheRegion);
      if (pending) {
        expect(generated.cacheProvisioningPending).toBe("true");
      } else {
        expect(generated).not.toHaveProperty("cacheProvisioningPending");
      }
    },
  );
});
