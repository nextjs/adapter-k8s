import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, copyFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { verifyTraffic } from "../scripts/k3s/stats.cjs";

it.each([[], ["--help"], ["k3s-lab", "unknown"]])(
  "rejects missing context or unknown fixture before kubectl %#",
  (...args) => {
    const run = spawnSync("bash", ["scripts/e2e-k3s.sh", ...args], {
      env: { ...process.env, KUBECTL: "/nonexistent/kubectl" },
      encoding: "utf8",
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("Usage:");
  },
);

it("pins every operation and removes only its generated namespace on runner failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "adapter-k3s-"));
  try {
    copyFileSync("scripts/e2e-k3s.sh", join(dir, "e2e-k3s.sh"));
    writeFileSync(join(dir, "e2e-local.sh"), "exit 42\n");
    writeFileSync(
      join(dir, "kubectl"),
      `#!/bin/bash
echo "$*" >> "$CALLS"
case "$*" in
  *create*) cat >/dev/null; echo adapter-e2e-test1 ;;
esac
`,
      { mode: 0o700 },
    );
    const run = spawnSync("bash", [join(dir, "e2e-k3s.sh"), "k3s-lab"], {
      env: {
        ...process.env,
        KUBECTL: join(dir, "kubectl"),
        PATH: dir + ":" + process.env.PATH,
        CALLS: join(dir, "calls"),
      },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(run.status, run.stderr).toBe(42);
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    expect(calls.every((line) => line.startsWith("--context=k3s-lab "))).toBe(true);
    expect(calls.at(-2)).toContain(
      "-n adapter-e2e-test1 exec pool -c runtime -- node /config/stats.cjs rewrite",
    );
    expect(calls.at(-1)).toContain("delete namespace adapter-e2e-test1 ");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not count readiness retries or a previous gzip response as fixture traffic", () => {
  const ready = { messages: 4, failures: 1, gzip: 1 };
  expect(() => verifyTraffic(ready, ready, "rewrite")).toThrow(/ext_proc/);
  expect(() => verifyTraffic(ready, { ...ready, messages: 5 }, "compression")).toThrow(/gzip/);
  expect(() => verifyTraffic(ready, { ...ready, messages: 5, failures: 2 }, "rewrite")).toThrow(
    /ext_proc/,
  );
  expect(() =>
    verifyTraffic(ready, { ...ready, messages: 5, gzip: 2 }, "compression"),
  ).not.toThrow();
  expect(() => verifyTraffic(ready, {}, "rewrite")).toThrow(/ext_proc/);
});

it("requires an established TLS session for the Helm routing service", () => {
  const ready = { messages: 1, failures: 0, gzip: 0 };
  const current = { ...ready, messages: 6 };
  expect(() => verifyTraffic(ready, current, "helm")).toThrow(/TLS/);
  expect(verifyTraffic(ready, { ...current, handshakes: 1 }, "helm")).toMatchObject({
    handshakes: 1,
  });
});

it("rejects TLS connection errors even after a successful handshake", () => {
  const ready = { messages: 1, failures: 0, gzip: 0, handshakes: 1 };
  expect(() => verifyTraffic(ready, { ...ready, messages: 5, tlsErrors: 1 }, "helm")).toThrow(
    /TLS/,
  );
});

it("builds and pins a shared base before the two Kaniko child images", () => {
  const dir = mkdtempSync(join(tmpdir(), "adapter-k3s-images-"));
  try {
    const digest = "sha256:" + "b".repeat(64);
    writeFileSync(join(dir, "blue.id"), "blue123");
    for (const path of ["pool-base", "routing-service", "pools/default", "pools/secondary"]) {
      const base = join(dir, ".k8s-adapter/output", path);
      for (const layer of path === "pool-base"
        ? ["dependencies", "content", "fetch-cache"]
        : ["context"]) {
        mkdirSync(join(base, layer), { recursive: true });
      }
      for (const file of ["Dockerfile", ".dockerignore"]) writeFileSync(join(base, file), "");
    }
    const run = spawnSync(
      "bash",
      [
        "-c",
        `
set -euo pipefail
ns=lab
LAB_SECONDARY=1
roles=(pool routing secondary)
k() {
  case "$1" in
    create) cat ;;
    wait) return 0 ;;
    exec) tar -tzf - ;;
    get) echo ${digest} ;;
    *) exit 2 ;;
  esac
}
source "$1" blue`,
        "builder",
        resolve("scripts/k3s/lifecycle/build.sh"),
      ],
      { cwd: dir, encoding: "utf8", timeout: 5000 },
    );
    expect(run.status, run.stderr).toBe(0);
    const commands = run.stdout.split("\n").filter((line) => line.includes("exec /kaniko"));
    expect(commands).toHaveLength(4);
    expect(commands[0]).toContain("--destination=registry:5000/lab/pool-base:blue123");
    expect(run.stdout).toContain("fetch-cache/");
    expect(commands[2]).not.toContain("POOL_BASE_IMAGE");
    for (const [index, pool] of [
      [1, "default"],
      [3, "secondary"],
    ] as const) {
      expect(commands[index]).toContain(
        "--build-arg=POOL_BASE_IMAGE=registry:5000/lab/pool-base@" + digest,
      );
      expect(commands[index]).toContain(
        "--destination=registry:5000/lab/nextjs-app-" + pool + ":blue123",
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
