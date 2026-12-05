import { rasVoxelAt, storageLabelAt } from "./sampling";
/**
 * One NiiVue instance showing SimCortex results (ADR 0006), in two views:
 *
 * - "slices": 2-D MRI slices in world space; each surface is drawn as its exact
 *   intersection with the slice plane, as anti-aliased lines on an overlay canvas
 *   (./contours.ts); seg9 with a label LUT, filled or outlined.
 * - "surfaces": a surfaces-only 3-D scene (volumes are detached so zoom and
 *   rotation act on the cortex, not the MRI bounding box).
 *
 * Memory: only the T1w and the four surfaces load with a space; the seg9 volume
 * loads the first time it is switched on. In lightweight mode
 * (low-memory / mobile devices) the T1w is not loaded until requested either.
 */

import { MULTIPLANAR_TYPE, NVImage, Niivue, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import type { Hemi, OutputEntry, OutputKey, Surface, SurfaceKey } from "../api/types";
import { SEG9_CLASSES } from "./classes";
import { remapHiddenLabels, seg9Colormap } from "./seg9";
import {
  CROSSHAIR_GAP_PX,
  DEFAULT_CONTOUR_STYLE,
  DEFAULT_CROSSHAIR_STYLE,
  HALO_COLOR,
  HALO_PX,
  TILE_AXES,
  addSegments,
  effectiveLineWidth,
  sliceSegments,
  tileTransform,
  type ContourStyle,
  type CrosshairStyle,
  type ScreenTile,
} from "./contours";

export type Space = "MNI152" | "native";
export type ViewMode = "slices" | "surfaces";
export type Plane = "all" | "axial" | "coronal" | "sagittal";
export type VolumeLayer = "t1" | "seg9";
export type SurfaceId = `${Hemi}_${Surface}`;

export const SURFACES: readonly SurfaceId[] = ["lh_white", "lh_pial", "rh_white", "rh_pial"];

/** White surfaces cyan, pial surfaces magenta: distinct from each other, the grey MRI and the crosshair. */
export const DEFAULT_SURFACE_COLORS: Record<SurfaceId, string> = {
  lh_white: "#22e5ff",
  rh_white: "#22e5ff",
  lh_pial: "#ff4fd8",
  rh_pial: "#ff4fd8",
};

/** Default segmentation overlay opacity: classes stay readable without hiding the anatomy. */
export const DEFAULT_SEG_OPACITY = 0.35;

const PLANE_NAMES = ["Axial", "Coronal", "Sagittal"] as const;

export interface ViewerState {
  space: Space;
  view: ViewMode;
  plane: Plane;
  volumes: Record<VolumeLayer, { visible: boolean; opacity: number }>;
  surfaces: Record<SurfaceId, { visible: boolean; color: string }>;
  /** 3-D opacity per surface kind (both hemispheres); the 2-D contours ignore it. */
  opacity3D: Record<Surface, number>;
  surfacesOnSlices: boolean;
  contour: ContourStyle;
  crosshair: CrosshairStyle;
  radiological: boolean;
  hiddenClasses: Set<number>;
  segOutline: boolean;
}

export function defaultState(light = false): ViewerState {
  return {
    space: "MNI152",
    view: light ? "surfaces" : "slices",
    plane: "all",
    volumes: {
      t1: { visible: !light, opacity: 1 },
      seg9: { visible: false, opacity: DEFAULT_SEG_OPACITY },
    },
    surfaces: {
      lh_white: { visible: true, color: DEFAULT_SURFACE_COLORS.lh_white },
      lh_pial: { visible: true, color: DEFAULT_SURFACE_COLORS.lh_pial },
      rh_white: { visible: true, color: DEFAULT_SURFACE_COLORS.rh_white },
      rh_pial: { visible: true, color: DEFAULT_SURFACE_COLORS.rh_pial },
    },
    opacity3D: { white: 1, pial: 1 },
    surfacesOnSlices: true,
    contour: { ...DEFAULT_CONTOUR_STYLE },
    crosshair: { ...DEFAULT_CROSSHAIR_STYLE },
    radiological: false,
    hiddenClasses: new Set(),
    segOutline: false,
  };
}

/**
 * Which outputs a given space offers, in NiiVue layer order. The exported ribbon_prob map is
 * not a viewer layer: it is a logistic of the signed distance to the initial surfaces' ribbon
 * (a deformation input), not a calibrated probability of cortex.
 */
export function layersFor(space: Space): { volumes: [VolumeLayer, OutputKey][]; surfaces: [SurfaceId, SurfaceKey][] } {
  const suffix = space === "MNI152" ? "mni" : "native";
  const volumes: [VolumeLayer, OutputKey][] =
    space === "MNI152"
      ? [
          ["t1", "t1w_mni"],
          ["seg9", "seg9"],
        ]
      : [["t1", "t1w_native"]];
  return { volumes, surfaces: SURFACES.map((s) => [s, `${s}_${suffix}` as SurfaceKey]) };
}

export function hexToRgba255(hex: string, alpha = 255): [number, number, number, number] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return [200, 200, 200, alpha];
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16), alpha];
}

export interface LocationInfo {
  mm: [number, number, number];
  space: Space;
  t1: number | null;
  segClass: string | null;
}

export function formatLocation(l: LocationInfo): string {
  const f = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(1);
  const parts = [`x ${f(l.mm[0])}  y ${f(l.mm[1])}  z ${f(l.mm[2])} mm (${l.space === "MNI152" ? "MNI152" : "scanner RAS"})`];
  if (l.t1 !== null) parts.push(`T1w ${l.t1.toFixed(0)}`);
  if (l.segClass !== null) parts.push(`segmentation: ${l.segClass}`);
  return parts.join("  ·  ");
}

/** Message if a volume of `dims` cannot be shown on a device with the given 3-D texture limit, else null. */
export function textureLimitMessage(space: Space, layer: VolumeLayer, dims: number[] | undefined, max: number | null): string | null {
  if (!dims || max === null || Math.max(...dims) <= max) return null;
  const what = layer === "t1" ? "T1-weighted volume" : "volume";
  return `The ${space === "native" ? "native" : "MNI152"} ${what} (${dims.join(" × ")} voxels) exceeds this device's 3-D texture limit (${max}). It is not shown; surfaces and downloads are unaffected.`;
}

/** Zoom limits: 3-D matches NiiVue's own wheel range so buttons and wheel never disagree. */
export const ZOOM_LIMITS: Record<ViewMode, [number, number]> = { surfaces: [0.5, 2], slices: [0.5, 8] };
export const ZOOM_STEP = 1.25;

export type CameraPreset = "left" | "right" | "anterior" | "posterior" | "superior" | "inferior";

/**
 * NiiVue render azimuth/elevation (degrees) that look at the head from each side.
 * Verified in the browser against a left-only synthetic mesh and NiiVue's orientation cube.
 */
export const CAMERA_PRESETS: Record<CameraPreset, [number, number]> = {
  left: [90, 0],
  right: [270, 0],
  anterior: [180, 0],
  posterior: [0, 0],
  superior: [0, 90],
  inferior: [0, -90],
};
export const DEFAULT_CAMERA: [number, number] = [110, 15];

/** Next zoom level one step in (`+1`) or out (`-1`); never jumps past a limit it is already beyond. */
export function stepZoom(current: number, direction: 1 | -1, [min, max]: [number, number], factor = ZOOM_STEP): number {
  if (direction > 0) return current >= max ? current : Math.min(max, current * factor);
  return current <= min ? current : Math.max(min, current / factor);
}

type Box = [number[], number[]];

/**
 * 3-D scale at which the visible boxes just fit, for NiiVue's orthographic camera:
 * the view spans the scene's half-diagonal around the scene centre at scale 1.
 */
export function fitScale(scene: Box, visible: Box[], [min, max]: [number, number] = ZOOM_LIMITS.surfaces): number {
  if (!visible.length) return 1;
  const c = [0, 1, 2].map((a) => (scene[0][a]! + scene[1][a]!) / 2);
  const half = Math.hypot(...[0, 1, 2].map((a) => scene[1][a]! - scene[0][a]!)) / 2;
  let far = 0;
  for (const [lo, hi] of visible)
    for (const x of [lo[0]!, hi[0]!]) for (const y of [lo[1]!, hi[1]!]) for (const z of [lo[2]!, hi[2]!])
      far = Math.max(far, Math.hypot(x - c[0]!, y - c[1]!, z - c[2]!));
  if (far <= 0 || half <= 0) return 1;
  return Math.min(max, Math.max(min, half / far));
}

/** 2-D pan/zoom after changing zoom about a fixed point, following NiiVue's own wheel-zoom rule. */
export function zoomPan2D(pan: ArrayLike<number>, zoom: number, about: ArrayLike<number> | null): [number, number, number, number] {
  const d = pan[3]! - zoom;
  if (!about) return [pan[0]!, pan[1]!, pan[2]!, zoom];
  return [pan[0]! + d * about[0]!, pan[1]! + d * about[1]!, pan[2]! + d * about[2]!, zoom];
}

/** Demo Mode label stamped into saved screenshots. */
export const DEMO_SCREENSHOT_LABEL = "SYNTHETIC TEST PHANTOM — NOT MRI-DERIVED — NOT A SCIENTIFIC RESULT";
/** Label colour (the demo amber); tests look for it. */
export const LABEL_RGB: [number, number, number] = [247, 194, 107];

/** Opaque label bands across the top and bottom of an image. */
function stampLabel(ctx: CanvasRenderingContext2D, w: number, h: number, label: string): void {
  const band = Math.max(24, Math.round(h * 0.05));
  let size = Math.round(band * 0.5);
  ctx.font = `700 ${size}px system-ui, sans-serif`;
  while (size > 8 && ctx.measureText(label).width > w * 0.94) {
    size -= 1;
    ctx.font = `700 ${size}px system-ui, sans-serif`;
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const y of [0, h - band]) {
    ctx.fillStyle = "rgb(24, 18, 8)";
    ctx.fillRect(0, y, w, band);
    ctx.fillStyle = `rgb(${LABEL_RGB.join(", ")})`;
    ctx.fillText(label, w / 2, y + band / 2);
  }
}

export type Fetcher = (key: OutputKey, signal: AbortSignal) => Promise<ArrayBuffer>;

export interface ViewerInspection {
  space: Space | null;
  volumes: { layer: VolumeLayer; dims: number[]; opacity: number; calMin: number; calMax: number }[];
  meshes: { surface: SurfaceId; visible: boolean; opacity: number; color: number[]; vertices: number; min: number[]; max: number[] }[];
  labelAt: (mm: number[]) => number | null;
  /** Value of a loaded volume at a world (mm) coordinate, or null. */
  valueAt: (layer: VolumeLayer, mm: number[]) => number | null;
  /** World (mm) bounding box [min, max] of a loaded volume from its 8 voxel corners, or null. */
  volumeBounds: (layer: VolumeLayer) => [number[], number[]] | null;
  /** Every `step`-th vertex (world mm) of a loaded surface, as NiiVue holds it. */
  vertices: (surface: SurfaceId, step: number) => number[][];
  radiological: boolean;
  segOutline: boolean;
  view: ViewMode;
  plane: Plane;
  /** Number of volumes attached to the NiiVue scene (0 in the surfaces-only 3-D view). */
  sceneVolumes: number;
  /** NiiVue mesh shader name per loaded surface. */
  meshShaders: Record<string, string>;
  /** NiiVue's own 2-D mesh drawing (0: off; the contour overlay draws the slice intersections). */
  meshThicknessOn2D: number;
  contour: ContourStyle;
  crosshair: CrosshairStyle;
  /** Device pixel ratio of the canvases. */
  dpr: number;
  /** Displayed 2-D tiles: type, canvas rectangle (device px), plane → canvas map [sx, ox, sy, oy] and plane. */
  tiles: { axCorSag: number; rect: number[]; map: number[]; plane: number[] }[];
  /** Exact contour segments [u0, v0, u1, v1, …] (world mm, tile axes) of a surface in a displayed tile type. */
  contourSegments: (surface: SurfaceId, axCorSag: 0 | 1 | 2) => number[] | null;
  zoom: number;
  dragMode: string;
  invertScrollDirection: boolean;
  /** Last crosshair position (world mm) reported by NiiVue's locationChange event, or null. */
  crosshairMM: number[] | null;
  maxTexture3D: number | null;
  /** The viewer's WebGL context attributes that matter for GPU choice. */
  glPowerPreference: string | null;
  skipped: string[];
}

export class CortexViewer {
  private readonly nv: Niivue;
  private readonly entries: Map<OutputKey, OutputEntry>;
  private readonly cache = new Map<OutputKey, Promise<ArrayBuffer>>();
  private readonly abort = new AbortController();
  private images = new Map<VolumeLayer, NVImage>();
  private meshIds = new Map<SurfaceId, string>();
  private loadedSpace: Space | null = null;
  private loadSeq = 0;
  private destroying = false;
  private maxTexture3D: number | null = null;
  private skipped: string[] = [];
  private lastMM: [number, number, number] | null = null;
  /** Original seg9 labels of the displayed copy (class hiding edits only the displayed copy). */
  private segLabels: ArrayLike<number> | null = null;
  /** Contour and crosshair overlay above the WebGL canvas, and an off-screen layer for translucent contours. */
  private overlay: HTMLCanvasElement | null = null;
  private layer: HTMLCanvasElement | null = null;
  /** Exact slice intersections per surface and slice plane. */
  private segCache = new Map<string, Float32Array>();
  /** Wheel distance not yet turned into a slice step, and the plane the wheel or keys last moved. */
  private wheelRest = 0;
  private activeAxCorSag: 0 | 1 | 2 = 0;
  /** Expected voxel dimensions per space, checked before loading (texture limit). */
  private expectedDims: Partial<Record<Space, number[]>> = { MNI152: [182, 218, 182] };
  state: ViewerState;
  onLocation: (info: LocationInfo) => void = () => undefined;
  onProgress: (text: string | null) => void = () => undefined;
  /** Non-fatal notices (e.g. a volume skipped because it exceeds the device's texture limit). */
  onNotice: (text: string) => void = () => undefined;
  /** Zoom level changed (1 = fitted), from buttons, wheel or pinch. */
  onZoom: (zoom: number) => void = () => undefined;
  /** Unexpected WebGL context loss on the active canvas. */
  onContextLost: () => void = () => undefined;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    outputs: OutputEntry[],
    private readonly fetcher: Fetcher,
    light = false,
    nativeShape: number[] | null = null,
  ) {
    if (nativeShape) this.expectedDims.native = nativeShape;
    this.state = defaultState(light);
    this.entries = new Map(outputs.map((o) => [o.key, o]));
    this.nv = new Niivue({
      backColor: [0.06, 0.07, 0.09, 1],
      // The 2-D crosshair and contours are drawn on the overlay canvas (screen-space, anti-aliased).
      crosshairWidth: 0,
      // The slice view has its own 2-D crosshair; in the surfaces-only 3-D view a crosshair only clutters.
      show3Dcrosshair: false,
      isColorbar: false,
      isOrientCube: true,
      isOrientationTextVisible: true,
      showAllOrientationMarkers: true,
      isCornerOrientationText: false,
      textHeight: 0.05,
      multiplanarShowRender: SHOW_RENDER.NEVER,
      multiplanarLayout: MULTIPLANAR_TYPE.AUTO,
      // Tiles sized by each plane's extent: with equal (square) tiles NiiVue 0.69 still draws
      // a plane at its true extent, so a long sagittal plane overflowed the canvas edge.
      multiplanarEqualSize: false,
      // Gap between the three planes so each tile (and its orientation letters) stands apart.
      multiplanarPadPixels: 12,
      // The canvas overlay draws triangle-plane crossings in place of NiiVue Crosscut.
      meshThicknessOn2D: 0,
      // World-space slices, so surface contours and the MRI share one coordinate frame.
      isSliceMM: true,
      dragAndDropEnabled: false,
      loadingText: "",
      isResizeCanvas: true,
      logLevel: "warn",
      isClipAllVolumes: true,
      clipPlaneColor: [0, 0, 0, 0],
    });
    // Documented EventTarget API; the detail carries per-layer values for the crosshair position.
    this.nv.addEventListener("locationChange", (e) => {
      const info = this.describeLocation(e.detail);
      this.lastMM = info.mm;
      this.onLocation(info);
    });
    this.nv.addEventListener("zoom3DChange", () => this.onZoom(this.zoom));
    // Keep NiiVue's inferior marker and make its narrow glyph legible over the crosshair.
    const drawTextAbove = this.nv.drawTextAbove.bind(this.nv);
    this.nv.drawTextAbove = (xy, text, scale, color) => {
      if (text !== "I") return drawTextAbove(xy, text, scale, color);
      const inset = 4 * this.dpr;
      drawTextAbove([xy[0]!, Math.min(xy[1]!, canvas.height) - inset], text, (scale ?? 1) * 1.3, color);
    };
    // Redraw the overlay after every NiiVue frame, from the tile geometry of that frame.
    const draw = this.nv.drawScene.bind(this.nv);
    this.nv.drawScene = () => {
      const out = draw();
      this.drawOverlay();
      return out;
    };
    // Registered before NiiVue's own listeners (attach), so slice scrolling replaces its 2-D wheel zoom.
    const { signal } = this.abort;
    canvas.addEventListener("wheel", (e) => this.onWheel(e), { passive: false, signal });
    canvas.addEventListener("keydown", (e) => this.onKey(e), { signal });
    canvas.addEventListener("pointerdown", (e) => this.trackTile(e), { signal });
    // NiiVue has no 2-D zoom event. Read the result once every listener (including NiiVue's own,
    // which is registered later, at attach) has run: a macrotask, not a microtask.
    const after = () => window.setTimeout(() => {
      if (!signal.aborted) this.onZoom(this.zoom);
    }, 0);
    canvas.addEventListener("wheel", after, { passive: true, signal });
    canvas.addEventListener("touchend", after, { passive: true, signal });
    canvas.addEventListener("webglcontextlost", (e) => {
      if (this.destroying) return;
      e.preventDefault();
      this.onContextLost();
    }, { signal });
  }

  static webgl2Available(): boolean {
    try {
      return !!document.createElement("canvas").getContext("webgl2");
    } catch {
      return false;
    }
  }

  async attach(): Promise<void> {
    // Ask for the high-performance GPU (dual-GPU laptops default to the integrated one).
    // NiiVue calls getContext("webgl2", {alpha, antialias}) itself; a canvas returns the
    // context it already has, so creating it first with NiiVue's own settings plus
    // powerPreference changes only the GPU choice. The antialias rule is NiiVue's default.
    this.canvas.getContext("webgl2", { alpha: true, antialias: navigator.hardwareConcurrency > 6, powerPreference: "high-performance" });
    await this.nv.attachToCanvas(this.canvas);
    this.abort.signal.throwIfAborted();
    const overlay = document.createElement("canvas");
    overlay.id = "contourOverlay";
    overlay.className = "simcortex-overlay";
    overlay.setAttribute("aria-hidden", "true");
    this.canvas.after(overlay);
    this.overlay = overlay;
    this.layer = document.createElement("canvas");
    const gl = this.nv.gl as WebGL2RenderingContext | null;
    this.maxTexture3D = gl ? (gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number) : null;
    this.nv.setRenderAzimuthElevation(...DEFAULT_CAMERA);
    // No clip plane: NiiVue's 3-D wheel then zooms instead of moving a cut.
    this.nv.setClipPlane([2, 0, 0]);
    this.setRadiological(false);
  }

  has(key: OutputKey): boolean {
    return this.entries.has(key);
  }

  private buffer(key: OutputKey): Promise<ArrayBuffer> {
    let p = this.cache.get(key);
    if (!p) {
      p = this.fetcher(key, this.abort.signal);
      p.catch(() => this.cache.delete(key));
      this.cache.set(key, p);
    }
    return p;
  }

  private keyFor(layer: VolumeLayer, space: Space): OutputKey | null {
    const hit = layersFor(space).volumes.find(([l]) => l === layer);
    return hit && this.has(hit[1]) ? hit[1] : null;
  }

  /** Volume layers available in a space. */
  layersAvailable(space: Space = this.state.space): VolumeLayer[] {
    return layersFor(space)
      .volumes.filter(([, k]) => this.has(k))
      .map(([l]) => l);
  }

  /** Load (or switch to) a coordinate space. Later calls supersede earlier ones. */
  async showSpace(space: Space): Promise<void> {
    this.abort.signal.throwIfAborted();
    const seq = ++this.loadSeq;
    this.state.space = space;
    // Draw opaque meshes before translucent meshes (NiiVue disables depth writes for translucent
    // meshes), and white before pial within each tier (inside-out for nested cortical surfaces).
    const meshes = layersFor(space)
      .surfaces.filter(([, k]) => this.has(k))
      .sort(([a], [b]) => this.meshOrderRank(a) - this.meshOrderRank(b));
    this.skipped = [];
    this.syncAtlasOutline();
    const wanted = this.layersAvailable(space).filter((l) => this.state.volumes[l].visible && this.fitsTexture(space, l));
    const total = wanted.length + meshes.length;
    let done = 0;
    const tick = () => {
      if (seq === this.loadSeq) this.onProgress(`Loading results… ${++done}/${total}`);
    };
    this.onProgress(`Loading results… 0/${total}`);

    const meshBufs = await Promise.all(meshes.map(([, k]) => this.buffer(k).then((b) => (tick(), b))));
    const volImgs = await Promise.all(
      wanted.map((l) => this.loadImage(l, space).then((img) => (tick(), [l, img] as const))),
    );
    if (seq !== this.loadSeq) return;

    this.loadedSpace = null;
    for (const v of [...this.nv.volumes]) this.nv.removeVolume(v);
    for (const m of [...this.nv.meshes]) this.nv.removeMesh(m);
    this.images.clear();
    this.meshIds.clear();
    this.segLabels = null;
    this.segCache.clear();
    this.lastMM = null;
    for (const layer of ["t1", "seg9"] as const) {
      const hit = volImgs.find(([l]) => l === layer);
      if (hit) this.addImage(layer, hit[1]);
    }
    if (this.state.view === "slices") this.attachVolumes();

    if (meshes.length > 0) {
      await this.nv.loadMeshes(
        meshes.map(([sid, key], i) => ({
          url: this.entries.get(key)!.filename,
          buffer: meshBufs[i]!.slice(0),
          rgba255: hexToRgba255(this.state.surfaces[sid].color),
          opacity: this.meshOpacity(sid),
          visible: this.state.surfaces[sid].visible,
        })),
      );
      if (seq !== this.loadSeq) return;
      meshes.forEach(([sid], i) => {
        const m = this.nv.meshes[i];
        if (m) this.meshIds.set(sid, m.id);
      });
    }
    if (seq !== this.loadSeq) return;
    this.loadedSpace = space;
    this.applyAll();
    this.fit();
    this.onProgress(null);
  }

  /** Pre-load compatibility check against the device's 3-D texture limit. */
  fitsTexture(space: Space, layer: VolumeLayer): boolean {
    const dims = space === "native" ? this.expectedDims.native : this.expectedDims.MNI152;
    const msg = textureLimitMessage(space, layer, dims, this.maxTexture3D);
    if (msg === null) return true;
    if (!this.skipped.includes(msg)) {
      this.skipped.push(msg);
      this.onNotice(msg);
    }
    return false;
  }

  private async loadImage(layer: VolumeLayer, space: Space): Promise<NVImage> {
    const key = this.keyFor(layer, space);
    if (!key) throw new Error(`no ${layer} volume in ${space}`);
    const buf = await this.buffer(key);
    const name = this.entries.get(key)!.filename;
    const v = this.state.volumes[layer];
    // Niivue.loadVolumes (0.69) ignores the `buffer` option; load through a File instead.
    return NVImage.loadFromFile({
      file: new File([buf], name),
      name,
      colormap: "gray",
      opacity: v.visible ? v.opacity : 0,
    });
  }

  private addImage(layer: VolumeLayer, img: NVImage): void {
    if (layer === "seg9") {
      // NiiVue draws atlas outlines only for label volumes (NIFTI_INTENT_LABEL); the exported
      // seg9 header has none. Tag the in-memory display copy only; the downloaded file is unchanged.
      if (img.hdr) img.hdr.intent_code = 1002;
      this.segLabels = (img.img as ArrayLike<number> & { slice(): ArrayLike<number> }).slice();
      this.applySegLabels(img);
    }
    this.images.set(layer, img);
  }

  /** Attach loaded volumes to the NiiVue scene in layer order (T1w at the back). */
  private attachVolumes(): void {
    const order = (["t1", "seg9"] as const).map((l) => this.images.get(l)).filter((i): i is NVImage => !!i);
    if (order.length === this.nv.volumes.length && order.every((img, i) => this.nv.volumes[i] === img)) return;
    for (const v of [...this.nv.volumes]) this.nv.removeVolume(v);
    for (const img of order) this.nv.addVolume(img);
  }

  private detachVolumes(): void {
    for (const v of [...this.nv.volumes]) this.nv.removeVolume(v);
  }

  get space(): Space | null {
    return this.loadedSpace;
  }

  private applyAll(): void {
    this.syncAtlasOutline();
    for (const sid of SURFACES) this.applySurface(sid);
    this.syncMeshOrder();
    this.applyView();
    this.nv.updateGLVolume();
  }

  private applyVolume(layer: VolumeLayer): void {
    const img = this.images.get(layer);
    if (!img) return;
    const v = this.state.volumes[layer];
    img.opacity = v.visible ? v.opacity : 0;
    img.colorbarVisible = false;
    if (layer === "seg9") this.syncAtlasOutline();
  }

  private syncAtlasOutline(): void {
    const { visible, opacity } = this.state.volumes.seg9;
    // The atlas shader assigns this alpha directly to borders. Set the option
    // with the other layer properties and rebuild the texture once.
    this.nv.opts.atlasOutline = this.state.segOutline && visible ? opacity : 0;
  }

  /** Display copy of seg9: hidden classes as background, and the LUT for the display style. */
  private applySegLabels(img: NVImage): void {
    this.remapSegLabels(img);
    img.setColormapLabel(seg9Colormap(this.state.hiddenClasses, this.state.segOutline));
  }

  private remapSegLabels(img: NVImage): void {
    if (this.segLabels && img.img) remapHiddenLabels(this.segLabels, this.state.hiddenClasses, img.img);
  }

  /** Original (not display-remapped) seg9 label at a world coordinate, or null. */
  private segLabelAt(mm: ArrayLike<number>): number | null {
    const img = this.images.get("seg9");
    return img && this.segLabels ? storageLabelAt(img, this.segLabels, mm) : null;
  }

  private meshOrderRank(sid: SurfaceId): number {
    const translucent = this.meshOpacity(sid) < 1 ? 1 : 0;
    const pial = sid.endsWith("pial") ? 1 : 0;
    const hemi = sid.startsWith("rh_") ? 1 : 0;
    return translucent * 4 + pial * 2 + hemi;
  }

  /**
   * Keep opaque meshes before translucent meshes in NiiVue's draw list. NiiVue disables depth
   * writes when opacity < 1, so drawing an opaque surface after a translucent one overwrites
   * nearer translucent fragments and can hide a surface protrusion.
   */
  private syncMeshOrder(): void {
    if (this.nv.meshes.length < 2) return;
    const rank = new Map<string, number>();
    for (const [sid, id] of this.meshIds) rank.set(id, this.meshOrderRank(sid));
    this.nv.meshes.sort((a, b) => (rank.get(a.id) ?? 99) - (rank.get(b.id) ?? 99));
  }

  private applySurface(sid: SurfaceId): void {
    const id = this.meshIds.get(sid);
    if (id === undefined) return;
    const idx = this.nv.getMeshIndexByID(id);
    if (idx < 0) return;
    const mesh = this.nv.meshes[idx];
    if (!mesh) return;
    const s = this.state.surfaces[sid];
    const rgba = hexToRgba255(s.color);
    const opacity = this.meshOpacity(sid);
    mesh.visible = s.visible;
    mesh.opacity = opacity;
    const prev = mesh.rgba255 as ArrayLike<number> | undefined;
    const colorChanged = !prev || prev.length !== 4 || rgba.some((v, i) => prev[i] !== v);
    if (colorChanged) {
      mesh.rgba255 = Uint8Array.from(rgba);
      const gl = this.glContext;
      if (gl) mesh.updateMesh(gl);
    }
  }

  /** 3-D mesh opacity of a surface; the slice contours have their own style. */
  private meshOpacity(sid: SurfaceId): number {
    return this.state.opacity3D[sid.endsWith("pial") ? "pial" : "white"];
  }

  /** Contour line width, opacity and halo (display only). */
  setContourStyle(patch: Partial<ContourStyle>): void {
    Object.assign(this.state.contour, patch);
    this.drawOverlay();
  }

  /** Crosshair visibility and opacity; the crosshair position and navigation are unchanged. */
  setCrosshair(patch: Partial<CrosshairStyle>): void {
    Object.assign(this.state.crosshair, patch);
    this.drawOverlay();
  }

  /** Look at the surfaces from a standard anatomical direction (3-D view). */
  setCamera(preset: CameraPreset): void {
    this.nv.setRenderAzimuthElevation(...CAMERA_PRESETS[preset]);
    this.fit();
  }

  /** The NiiVue instance, for the shared contrast control (which writes cal_min/cal_max only). */
  get niivue(): Niivue {
    return this.nv;
  }

  /** True for the displayed T1w image: the only volume the intensity window applies to. */
  isT1Image(volume: unknown): boolean {
    return !!volume && this.images.get("t1") === volume;
  }

  /** Displayed T1w volume, if loaded. */
  get t1Image(): NVImage | null {
    return this.images.get("t1") ?? null;
  }

  /** Apply segmentation style and class visibility together with layer opacity. */
  async setSegmentation(patch: { visible: boolean; opacity: number; outline: boolean; hidden: ReadonlySet<number> }): Promise<void> {
    const hiddenChanged = this.state.hiddenClasses.size !== patch.hidden.size
      || [...patch.hidden].some(label => !this.state.hiddenClasses.has(label));
    const styleChanged = this.state.segOutline !== patch.outline;
    this.state.segOutline = patch.outline;
    if (hiddenChanged) this.state.hiddenClasses = new Set(patch.hidden);
    const image = this.images.get("seg9");
    if (image && (hiddenChanged || styleChanged)) {
      if (hiddenChanged) this.remapSegLabels(image);
      image.setColormapLabel(seg9Colormap(this.state.hiddenClasses, patch.outline));
    }
    await this.setVolume("seg9", { visible: patch.visible, opacity: patch.opacity }, hiddenChanged || styleChanged);
  }

  /** Show/hide a volume layer; loads it the first time it is shown. */
  async setVolume(layer: VolumeLayer, patch: Partial<{ visible: boolean; opacity: number }>, refresh = false): Promise<void> {
    const prev = this.state.volumes[layer];
    const nextVisible = patch.visible ?? prev.visible;
    const nextOpacity = patch.opacity ?? prev.opacity;
    const unchanged = prev.visible === nextVisible && prev.opacity === nextOpacity;
    Object.assign(prev, patch);
    const space = this.state.space;
    const seq = this.loadSeq;
    let loaded = false;
    if (prev.visible && !this.images.has(layer) && this.keyFor(layer, space) && this.fitsTexture(space, layer)) {
      this.onProgress("Loading volume…");
      try {
        const img = await this.loadImage(layer, space);
        if (seq !== this.loadSeq || this.state.space !== space || this.images.has(layer) || this.loadedSpace !== space) return;
        this.addImage(layer, img);
        loaded = true;
      } finally {
        if (seq === this.loadSeq) this.onProgress(null);
      }
    }
    if (!this.images.has(layer) || (unchanged && !loaded && !refresh)) return;
    this.applyVolume(layer);
    if (this.state.view === "slices") {
      if (loaded) this.attachVolumes();
      else this.nv.updateGLVolume();
    }
  }

  setSurface(sid: SurfaceId, patch: Partial<{ visible: boolean; color: string }>): void {
    const prev = this.state.surfaces[sid];
    const unchanged =
      (patch.visible === undefined || patch.visible === prev.visible) &&
      (patch.color === undefined || patch.color === prev.color);
    Object.assign(prev, patch);
    if (!this.meshIds.has(sid) || unchanged) return;
    this.applySurface(sid);
    this.nv.drawScene();
  }

  /** 3-D opacity of the white or pial surfaces (both hemispheres). */
  setOpacity3D(kind: Surface, opacity: number): void {
    if (this.state.opacity3D[kind] === opacity) return;
    this.state.opacity3D[kind] = opacity;
    for (const sid of SURFACES) {
      if (sid.endsWith(kind)) this.applySurface(sid);
    }
    this.syncMeshOrder();
    this.nv.drawScene();
  }

  /** Show or hide the surface contours on the MRI slices. */
  setSurfacesOnSlices(on: boolean): void {
    this.state.surfacesOnSlices = on;
    this.drawOverlay();
  }

  /** Radiological (patient left on screen right) vs neurological (left on left) 2-D display. */
  setRadiological(on: boolean): void {
    this.state.radiological = on;
    this.nv.setRadiologicalConvention(on);
    this.nv.drawScene();
  }

  /** Switch between the MRI-slice view and the surfaces-only 3-D view. */
  setView(view: ViewMode): void {
    if (this.state.view === view && this.loadedSpace) return;
    this.state.view = view;
    if (!this.loadedSpace) return;
    this.applyView();
    this.fit();
  }

  /** Which slice plane(s) the slice view shows. */
  setPlane(plane: Plane): void {
    this.state.plane = plane;
    if (this.state.view === "slices") this.applyView();
  }

  private applyView(): void {
    const slices = this.state.view === "slices";
    if (slices) {
      this.attachVolumes();
      for (const layer of this.images.keys()) this.applyVolume(layer);
    } else this.detachVolumes();
    this.syncMeshOrder();
    // Slices: wheel moves through slices (onWheel), Ctrl/⌘-wheel and pinch zoom, right-drag pans
    // (NiiVue "pan" mode). 3-D: drag rotates, wheel zooms.
    this.nv.setDragMode(slices ? "pan" : "none");
    // NiiVue's native wheel zooms the 3-D view in on scroll-down but slices on scroll-up. Its documented
    // invertScrollDirection option (wheel only; pinch already agrees) makes scroll-up zoom in everywhere.
    this.nv.opts.invertScrollDirection = !slices;
    const st = slices
      ? { all: SLICE_TYPE.MULTIPLANAR, axial: SLICE_TYPE.AXIAL, coronal: SLICE_TYPE.CORONAL, sagittal: SLICE_TYPE.SAGITTAL }[this.state.plane]
      : SLICE_TYPE.RENDER;
    this.nv.setSliceType(st);
    this.nv.drawScene();
  }

  /** Current zoom of the active view (1 = fitted slice or scene). */
  get zoom(): number {
    return this.state.view === "surfaces" ? this.nv.volScaleMultiplier : this.nv.scene.pan2Dxyzmm[3]!;
  }

  private setZoom(zoom: number): void {
    if (this.state.view === "surfaces") this.nv.setScale(zoom);
    else this.nv.setPan2Dxyzmm(zoomPan2D(this.nv.scene.pan2Dxyzmm, zoom, this.lastMM));
    this.nv.drawScene();
    this.onZoom(this.zoom);
  }

  /** One zoom step in (`+1`) or out (`-1`) in the active view. */
  zoomBy(direction: 1 | -1): void {
    this.setZoom(stepZoom(this.zoom, direction, ZOOM_LIMITS[this.state.view]));
  }

  /** Fit the visible surfaces (3-D) or the whole slice (2-D) to the view, keeping the rotation. */
  fit(): void {
    if (this.state.view === "slices") {
      this.nv.setPan2Dxyzmm([0, 0, 0, 1]);
      this.nv.drawScene();
      this.onZoom(this.zoom);
      return;
    }
    const all: Box[] = [];
    const visible: Box[] = [];
    for (const [sid, id] of this.meshIds) {
      const m = this.nv.meshes[this.nv.getMeshIndexByID(id)];
      if (!m) continue;
      const box: Box = [Array.from(m.extentsMin as number[]), Array.from(m.extentsMax as number[])];
      all.push(box);
      if (this.state.surfaces[sid].visible) visible.push(box);
    }
    if (!all.length) return;
    const scene: Box = [0, 1, 2].reduce<Box>(
      (b, a) => {
        b[0][a] = Math.min(...all.map((x) => x[0][a]!));
        b[1][a] = Math.max(...all.map((x) => x[1][a]!));
        return b;
      },
      [[], []],
    );
    this.setZoom(fitScale(scene, visible));
  }

  /** Default orientation and fitted zoom for the active view. */
  resetView(): void {
    if (this.state.view === "surfaces") this.nv.setRenderAzimuthElevation(...DEFAULT_CAMERA);
    this.fit();
  }

  /**
   * Save a PNG of the viewer: the NiiVue canvas with the contour overlay. With a label (Demo
   * Mode) the label is drawn into the image itself, so a synthetic screenshot stays
   * identifiable after it leaves the page.
   */
  async screenshot(filename: string, label: string | null = null): Promise<void> {
    const blob = await this.snapshot(label);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  /** Render once and return the canvas as a PNG, with an optional label band at top and bottom. */
  async snapshot(label: string | null): Promise<Blob> {
    // Copy in the same task as the draw, as NiiVue's saveScene does (the drawing buffer is not preserved).
    this.nv.drawScene();
    const out = document.createElement("canvas");
    out.width = this.canvas.width;
    out.height = this.canvas.height;
    const ctx = out.getContext("2d");
    if (!ctx) throw new Error("2-D canvas unavailable");
    ctx.drawImage(this.canvas, 0, 0);
    if (this.overlay && this.overlay.width === out.width && this.overlay.height === out.height) ctx.drawImage(this.overlay, 0, 0);
    if (label) stampLabel(ctx, out.width, out.height, label);
    return new Promise((resolve, reject) => out.toBlob((b) => (b ? resolve(b) : reject(new Error("no image"))), "image/png"));
  }

  resize(): void {
    this.nv.resizeListener();
  }

  /** Displayed 2-D tiles with their plane → canvas transforms (device pixels). */
  private tiles(): { tile: ScreenTile & { axCorSag: 0 | 1 | 2 }; rect: [number, number, number, number]; map: [number, number, number, number] }[] {
    if (this.state.view !== "slices" || !this.nv.volumes.length) return [];
    const out = [];
    for (const tile of this.nv.screenSlices as unknown as ScreenTile[]) {
      const t = tileTransform(tile);
      if (t) out.push({ tile: tile as ScreenTile & { axCorSag: 0 | 1 | 2 }, ...t });
    }
    return out;
  }

  /** Triangle-plane crossings for a loaded surface, cached per plane. */
  private segmentsFor(sid: SurfaceId, tile: ScreenTile & { axCorSag: 0 | 1 | 2 }): Float32Array | null {
    const id = this.meshIds.get(sid);
    const mesh = id === undefined ? undefined : this.nv.meshes[this.nv.getMeshIndexByID(id)];
    const pts = mesh?.pts as ArrayLike<number> | undefined;
    const tris = mesh?.tris as ArrayLike<number> | undefined;
    if (!pts || !tris) return null;
    const plane = Array.from(tile.AxyzMxy.slice(0, 5));
    const key = `${sid}|${tile.axCorSag}|${plane.join(",")}`;
    let segments = this.segCache.get(key);
    if (!segments) {
      // A few planes per surface are reused while panning, zooming or moving the other planes.
      if (this.segCache.size >= 48) this.segCache.clear();
      segments = sliceSegments(pts, tris, { axCorSag: tile.axCorSag, AxyzMxy: plane });
      this.segCache.set(key, segments);
    }
    return segments;
  }

  /** Crosshair, then surface contours, on the overlay canvas for every 2-D tile of the last frame. */
  private drawOverlay(): void {
    const overlay = this.overlay;
    const ctx = overlay?.getContext("2d");
    if (!overlay || !ctx) return;
    const { width, height } = this.canvas;
    if (overlay.width !== width || overlay.height !== height) {
      overlay.width = width;
      overlay.height = height;
    } else ctx.clearRect(0, 0, width, height);
    const tiles = this.tiles();
    const multiplanar = this.state.plane === "all";
    const { crosshair, contour } = this.state;
    const shown = this.state.surfacesOnSlices
      ? SURFACES.filter((sid) => this.state.surfaces[sid].visible && this.meshIds.has(sid)).sort(
          (a, b) => Number(a.endsWith("white")) - Number(b.endsWith("white")),
        )
      : [];
    // An overlay with nothing to draw is hidden rather than left as an empty canvas: Chrome
    // can keep presenting a 2-D canvas's previous frame when a redraw leaves it blank.
    overlay.hidden = !tiles.length || (!multiplanar && !shown.length && !(crosshair.visible && crosshair.opacity > 0));
    overlay.dataset.surfaces = tiles.length ? shown.join(" ") : "";
    if (overlay.hidden) return;
    const dpr = this.dpr;
    const mm = this.nv.frac2mm(this.nv.scene.crosshairPos, 0, true);
    const layer = this.layer;
    const translucent = contour.opacity < 1 && !!layer;
    let target = ctx;
    if (translucent && layer) {
      if (layer.width !== width || layer.height !== height) {
        layer.width = width;
        layer.height = height;
      }
      const lctx = layer.getContext("2d");
      if (lctx) {
        lctx.clearRect(0, 0, width, height);
        target = lctx;
      }
    }
    for (const { tile, rect, map } of tiles) {
      const [u, v] = [mm[TILE_AXES[tile.axCorSag][0]]!, mm[TILE_AXES[tile.axCorSag][1]]!];
      if (multiplanar) this.drawTileName(ctx, rect, PLANE_NAMES[tile.axCorSag], dpr);
      if (crosshair.visible && crosshair.opacity > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(...rect);
        ctx.clip();
        if (tile.axCorSag !== 0) {
          // Keep the inferior marker legible even when the crosshair runs
          // through its anchor. NiiVue supplies the glyph and its position.
          const [left, top, width, height] = rect;
          const bottom = Math.min(this.canvas.height, top + height);
          ctx.beginPath();
          ctx.rect(...rect);
          ctx.rect(left + width / 2 - 8 * dpr, bottom - 24 * dpr, 16 * dpr, 24 * dpr);
          ctx.clip("evenodd");
        }
        this.drawCrosshair(ctx, rect, map[1] + map[0] * u, map[3] + map[2] * v, crosshair.opacity, dpr);
        ctx.restore();
      }
      if (!shown.length) continue;
      const paths = shown.map((sid) => {
        const path = new Path2D();
        const segments = this.segmentsFor(sid, tile);
        if (segments) addSegments(path, segments, map);
        return [sid, path] as const;
      });
      target.save();
      target.beginPath();
      target.rect(...rect);
      target.clip();
      target.lineCap = "round";
      target.lineJoin = "round";
      const lineWidth = effectiveLineWidth(contour.width, Math.abs(map[0]) / dpr);
      if (contour.halo) {
        // Halo under every line first, so it never covers a neighbouring contour's colour.
        target.strokeStyle = HALO_COLOR;
        target.lineWidth = (lineWidth + 2 * HALO_PX) * dpr;
        for (const [, path] of paths) target.stroke(path);
      }
      target.lineWidth = lineWidth * dpr;
      for (const [sid, path] of paths) {
        target.strokeStyle = this.state.surfaces[sid].color;
        target.stroke(path);
      }
      target.restore();
    }
    if (target !== ctx && layer) {
      // One composite at the chosen opacity: crossings and halos are not blended twice.
      ctx.save();
      ctx.globalAlpha = contour.opacity;
      ctx.drawImage(layer, 0, 0);
      ctx.restore();
    }
  }

  /** A small plane name in the tile corner (3-Plane only); the tiles are separated by padding, not frames. */
  private drawTileName(ctx: CanvasRenderingContext2D, rect: [number, number, number, number], name: string, dpr: number): void {
    const [left, top] = rect;
    ctx.save();
    ctx.font = `600 ${Math.round(11 * dpr)}px system-ui, sans-serif`;
    ctx.textBaseline = "top";
    ctx.fillStyle = "rgba(230, 230, 230, 0.75)";
    ctx.fillText(name, left + 6 * dpr, top + 5 * dpr);
    ctx.restore();
  }

  /** Thin full-tile crosshair lines with a gap around the centre. */
  private drawCrosshair(ctx: CanvasRenderingContext2D, rect: [number, number, number, number], x: number, y: number, opacity: number, dpr: number): void {
    const [left, top, width, height] = rect;
    const gap = CROSSHAIR_GAP_PX * dpr;
    const line = Math.max(1, Math.round(dpr));
    // Snap to the pixel grid so a one-pixel line stays crisp.
    const px = Math.round(x) + (line % 2) / 2;
    const py = Math.round(y) + (line % 2) / 2;
    ctx.strokeStyle = `rgba(235, 235, 235, ${opacity})`;
    ctx.lineWidth = line;
    ctx.beginPath();
    ctx.moveTo(left, py);
    ctx.lineTo(px - gap, py);
    ctx.moveTo(px + gap, py);
    ctx.lineTo(left + width, py);
    ctx.moveTo(px, top);
    ctx.lineTo(px, py - gap);
    ctx.moveTo(px, py + gap);
    ctx.lineTo(px, top + height);
    ctx.stroke();
  }

  private get dpr(): number {
    const ratio = (this.nv.uiData as { dpr?: number } | undefined)?.dpr;
    return ratio && ratio > 0 ? ratio : window.devicePixelRatio || 1;
  }

  /** The 2-D tile under a client position, if any. */
  private tileAt(clientX: number, clientY: number): (0 | 1 | 2) | null {
    const box = this.canvas.getBoundingClientRect();
    const x = (clientX - box.left) * this.dpr;
    const y = (clientY - box.top) * this.dpr;
    for (const { tile, rect } of this.tiles()) {
      if (x >= rect[0] && x <= rect[0] + rect[2] && y >= rect[1] && y <= rect[1] + rect[3]) return tile.axCorSag;
    }
    return null;
  }

  private trackTile(e: PointerEvent): void {
    const hit = this.tileAt(e.clientX, e.clientY);
    if (hit !== null) this.activeAxCorSag = hit;
  }

  /** Move the crosshair one voxel along a tile's slice normal (+1: right, anterior or superior), keeping in-plane coordinates intact. */
  stepSlice(axCorSag: 0 | 1 | 2, direction: 1 | -1): void {
    const dims = this.nv.volumes[0]?.dimsRAS;
    if (!dims) return;
    this.activeAxCorSag = axCorSag;
    const axis = TILE_AXES[axCorSag][2];
    const n = dims[axis + 1];
    if (!(n && n > 0)) return;
    const pos = this.nv.scene.crosshairPos;
    const curVox = Math.round(pos[axis]! * n - 0.5);
    const nextVox = Math.max(0, Math.min(n - 1, curVox + direction));
    const nextFrac = (nextVox + 0.5) / n;
    const changed = nextFrac !== pos[axis];
    pos[axis] = nextFrac;
    this.nv.createOnLocationChange();
    if (this.nv.opts.is2DSliceShader && axis === 2 && changed) {
      this.nv.updateGLVolume();
      this.nv.refreshDrawing(false);
    }
    this.nv.drawScene();
  }

  /** The plane the keyboard moves: the single displayed plane, else the last one used. */
  private get keyPlane(): 0 | 1 | 2 {
    const single = { axial: 0, coronal: 1, sagittal: 2 } as const;
    return this.state.plane === "all" ? this.activeAxCorSag : single[this.state.plane];
  }

  /**
   * Slice view wheel: scroll moves through slices of the tile under the pointer, one slice per
   * event at most so a trackpad's momentum cannot race ahead; Ctrl/⌘ (and trackpad pinch,
   * which arrives with ctrlKey) zooms about the crosshair. The 3-D view keeps NiiVue's wheel.
   */
  private onWheel(e: WheelEvent): void {
    if (this.state.view !== "slices" || !this.nv.volumes.length) return;
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.canvas.clientHeight : 1;
    const delta = e.deltaY * scale;
    const zoom = e.ctrlKey || e.metaKey;
    const tile = this.tileAt(e.clientX, e.clientY);
    // Block NiiVue's canvas-wide wheel navigation, leaving the page default
    // available when scrolling outside a tile.
    e.stopImmediatePropagation();
    if (!delta || (!zoom && tile === null)) {
      this.wheelRest = 0;
      return;
    }
    e.preventDefault();
    if (zoom) {
      const [min, max] = ZOOM_LIMITS.slices;
      this.setZoom(Math.min(max, Math.max(min, this.zoom * Math.exp(-delta * 0.0025))));
      return;
    }

    if (tile === null) return;
    if (Math.sign(delta) !== Math.sign(this.wheelRest)) this.wheelRest = 0;
    this.wheelRest += delta;
    // A mouse notch (≥ 50 px) is one slice; small trackpad deltas add up to one.
    if (Math.abs(this.wheelRest) < 50 && Math.abs(delta) < 50) return;
    this.stepSlice(tile, this.wheelRest < 0 ? 1 : -1);
    this.wheelRest = 0;
  }

  /** Slice view keys on the focused canvas: ↑/↓ and Page Up/Down move through slices. */
  private onKey(e: KeyboardEvent): void {
    if (this.state.view !== "slices" || !this.nv.volumes.length) return;
    const direction = e.key === "ArrowUp" || e.key === "PageUp" ? 1 : e.key === "ArrowDown" || e.key === "PageDown" ? -1 : 0;
    if (!direction) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.stepSlice(this.keyPlane, direction);
  }

  private valueAt(layer: VolumeLayer, mm: number[]): number | null {
    const img = this.images.get(layer);
    if (!img || !this.nv.volumes.includes(img)) return null;
    if (layer === "seg9") return this.segLabelAt(mm);
    const vox = rasVoxelAt(img, mm);
    if (!vox) return null;
    const value = img.getValue(vox[0], vox[1], vox[2]);
    return Number.isFinite(value) ? value : null;
  }

  private describeLocation(loc: unknown): LocationInfo {
    const point = (loc as { mm?: ArrayLike<number> } | null)?.mm;
    return this.locationAt(point ? [point[0]!, point[1]!, point[2]!] : [0, 0, 0]);
  }

  private locationAt(mm: [number, number, number]): LocationInfo {
    const shown = (layer: VolumeLayer) => this.state.volumes[layer].visible ? this.valueAt(layer, mm) : null;
    const seg = shown("seg9");
    return {
      mm,
      space: this.loadedSpace ?? this.state.space,
      t1: shown("t1"),
      segClass: seg === null ? null : (SEG9_CLASSES[seg] ?? `label ${seg}`),
    };
  }

  currentLocation(): LocationInfo | null {
    if (!this.lastMM || this.state.view !== "slices") return null;
    return this.locationAt(this.lastMM);
  }

  /** WebGL context of the viewer canvas (for loss/restore handling). */
  get glContext(): WebGL2RenderingContext | null {
    return (this.nv.gl as WebGL2RenderingContext | null) ?? null;
  }

  /** Read-only inspection used by automated rendering checks (exposed in development builds only). */
  inspect(): ViewerInspection {
    const volumes = [...this.images.entries()].map(([layer, img]) => ({
      layer,
      dims: ((img.hdr?.dims ?? []) as number[]).slice(1, 4),
      opacity: img.opacity,
      calMin: img.cal_min ?? NaN,
      calMax: img.cal_max ?? NaN,
    }));
    const meshes = [...this.meshIds.entries()].map(([surface, id]) => {
      const m = this.nv.meshes[this.nv.getMeshIndexByID(id)]!;
      return {
        surface,
        visible: m.visible,
        opacity: m.opacity,
        color: Array.from(m.rgba255 as ArrayLike<number>),
        vertices: Math.round((m.pts?.length ?? 0) / 3),
        min: Array.from(m.extentsMin as number[]),
        max: Array.from(m.extentsMax as number[]),
      };
    });
    return {
      space: this.loadedSpace,
      volumes,
      meshes,
      labelAt: (mm) => this.segLabelAt(mm),
      valueAt: (layer, mm) => this.valueAt(layer, mm),
      volumeBounds: (layer) => {
        const img = this.images.get(layer);
        const dims = (img?.hdr?.dims ?? []) as number[];
        if (!img || !img.matRAS || dims.length < 4) return null;
        const lo = [Infinity, Infinity, Infinity];
        const hi = [-Infinity, -Infinity, -Infinity];
        for (const i of [0, dims[1]! - 1]) for (const j of [0, dims[2]! - 1]) for (const k of [0, dims[3]! - 1]) {
          const p = img.vox2mm([i, j, k], img.matRAS);
          for (let a = 0; a < 3; a++) {
            lo[a] = Math.min(lo[a]!, p[a]!);
            hi[a] = Math.max(hi[a]!, p[a]!);
          }
        }
        return [lo, hi];
      },
      vertices: (surface, step) => {
        const id = this.meshIds.get(surface);
        const m = id === undefined ? undefined : this.nv.meshes[this.nv.getMeshIndexByID(id)];
        const pts = (m?.pts ?? []) as ArrayLike<number>;
        const out: number[][] = [];
        for (let i = 0; i + 2 < pts.length; i += 3 * Math.max(1, step)) out.push([pts[i]!, pts[i + 1]!, pts[i + 2]!]);
        return out;
      },
      radiological: this.state.radiological,
      segOutline: this.state.segOutline,
      view: this.state.view,
      plane: this.state.plane,
      sceneVolumes: this.nv.volumes.length,
      meshShaders: Object.fromEntries(
        [...this.meshIds.entries()].map(([sid, id]) => {
          const m = this.nv.meshes[this.nv.getMeshIndexByID(id)];
          return [sid, m ? (this.nv.meshShaderNames(false)[m.meshShaderIndex] ?? "?") : "?"];
        }),
      ),
      meshThicknessOn2D: Number(this.nv.opts.meshThicknessOn2D),
      contour: { ...this.state.contour },
      crosshair: { ...this.state.crosshair },
      dpr: this.dpr,
      tiles: this.tiles().map(({ tile, rect, map }) => ({ axCorSag: tile.axCorSag, rect: [...rect], map: [...map], plane: Array.from(tile.AxyzMxy) })),
      contourSegments: (surface, axCorSag) => {
        const hit = this.tiles().find(({ tile }) => tile.axCorSag === axCorSag);
        const segments = hit ? this.segmentsFor(surface, hit.tile) : null;
        return segments ? Array.from(segments) : null;
      },
      zoom: this.zoom,
      dragMode: String(this.nv.opts.dragMode),
      invertScrollDirection: !!this.nv.opts.invertScrollDirection,
      crosshairMM: this.lastMM ? [...this.lastMM] : null,
      maxTexture3D: this.maxTexture3D,
      glPowerPreference: ((this.nv.gl as WebGL2RenderingContext | null)?.getContextAttributes()?.powerPreference as string | undefined) ?? null,
      skipped: [...this.skipped],
    };
  }

  /** Remove the overlay at once (the WebGL context is released later, by destroy). */
  detachOverlay(): void {
    this.overlay?.remove();
    this.overlay = null;
  }

  cancelPendingLoads(): void {
    this.loadSeq++;
    this.abort.abort();
  }

  destroy(): void {
    this.destroying = true;
    const gl = this.glContext;
    this.cancelPendingLoads();
    this.detachOverlay();
    this.segCache.clear();
    this.cache.clear();
    this.images.clear();
    this.meshIds.clear();
    this.segLabels = null;
    this.layer = null;
    try {
      this.nv.cleanup();
    } catch {
      /* already released */
    }
    try {
      if (gl && !gl.isContextLost()) gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      /* already released */
    }
  }
}
