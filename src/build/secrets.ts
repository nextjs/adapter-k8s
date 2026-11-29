// src/build/secrets.ts
import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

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
    const keyPath = path.join(projectDir, ".k8s-adapter", "internal-secret.key");
    if (existsSync(keyPath)) {
      key = readFileSync(keyPath, "utf-8").trim();
    }
    if (key === undefined || key.length === 0) {
      key = randomBytes(32).toString("hex");
      await mkdir(path.dirname(keyPath), { recursive: true });
      await writeFile(keyPath, key, { encoding: "utf-8", mode: 0o600 });
    }
    // writeFile's mode applies at CREATION only — a pre-existing key file (restored from a
    // loose backup, extracted from a tarball that dropped modes, hand-created empty) keeps
    // its mode, and the key then sits readable by every local user for the lifetime of
    // every deploy. Tighten unconditionally; deploy.ts's valkey-secret write pairs
    // writeFileSync+chmodSync for the same reason.
    await chmod(keyPath, 0o600);
  }
  return createHmac("sha256", key).update(`${releaseName}\0${buildId}`).digest("hex");
}
