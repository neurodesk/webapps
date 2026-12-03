/**
 * One NiiVue instance showing SimCortex results (ADR 0006), in two views:
 *
 * - "slices": 2-D MRI slices in world space; each surface is drawn as its exact
 *   intersection with the slice plane (NiiVue's built-in "Crosscut" mesh shader);
 *   seg9 with a label LUT, filled or outlined.
 * - "surfaces": a surfaces-only 3-D scene (volumes are detached so zoom and
 *   rotation act on the cortex, not the MRI bounding box).
 *
 * Memory: only the T1w and the four surfaces load with a space; the seg9 and
 * ribbon volumes load the first time they are switched on. In lightweight mode
 * (low-memory / mobile devices) the T1w is not loaded until requested either.
 */

import { MULTIPLANAR_TYPE, NVImage, Niivue, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import type { Hemi, OutputEntry, OutputKey, Surface, SurfaceKey } from "../api/types";
import { SEG9_CLASSES } from "./classes";
import { seg9Colormap } from "./seg9";

export type Space = "MNI152" | "native";
export type ViewMode = "slices" | "surfaces";
export type Plane = "all" | "axial" | "coronal" | "sagittal";
export type VolumeLayer = "t1" | "seg9" | "ribbon";
export type SurfaceId = `${Hemi}_${Surface}`;

export const SURFACES: readonly SurfaceId[] = ["lh_white", "lh_pial", "rh_white", "rh_pial"];

export const DEFAULT_SURFACE_COLORS: Record<SurfaceId, string> = {
  lh_white: "#f5c542",
  rh_white: "#f5c542",
  lh_pial: "#e8587a",
  rh_pial: "#e8587a",
};

export interface ViewerState {
  space: Space;
  view: ViewMode;
  plane: Plane;
  volumes: Record<VolumeLayer, { visible: boolean; opacity: number }>;
  surfaces: Record<SurfaceId, { visible: boolean; color: string }>;
  surfaceOpacity: number;
  surfacesOnSlices: boolean;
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
      seg9: { visible: false, opacity: 0.45 },
      ribbon: { visible: false, opacity: 0.6 },
    },
    surfaces: {
      lh_white: { visible: true, color: DEFAULT_SURFACE_COLORS.lh_white },
      lh_pial: { visible: true, color: DEFAULT_SURFACE_COLORS.lh_pial },
      rh_white: { visible: true, color: DEFAULT_SURFACE_COLORS.rh_white },
      rh_pial: { visible: true, color: DEFAULT_SURFACE_COLORS.rh_pial },
    },
    surfaceOpacity: 1,
    surfacesOnSlices: true,
    radiological: false,
    hiddenClasses: new Set(),
    segOutline: false,
  };
}

/** Which outputs a given space offers, in NiiVue layer order. */
export function layersFor(space: Space): { volumes: [VolumeLayer, OutputKey][]; surfaces: [SurfaceId, SurfaceKey][] } {
  const suffix = space === "MNI152" ? "mni" : "native";
  const volumes: [VolumeLayer, OutputKey][] =
    space === "MNI152"
      ? [
          ["t1", "t1w_mni"],
          ["seg9", "seg9"],
          ["ribbon", "ribbon_prob"],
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
  ribbon: number | null;
}

export function formatLocation(l: LocationInfo): string {
  const f = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(1);
  const parts = [`x ${f(l.mm[0])}  y ${f(l.mm[1])}  z ${f(l.mm[2])} mm (${l.space === "MNI152" ? "MNI152" : "scanner RAS"})`];
  if (l.t1 !== null) parts.push(`T1w ${l.t1.toFixed(0)}`);
  if (l.segClass !== null) parts.push(`segmentation: ${l.segClass}`);
  if (l.ribbon !== null) parts.push(`ribbon p = ${l.ribbon.toFixed(2)}`);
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
  volumes: { layer: VolumeLayer; dims: number[]; opacity: number }[];
  meshes: { surface: SurfaceId; visible: boolean; vertices: number; min: number[]; max: number[] }[];
  labelAt: (mm: number[]) => number | null;
  /** Value of a loaded volume at a world (mm) coordinate, or null. */
  valueAt: (layer: VolumeLayer, mm: number[]) => number | null;
  /** World (mm) bounding box [min, max] of a loaded volume from its 8 voxel corners, or null. */
  volumeBounds: (layer: VolumeLayer) => [number[], number[]] | null;
  /** Every `step`-th vertex (world mm) of a loaded surface, as NiiVue holds it. */
  vertices: (surface: SurfaceId, step: number) => number[][];
  radiological: boolean;
  segOutline: boolean;
  colorbar: boolean;
  view: ViewMode;
  plane: Plane;
  /** Number of volumes attached to the NiiVue scene (0 in the surfaces-only 3-D view). */
  sceneVolumes: number;
  /** NiiVue mesh shader name per loaded surface. */
  meshShaders: Record<string, string>;
  meshThicknessOn2D: number;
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
  private maxTexture3D: number | null = null;
  private skipped: string[] = [];
  private lastMM: [number, number, number] | null = null;
  /** Expected voxel dimensions per space, checked before loading (texture limit). */
  private expectedDims: Partial<Record<Space, number[]>> = { MNI152: [182, 218, 182] };
  state: ViewerState;
  onLocation: (info: LocationInfo) => void = () => undefined;
  onProgress: (text: string | null) => void = () => undefined;
  /** Non-fatal notices (e.g. a volume skipped because it exceeds the device's texture limit). */
  onNotice: (text: string) => void = () => undefined;
  /** Zoom level changed (1 = fitted), from buttons, wheel or pinch. */
  onZoom: (zoom: number) => void = () => undefined;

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
      crosshairColor: [0.2, 0.8, 1, 0.9],
      crosshairWidth: 1,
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
      multiplanarEqualSize: true,
      meshThicknessOn2D: Infinity,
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
    // NiiVue has no 2-D zoom event. Read the result once every listener (including NiiVue's own,
    // which is registered later, at attach) has run: a macrotask, not a microtask.
    const after = () => window.setTimeout(() => this.onZoom(this.zoom), 0);
    canvas.addEventListener("wheel", after, { passive: true });
    canvas.addEventListener("touchend", after, { passive: true });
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
    const gl = this.nv.gl as WebGL2RenderingContext | null;
    this.maxTexture3D = gl ? (gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number) : null;
    this.nv.setRenderAzimuthElevation(110, 15);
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
    const seq = ++this.loadSeq;
    this.state.space = space;
    const meshes = layersFor(space).surfaces.filter(([, k]) => this.has(k));
    this.skipped = [];
    const wanted = this.layersAvailable(space).filter((l) => this.state.volumes[l].visible && this.fitsTexture(space, l));
    const total = wanted.length + meshes.length;
    let done = 0;
    const tick = () => this.onProgress(`Loading results… ${++done}/${total}`);
    this.onProgress(`Loading results… 0/${total}`);

    const meshBufs = await Promise.all(meshes.map(([, k]) => this.buffer(k).then((b) => (tick(), b))));
    const volImgs = await Promise.all(
      wanted.map((l) => this.loadImage(l, space).then((img) => (tick(), [l, img] as const))),
    );
    if (seq !== this.loadSeq) return;

    for (const v of [...this.nv.volumes]) this.nv.removeVolume(v);
    for (const m of [...this.nv.meshes]) this.nv.removeMesh(m);
    this.images.clear();
    this.meshIds.clear();
    for (const layer of ["t1", "seg9", "ribbon"] as const) {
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
          opacity: this.state.surfaceOpacity,
          visible: this.state.surfaces[sid].visible,
        })),
      );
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
      colormap: layer === "ribbon" ? "warm" : "gray",
      opacity: v.visible ? v.opacity : 0,
      ...(layer === "ribbon" ? { cal_min: 0.5, cal_max: 1 } : {}),
    });
  }

  private addImage(layer: VolumeLayer, img: NVImage): void {
    if (layer === "seg9") img.setColormapLabel(seg9Colormap(this.state.hiddenClasses));
    this.images.set(layer, img);
  }

  /** Attach loaded volumes to the NiiVue scene in layer order (T1w at the back). */
  private attachVolumes(): void {
    const order = (["t1", "seg9", "ribbon"] as const).map((l) => this.images.get(l)).filter((i): i is NVImage => !!i);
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
    this.nv.setAtlasOutline(this.state.segOutline ? 1 : 0);
    for (const sid of SURFACES) this.applySurface(sid);
    this.applyView();
    this.nv.updateGLVolume();
  }

  private applyVolume(layer: VolumeLayer): void {
    const img = this.images.get(layer);
    if (!img) return;
    const idx = this.nv.volumes.indexOf(img);
    if (idx < 0) return;
    const v = this.state.volumes[layer];
    const nextOpacity = v.visible ? v.opacity : 0;
    if (img.opacity !== nextOpacity) this.nv.setOpacity(idx, nextOpacity);
    this.updateColorbar();
  }

  /** A colour bar is shown only for the continuous ribbon probability map. */
  private updateColorbar(): void {
    for (const [layer, img] of this.images) img.colorbarVisible = layer === "ribbon";
    const ribbon = this.images.get("ribbon");
    this.nv.opts.isColorbar = this.state.view === "slices" && !!ribbon && this.state.volumes.ribbon.visible && this.nv.volumes.includes(ribbon);
    this.nv.drawScene();
  }

  /** Filled (default) or outlined segmentation classes. */
  setSegOutline(on: boolean): void {
    this.state.segOutline = on;
    this.nv.setAtlasOutline(on ? 1 : 0);
  }

  private applySurface(sid: SurfaceId): void {
    const id = this.meshIds.get(sid);
    if (id === undefined) return;
    const s = this.state.surfaces[sid];
    const idx = this.nv.getMeshIndexByID(id);
    if (idx < 0) return;
    this.nv.setMeshProperty(idx, "visible", s.visible);
    this.nv.setMeshProperty(idx, "rgba255", hexToRgba255(s.color));
    this.nv.setMeshProperty(idx, "opacity", this.state.surfaceOpacity);
  }

  /** Show/hide a volume layer; loads it the first time it is shown. */
  async setVolume(layer: VolumeLayer, patch: Partial<{ visible: boolean; opacity: number }>): Promise<void> {
    const prev = this.state.volumes[layer];
    const nextVisible = patch.visible ?? prev.visible;
    const nextOpacity = patch.opacity ?? prev.opacity;
    const unchanged = prev.visible === nextVisible && prev.opacity === nextOpacity;
    Object.assign(prev, patch);
    const space = this.state.space;
    let loaded = false;
    if (prev.visible && !this.images.has(layer) && this.keyFor(layer, space) && this.fitsTexture(space, layer)) {
      this.onProgress("Loading volume…");
      try {
        const img = await this.loadImage(layer, space);
        if (this.state.space !== space || this.images.has(layer) || this.loadedSpace !== space) return;
        this.addImage(layer, img);
        if (this.state.view === "slices") this.attachVolumes();
        loaded = true;
      } finally {
        this.onProgress(null);
      }
    }
    if (!this.images.has(layer)) return;
    if (unchanged && !loaded) return;
    this.applyVolume(layer);
    this.nv.updateGLVolume();
  }

  setClassVisible(label: number, visible: boolean): void {
    if (visible) this.state.hiddenClasses.delete(label);
    else this.state.hiddenClasses.add(label);
    const seg = this.images.get("seg9");
    if (seg) {
      seg.setColormapLabel(seg9Colormap(this.state.hiddenClasses));
      this.nv.updateGLVolume();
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

  setSurfaceOpacity(opacity: number): void {
    this.state.surfaceOpacity = opacity;
    for (const sid of SURFACES) this.applySurface(sid);
    this.nv.drawScene();
  }

  /** Show or hide the surface contours on the MRI slices. */
  setSurfacesOnSlices(on: boolean): void {
    this.state.surfacesOnSlices = on;
    if (this.state.view === "slices") this.nv.setMeshThicknessOn2D(on ? Infinity : 0);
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
    // Crosscut: NiiVue's built-in shader that draws only where a mesh meets the slice plane.
    for (const id of this.meshIds.values()) this.nv.setMeshShader(id, slices ? "Crosscut" : "Phong");
    this.nv.setMeshThicknessOn2D(slices && this.state.surfacesOnSlices ? Infinity : 0);
    // Slices: wheel/pinch zoom, right-drag pans (NiiVue "pan" mode). 3-D: drag rotates, wheel zooms.
    this.nv.setDragMode(slices ? "pan" : "none");
    // NiiVue's native wheel zooms the 3-D view in on scroll-down but slices on scroll-up. Its documented
    // invertScrollDirection option (wheel only; pinch already agrees) makes scroll-up zoom in everywhere.
    this.nv.opts.invertScrollDirection = !slices;
    const st = slices
      ? { all: SLICE_TYPE.MULTIPLANAR, axial: SLICE_TYPE.AXIAL, coronal: SLICE_TYPE.CORONAL, sagittal: SLICE_TYPE.SAGITTAL }[this.state.plane]
      : SLICE_TYPE.RENDER;
    this.nv.setSliceType(st);
    this.updateColorbar();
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
    if (this.state.view === "surfaces") this.nv.setRenderAzimuthElevation(110, 15);
    this.fit();
  }

  /**
   * Save a PNG of the canvas. With a label (Demo Mode) the label is drawn into the image
   * itself, so a synthetic screenshot stays identifiable after it leaves the page. Without a
   * label this is NiiVue's own saveScene(), unchanged.
   */
  async screenshot(filename: string, label: string | null = null): Promise<void> {
    if (!label) {
      await this.nv.saveScene(filename);
      return;
    }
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
    if (label) stampLabel(ctx, out.width, out.height, label);
    return new Promise((resolve, reject) => out.toBlob((b) => (b ? resolve(b) : reject(new Error("no image"))), "image/png"));
  }

  resize(): void {
    this.nv.resizeListener();
  }

  private valueAt(layer: VolumeLayer, mm: number[]): number | null {
    const img = this.images.get(layer);
    if (!img || this.nv.volumes.indexOf(img) < 0) return null;
    const vox = img.mm2vox(mm);
    const dims = (img.hdr?.dims ?? []) as number[];
    const [x, y, z] = [Math.round(vox[0]!), Math.round(vox[1]!), Math.round(vox[2]!)];
    if (x < 0 || y < 0 || z < 0 || x >= (dims[1] ?? 0) || y >= (dims[2] ?? 0) || z >= (dims[3] ?? 0)) return null;
    return img.getValue(x, y, z);
  }

  private describeLocation(loc: unknown): LocationInfo {
    const l = loc as { mm?: ArrayLike<number>; values?: { name?: string; value?: number }[] } | null;
    const mm: [number, number, number] = l?.mm ? [l.mm[0]!, l.mm[1]!, l.mm[2]!] : [0, 0, 0];
    const byName = new Map((l?.values ?? []).map((v) => [v.name, v.value]));
    const valueOf = (layer: VolumeLayer): number | null => {
      const img = this.images.get(layer);
      if (!img || !this.state.volumes[layer].visible) return null;
      const v = byName.get(img.name);
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    };
    const seg = valueOf("seg9");
    return {
      mm,
      space: this.state.space,
      t1: valueOf("t1"),
      segClass: seg === null ? null : (SEG9_CLASSES[Math.round(seg)] ?? `label ${seg}`),
      ribbon: valueOf("ribbon"),
    };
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
    }));
    const meshes = [...this.meshIds.entries()].map(([surface, id]) => {
      const m = this.nv.meshes[this.nv.getMeshIndexByID(id)]!;
      return {
        surface,
        visible: m.visible,
        vertices: Math.round((m.pts?.length ?? 0) / 3),
        min: Array.from(m.extentsMin as number[]),
        max: Array.from(m.extentsMax as number[]),
      };
    });
    return {
      space: this.loadedSpace,
      volumes,
      meshes,
      labelAt: (mm) => this.valueAt("seg9", mm),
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
      colorbar: !!this.nv.opts.isColorbar,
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
      zoom: this.zoom,
      dragMode: String(this.nv.opts.dragMode),
      invertScrollDirection: !!this.nv.opts.invertScrollDirection,
      crosshairMM: this.lastMM ? [...this.lastMM] : null,
      maxTexture3D: this.maxTexture3D,
      glPowerPreference: ((this.nv.gl as WebGL2RenderingContext | null)?.getContextAttributes()?.powerPreference as string | undefined) ?? null,
      skipped: [...this.skipped],
    };
  }

  destroy(): void {
    this.abort.abort();
    try {
      this.nv.cleanup();
    } catch {
      /* already released */
    }
  }
}
