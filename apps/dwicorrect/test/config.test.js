// DOM-independent unit test (Node, no browser). Browser behaviour is covered by the
// Playwright test in e2e/ — Node tests must not import modules that touch `document`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("automation declares every artifact role the run returns", () => {
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
  const declared = Object.keys(automation.operations.correct.artifacts).sort();
  const block = main.slice(main.indexOf("const rows = {"), main.indexOf("const summary = motionSummary"));
  const returned = [...block.matchAll(/(\w+): \{ description:/g)].map((match) => match[1]).sort();
  returned.push(...[...block.matchAll(/rows\["([a-z0-9-]+)"\] = \{/g)].map(match => match[1]));
  returned.sort();
  assert.ok(returned.includes("fieldSidecar"), returned.join(", "));
  assert.deepEqual(returned, declared);
});
