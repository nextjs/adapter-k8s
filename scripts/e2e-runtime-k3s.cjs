const { execFile } = require("node:child_process");
const { constants } = require("node:fs");
const { open, realpath } = require("node:fs/promises");
const { isAbsolute, join } = require("node:path");
const { promisify } = require("node:util");

const run = promisify(execFile);
const MAX_BYTES = 8 * 1024 * 1024;
const GKE_CONTEXT_RE =
  /^gke_[a-z][a-z0-9-]{4,28}[a-z0-9]_[a-z]+-[a-z]+[0-9](-[a-z])?_[a-z][a-z0-9-]{0,39}$/;

function isAllowedSuiteContext(context, suite) {
  if (context === "k3s-lab") return true;
  return (
    GKE_CONTEXT_RE.test(context ?? "") &&
    isAbsolute(suite ?? "") &&
    process.env.KUBECONFIG === join(suite, "kubeconfig")
  );
}

async function marker(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Invalid K3s fixture marker");
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead === bytes.length) throw new Error("Oversized K3s fixture marker");
    return bytes.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

// Next includes captured output in failed test reports. Keep the three consumers'
// event formats and diagnostics, never unrelated pod output or kubectl stderr.
function fixtureMessage(line) {
  const payload = /\[otel-span\] |SPAN_END:|ERROR_REPORT:/.exec(line);
  if (payload) {
    let event;
    try {
      event = JSON.parse(line.slice(payload.index + payload[0].length));
    } catch {
      throw new Error("Malformed K3s runtime event");
    }
    return (
      payload[0] +
      JSON.stringify(event, [
        "eventId",
        "event",
        "traceId",
        "id",
        "parentId",
        "spanId",
        "name",
        "type",
        "attributes",
        "http.target",
        "http.route",
        "next.route",
        "http.status_code",
        "links",
        "startTime",
        "endTime",
        "status",
        "message",
        "path",
        "renderSource",
        "before",
        "after",
        "date",
        "random",
      ])
    );
  }
  return [
    "/otel-span-end/clock/[slug]",
    "encountered the unstable value",
    "Error in instrumentation.onRequestError",
    "Date.now()",
  ]
    .filter((fragment) => line.includes(fragment))
    .join(" ");
}

// The suite creates a unique namespace for each testDir, even when several
// deployments of the same fixture run in parallel. Check both sides of that
// mapping before touching the cluster. The cleanup hook removes the live marker.
async function readK3sRuntimeLogs(dir, { since, query, deadline }) {
  const {
    K3S_SUITE_RUN: id,
    K3S_SUITE_DIR: suite,
    K3S_TEST_CONTEXT,
    K3S_TEST_FIXTURE,
  } = process.env;
  if (
    !isAllowedSuiteContext(K3S_TEST_CONTEXT, suite) ||
    K3S_TEST_FIXTURE !== "helm" ||
    !/^[a-f0-9]{32}$/.test(id ?? "") ||
    !isAbsolute(suite ?? "")
  ) {
    throw new Error("Expected a K3s lab suite");
  }
  const namespace = (await marker(join(dir, ".adapter-k3s-" + id))).trimEnd();
  if (
    !new RegExp("^adapter-e2e-" + id + "-[a-z0-9]{5}$").test(namespace) ||
    (await marker(join(suite, "live", namespace))) !== (await realpath(dir)) + "\n"
  ) {
    throw new Error("K3s fixture ownership mismatch");
  }

  async function kubectl(args, maxBuffer = 64 * 1024) {
    const timeout = Math.min(deadline - Date.now(), 10_000);
    if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Runtime log deadline expired");
    try {
      const { stdout } = await run(
        process.env.KUBECTL || "kubectl",
        [
          "--context=" + K3S_TEST_CONTEXT,
          "--namespace=" + namespace,
          "--request-timeout=10s",
          ...args,
        ],
        { timeout, killSignal: "SIGKILL", maxBuffer },
      );
      return stdout;
    } catch (error) {
      if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        throw new Error("K3s runtime log size limit exceeded");
      throw new Error("K3s runtime log " + args[0] + " failed");
    }
  }

  // Require the exact topology installed by the post-renderer. A partial
  // result would turn a failed log poll into a misleading trace assertion.
  const pods = await kubectl([
    "get",
    "pods",
    "-l",
    "app.kubernetes.io/component in (default,routing-service)",
    "-o",
    'jsonpath={range .items[*]}{.metadata.name}{" "}{.metadata.labels.app\\.kubernetes\\.io/component}{"\\n"}{end}',
  ]);
  const sources = new Map();
  for (const row of pods.trim().split("\n")) {
    const match = /^([a-z0-9][a-z0-9.-]*) (default|routing-service)$/.exec(row);
    if (!match) throw new Error("Unexpected K3s runtime pod");
    sources.set(match[1], match[2] === "default" ? "pool-server" : "routing-service");
  }
  if (sources.size !== 3 || [...sources.values()].filter((c) => c === "pool-server").length !== 2) {
    throw new Error("Incomplete K3s runtime pod set");
  }
  const logs = await Promise.all(
    [...sources].map(([name, container]) =>
      kubectl(
        [
          "logs",
          name,
          "-c",
          container,
          "--timestamps",
          "--tail=-1",
          "--since-time=" + since.toISOString(),
        ],
        MAX_BYTES,
      ),
    ),
  );
  const events = [];
  let records = 0;
  for (const log of logs) {
    if (log && !log.endsWith("\n")) throw new Error("Incomplete K3s runtime log line");
    for (const line of log.split("\n")) {
      if (!line) continue;
      if (++records > 100_000 || Date.now() >= deadline)
        throw new Error("K3s runtime log poll limit exceeded");
      const space = line.indexOf(" ");
      const timestamp = line.slice(0, space);
      const time = Date.parse(timestamp);
      if (space < 1 || !Number.isFinite(time)) throw new Error("Missing K3s runtime log timestamp");
      if (time < since.getTime()) continue;
      const message = fixtureMessage(line.slice(space + 1));
      if (message && (!query || message.includes(query))) events.push({ time, message });
    }
  }
  if (deadline <= Date.now()) throw new Error("Runtime log deadline expired");
  return events
    .sort((a, b) => a.time - b.time)
    .map(({ message }) => message)
    .join("\n");
}

module.exports = { readK3sRuntimeLogs };
