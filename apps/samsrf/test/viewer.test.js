import { test } from "node:test";
import assert from "node:assert/strict";
// Loads the WebAssembly module synchronously, so the engine's own init() has nothing to fetch.
import "@neurodesk/samsrf/node";
import { readMz3 } from "@neurodesk/webapp-components/file-io/mesh";
import { createSurfaceViewer, mmToFlatVoxel, nearestVertex, vertexHighlight } from "../src/viewer.js";
import { parseNiftiHeader, writeFloat32Nifti } from "../src/engine.js";
import { freeSurferCurv, freeSurferSurface } from "../../../packages/samsrf/test/fixtures.js";

const FACES = [0, 1, 2, 0, 2, 3, 0, 3, 1, 1, 3, 2];
const INFLATED = [0, 0, 0, 20, 0, 0, 0, 30, 0, 0, 0, 40];
const WHITE = [0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 4];
// A surface the engine reads but NiiVue cannot draw: no vertices.
const EMPTY = Uint8Array.from([0xff, 0xff, 0xfe, ...new TextEncoder().encode("created by test\n\n"), 0, 0, 0, 0, 0, 0, 0, 0]);

const surface = (vertices, name = "lh.inflated") => new File([freeSurferSurface(vertices, FACES)], name);
const curvature = () => new File([freeSurferCurv([0.1, -0.1, 0.2, -0.2])], "lh.curv");

/** A file whose bytes arrive only when the test releases them. */
function heldFile(bytes, name) {
  const file = new File([bytes], name);
  const read = file.arrayBuffer.bind(file);
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  file.arrayBuffer = () => released.then(read);
  return { file, release };
}

/**
 * NiiVue 1.0.0-rc.26's mesh calls as far as the viewer relies on them. Each awaits its file
 * before changing the scene, addMesh adds nothing for a mesh without vertices, and addMeshLayer
 * takes the mesh before it reads the layer, as NiiVue does.
 */
class FakeNiiVue {
  meshes = [];
  volumes = [];
  #held = new Map();
  #listeners = new Map();
  lastCrosshair = null;
  lastVolumeUpdate = null;
  model = {
    mm2scene: ([x, y, z]) => [(x + 10) / 20, (y + 10) / 20, (z + 10) / 20],
  };
  attachTo() {
    return Promise.resolve();
  }
  addColormap() {}
  addEventListener(event, fn) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(fn);
  }
  emit(event, detail) {
    for (const fn of this.#listeners.get(event) ?? []) fn({ detail });
  }
  /** Hold the next read of the named file: resolves `reached` when a call waits on it. */
  hold(name) {
    let reached;
    let release;
    const gate = { reached: new Promise((resolve) => { reached = resolve; }), released: new Promise((resolve) => { release = resolve; }) };
    this.#held.set(name, { ...gate, reached });
    return { reached: gate.reached, release };
  }
  async #read(file) {
    const held = this.#held.get(file.name);
    this.#held.delete(file.name);
    if (held) {
      held.reached();
      await held.released;
    }
    return new Uint8Array(await file.arrayBuffer());
  }
  async removeAllMeshes() {
    this.meshes = [];
    await Promise.resolve();
  }
  async removeAllVolumes() {
    this.volumes = [];
    await Promise.resolve();
  }
  async loadVolumes(list) {
    this.volumes = [];
    for (const item of list) {
      const bytes = await this.#read(item.url);
      this.volumes.push({ name: item.name, options: item, bytes });
    }
    return this;
  }
  async addVolume(item) {
    const bytes = await this.#read(item.url);
    this.volumes.push({ name: item.name, options: item, bytes });
    return this;
  }
  async removeVolume(index) {
    this.volumes.splice(index, 1);
  }
  async setVolume(index, update) {
    this.lastVolumeUpdate = { index, update };
    if (this.volumes[index]) Object.assign(this.volumes[index].options, update);
  }
  setCrosshairPos(pos) {
    this.lastCrosshair = pos;
  }
  async addMesh({ url, name }) {
    const { vertices } = await readMz3(await this.#read(url));
    if (vertices.length) this.meshes.push({ name, positions: vertices, layers: [] });
    return this;
  }
  async addMeshLayer(index, { url, name }) {
    const mesh = this.meshes[index];
    if (!mesh) return this;
    await this.#read(url);
    mesh.layers.push(name);
    return this;
  }
  async removeMeshLayer(index, layer) {
    this.meshes[index]?.layers.splice(layer, 1);
    return this;
  }
  async setMeshLayerProperty() {}
}

const shown = (nv) => nv.meshes.map(({ positions, layers }) => ({ positions: [...positions], layers }));
const MAP = new Float32Array(4).fill(1.5);

test("Clear waits for a NiiVue surface read before removing its mesh", async () => {
  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  const mesh = nv.hold("lh.inflated.mz3");
  const loading = viewer.showSurface(surface(INFLATED), null);
  await mesh.reached;
  const clearing = viewer.showSurface(null);
  await new Promise(setImmediate);
  mesh.release();
  assert.deepEqual(await Promise.all([loading, clearing]), [false, true]);
  assert.deepEqual(shown(nv), []);
  assert.equal(viewer.hasSurface, false);
  await viewer.showMap(MAP, "polar");
  assert.deepEqual(shown(nv), []);
});

test("a replacement waits for a NiiVue surface read and remains the only mesh", async () => {
  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  const mesh = nv.hold("lh.inflated.mz3");
  const loading = viewer.showSurface(surface(INFLATED), null);
  await mesh.reached;
  const replacing = viewer.showSurface(surface(WHITE, "lh.white"), null);
  await new Promise(setImmediate);
  mesh.release();
  assert.deepEqual(await Promise.all([loading, replacing]), [false, true]);
  assert.deepEqual(shown(nv), [{ positions: WHITE, layers: [] }]);
  assert.equal(viewer.hasSurface, true);
  await viewer.showMap(MAP, "polar");
  assert.deepEqual(shown(nv), [{ positions: WHITE, layers: ["map"] }]);
});

test("a replaced surface that NiiVue cannot draw resolves without reporting an error", async () => {
  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  const mesh = nv.hold("lh.inflated.mz3");
  const loading = viewer.showSurface(new File([EMPTY], "lh.inflated"), null);
  await mesh.reached;
  const replacing = viewer.showSurface(surface(WHITE, "lh.white"), null);
  await new Promise(setImmediate);
  mesh.release();
  assert.deepEqual(await Promise.all([loading, replacing]), [false, true]);
  assert.deepEqual(shown(nv), [{ positions: WHITE, layers: [] }]);
  assert.equal(viewer.hasSurface, true);
});

test("clearing a surface while its curvature loads leaves nothing for the next map", async () => {
  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  const curvatureLayer = nv.hold("lh.curv.mz3");
  const loading = viewer.showSurface(surface(INFLATED), curvature());
  await curvatureLayer.reached;
  const clearing = viewer.showSurface(null);
  curvatureLayer.release();
  const outcomes = await Promise.all([loading, clearing]);
  assert.deepEqual(shown(nv), []);
  await viewer.showMap(MAP, "polar");
  assert.equal(viewer.hasSurface, false);
  assert.deepEqual(outcomes, [false, true]);
});

test("a surface replaced while it is read never reaches the viewer", async () => {
  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  const first = heldFile(freeSurferSurface(INFLATED, FACES), "lh.inflated");
  const replaced = viewer.showSurface(first.file, curvature());
  const replacement = await viewer.showSurface(surface(WHITE), curvature());
  first.release();
  const outcome = await replaced;
  assert.deepEqual(shown(nv), [{ positions: WHITE, layers: ["lh.curv"] }]);
  assert.equal(viewer.hasSurface, true);
  await viewer.showMap(MAP, "polar");
  assert.deepEqual(shown(nv), [{ positions: WHITE, layers: ["lh.curv", "map"] }]);
  assert.deepEqual([outcome, replacement], [false, true]);
});

test("a surface the viewer cannot draw stays reported over the surface it replaced", async () => {
  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  const first = heldFile(freeSurferSurface(INFLATED, FACES), "lh.inflated");
  const replaced = viewer.showSurface(first.file, curvature());
  await assert.rejects(viewer.showSurface(new File([EMPTY], "lh.inflated"), curvature()), /^Error: lh\.inflated: the viewer could not draw this surface\.$/);
  first.release();
  const outcome = await replaced;
  assert.deepEqual(shown(nv), []);
  assert.equal(viewer.hasSurface, false);
  assert.equal(outcome, false);
});

test("a replaced surface that fails to read reports nothing", async () => {
  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  const first = heldFile(new TextEncoder().encode("not a surface"), "lh.inflated");
  const replaced = viewer.showSurface(first.file, null);
  const replacement = await viewer.showSurface(surface(WHITE), null);
  first.release();
  await assert.doesNotReject(replaced);
  assert.deepEqual(shown(nv), [{ positions: WHITE, layers: [] }]);
  assert.deepEqual([await replaced, replacement], [false, true]);
});

test("a surface that cannot be read replaces the surface shown", async () => {
  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  await viewer.showSurface(surface(INFLATED), curvature());
  await viewer.showMap(MAP, "polar");
  assert.deepEqual(shown(nv), [{ positions: INFLATED, layers: ["lh.curv", "map"] }]);
  await assert.rejects(viewer.showSurface(new File([new TextEncoder().encode("not a surface")], "lh.inflated"), null), /^Error: lh\.inflated: FreeSurfer: unknown surface magic number/);
  assert.deepEqual(shown(nv), []);
  assert.equal(viewer.hasSurface, false);
  await viewer.showMap(MAP, "polar");
  assert.deepEqual(shown(nv), []);
});

test("nearestVertex, vertexHighlight, and showMarker work cleanly on top of map layers", async () => {
  assert.equal(nearestVertex(Float32Array.from(INFLATED), [19, 1, 0]), 1);
  assert.equal(nearestVertex(Float32Array.from(INFLATED), [0, 0, 39]), 3);
  assert.equal(nearestVertex(Float32Array.from(INFLATED), [NaN, 0, 0]), -1);
  const hl = vertexHighlight(4, Uint32Array.from(FACES), 0);
  assert.equal(hl[0], 2);
  assert.equal(hl[1], 1.5);

  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  await viewer.showSurface(surface(INFLATED), curvature());
  await viewer.showMap(MAP, "polar");
  await viewer.showMarker(1);
  assert.deepEqual(shown(nv), [{ positions: INFLATED, layers: ["lh.curv", "map", "marker"] }]);
  await viewer.showMarker(2);
  assert.deepEqual(shown(nv), [{ positions: INFLATED, layers: ["lh.curv", "map", "marker"] }]);
  await viewer.showMarker(null);
  assert.deepEqual(shown(nv), [{ positions: INFLATED, layers: ["lh.curv", "map"] }]);
});

test("volumetric mode renders viewer-safe overlay, syncs crosshair in world mm, maps oblique LAS mm coordinates, and guards surface/volume races", async () => {
  // Genuinely oblique LAS rotation (30 deg rotation in the x-y plane, LAS x-flip).
  const cos = Math.cos(Math.PI / 6);
  const sin = Math.sin(Math.PI / 6);
  const volumeDesc = {
    dims: [3, 2, 2],
    pixDims: [2, 2, 3],
    affine: [
      [-2 * cos, -2 * sin, 0, 10],
      [-2 * sin, 2 * cos, 0, -4],
      [0, 0, 3, 2],
      [0, 0, 0, 1],
    ],
    sformCode: 1,
    qformCode: 2, // higher qform code in source header; viewerSafe overlay must force qform_code=0
    xyztUnits: 2,
  };
  // Voxel (2, 1, 1) -> flat index 2 + 3 * (1 + 2 * 1) = 11.
  const expectedMm = [
    -2 * cos * 2 - 2 * sin * 1 + 10,
    -2 * sin * 2 + 2 * cos * 1 - 4,
    5,
  ];
  assert.equal(mmToFlatVoxel(expectedMm, volumeDesc), 11);
  assert.equal(mmToFlatVoxel([99, 99, 99], volumeDesc), null);

  const nv = new FakeNiiVue();
  const viewer = createSurfaceViewer("gl1", nv);
  const picked = [];
  viewer.onVertexPick((v) => picked.push(v));

  const bgBytes = writeFloat32Nifti(new Float32Array(12).fill(1), volumeDesc, { viewerSafe: true });
  assert.equal(await viewer.showVolume(bgBytes, "vol_mean.nii", volumeDesc, "multiplanar"), true);
  assert.equal(viewer.hasVolume, true);
  assert.equal(viewer.hasScene, true);
  assert.equal(viewer.vertexCount, 12);
  assert.equal(nv.volumes.length, 1);

  await viewer.showMap(new Float32Array(12).fill(1.5), "polar", 0.75);
  assert.equal(nv.volumes.length, 2);
  assert.equal(nv.volumes[1].options.isNearestInterpolation, true);
  assert.equal(nv.volumes[1].options.opacity, 0.75);
  // Overlay NIfTI header must be viewer-safe (qform_code=0, sform_code=1).
  const overlayHdr = parseNiftiHeader(nv.volumes[1].bytes);
  assert.equal(overlayHdr.qformCode, 0);
  assert.equal(overlayHdr.sformCode, 1);

  await viewer.setOpacity(0.4);
  assert.deepEqual(nv.lastVolumeUpdate, { index: 1, update: { opacity: 0.4 } });

  // NiiVue 1.0 setCrosshairPos receives world mm coordinates directly (not scene fractions).
  await viewer.showMarker(11);
  assert.equal(nv.lastCrosshair.length, 3);
  for (let axis = 0; axis < 3; axis += 1) {
    assert.ok(Math.abs(nv.lastCrosshair[axis] - expectedMm[axis]) < 1e-9);
  }

  nv.emit("locationChange", { mm: expectedMm });
  assert.deepEqual(picked, [11]);

  // An older held surface read must NOT overwrite a newer committed volume.
  const staleSurface = heldFile(freeSurferSurface(INFLATED, FACES), "lh.inflated");
  const oldSurfaceLoad = viewer.showSurface(staleSurface.file, null);
  const newerVolumeLoad = viewer.showVolume(bgBytes, "vol_mean.nii", volumeDesc, "multiplanar");
  staleSurface.release();
  assert.deepEqual(await Promise.all([oldSurfaceLoad, newerVolumeLoad]), [false, true]);
  assert.equal(viewer.hasVolume, true);
  assert.equal(viewer.hasSurface, false);
  assert.equal(nv.volumes.length, 1);
  assert.equal(nv.meshes.length, 0);

  viewer.setView("axial");
  await viewer.showVolume(null);
  assert.equal(viewer.hasVolume, false);
  assert.equal(nv.volumes.length, 0);
});

test("bilateral surface pairs assemble with SamSrf x-shifts, expose nvertLh, and register dynamic colormaps", async () => {
  const nv = new FakeNiiVue();
  const addedCmaps = new Map();
  nv.addColormap = (name, points) => {
    const canonical = name[0].toUpperCase() + name.slice(1);
    addedCmaps.set(canonical, points);
    return canonical;
  };
  const viewer = createSurfaceViewer("gl1", nv);
  const lhFile = new File([freeSurferSurface(INFLATED, FACES)], "lh.inflated");
  const rhFile = new File([freeSurferSurface(WHITE, FACES)], "rh.inflated");
  const lhCurv = new File([freeSurferCurv([-0.5, 0.5, -0.5, 0.5])], "lh.curv");
  const rhCurv = new File([freeSurferCurv([0.2, -0.2, 0.2, -0.2])], "rh.curv");

  const ok = await viewer.showSurface(lhFile, lhCurv, {
    partnerMesh: rhFile,
    partnerCurvature: rhCurv,
    role: "inflated",
  });
  assert.equal(ok, true);
  assert.equal(viewer.isBilateral, true);
  assert.equal(viewer.nvertLh, 4);
  assert.equal(viewer.vertexCount, 8);
  assert.equal(viewer.partnerSurfaceFile, rhFile);

  // Inflated x-shift is -50 on LH and +50 on RH.
  const pos = [...nv.meshes[0].positions];
  assert.equal(pos[0], INFLATED[0] - 50);
  assert.equal(pos[4 * 3], WHITE[0] + 50);

  // Dynamic colormap registration uses canonical name returned by NiiVue.
  const customCmap = { R: [0, 255], G: [0, 128], B: [255, 0], A: [255, 255], I: [0, 255] };
  await viewer.showMap(new Float32Array(8).fill(1.5), "samsrf-custom", 0.9, customCmap);
  assert.ok(addedCmaps.has("Samsrf-custom"));
  assert.equal(nv.meshes[0].layers.length, 2);
});
