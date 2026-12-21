async function check() {
  if (process.argv[2] === "replicas") {
    const ips = require("node:fs").readFileSync(0, "utf8").trim().split(/\s+/);
    if (ips.length !== 2 || new Set(ips).size !== 2 || !ips.every(require("node:net").isIPv4))
      throw new Error("Expected two distinct pool pod IPs");
    for (const ip of ips) {
      const probe = await fetch("http://" + ip + ":3000/readyz", {
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (!probe.ok) throw new Error("Pool replica readiness failed");
      await probe.body?.cancel();
    }
    console.log("Both pool replicas reachable from the gateway pod");
    return;
  }
  const response = await fetch("http://127.0.0.1:9901/stats?format=json", {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Envoy stats request failed");
  const { stats } = await response.json();
  const get = (name) => stats.find((s) => s.name === name)?.value;
  const messages = get("http.ingress_http.ext_proc.stream_msgs_received");
  const failures = get("http.ingress_http.ext_proc.streams_failed");
  const gzip = get(
    "http.ingress_http.compressor.envoy.compression.gzip.compressor.gzip.response.compressed",
  );
  const current = {
    messages,
    failures,
    gzip,
    tlsErrors: get("cluster.routing_service.ssl.connection_error"),
    handshakes: get("cluster.routing_service.ssl.handshake"),
  };
  const fs = require("node:fs");
  const snapshot = "/tmp/ready-stats.json";
  if (process.argv[2] === "snapshot") {
    fs.writeFileSync(snapshot, JSON.stringify(current), { flag: "wx" });
    return;
  }
  const baseline = JSON.parse(fs.readFileSync(snapshot, "utf8"));
  console.log("Envoy fixture counters", verifyTraffic(baseline, current, process.argv[2]));
}

function verifyTraffic(before, after, fixture) {
  const messages = after.messages - before.messages;
  const failures = after.failures - before.failures;
  const gzip = after.gzip - before.gzip;
  // Distinguish "0 new messages, 0 errors" (setup-only suites that have not
  // sent a post-readiness request yet) from hard ext_proc/TLS failures so the
  // cleanup hook only nudges /healthz in the zero-traffic case.
  if (
    messages === 0 &&
    failures === 0 &&
    !(fixture === "helm" && (!(after.handshakes > 0) || after.tlsErrors > 0))
  ) {
    const error = new Error("Expected successful ext_proc traffic after readiness");
    error.code = "NO_TRAFFIC";
    throw error;
  }
  if (!(messages > 0) || failures !== 0)
    throw new Error("Expected successful ext_proc traffic after readiness");
  if (fixture === "compression" && !(gzip > 0))
    throw new Error("Expected gzip traffic after readiness");
  // Envoy reuses the HTTP/2 connection opened during readiness. Count the
  // handshake over its lifetime and the callouts only after the snapshot.
  if (fixture === "helm") {
    if (!(after.handshakes > 0) || after.tlsErrors > 0)
      throw new Error("Expected TLS handshakes without connection errors");
    return { messages, failures, handshakes: after.handshakes };
  }
  return { messages, failures, gzip };
}
module.exports = { verifyTraffic };
if (require.main === module)
  check().catch((error) => {
    console.error(error.message);
    process.exitCode = error.code === "NO_TRAFFIC" ? 3 : 1;
  });
