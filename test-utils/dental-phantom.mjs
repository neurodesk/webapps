import assert from "node:assert/strict";
import { regressionFixtures } from "./example-fixtures.mjs";

// Use the file the browser actually loads. Deriving both arguments from the
// app's own constants would accept a mistyped name or digest in those constants.
export function assertDentalPhantom(appId, matches) {
  const [example] = regressionFixtures(appId);
  const [file] = example.files;
  const { name, sha256 } = file;
  assert.equal(matches(name, sha256), true);
  assert.equal(matches("renamed-" + name, sha256), false);
  const differentDigest = sha256.slice(0, -1) + (sha256.endsWith("0") ? "1" : "0");
  assert.equal(matches(name, differentDigest), false);
  return file;
}
