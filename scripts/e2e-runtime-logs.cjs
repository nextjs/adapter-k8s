const { open } = require("node:fs/promises");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

// A deploy's build log is a one-time snapshot. Runtime consumers poll repeatedly,
// so read complete records only and never silently truncate a trace to its tail.
async function readRuntimeLogs(dir, { since, query, deadline }) {
  if (Date.now() >= deadline) throw new Error("Runtime log deadline expired");
  const file = await open(join(dir, ".adapter-server.log"), "r");
  try {
    const { size } = await file.stat();
    if (size > 32 * 1024 * 1024) throw new Error("Runtime log exceeds 32 MiB");
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      if (Date.now() >= deadline) throw new Error("Runtime log deadline expired");
      const { bytesRead } = await file.read(bytes, offset, size - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const lines = bytes.toString("utf8", 0, offset).split("\n");
    lines.pop();
    const messages = [];
    for (const line of lines) {
      const space = line.indexOf(" ");
      const time = Number(line.slice(0, space));
      if (space <= 0 || !Number.isFinite(time)) throw new Error("Missing runtime log timestamp");
      const message = line.slice(space + 1);
      if (time >= since.getTime() && (!query || message.includes(query))) messages.push(message);
    }
    return messages.join("\n");
  } finally {
    await file.close();
  }
}

module.exports = { readRuntimeLogs };

if (require.main === module) {
  // Stamp at the pipe, not at poll time. Keep stdout and stderr in a single ordered stream.
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
    process.stdout.write(Date.now() + " " + line + "\n");
  });
}
