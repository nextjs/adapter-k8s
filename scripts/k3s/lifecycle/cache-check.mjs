import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function checkProduct(response, build, revision, previousNonce) {
  assert.equal(response.build, build, "wrong app version answered the product request");
  assert.equal(response.revision, revision, "stale product revision");
  assert.match(response.nonce, /^[a-f0-9-]{36}$/);
  if (previousNonce !== undefined) {
    assert.equal(response.nonce, previousNonce, "the second request recomputed the product");
  }
  return response.nonce;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [method, version, revision, nonce] = process.argv.slice(2);
  const id = readFileSync(version + ".id", "utf8").trim();
  const result = JSON.parse(readFileSync(0, "utf8"));
  if (method === "POST") {
    assert.equal(result.build, id);
    assert.equal(result.revision, Number(revision));
  } else {
    assert.equal(method, "GET");
    console.log(checkProduct(result, id, Number(revision), nonce));
  }
}
