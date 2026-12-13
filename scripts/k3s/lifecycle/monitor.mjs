import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const [port, ca, stop] = process.argv.slice(2);
const ids = new Map(
  ["blue", "green"].map((color) => [color, readFileSync(color + ".id", "utf8").trim()]),
);
while (!existsSync(stop)) {
  try {
    const id = randomUUID();
    const response = execFileSync(
      "curl",
      [
        "-fsS",
        "--noproxy",
        "*",
        "--max-time",
        "5",
        "--cacert",
        ca,
        "--connect-to",
        "next.lab.test::127.0.0.1:" + port,
        "-H",
        "x-lab-id: " + id,
        "-i",
        "https://next.lab.test/visit",
      ],
      { encoding: "utf8" },
    );
    const [headers, body] = response.split("\r\n\r\n");
    assert.match(headers, /^HTTP\/2 200/);
    assert.match(headers, /^x-lab-proxy: rewrite\r?$/im);
    const { version, build, pod } = JSON.parse(body);
    assert.ok(
      ids.has(version) &&
        ids.get(version) === build &&
        pod.startsWith("probe-default-" + build + "-"),
    );
    assert.equal(
      headers.match(/^x-lab-revision: (\S+)\r?$/im)?.[1],
      build,
      "middleware and app build differ",
    );
    const tier = headers.match(/^x-lab-tier: (pool|edge)\r?$/im)?.[1];
    assert.ok(tier);
    console.log(version, pod, id, tier);
  } catch {
    console.log("ERROR");
  }
  await sleep(250);
}
