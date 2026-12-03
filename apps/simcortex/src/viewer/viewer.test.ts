import { describe, expect, it, vi } from "vitest";

vi.mock("@niivue/niivue", () => ({ Niivue: class {}, NVImage: class {}, MULTIPLANAR_TYPE: {}, SHOW_RENDER: {}, SLICE_TYPE: {} }));

const { hexToRgba255, layersFor, textureLimitMessage, formatLocation, stepZoom, fitScale, zoomPan2D, ZOOM_LIMITS } = await import("./viewer");
const { seg9Colormap } = await import("./seg9");

describe("viewer helpers", () => {
  it("chooses layers per space", () => {
    expect(layersFor("MNI152").volumes.map(([, k]) => k)).toEqual(["t1w_mni", "seg9", "ribbon_prob"]);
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
    const t = formatLocation({ mm: [-32, 18.25, 0], space: "MNI152", t1: 108.4, segClass: "Left inner cerebrum", ribbon: 0.5 });
    expect(t).toBe("x -32.0  y +18.3  z +0.0 mm (MNI152)  ·  T1w 108  ·  segmentation: Left inner cerebrum  ·  ribbon p = 0.50");
    expect(formatLocation({ mm: [1, 2, 3], space: "native", t1: null, segClass: null, ribbon: null })).toContain("scanner RAS");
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
