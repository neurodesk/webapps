// @vitest-environment node
/** Opt-in full-size preprocessing timing (SIMCORTEX_BENCH=1): 256³ synthetic input → 182×218×182 synthetic template. */
import { describe, it } from "vitest";
import { headPhantom } from "../testing/phantom";
import { getMask } from "./mask";
import { n4BiasFieldCorrection } from "./n4";
import { registerAffine } from "./affine";
import { resampleLinear, type ItkImage } from "./itkImage";
import { applyAffine } from "./affine";
describe.skipIf(!process.env.SIMCORTEX_BENCH)("benchmark", () => it("full-size preprocessing timing", () => {
  const mv = headPhantom([256, 256, 256], { seed: 5, bias: true, shift: [3, -4, 2] });
  const fx = headPhantom([182, 218, 182], { seed: 6 });
  const moving: ItkImage = { size: [256, 256, 256], spacing: [1, 1, 1], origin: [128, 128, -128], direction: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), data: mv };
  const fixed: ItkImage = { size: [182, 218, 182], spacing: [1, 1, 1], origin: [90, 126, -72], direction: new Float64Array([-1, 0, 0, 0, -1, 0, 0, 0, 1]), data: fx };
  let t = performance.now();
  const mask = getMask(mv, [256, 256, 256]);
  const tMask = performance.now() - t;
  t = performance.now();
  const n4 = n4BiasFieldCorrection(mv, [256, 256, 256], [1, 1, 1], mask);
  const tN4 = performance.now() - t;
  t = performance.now();
  const reg = registerAffine(fixed, { ...moving, data: n4.corrected });
  const tReg = performance.now() - t;
  t = performance.now();
  resampleLinear({ ...moving, data: n4.corrected }, fixed, (p, o) => applyAffine(reg.transform, p[0], p[1], p[2], o));
  const tRes = performance.now() - t;
  console.info(`[preproc full] mask ${(tMask / 1000).toFixed(1)} s, N4 ${(tN4 / 1000).toFixed(1)} s, registration ${(tReg / 1000).toFixed(1)} s (${JSON.stringify(reg.levels)}), resample ${(tRes / 1000).toFixed(1)} s`);
}, 3600_000));
