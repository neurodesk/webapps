import { describe, expect, it } from "vitest";
import { CONTOUR_WIDTH_LIMITS, DEFAULT_CONTOUR_STYLE, HALO_COLOR, MAX_LINE_MM, effectiveLineWidth, addSegments, sliceSegments, tileTransform, type ScreenTile } from "./contours";

/** Closed cube [-1, 1]^3 as 12 triangles. */
function cube(): { pts: number[]; tris: number[] } {
  const pts: number[] = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) pts.push(x, y, z);
  const v = (x: number, y: number, z: number) => ((x + 1) / 2) * 4 + ((y + 1) / 2) * 2 + (z + 1) / 2;
  const quads = [
    [v(-1, -1, -1), v(-1, 1, -1), v(-1, 1, 1), v(-1, -1, 1)],
    [v(1, -1, -1), v(1, -1, 1), v(1, 1, 1), v(1, 1, -1)],
    [v(-1, -1, -1), v(-1, -1, 1), v(1, -1, 1), v(1, -1, -1)],
    [v(-1, 1, -1), v(1, 1, -1), v(1, 1, 1), v(-1, 1, 1)],
    [v(-1, -1, -1), v(1, -1, -1), v(1, 1, -1), v(-1, 1, -1)],
    [v(-1, -1, 1), v(-1, 1, 1), v(1, 1, 1), v(1, -1, 1)],
  ];
  const tris = quads.flatMap(([a, b, c, d]) => [a!, b!, c!, a!, c!, d!]);
  return { pts, tris };
}

/** Octahedron with four vertices on z = 0. */
function octahedron(): { pts: number[]; tris: number[] } {
  const pts = [1, 0, 0, 0, 1, 0, -1, 0, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1];
  const tris = [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4, 1, 0, 5, 2, 1, 5, 3, 2, 5, 0, 3, 5];
  return { pts, tris };
}

const length = (s: Float32Array) => {
  let sum = 0;
  for (let i = 0; i < s.length; i += 4) sum += Math.hypot(s[i + 2]! - s[i]!, s[i + 3]! - s[i + 1]!);
  return sum;
};

describe("sliceSegments", () => {
  it("cuts a cube exactly: every point on the square's edges, total length 8", () => {
    const { pts, tris } = cube();
    for (const axCorSag of [0, 1, 2] as const) {
      const s = sliceSegments(pts, tris, { axCorSag, AxyzMxy: [0, 0, 0.3, 0, 0] });
      expect(s.length).toBeGreaterThan(0);
      for (let i = 0; i < s.length; i += 2) expect(Math.max(Math.abs(s[i]!), Math.abs(s[i + 1]!))).toBeCloseTo(1, 6);
      expect(length(s)).toBeCloseTo(8, 5);
    }
  });

  it("uses each tile's screen axes: coronal (x, z) and sagittal (y, z)", () => {
    // A plane through one cube face's interior only on the matching axis.
    const { pts, tris } = cube();
    const scaled = pts.map((p, i) => (i % 3 === 0 ? p * 3 : i % 3 === 1 ? p * 2 : p));
    const cor = sliceSegments(scaled, tris, { axCorSag: 1, AxyzMxy: [0, 0, 0, 0, 0] });
    const sag = sliceSegments(scaled, tris, { axCorSag: 2, AxyzMxy: [0, 0, 0, 0, 0] });
    // Coronal (y = 0): u = x spans ±3, v = z spans ±1 → perimeter 16. Sagittal (x = 0): u = y ±2, v = z ±1 → 12.
    expect(length(cor)).toBeCloseTo(16, 5);
    expect(length(sag)).toBeCloseTo(12, 5);
  });

  it("emits each equatorial edge once when its incident triangles straddle the plane", () => {
    const { pts, tris } = octahedron();
    const s = sliceSegments(pts, tris, { axCorSag: 0, AxyzMxy: [0, 0, 0, 0, 0] });
    expect(length(s)).toBeCloseTo(4 * Math.SQRT2, 5);
  });

  it("records the exact-plane convention for same-side edges, coplanar faces and vertex contacts", () => {
    const plane = { axCorSag: 0, AxyzMxy: [0, 0, 0, 0, 0] } as const;
    const points = [0, 0, 0, 2, 0, 0, 1, 1, -1, 1, -1, -1, 1, 1, 1, 1, -1, 1, 1, 1, 0];
    expect(sliceSegments(points, [0, 1, 2, 0, 1, 3], plane)).toEqual(Float32Array.of(0, 0, 2, 0, 0, 0, 2, 0));
    expect(sliceSegments(points, [0, 1, 4, 0, 1, 5, 0, 1, 6], plane)).toHaveLength(0);
    expect(sliceSegments(points, [0, 2, 3], plane)).toEqual(Float32Array.of(0, 0, 0, 0));
    expect(sliceSegments(points, [0, 4, 5], plane)).toHaveLength(0);
  });

  it("preserves a 0.25 mm gap between two transverse crossings", () => {
    const points = [0, 0, 1, 0, 0, -1, 2, 0, -1, 1.25, 0, 1, 1.25, 0, -1, 3.25, 0, -1];
    const segments = sliceSegments(points, [0, 1, 2, 3, 4, 5], { axCorSag: 0, AxyzMxy: [0, 0, 0] });
    expect(segments).toEqual(Float32Array.of(0, 0, 1, 0, 1.25, 0, 2.25, 0));
  });

  it("returns nothing for a plane that misses the mesh", () => {
    const { pts, tris } = cube();
    expect(sliceSegments(pts, tris, { axCorSag: 0, AxyzMxy: [0, 0, 1.5, 0, 0] }).length).toBe(0);
  });

  it("follows NiiVue's tilted plane w = a2 + yMult (v - a1) - xMult (u - a0)", () => {
    const { pts, tris } = cube();
    const plane = [0, 0, 0, -0.25, 0];
    const s = sliceSegments(pts, tris, { axCorSag: 0, AxyzMxy: plane });
    expect(s.length).toBeGreaterThan(0);
    // Every crossing point is on a cube edge; its z must satisfy the plane equation.
    for (let i = 0; i < s.length; i += 2) {
      const [u, v] = [s[i]!, s[i + 1]!];
      const w = 0.25 * u;
      expect(Math.abs(w)).toBeLessThanOrEqual(1 + 1e-6);
      expect(Math.max(Math.abs(u), Math.abs(v))).toBeCloseTo(1, 5);
    }
  });

  it("does not modify the mesh", () => {
    const { pts, tris } = cube();
    const p = Float32Array.from(pts);
    const t = Uint32Array.from(tris);
    sliceSegments(p, t, { axCorSag: 2, AxyzMxy: [0, 0, 0.1, 0, 0] });
    expect(Array.from(p)).toEqual(pts);
    expect(Array.from(t)).toEqual(tris);
  });
});

/** NiiVue's own canvas → plane mapping (screenXY2TextureFrac, 0.69), for the inverse check. */
function niivueScreenToPlane(x: number, y: number, tile: ScreenTile): [number, number] {
  const ltwh = tile.leftTopWidthHeight.slice();
  let mirror = false;
  if (ltwh[2]! < 0) {
    mirror = true;
    ltwh[0]! += ltwh[2]!;
    ltwh[2] = -ltwh[2]!;
  }
  let fracX = (x - ltwh[0]!) / ltwh[2]!;
  if (mirror) fracX = 1 - fracX;
  const fracY = 1 - (y - ltwh[1]!) / ltwh[3]!;
  return [tile.leftTopMM[0]! + fracX * tile.fovMM[0]!, tile.leftTopMM[1]! + fracY * tile.fovMM[1]!];
}

describe("tileTransform", () => {
  for (const width of [300, -300]) {
    it(`inverts NiiVue's screen mapping (${width < 0 ? "mirrored" : "unmirrored"} tile)`, () => {
      const tile: ScreenTile = { axCorSag: 0, leftTopWidthHeight: [width < 0 ? 340 : 40, 20, width, 260], leftTopMM: [-90, -126], fovMM: [180, 216], AxyzMxy: [0, 0, 0, 0, 0] };
      const t = tileTransform(tile)!;
      expect(t.rect).toEqual([40, 20, 300, 260]);
      for (const [u, v] of [[-90, -126], [0, 0], [37.5, -12.25], [90, 90]] as const) {
        const x = t.map[1] + t.map[0] * u;
        const y = t.map[3] + t.map[2] * v;
        const [u2, v2] = niivueScreenToPlane(x, y, tile);
        expect(u2).toBeCloseTo(u, 9);
        expect(v2).toBeCloseTo(v, 9);
      }
    });
  }

  it("rejects the 3-D render tile and incomplete tiles", () => {
    expect(tileTransform({ axCorSag: 4, leftTopWidthHeight: [0, 0, 1, 1], leftTopMM: [0, 0], fovMM: [1, 1], AxyzMxy: [0, 0, 0, 0, 0] })).toBeNull();
    expect(tileTransform({ axCorSag: 0, leftTopWidthHeight: [0, 0, 1, 1], leftTopMM: [0, 0], fovMM: [1, 1], AxyzMxy: [] })).toBeNull();
  });

  it("maps segments into canvas pixels", () => {
    const calls: number[][] = [];
    const path = { moveTo: (x: number, y: number) => calls.push([x, y]), lineTo: (x: number, y: number) => calls.push([x, y]) } as unknown as Path2D;
    addSegments(path, Float32Array.from([0, 0, 1, 2]), [2, 10, -3, 100]);
    expect(calls).toEqual([[10, 100], [12, 94]]);
  });

  it("defaults to a 2.5 px line with an opaque dark edge, within the adjustable range", () => {
    expect(DEFAULT_CONTOUR_STYLE).toEqual({ width: 2.5, opacity: 1, halo: true });
    expect(DEFAULT_CONTOUR_STYLE.width).toBeGreaterThanOrEqual(CONTOUR_WIDTH_LIMITS[0]);
    expect(DEFAULT_CONTOUR_STYLE.width).toBeLessThanOrEqual(CONTOUR_WIDTH_LIMITS[1]);
    // A translucent edge read as a soft fringe in the style study; the edge must be opaque.
    expect(HALO_COLOR).toBe("rgb(0, 0, 0)");
  });

  it("draws the chosen width unless it would exceed 1.5 mm of the image, never below 1 px", () => {
    expect(MAX_LINE_MM).toBe(1.5);
    // Desktop single plane (≈ 2.75 px/mm) and 3-Plane tiles (≈ 1.7 px/mm): the chosen width.
    expect(effectiveLineWidth(2.5, 2.75)).toBe(2.5);
    expect(effectiveLineWidth(2.5, 1.7)).toBe(2.5);
    expect(effectiveLineWidth(4, 2)).toBe(3);
    // Phone tiles (≈ 0.6 px/mm): thinner, with a 1 px floor.
    expect(effectiveLineWidth(2.5, 0.8)).toBeCloseTo(1.2, 10);
    expect(effectiveLineWidth(2.5, 0.5)).toBe(1);
    expect(effectiveLineWidth(1, 0.2)).toBe(1);
    // Unknown scale: unchanged.
    expect(effectiveLineWidth(2.5, NaN)).toBe(2.5);
  });
});
