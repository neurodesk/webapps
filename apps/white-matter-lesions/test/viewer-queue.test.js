import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createNiivueWorkspace } from "@neurodesk/webapp-components/ui";

const source = await readFile(new URL("../src/main.js", import.meta.url), "utf8");

function section(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing source section ${start}`);
  return source.slice(first, last);
}

// Runs main.js's own show, jumpToLesion and setOverlayVisible against a NiiVue whose load waits.
async function viewerWithPendingLoad({ previousFlair } = {}) {
  let finishLoad;
  const nv = {
    volumes: [{}, { opacity: 0.7 }],
    crosshair: [0, 0, 0],
    async attachTo() {},
    loadVolumes(layers) {
      return new Promise((resolve) => {
        finishLoad = () => {
          nv.volumes = layers.map((layer) => ({ ...layer }));
          nv.crosshair = [0, 0, 0];
          resolve();
        };
      });
    },
    async setVolume(index, changes) { Object.assign(nv.volumes[index], changes); },
    getCrosshairPos: () => nv.crosshair,
    setCrosshairPos(position) { nv.crosshair = position; },
    drawScene() {},
  };
  const element = () => ({ hidden: false, textContent: "", classList: { toggle() {} }, children: [], setAttribute() {} });
  const elements = new Map();
  const $ = (id) => elements.get(id) ?? elements.set(id, element()).get(id);
  const flair = { name: "flair.nii" };
  const viewerWorkspace = createNiivueWorkspace({
    viewer: nv,
    canvas: "gl1",
    locationEl: "location",
    noticeEl: "viewerNotice",
    document: { getElementById: $ },
    initialBaseKey: previousFlair ?? flair,
    onError() {},
  });
  await viewerWorkspace.ensureReady();
  const context = vm.createContext({
    nv,
    viewerWorkspace,
    $,
    log: { log() {} },
    toolbar: { contrast: { setAvailable() {} } },
    overlayToggle: element(),
    lesionLabel: element(),
    renderLesionNavigator() {},
  });
  vm.runInContext(`
    let overlayVisible = true, lesionIndex = -1;
    const OVERLAY_OPACITY = 0.7;
    const source = flair;
    const lesions = [{ ml: 0.064, world: [-0.5, -0.5, -0.5] }];
    const outputs = {
      flair: { file: flair },
      mask: { file: { name: "mask.nii" } },
      probability: { file: { name: "probability.nii" } },
    };
    ${section("function setLesions(", "\nasync function editResult(")}
    ${section("function show(stage)", "\n// files is called")}
  `, Object.assign(context, { flair, previousFlair }));
  return { context, nv, viewerWorkspace, finishLoad: () => finishLoad() };
}

const settle = (viewerWorkspace) => viewerWorkspace.queue(() => {});

test("hiding the overlay while a result loads hides the result that arrives", async () => {
  const { context, nv, viewerWorkspace, finishLoad } = await viewerWithPendingLoad();
  vm.runInContext('show("probability")', context);
  await new Promise((resolve) => setImmediate(resolve));
  vm.runInContext("setOverlayVisible(false)", context);
  await new Promise((resolve) => setImmediate(resolve));
  finishLoad();
  await settle(viewerWorkspace);
  assert.equal(nv.volumes[1].name, "probability.nii");
  assert.equal(nv.volumes[1].opacity, 0);
});

test("a lesion chosen while a result loads is where the crosshair ends", async () => {
  const { context, nv, viewerWorkspace, finishLoad } = await viewerWithPendingLoad();
  vm.runInContext('show("mask")', context);
  await new Promise((resolve) => setImmediate(resolve));
  vm.runInContext("jumpToLesion(1)", context);
  await new Promise((resolve) => setImmediate(resolve));
  finishLoad();
  await settle(viewerWorkspace);
  assert.deepEqual([...nv.crosshair], [-0.5, -0.5, -0.5]);
});

test("a view superseded while loading still keeps the crosshair for the view after it", async () => {
  const { context, nv, viewerWorkspace, finishLoad } = await viewerWithPendingLoad();
  nv.crosshair = [-0.5, -0.5, -0.5];
  vm.runInContext('show("mask")', context);
  await new Promise((resolve) => setImmediate(resolve));
  vm.runInContext('show("probability")', context);
  finishLoad();
  await new Promise((resolve) => setImmediate(resolve));
  finishLoad();
  await settle(viewerWorkspace);
  assert.equal(nv.volumes[1].name, "probability.nii");
  assert.deepEqual([...nv.crosshair], [-0.5, -0.5, -0.5]);
});

test("a lesion chosen while the first results load on a resampled FLAIR survives switching results", async () => {
  const { context, nv, viewerWorkspace, finishLoad } = await viewerWithPendingLoad({ previousFlair: { name: "original.nii" } });
  vm.runInContext('show("mask")', context);
  await new Promise((resolve) => setImmediate(resolve));
  vm.runInContext("jumpToLesion(1)", context);
  vm.runInContext('show("probability")', context);
  finishLoad();
  await new Promise((resolve) => setImmediate(resolve));
  finishLoad();
  await settle(viewerWorkspace);
  assert.equal(nv.volumes[1].name, "probability.nii");
  assert.deepEqual([...nv.crosshair], [-0.5, -0.5, -0.5]);
});
