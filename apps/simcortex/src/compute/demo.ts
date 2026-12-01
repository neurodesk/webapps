/**
 * Offline demo (no weights, no template): the real preprocessing and InitSurf
 * code run on a synthetic head phantom registered to a synthetic "template";
 * segmentation is an intensity rule and the deformation is skipped. Results
 * are labelled synthetic everywhere. Nothing here is MRI-derived.
 */
import type { Dims3 } from "./geometry/volume";
import { writeNifti } from "./io/write";
import { headPhantom } from "./testing/phantom";

export const DEMO_TEMPLATE_DIMS: Dims3 = [96, 112, 96];
/** LAS like the MNI152 grid: x decreases with the first voxel index. */
const DEMO_TEMPLATE_AFFINE = new Float64Array([-2, 0, 0, 96, 0, 2, 0, -132, 0, 0, 2, -78, 0, 0, 0, 1]);

export function demoInputs(): { input: Uint8Array; template: Uint8Array } {
  const t = DEMO_TEMPLATE_DIMS;
  const template = writeNifti(headPhantom(t, { seed: 11 }), t, DEMO_TEMPLATE_AFFINE, "SimCortex synthetic demo template");
  const m: Dims3 = [92, 108, 100];
  const th = (6 * Math.PI) / 180;
  const input = writeNifti(
    headPhantom(m, { seed: 12, bias: true, shift: [2, -3, 1.5] }),
    m,
    new Float64Array([-2.05, 0, 0, 98, 0, 1.96 * Math.cos(th), -1.96 * Math.sin(th), -126, 0, 1.96 * Math.sin(th), 1.96 * Math.cos(th), -84, 0, 0, 0, 1]),
    "SimCortex synthetic demo phantom",
  );
  return { input, template };
}

/**
 * Intensity-rule "segmentation" of the registered phantom (labels 1/2 WM,
 * 3/4 GM for left/right). The hemisphere comes from the RAS x coordinate,
 * not the voxel index (the grid is LAS). A 2-voxel midline gap stays unlabelled.
 */
export function demoSegment(t1: Float32Array, d: Dims3): Uint8Array {
  let mx = 0;
  for (const v of t1) mx = Math.max(mx, v);
  const seg = new Uint8Array(t1.length);
  for (let i = 0; i < d[0]; i++) {
    const x = DEMO_TEMPLATE_AFFINE[0]! * i + DEMO_TEMPLATE_AFFINE[3]!;
    const left = x < -1, right = x > 3;
    for (let j = 0; j < d[1]; j++)
      for (let k = 0; k < d[2]; k++) {
        const p = (i * d[1] + j) * d[2] + k;
        const v = t1[p] / mx;
        if (v > 0.75) seg[p] = left ? 1 : right ? 2 : 0;
        else if (v > 0.5) seg[p] = left ? 3 : right ? 4 : 0;
      }
  }
  return seg;
}
