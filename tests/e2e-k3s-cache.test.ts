import { expect, it } from "vitest";
import { checkProduct } from "../scripts/k3s/lifecycle/cache-check.mjs";

const first = {
  build: "blue",
  revision: 2,
  nonce: "da05889b-621b-4b2a-8fa7-8b2b9ec1ba4c",
};

it("requires both the first post-rollback revision and a subsequent cache hit", () => {
  const nonce = checkProduct(first, "blue", 2);
  expect(nonce).toBe(first.nonce);
  expect(checkProduct(first, "blue", 2, nonce)).toBe(nonce);
  expect(() => checkProduct(first, "green", 2)).toThrow(/wrong app version/);
  expect(() => checkProduct(first, "blue", 3)).toThrow(/stale/);
  expect(() => checkProduct(first, "blue", 2, "another-render")).toThrow(/recomputed/);
  expect(() => checkProduct({ ...first, nonce: undefined }, "blue", 2)).toThrow();
});
