import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readRuntimeLogs } from "../scripts/e2e-runtime-logs.cjs";

const dirs: string[] = [];
function fixture(log: string) {
  const dir = mkdtempSync(join(tmpdir(), "runtime-logs-"));
  dirs.push(dir);
  writeFileSync(join(dir, ".adapter-server.log"), log);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const window = { since: new Date(20), query: undefined, deadline: Number.MAX_SAFE_INTEGER };

it("limits reads to this deployment and includes the exact millisecond boundary", async () => {
  const first = fixture("19 old\n20 span 1\n21   detail\n21 span 2\n");
  const other = fixture("20 other\n");
  expect(await readRuntimeLogs(first, window)).toBe("span 1\n  detail\nspan 2");
  expect(await readRuntimeLogs(other, window)).toBe("other");
});

it("does not parse a partial JSON line and treats a query as literal text", async () => {
  const dir = fixture('20 [otel] {"id":1}\n21 other\n22 [otel] {"id":');
  expect(await readRuntimeLogs(dir, { ...window, query: "[otel]" })).toBe('[otel] {"id":1}');
});

it("fails visibly on expired deadlines or missing logs", async () => {
  const dir = fixture("");
  await expect(readRuntimeLogs(dir, { ...window, deadline: 0 })).rejects.toThrow(/deadline/);
  await expect(readRuntimeLogs(join(dir, "missing"), window)).rejects.toThrow(/ENOENT/);
});

it("timestamps complete lines including Unicode and a final unterminated line", () => {
  const script = fileURLToPath(new URL("../scripts/e2e-runtime-logs.cjs", import.meta.url));
  const output = execFileSync(process.execPath, [script], {
    input: "one\r\ntwø\nlast",
    encoding: "utf8",
  });
  expect(output).toMatch(/^\d+ one\n\d+ twø\n\d+ last\n$/);
});

it("limits the Jest override to log consumers and preserves the upstream setup", () => {
  const cwd = fixture("");
  writeFileSync(
    join(cwd, "jest.config.js"),
    'module.exports = async () => ({rootDir: "test", setupFilesAfterEnv: ["original"], verbose: true})',
  );
  const runner = fileURLToPath(new URL("../scripts/e2e-jest-runner.cjs", import.meta.url));
  // Run in a child so the runner hook cannot affect Vitest or other suites.
  const result = execFileSync(
    process.execPath,
    [
      "-e",
      `
    const cp = require("node:child_process");
    cp.spawn = (...args) => args;
    require(process.argv[1]);
    const jest = require("node:path").join(process.cwd(), "node_modules/.bin/jest");
    const file = "test/e2e/app-dir/otel-span-end/otel-span-end.test.ts";
    const options = {env:{KEEP:"yes"}, shell:false};
    const [, args, opts] = cp.spawn(jest, [file], options);
    require(args[1].slice("--config=".length))().then(config => console.log(JSON.stringify({
      config, opts, original: options,
      other: cp.spawn(jest, ["test/e2e/app-dir/another/test.ts"], options),
      unrelated: cp.spawn("another-command", [file]),
    })));
  `,
      runner,
    ],
    { cwd, encoding: "utf8" },
  );
  const data = JSON.parse(result);
  expect(data.config).toMatchObject({
    rootDir: join(cwd, "test"),
    verbose: true,
    setupFilesAfterEnv: ["original", expect.stringMatching(/e2e-jest-logs\.cjs$/)],
  });
  expect(data.opts).toEqual({
    env: { KEEP: "yes", ADAPTER_K8S_E2E_RUNTIME_LOGS: "1" },
    shell: false,
  });
  expect(data.original.env).toEqual({ KEEP: "yes" });
  expect(data.other.slice(1)).toEqual([["test/e2e/app-dir/another/test.ts"], data.original]);
  expect(data.unrelated).toHaveLength(2);
});
