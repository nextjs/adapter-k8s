const { resolve } = require("node:path");

// Keep Next's full setup chain, including its gate transformer. Jest resolves
// rootDir relative to the config file, so anchor it back at the Next checkout.
module.exports = async function () {
  const config = await require(resolve("jest.config.js"))();
  return {
    ...config,
    rootDir: resolve(config.rootDir ?? "."),
    setupFilesAfterEnv: [
      ...(config.setupFilesAfterEnv ?? []),
      require.resolve("./e2e-jest-logs.cjs"),
    ],
  };
};
