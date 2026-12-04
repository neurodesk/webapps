/**
 * Triangle-plane surface contours for the 2-D slice view, drawn as anti-aliased screen-space lines.
 *
 * NiiVue's Crosscut shader colours only the rasterised mesh fragments that lie near the slice
 * plane. Where the cortex meets the slice steeply its triangles project to slivers narrower
 * than a pixel, so the contour breaks into dots; where it meets the slice at a glancing angle
 * the band widens. Here transverse triangle-plane crossings are computed on the CPU and
 * stroked on a 2-D canvas above the WebGL canvas, using the plane and screen mapping NiiVue
 * itself uses for that tile (`screenSlices`), so a contour lies where NiiVue would report a
 * click on it. Stroke width and rasterization can change apparent connectivity.
 */

/** Screen x, screen y and slice-normal world axes per NiiVue tile type (axial, coronal, sagittal). */
export const TILE_AXES: Record<0 | 1 | 2, readonly [number, number, number]> = {
  0: [0, 1, 2],
  1: [0, 2, 1],
  2: [1, 2, 0],
};

/**
 * Slice plane of a tile, from NiiVue's `AxyzMxy` = [a0, a1, a2, xMult, yMult]. In tile
 * coordinates (u, v, w) = world axes TILE_AXES[axCorSag], the plane is
 * w = a2 + yMult·(v − a1) − xMult·(u − a0). Axis-aligned volumes give xMult = yMult = 0.
 */
export interface SlicePlane {
  axCorSag: 0 | 1 | 2;
  AxyzMxy: readonly number[];
}

/**
 * Segments where a triangle mesh crosses a slice plane, as a flat array of in-plane
 * coordinates [u0, v0, u1, v1, …] (world millimetres). Vertices exactly on the plane count
 * as positive. Each incident triangle whose third vertex is negative emits an on-plane
 * edge. Coplanar faces are skipped. Vertex-only contact can yield a zero-length segment.
 * Shared transverse crossings are interpolated in a fixed vertex order.
 */
export function sliceSegments(pts: ArrayLike<number>, tris: ArrayLike<number>, plane: SlicePlane): Float32Array {
  const [iu, iv, iw] = TILE_AXES[plane.axCorSag];
  const [a0 = 0, a1 = 0, a2 = 0, xMult = 0, yMult = 0] = plane.AxyzMxy;
  const n = Math.floor(pts.length / 3);
  const f = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const u = pts[3 * i + iu]!;
    const v = pts[3 * i + iv]!;
    const w = pts[3 * i + iw]!;
    f[i] = w - a2 - yMult * (v - a1) + xMult * (u - a0);
  }
  let out = new Float32Array(4096);
  let used = 0;
  const point = (a: number, b: number) => {
    if (a > b) [a, b] = [b, a];
    const t = f[a]! / (f[a]! - f[b]!);
    out[used++] = pts[3 * a + iu]! + t * (pts[3 * b + iu]! - pts[3 * a + iu]!);
    out[used++] = pts[3 * a + iv]! + t * (pts[3 * b + iv]! - pts[3 * a + iv]!);
  };
  for (let k = 0; k + 2 < tris.length; k += 3) {
    const i0 = tris[k]!;
    const i1 = tris[k + 1]!;
    const i2 = tris[k + 2]!;
    const s0 = f[i0]! >= 0;
    const s1 = f[i1]! >= 0;
    const s2 = f[i2]! >= 0;
    if (s0 === s1 && s1 === s2) continue;
    if (used + 4 > out.length) {
      const grown = new Float32Array(out.length * 2);
      grown.set(out);
      out = grown;
    }
    // The vertex alone on its side shares a crossing edge with each of the other two.
    if (s0 !== s1 && s0 !== s2) {
      point(i0, i1);
      point(i0, i2);
    } else if (s1 !== s0 && s1 !== s2) {
      point(i1, i0);
      point(i1, i2);
    } else {
      point(i2, i0);
      point(i2, i1);
    }
  }
  return out.slice(0, used);
}

/** The parts of a NiiVue 2-D tile (`nv.screenSlices[i]`) that map plane coordinates to the canvas. */
export interface ScreenTile {
  axCorSag: number;
  leftTopWidthHeight: readonly number[];
  leftTopMM: readonly number[];
  fovMM: readonly number[];
  AxyzMxy: readonly number[];
}

/**
 * Canvas-pixel transform for a tile: the inverse of NiiVue's own screen-to-millimetre
 * mapping (`screenXY2TextureFrac`), including its mirrored (radiological) tiles.
 * Returns the tile rectangle and an affine map (u, v) → (x, y) as [sx, ox, sy, oy].
 */
export function tileTransform(tile: ScreenTile): { rect: [number, number, number, number]; map: [number, number, number, number] } | null {
  if (tile.axCorSag > 2 || tile.AxyzMxy.length < 5 || tile.fovMM.length < 2 || tile.leftTopMM.length < 2) return null;
  let [left, top, width, height] = tile.leftTopWidthHeight as [number, number, number, number];
  const mirror = width < 0;
  if (mirror) {
    left += width;
    width = -width;
  }
  const [fu, fv] = tile.fovMM as [number, number];
  const [lu, lv] = tile.leftTopMM as [number, number];
  if (!fu || !fv || !width || !height) return null;
  // fracX = (u − lu)/fu (mirrored: 1 − fracX); x = left + fracX·width; y = top + (1 − (v − lv)/fv)·height.
  const sx = (mirror ? -width : width) / fu;
  const ox = mirror ? left + width + (width * lu) / fu : left - (width * lu) / fu;
  const sy = -height / fv;
  const oy = top + height + (height * lv) / fv;
  return { rect: [left, top, width, height], map: [sx, ox, sy, oy] };
}

export interface ContourStyle {
  /** Line width in CSS pixels. */
  width: number;
  /** 0–1. */
  opacity: number;
  /** Thin dark outline under each line, for contrast on bright tissue. */
  halo: boolean;
}

/** The dark edge preserves contrast between the white contour and bright tissue. */
export const DEFAULT_CONTOUR_STYLE: ContourStyle = { width: 2.5, opacity: 1, halo: true };
/** Colour of the dark edge: opaque, so the line has a hard boundary on any tissue. */
export const HALO_COLOR = "rgb(0, 0, 0)";
export const CONTOUR_WIDTH_LIMITS: [number, number] = [1, 4];

export interface CrosshairStyle {
  visible: boolean;
  /** 0–1. */
  opacity: number;
}

export const DEFAULT_CROSSHAIR_STYLE: CrosshairStyle = { visible: true, opacity: 0.5 };

/** Coloured stroke width cap in image millimetres. The CSS pixel floor and halo are separate. */
export const MAX_LINE_MM = 1.5;

/**
 * Line width actually drawn in a tile, in CSS pixels: the chosen width, but at most MAX_LINE_MM of
 * the image at the tile's scale (and at least 1 px). On a desktop slice (≈ 1.5–3 px/mm) this is the
 * chosen width; on a phone's small tiles (< 1 px/mm) a 2.5 px line would cover ≈ 4 mm, more than the
 * cortical thickness, so it is drawn thinner.
 */
export function effectiveLineWidth(width: number, cssPxPerMM: number): number {
  if (!(cssPxPerMM > 0)) return width;
  return Math.min(width, Math.max(1, MAX_LINE_MM * cssPxPerMM));
}

/** Halo width beyond the line on each side, in CSS pixels. */
export const HALO_PX = 1;
/** Gap around the crosshair centre, in CSS pixels, so the voxel under it stays visible. */
export const CROSSHAIR_GAP_PX = 8;

/** Append a tile's segments to a path in canvas pixels. */
export function addSegments(path: Path2D, segments: Float32Array, map: readonly number[]): void {
  const [sx, ox, sy, oy] = map as [number, number, number, number];
  for (let i = 0; i + 3 < segments.length; i += 4) {
    path.moveTo(ox + sx * segments[i]!, oy + sy * segments[i + 1]!);
    path.lineTo(ox + sx * segments[i + 2]!, oy + sy * segments[i + 3]!);
  }
}
