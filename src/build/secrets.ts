// src/build/secrets.ts
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import {
  appendFileSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";

const OPERATOR_KEY_REL_PATH = ".k8s-adapter/internal-secret.key";
// Generated keys are 32 random bytes encoded as 64 hex chars. Accept any >=32-char
// printable non-whitespace key (and reject short/trivial values or whitespace-corrupted files)
// so hand-provisioned high-entropy keys keep working while weak/planted strings are refused.
const VALID_OPERATOR_KEY_RE = /^[\x21-\x7e]{32,512}$/;

/**
 * Returns true if `.k8s-adapter/internal-secret.key` (case-insensitively, guarding macOS/Windows
 * case-folding filesystems) or a `.k8s-adapter` submodule gitlink is tracked in the Git index for
 * `projectDir`. Legitimate GitOps artifacts under `.k8s-adapter/gitops/` remain allowed.
 * Returns false if `projectDir` is not inside a Git repo, `git` is unavailable, or untracked.
 */
function isGitTrackedOperatorKey(projectDir: string): boolean {
  try {
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--", ":(icase).k8s-adapter", ":(icase).k8s-adapter/*"],
      {
        cwd: projectDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const tracked = out.split("\0").filter(Boolean);
    return tracked.some((entry) => {
      const normalized = entry.replace(/\\/g, "/").toLowerCase();
      return normalized === ".k8s-adapter" || normalized === OPERATOR_KEY_REL_PATH;
    });
  } catch {
    return false;
  }
}

/**
 * Validate that `.k8s-adapter` and `.k8s-adapter/internal-secret.key` are neither Git-tracked
 * nor symlinks / special files (CWE-345). Throws before reading, writing, or chmodding.
 */
export function assertSafeOperatorKeyPath(projectDir: string): string {
  const stateDir = path.join(projectDir, ".k8s-adapter");
  const keyPath = path.join(stateDir, "internal-secret.key");

  if (isGitTrackedOperatorKey(projectDir)) {
    throw new Error(
      `[adapter-k8s] Refusing to use Git-tracked operator key "${OPERATOR_KEY_REL_PATH}". ` +
        `A source-controlled operator key lets anyone with repo access derive every per-build ` +
        `internal dispatch secret. Remove it from Git (` +
        `\`git rm --cached ${OPERATOR_KEY_REL_PATH}\`), delete and rotate the key file, or ` +
        `supply ADAPTER_K8S_INTERNAL_SECRET_KEY from a CI secret store.`,
    );
  }

  let stateDirStat: ReturnType<typeof lstatSync> | undefined;
  try {
    stateDirStat = lstatSync(stateDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (stateDirStat && (stateDirStat.isSymbolicLink() || !stateDirStat.isDirectory())) {
    throw new Error(
      `[adapter-k8s] Refusing to use operator state directory "${stateDir}": ` +
        `expected a real directory, not a symlink or non-directory.`,
    );
  }

  let keyStat: ReturnType<typeof lstatSync> | undefined;
  try {
    keyStat = lstatSync(keyPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (keyStat && (keyStat.isSymbolicLink() || !keyStat.isFile())) {
    throw new Error(
      `[adapter-k8s] Refusing to read or modify operator key "${keyPath}": ` +
        `expected a regular file, not a symlink or special file.`,
    );
  }

  return keyPath;
}

// Internal dispatch secret (routing service ↔ pools). N50 (review #20): emit.helm.ts used
// to mint `randomBytes(32)` on every render because nothing passed a value, so re-emitting
// the chart for an unchanged build rotated the secret. That is not cosmetic: the new Secret
// applies immediately while the CURRENTLY-SERVING pods keep the old value, so for the whole
// rollout window they reject the routing service's dispatch headers and fall back to local
// resolution — middleware runs TWICE per request (rate limits, analytics). It also made
// invariant 5 unauditable (you cannot diff a regenerated chart against what was applied).
//
// Derivation: HMAC-SHA256(operatorKey, "<releaseName>\0<buildId>"). Same build ⇒ same
// secret, forever; different builds ⇒ unrelated secrets; and the value is never guessable
// from public inputs, because the key is operator-held:
//   1. ADAPTER_K8S_INTERNAL_SECRET_KEY (CI: keep it in the CI secret store), else
//   2. .k8s-adapter/internal-secret.key — created here on first build with 32 random bytes,
//      mode 0600, in the state dir the build itself keeps gitignored
//      (ensureStateDirGitignored — "already-gitignored" used to be an assumption, and it was
//      false on the build-before-init GitOps flow).
// A build cannot read the cluster (the other option the review floated), so the key file is
// what makes the derivation stable across re-emits on the same machine/checkout.
// M4b, enforced at BUILD time (init's step 6 is the other writer): `.k8s-adapter/` holds
// generated secrets — the internal-secret HMAC key (deriveInternalSecret) and the rendered
// `internal-secret.yaml` carrying the dispatch secret inline — and the documented GitOps
// flow (docs/gitops.md) builds the application PR BEFORE `init` ever ran. Without this,
// that first build's `git add -A` commits the operator key and every per-build secret
// derivable from it (HMAC(key, "release\0buildId") is deterministic and documented in the
// emitted bundle README). Idempotent and append-only; silent when the rule is present.
export function ensureStateDirGitignored(projectDir: string): void {
  const gitignorePath = path.join(projectDir, ".gitignore");
  const ignoreLine = ".k8s-adapter/";
  try {
    const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf-8") : null;
    const alreadyIgnored =
      existing !== null && existing.split("\n").some((l) => l.trim() === ignoreLine);
    if (alreadyIgnored) return;
    if (existing === null) {
      writeFileSync(gitignorePath, `${ignoreLine}\n`);
    } else {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      appendFileSync(gitignorePath, `${prefix}${ignoreLine}\n`);
    }
    console.warn(
      `[adapter-k8s] Added "${ignoreLine}" to .gitignore — the directory holds generated ` +
        `secrets and deploy state and must never be committed.`,
    );
  } catch (err) {
    // Fail before deriveInternalSecret or chart emission writes anything under the state
    // directory. A warning is not enough here: a writable state directory beside an
    // unwritable .gitignore is exactly the partial-permission state that lets `git add -A`
    // commit both the operator key and the rendered Secret manifest.
    throw new Error(
      `[adapter-k8s] Could not add "${ignoreLine}" to .gitignore ` +
        `(${err instanceof Error ? err.message : String(err)}). Refusing to generate secret ` +
        `material until the directory is ignored.`,
    );
  }
}

// Exported for unit tests (key-file mode discipline and derivation stability are pinned there).
export async function deriveInternalSecret(
  projectDir: string,
  releaseName: string,
  buildId: string,
): Promise<string> {
  const envKey = process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
  let key: string | undefined = envKey && envKey.length > 0 ? envKey : undefined;
  if (key === undefined) {
    const keyPath = assertSafeOperatorKeyPath(projectDir);
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;

    let existingKey: string | undefined;
    try {
      const fh = await open(keyPath, fsConstants.O_RDONLY | noFollow);
      try {
        const stat = await fh.stat();
        if (!stat.isFile()) {
          throw new Error(
            `[adapter-k8s] Refusing to read operator key "${keyPath}": not a regular file.`,
          );
        }
        existingKey = (await fh.readFile("utf-8")).trim();
        if (existingKey.length > 0) {
          if (!VALID_OPERATOR_KEY_RE.test(existingKey)) {
            throw new Error(
              `[adapter-k8s] Invalid operator key in "${keyPath}": expected a high-entropy key ` +
                `(at least 32 printable non-whitespace characters, e.g. 64 hex chars). Delete the ` +
                `file to mint a fresh 256-bit key, or set ADAPTER_K8S_INTERNAL_SECRET_KEY.`,
            );
          }
          // Tighten pre-existing loose permissions via the already-opened O_NOFOLLOW fd (no TOCTOU).
          await fh.chmod(0o600);
        }
      } finally {
        await fh.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    if (existingKey !== undefined && existingKey.length > 0) {
      key = existingKey;
    } else {
      key = randomBytes(32).toString("hex");
      await mkdir(path.dirname(keyPath), { recursive: true });
      // Re-verify parent dir & key path before writing; open with O_NOFOLLOW so a symlink cannot
      // redirect key creation or chmod onto another file.
      assertSafeOperatorKeyPath(projectDir);
      const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow;
      const fh = await open(keyPath, flags, 0o600);
      try {
        await fh.writeFile(key, "utf-8");
        await fh.chmod(0o600);
      } finally {
        await fh.close();
      }
    }
  }
  return createHmac("sha256", key).update(`${releaseName}\0${buildId}`).digest("hex");
}
