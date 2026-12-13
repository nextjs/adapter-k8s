// The test transfers the actual staged images' contexts, then atomically
// publishes the build IDs. Generate the shared value only inside this pod.
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");

async function start() {
  const children = new Set();
  let stopping = false;
  process.on("SIGTERM", () => {
    stopping = true;
    if (!children.size) process.exit(0);
    for (const child of children) child.kill();
  });
  while (!existsSync("/tmp/ready")) await delay(100);
  const [build, deployment] = readFileSync("/tmp/ready", "utf8").split("\n");
  const common = {
    ...process.env,
    NODE_ENV: "production",
    NEXT_BUILD_ID: build,
    NEXT_DEPLOYMENT_ID: deployment,
    INTERNAL_HEADER_SECRET: randomBytes(32).toString("hex"),
    ADAPTER_K8S_LISTEN_HOST: "127.0.0.1",
    VALKEY_URL: "redis://127.0.0.1:6379",
  };
  function launch(cwd, file, env) {
    const child = spawn(process.execPath, [file], {
      cwd,
      stdio: "inherit",
      env: { ...common, CONFIG_DIR: cwd + "/config", ...env },
    });
    children.add(child);
    child.on("exit", () => {
      children.delete(child);
      if (!stopping) process.exit(1);
    });
  }
  launch("/tmp/pools/default/context", "pool-server.cjs", {
    PORT: "3000",
    POOL_NAME: "default",
  });
  launch("/tmp/routing-service/context", "routing-service.cjs", {
    PORT: "8443",
    ADAPTER_K8S_ROUTING_INSECURE_PLAINTEXT: "1",
    ROUTING_FAIL_OPEN: "false",
  });
}
start();
