/**
 * SimCortex InitSurf (simcortex/initsurf/generate.py `_generate_subject`)
 * for one subject in memory: hemisphere separation, WM signed distance and
 * topology correction, the collision-free WM level search, the pial offset
 * grid search, and the ribbon probability map.
 */
import { buildTree, meshesCollide, type CollisionTree } from "./collide";
import { marchingCubesClassic, type Mesh } from "./mc";
import { applyAffine, laplacianSmooth, repairOrientation } from "./mesh";
import { topologyCorrect } from "./tca";
import { binaryDilation, computeSdf, type Dims3 } from "./volume";

export interface InitSurfParams {
  gapSize: number;
  sdfSigma: number;
  topoThreshold: number;
  nSmooth: number;
  wmStartLevel: number;
  wmStep: number;
  wmMinLevel: number;
  wmInset: number;
  pialMinLevel: number;
  pialMaxLevel: number;
  pialGridStep: number;
  pialAbsoluteFloor: number;
}

/** Release configuration (reference configs/initsurf/generate.yaml). */
export const INITSURF_PARAMS: InitSurfParams = {
  gapSize: 1,
  sdfSigma: 0.5,
  topoThreshold: 16.0,
  nSmooth: 1,
  wmStartLevel: -0.2,
  wmStep: -0.08,
  wmMinLevel: -3.0,
  wmInset: 1.0,
  pialMinLevel: 1.8,
  pialMaxLevel: 2.7,
  pialGridStep: 0.1,
  pialAbsoluteFloor: 0.1,
};

export interface InitSurfResult {
  white: { l: Mesh; r: Mesh };
  pial: { l: Mesh; r: Mesh };
  wmLevel: number;
  pialLevel: { l: number; r: number };
  collisions: { wmLR: boolean; pialLWm: boolean; pialRWm: boolean; pialLR: boolean };
  status: "ok" | "partial";
  ribbonProb: Float32Array;
  /** Search trace for logs and validation records. */
  log: string[];
}

export type InitSurfProgress = (step: string, detail?: string) => void;

const f32 = Math.fround;

/** Python round(x, 6) (values here are never exact decimal ties). */
export function levelKey(x: number): number {
  return Number(x.toFixed(6));
}

/** numpy.round (half to even) to an integer. */
function npRound(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

export function makeLevels(start: number, stop: number, step: number): number[] {
  if (step <= 0) throw new Error(`step must be positive. Got ${step}`);
  if (start > stop) return [];
  const n = Math.trunc(npRound((stop - start) / step));
  const out: number[] = [];
  for (let i = 0; i <= n; i++) out.push(levelKey(start + i * step));
  return out.filter((x) => start - 1e-6 <= x && x <= stop + 1e-6);
}

/** separate_hemispheres: zero WM-seed labels where the dilated L and R WM overlap. */
export function separateHemispheres(seg: Uint8Array, dims: Dims3, gap: number): Uint8Array {
  if (gap <= 0) return seg.slice();
  const lh = seg.map((v) => (v === 1 || v === 7 ? 1 : 0));
  const rh = seg.map((v) => (v === 2 || v === 8 ? 1 : 0));
  const dl = binaryDilation(lh, dims, 18, gap);
  const dr = binaryDilation(rh, dims, 18, gap);
  const out = seg.slice();
  for (let i = 0; i < seg.length; i++) if (dl[i] && dr[i] && (seg[i] === 1 || seg[i] === 2 || seg[i] === 7 || seg[i] === 8)) out[i] = 0;
  return out;
}

interface Getter {
  mesh(level: number): Mesh;
  tree(level: number): CollisionTree;
}

/** mesh_from_topo_sdf with the reference's per-level cache. */
function meshGetter(topo: Float32Array, dims: Dims3, affine: ArrayLike<number>, nSmooth: number, onMesh?: (level: number) => void): Getter {
  const neg = Float32Array.from(topo, (v) => -v);
  const meshes = new Map<number, Mesh>();
  const trees = new Map<number, CollisionTree>();
  const mesh = (level: number): Mesh => {
    const key = levelKey(level);
    let m = meshes.get(key);
    if (!m) {
      onMesh?.(key);
      m = marchingCubesClassic(neg, dims, -key);
      for (let i = 0; i < nSmooth; i++) m = laplacianSmooth(m, 1.0);
      const verts = applyAffine(m.verts, affine);
      for (let i = 0; i < verts.length; i++) if (!Number.isFinite(verts[i])) throw new Error(`Non-finite InitSurf vertices at level=${key}`);
      m = repairOrientation({ verts, faces: m.faces }).mesh;
      meshes.set(key, m);
    }
    return m;
  };
  const tree = (level: number): CollisionTree => {
    const key = levelKey(level);
    let t = trees.get(key);
    if (!t) {
      t = buildTree(mesh(key));
      trees.set(key, t);
    }
    return t;
  };
  return { mesh, tree };
}

export function runInitSurf(seg9: Uint8Array, dims: Dims3, affine: ArrayLike<number>, p: InitSurfParams = INITSURF_PARAMS, progress?: InitSurfProgress): InitSurfResult {
  const log: string[] = [];
  const say = (s: string) => {
    log.push(s);
    progress?.("initsurf", s);
  };
  for (let i = 0; i < seg9.length; i++) if (seg9[i] > 8) throw new Error(`seg9 contains invalid label ${seg9[i]}`);

  progress?.("initsurf", "separating hemispheres");
  const clean = separateHemispheres(seg9, dims, p.gapSize);
  const lhMask = clean.map((v) => (v === 1 || v === 7 ? 1 : 0));
  const rhMask = clean.map((v) => (v === 2 || v === 8 ? 1 : 0));
  progress?.("initsurf", "white-matter distance maps");
  const lhRaw = computeSdf(lhMask, dims, p.sdfSigma, true);
  const rhRaw = computeSdf(rhMask, dims, p.sdfSigma, true);
  progress?.("initsurf", "topology correction (white)");
  const lhTopo = topologyCorrect(lhRaw, dims, p.topoThreshold);
  const rhTopo = topologyCorrect(rhRaw, dims, p.topoThreshold);

  // ---- WM: inward search for the first collision-free level, then the inset
  const wl = meshGetter(lhTopo, dims, affine, p.nSmooth, (l) => progress?.("initsurf", `white L level ${l}`));
  const wr = meshGetter(rhTopo, dims, affine, p.nSmooth, (l) => progress?.("initsurf", `white R level ${l}`));
  if (p.wmStep >= 0) throw new Error("WM step must be negative");
  const nSteps = Math.floor((p.wmStartLevel - p.wmMinLevel) / Math.abs(p.wmStep));
  const levels: number[] = [];
  for (let i = 0; i <= nSteps; i++) levels.push(levelKey(p.wmStartLevel + i * p.wmStep));
  const wmLevels = levels.filter((l) => l >= p.wmMinLevel - 1e-6);
  if (!wmLevels.length) throw new Error("[WM] Empty level search grid");
  let firstFree: number | null = null;
  let lastLevel = wmLevels[0]!;
  for (const level of wmLevels) {
    lastLevel = level;
    if (!meshesCollide(wl.tree(level), wr.tree(level))) {
      firstFree = level;
      break;
    }
  }
  let wmLevel: number;
  if (firstFree === null) {
    say(`[WM] no collision-free level in ${p.wmStartLevel}..${p.wmMinLevel}; using the last tried level ${lastLevel}`);
    wmLevel = lastLevel;
  } else {
    wmLevel = firstFree - p.wmInset;
    if (wmLevel < p.wmMinLevel) {
      say(`[WM] inset level ${wmLevel.toFixed(3)} below the minimum; clamped`);
      wmLevel = p.wmMinLevel;
    }
    if (meshesCollide(wl.tree(wmLevel), wr.tree(wmLevel))) {
      say(`[WM] inset level ${wmLevel.toFixed(3)} still collides; using ${firstFree}`);
      wmLevel = firstFree;
    }
    say(`[WM] first collision-free level ${firstFree.toFixed(3)} → final ${wmLevel.toFixed(3)}`);
  }
  const whiteL = wl.mesh(wmLevel);
  const whiteR = wr.mesh(wmLevel);
  const whiteLT = wl.tree(wmLevel);
  const whiteRT = wr.tree(wmLevel);

  // ---- pial: shift the WM field to the chosen level, re-correct topology, offset grid search
  const shift = f32(-wmLevel);
  const lhWm = Float32Array.from(lhTopo, (v) => v + shift);
  const rhWm = Float32Array.from(rhTopo, (v) => v + shift);
  progress?.("initsurf", "topology correction (pial)");
  const lhPT = topologyCorrect(lhWm, dims, p.topoThreshold);
  const rhPT = topologyCorrect(rhWm, dims, p.topoThreshold);
  const pl = meshGetter(lhPT, dims, affine, p.nSmooth, (l) => progress?.("initsurf", `pial L level ${l}`));
  const pr = meshGetter(rhPT, dims, affine, p.nSmooth, (l) => progress?.("initsurf", `pial R level ${l}`));
  const safeL = new Map<number, boolean>();
  const safeR = new Map<number, boolean>();
  const isSafe = (cache: Map<number, boolean>, g: Getter, wm: CollisionTree, lvl: number) => {
    const k = levelKey(lvl);
    let s = cache.get(k);
    if (s === undefined) {
      s = !meshesCollide(g.tree(k), wm);
      cache.set(k, s);
    }
    return s;
  };
  const check = (level: number): "valid" | "wm_collision" | "lr_collision" => {
    const k = levelKey(level);
    const ls = isSafe(safeL, pl, whiteLT, k);
    const rs = isSafe(safeR, pr, whiteRT, k);
    if (!ls || !rs) return "wm_collision";
    return meshesCollide(pl.tree(k), pr.tree(k)) ? "lr_collision" : "valid";
  };
  const primary = makeLevels(p.pialMinLevel, p.pialMaxLevel, p.pialGridStep);
  if (!primary.length) throw new Error("[Pial-offset] Empty primary level grid");
  let best: number | null = null;
  for (const lvl of primary) {
    const k = levelKey(lvl);
    const s = check(k);
    if (s === "valid") {
      best = k;
      continue;
    }
    if (s === "wm_collision") {
      if (best !== null) break;
      continue;
    }
    break; // lr_collision
  }
  let pialL: number;
  if (best !== null) {
    pialL = best;
    say(`[Pial] best symmetric level ${best.toFixed(3)}`);
  } else {
    const fbStart = levelKey(p.pialMinLevel - p.pialGridStep);
    let fallback: number[] = [];
    if (fbStart >= p.pialAbsoluteFloor - 1e-6) {
      const nFb = Math.trunc(npRound((fbStart - p.pialAbsoluteFloor) / p.pialGridStep));
      for (let i = 0; i <= nFb; i++) fallback.push(levelKey(fbStart - i * p.pialGridStep));
      fallback = fallback.filter((v) => p.pialAbsoluteFloor - 1e-6 <= v && v <= fbStart + 1e-6);
    }
    say(`[Pial] no valid pair in ${p.pialMinLevel}..${p.pialMaxLevel}; fallback over ${fallback.length} levels`);
    let found: number | null = null;
    for (const lvl of fallback) {
      if (check(levelKey(lvl)) === "valid") {
        found = levelKey(lvl);
        break;
      }
    }
    if (found === null) throw new Error("[Pial-offset] No collision-free symmetric pial pair found.");
    pialL = found;
    say(`[Pial] fallback level ${found.toFixed(3)}`);
  }
  const pialR = pialL;
  const pialLM = pl.mesh(pialL);
  const pialRM = pr.mesh(pialR);

  const collisions = {
    wmLR: meshesCollide(whiteLT, whiteRT),
    pialLWm: meshesCollide(pl.tree(pialL), whiteLT),
    pialRWm: meshesCollide(pr.tree(pialR), whiteRT),
    pialLR: meshesCollide(pl.tree(pialL), pr.tree(pialR)),
  };

  // ---- ribbon probability
  progress?.("initsurf", "ribbon probability");
  const oL = f32(pialL), oR = f32(pialR);
  const ribbon = new Uint8Array(seg9.length);
  let any = false;
  for (let i = 0; i < ribbon.length; i++) {
    const lp = f32(lhPT[i] - oL), rp = f32(rhPT[i] - oR);
    const r = (lp <= 0 && !(lhWm[i] <= 0)) || (rp <= 0 && !(rhWm[i] <= 0));
    if (r) {
      ribbon[i] = 1;
      any = true;
    }
  }
  let ribbonProb: Float32Array;
  if (!any) {
    say("empty ribbon mask; using the fallback ribbon (zeros)");
    ribbonProb = new Float32Array(ribbon.length);
  } else {
    const sdf = computeSdf(ribbon, dims, p.sdfSigma, false);
    ribbonProb = sdfToProbability(sdf);
  }
  const allFree = !(collisions.wmLR || collisions.pialLWm || collisions.pialRWm || collisions.pialLR);
  return {
    white: { l: whiteL, r: whiteR },
    pial: { l: pialLM, r: pialRM },
    wmLevel,
    pialLevel: { l: pialL, r: pialR },
    collisions,
    status: allFree ? "ok" : "partial",
    ribbonProb,
    log,
  };
}

/**
 * sdf_to_probability: clip(expit(−sdf), 1e−6, 1 − 1e−6). SciPy's float32 expit
 * is 1 / (1 + expf(−x)) in single precision; each step is rounded the same way.
 */
export function sdfToProbability(sdf: Float32Array): Float32Array {
  const lo = f32(1e-6), hi = f32(1 - 1e-6);
  const out = new Float32Array(sdf.length);
  for (let i = 0; i < sdf.length; i++) {
    const p = f32(1 / f32(1 + f32(Math.exp(sdf[i]))));
    out[i] = p < lo ? lo : p > hi ? hi : p;
  }
  return out;
}
