import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chromium } from "../helpers/chromium.js";

const BASE = process.env.E2E_INTERCEPTION_BASE_URL?.replace(/\/$/, "");
const CHROMIUM = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium";

describe.skipIf(!BASE || !existsSync(CHROMIUM))("deployed interception fixture", () => {
  it("preserves rewritten dynamic params during an intercepted RSC navigation", async () => {
    const browser = await chromium();
    try {
      // next start keeps the original page mounted behind the intercepted modal.
      // Check the rendered slots, since a raw DOM dump also includes Flight scripts.
      const intercepted = await browser.page(`${BASE}/?navigate=1`);
      await intercepted.waitFor(
        "document.querySelector('#modal')?.textContent === 'intercepted:en:probe-user:1'",
      );
      expect(await intercepted.evaluate("document.querySelector('#children')?.textContent")).toBe(
        "Open intercepted route",
      );
      expect(await intercepted.evaluate("location.pathname")).toBe("/probe-user/p/1");

      const direct = await browser.page(`${BASE}/probe-user/p/1`);
      await direct.waitFor(
        "document.querySelector('#children')?.textContent === 'target:en:probe-user:1'",
      );
      expect(await direct.evaluate("document.querySelector('#modal')?.textContent")).toBe(
        "default",
      );
    } finally {
      await browser.close();
    }
  });
});
