import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { AXES, WINDOW_PRESETS } from "../src/config.js";
import { sliceGeometry } from "../src/volume.js";

const source = await readFile(new URL("../src/main.js", import.meta.url), "utf8");

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing marker: ${endMarker}`);
  return source.slice(start, end);
}

function createHarness() {
  const activateSrc = sliceBetween("async function activateSeries(", "\nasync function loadFiles(");
  const setSliceSrc = sliceBetween("function setSlice(", "\n// ---------------------------------------------------------------------------------------------");

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        hidden: false,
        value: "",
        textContent: "",
        classList: { add() {}, remove() {} },
      });
    }
    return elements.get(id);
  };

  let parsedVolume = null;
  const context = vm.createContext({
    $: getEl,
    AXES,
    WINDOW_PRESETS,
    PREENCODE_INITIAL_MS: 400,
    PREENCODE_SCROLL_MS: 250,
    promptCanvas: { hidden: false },
    readNifti3D: async () => parsedVolume,
    detectDefaultWindowPreset: () => "ct-soft",
    computeWindow: () => ({ lo: -160, hi: 240 }),
    geom: () => (context.__getVolume() ? sliceGeometry(context.__getVolume().dims, context.__getAxis()) : { width: 0, height: 0, depth: 0 }),
    resetSession() {},
    resetPrompt() {},
    clearPreviewStatus() {},
    hasPrompt: () => false,
    refreshBase() {},
    refreshOverlay() {},
    drawPromptCanvas() {},
    updateControls() {},
    syncNiivue: async () => {},
    status() {},
    log: { log() {} },
    cancelPreencode() {},
    schedulePreencode() {},
  });

  vm.runInContext(`
    let sourceFile = null;
    let volume = null;
    let intensityWindow = { lo: 0, hi: 1 };
    let axis = "axial";
    let currentSlice = 0;
    let labels = null;
    let activeView = "prompt";
    let worker = null;
    let messageId = 0;
    let pending = null;
    let pending3D = null;
    let prompt = { points: [], box: null };
    let volumeGeneration = 1;
    let preencodeRun = null;
    function windowKey() { return "0:1"; }
    function __getVolume() { return volume; }
    function __getAxis() { return axis; }
    ${activateSrc}
    ${setSliceSrc}
  `, context);

  return {
    getEl,
    setParsedVolume: (v) => { parsedVolume = v; },
    activateSeries: (file, signal, opts) => context.activateSeries(file, signal, opts),
    setSlice: (next) => context.setSlice(next),
  };
}

test("activateSeries clears stale #location coordinates when switching to a new series", async () => {
  const h = createHarness();
  h.getEl("location").textContent = "axial slice 60 · x 171 · y 140";
  h.setParsedVolume({
    dims: [122, 101, 30],
    pixDims: [1.5, 1.5, 3.0],
    data: new Float32Array(122 * 101 * 30),
  });

  const file = { name: "example_ct_sm.nii.gz", arrayBuffer: async () => new ArrayBuffer(8) };
  await h.activateSeries(file);

  assert.equal(h.getEl("location").textContent, "", "stale coordinates from a previous scan must be cleared on series switch");
  assert.equal(h.getEl("windowPreset").value, "ct-soft");
  assert.match(h.getEl("fileInfo").textContent, /example_ct_sm\.nii\.gz · 122 × 101 × 30/);
});

test("setSlice clears stale #location coordinates when scrolling to another slice", async () => {
  const h = createHarness();
  h.setParsedVolume({
    dims: [32, 32, 30],
    pixDims: [1, 1, 1],
    data: new Float32Array(32 * 32 * 30),
  });
  await h.activateSeries({ name: "ct.nii.gz", arrayBuffer: async () => new ArrayBuffer(8) });
  h.getEl("location").textContent = "axial slice 16 · x 12 · y 18";

  h.setSlice(5);
  assert.equal(h.getEl("location").textContent, "", "changing slice must not keep previous slice coordinates");
});
