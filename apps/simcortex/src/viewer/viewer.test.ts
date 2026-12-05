import { describe, expect, it, vi } from "vitest";

vi.mock("@niivue/niivue", () => ({ Niivue: class {
  opts = { atlasOutline: 0, is2DSliceShader: false };
  volumes: unknown[] = [];
  meshes: { id: string; visible: boolean; opacity: number; rgba255: Uint8Array; updateMesh: ReturnType<typeof vi.fn> }[] = [];
  scene = { crosshairPos: Float32Array.from([0.5, 0.5, 0.5]), pan2Dxyzmm: [0, 0, 0, 1] };
  gl: unknown = null;
  addEventListener = vi.fn();
  drawScene = vi.fn();
  drawTextAbove = vi.fn();
  updateGLVolume = vi.fn();
  createOnLocationChange = vi.fn();
  refreshDrawing = vi.fn();
  getMeshIndexByID = (id: string) => this.meshes.findIndex(m => m.id === id);
  cleanup = vi.fn();
}, NVImage: class {}, MULTIPLANAR_TYPE: {}, SHOW_RENDER: {}, SLICE_TYPE: {} }));

const { CortexViewer, hexToRgba255, layersFor, textureLimitMessage, formatLocation, stepZoom, fitScale, zoomPan2D, ZOOM_LIMITS, defaultState, DEFAULT_SURFACE_COLORS } = await import("./viewer");
const { remapHiddenLabels, seg9Colormap } = await import("./seg9");

describe("viewer helpers", () => {
  it("starts from readable display defaults", () => {
    const state = defaultState();
    expect(state.volumes.seg9.opacity).toBe(0.35);
    expect(state.contour).toEqual({ width: 2.5, opacity: 1, halo: true });
    expect(state.crosshair).toEqual({ visible: true, opacity: 0.5 });
    expect(state.opacity3D).toEqual({ white: 1, pial: 1 });
    // White and pial differ; both hemispheres of a kind share a colour.
    expect(DEFAULT_SURFACE_COLORS.lh_white).toBe(DEFAULT_SURFACE_COLORS.rh_white);
    expect(DEFAULT_SURFACE_COLORS.lh_pial).toBe(DEFAULT_SURFACE_COLORS.rh_pial);
    expect(DEFAULT_SURFACE_COLORS.lh_white).not.toBe(DEFAULT_SURFACE_COLORS.lh_pial);
    // Only the MRI and the segmentation are volume layers (no ribbon map).
    expect(Object.keys(state.volumes)).toEqual(["t1", "seg9"]);
    // Each call gets its own style objects.
    defaultState().contour.width = 4;
    expect(defaultState().contour.width).toBe(2.5);
  });

  it("chooses layers per space", () => {
    // ribbon_prob is downloadable but not displayed: it is a soft mask of the initial surfaces, not a probability.
    expect(layersFor("MNI152").volumes.map(([, k]) => k)).toEqual(["t1w_mni", "seg9"]);
    expect(layersFor("native").volumes.map(([, k]) => k)).toEqual(["t1w_native"]);
    expect(layersFor("native").surfaces.map(([, k]) => k)).toEqual([
      "lh_white_native",
      "lh_pial_native",
      "rh_white_native",
      "rh_pial_native",
    ]);
  });

  it("parses colours", () => {
    expect(hexToRgba255("#ff8000")).toEqual([255, 128, 0, 255]);
    expect(hexToRgba255("bad")).toEqual([200, 200, 200, 255]);
  });

  it("builds a nine-label LUT with transparent background", () => {
    const cm = seg9Colormap();
    expect(cm.I).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(cm.A[0]).toBe(0);
    expect(cm.A.slice(1).every((a) => a === 255)).toBe(true);
    expect(cm.labels).toHaveLength(9);
  });

  it("hides classes in the display copy only, and outlines from a transparent LUT", () => {
    const labels = Uint8Array.from([0, 1, 2, 3, 2]);
    const out = new Uint8Array(labels.length);
    remapHiddenLabels(labels, new Set([2]), out);
    expect(Array.from(out)).toEqual([0, 1, 0, 3, 0]);
    expect(Array.from(labels)).toEqual([0, 1, 2, 3, 2]);
    expect(seg9Colormap(new Set([2])).A[2]).toBe(0);
    expect(seg9Colormap(new Set(), true).A.every((a) => a === 0)).toBe(true);
  });
});

describe("texture-limit compatibility check", () => {
  it("allows volumes within the limit", () => {
    expect(textureLimitMessage("native", "t1", [256, 256, 256], 2048)).toBeNull();
    expect(textureLimitMessage("MNI152", "t1", [182, 218, 182], 256)).toBeNull();
    expect(textureLimitMessage("native", "t1", [256, 256, 256], null)).toBeNull();
  });
  it("explains volumes above the limit", () => {
    const m = textureLimitMessage("native", "t1", [176, 300, 256], 256);
    expect(m).toMatch(/176 × 300 × 256/);
    expect(m).toMatch(/limit \(256\)/);
    expect(m).toMatch(/surfaces and downloads are unaffected/);
  });
});

describe("location readout", () => {
  it("formats coordinates, values and class", () => {
    const t = formatLocation({ mm: [-32, 18.25, 0], space: "MNI152", t1: 108.4, segClass: "Left inner cerebrum" });
    expect(t).toBe("x -32.0  y +18.3  z +0.0 mm (MNI152)  ·  T1w 108  ·  segmentation: Left inner cerebrum");
    expect(formatLocation({ mm: [1, 2, 3], space: "native", t1: null, segClass: null })).toContain("scanner RAS");
  });
});

describe("zoom and camera helpers", () => {
  it("steps zoom within limits and never jumps back past a limit", () => {
    expect(stepZoom(1, 1, [0.5, 2])).toBeCloseTo(1.25);
    expect(stepZoom(1, -1, [0.5, 2])).toBeCloseTo(0.8);
    expect(stepZoom(1.9, 1, [0.5, 2])).toBe(2);
    expect(stepZoom(2, 1, [0.5, 2])).toBe(2);
    expect(stepZoom(0.55, -1, [0.5, 2])).toBe(0.5);
    // Beyond a limit (e.g. after pinch zoom), a step in the same direction is a no-op, never a jump back.
    expect(stepZoom(3, 1, [0.5, 2])).toBe(3);
    expect(stepZoom(3, -1, [0.5, 2])).toBeCloseTo(2.4);
  });

  it("uses NiiVue's own 3-D wheel range for the surfaces view", () => {
    expect(ZOOM_LIMITS.surfaces).toEqual([0.5, 2]);
  });

  it("fits the visible surfaces relative to the scene", () => {
    const scene: [number[], number[]] = [[-60, -80, -30], [60, 50, 60]];
    expect(fitScale(scene, [scene])).toBeCloseTo(1);
    // One hemisphere: its far corners are almost as far from the scene centre as the scene's own.
    const lh: [number[], number[]] = [[-60, -80, -30], [-5, 50, 60]];
    expect(fitScale(scene, [lh])).toBeGreaterThanOrEqual(1);
    // A small central object zooms in, but only up to the limit.
    expect(fitScale(scene, [[[-5, -5, -5], [5, 5, 5]]])).toBe(2);
    expect(fitScale(scene, [])).toBe(1);
  });

  it("keeps the zoom anchor fixed when zooming 2-D slices", () => {
    expect(zoomPan2D([0, 0, 0, 1], 2, [10, -20, 5])).toEqual([-10, 20, -5, 2]);
    expect(zoomPan2D([1, 2, 3, 1], 1.5, null)).toEqual([1, 2, 3, 1.5]);
  });
});


it("batches class visibility and outline alpha into one rebuild per loaded-layer action", async () => {
  const viewer = new CortexViewer(document.createElement("canvas"), [], vi.fn());
  const original = Uint8Array.from([0, 1, 2, 3, 8]);
  const display = original.slice();
  const setColormapLabel = vi.fn();
  const img = { img: display, setColormapLabel, opacity: 0.35 };
  Object.assign(viewer, { images: new Map([["seg9", img]]), segLabels: original });
  const update = vi.mocked(viewer.niivue.updateGLVolume);
  const allLabels = new Set([1, 2, 3, 4, 5, 6, 7, 8]);
  await viewer.setSegmentation({ visible: true, opacity: 0.1, outline: true, hidden: allLabels });
  expect(update).toHaveBeenCalledTimes(1);
  expect(setColormapLabel).toHaveBeenCalledTimes(1);
  expect(viewer.niivue.opts.atlasOutline).toBe(0.1);
  expect([...display]).toEqual([0, 0, 0, 0, 0]);
  expect([...original]).toEqual([0, 1, 2, 3, 8]);

  await viewer.setSegmentation({ visible: true, opacity: 0, outline: true, hidden: allLabels });
  expect(update).toHaveBeenCalledTimes(2);
  expect(setColormapLabel).toHaveBeenCalledTimes(1);
  expect(viewer.niivue.opts.atlasOutline).toBe(0);

  await viewer.setSegmentation({ visible: true, opacity: 0.35, outline: false, hidden: new Set() });
  expect(update).toHaveBeenCalledTimes(3);
  expect(setColormapLabel).toHaveBeenCalledTimes(2);
  expect(display).toEqual(original);
  viewer.destroy();
});

it("does not consume ordinary wheel scrolling in slice gutters and removes its listener on destroy", () => {
  const canvas = document.createElement("canvas");
  const viewer = new CortexViewer(canvas, [], vi.fn());
  const step = vi.spyOn(viewer, "stepSlice").mockImplementation(() => {});
  Object.assign(viewer.niivue, { volumes: [{}] });
  Object.assign(viewer, { tiles: () => [{ tile: { axCorSag: 0 }, rect: [0, 0, 100, 100] }] });
  const scroll = (clientX: number) => canvas.dispatchEvent(new WheelEvent("wheel", { clientX, clientY: 50, deltaY: 60, cancelable: true }));
  expect(scroll(120)).toBe(true);
  expect(step).not.toHaveBeenCalled();
  expect(scroll(50)).toBe(false);
  expect(step).toHaveBeenCalledWith(0, -1);
  viewer.destroy();
  expect(scroll(50)).toBe(true);
  expect(step).toHaveBeenCalledTimes(1);
});

it("invalidates a delayed scene load on viewer destruction", async () => {
  let finish!: (buffer: ArrayBuffer) => void;
  const pending = new Promise<ArrayBuffer>(resolve => { finish = resolve; });
  const fetcher = vi.fn((_key, _signal: AbortSignal) => pending);
  const viewer = new CortexViewer(document.createElement("canvas"), [
    { key: "lh_white_native", filename: "mesh.ply" } as ConstructorParameters<typeof CortexViewer>[1][number],
  ], fetcher);
  const progress = vi.fn();
  viewer.onProgress = progress;
  const loading = viewer.showSpace("native");
  const signal = fetcher.mock.calls[0]![1];
  viewer.destroy();
  finish(new ArrayBuffer(0));
  await loading;
  expect(signal.aborted).toBe(true);
  expect(progress).toHaveBeenCalledTimes(1);
  expect(viewer.space).toBeNull();
  expect(viewer.niivue.cleanup).toHaveBeenCalledOnce();
});

it("draws opaque meshes before translucent meshes and edits mesh appearance without rebuilding volume textures", () => {
  const viewer = new CortexViewer(document.createElement("canvas"), [], vi.fn());
  const gl = {};
  const makeMesh = (id: string, color: number[]) => ({
    id,
    visible: true,
    opacity: 1,
    rgba255: Uint8Array.from(color),
    updateMesh: vi.fn(),
  });
  const lhWhite = makeMesh("m-lh-w", [34, 229, 255, 255]);
  const rhWhite = makeMesh("m-rh-w", [34, 229, 255, 255]);
  const lhPial = makeMesh("m-lh-p", [255, 79, 216, 255]);
  const rhPial = makeMesh("m-rh-p", [255, 79, 216, 255]);
  Object.assign(viewer.niivue, { gl, meshes: [lhWhite, rhWhite, lhPial, rhPial] });
  Object.assign(viewer, {
    meshIds: new Map([
      ["lh_white", lhWhite.id],
      ["rh_white", rhWhite.id],
      ["lh_pial", lhPial.id],
      ["rh_pial", rhPial.id],
    ]),
  });

  // Translucent white with opaque pial: pial must draw first so depth writes never hide nearer white protrusions.
  viewer.setOpacity3D("white", 0.3);
  expect(viewer.niivue.meshes.map(m => m.id)).toEqual(["m-lh-p", "m-rh-p", "m-lh-w", "m-rh-w"]);
  expect(lhWhite.opacity).toBe(0.3);
  expect(lhPial.opacity).toBe(1);

  // Translucent pial with opaque white: white draws first.
  viewer.setOpacity3D("white", 1);
  viewer.setOpacity3D("pial", 0.3);
  expect(viewer.niivue.meshes.map(m => m.id)).toEqual(["m-lh-w", "m-rh-w", "m-lh-p", "m-rh-p"]);

  // Visibility and opacity changes must not rebuild mesh VBOs or volume textures.
  viewer.setSurface("lh_white", { visible: false });
  expect(lhWhite.visible).toBe(false);
  expect(lhWhite.updateMesh).not.toHaveBeenCalled();

  // Colour change updates only that mesh's VBO, never the MRI volume textures.
  viewer.setSurface("lh_white", { color: "#00ff00" });
  expect(Array.from(lhWhite.rgba255)).toEqual([0, 255, 0, 255]);
  expect(lhWhite.updateMesh).toHaveBeenCalledTimes(1);
  expect(rhWhite.updateMesh).not.toHaveBeenCalled();
  expect(viewer.niivue.updateGLVolume).not.toHaveBeenCalled();
  viewer.destroy();
});

it("preserves in-plane fractional coordinates on the first slice step", () => {
  const viewer = new CortexViewer(document.createElement("canvas"), [], vi.fn());
  Object.assign(viewer.niivue, { volumes: [{ dimsRAS: [3, 10, 12, 8] }] });
  viewer.niivue.scene.crosshairPos = Float32Array.from([0.42, 0.53, 0.48]);
  viewer.stepSlice(0, 1);
  expect(viewer.niivue.scene.crosshairPos[0]).toBeCloseTo(0.42, 6);
  expect(viewer.niivue.scene.crosshairPos[1]).toBeCloseTo(0.53, 6);
  // curVox = round(0.48 * 8 - 0.5) = round(3.34) = 3 -> nextVox = 4 -> (4 + 0.5) / 8 = 0.5625
  expect(viewer.niivue.scene.crosshairPos[2]).toBeCloseTo(0.5625, 6);
  expect(viewer.niivue.createOnLocationChange).toHaveBeenCalledOnce();
  viewer.destroy();
});

it("releases the WebGL context on destroy without triggering recovery, and forwards unexpected context loss", () => {
  const canvas = document.createElement("canvas");
  const viewer = new CortexViewer(canvas, [], vi.fn());
  const onLost = vi.fn();
  viewer.onContextLost = onLost;

  const unexpected = new Event("webglcontextlost", { cancelable: true });
  canvas.dispatchEvent(unexpected);
  expect(unexpected.defaultPrevented).toBe(true);
  expect(onLost).toHaveBeenCalledOnce();

  const loseContext = vi.fn(() => {
    canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
  });
  Object.assign(viewer.niivue, {
    gl: {
      isContextLost: () => false,
      getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext } : null),
    },
  });
  viewer.destroy();
  expect(loseContext).toHaveBeenCalledOnce();
  expect(onLost).toHaveBeenCalledOnce();
});
