import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readK3sRuntimeLogs } from "../scripts/e2e-runtime-k3s.cjs";
import { prepareDeployment } from "../scripts/k3s/helm.mjs";

const id = "a".repeat(32);
const ns = "adapter-e2e-" + id + "-abcde";
const since = new Date("2026-12-01T00:00:00.123Z");
const options = { since, deadline: Number.MAX_SAFE_INTEGER, query: undefined };
let root: string, dir: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "k3s-runtime-")));
  dir = join(root, "fixture");
  mkdirSync(dir);
  mkdirSync(join(root, "live"));
  writeFileSync(join(dir, ".adapter-k3s-" + id), ns + "\n");
  writeFileSync(join(root, "live", ns), dir + "\n");
  vi.stubEnv("K3S_SUITE_RUN", id);
  vi.stubEnv("K3S_SUITE_DIR", root);
  vi.stubEnv("K3S_TEST_CONTEXT", "k3s-lab");
  vi.stubEnv("K3S_TEST_FIXTURE", "helm");
  vi.stubEnv("KUBECTL", join(root, "kubectl"));
  writeFileSync(
    join(root, "kubectl"),
    `#!${process.execPath}
const fs=require("fs");
const args=process.argv.slice(2);
fs.appendFileSync(__dirname+"/calls", JSON.stringify(args)+"\\n");
if(args[3]==="get"){
  console.log("pool-1 default");
  if(process.env.CASE!=="partial") console.log("pool-2 default");
  console.log("router routing-service");
}else if (args[3]==="logs") {
  if(process.env.CASE==="failed"){console.error("private");process.exit(1)}
  if(process.env.CASE==="huge"){process.stdout.write("x".repeat(9*1024*1024));}
  else if(process.env.CASE==="bad")console.log("missing timestamp");
  else process.stdout.write(fs.readFileSync(__dirname+"/"+args[4]));
}else process.exit(1);
`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(root, "pool-1"),
    '2026-12-01T00:00:00.122Z ERROR_REPORT:{"path":"old"}\n2026-12-01T00:00:00.125Z ERROR_REPORT:{"path":"/ssr","secret":"private"}\n',
  );
  writeFileSync(
    join(root, "pool-2"),
    '2026-12-01T00:00:00.124Z SPAN_END:{"name":"span"}\n2026-12-01T00:00:00.126Z encountered the unstable value Date.now() private\n',
  );
  writeFileSync(
    join(root, "router"),
    '2026-12-01T00:00:00.123000001Z [otel-span] {"id":"x","attributes":{"http.route":"/","authorization":"private"}}\n2026-12-01T00:00:00.124Z private\n',
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("merges the two pools and routing events by timestamp, retaining only fixture diagnostics", async () => {
  expect(await readK3sRuntimeLogs(dir, options)).toBe(
    [
      '[otel-span] {"id":"x","attributes":{"http.route":"/"}}',
      'SPAN_END:{"name":"span"}',
      'ERROR_REPORT:{"path":"/ssr"}',
      "encountered the unstable value Date.now()",
    ].join("\n"),
  );
  const calls = readFileSync(join(root, "calls"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(calls).toHaveLength(4);
  for (const args of calls)
    expect(args.slice(0, 2)).toEqual(["--context=k3s-lab", "--namespace=" + ns]);
  expect(calls.slice(1).map((args) => args.slice(3, 7))).toEqual(
    expect.arrayContaining([
      ["logs", "pool-1", "-c", "pool-server"],
      ["logs", "pool-2", "-c", "pool-server"],
      ["logs", "router", "-c", "routing-service"],
    ]),
  );
  for (const args of calls.slice(1)) expect(args).toContain("--since-time=" + since.toISOString());
  expect(await readK3sRuntimeLogs(dir, { ...options, query: "[otel-span]" })).toBe(
    '[otel-span] {"id":"x","attributes":{"http.route":"/"}}',
  );
});

it("refuses expired requests, a different context, and another fixture in the same suite before kubectl", async () => {
  await expect(readK3sRuntimeLogs(dir, { ...options, deadline: 0 })).rejects.toThrow(/deadline/);
  vi.stubEnv("K3S_TEST_CONTEXT", "other");
  await expect(readK3sRuntimeLogs(dir, options)).rejects.toThrow(/lab suite/);
  // A GKE context must also be pinned to the suite's isolated kubeconfig file.
  vi.stubEnv("K3S_TEST_CONTEXT", "gke_my-proj-1_us-central1-a_adapter-k8s-e2e");
  vi.stubEnv("KUBECONFIG", "/tmp/ambient-kubeconfig");
  await expect(readK3sRuntimeLogs(dir, options)).rejects.toThrow(/lab suite/);
  vi.stubEnv("K3S_TEST_CONTEXT", "k3s-lab");
  writeFileSync(join(root, "live", ns), dir + "-other\n");
  await expect(readK3sRuntimeLogs(dir, options)).rejects.toThrow(/ownership/);
  expect(existsSync(join(root, "calls"))).toBe(false);
});

it("accepts a canonical GKE suite context when pinned to the isolated suite kubeconfig", async () => {
  const gkeCtx = "gke_my-proj-1_us-central1-a_adapter-k8s-e2e";
  vi.stubEnv("K3S_TEST_CONTEXT", gkeCtx);
  vi.stubEnv("KUBECONFIG", join(root, "kubeconfig"));
  expect(await readK3sRuntimeLogs(dir, { ...options, query: "[otel-span]" })).toBe(
    '[otel-span] {"id":"x","attributes":{"http.route":"/"}}',
  );
  const calls = readFileSync(join(root, "calls"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  for (const args of calls) {
    expect(args.slice(0, 2)).toEqual(["--context=" + gkeCtx, "--namespace=" + ns]);
  }
});

it.each([
  ["failed", /logs failed$/],
  ["bad", /timestamp/],
  ["partial", /Incomplete/],
  ["huge", /limit exceeded/],
] as const)(
  "rejects %s polls without returning partial traces or kubectl stderr",
  async (kind, expected) => {
    vi.stubEnv("CASE", kind);
    await expect(readK3sRuntimeLogs(dir, options)).rejects.toThrow(expected);
  },
);

it("only forwards the fixture's binary instrumentation switch to a staged runtime", () => {
  const env = () => {
    const app = {
      name: "pool-server",
      env: [] as { name: string; value: string }[],
      volumeMounts: [],
    };
    prepareDeployment({ spec: { template: { spec: { containers: [app], volumes: [] } } } });
    return app.env.find(({ name }) => name === "ENABLE_OTEL")?.value;
  };
  vi.stubEnv("ENABLE_OTEL", "1");
  vi.stubEnv("ADAPTER_K8S_E2E_RUNTIME_LOGS", undefined);
  expect(env()).toBeUndefined();
  vi.stubEnv("ADAPTER_K8S_E2E_RUNTIME_LOGS", "1");
  expect(env()).toBe("1");
  vi.stubEnv("ENABLE_OTEL", "other");
  expect(env()).toBeUndefined();
});

it("wires the K3s reader to the upstream instance without changing the Next checkout", () => {
  const stub = join(root, "test/lib/next-modes");
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, "next-deploy.js"), "exports.NextDeployInstance = class {};");
  const setup = fileURLToPath(new URL("../scripts/e2e-jest-logs.cjs", import.meta.url));
  const logs = execFileSync(
    process.execPath,
    [
      "-e",
      `
    global.beforeAll=fn=>fn();
    require(process.argv[1]);
    const {NextDeployInstance}=require("./test/lib/next-modes/next-deploy");
    const fixture=new NextDeployInstance();
    fixture.testDir=process.argv[2];
    fixture.getRuntimeLogs({since:new Date(process.argv[3]),deadline:Date.now()+5000,query:"ERROR_REPORT:"}).then(console.log)
  `,
      setup,
      dir,
      since.toISOString(),
    ],
    { cwd: root, encoding: "utf8" },
  );
  expect(logs.trim()).toBe('ERROR_REPORT:{"path":"/ssr"}');
});
