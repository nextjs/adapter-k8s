import { replaySteps } from "../verification/model-mutations/replay.js";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", () => ({ open: vi.fn() }));
import { open } from "node:fs/promises";
import { createRetentionReader, signRetention, type RetainedBuild } from "../../src/retention.js";

afterEach(() => vi.restoreAllMocks());

for (const elapsed of [0, 249, 250, 400, -1]) {
  it(
    (elapsed === 400 ? "TLA replay: retention-read " : "") +
      `checks freshness after a delayed retention read (${elapsed}ms)`,
    async () => {
      const steps = elapsed === 400 ? replaySteps("retention-read") : undefined;
      steps?.take("startRead");
      let now = 1000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const asset = "/_next/static/immutable/chunks/old.js";
      const common = {
        defaultPool: "web",
        pools: ["web"],
        gracePeriodSeconds: 300,
        assets: [],
        actions: [],
        origin: "http://old:3000",
        expiresAt: 100000,
      };
      const builds: RetainedBuild[] = [
        { ...common, buildId: "new", deploymentId: "new" },
        { ...common, buildId: "old", deploymentId: "old", assets: [asset] },
      ];
      const bytes = Buffer.from(JSON.stringify({ new: signRetention(builds, "secret") }));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let captured!: () => void;
      const started = new Promise<void>((resolve) => {
        captured = resolve;
      });
      let reads = 0;
      const handle = {
        read: vi.fn(async (buffer: Buffer) => {
          if (reads++ > 0) return { bytesRead: 0, buffer };
          captured();
          await gate;
          bytes.copy(buffer);
          return { bytesRead: bytes.length, buffer };
        }),
        close: vi.fn(async () => {}),
      };
      vi.mocked(open).mockResolvedValue(handle as unknown as Awaited<ReturnType<typeof open>>);
      const reader = createRetentionReader({
        file: "/index.json",
        secret: "secret",
        buildId: "new",
      });
      const pending = reader(new URL("http://local" + asset), "GET");
      await started;
      steps?.take("publishShorterIndex");
      steps?.take("advance");
      steps?.take("advance");
      steps?.take("retireStandby");
      // Projection and its 300ms drain finish while the read holds the old bytes.
      now = 1000 + elapsed;
      release();
      const result = await pending;
      steps?.take("finishRead");
      steps?.done();
      if (elapsed >= 0 && elapsed < 250) expect(result?.buildId).toBe("old");
      else expect(result).toBeUndefined();
    },
  );
}
