// Field interactions, clearing and compute discovery run in the browser suites.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

test("the RANSAC sample size sits in Advanced settings with histo2mri's default", () => {
  const advanced = html.slice(html.indexOf('id="advancedSettings"'), html.indexOf("</details>", html.indexOf('id="advancedSettings"')));
  assert.match(advanced, /<input id="ransacSampleSize" type="number" min="3" step="1" value="5"/);
});

test("the pixel-size message sits right above the run buttons", () => {
  const order = ["pixelSize", "exportMessage", "browserRunMessage", "browserRunButton", "runButton"].map((id) => html.indexOf(`id="${id}"`));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test("the examples carry their settings, not a sidecar file", () => {
  const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
  assert.ok(examples.length > 0);
  for (const example of examples) {
    assert.deepEqual(example.files.map((file) => file.role).sort(), ["brain-mask", "mri", "section"]);
    assert.deepEqual(example.parameters, { cleanslide: true, ransacSampleSize: 3 });
    const { orientation, rotation, flip, pixelSizeUm } = example.automation.parameters;
    assert.deepEqual({ orientation, rotation, flip, pixelSizeUm }, { orientation: "coronal", rotation: 0, flip: "x", pixelSizeUm: [20] });
  }
});

test("the MRI preprocessing tooltip stays short", () => {
  const tip = html.match(/aria-label="About MRI preprocessing">i<span class="nd-info-tooltip">([^<]*)</)[1];
  assert.ok(tip.length <= 200, `${tip.length} characters`);
});
