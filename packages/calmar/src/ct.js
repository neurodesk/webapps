// Hounsfield-unit helpers for the CT route. Pure functions: no DOM, no ONNX.
//
// CT differs from MRI in one useful way: intensities are physical. Air is
// about -1000 HU, cerebrospinal fluid 0 to 15, brain 20 to 45, fresh blood 50
// to 90 and skull several hundred and more. The models CALMaR already runs
// (SynthStrip, SynthMorph) normalise by percentiles of the whole volume, so
// on raw CT the skull and the air set the scale and brain contrast collapses
// into a few percent of it. These helpers first check that a volume really is
// in Hounsfield units, then cut it to a soft-tissue window for the models and
// use the units again to take skull and air out of a brain mask.
import { connectedComponents3D } from './volume-utils.js';
import { fillHoles } from './seals.js';

/** Soft-tissue window given to the models, in HU. */
export const CT_MODEL_WINDOW = Object.freeze({ lo: 0, hi: 100 });
/** Display window for reading brain parenchyma (level 40, width 80), in HU. */
export const CT_DISPLAY_WINDOW = Object.freeze({ lo: 0, hi: 80 });
/** A brain mask keeps voxels inside this range before holes are refilled, in HU. */
export const CT_BRAIN_RANGE = Object.freeze({ lo: -30, hi: 100 });

// Per the NIfTI-1 specification, scl_slope === 0 means no scaling is applied
// (ignore both scl_slope and scl_inter), matching decodeVolume and NiftiUtils.
function resolveScaling(slope, intercept) {
  const hasScaling = Number.isFinite(slope) && slope !== 0;
  const scale = hasScaling ? slope : 1;
  const shift = hasScaling && Number.isFinite(intercept) ? intercept : 0;
  return { scale, shift, needsScale: scale !== 1 || shift !== 0 };
}

/**
 * Does this volume hold Hounsfield units?
 *
 * A head CT in HU has soft tissue between -20 and 100 and dense bone above
 * 300. Air (below -900) is present unless the scan was skull-stripped or
 * cropped. Some converters drop the DICOM rescale intercept and store
 * HU + 1024 (air at 0, brain near 1060); that case is reported with
 * `offset: 1024` so the caller can ask for a corrected file or subtract it
 * knowingly. Anything else is `unknown`: never window it as CT.
 *
 * Fractions are of a regular sample of voxels.
 */
export function hounsfieldEvidence(data, { maxSamples = 200000, slope = 1, intercept = 0 } = {}) {
  const { scale, shift, needsScale } = resolveScaling(slope, intercept);
  const step = Math.max(1, Math.floor(data.length / maxSamples));
  const count = (offset) => {
    let n = 0, air = 0, soft = 0, bone = 0, wild = 0, min = Infinity, max = -Infinity;
    for (let i = 0; i < data.length; i += step) {
      const raw = data[i];
      const v = (needsScale ? raw * scale + shift : raw) - offset;
      n++;
      if (v < min) min = v;
      if (v > max) max = v;
      if (v < -4096 || v > 32767) wild++;
      if (v <= -900) air++;
      else if (v >= -20 && v <= 100) soft++;
      else if (v >= 300) bone++;
    }
    return { air: air / n, softTissue: soft / n, bone: bone / n, outOfScale: wild / n, min, max };
  };
  // No tissue lies outside -4096 to 32767, but real scans carry a few such
  // voxels (padding codes, reconstruction artefacts at the couch): one stray
  // value in a thousand does not make a CT something else.
  const plausible = (f) => f.softTissue >= 0.05 && f.outOfScale <= 0.001
    && (f.bone >= 0.002 || f.air >= 0.02) && f.max >= 100;
  const direct = count(0);
  // Unshifted HU reach below zero (air, fat, noise around CSF). A scan that
  // never does is either skull-stripped or not in HU, and its values alone
  // cannot tell which.
  if (plausible(direct) && direct.min < -20) return { kind: 'hounsfield', offset: 0, ...direct };
  const shifted = count(1024);
  if (direct.min >= 0 && plausible(shifted) && shifted.air >= 0.02) {
    return { kind: 'offset-1024', offset: 1024, ...shifted };
  }
  return { kind: 'unknown', offset: 0, ...direct };
}

/**
 * The volume as Hounsfield units, or an error when it is not a CT.
 *
 * A volume stored as HU + 1024 is corrected and reported in `evidence`; one
 * whose values do not look like a head CT is refused, because windowing an MRI
 * as if it were CT would hand the models a flat image.
 */
export function toHounsfield(data) {
  const evidence = hounsfieldEvidence(data);
  if (evidence.kind === 'unknown') {
    throw new Error('This image is not in Hounsfield units, so it cannot be read as CT.');
  }
  const hu = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) hu[i] = data[i] - evidence.offset;
  return { hu, evidence };
}

/**
 * A head CT for an input that takes any structural image, or null.
 *
 * `toHounsfield` trusts the caller's word that the file is a CT. Here nobody
 * said so, and an MRI windowed as CT is a flat image, so only the unambiguous
 * case is taken: values already in Hounsfield units, with both air around the
 * head and bone in it. A CT stored as HU + 1024 is not taken (an MRI whose
 * tissue happens to sit near 1060 looks the same); `evidence.kind` tells the
 * caller, who can say so.
 *
 * Returns the volume cut to the model window and, per voxel, whether the
 * density can be brain (`CT_BRAIN_RANGE`), which is what trimming a brain
 * mask needs once the original values are gone.
 */
export function readHeadCt(data, { slope = 1, intercept = 0 } = {}) {
  const { scale, shift, needsScale } = resolveScaling(slope, intercept);
  const evidence = hounsfieldEvidence(data, { slope, intercept });
  if (evidence.kind !== 'hounsfield' || evidence.air < 0.02 || evidence.bone < 0.002) {
    return { ct: false, evidence };
  }
  const n = data.length;
  const windowed = new Float32Array(n);
  const brainRange = new Uint8Array(n);
  const { lo, hi } = CT_MODEL_WINDOW;
  const { lo: brainLo, hi: brainHi } = CT_BRAIN_RANGE;
  for (let i = 0; i < n; i++) {
    const v = needsScale ? data[i] * scale + shift : data[i];
    windowed[i] = v < lo ? lo : v > hi ? hi : v;
    brainRange[i] = v >= brainLo && v <= brainHi ? 1 : 0;
  }
  return { ct: true, evidence, windowed, brainRange };
}

/** A copy of `hu` clipped to [lo, hi]. The default is the window the models see. */
export function windowHounsfield(hu, { lo = CT_MODEL_WINDOW.lo, hi = CT_MODEL_WINDOW.hi } = {}) {
  if (!(hi > lo)) throw new Error('The window needs hi above lo.');
  const out = new Float32Array(hu.length);
  for (let i = 0; i < hu.length; i++) {
    const v = hu[i];
    out[i] = v < lo ? lo : v > hi ? hi : v;
  }
  return out;
}

/**
 * Take skull, air and fat out of a brain mask using the Hounsfield units.
 *
 * SynthStrip run on a head CT includes inner skull and sometimes sinus. Bone
 * and air are unambiguous in HU, so voxels outside [lo, hi] are dropped, the
 * largest connected piece is kept, and enclosed holes are filled again: a
 * calcified pineal gland or choroid plexus, or a dense clot, lies inside the
 * brain and comes back, while skull at the surface does not.
 *
 * Returns the trimmed mask and how many voxels it removed.
 */
export function trimBrainMaskByHounsfield(mask, hu, dims, { lo = CT_BRAIN_RANGE.lo, hi = CT_BRAIN_RANGE.hi } = {}) {
  if (hu.length !== mask.length) throw new Error('The mask and the CT must be on the same grid.');
  const inRange = new Uint8Array(hu.length);
  for (let i = 0; i < hu.length; i++) inRange[i] = hu[i] >= lo && hu[i] <= hi ? 1 : 0;
  return trimBrainMaskByRange(mask, inRange, dims);
}

/**
 * The same trim from a per-voxel answer to "can this density be brain?"
 * (non-zero = yes), for callers that kept that answer and not the Hounsfield
 * values, as `readHeadCt` gives it.
 */
export function trimBrainMaskByRange(mask, inRange, dims) {
  const n = dims[0] * dims[1] * dims[2];
  if (mask.length !== n || inRange.length !== n) throw new Error('The mask and the CT must be on the same grid.');
  const kept = new Uint8Array(n);
  let before = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    before++;
    if (inRange[i]) kept[i] = 1;
  }
  const { labels, numComponents } = connectedComponents3D(kept, dims);
  let largest = 0;
  if (numComponents > 0) {
    const sizes = new Int32Array(numComponents + 1);
    for (let i = 0; i < n; i++) if (labels[i]) sizes[labels[i]]++;
    for (let label = 1; label <= numComponents; label++) if (sizes[label] > sizes[largest]) largest = label;
  }
  const piece = new Uint8Array(n);
  if (largest) for (let i = 0; i < n; i++) if (labels[i] === largest) piece[i] = 1;
  // Refill only what the original mask covered, so the mask never grows.
  const filled = largest ? fillHoles(piece, dims) : piece;
  let after = 0;
  for (let i = 0; i < n; i++) {
    filled[i] = filled[i] && mask[i] ? 1 : 0;
    after += filled[i];
  }
  return { mask: filled, before, after, removed: before - after };
}

/**
 * What a CT lesion model is given: the windowed image inside the brain mask
 * and the bottom of the window everywhere else. Skull, scalp, the couch and
 * the head holder carry no stroke signal and differ between scanners, so they
 * are removed before the volume is normalised.
 */
export function ctModelInput(windowed, brainMask, { lo = CT_MODEL_WINDOW.lo } = {}) {
  if (windowed.length !== brainMask.length) throw new Error('The CT and the brain mask must be on the same grid.');
  const out = new Float32Array(windowed.length);
  for (let i = 0; i < windowed.length; i++) out[i] = brainMask[i] ? windowed[i] : lo;
  return out;
}
