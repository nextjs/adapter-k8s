import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../src/cli/exec.js");

import * as exec from "../../src/cli/exec.js";
import {
  CACHE_OWNER_LABEL_KEY,
  buildDeleteMemorystoreCommand,
  cacheInstanceName,
  cacheOwnerFingerprint,
  provisionMemorystore,
  verifyMemorystoreOwnershipForDelete,
} from "../../src/cli/provision-cache.js";
import { cleanupManagedCache } from "../../src/cli/managed-cache-cleanup.js";

const OPTS = {
  projectId: "proj-12345",
  region: "us-central1",
  releaseName: "test-app",
  clusterName: "test-cluster",
  namespace: "default",
  log: () => {},
};

const DEFAULT_OWNER = cacheOwnerFingerprint({
  projectId: OPTS.projectId,
  clusterName: OPTS.clusterName,
  namespace: OPTS.namespace,
  releaseName: OPTS.releaseName,
});

// Sequence the gcloud responses a provisioning run makes. The key is matched
// against the joined args so order doesn't matter.
function mockGcloud(responses: [match: string, result: exec.ExecCaptureResult][]) {
  vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
    const joined = args.join(" ");
    for (const [match, result] of responses) {
      if (joined.includes(match)) return result;
    }
    return { exitCode: 1, stdout: "", stderr: `unmocked gcloud call: ${joined}` };
  });
}

const ok = (stdout = ""): exec.ExecCaptureResult => ({ exitCode: 0, stdout, stderr: "" });

const existingConfig = (overrides: Record<string, unknown> = {}) => ({
  authEnabled: true,
  transitEncryptionMode: "SERVER_AUTHENTICATION",
  memorySizeGb: 1,
  tier: "BASIC",
  authorizedNetwork: "projects/proj-12345/global/networks/default",
  connectMode: "DIRECT_PEERING",
  labels: { [CACHE_OWNER_LABEL_KEY]: DEFAULT_OWNER },
  ...overrides,
});

describe("cacheInstanceName", () => {
  it("derives a deterministic per-release instance name", () => {
    expect(cacheInstanceName("test-app")).toBe("test-app-cache");
  });
});

describe("buildDeleteMemorystoreCommand", () => {
  it("builds a region-scoped delete", () => {
    const cmd = buildDeleteMemorystoreCommand("test-app", "us-central1", "proj");
    expect(cmd.command).toBe("gcloud");
    expect(cmd.args).toEqual([
      "redis",
      "instances",
      "delete",
      "test-app-cache",
      "--region",
      "us-central1",
      "--project",
      "proj",
      "--quiet",
    ]);
  });
});

describe("provisionMemorystore with AUTH + in-transit encryption", () => {
  beforeEach(() => {
    vi.mocked(exec.execCapture).mockReset();
  });

  it("validates plan/config values again at the provisioning boundary", async () => {
    await expect(
      provisionMemorystore({ ...OPTS, network: "--impersonate-service-account" }),
    ).rejects.toThrow(/Invalid Memorystore network/);
    await expect(provisionMemorystore({ ...OPTS, sizeGb: 301 })).rejects.toThrow(
      /sizeGb must be an integer from 1 to 300/,
    );
    await expect(provisionMemorystore({ ...OPTS, tier: "PREMIUM" })).rejects.toThrow(
      /tier must be/,
    );
    expect(exec.execCapture).not.toHaveBeenCalled();
  });

  it.each([
    ["BASIC", "basic"],
    ["STANDARD_HA", "standard"],
  ] as const)("creates %s with gcloud's tier and AUTH flags", async (tier, gcloudTier) => {
    let created = false;
    vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("instances create")) {
        created = true;
        return ok();
      }
      if (joined.includes("--format=value(state,host,port)")) {
        return created
          ? ok("READY 10.0.0.1 6379")
          : { exitCode: 1, stdout: "", stderr: "not found" };
      }
      if (joined.includes("get-auth-string")) return ok("s3cr3t-auth\n");
      if (joined.includes("--format=json(serverCaCerts)")) {
        return ok(
          JSON.stringify({ serverCaCerts: [{ cert: "-----BEGIN CERTIFICATE-----\nCA\n" }] }),
        );
      }
      return ok();
    });
    const endpoint = await provisionMemorystore({ ...OPTS, auth: true, tier });
    expect(endpoint).toEqual({
      host: "10.0.0.1",
      port: 6379,
      authString: "s3cr3t-auth",
      caCert: "-----BEGIN CERTIFICATE-----\nCA\n",
    });
    const createCall = vi
      .mocked(exec.execCapture)
      .mock.calls.find(([, args]) => args.includes("create"));
    expect(createCall?.[1][createCall[1].indexOf("--tier") + 1]).toBe(gcloudTier);
    expect(createCall?.[1]).toContain("--enable-auth");
    expect(createCall?.[1]).toContain("--transit-encryption-mode");
    expect(createCall?.[1]).toContain("SERVER_AUTHENTICATION");
  });

  // S8 (SECURITY). This used to assert that an unset `auth` created a PLAINTEXT,
  // unauthenticated instance — i.e. it pinned the insecure default. Memorystore's own defaults
  // are authEnabled=false/transitEncryption=disabled and the chart's NetworkPolicies are
  // Ingress-only, so that instance was readable AND writable by any workload with VPC
  // reachability (read every cached page; inject content by overwriting cached HTML/RSC).
  // Unset now means secure; only an explicit `false` opts out.
  it("creates WITH AUTH when auth is unset (secure by default)", async () => {
    let created = false;
    vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("instances create")) {
        created = true;
        return ok();
      }
      if (joined.includes("--format=value(state,host,port)")) {
        return created
          ? ok("READY 10.0.0.1 6379")
          : { exitCode: 1, stdout: "", stderr: "not found" };
      }
      if (joined.includes("get-auth-string")) return ok("s3cr3t-auth\n");
      if (joined.includes("--format=json(serverCaCerts)")) {
        return ok(JSON.stringify({ serverCaCerts: [{ cert: "CA-PEM" }] }));
      }
      return ok();
    });
    const endpoint = await provisionMemorystore(OPTS);
    expect(endpoint.authString).toBe("s3cr3t-auth");
    const createCall = vi
      .mocked(exec.execCapture)
      .mock.calls.find(([, args]) => args.includes("create"));
    expect(createCall?.[1]).toContain("--enable-auth");
    expect(createCall?.[1]).toContain("SERVER_AUTHENTICATION");
  });

  it("omits AUTH flags ONLY on an explicit opt-out, and says so", async () => {
    const logs: string[] = [];
    let created = false;
    vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("instances create")) {
        created = true;
        return ok();
      }
      if (joined.includes("--format=value(state,host,port)")) {
        return created
          ? ok("READY 10.0.0.1 6379")
          : { exitCode: 1, stdout: "", stderr: "not found" };
      }
      return ok();
    });
    const endpoint = await provisionMemorystore({
      ...OPTS,
      auth: false,
      log: (m: string) => logs.push(m),
    });
    expect(endpoint).toEqual({ host: "10.0.0.1", port: 6379 });
    const createCall = vi
      .mocked(exec.execCapture)
      .mock.calls.find(([, args]) => args.includes("create"));
    expect(createCall?.[1]).not.toContain("--enable-auth");
    expect(logs.join("\n")).toMatch(/UNAUTHENTICATED/);
  });

  it("refuses a pre-existing non-AUTH instance when secure auth is defaulted", async () => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      [
        "--format=json(authEnabled,transitEncryptionMode",
        ok(
          JSON.stringify(existingConfig({ authEnabled: false, transitEncryptionMode: "DISABLED" })),
        ),
      ],
    ]);
    await expect(provisionMemorystore(OPTS)).rejects.toThrow(/incompatible.*AUTH/i);
  });

  it("refuses to reuse an existing non-AUTH instance when auth is requested", async () => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      [
        "--format=json(authEnabled,transitEncryptionMode",
        ok(
          JSON.stringify(existingConfig({ authEnabled: false, transitEncryptionMode: "DISABLED" })),
        ),
      ],
    ]);
    await expect(provisionMemorystore({ ...OPTS, auth: true })).rejects.toThrow(
      /incompatible.*AUTH/i,
    );
  });

  it("reuses explicitly plaintext cache when GCP omits the default false authEnabled field", async () => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      [
        "--format=json(authEnabled,transitEncryptionMode",
        ok(
          JSON.stringify(
            existingConfig({ authEnabled: undefined, transitEncryptionMode: "DISABLED" }),
          ),
        ),
      ],
    ]);
    expect(await provisionMemorystore({ ...OPTS, auth: false })).toEqual({
      host: "10.0.0.1",
      port: 6379,
    });
    expect(vi.mocked(exec.execCapture).mock.calls.some(([, args]) => args.includes("create"))).toBe(
      false,
    );
    await expect(provisionMemorystore(OPTS)).rejects.toThrow(/incompatible.*AUTH/i);
  });

  it.each([null, "false", 0])("rejects an invalid authEnabled value %j", async (authEnabled) => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      [
        "--format=json(authEnabled,transitEncryptionMode",
        ok(JSON.stringify(existingConfig({ authEnabled, transitEncryptionMode: "DISABLED" }))),
      ],
    ]);
    await expect(provisionMemorystore({ ...OPTS, auth: false })).rejects.toThrow(
      /Could not verify the full configuration/,
    );
  });

  it("reuses an existing AUTH-enabled instance and returns its credentials", async () => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      ["--format=json(authEnabled,transitEncryptionMode", ok(JSON.stringify(existingConfig()))],
      ["get-auth-string", ok("s3cr3t-auth\n")],
      ["--format=json(serverCaCerts)", ok(JSON.stringify({ serverCaCerts: [{ cert: "CA-PEM" }] }))],
    ]);
    const endpoint = await provisionMemorystore({ ...OPTS, auth: true });
    expect(endpoint.authString).toBe("s3cr3t-auth");
    expect(endpoint.caCert).toBe("CA-PEM");
  });

  it.each([
    ["size", { memorySizeGb: 2 }],
    ["tier", { tier: "STANDARD_HA" }],
    ["network", { authorizedNetwork: "projects/proj-12345/global/networks/other" }],
    ["network project", { authorizedNetwork: "projects/other-project/global/networks/default" }],
    ["connect mode", { connectMode: "PRIVATE_SERVICE_ACCESS" }],
  ])("refuses to reuse an existing instance with incompatible %s", async (_field, override) => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      [
        "--format=json(authEnabled,transitEncryptionMode",
        ok(JSON.stringify(existingConfig(override))),
      ],
      ["get-auth-string", ok("s3cr3t-auth\n")],
      ["--format=json(serverCaCerts)", ok(JSON.stringify({ serverCaCerts: [{ cert: "CA" }] }))],
    ]);
    await expect(provisionMemorystore({ ...OPTS, auth: true })).rejects.toThrow(
      /incompatible.*Memorystore|Memorystore.*incompatible/i,
    );
  });

  it("refuses a plaintext plan for an existing AUTH/TLS-only instance", async () => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      ["--format=json(authEnabled,transitEncryptionMode", ok(JSON.stringify(existingConfig()))],
    ]);
    await expect(provisionMemorystore({ ...OPTS, auth: false })).rejects.toThrow(
      /incompatible.*AUTH|AUTH.*incompatible/i,
    );
  });

  it("refuses a plaintext plan for a partially secured instance", async () => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      [
        "--format=json(authEnabled,transitEncryptionMode",
        ok(JSON.stringify(existingConfig({ authEnabled: false }))),
      ],
    ]);
    await expect(provisionMemorystore({ ...OPTS, auth: false })).rejects.toThrow(
      /transitEncryptionMode=SERVER_AUTHENTICATION/,
    );
  });

  it("aborts when an existing instance's full configuration cannot be determined", async () => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      // The full describe fails, so the instance must not be reused blind.
      [
        "--format=json(authEnabled,transitEncryptionMode",
        { exitCode: 1, stdout: "", stderr: "permission denied" },
      ],
    ]);
    await expect(provisionMemorystore({ ...OPTS, auth: true })).rejects.toThrow(
      /Could not verify the full configuration/,
    );
    // Never reached for a credential fetch or a create.
    const joined = vi.mocked(exec.execCapture).mock.calls.map(([, args]) => args.join(" "));
    expect(
      joined.some((a) => a.includes("get-auth-string") || a.includes("instances create")),
    ).toBe(false);
  });

  it("also aborts when the AUTH describe returns unparseable output", async () => {
    mockGcloud([
      ["services enable", ok()],
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      ["--format=json(authEnabled,transitEncryptionMode", ok("SET LEGACY\n")],
    ]);
    await expect(provisionMemorystore({ ...OPTS, auth: true })).rejects.toThrow(
      /Could not verify the full configuration/,
    );
  });

  it("verifies a concurrently created instance before reusing it", async () => {
    let describes = 0;
    vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("--format=value(state,host,port)")) {
        describes += 1;
        return describes === 1
          ? { exitCode: 1, stdout: "", stderr: "not found" }
          : ok("READY 10.0.0.1 6379");
      }
      if (joined.includes("instances create")) {
        return { exitCode: 1, stdout: "", stderr: "already exists" };
      }
      if (joined.includes("--format=json(authEnabled,transitEncryptionMode")) {
        return ok(JSON.stringify(existingConfig({ memorySizeGb: 2 })));
      }
      return ok();
    });

    await expect(provisionMemorystore({ ...OPTS, auth: true })).rejects.toThrow(
      /memorySizeGb expected 1, found 2/,
    );
  });

  it("caps the instance create with a timeout (no infinite deploy hang)", async () => {
    let created = false;
    vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("instances create")) {
        created = true;
        return ok();
      }
      if (joined.includes("--format=value(state,host,port)")) {
        return created
          ? ok("READY 10.0.0.1 6379")
          : { exitCode: 1, stdout: "", stderr: "not found" };
      }
      return ok();
    });
    // auth: false keeps this focused on the create timeout — the AUTH default (S8) would
    // otherwise pull the credential fetches into this mock's path.
    await provisionMemorystore({ ...OPTS, auth: false, log: () => undefined });
    const createCall = vi
      .mocked(exec.execCapture)
      .mock.calls.find(([, args]) => args.includes("create"));
    expect(createCall?.[2]).toEqual({ timeoutMs: 20 * 60 * 1000 });
  });
});

describe("tenant-scoped Memorystore binding and ownership enforcement (CWE-862)", () => {
  const TENANT_A = {
    projectId: "proj-12345",
    clusterName: "prod-cluster",
    namespace: "tenant-a",
    releaseName: "web",
  };
  const TENANT_B = {
    projectId: "proj-12345",
    clusterName: "prod-cluster",
    namespace: "tenant-b",
    releaseName: "web",
  };
  const TENANT_OTHER_CLUSTER = {
    projectId: "proj-12345",
    clusterName: "staging-cluster",
    namespace: "tenant-a",
    releaseName: "web",
  };

  beforeEach(() => {
    vi.mocked(exec.execCapture).mockReset();
    vi.mocked(exec.execCaptureStdin)
      .mockReset()
      .mockImplementation(async (_, args) =>
        ok(args.includes("jsonpath={.metadata.uid}") ? "operation-uid" : ""),
      );
    delete process.env.ADAPTER_K8S_ADOPT_LEGACY_CACHE;
  });

  it("derives distinct <=40-char instance names across colliding namespaces and clusters", () => {
    const a = cacheInstanceName(TENANT_A.releaseName, TENANT_A);
    const b = cacheInstanceName(TENANT_B.releaseName, TENANT_B);
    const c = cacheInstanceName(TENANT_OTHER_CLUSTER.releaseName, TENANT_OTHER_CLUSTER);
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(b).not.toBe(c);
    expect(a).toMatch(/^[a-z][-a-z0-9]{0,38}[a-z0-9]$/);

    const longRelease = "a-very-long-release-name-exceeding-limit";
    const longName = cacheInstanceName(longRelease, { ...TENANT_A, releaseName: longRelease });
    expect(longName.length).toBeLessThanOrEqual(40);
    expect(longName).toMatch(/^[a-z][-a-z0-9]{0,38}[a-z0-9]$/);
  });

  it("stamps adapter-k8s-owner label on Memorystore creation", async () => {
    let created = false;
    vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("instances create")) {
        created = true;
        return ok();
      }
      if (joined.includes("--format=value(state,host,port)")) {
        return created
          ? ok("READY 10.0.0.1 6379")
          : { exitCode: 1, stdout: "", stderr: "not found" };
      }
      if (joined.includes("get-auth-string")) return ok("secret-auth\n");
      if (joined.includes("--format=json(serverCaCerts)")) {
        return ok(JSON.stringify({ serverCaCerts: [{ cert: "CA-PEM" }] }));
      }
      return ok();
    });

    await provisionMemorystore({
      ...OPTS,
      releaseName: TENANT_A.releaseName,
      clusterName: TENANT_A.clusterName,
      namespace: TENANT_A.namespace,
      auth: true,
    });

    const createCall = vi
      .mocked(exec.execCapture)
      .mock.calls.find(([, args]) => args.includes("create"));
    expect(createCall?.[1]).toContain(
      `--labels=${CACHE_OWNER_LABEL_KEY}=${cacheOwnerFingerprint(TENANT_A)}`,
    );
  });

  it("fails closed BEFORE credential retrieval when colliding namespace B targets tenant A's instance", async () => {
    const ownerA = cacheOwnerFingerprint(TENANT_A);
    mockGcloud([
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      [
        "--format=json(authEnabled,transitEncryptionMode",
        ok(JSON.stringify(existingConfig({ labels: { [CACHE_OWNER_LABEL_KEY]: ownerA } }))),
      ],
      ["get-auth-string", ok("LEAKED-AUTH")],
      ["--format=json(serverCaCerts)", ok(JSON.stringify({ serverCaCerts: [{ cert: "CA" }] }))],
    ]);

    await expect(
      provisionMemorystore({
        ...OPTS,
        releaseName: TENANT_B.releaseName,
        clusterName: TENANT_B.clusterName,
        namespace: TENANT_B.namespace,
        instanceName: cacheInstanceName(TENANT_A.releaseName, TENANT_A),
        auth: true,
      }),
    ).rejects.toThrow(/belongs to a different tenant/i);

    const calls = vi.mocked(exec.execCapture).mock.calls.map(([, args]) => args.join(" "));
    expect(calls.some((c) => c.includes("get-auth-string"))).toBe(false);
    expect(calls.some((c) => c.includes("serverCaCerts"))).toBe(false);
  });

  it("fails closed on unowned legacy instances unless explicitly adopted", async () => {
    const legacyName = "web-cache";
    mockGcloud([
      ["--format=value(state,host,port)", ok("READY 10.0.0.1 6379")],
      [
        "--format=json(authEnabled,transitEncryptionMode",
        ok(JSON.stringify(existingConfig({ labels: {} }))),
      ],
      ["instances update", ok()],
      ["get-auth-string", ok("legacy-auth\n")],
      ["--format=json(serverCaCerts)", ok(JSON.stringify({ serverCaCerts: [{ cert: "CA-PEM" }] }))],
    ]);

    // Default: unowned legacy instance is rejected BEFORE credential fetch.
    await expect(
      provisionMemorystore({
        ...OPTS,
        releaseName: TENANT_A.releaseName,
        clusterName: TENANT_A.clusterName,
        namespace: TENANT_A.namespace,
        instanceName: legacyName,
        auth: true,
      }),
    ).rejects.toThrow(/unowned legacy instance/i);
    expect(
      vi
        .mocked(exec.execCapture)
        .mock.calls.some(([, args]) => args.join(" ").includes("get-auth-string")),
    ).toBe(false);

    // Explicit audited adoption via env matching exact instance name stamps the owner label.
    process.env.ADAPTER_K8S_ADOPT_LEGACY_CACHE = legacyName;
    const logs: string[] = [];
    const endpoint = await provisionMemorystore({
      ...OPTS,
      releaseName: TENANT_A.releaseName,
      clusterName: TENANT_A.clusterName,
      namespace: TENANT_A.namespace,
      instanceName: legacyName,
      auth: true,
      log: (m) => logs.push(m),
    });
    expect(endpoint.authString).toBe("legacy-auth");
    expect(logs.some((l) => l.includes("Adopting unowned legacy Memorystore"))).toBe(true);
    const updateCall = vi
      .mocked(exec.execCapture)
      .mock.calls.find(([, args]) => args.includes("update"));
    expect(updateCall?.[1]).toContain(
      `--update-labels=${CACHE_OWNER_LABEL_KEY}=${cacheOwnerFingerprint(TENANT_A)}`,
    );
  });

  it("refuses deletion when owner label mismatches or is absent", async () => {
    const ownerA = cacheOwnerFingerprint(TENANT_A);
    const ownerB = cacheOwnerFingerprint(TENANT_B);
    const instanceName = cacheInstanceName(TENANT_A.releaseName, TENANT_A);

    mockGcloud([
      [
        "--format=json(labels)",
        ok(JSON.stringify({ labels: { [CACHE_OWNER_LABEL_KEY]: ownerA } })),
      ],
    ]);

    const check = await verifyMemorystoreOwnershipForDelete({
      instanceName,
      region: OPTS.region,
      projectId: OPTS.projectId,
      expectedOwner: ownerB,
    });
    expect(check.ok).toBe(false);

    const cleanupResult = await cleanupManagedCache({
      releaseName: TENANT_B.releaseName,
      namespace: TENANT_B.namespace,
      deletion: buildDeleteMemorystoreCommand(
        TENANT_B.releaseName,
        OPTS.region,
        OPTS.projectId,
        instanceName,
      ),
      ownership: {
        instanceName,
        region: OPTS.region,
        projectId: OPTS.projectId,
        expectedOwner: ownerB,
      },
    });
    expect(cleanupResult.status).toBe("cloud-delete-failed");
    expect(vi.mocked(exec.execCapture).mock.calls.some(([, args]) => args.includes("delete"))).toBe(
      false,
    );
  });

  it("fails closed when clusterName or namespace is missing (L1)", async () => {
    await expect(
      provisionMemorystore({
        projectId: "proj-12345",
        region: "us-central1",
        releaseName: "test-app",
        log: () => {},
      }),
    ).rejects.toThrow(/without both clusterName and namespace/i);
  });

  it("detects and adopts an existing unowned legacy <release>-cache without creating a second paid instance (M3)", async () => {
    const scopedName = cacheInstanceName(TENANT_A.releaseName, TENANT_A);
    const legacyName = cacheInstanceName(TENANT_A.releaseName);
    vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("services enable")) return ok();
      if (joined.includes(`describe ${scopedName}`)) {
        return { exitCode: 1, stdout: "", stderr: "NOT_FOUND" };
      }
      if (joined.includes(`describe ${legacyName}`) && joined.includes("value(state,host,port)")) {
        return ok("READY 10.0.0.9 6379");
      }
      if (joined.includes(`describe ${legacyName}`) && joined.includes("authEnabled")) {
        return ok(JSON.stringify(existingConfig({ labels: {} })));
      }
      if (joined.includes(`update ${legacyName}`)) return ok();
      if (joined.includes(`get-auth-string ${legacyName}`)) return ok("adopted-auth\n");
      if (joined.includes(`describe ${legacyName}`) && joined.includes("serverCaCerts")) {
        return ok(JSON.stringify({ serverCaCerts: [{ cert: "CA" }] }));
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected call: ${joined}` };
    });

    // Without adoption env: fails closed rather than silently creating a duplicate paid instance.
    await expect(
      provisionMemorystore({
        ...OPTS,
        releaseName: TENANT_A.releaseName,
        clusterName: TENANT_A.clusterName,
        namespace: TENANT_A.namespace,
        auth: true,
      }),
    ).rejects.toThrow(/unowned legacy instance.*ADAPTER_K8S_ADOPT_LEGACY_CACHE=web-cache/i);
    expect(vi.mocked(exec.execCapture).mock.calls.some(([, args]) => args.includes("create"))).toBe(
      false,
    );

    // With ADAPTER_K8S_ADOPT_LEGACY_CACHE=web-cache: stamps owner label and reuses web-cache!
    process.env.ADAPTER_K8S_ADOPT_LEGACY_CACHE = legacyName;
    const ep = await provisionMemorystore({
      ...OPTS,
      releaseName: TENANT_A.releaseName,
      clusterName: TENANT_A.clusterName,
      namespace: TENANT_A.namespace,
      auth: true,
    });
    expect(ep.host).toBe("10.0.0.9");
    expect(ep.authString).toBe("adopted-auth");
    expect(vi.mocked(exec.execCapture).mock.calls.some(([, args]) => args.includes("create"))).toBe(
      false,
    );
  });

  it("cleans up an adopted legacy <release>-cache via legacyFallback when scoped instance is absent (M3)", async () => {
    const ownerA = cacheOwnerFingerprint(TENANT_A);
    const scopedName = cacheInstanceName(TENANT_A.releaseName, TENANT_A);
    const legacyName = cacheInstanceName(TENANT_A.releaseName);
    vi.mocked(exec.execCapture).mockImplementation(async (cmd, args) => {
      const joined = args.join(" ");
      if (cmd === "gcloud" && joined.includes(`describe ${scopedName}`)) {
        return { exitCode: 1, stdout: "", stderr: "NOT_FOUND" };
      }
      if (cmd === "gcloud" && joined.includes(`describe ${legacyName}`)) {
        return ok(JSON.stringify({ labels: { [CACHE_OWNER_LABEL_KEY]: ownerA } }));
      }
      if (cmd === "gcloud" && joined.includes(`delete ${legacyName}`)) {
        return ok();
      }
      if (cmd === "kubectl") return ok();
      return { exitCode: 1, stdout: "", stderr: `unexpected call: ${cmd} ${joined}` };
    });

    const result = await cleanupManagedCache({
      releaseName: TENANT_A.releaseName,
      namespace: TENANT_A.namespace,
      deletion: buildDeleteMemorystoreCommand(
        TENANT_A.releaseName,
        OPTS.region,
        OPTS.projectId,
        scopedName,
      ),
      ownership: {
        instanceName: scopedName,
        region: OPTS.region,
        projectId: OPTS.projectId,
        expectedOwner: ownerA,
      },
      legacyFallback: {
        instanceName: legacyName,
        deletion: buildDeleteMemorystoreCommand(
          TENANT_A.releaseName,
          OPTS.region,
          OPTS.projectId,
          legacyName,
        ),
      },
    });
    expect(result).toEqual({ status: "cleared", cloudAlreadyAbsent: false });
    expect(
      vi
        .mocked(exec.execCapture)
        .mock.calls.some(
          ([cmd, args]) => cmd === "gcloud" && args.includes(legacyName) && args.includes("delete"),
        ),
    ).toBe(true);
  });

  it.each([
    ["timeout", { exitCode: 1, stdout: "", stderr: "ERROR: DEADLINE_EXCEEDED: timed out" }],
    ["permission denied", { exitCode: 1, stdout: "", stderr: "PERMISSION_DENIED: forbidden" }],
    ["network failure", { exitCode: 1, stdout: "", stderr: "dial tcp: i/o timeout" }],
    ["empty stdout on exit 0", { exitCode: 0, stdout: "   \n", stderr: "" }],
    ["bare error without not-found", { exitCode: 1, stdout: "", stderr: "INTERNAL: 503" }],
  ])(
    "fails closed on transient scoped describe failure (%s) instead of creating a duplicate instance",
    async (_label, describeResult) => {
      vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
        const joined = args.join(" ");
        if (joined.includes("services enable")) return ok();
        if (joined.includes("--format=value(state,host,port)")) return describeResult;
        return ok();
      });

      await expect(provisionMemorystore(OPTS)).rejects.toThrow(
        /Could not check existing Memorystore instance.*Refusing to create/i,
      );
      expect(
        vi.mocked(exec.execCapture).mock.calls.some(([, args]) => args.includes("create")),
      ).toBe(false);
    },
  );

  it("fails closed on transient legacy describe failure after scoped NOT_FOUND (never creates duplicate)", async () => {
    const scopedName = cacheInstanceName(TENANT_A.releaseName, TENANT_A);
    const legacyName = cacheInstanceName(TENANT_A.releaseName);
    vi.mocked(exec.execCapture).mockImplementation(async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("services enable")) return ok();
      if (joined.includes(`describe ${scopedName}`)) {
        return { exitCode: 1, stdout: "", stderr: "NOT_FOUND: instance not found" };
      }
      if (joined.includes(`describe ${legacyName}`)) {
        return { exitCode: 1, stdout: "", stderr: "DEADLINE_EXCEEDED: operation timed out" };
      }
      return ok();
    });

    await expect(
      provisionMemorystore({
        ...OPTS,
        releaseName: TENANT_A.releaseName,
        clusterName: TENANT_A.clusterName,
        namespace: TENANT_A.namespace,
      }),
    ).rejects.toThrow(/Could not check legacy Memorystore instance.*Refusing to create/i);
    expect(vi.mocked(exec.execCapture).mock.calls.some(([, args]) => args.includes("create"))).toBe(
      false,
    );
  });

  it("snapshots the claim before cloud delete and refuses to delete a concurrent replacement claim (409 Conflict)", async () => {
    const ownerA = cacheOwnerFingerprint(TENANT_A);
    const scopedName = cacheInstanceName(TENANT_A.releaseName, TENANT_A);
    vi.mocked(exec.execCapture).mockImplementation(async (cmd, args) => {
      const joined = args.join(" ");
      if (cmd === "gcloud" && joined.includes(`describe ${scopedName}`)) {
        return ok(JSON.stringify({ labels: { [CACHE_OWNER_LABEL_KEY]: ownerA } }));
      }
      if (cmd === "gcloud" && joined.includes(`delete ${scopedName}`)) {
        return ok();
      }
      if (cmd === "kubectl" && args[0] === "get" && args[1] === "configmap") {
        return ok(
          JSON.stringify({
            metadata: {
              uid: "uid-original",
              resourceVersion: "11",
              labels: {
                "app.kubernetes.io/name": TENANT_A.releaseName,
                "app.kubernetes.io/component": "managed-cache-identity",
                "adapter-k8s.dev/release": TENANT_A.releaseName,
              },
            },
            data: { projectId: OPTS.projectId, region: OPTS.region },
          }),
        );
      }
      return ok();
    });
    vi.mocked(exec.execCaptureStdin)
      .mockResolvedValueOnce(ok("operation-uid"))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr: "Error from server (Conflict): UID precondition failed",
      });

    const result = await cleanupManagedCache({
      releaseName: TENANT_A.releaseName,
      namespace: TENANT_A.namespace,
      deletion: buildDeleteMemorystoreCommand(
        TENANT_A.releaseName,
        OPTS.region,
        OPTS.projectId,
        scopedName,
      ),
      ownership: {
        instanceName: scopedName,
        region: OPTS.region,
        projectId: OPTS.projectId,
        expectedOwner: ownerA,
      },
    });

    expect(result.status).toBe("identity-delete-failed");
    const stdinCall = vi.mocked(exec.execCaptureStdin).mock.calls[1];
    expect(stdinCall?.[1]).toEqual([
      "delete",
      "--raw",
      `/api/v1/namespaces/${TENANT_A.namespace}/configmaps/${TENANT_A.releaseName}-cache-identity`,
      "-f",
      "-",
    ]);
    expect(JSON.parse(stdinCall?.[2] ?? "{}")).toEqual({
      apiVersion: "v1",
      kind: "DeleteOptions",
      preconditions: { uid: "uid-original", resourceVersion: "11" },
    });
  });
});
