// Static and dynamic B0 ShimSequencer, ROI metrics, and Shimming Toolbox export formatters.
// Ported from Shimming Toolbox (v1.5.0, GPL-3.0-only):
//   - shimmingtoolbox/shim/sequencer.py (ShimSequencer)
//   - shimmingtoolbox/shim/shim_utils.py (calculate_metric_within_mask)
//   - shimmingtoolbox/cli/b0shim.py (_save_to_text_file)

import {
  computeSphericalHarmonicsBasis,
  getChannelMetadata,
  parseBoundPair,
  parseCoefSumMax,
  resolveScannerBounds,
} from "./spherical-harmonics.js";
import {
  defineSlices,
  extendVolumeToKernelSize,
  generateMeshgrid,
  gridsMatch,
  invertAffine4x4,
  multiplyAffine4x4,
  resampleMaskForSlices,
  resampleVolume,
} from "./shim-geometry.js";
import {
  optimizeShimGroup,
  projectFeasibleZero,
  verifyConstrainedSolution,
} from "./optimizers.js";

export const RAD_PER_SEC_TO_HZ = 1 / (2 * Math.PI);
export const MAX_CUSTOM_COIL_CHANNELS = 128;
export const MAX_COIL_MAP_ELEMENTS = 64 * 1024 * 1024; // 512 MiB Float64 aggregate channel-map budget

function sanitizeExportText(value, fallback = "unit") {
  const s = String(value ?? "").trim();
  if (!s) return fallback;
  // Reject control chars / tabs / newlines that could corrupt TSV/TXT exports
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Invalid control character in metadata text: ${JSON.stringify(s)}.`);
    }
  }
  return s;
}

function escapeTsvCell(value) {
  const s = String(value ?? "").replace(/[\t\r\n]+/g, " ");
  if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) {
    return `'${s}`;
  }
  return s;
}

export function computeFieldMetrics(field, mask) {
  let wSum = 0;
  let wMeanAcc = 0;
  let wSqAcc = 0;
  let wAbsAcc = 0;
  const vals = [];
  const absVals = [];

  for (let i = 0; i < field.length; i += 1) {
    const w = mask[i];
    const v = field[i];
    if (w > 0 && Number.isFinite(v)) {
      wSum += w;
      wMeanAcc += w * v;
      wSqAcc += w * v * v;
      const av = Math.abs(v);
      wAbsAcc += w * av;
      vals.push(v);
      absVals.push(av);
    }
  }

  const count = vals.length;
  if (count === 0 || wSum === 0) {
    return {
      voxels: 0,
      mean: null,
      std: null,
      rmse: null,
      mae: null,
      p5: null,
      p50: null,
      p95: null,
      p95Abs: null,
      p5_p95Span: null,
      maxAbs: null,
    };
  }

  const mean = wMeanAcc / wSum;
  let wVarAcc = 0;
  for (let i = 0; i < field.length; i += 1) {
    const w = mask[i];
    const v = field[i];
    if (w > 0 && Number.isFinite(v)) {
      const d = v - mean;
      wVarAcc += w * d * d;
    }
  }
  const std = Math.sqrt(wVarAcc / wSum);
  const rmse = Math.sqrt(wSqAcc / wSum);
  const mae = wAbsAcc / wSum;

  vals.sort((a, b) => a - b);
  absVals.sort((a, b) => a - b);
  const quantile = (sorted, pct) => {
    const rank = (pct / 100) * (sorted.length - 1);
    const lo = Math.floor(rank);
    const hi = Math.ceil(rank);
    return lo === hi ? sorted[lo] : sorted[lo] + (rank - lo) * (sorted[hi] - sorted[lo]);
  };
  const p5 = quantile(vals, 5);
  const p50 = quantile(vals, 50);
  const p95 = quantile(vals, 95);
  const p95Abs = quantile(absVals, 95);
  const maxAbs = absVals[absVals.length - 1];

  return {
    voxels: count,
    mean,
    std,
    rmse,
    mae,
    p5,
    p50,
    p95,
    p95Abs,
    p5_p95Span: p95 - p5,
    maxAbs,
  };
}

export function buildDefaultShimMask(fieldmapHz, referenceVolume = null, thresholdFraction = 0.1) {
  const n = fieldmapHz.length;
  const mask = new Uint8Array(n);
  if (referenceVolume && referenceVolume.length === n) {
    const finite = [];
    for (let i = 0; i < n; i += 1) {
      const v = referenceVolume[i];
      if (Number.isFinite(v) && v > 0 && Number.isFinite(fieldmapHz[i])) finite.push(v);
    }
    if (finite.length > 0) {
      finite.sort((a, b) => a - b);
      const rank = 0.99 * (finite.length - 1);
      const lo = Math.floor(rank);
      const hi = Math.ceil(rank);
      const p99 = lo === hi ? finite[lo] : finite[lo] + (rank - lo) * (finite[hi] - finite[lo]);
      const thresh = thresholdFraction * p99;
      let count = 0;
      for (let i = 0; i < n; i += 1) {
        if (Number.isFinite(referenceVolume[i]) && referenceVolume[i] > thresh && Number.isFinite(fieldmapHz[i])) {
          mask[i] = 1;
          count += 1;
        }
      }
      if (count > 0) return { mask, source: "auto_magnitude", threshold: thresh, p99, count };
    }
  }

  let count = 0;
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(fieldmapHz[i]) && fieldmapHz[i] !== 0) {
      mask[i] = 1;
      count += 1;
    }
  }
  return { mask, source: "auto_nonzero_fmap", threshold: 0, p99: null, count };
}

/**
 * Strictly parse custom coil constraints JSON matching Shimming Toolbox's custom_coil_constraints format,
 * including coefs_used bound shifting and strict schema/feasibility checks.
 */
export function parseCustomCoilConstraints(jsonObj, nChannels) {
  if (jsonObj == null) {
    return {
      name: "Custom_Coil",
      bounds: Array.from({ length: nChannels }, () => [-Infinity, Infinity]),
      coefSumMax: Infinity,
      units: "A",
      coefsUsed: null,
    };
  }
  if (typeof jsonObj !== "object" || Array.isArray(jsonObj)) {
    throw new Error("Custom coil constraints JSON must be an object.");
  }

  const name = sanitizeExportText(jsonObj.name || "Custom_Coil", "Custom_Coil");
  const units = sanitizeExportText(jsonObj.Units ?? jsonObj.units ?? "A", "A");
  const coefSumMax = Object.hasOwn(jsonObj, "coef_sum_max")
    ? parseCoefSumMax(jsonObj.coef_sum_max, name)
    : Infinity;

  const minmaxObj = jsonObj.coef_channel_minmax;
  const rawUsed = jsonObj.coefs_used;
  let usedObj = null;
  if (rawUsed !== null && rawUsed !== undefined) {
    if (Array.isArray(rawUsed)) {
      usedObj = { __flat__: rawUsed };
    } else if (typeof rawUsed === "object") {
      usedObj = rawUsed;
    } else {
      throw new Error(
        `Invalid custom coil coefs_used for ${name}: expected an array or object, got ${typeof rawUsed}.`
      );
    }
  }
  const rawBounds = [];
  const flatUsed = [];

  if (minmaxObj != null) {
    if (typeof minmaxObj !== "object" || Array.isArray(minmaxObj)) {
      throw new Error("Custom coil coef_channel_minmax must be an object mapping coil group names to bound lists.");
    }
    const keys = Object.keys(minmaxObj).filter((k) => !["0", "1", "2", "3"].includes(k));
    const useKeys = keys.length ? keys : Object.keys(minmaxObj);
    if (useKeys.length === 0) {
      throw new Error(
        `Custom coil coef_channel_minmax for ${name} is empty; expected ${nChannels} channel bound pairs.`
      );
    }
    let flatOffset = 0;
    for (const key of useKeys) {
      const list = minmaxObj[key];
      if (!Array.isArray(list)) {
        throw new Error(`Custom coil coef_channel_minmax['${key}'] must be an array of [min, max] pairs.`);
      }
      if (usedObj?.__flat__ && usedObj.__flat__.length !== nChannels) {
        throw new Error(
          `Custom coil coefs_used length (${usedObj.__flat__.length}) must match channel count (${nChannels}).`
        );
      }
      const usedList = usedObj?.__flat__
        ? usedObj.__flat__.slice(flatOffset, flatOffset + list.length)
        : usedObj?.[key];
      if (!usedObj?.__flat__ && usedList != null && (!Array.isArray(usedList) || usedList.length !== list.length)) {
        throw new Error(
          `Custom coil coefs_used['${key}'] length must match coef_channel_minmax['${key}'] (${list.length}).`
        );
      }
      flatOffset += list.length;
      for (let i = 0; i < list.length; i += 1) {
        let [lo, hi] = parseBoundPair(list[i], `${name}[${key}][${i}]`);
        const u = usedList?.[i];
        if (u !== null && u !== undefined) {
          if (typeof u !== "number" || !Number.isFinite(u)) {
            throw new Error(`Invalid custom coil coefs_used['${key}'][${i}]: ${JSON.stringify(u)}.`);
          }
          if (Number.isFinite(lo)) lo -= u;
          if (Number.isFinite(hi)) hi -= u;
          flatUsed.push(u);
        } else {
          flatUsed.push(0);
        }
        if (lo > hi) {
          throw new Error(`Shifted bounds for ${name}[${key}][${i}] are invalid: [${lo}, ${hi}].`);
        }
        rawBounds.push([lo, hi]);
      }
    }
    if (rawBounds.length !== nChannels) {
      throw new Error(
        `Custom coil constraints define ${rawBounds.length} channels, but the 4D coil profile NIfTI has ${nChannels} channels.`
      );
    }
  } else if (usedObj != null) {
    // Validate coefs_used even when coef_channel_minmax was omitted
    const vals = usedObj.__flat__ ?? Object.values(usedObj).flat();
    if (!Array.isArray(vals) || vals.length !== nChannels || vals.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
      throw new Error(`Invalid custom coil coefs_used for ${name}: expected ${nChannels} finite numbers.`);
    }
    flatUsed.push(...vals);
  }

  const bounds = rawBounds.length ? rawBounds : Array.from({ length: nChannels }, () => [-Infinity, Infinity]);
  return {
    name,
    bounds,
    coefSumMax,
    units,
    coefsUsed: flatUsed.length === nChannels ? flatUsed : null,
  };
}

/**
 * Run Shimming Toolbox static (volume) or dynamic (slicewise / slabwise) B0 shimming optimization.
 *
 * Resamples the ROI mask into target geometry before slicing (matching NiftiMask.load_mask),
 * extends thin fieldmaps when smaller than the dilation kernel during optimization, streams
 * mask accumulation in O(N_voxels) memory, excludes non-finite fieldmap observations, and
 * strictly evaluates only voxels covered by at least one active shim group.
 */
export function runB0Shimming({
  fieldmapHz,
  fmapDims,
  fmapAffine,
  targetDims = null,
  targetAffine = null,
  maskData = null,
  maskDims = null,
  maskAffine = null,
  customCoilFrames = null,
  customCoilDims = null,
  customCoilAffine = null,
  customCoilConstraints = null,
  options = {},
}) {
  const {
    orders = [0, 1, 2],
    scannerPreset = "siemens_prisma_fit",
    shimMode = "volume",
    sliceFactor = 1,
    optimizerMethod = "lin_lsq",
    maskDilationKernel = "sphere",
    maskDilationSize = 3,
    regFactor = 0,
    isocenter = [0, 0, 0],
    externalScannerConstraints = null,
    coefsUsed = null,
    includeScannerCoil = true,
  } = options;

  const tDims = targetDims ?? fmapDims;
  const tAffine = targetAffine ?? fmapAffine;
  const mDims = maskDims ?? tDims;
  const mAffine = maskAffine ?? tAffine;

  const nFmap = fmapDims[0] * fmapDims[1] * fmapDims[2];
  if (fieldmapHz.length !== nFmap) {
    throw new Error(`Fieldmap length (${fieldmapHz.length}) does not match dims [${fmapDims.join("x")}].`);
  }

  // Reject custom coils with excessive channels or non-finite sensitivities
  if (customCoilFrames && customCoilFrames.length > MAX_CUSTOM_COIL_CHANNELS) {
    throw new Error(
      `Custom coil profile has ${customCoilFrames.length} channels, exceeding the ${MAX_CUSTOM_COIL_CHANNELS}-channel limit.`
    );
  }
  if (customCoilFrames) {
    for (let ch = 0; ch < customCoilFrames.length; ch += 1) {
      const frame = customCoilFrames[ch];
      for (let i = 0; i < frame.length; i += 1) {
        if (!Number.isFinite(frame[i])) {
          throw new Error(`Custom coil profile channel ${ch + 1} contains non-finite values.`);
        }
      }
    }
  }

  // 1. Prepare ROI mask and resample into TARGET geometry (matching NiftiMask.load_mask(target))
  let rawMaskData = maskData;
  let rawMaskDims = mDims;
  let rawMaskAffine = mAffine;
  if (!rawMaskData) {
    const auto = buildDefaultShimMask(fieldmapHz);
    if (auto.count === 0) {
      throw new Error("Fieldmap has no finite nonzero voxels to shim.");
    }
    rawMaskData = auto.mask;
    rawMaskDims = fmapDims;
    rawMaskAffine = fmapAffine;
  }

  const targetMaskData = gridsMatch(rawMaskDims, rawMaskAffine, tDims, tAffine)
    ? Float64Array.from(rawMaskData)
    : resampleVolume(rawMaskData, rawMaskDims, rawMaskAffine, tDims, tAffine, {
        order: 1,
        mode: "grid-constant",
        cval: 0,
      });

  // 2. Extend thin fieldmap during optimization if any spatial axis < maskDilationSize
  const effectiveKernelSize = maskDilationKernel === "None" ? 1 : maskDilationSize;
  const ext = extendVolumeToKernelSize(fieldmapHz, fmapDims, fmapAffine, effectiveKernelSize);
  const optFmapHz = ext.data;
  const optFmapDims = ext.dims;
  const optFmapAffine = ext.affine;
  const nOptFmap = optFmapDims[0] * optFmapDims[1] * optFmapDims[2];

  // Guard aggregate channel-map working-set memory before allocating resampled coil profiles
  const nCustomCh = customCoilFrames ? customCoilFrames.length : 0;
  const estScannerCh =
    includeScannerCoil && orders.length > 0
      ? resolveScannerBounds(scannerPreset, orders, {
          externalConstraints: externalScannerConstraints,
          coefsUsed,
        }).bounds.length
      : 0;
  const estTotalCh = nCustomCh + estScannerCh;
  const estElements = (ext.extended ? nOptFmap + nFmap : nOptFmap) * estTotalCh;
  if (estElements > MAX_COIL_MAP_ELEMENTS) {
    const estMiB = Math.ceil((estElements * 8) / (1024 * 1024));
    throw new Error(
      `Requested field map (${fmapDims.join("x")}) with ${estTotalCh} shim channels would require ~${estMiB} MiB of channel maps, exceeding the browser working-set limit (${Math.floor((MAX_COIL_MAP_ELEMENTS * 8) / (1024 * 1024))} MiB).`
    );
  }

  // 3. Build coil profiles on optimization grid (and original grid if extended)
  const buildCoilsForGrid = (gridDims, gridAffine) => {
    const channelMaps = [];
    const bounds = [];
    const channelInfo = [];
    const coilSumGroups = [];
    const coilsSummary = [];
    let scannerPresetMeta = null;

    if (customCoilFrames && customCoilFrames.length > 0) {
      const cDims = customCoilDims ?? fmapDims;
      const cAffine = customCoilAffine ?? fmapAffine;
      const parsed = parseCustomCoilConstraints(customCoilConstraints, customCoilFrames.length);
      const startIdx = channelMaps.length;
      const indices = [];
      for (let ch = 0; ch < customCoilFrames.length; ch += 1) {
        const resampled = resampleVolume(customCoilFrames[ch], cDims, cAffine, gridDims, gridAffine, {
          order: 1,
          mode: "nearest",
          cval: 0,
        });
        channelMaps.push(resampled);
        bounds.push(parsed.bounds[ch]);
        channelInfo.push({
          coil: parsed.name,
          kind: "custom",
          order: null,
          channelIndex: ch,
          name: `Ch${ch + 1}`,
          unit: parsed.units,
          bounds: parsed.bounds[ch],
        });
        indices.push(startIdx + ch);
      }
      coilSumGroups.push({ indices, sumMax: parsed.coefSumMax });
      coilsSummary.push({
        name: parsed.name,
        kind: "custom",
        startChannel: startIdx,
        nChannels: customCoilFrames.length,
        coefSumMax: parsed.coefSumMax,
      });
    }

    if (includeScannerCoil && orders.length > 0) {
      const sortedOrders = [...new Set(orders)].sort((a, b) => a - b);
      const { bounds: scBounds, coefSumMax, preset } = resolveScannerBounds(scannerPreset, sortedOrders, {
        externalConstraints: externalScannerConstraints,
        coefsUsed,
      });
      scannerPresetMeta = preset;
      const { x, y, z } = generateMeshgrid(gridDims, gridAffine, isocenter);
      const basisMaps = computeSphericalHarmonicsBasis(x, y, z, sortedOrders, {
        manufacturer: preset.manufacturer,
        shimCs: preset.shimCs,
      });
      const meta = getChannelMetadata(sortedOrders, preset.manufacturer);
      const scannerName = externalScannerConstraints?.name
        ? sanitizeExportText(externalScannerConstraints.name, preset.name)
        : preset.name;
      const startIdx = channelMaps.length;
      const indices = [];
      for (let ch = 0; ch < basisMaps.length; ch += 1) {
        channelMaps.push(basisMaps[ch]);
        bounds.push(scBounds[ch]);
        channelInfo.push({
          coil: scannerName,
          kind: "scanner",
          order: meta[ch].order,
          channelIndex: meta[ch].channelIndex,
          name: meta[ch].name,
          unit: meta[ch].unit,
          bounds: scBounds[ch],
        });
        indices.push(startIdx + ch);
      }
      coilSumGroups.push({ indices, sumMax: coefSumMax });
      coilsSummary.push({
        name: scannerName,
        kind: "scanner",
        manufacturer: preset.manufacturer,
        orders: sortedOrders,
        startChannel: startIdx,
        nChannels: basisMaps.length,
        coefSumMax,
      });
    }

    return { channelMaps, bounds, channelInfo, coilSumGroups, coilsSummary, scannerPresetMeta };
  };

  const optCoils = buildCoilsForGrid(optFmapDims, optFmapAffine);
  const evalCoils = ext.extended ? buildCoilsForGrid(fmapDims, fmapAffine) : optCoils;
  const nChannels = optCoils.channelMaps.length;
  if (nChannels === 0) {
    throw new Error("No active shim channels: enable spherical harmonic orders or supply a custom coil profile.");
  }

  // 4. Define slice groups in target geometry
  const nTargetSlices = tDims[2];
  const slices = defineSlices(nTargetSlices, sliceFactor, shimMode);
  const nShims = slices.length;

  // Resample full target mask onto optimization & evaluation fieldmap grids
  const fullMaskOnOptFmap = resampleVolume(targetMaskData, tDims, tAffine, optFmapDims, optFmapAffine, {
    order: 0,
    mode: "grid-constant",
    cval: 0,
  });
  const fullMaskOnEvalFmap = ext.extended
    ? resampleVolume(targetMaskData, tDims, tAffine, fmapDims, fmapAffine, {
        order: 0,
        mode: "grid-constant",
        cval: 0,
      })
    : fullMaskOnOptFmap;

  const fullMaskBinary = new Uint8Array(nFmap);
  let totalMaskedFmapVoxels = 0;
  let droppedNonFiniteVoxels = 0;
  for (let i = 0; i < nFmap; i += 1) {
    if (fullMaskOnEvalFmap[i] !== 0) {
      if (Number.isFinite(fieldmapHz[i])) {
        fullMaskBinary[i] = 1;
        totalMaskedFmapVoxels += 1;
      } else {
        droppedNonFiniteVoxels += 1;
      }
    }
  }
  if (totalMaskedFmapVoxels === 0) {
    throw new Error("ROI mask has zero finite overlapping voxels inside the B0 fieldmap FOV.");
  }

  // 5. Optimize each shim group and stream correction accumulation (O(N_vox) memory!)
  const coefs = [];
  const indexShimmed = [];
  const indexNotShimmed = [];
  const groupMetrics = [];
  const fullCorrectionAcc = new Float64Array(nFmap);
  const maskWeightAcc = new Float64Array(nFmap);
  const warnings = [];
  if (droppedNonFiniteVoxels > 0) {
    warnings.push(`Excluded ${droppedNonFiniteVoxels} non-finite fieldmap voxel(s) from the ROI.`);
  }

  for (let iShim = 0; iShim < nShims; iShim += 1) {
    const sliceTuple = slices[iShim];
    const { maskResampled: optMaskResampled, maskDilated } = resampleMaskForSlices({
      maskData: targetMaskData,
      maskDims: tDims,
      maskAffine: tAffine,
      fmapDims: optFmapDims,
      fmapAffine: optFmapAffine,
      fullMaskOnFmap: fullMaskOnOptFmap,
      fromSlices: sliceTuple,
      dilationKernel: maskDilationKernel,
      dilationSize: maskDilationSize,
    });

    const activeIndices = [];
    for (let i = 0; i < nOptFmap; i += 1) {
      if (maskDilated[i] > 0 && Number.isFinite(optFmapHz[i])) {
        activeIndices.push(i);
      }
    }

    let groupCoef;
    if (activeIndices.length === 0) {
      if (optimizerMethod === "pseudo_inverse") {
        groupCoef = new Float64Array(nChannels);
      } else {
        groupCoef = projectFeasibleZero(optCoils.bounds, optCoils.coilSumGroups);
        verifyConstrainedSolution(groupCoef, optCoils.bounds, optCoils.coilSumGroups);
      }
      indexNotShimmed.push(iShim);
    } else {
      const mVox = activeIndices.length;
      const coilMat = new Float64Array(mVox * nChannels);
      const unshimmedVec = new Float64Array(mVox);
      const weights = new Float64Array(mVox);
      for (let r = 0; r < mVox; r += 1) {
        const vi = activeIndices[r];
        unshimmedVec[r] = optFmapHz[vi];
        weights[r] = maskDilated[vi];
        const rowOff = r * nChannels;
        for (let c = 0; c < nChannels; c += 1) {
          coilMat[rowOff + c] = optCoils.channelMaps[c][vi];
        }
      }
      groupCoef = optimizeShimGroup({
        coilMat,
        nVoxels: mVox,
        nChannels,
        unshimmedVec,
        weights,
        bounds: optCoils.bounds,
        method: optimizerMethod,
        regFactor,
        coilSumGroups: optCoils.coilSumGroups,
      });
      indexShimmed.push(iShim);
    }
    coefs.push(groupCoef);

    // Evaluation mask on original fieldmap grid (reused immediately and discarded after loop!)
    const evalMask = ext.extended
      ? resampleMaskForSlices({
          maskData: targetMaskData,
          maskDims: tDims,
          maskAffine: tAffine,
          fmapDims,
          fmapAffine,
          fullMaskOnFmap: fullMaskOnEvalFmap,
          fromSlices: sliceTuple,
          dilationKernel: "None",
          dilationSize: 1,
        }).maskResampled
      : optMaskResampled;

    const groupShimmed = new Float64Array(nFmap);
    const groupValidMask = new Float64Array(nFmap);
    for (let i = 0; i < nFmap; i += 1) {
      const w = evalMask[i];
      if (w > 0 && fullMaskBinary[i] !== 0) {
        let corr = 0;
        for (let c = 0; c < nChannels; c += 1) corr += evalCoils.channelMaps[c][i] * groupCoef[c];
        groupShimmed[i] = fieldmapHz[i] + corr;
        groupValidMask[i] = w;
        fullCorrectionAcc[i] += w * corr;
        maskWeightAcc[i] += w;
      }
    }
    groupMetrics.push({
      shimIndex: iShim,
      slices: sliceTuple,
      unshimmed: computeFieldMetrics(fieldmapHz, groupValidMask),
      shimmed: computeFieldMetrics(groupShimmed, groupValidMask),
      coefs: Array.from(groupCoef),
    });
  }

  // 6. Strictly assemble shimmed maps using only covered finite ROI voxels
  const evaluatedMask = new Uint8Array(nFmap);
  const shimmedMasked = new Float64Array(nFmap);
  const correctionMasked = new Float64Array(nFmap);
  const shimmedFull = new Float64Array(nFmap);
  let uncoveredRoiVoxels = 0;
  let evaluatedCount = 0;

  for (let i = 0; i < nFmap; i += 1) {
    if (fullMaskBinary[i] !== 0) {
      if (maskWeightAcc[i] > 0) {
        const applied = fullCorrectionAcc[i] / maskWeightAcc[i];
        correctionMasked[i] = applied;
        shimmedMasked[i] = fieldmapHz[i] + applied;
        evaluatedMask[i] = 1;
        evaluatedCount += 1;
      } else {
        uncoveredRoiVoxels += 1;
      }
    }
  }
  if (evaluatedCount === 0) {
    throw new Error("Target slice geometry did not cover any finite voxels in the ROI mask.");
  }
  if (uncoveredRoiVoxels > 0) {
    warnings.push(`${uncoveredRoiVoxels} ROI voxel(s) had zero target-slice coverage and were excluded from evaluation.`);
  }

  // Build full-volume preview using true physical mapping inv(tAffine) @ fmapAffine for dynamic slice lookup
  if (nShims === 1) {
    const cVec = coefs[0];
    for (let i = 0; i < nFmap; i += 1) {
      if (!Number.isFinite(fieldmapHz[i])) {
        shimmedFull[i] = 0;
        continue;
      }
      if (evaluatedMask[i] !== 0) {
        shimmedFull[i] = shimmedMasked[i];
      } else {
        let corr = 0;
        for (let c = 0; c < nChannels; c += 1) corr += evalCoils.channelMaps[c][i] * cVec[c];
        shimmedFull[i] = fieldmapHz[i] + corr;
      }
    }
  } else {
    const [fx, fy, fz] = fmapDims;
    const fmapToTarget = multiplyAffine4x4(invertAffine4x4(tAffine), fmapAffine);
    const m20 = fmapToTarget[2][0], m21 = fmapToTarget[2][1], m22 = fmapToTarget[2][2], m23 = fmapToTarget[2][3];
    const sliceToShim = new Int32Array(nTargetSlices);
    for (let iShim = 0; iShim < nShims; iShim += 1) {
      for (const s of slices[iShim]) sliceToShim[s] = iShim;
    }
    let idx = 0;
    for (let k = 0; k < fz; k += 1) {
      const wk = m22 * k + m23;
      for (let j = 0; j < fy; j += 1) {
        const wjk = m21 * j + wk;
        for (let i = 0; i < fx; i += 1) {
          if (!Number.isFinite(fieldmapHz[idx])) {
            shimmedFull[idx] = 0;
          } else if (evaluatedMask[idx] !== 0) {
            shimmedFull[idx] = shimmedMasked[idx];
          } else {
            const tSlice = Math.min(nTargetSlices - 1, Math.max(0, Math.round(m20 * i + wjk)));
            const cVec = coefs[sliceToShim[tSlice]];
            let corr = 0;
            for (let c = 0; c < nChannels; c += 1) corr += evalCoils.channelMaps[c][idx] * cVec[c];
            shimmedFull[idx] = fieldmapHz[idx] + corr;
          }
          idx += 1;
        }
      }
    }
  }

  // Overall & per-slice ROI metrics strictly over evaluatedMask
  const overallUnshimmed = computeFieldMetrics(fieldmapHz, evaluatedMask);
  const overallShimmed = computeFieldMetrics(shimmedMasked, evaluatedMask);

  const [fx, fy, fz] = fmapDims;
  const fPlane = fx * fy;
  const sliceMetrics = [];
  for (let z = 0; z < fz; z += 1) {
    const start = z * fPlane;
    const end = start + fPlane;
    const uMet = computeFieldMetrics(fieldmapHz.subarray(start, end), evaluatedMask.subarray(start, end));
    const sMet = computeFieldMetrics(shimmedMasked.subarray(start, end), evaluatedMask.subarray(start, end));
    sliceMetrics.push({
      slice: z,
      voxels: uMet.voxels,
      unshimmed: uMet,
      shimmed: sMet,
    });
  }

  // Target-slice indexed coefficients matrix (nTargetSlices x nChannels)
  const sliceCoefs = Array.from({ length: nTargetSlices }, (_, s) => {
    const iShim = slices.findIndex((grp) => grp.includes(s));
    return iShim >= 0 ? Array.from(coefs[iShim]) : new Array(nChannels).fill(0);
  });

  const rmseReductionPct =
    overallUnshimmed.rmse && overallUnshimmed.rmse > 0
      ? ((overallUnshimmed.rmse - overallShimmed.rmse) / overallUnshimmed.rmse) * 100
      : 0;
  const stdReductionPct =
    overallUnshimmed.std && overallUnshimmed.std > 0
      ? ((overallUnshimmed.std - overallShimmed.std) / overallUnshimmed.std) * 100
      : 0;

  const gridsAligned = gridsMatch(fmapDims, fmapAffine, tDims, tAffine);

  return {
    coefs: coefs.map((c) => Array.from(c)),
    sliceCoefs,
    slices,
    gridsAligned,
    channelInfo: optCoils.channelInfo,
    coilsSummary: optCoils.coilsSummary,
    scannerPreset: optCoils.scannerPresetMeta,
    indexShimmed,
    indexNotShimmed,
    warnings,
    extendedDuringOptimization: ext.extended,
    maps: {
      unshimmedHz: fieldmapHz,
      shimmedMaskedHz: shimmedMasked,
      shimmedFullHz: shimmedFull,
      correctionMaskedHz: correctionMasked,
      maskFmap: evaluatedMask,
    },
    metrics: {
      overall: {
        unshimmed: overallUnshimmed,
        shimmed: overallShimmed,
        rmseReductionPct,
        stdReductionPct,
      },
      perSlice: sliceMetrics,
      perGroup: groupMetrics,
    },
    settings: {
      orders,
      scannerPreset,
      shimMode,
      sliceFactor,
      optimizerMethod,
      maskDilationKernel,
      maskDilationSize,
      regFactor,
      isocenter,
    },
  };
}

/**
 * Format shim coefficients for a single coil [startChannel, endChannel) in exact
 * Shimming Toolbox `slicewise-coil` text syntax: one row per target slice.
 */
export function formatSlicewiseCoilTxt(sliceCoefs, startChannel = 0, endChannel = null) {
  const lines = [];
  for (let s = 0; s < sliceCoefs.length; s += 1) {
    const row = sliceCoefs[s];
    const end = endChannel ?? row.length;
    let line = "";
    for (let c = startChannel; c < end; c += 1) {
      line += `${row[c].toFixed(6)}, `;
    }
    lines.push(line);
  }
  return lines.join("\n") + "\n";
}

/**
 * Format per-coil Shimming Toolbox TXT files (coefs_coil0_<name>.txt, coefs_coil1_<name>.txt, ...).
 */
export function formatPerCoilTxtFiles(result) {
  return result.coilsSummary.map((coil, i) => {
    const safeName = coil.name.replace(/[^A-Za-z0-9._-]+/g, "_");
    return {
      coilIndex: i,
      coilName: coil.name,
      kind: coil.kind,
      fileName: `coefs_coil${i}_${safeName}.txt`,
      content: formatSlicewiseCoilTxt(result.sliceCoefs, coil.startChannel, coil.startChannel + coil.nChannels),
    };
  });
}

/**
 * Format fieldmap-slice B0 inhomogeneity metrics (and aligned target-slice coefficients when
 * target slice count matches fieldmap slice count) as a sanitized TSV.
 */
export function formatSliceMetricsTsv(result) {
  const alignCoefs =
    result.gridsAligned === true && result.metrics.perSlice.length === result.sliceCoefs.length;
  const chHeaders = alignCoefs
    ? result.channelInfo.map((ch) => escapeTsvCell(`${ch.name}_(${ch.unit})`))
    : [];
  const headers = [
    "fmap_slice",
    "voxels",
    "unshimmed_mean_hz",
    "unshimmed_std_hz",
    "unshimmed_rmse_hz",
    "unshimmed_p95_abs_hz",
    "shimmed_mean_hz",
    "shimmed_std_hz",
    "shimmed_rmse_hz",
    "shimmed_p95_abs_hz",
    "rmse_reduction_pct",
    ...chHeaders,
  ];
  const fmt = (v) => (v == null || !Number.isFinite(v) ? "" : v.toFixed(6));
  const rows = [headers.join("\t")];
  for (let i = 0; i < result.metrics.perSlice.length; i += 1) {
    const sm = result.metrics.perSlice[i];
    const u = sm.unshimmed;
    const s = sm.shimmed;
    const red = u.rmse && u.rmse > 0 ? ((u.rmse - s.rmse) / u.rmse) * 100 : null;
    const coefCells = alignCoefs ? (result.sliceCoefs[i] ?? []).map((v) => fmt(v)) : [];
    rows.push(
      [
        sm.slice,
        sm.voxels,
        fmt(u.mean),
        fmt(u.std),
        fmt(u.rmse),
        fmt(u.p95Abs),
        fmt(s.mean),
        fmt(s.std),
        fmt(s.rmse),
        fmt(s.p95Abs),
        fmt(red),
        ...coefCells,
      ].join("\t")
    );
  }
  return rows.join("\n") + "\n";
}

export function formatShimJson(result, provenance = null) {
  return JSON.stringify(
    {
      schema: "neurodesk.shim-toolbox.v1",
      provenance: provenance ?? null,
      settings: result.settings,
      coils: result.coilsSummary,
      channels: result.channelInfo,
      slices: result.slices,
      index_shimmed: result.indexShimmed,
      index_not_shimmed: result.indexNotShimmed,
      warnings: result.warnings,
      coefficients_per_group: result.coefs,
      coefficients_per_slice: result.sliceCoefs,
      metrics: result.metrics,
    },
    null,
    2
  );
}
