// Run after npm ci. Pass a trusted local npm pack archive. Results on stdout are JSON.
// This measures warm loopback latency, with no TLS, gateway, shared cache or load ramp.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const tarball = resolve(process.argv[2] ?? "");
assert.match(tarball, /\.tgz$/, "Pass an adapter .tgz from npm pack");
const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
const fixture = join(root, "fixtures/main");
const reports = join(root, "reports");
const intervalMs = 100;
const warmups = 5;
const samples = 40;
const read = (f) => readFileSync(f, "utf8").trim();
const version = (pkg) => JSON.parse(read(join(pkg, "package.json"))).version;
const pin = JSON.parse(read(join(fixture, "package.json"))).dependencies.next;
assert.equal(version(join(root, "node_modules/@next/routing")), pin);
const env = {
  ...process.env,
  NEXT_TELEMETRY_DISABLED: "1",
  RAYON_NUM_THREADS: "2",
  ADAPTER_K8S_SKIP_STAGING: "0",
};
for (const name of [
  "POOL_NAME",
  "NEXT_ADAPTER_PATH",
  "NEXT_BUILD_ID",
  "NEXT_DEPLOYMENT_ID",
  "VALKEY_URL",
  "INTERNAL_HEADER_SECRET",
  "NODE_ENV",
])
  delete env[name];
const servers = new Set();
const dirs = [];

function scratch() {
  mkdirSync(reports, { recursive: true });
  const cwd = mkdtempSync(join(reports, "perf-"));
  dirs.push(cwd);
  return cwd;
}

function run(cwd, cmd, args) {
  execFileSync(cmd, args, { cwd, env, stdio: ["ignore", 2, 2], timeout: 180000 });
}

function build(adapter) {
  const cwd = scratch();
  for (const f of [
    "app",
    "pages",
    "proxy.ts",
    "public",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
  ])
    cpSync(join(fixture, f), join(cwd, f), { recursive: true });
  run(cwd, "npm", ["ci", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund"]);
  assert.equal(version(join(cwd, "node_modules/next")), pin);
  // Keep the same cache-component settings on both builds. Omit the managed target.
  const config = { cacheComponents: true, reactMaxHeadersLength: 400, experimental: { cpus: 2 } };
  if (adapter) {
    config.adapterPath = join(cwd, "adapter.config.mjs");
    writeFileSync(
      config.adapterPath,
      `
      import {createK8sAdapter,defineTarget,kubernetesCluster,manualExposure,portableRouting} from ${JSON.stringify(join(adapter, "package/dist/index.js"))};
      export default createK8sAdapter({
        pools:{default:{routes:["appPages","pages","appRoutes","pagesApi"],scaling:{min:1,max:1,targetCPU:70}}},
        cache:{enabled:false},containerStrategy:"traced-assets",
        target:defineTarget({cluster:kubernetesCluster(),exposure:manualExposure({hosts:[{hostname:"perf.test",tls:{enabled:false}}]}),routing:portableRouting()}),
      });
    `,
    );
  }
  writeFileSync(join(cwd, "next.config.mjs"), "export default " + JSON.stringify(config));
  run(cwd, process.execPath, ["node_modules/next/dist/bin/next", "build"]);
  return cwd;
}

async function serve(cwd, args, extra, pattern) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...env, NODE_ENV: "production", ...extra },
    stdio: ["ignore", "pipe", "inherit"],
  });
  servers.add(child);
  let port;
  let failed;
  child.once("error", (err) => {
    failed = err;
  });
  child.once("exit", () => servers.delete(child));
  let output = "";
  child.stdout.on("data", (chunk) => {
    if (port) return;
    output = (output + chunk).slice(-4096);
    port = Number(output.match(pattern)?.[1]);
  });
  for (let i = 0; i < 300; i++) {
    if (failed) throw failed;
    assert(servers.has(child), "Server stopped during startup");
    if (port) return "http://127.0.0.1:" + port;
    await wait(100);
  }
  throw new Error("No loopback listener after 30s");
}

const routes = ["/cdn-probe.txt", "/api/hello", "/from-mw", "/ssr", "deny"];
async function measure(base, route, kind) {
  await wait(intervalMs);
  const denied = route === "deny";
  const options = {
    redirect: "error",
    headers: { "accept-encoding": "identity", ...(denied ? { "x-gate": "deny" } : {}) },
    signal: AbortSignal.timeout(5000),
  };
  const url = base + (denied ? "/from-mw" : route);
  const start = performance.now();
  const response = await fetch(url, options);
  const body = await response.text();
  const elapsed = performance.now() - start;
  assert.equal(response.status, denied ? 403 : 200, kind + " " + route);
  if (denied) assert.equal(body, "Blocked by middleware");
  else if (route === "/cdn-probe.txt")
    assert.equal(body.trim(), read(join(fixture, "public/cdn-probe.txt")));
  else {
    assert.equal(response.headers.get("x-mw-marker"), "adapter-k8s-e2e");
    if (kind === "portable") assert.equal(response.headers.get("x-mw-tier"), "default");
    if (route === "/api/hello") {
      const value = JSON.parse(body);
      assert(
        value.ok === true &&
          value.service === "adapter-k8s-e2e" &&
          Number.isFinite(Date.parse(value.now)),
      );
    } else if (route === "/from-mw") assert.match(body, /Rewritten by middleware/);
    else assert.match(body, /data-testid="ssr-time">\d{4}-/);
  }
  return elapsed;
}

function summarize(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const pct = (p) => Number(sorted[Math.ceil(p * values.length) - 1].toFixed(3));
  return { p50Ms: pct(0.5), p95Ms: pct(0.95) };
}

function stop() {
  for (const child of servers) child.kill();
}
function cleanup() {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    stop();
    cleanup();
    process.exit(1);
  });

try {
  const archive = scratch();
  run(archive, "tar", ["-xf", tarball, "package/dist", "package/package.json"]);
  const ref = build();
  const app = build(archive);
  const context = join(app, ".k8s-adapter/output/pools/default/context");
  for (const pkg of ["next", "@next/routing"])
    assert.equal(version(join(context, "node_modules", pkg)), pin);
  const next = await serve(
    ref,
    ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "0"],
    {},
    /http:\/\/127\.0\.0\.1:(\d+)(?=\D)/,
  );
  const portable = await serve(
    context,
    ["pool-server.cjs"],
    {
      PORT: "0",
      POOL_NAME: "default",
      ADAPTER_K8S_LISTEN_HOST: "127.0.0.1",
      CONFIG_DIR: join(context, "config"),
      NEXT_BUILD_ID: read(join(app, ".next/BUILD_ID")),
      INTERNAL_HEADER_SECRET: randomBytes(32).toString("hex"),
    },
    /Pool server listening on port (\d+)(?=\D)/,
  );
  const targets = { next, portable };
  const data = Object.fromEntries(routes.map((route) => [route, { next: [], portable: [] }]));
  for (let i = -warmups; i < samples; i++) {
    // Alternate which server goes first, without overlapping requests.
    for (const route of routes) {
      for (const kind of i % 2 ? ["next", "portable"] : ["portable", "next"]) {
        const elapsed = await measure(targets[kind], route, kind);
        if (i >= 0) data[route][kind].push(elapsed);
      }
    }
  }
  const summary = Object.fromEntries(
    routes.map((route) => [
      route,
      { next: summarize(data[route].next), portable: summarize(data[route].portable) },
    ]),
  );
  console.log(
    JSON.stringify(
      {
        sha256,
        node: process.version,
        next: pin,
        intervalMs,
        warmups,
        samples,
        summary,
        rawMs: data,
      },
      null,
      2,
    ),
  );
} finally {
  stop();
  for (let i = 0; i < 50 && servers.size; i++) await wait(100);
  for (const child of servers) child.kill("SIGKILL");
  cleanup();
}
