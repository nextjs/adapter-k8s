// run-tests.js has no Jest setup passthrough. This preload lives only in the
// runner process. Leave other suites, the checkout and child NODE_OPTIONS alone.
const childProcess = require("node:child_process");
const { join } = require("node:path");
const spawn = childProcess.spawn;
const jestPath = join(process.cwd(), "node_modules/.bin/jest");
// These fixtures call getRuntimeLogs on custom deploys. revalidation-sync-io
// explicitly skips that call and needs no special setup.
const consumers =
  /^test\/e2e\/app-dir\/(otel-middleware-trace|otel-span-end|on-request-error-render-scope)\//;
childProcess.spawn = function (command, args, options) {
  if (command === jestPath && Array.isArray(args) && args.some((arg) => consumers.test(arg))) {
    return spawn(command, [...args, "--config=" + join(__dirname, "e2e-jest-config.cjs")], {
      ...options,
      env: { ...(options?.env ?? process.env), ADAPTER_K8S_E2E_RUNTIME_LOGS: "1" },
    });
  }
  return spawn(...arguments);
};
