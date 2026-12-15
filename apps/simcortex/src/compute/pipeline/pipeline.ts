/**
 * The whole SimCortex pipeline in the browser (ADR 0012), same stage contract
 * as the reference `run_pipeline.py single … --space MNI152 --transform-type
 * Affine --export-native`:
 *   preproc → segmentation → initsurf → deform → export.
 * Everything stays in memory; nothing is sent anywhere.
 */
import type { Backend } from "../engine/types";
import { runInitSurf, INITSURF_PARAMS } from "../geometry/initsurf";
import type { Mesh } from "../geometry/mc";
import type { Dims3 } from "../geometry/volume";
import { readVolume, type Mat4, type Volume } from "../io/volume";
import type { WeightSource } from "../nets/layers";
import { SurfDeformNet, SIMCORTEX_DEFORM } from "../nets/surfdeform";
import { SegUnet } from "../nets/unet";
import { affineToMatrix, registerAffine, applyAffine } from "../preproc/affine";
import { resampleLinear, type ItkImage } from "../preproc/itkImage";
import { getMask } from "../preproc/mask";
import { n4BiasFieldCorrection } from "../preproc/n4";
import {
  applyMat4,
  centreCropPad,
  cropStart,
  lpsToRas,
  mat4Inv,
  mat4Mul,
  normalizeMeanStd,
  padReplicateEnd,
  rasAffineOf,
  robustNormalize,
  shiftedVoxelToWorld,
  toShape,
  worldToShiftedVoxel,
} from "./stages";

export type StageName = "preproc" | "segmentation" | "initsurf" | "deform" | "export";
export const STAGES: StageName[] = ["preproc", "segmentation", "initsurf", "deform", "export"];

/**
 * Stage lifecycle, reported by runPipeline:
 *   start → progress* → end.
 * Only "end" means the stage has finished; a progress fraction of 1 does not.
 * `seconds` on "end" is the stage body measured with performance.now() in the
 * context that runs the pipeline (the pipeline worker): it is the
 * authoritative stage duration (also PipelineResult.timings). Fractions are
 * monotonic within a stage.
 */
export type PipelineProgress =
  | { stage: StageName; event: "start" }
  | { stage: StageName; event: "progress"; /** 0..1 within the stage, when known. */ fraction?: number; detail?: string }
  | { stage: StageName; event: "end"; seconds: number; skipped?: boolean };

export interface SurfaceSet {
  lh_white: SurfaceMesh;
  lh_pial: SurfaceMesh;
  rh_white: SurfaceMesh;
  rh_pial: SurfaceMesh;
}

export interface SurfaceMesh {
  verts: Float32Array;
  faces: Int32Array;
}

export interface PipelineResult {
  /** Shape and RAS affine of the MNI152 grid (the template's). */
  mni: { dims: Dims3; affine: Mat4 };
  t1Mni: Float32Array;
  seg9: Uint8Array;
  ribbonProb: Float32Array;
  surfaces: { mni: SurfaceSet; native: SurfaceSet };
  /** Surface point transforms (RAS mm, 4×4 row-major). */
  transforms: { mniToNative: Float64Array; nativeToMni: Float64Array };
  /** "full", or "initial" when the deformation stage was skipped (reduced mode). */
  surfaceKind: "deformed" | "initial";
  initsurf: { wmLevel: number; pialLevel: number; status: "ok" | "partial"; collisions: Record<string, boolean> };
  timings: Partial<Record<StageName, number>>;
}

export interface PipelineInputs {
  input: ArrayBuffer | Uint8Array;
  template: ArrayBuffer | Uint8Array;
  segWeights: WeightSource;
  deformWeights: WeightSource | null;
  backend: Backend;
  skipDeform?: boolean;
  progress?: (p: PipelineProgress) => void;
  signal?: AbortSignal;
  /** Allow `runPipeline` to clear `input` and `template` references on this object right after decoding. */
  releaseInputs?: boolean;
  /** Test-only injection points (never set by the application). */
  testHooks?: { segment?: (t1Mni: Float32Array, dims: Dims3) => Uint8Array; deformShape?: Dims3; initsurf?: Partial<typeof INITSURF_PARAMS> };
}

/** SurfDeform inshape of the release configuration. */
export const DEFORM_INSHAPE: Dims3 = [184, 224, 184];

function toItk(v: Volume): ItkImage {
  return { ...v.itk, data: v.data };
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("cancelled", "AbortError");
}

export async function runPipeline(p: PipelineInputs): Promise<PipelineResult> {
  const timings: PipelineResult["timings"] = {};
  const reached: Partial<Record<StageName, number>> = {};
  // Fractions never go backwards within a stage; a detail-only report keeps the fraction.
  const report = (stage: StageName, fraction?: number, detail?: string) => {
    const f = fraction === undefined ? undefined : Math.max(reached[stage] ?? 0, Math.min(1, Math.max(0, fraction)));
    if (f !== undefined) reached[stage] = f;
    p.progress?.({ stage, event: "progress", fraction: f, detail });
  };
  const time = async <T>(stage: StageName, fn: () => Promise<T> | T): Promise<T> => {
    checkAbort(p.signal);
    p.progress?.({ stage, event: "start" });
    const t0 = performance.now();
    const r = await fn();
    timings[stage] = (performance.now() - t0) / 1000;
    p.progress?.({ stage, event: "end", seconds: timings[stage]! });
    return r;
  };

  // ---------------------------------------------------------------- 1. preprocessing
  const pre = await time("preproc", async () => {
    const moving = await readVolume(p.input);
    if (p.releaseInputs) p.input = new Uint8Array(0);
    const fixedVol = await readVolume(p.template);
    if (p.releaseInputs) p.template = new Uint8Array(0);
    report("preproc", 0.05, "brain mask");
    let mask: Uint8Array | null = getMask(moving.data, moving.dims);
    report("preproc", 0.1, "bias-field correction (N4)");
    n4BiasFieldCorrection(
      moving.data,
      moving.dims,
      moving.itk.spacing,
      mask,
      undefined,
      (level, it) => report("preproc", 0.1 + 0.3 * ((level * 50 + it) / 200), `N4 level ${level + 1}/4`),
      { inPlace: true, computeBias: false },
    );
    mask = null;
    const movingItk: ItkImage = { ...moving.itk, data: moving.data };
    const fixed = toItk(fixedVol);
    report("preproc", 0.4, "affine registration to MNI152");
    const reg = registerAffine(fixed, movingItk, undefined, (q) => report("preproc", 0.4 + 0.12 * q.level + Math.min(0.1, q.iteration / 2000), `registration level ${q.level + 1}/4, iteration ${q.iteration + 1}`));
    report("preproc", 0.95, "resampling to MNI152");
    const t1 = resampleLinear(movingItk, fixed, (x, o) => applyAffine(reg.transform, x[0], x[1], x[2], o));
    const mniToNativeLps = affineToMatrix(reg.transform);
    const mniToNativeItk = lpsToRas(mniToNativeLps);
    // Map registration's ITK frame into the input file's primary RAS frame (sform when set, else qform)
    // so exported native surfaces align with the native MRI in NiiVue and nibabel even when qform != sform.
    const itkToNative = mat4Mul(moving.affine, mat4Inv(rasAffineOf(moving.itk)));
    const mniToNative = mat4Mul(itkToNative, mniToNativeItk);
    return { t1, dims: fixed.size as Dims3, affine: rasAffineOf(fixed), mniToNative, nativeToMni: mat4Inv(mniToNative) };
  });

  // ---------------------------------------------------------------- 2. segmentation
  const seg9 = await time("segmentation", async () => {
    if (p.testHooks?.segment) return p.testHooks.segment(pre.t1, pre.dims);
    const norm = robustNormalize(pre.t1);
    const padded = padReplicateEnd(norm, pre.dims, 16);
    const input = await p.backend.upload(padded.data, { c: 1, d: padded.dims[0], h: padded.dims[1], w: padded.dims[2] });
    const net = new SegUnet(p.backend, p.segWeights);
    try {
      const labels = await net.labels(input, (step, done, total) => report("segmentation", done / total, step));
      return cropStart(labels, padded.dims, pre.dims);
    } finally {
      p.backend.release(input);
      net.dispose();
    }
  });

  // ---------------------------------------------------------------- 3. initial surfaces
  const init = await time("initsurf", () => runInitSurf(seg9, pre.dims, pre.affine, { ...INITSURF_PARAMS, ...p.testHooks?.initsurf }, (_s, d) => report("initsurf", undefined, d)));

  const order = ["lh_pial", "lh_white", "rh_pial", "rh_white"] as const;
  const initMeshes: Record<(typeof order)[number], Mesh> = { lh_pial: init.pial.l, lh_white: init.white.l, rh_pial: init.pial.r, rh_white: init.white.r };

  // ---------------------------------------------------------------- 4. deformation
  let mniSurf: SurfaceSet;
  let kind: PipelineResult["surfaceKind"] = "deformed";
  if (p.skipDeform || !p.deformWeights) {
    kind = "initial";
    timings.deform = 0;
    p.progress?.({ stage: "deform", event: "start" });
    report("deform", undefined, "skipped (reduced mode: initial surfaces)");
    p.progress?.({ stage: "deform", event: "end", seconds: 0, skipped: true });
    mniSurf = Object.fromEntries(order.map((k) => [k, { verts: Float32Array.from(initMeshes[k].verts, Math.fround), faces: initMeshes[k].faces }])) as unknown as SurfaceSet;
  } else {
    const deformWeights = p.deformWeights;
    const DEFORM_SHAPE = p.testHooks?.deformShape ?? DEFORM_INSHAPE;
    mniSurf = await time("deform", async () => {
      const mri = toShape(normalizeMeanStd(pre.t1), pre.dims, DEFORM_SHAPE, "replicate");
      // nan_to_num + clip to [0, 1] (prob_clip_min 0, gamma 1: no further change)
      const clipped = init.ribbonProb.map((v) => (Number.isNaN(v) ? 0 : v === Infinity ? 1 : Math.min(Math.max(v, 0), 1)));
      const prob = toShape(clipped, pre.dims, DEFORM_SHAPE, "zeros");
      const n = DEFORM_SHAPE[0] * DEFORM_SHAPE[1] * DEFORM_SHAPE[2];
      const stacked = new Float32Array(2 * n);
      stacked.set(mri, 0);
      stacked.set(prob, n);
      const { cropBefore, padBefore } = centreCropPad(pre.dims, DEFORM_SHAPE);
      const shift = padBefore.map((v, d) => v - cropBefore[d]) as Dims3;
      const counts = order.map((k) => initMeshes[k].verts.length);
      const all = new Float32Array(counts.reduce((a, b) => a + b, 0));
      let off = 0;
      for (const k of order) {
        all.set(worldToShiftedVoxel(initMeshes[k].verts, pre.affine, shift), off);
        off += initMeshes[k].verts.length;
      }
      const vol = await p.backend.upload(stacked, { c: 2, d: DEFORM_SHAPE[0], h: DEFORM_SHAPE[1], w: DEFORM_SHAPE[2] });
      const net = new SurfDeformNet(p.backend, deformWeights, SIMCORTEX_DEFORM);
      try {
        const moved = await net.deform(vol, all, (step, done, total) => report("deform", done / total, step));
        const out: Partial<SurfaceSet> = {};
        off = 0;
        order.forEach((k, i) => {
          out[k] = { verts: shiftedVoxelToWorld(moved.subarray(off, off + counts[i]), pre.affine, shift), faces: initMeshes[k].faces };
          off += counts[i];
        });
        for (const k of order) if (!out[k]!.verts.every(Number.isFinite)) throw new Error(`Non-finite predicted vertices for ${k}`);
        return out as SurfaceSet;
      } finally {
        p.backend.release(vol);
        net.dispose();
      }
    });
  }

  // ---------------------------------------------------------------- 5. native-space export
  const nativeSurf = await time("export", () => {
    const out: Partial<SurfaceSet> = {};
    for (const k of order) {
      const v = applyMat4(pre.mniToNative, mniSurf[k].verts);
      if (!v.every(Number.isFinite)) throw new Error(`Non-finite vertices after transform: ${k}`);
      out[k] = { verts: Float32Array.from(v), faces: mniSurf[k].faces };
    }
    return out as SurfaceSet;
  });

  return {
    mni: { dims: pre.dims, affine: pre.affine },
    t1Mni: pre.t1,
    seg9,
    ribbonProb: init.ribbonProb,
    surfaces: { mni: mniSurf, native: nativeSurf },
    transforms: { mniToNative: pre.mniToNative, nativeToMni: pre.nativeToMni },
    surfaceKind: kind,
    initsurf: { wmLevel: init.wmLevel, pialLevel: init.pialLevel.l, status: init.status, collisions: init.collisions },
    timings,
  };
}
