// tests/adapter-secret-material.test.ts
//
// The internal dispatch secret's operator key (`.k8s-adapter/internal-secret.key`) and the
// gitignore rule that keeps the whole state directory out of commits. The documented GitOps
// flow (docs/gitops.md) runs `next build` on the application PR BEFORE `adapter-k8s init`
// ever ran — so the build itself must enforce both, not init alone.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  statSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveInternalSecret, ensureStateDirGitignored } from "../src/adapter.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-secret-"));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  delete process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
});

describe("ensureStateDirGitignored", () => {
  it("creates a .gitignore with the state-dir rule when none exists", () => {
    ensureStateDirGitignored(tmpDir);
    expect(readFileSync(path.join(tmpDir, ".gitignore"), "utf-8")).toBe(".k8s-adapter/\n");
  });

  it("appends to an existing .gitignore, repairing a missing trailing newline", () => {
    writeFileSync(path.join(tmpDir, ".gitignore"), "node_modules/\n.next");
    ensureStateDirGitignored(tmpDir);
    expect(readFileSync(path.join(tmpDir, ".gitignore"), "utf-8")).toBe(
      "node_modules/\n.next\n.k8s-adapter/\n",
    );
  });

  it("is idempotent and never duplicates the rule", () => {
    writeFileSync(path.join(tmpDir, ".gitignore"), "node_modules/\n.k8s-adapter/\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ensureStateDirGitignored(tmpDir);
    ensureStateDirGitignored(tmpDir);
    expect(readFileSync(path.join(tmpDir, ".gitignore"), "utf-8")).toBe(
      "node_modules/\n.k8s-adapter/\n",
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("fails closed when .gitignore cannot be updated but the state directory is writable", () => {
    // A directory at this path makes readFileSync fail while leaving projectDir writable. This
    // pins the partial-permission case that would otherwise mint committable secret material.
    mkdirSync(path.join(tmpDir, ".gitignore"));
    expect(() => ensureStateDirGitignored(tmpDir)).toThrow(
      /Could not add.*Refusing to generate secret material/,
    );
    expect(() => mkdirSync(path.join(tmpDir, ".k8s-adapter"))).not.toThrow();
  });
});

describe("deriveInternalSecret", () => {
  const keyPath = () => path.join(tmpDir, ".k8s-adapter", "internal-secret.key");

  it("mints a 256-bit key file with mode 0600 on first use", async () => {
    const secret = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    const key = readFileSync(keyPath(), "utf-8");
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    // macOS/Linux: exactly 0600 (owner rw only).
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
  });

  it("is deterministic per (release, buildId) and unrelated across builds", async () => {
    const a1 = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    const a2 = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    const b = await deriveInternalSecret(tmpDir, "my-app", "buildm");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
  });

  it("TIGHTENS a pre-existing loose-mode key file — writeFile's mode is creation-only", async () => {
    // Restored-from-backup / hand-created case: the file exists, is empty (so a fresh key
    // is written into it), and is world-readable.
    mkdirSync(path.dirname(keyPath()), { recursive: true });
    writeFileSync(keyPath(), "", { mode: 0o644 });
    expect(statSync(keyPath()).mode & 0o777).toBe(0o644);
    await deriveInternalSecret(tmpDir, "my-app", "buildn");
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
  });

  it("also tightens a loose PRE-EXISTING key that is simply read back", async () => {
    mkdirSync(path.dirname(keyPath()), { recursive: true });
    writeFileSync(keyPath(), `${"ab".repeat(32)}\n`, { mode: 0o644 });
    const secret = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
    // The existing key drove the derivation (rotation only ever happens by operator choice).
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
  });

  it("honors ADAPTER_K8S_INTERNAL_SECRET_KEY over the key file (CI secret store)", async () => {
    process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "ci-held-key";
    const secret = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    // The env key is used INSTEAD of the file: no key file is minted.
    expect(existsSync(keyPath())).toBe(false);
    delete process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
    const fileSecret = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    expect(secret).not.toBe(fileSecret);
  });

  it("refuses a Git-tracked .k8s-adapter/internal-secret.key even when .gitignore lists .k8s-adapter/ (CWE-345)", async () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    writeFileSync(path.join(tmpDir, ".gitignore"), ".k8s-adapter/\n");
    mkdirSync(path.dirname(keyPath()), { recursive: true });
    writeFileSync(keyPath(), "a".repeat(64), { mode: 0o600 });
    execFileSync("git", ["add", "-f", ".k8s-adapter/internal-secret.key"], { cwd: tmpDir });

    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).rejects.toThrow(
      /Refusing to use Git-tracked operator key/,
    );
  });

  it("refuses a symlinked operator key file and does not chmod the target (CWE-345)", async () => {
    const outsideTarget = path.join(tmpDir, "victim.txt");
    writeFileSync(outsideTarget, "b".repeat(64), { mode: 0o644 });
    mkdirSync(path.dirname(keyPath()), { recursive: true });
    symlinkSync(outsideTarget, keyPath());

    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).rejects.toThrow(
      /not a symlink or special file/,
    );
    // Victim permissions were never touched.
    expect(statSync(outsideTarget).mode & 0o777).toBe(0o644);
  });

  it("refuses a symlinked .k8s-adapter directory (CWE-345)", async () => {
    const outsideDir = path.join(tmpDir, "other-dir");
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, path.join(tmpDir, ".k8s-adapter"));

    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).rejects.toThrow(
      /Refusing to use operator state directory/,
    );
  });

  it("refuses a low-entropy or malformed operator key file (CWE-345)", async () => {
    mkdirSync(path.dirname(keyPath()), { recursive: true });
    writeFileSync(keyPath(), "short-key", { mode: 0o600 });

    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).rejects.toThrow(
      /Invalid operator key/,
    );
  });

  it("refuses a mixed-case Git-tracked operator key and allows tracked .k8s-adapter/gitops files (L3)", async () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    const gitopsFile = path.join(tmpDir, ".k8s-adapter", "gitops", "README.md");
    mkdirSync(path.dirname(gitopsFile), { recursive: true });
    writeFileSync(gitopsFile, "# GitOps bundle\n");
    execFileSync("git", ["add", "-f", ".k8s-adapter/gitops/README.md"], { cwd: tmpDir });

    // Tracked .k8s-adapter/gitops/* does NOT block an untracked operator key.
    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).resolves.toMatch(
      /^[a-f0-9]{64}$/,
    );

    // Mixed-case tracked .K8s-Adapter/Internal-Secret.key IS rejected (macOS/Windows case-folding guard).
    const mixedKey = path.join(tmpDir, ".K8s-Adapter", "Internal-Secret.key");
    mkdirSync(path.dirname(mixedKey), { recursive: true });
    writeFileSync(mixedKey, "d".repeat(64));
    execFileSync("git", ["add", "-f", ".K8s-Adapter/Internal-Secret.key"], { cwd: tmpDir });

    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).rejects.toThrow(
      /Refusing to use Git-tracked operator key/,
    );
  });
});
