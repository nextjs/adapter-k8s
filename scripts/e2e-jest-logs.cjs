// Loaded by Jest after the upstream setup, in the same module registry as the fixture.
// Next 16.5's custom-script deploy mode exposes build logs but throws on every
// getRuntimeLogs call. Keep the actual Next tests and their trace assertions intact.
const { join } = require("node:path");
const { readRuntimeLogs } = require("./e2e-runtime-logs.cjs");
// Wait for e2e-utils to initialize its circular import of NextDeployInstance.
beforeAll(() => {
  const { NextDeployInstance } = require(join(process.cwd(), "test/lib/next-modes/next-deploy"));

  NextDeployInstance.prototype.getRuntimeLogs = function (options) {
    if (process.env.K3S_SUITE_RUN) {
      return require("./e2e-runtime-k3s.cjs").readK3sRuntimeLogs(this.testDir, options);
    }
    return readRuntimeLogs(this.testDir, options);
  };
});
