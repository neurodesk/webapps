import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appDir = dirname(__dirname);
const contract = JSON.parse(readFileSync(join(appDir, "automation.json"), "utf8"));
const examples = JSON.parse(readFileSync(join(appDir, "examples.json"), "utf8"));
const html = readFileSync(join(appDir, "index.html"), "utf8");

test("automation.json parameters match index.html form controls and example presets", () => {
  assert.equal(contract.schemaVersion, 2);
  assert.equal(contract.app, "emg-explorer");
  const params = contract.operations.analyze.parameters;
  for (const paramId of Object.keys(params)) {
    assert.ok(
      html.includes(`id="${paramId}"`),
      `index.html is missing form control for automation parameter "${paramId}"`,
    );
  }
  assert.equal(examples.length, 2);
  for (const ex of examples) {
    assert.ok(ex.expectedResult && ex.expectedResult.length > 20);
    for (const key of Object.keys(ex.parameters)) {
      assert.ok(key in params, `Example "${ex.id}" sets unknown parameter "${key}"`);
    }
    for (const file of ex.files) {
      assert.equal(file.role, "signal");
      assert.match(
        file.url,
        /^https:\/\/huggingface\.co\/datasets\/neurodeskorg\/webapps\/resolve\/[0-9a-f]{40}\/emg-explorer\//,
      );
      assert.match(file.sha256, /^[0-9a-f]{64}$/);
    }
  }
});

test("index.html adheres to imaging-workspace structure without inline styles or dialog markup", () => {
  assert.ok(html.includes('id="controls"'));
  assert.ok(html.includes('id="viewer"'));
  assert.ok(html.includes('id="status"'));
  assert.ok(html.includes('id="runButton"'));
  assert.ok(html.includes('id="privacyTemplate"'));
  assert.equal(html.includes("<dialog"), false);
  assert.equal(html.includes("<style"), false);
});
