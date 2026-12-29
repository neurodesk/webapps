// The Input section's markup and wiring: the example menu first, then each image followed by its
// mask (MRI then brain mask, histology then tissue mask), each with its summary; one shared file
// field for each image, no image pair, and no RGB or BIDS sidecar input.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");

test("each image is followed by its mask: example, MRI, brain mask, histology, tissue mask", () => {
  const positions = [
    "exampleControl",
    "mriField", "mriInfo", "clearMri",
    "brainMaskDrop", "brainMaskInfo", "clearBrainMask",
    "histologyField", "histologyInfo", "clearHistology",
    "tissueMaskDrop", "tissueMaskInfo", "clearTissueMask", "cleanslideHint", "clearAll",
  ].map((id) => {
    const index = html.indexOf(`id="${id}"`);
    assert.ok(index >= 0, `#${id} is missing`);
    return index;
  });
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
});

test("each image has a summary line and no swap or image pair remains", () => {
  assert.match(html, /<p id="mriInfo" class="nd-file-info"/);
  assert.match(html, /<p id="histologyInfo" class="nd-file-info"/);
  assert.doesNotMatch(html, /imagePair|swap/i);
  assert.doesNotMatch(main, /createImagePair|swap\(/);
});

test("both images come from shared scan fields and the shared example selector", () => {
  assert.match(main, /createFileField\(\{ id: "mriInput", rootId: "mriDrop", kind: "image"/);
  assert.match(main, /createFileField\(\{ id: "histologyInput", rootId: "histologyDrop", kind: "image"/);
  assert.match(main, /createExampleSelector\(\{/);
  assert.doesNotMatch(main, /accept:/);
});

test("the RANSAC sample size sits in Advanced settings with histo2mri's default", () => {
  const advanced = html.slice(html.indexOf('id="advancedSettings"'), html.indexOf("</details>", html.indexOf('id="advancedSettings"')));
  assert.match(advanced, /<input id="ransacSampleSize" type="number" min="3" step="1" value="5"/);
});

test("the pixel size has no separate confirmation and the cleaning preview starts on the raw slide", () => {
  assert.doesNotMatch(html, /pixelConfirm|I checked this pixel size/);
  assert.doesNotMatch(main, /pixelConfirm/);
  assert.match(html, /<option value="raw" selected>Raw slide<\/option>/);
  assert.doesNotMatch(html, /<option value="rgb" selected>/);
  assert.match(main, /\$\("cleanView"\)\.value = "raw";/);
});

test("the pixel-size message sits right above the run buttons", () => {
  const order = ["pixelSize", "exportMessage", "browserRunMessage", "browserRunButton", "runButton"].map((id) => html.indexOf(`id="${id}"`));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test("no optional-inputs disclosure, RGB or BIDS sidecar input remains", () => {
  for (const id of ["optionalInputs", "rgbDrop", "rgbInput", "rgbInfo", "sidecarDrop", "sidecarInput", "sidecarInfo"]) {
    assert.doesNotMatch(html, new RegExp(`id="${id}"`), `#${id} is still in the page`);
    assert.doesNotMatch(main, new RegExp(`"${id}"`), `main.js still binds #${id}`);
  }
  assert.doesNotMatch(main, /loadSidecar|loadRgb|state\.sidecar|state\.rgb/);
  assert.match(html, /<label>Tissue mask <small>optional, TIFF or PNG<\/small>/);
  assert.match(html, />Export CLI<\/button>/);
  assert.doesNotMatch(html, /Export CLI &amp; sidecar/);
});

test("the tissue mask stays loadable with --cleanslide, and loading one turns --cleanslide off", () => {
  assert.doesNotMatch(main, /\$\("tissueMaskDrop"\)\.hidden/);
  assert.match(html, /<p id="cleanslideHint" class="nd-hint"[^>]*>cleanslide will make the tissue mask if none is loaded\.<\/p>/);
  const load = main.slice(main.indexOf("async function loadTissueMask"), main.indexOf("const LOADERS"));
  assert.match(load, /\$\("cleanslide"\)\.checked = false;/);
  assert.match(load, /\$\("clearTissueMask"\)\.addEventListener\("click"/);
});

test("the examples carry their settings, not a sidecar file", () => {
  const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
  for (const example of examples) {
    assert.deepEqual(example.files.map((file) => file.role).sort(), ["brain-mask", "mri", "section"]);
    assert.deepEqual(example.parameters, { cleanslide: true, ransacSampleSize: 3 });
    const { orientation, rotation, flip, pixelSizeUm } = example.automation.parameters;
    assert.deepEqual({ orientation, rotation, flip, pixelSizeUm }, { orientation: "coronal", rotation: 0, flip: "x", pixelSizeUm: [20] });
  }
  assert.match(main, /applyExampleParameters\(\{ \.\.\.example\.automation\?\.parameters, \.\.\.example\.parameters \}\)/);
});

test("Clear all closes the Input section, starts disabled and resets the whole case", () => {
  const input = html.slice(html.indexOf('id="inputSection"'), html.indexOf("</details>", html.indexOf('id="inputSection"')));
  assert.match(input, /<button id="clearAll" class="nd-btn nd-btn-secondary nd-btn-sm" type="button" disabled>Clear all<\/button>\s*<\/div>\s*$/);
  const handler = main.slice(main.indexOf('$("clearAll").addEventListener'), main.indexOf("// The run settings an example states"));
  assert.match(handler, /if \(busy\) return;/);
  // A load counts as busy from the moment its files arrive.
  assert.match(main.slice(main.indexOf("function enqueueLoad(")), /^[^}]*\n {2}if \(!busy\) setBusy\(true, \{ loadsFiles: true \}\);/);
  assert.match(handler, /exampleControl\.reset\(\);/);
  assert.match(handler, /await resetCase\(\);/);
  assert.match(handler, /status\("Cleared"\)/);
});

test("both masks are labelled optional, with an info icon outside the file drop zone", () => {
  for (const [group, drop, label, generator] of [
    ["brainMaskGroup", "brainMaskDrop", /<label>Brain mask <small>optional, NIfTI<\/small>/, "Leave empty when Preprocess raw MRI is on;"],
    ["tissueMaskGroup", "tissueMaskDrop", /<label>Tissue mask <small>optional, TIFF or PNG<\/small>/, "Leave empty when Clean the raw slide is on;"],
  ]) {
    const start = html.indexOf(`id="${group}"`);
    const field = html.slice(start, html.indexOf(`id="${drop}"`, start));
    assert.match(field, label);
    assert.match(field, /class="nd-info-icon"/);
    assert.ok(field.includes(generator), `#${group}'s tooltip names ${generator}`);
    // The icon sits in the header label, closed before the drop zone opens, so it never opens the file picker.
    const zone = html.slice(html.indexOf(`id="${drop}"`), html.indexOf("</label>", html.indexOf(`id="${drop}"`)));
    assert.doesNotMatch(zone, /nd-info-icon/);
  }
  assert.match(html, /aria-label="Choose the brain mask \(optional, NIfTI\)"/);
  assert.match(html, /aria-label="Choose the tissue mask \(optional, TIFF or PNG\)"/);
});

test("the MRI preprocessing tooltip stays short", () => {
  const tip = html.match(/aria-label="About MRI preprocessing">i<span class="nd-info-tooltip">([^<]*)</)[1];
  assert.ok(tip.length <= 200, `${tip.length} characters`);
});

test("the compute server section starts open, stays user-controlled, and uses shared same-origin detection", () => {
  assert.match(html, /<details class="nd-sidebar-section" id="computeSection" open>/);
  assert.doesNotMatch(main, /computeSection/);
  assert.match(main, /createComputeConnection\(\{[^}]*autodetect:\s*isServedByComputeServer\(document\)/);
});
