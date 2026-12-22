// Stateful fast-check property suite for SOPS re-emission & recipient rotation:
//   - emitBundleSopsSecrets (src/cli/emit.ts)
//   - extractSopsRecipientPolicy (src/cli/emit.ts)
//
// Verifies across generated sequences of plaintext mutations, recipient additions (A -> A+B),
// revocations (A+B -> A), reorders (A,B -> B,A), multi-provider policies (age, pgp, kms,
// gcp_kms, azure_kv, hc_vault, key_groups), available decryption keys, and subprocess failures
// that ciphertext reuse NEVER drops an added recipient or retains a revoked recipient.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fc, it } from "@fast-check/vitest";
import { afterEach, describe, expect, vi } from "vitest";

vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: vi.fn(),
    execCaptureStdin: vi.fn(),
    execOrThrow: vi.fn(),
  };
});

import { emitBundleSopsSecrets, extractSopsRecipientPolicy } from "../../src/cli/emit.js";
import { execCapture, type ExecCaptureResult } from "../../src/cli/exec.js";

const RECIPIENT_POOL = [
  "age1alpha0000000000000000000000000000000000000000000000000000",
  "age1beta00000000000000000000000000000000000000000000000000000",
  "age1gamma0000000000000000000000000000000000000000000000000000",
  "age1delta0000000000000000000000000000000000000000000000000000",
] as const;

const GCP_KMS_POOL = [
  "projects/p1/locations/global/keyRings/r/cryptoKeys/k1",
  "projects/p1/locations/global/keyRings/r/cryptoKeys/k2",
] as const;

interface ActivePolicy {
  age: string[];
  gcpKms: string[];
  encryptedRegex?: string;
}

interface SopsWorld {
  repoDir: string;
  bundleDir: string;
  configPath: string;
  activePolicy: ActivePolicy;
  availableKeys: Set<string>;
  nonce: number;
  failNextEncrypt: boolean;
  prior: Map<string, string>;
}

function renderEncryptedEnvelope(opts: {
  plaintext: string;
  policy: ActivePolicy;
  nonce: number;
}): string {
  const { plaintext, policy, nonce } = opts;
  // Normalize plaintext on encrypt->decrypt like real sops (e.g. canonical newline),
  // and embed multi-line block scalars for age `enc:` just like real sops v3 YAML.
  const payloadB64 = Buffer.from(plaintext, "utf-8").toString("base64");
  const lines: string[] = [
    `apiVersion: v1`,
    `kind: Secret`,
    `stringData:`,
    `    encrypted: ENC[AES256_GCM,data:${payloadB64},iv:iv${nonce},tag:tag${nonce},type:str]`,
    `sops:`,
  ];
  if (policy.gcpKms.length > 0) {
    lines.push(`    gcp_kms:`);
    for (const rid of policy.gcpKms) {
      lines.push(`        - resource_id: ${rid}`);
      lines.push(
        `          created_at: "2026-01-01T00:00:${String(nonce % 60).padStart(2, "0")}Z"`,
      );
      lines.push(`          enc: CiQA-nonce-${nonce}`);
    }
  } else {
    lines.push(`    gcp_kms: []`);
  }
  if (policy.age.length > 0) {
    lines.push(`    age:`);
    for (const r of policy.age) {
      lines.push(`        - recipient: ${r}`);
      lines.push(`          enc: |`);
      lines.push(`            -----BEGIN AGE ENCRYPTED FILE-----`);
      lines.push(`            YWdlLWVuY3J5cHRpb24ub3JnL3YxCg==-${nonce}`);
      lines.push(`            -----END AGE ENCRYPTED FILE-----`);
    }
  } else {
    lines.push(`    age: []`);
  }
  if (policy.encryptedRegex) {
    lines.push(`    encrypted_regex: ${JSON.stringify(policy.encryptedRegex)}`);
  }
  lines.push(`    lastmodified: "2026-01-01T00:00:${String(nonce % 60).padStart(2, "0")}Z"`);
  lines.push(`    mac: ENC[AES256_GCM,data:mac${nonce},iv:iv${nonce},tag:tag${nonce},type:str]`);
  lines.push(`    version: 3.9.0`);
  return `${lines.join("\n")}\n`;
}

function extractEnvelopeRecipients(body: string): { age: string[]; gcpKms: string[] } {
  const age: string[] = [];
  const gcpKms: string[] = [];
  for (const line of body.split("\n")) {
    const ageM = /^\s*-\s*recipient:\s*(\S+)/.exec(line);
    if (ageM) age.push(ageM[1]!);
    const gcpM = /^\s*-\s*resource_id:\s*(\S+)/.exec(line);
    if (gcpM) gcpKms.push(gcpM[1]!);
  }
  return { age, gcpKms };
}

function decryptEnvelopeWithKeys(body: string, keys: Set<string>): string | null {
  const { age, gcpKms } = extractEnvelopeRecipients(body);
  const canDecrypt = age.some((r) => keys.has(r)) || gcpKms.some((rid) => keys.has(rid));
  if (!canDecrypt) return null;
  const m = /ENC\[AES256_GCM,data:([A-Za-z0-9+/=]+),iv:/.exec(body);
  if (!m) return null;
  // Simulate sops YAML re-serialization drift (4-space normalized output).
  const raw = Buffer.from(m[1]!, "base64").toString("utf-8");
  return `NORMALIZED:\n${raw.replace(/^  /gm, "    ")}`;
}

function createSopsWorld(initialPolicy: ActivePolicy, initialKeys: string[]): SopsWorld {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-sops-prop-"));
  const bundleDir = path.join(repoDir, "bundle");
  mkdirSync(bundleDir, { recursive: true });
  const configPath = path.join(repoDir, ".sops.yaml");
  writeFileSync(configPath, "creation_rules:\n  - path_regex: .*\\.sops\\.yaml$\n");

  const world: SopsWorld = {
    repoDir,
    bundleDir,
    configPath,
    activePolicy: {
      age: [...initialPolicy.age],
      gcpKms: [...initialPolicy.gcpKms],
      ...(initialPolicy.encryptedRegex ? { encryptedRegex: initialPolicy.encryptedRegex } : {}),
    },
    availableKeys: new Set(initialKeys),
    nonce: 0,
    failNextEncrypt: false,
    prior: new Map(),
  };

  vi.mocked(execCapture).mockImplementation(
    async (cmd, args, execOpts): Promise<ExecCaptureResult> => {
      if (cmd !== "sops") return { exitCode: 1, stdout: "", stderr: "unexpected binary" };
      const cwd = (execOpts as { cwd?: string })?.cwd ?? "";
      const fileArg = args[args.length - 1]!;
      const filePath = path.resolve(cwd, fileArg);
      const body = readFileSync(filePath, "utf-8");

      if (args.includes("--encrypt")) {
        if (world.failNextEncrypt) {
          return { exitCode: 1, stdout: "", stderr: "KMS unavailable: transient failure" };
        }
        // Verify --filename-override (when present) targets the real secrets/internal-secret.sops.yaml
        // path, never the `.reemit-check.sops.yaml` temp probe filename.
        const overrideIdx = args.indexOf("--filename-override");
        const effectivePath = overrideIdx >= 0 ? args[overrideIdx + 1]! : fileArg;
        if (!effectivePath.endsWith("internal-secret.sops.yaml")) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `no creation_rule matched ${effectivePath}`,
          };
        }
        world.nonce += 1;
        return {
          exitCode: 0,
          stdout: renderEncryptedEnvelope({
            plaintext: body,
            policy: world.activePolicy,
            nonce: world.nonce,
          }),
          stderr: "",
        };
      }

      if (args.includes("--decrypt")) {
        const dec = decryptEnvelopeWithKeys(body, world.availableKeys);
        if (dec === null) {
          return { exitCode: 128, stdout: "", stderr: "Failed to get the data key" };
        }
        return { exitCode: 0, stdout: dec, stderr: "" };
      }

      return { exitCode: 1, stdout: "", stderr: "unknown sops args" };
    },
  );

  return world;
}

interface SopsModel {
  plaintext: string;
  lastEmittedBytes: string | null;
  lastEmittedPlaintext: string | null;
  lastEmittedPolicyKey: string | null;
}

function canonicalActivePolicyKey(p: ActivePolicy): string {
  return JSON.stringify({
    age: [...new Set(p.age)].sort(),
    gcpKms: [...new Set(p.gcpKms)].sort(),
    encryptedRegex: p.encryptedRegex ?? null,
  });
}

class ChangePlaintextCmd implements fc.AsyncCommand<SopsModel, SopsWorld> {
  constructor(readonly secretVal: string) {}
  check(): boolean {
    return true;
  }
  async run(model: SopsModel): Promise<void> {
    model.plaintext = `apiVersion: v1\nkind: Secret\nmetadata:\n  name: "app-ihs"\nstringData:\n  secret: "${this.secretVal}"\n`;
  }
  toString(): string {
    return `ChangePlaintext(${this.secretVal})`;
  }
}

class MutateRecipientsCmd implements fc.AsyncCommand<SopsModel, SopsWorld> {
  constructor(
    readonly kind: "add-age" | "revoke-age" | "reorder" | "toggle-kms" | "toggle-regex",
    readonly recipient: string,
  ) {}
  check(): boolean {
    return true;
  }
  async run(_model: SopsModel, world: SopsWorld): Promise<void> {
    const p = world.activePolicy;
    if (this.kind === "add-age") {
      if (!p.age.includes(this.recipient)) p.age.push(this.recipient);
    } else if (this.kind === "revoke-age") {
      if (p.age.length + p.gcpKms.length > 1) {
        p.age = p.age.filter((r) => r !== this.recipient);
        if (p.age.length + p.gcpKms.length === 0) {
          p.age = [RECIPIENT_POOL[0]];
        }
      }
    } else if (this.kind === "reorder") {
      p.age = [...p.age].reverse();
      p.gcpKms = [...p.gcpKms].reverse();
    } else if (this.kind === "toggle-kms") {
      if (p.gcpKms.includes(this.recipient)) {
        if (p.age.length + p.gcpKms.length > 1) {
          p.gcpKms = p.gcpKms.filter((r) => r !== this.recipient);
        }
      } else {
        p.gcpKms.push(this.recipient);
      }
    } else if (this.kind === "toggle-regex") {
      if (p.encryptedRegex) delete p.encryptedRegex;
      else p.encryptedRegex = "^(data|stringData)$";
    }
  }
  toString(): string {
    return `MutateRecipients(${this.kind}, ${this.recipient})`;
  }
}

class SetAvailableKeysCmd implements fc.AsyncCommand<SopsModel, SopsWorld> {
  constructor(readonly keys: string[]) {}
  check(): boolean {
    return true;
  }
  async run(_model: SopsModel, world: SopsWorld): Promise<void> {
    world.availableKeys = new Set(this.keys);
  }
  toString(): string {
    return `SetAvailableKeys(${this.keys.length})`;
  }
}

class EmitCmd implements fc.AsyncCommand<SopsModel, SopsWorld> {
  constructor(readonly failEncrypt: boolean) {}
  check(): boolean {
    return true;
  }
  async run(model: SopsModel, world: SopsWorld): Promise<void> {
    const secretsDir = path.join(world.bundleDir, "secrets");
    rmSync(secretsDir, { recursive: true, force: true });
    world.failNextEncrypt = this.failEncrypt;

    const priorBytes = model.lastEmittedBytes;
    const prior =
      priorBytes !== null
        ? new Map([["internal-secret.sops.yaml", priorBytes]])
        : new Map<string, string>();
    const outPath = path.join(secretsDir, "internal-secret.sops.yaml");
    const probePath = path.join(secretsDir, "internal-secret.reemit-check.sops.yaml");

    const priorDecryptable =
      priorBytes !== null && decryptEnvelopeWithKeys(priorBytes, world.availableKeys) !== null;
    const activeKey = canonicalActivePolicyKey(world.activePolicy);
    const samePolicy = model.lastEmittedPolicyKey === activeKey;
    const samePlaintext = model.lastEmittedPlaintext === model.plaintext;

    if (this.failEncrypt) {
      await expect(
        emitBundleSopsSecrets({
          bundleDir: world.bundleDir,
          sources: [{ fileName: "internal-secret", plaintext: model.plaintext }],
          prior,
          config: { configPath: world.configPath, explicit: false },
        }),
      ).rejects.toThrow(/sops --encrypt failed/);
      // Fail-closed: neither plaintext nor temp probe may survive on disk.
      expect(existsSync(outPath)).toBe(false);
      expect(existsSync(probePath)).toBe(false);
      world.failNextEncrypt = false;
      return;
    }

    const written = await emitBundleSopsSecrets({
      bundleDir: world.bundleDir,
      sources: [{ fileName: "internal-secret", plaintext: model.plaintext }],
      prior,
      config: { configPath: world.configPath, explicit: false },
    });
    expect(written).toEqual(["secrets/internal-secret.sops.yaml"]);
    expect(existsSync(probePath)).toBe(false);

    const emittedBytes = readFileSync(outPath, "utf-8");
    const emittedRecipients = extractEnvelopeRecipients(emittedBytes);

    // SECURITY INVARIANT 1: Every active recipient MUST be present (no added recipient dropped!).
    expect([...new Set(emittedRecipients.age)].sort()).toEqual(
      [...new Set(world.activePolicy.age)].sort(),
    );
    expect([...new Set(emittedRecipients.gcpKms)].sort()).toEqual(
      [...new Set(world.activePolicy.gcpKms)].sort(),
    );

    // SECURITY INVARIANT 2: Every active recipient CAN decrypt the emitted file to the EXACT
    // current plaintext, and EVERY revoked recipient CANNOT decrypt it!
    const expectedNormalized = `NORMALIZED:\n${model.plaintext.replace(/^  /gm, "    ")}`;
    const allPossibleKeys = [...RECIPIENT_POOL, ...GCP_KMS_POOL];
    const authorized = new Set([...world.activePolicy.age, ...world.activePolicy.gcpKms]);
    for (const k of allPossibleKeys) {
      const dec = decryptEnvelopeWithKeys(emittedBytes, new Set([k]));
      if (authorized.has(k)) {
        expect(dec).toBe(expectedNormalized);
      } else {
        expect(dec).toBeNull();
      }
    }

    // QUIET-DIFF INVARIANT 3: When plaintext AND effective policy (modulo reorder) are unchanged
    // AND the runner has a key that can decrypt the prior file, the prior ciphertext is reused
    // byte-identically!
    if (priorBytes !== null && samePlaintext && samePolicy && priorDecryptable) {
      expect(emittedBytes).toBe(priorBytes);
    }

    // ROTATION INVARIANT 4: Whenever plaintext changed OR recipient policy changed, the emitted
    // ciphertext MUST NOT be the stale prior ciphertext!
    if (priorBytes !== null && (!samePlaintext || !samePolicy)) {
      expect(emittedBytes).not.toBe(priorBytes);
    }

    model.lastEmittedBytes = emittedBytes;
    model.lastEmittedPlaintext = model.plaintext;
    model.lastEmittedPolicyKey = activeKey;
  }
  toString(): string {
    return `Emit(failEncrypt=${this.failEncrypt})`;
  }
}

describe("SOPS re-emission & recipient rotation properties", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  it.prop(
    [
      fc.subarray([...RECIPIENT_POOL], { minLength: 1 }),
      fc.subarray([...RECIPIENT_POOL, ...GCP_KMS_POOL]),
      fc.commands(
        [
          fc.stringMatching(/^[a-f0-9]{8}$/).map((hex) => new ChangePlaintextCmd(hex)),
          fc
            .tuple(
              fc.constantFrom<"add-age" | "revoke-age" | "reorder" | "toggle-regex">(
                "add-age",
                "revoke-age",
                "reorder",
                "toggle-regex",
              ),
              fc.constantFrom(...RECIPIENT_POOL),
            )
            .map(([kind, recipient]) => new MutateRecipientsCmd(kind, recipient)),
          fc.constantFrom(...GCP_KMS_POOL).map((rid) => new MutateRecipientsCmd("toggle-kms", rid)),
          fc
            .subarray([...RECIPIENT_POOL, ...GCP_KMS_POOL])
            .map((keys) => new SetAvailableKeysCmd(keys)),
          fc.constantFrom(false, false, false, true).map((fail) => new EmitCmd(fail)),
        ],
        { maxCommands: 16 },
      ),
    ],
    { numRuns: 60 },
  )(
    "never drops added recipients or retains revoked recipients across arbitrary rotation sequences",
    async (initialAge, initialKeys, cmds) => {
      const world = createSopsWorld({ age: initialAge, gcpKms: [] }, initialKeys);
      createdDirs.push(world.repoDir);
      const model: SopsModel = {
        plaintext: `apiVersion: v1\nkind: Secret\nmetadata:\n  name: "app-ihs"\nstringData:\n  secret: "deadbeef"\n`,
        lastEmittedBytes: null,
        lastEmittedPlaintext: null,
        lastEmittedPolicyKey: null,
      };

      await fc.asyncModelRun(() => ({ model, real: world }), cmds);
    },
  );

  it.prop(
    [
      fc.subarray(["age1a", "age1b", "age1c"], { minLength: 1 }),
      fc.subarray(["FP1", "FP2"]),
      fc.subarray(["arn:aws:kms:us-east-1:1:key/a", "arn:aws:kms:us-east-1:1:key/b"]),
      fc.subarray(["https://v1.vault.azure.net", "https://v2.vault.azure.net"]),
      fc.subarray(["https://vault1.internal", "https://vault2.internal"]),
      fc.integer({ min: 1, max: 1000 }),
      fc.integer({ min: 1, max: 1000 }),
    ],
    { numRuns: 50 },
  )(
    "extractSopsRecipientPolicy is invariant to recipient order & volatile fields across all providers",
    (ages, pgps, kmss, azures, vaults, nonceA, nonceB) => {
      const buildDoc = (reverse: boolean, nonce: number) => {
        const a = reverse ? [...ages].reverse() : ages;
        const p = reverse ? [...pgps].reverse() : pgps;
        const k = reverse ? [...kmss].reverse() : kmss;
        const z = reverse ? [...azures].reverse() : azures;
        const v = reverse ? [...vaults].reverse() : vaults;
        return [
          "kind: Secret",
          "sops:",
          `    kms:${k.length ? "" : " []"}`,
          ...k.flatMap((arn) => [
            `        - arn: ${arn}`,
            `          context:`,
            reverse ? `            team: web` : `            env: prod`,
            reverse ? `            env: prod` : `            team: web`,
            `          created_at: "2026-01-01T00:00:00Z"`,
            `          enc: kms-enc-${nonce}`,
          ]),
          `    azure_kv:${z.length ? "" : " []"}`,
          ...z.flatMap((url) => [
            `        - vault_url: ${url}`,
            `          name: key-1`,
            `          version: "v1"`,
            `          created_at: "2026-01-01T00:00:00Z"`,
            `          enc: az-enc-${nonce}`,
          ]),
          `    hc_vault:${v.length ? "" : " []"}`,
          ...v.flatMap((addr) => [
            `        - vault_address: ${addr}`,
            `          engine_path: transit`,
            `          key_name: sops-key`,
            `          created_at: "2026-01-01T00:00:00Z"`,
            `          enc: vault:v1:${nonce}`,
          ]),
          `    age:`,
          ...a.flatMap((r) => [
            `        - recipient: ${r}`,
            `          enc: |`,
            `            -----BEGIN AGE ENCRYPTED FILE-----`,
            `            nonce-${nonce}`,
            `            -----END AGE ENCRYPTED FILE-----`,
          ]),
          `    pgp:${p.length ? "" : " []"}`,
          ...p.flatMap((fp) => [
            `        - fp: ${fp}`,
            `          created_at: "2026-01-01T00:00:00Z"`,
            `          enc: |`,
            `            -----BEGIN PGP MESSAGE-----`,
            `            nonce-${nonce}`,
            `            -----END PGP MESSAGE-----`,
          ]),
          `    lastmodified: "2026-01-01T00:00:0${nonce % 10}Z"`,
          `    mac: mac-${nonce}`,
          `    version: 3.9.${nonce % 10}`,
        ].join("\n");
      };

      const p1 = extractSopsRecipientPolicy(buildDoc(false, nonceA));
      const p2 = extractSopsRecipientPolicy(buildDoc(true, nonceB));
      expect(p1).not.toBeNull();
      expect(p1).toBe(p2);
    },
  );

  it("extractSopsRecipientPolicy detects key_groups, shamir_threshold, and azure_kv version changes, and fails closed on invalid input", () => {
    const groupDoc = (threshold: number, reverseGroups: boolean) => {
      const g1 = ["        - age:", "            - recipient: age1one", "              enc: enc-1"];
      const g2 = ["        - pgp:", "            - fp: FINGERPRINT2", "              enc: enc-2"];
      return [
        "kind: Secret",
        "sops:",
        "    key_groups:",
        ...(reverseGroups ? [...g2, ...g1] : [...g1, ...g2]),
        `    shamir_threshold: ${threshold}`,
        "    mac: mac-1",
      ].join("\n");
    };

    const g1 = extractSopsRecipientPolicy(groupDoc(2, false));
    const g1Reordered = extractSopsRecipientPolicy(groupDoc(2, true));
    const gThreshold1 = extractSopsRecipientPolicy(groupDoc(1, false));
    expect(g1).not.toBeNull();
    expect(g1).toBe(g1Reordered);
    expect(g1).not.toBe(gThreshold1);

    // Azure KV key version is part of recipient identity (NOT stripped like top-level sops.version).
    const azV1 = extractSopsRecipientPolicy(
      "sops:\n  azure_kv:\n    - vault_url: https://v.vault.azure.net\n      name: k\n      version: v1\n      enc: x\n",
    );
    const azV2 = extractSopsRecipientPolicy(
      "sops:\n  azure_kv:\n    - vault_url: https://v.vault.azure.net\n      name: k\n      version: v2\n      enc: x\n",
    );
    expect(azV1).not.toBeNull();
    expect(azV2).not.toBeNull();
    expect(azV1).not.toBe(azV2);

    // Fail-closed cases: no recipients, anchors, multi-document stream, missing sops block.
    expect(extractSopsRecipientPolicy("sops:\n  mac: mac-1\n")).toBeNull();
    expect(extractSopsRecipientPolicy("kind: Secret\n")).toBeNull();
    expect(
      extractSopsRecipientPolicy("sops:\n  age:\n    - recipient: &a age1x\n      enc: e\n"),
    ).toBeNull();
    expect(
      extractSopsRecipientPolicy(
        "---\nsops:\n  age:\n    - recipient: age1x\n      enc: e\n---\nkind: Secret\n",
      ),
    ).toBeNull();
  });
});
