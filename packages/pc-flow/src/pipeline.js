import { buildTissueMask, decodePhaseToVelocity } from "./decode.js";
import { unwrapVelocity2D } from "./unwrap.js";
import { fitBackgroundOffset } from "./background.js";
import { detectVessels } from "./vessels.js";
import { computeVesselMetrics } from "./metrics.js";

/**
 * Full 2D cine phase-contrast MRI flow quantification pipeline.
 */
export function analyzePcFlow({
  rawPhase,
  magnitude = null,
  roiMask = null,
  isDynamicRoi = false,
  nx,
  ny,
  nt,
  pixelAreaMm2,
  phaseEncoding = "cm_s",
  vencCmS = null,
  backgroundOrder = "linear",
  unwrapAliasing = false,
  rrIntervalMs = 1000,
  vesselThresholdPct = 15,
  minVesselAreaMm2 = 4,
  magThreshFrac = 0.15,
  staticFraction = 0.6,
  maxPredSeCmS = 0.5,
  maxVessels = 12,
}) {
  if (!Number.isInteger(nx) || nx < 2 || !Number.isInteger(ny) || ny < 2 || !Number.isInteger(nt) || nt < 4) {
    throw new Error("2D cine phase-contrast MRI requires a single-slice 4D series with at least 4 cardiac frames.");
  }
  const nPix = nx * ny;
  if (rawPhase.length !== nPix * nt) {
    throw new Error(`Phase series length (${rawPhase.length}) does not match ${nx}×${ny}×${nt}.`);
  }
  if (magnitude && magnitude.length !== nPix * nt) {
    throw new Error(`Magnitude series length (${magnitude.length}) does not match ${nx}×${ny}×${nt}.`);
  }
  if (roiMask) {
    const expectedLen = isDynamicRoi ? nPix * nt : nPix;
    if (roiMask.length !== expectedLen) {
      throw new Error(`ROI mask length (${roiMask.length}) does not match expected ${expectedLen}.`);
    }
  }
  if (!roiMask && !magnitude) {
    throw new Error("Supply either a vessel ROI mask or a modulus/magnitude series for automatic vessel detection.");
  }

  const warnings = [];
  const decoded = decodePhaseToVelocity(rawPhase, { phaseEncoding, vencCmS });
  if (decoded.warnings?.length) warnings.push(...decoded.warnings);
  let velocity = decoded.velocity;
  const resolvedVenc = decoded.vencCmS;

  const tissueInfo = magnitude ? buildTissueMask(magnitude, nx, ny, nt, magThreshFrac) : null;

  // Build ROI union mask when an explicit ROI mask is supplied
  let roiUnion = null;
  let roiLabels = [];
  if (roiMask) {
    roiUnion = new Uint8Array(nPix);
    const labelSet = new Set();
    const frames = isDynamicRoi ? nt : 1;
    for (let t = 0; t < frames; t++) {
      const base = t * nPix;
      for (let i = 0; i < nPix; i++) {
        const lbl = roiMask[base + i];
        if (!Number.isInteger(lbl) || lbl < 0 || lbl > 65535) {
          throw new Error("ROI mask must contain non-negative integer labels (0–65535).");
        }
        if (lbl > 0) {
          roiUnion[i] = 1;
          labelSet.add(lbl);
        }
      }
    }
    roiLabels = Array.from(labelSet).sort((a, b) => a - b);
    if (!roiLabels.length) {
      throw new Error("The supplied ROI mask contains no nonzero vessel labels.");
    }
  }

  // Optional 2D + temporal phase unwrapping
  let unwrapSummary = {
    enabled: Boolean(unwrapAliasing),
    anchorFrame: null,
    unwrappedPixelCount: 0,
    loopFailedPixelCount: 0,
    spatialSeedCount: 0,
  };
  let loopFailedMask = null;
  let spatialVisitedMask = null;
  if (unwrapAliasing) {
    const unw = unwrapVelocity2D({
      velocity,
      magnitude,
      nx,
      ny,
      nt,
      vencCmS: resolvedVenc,
      magThreshFrac,
      tissueInfo,
    });
    velocity = unw.velocity;
    loopFailedMask = unw.loopFailedMask;
    spatialVisitedMask = unw.spatialVisitedMask;
    unwrapSummary = {
      enabled: true,
      anchorFrame: unw.anchorFrame,
      unwrappedPixelCount: unw.unwrappedPixelCount,
      loopFailedPixelCount: unw.loopFailedPixelCount,
      spatialSeedCount: unw.spatialSeedCount,
    };
    if (unw.loopFailedPixelCount > 0) {
      warnings.push(
        `Phase unwrapping flagged ${unw.loopFailedPixelCount} tissue pixel(s) for periodic loop-closure or >3×VENC excursion; those pixels were left unmodified.`
      );
    }
    if (unw.spatialSeedCount === 0) {
      warnings.push(
        "Phase unwrapping found no static-tissue spatial seeds; global 2×VENC offset polarity could not be anchored spatially."
      );
    }
  }

  // Optional static-tissue polynomial background correction
  const bg = fitBackgroundOffset({
    velocity,
    magnitude,
    nx,
    ny,
    nt,
    order: backgroundOrder,
    roiUnion,
    vencCmS: resolvedVenc,
    magThreshFrac,
    staticFraction,
    maxPredSeCmS,
    tissueInfo,
  });
  velocity = bg.correctedVelocity;
  if (bg.downgraded) {
    warnings.push(
      `Background correction downgraded from "${bg.requestedOrder}" to "${bg.appliedOrder}": ${bg.fallbackReason}`
    );
  }
  if ((bg.excludedSteadyFraction ?? 0) > 0.2) {
    warnings.push(
      `Background correction excluded ${(bg.excludedSteadyFraction * 100).toFixed(1)}% of low-SD tissue pixels as steady-flow outliers; inspect background_offset.nii.`
    );
  }

  // Vessel mask: either user ROI or automatic sign-separated multi-vessel detection
  let activeMask = roiMask;
  let activeDynamic = Boolean(roiMask && isDynamicRoi);
  let activeLabels = roiLabels;
  let detectionSummary = null;
  let maskSource = roiMask ? (isDynamicRoi ? "dynamic_4d_roi" : "static_3d_roi") : "auto_detected";

  if (!roiMask) {
    const det = detectVessels({
      velocity,
      magnitude,
      nx,
      ny,
      nt,
      pixelAreaMm2,
      vencCmS: resolvedVenc,
      vesselThresholdPct,
      minVesselAreaMm2,
      magThreshFrac,
      maxVessels,
      tissueInfo,
      loopFailedMask,
    });
    if (!det.labels.length) {
      throw new Error(
        `No vessels met the threshold (${det.velThresholdCmS.toFixed(1)} cm/s, ≥ ${minVesselAreaMm2} mm²). Lower the velocity threshold or supply an explicit ROI mask.`
      );
    }
    activeMask = det.labelMask;
    activeDynamic = false;
    activeLabels = det.labels.map((item) => item.id);
    detectionSummary = {
      velThresholdCmS: det.velThresholdCmS,
      totalCandidatesFound: det.totalCandidatesFound,
      retainedCount: det.labels.length,
    };
  }

  const vessels = activeLabels.map((labelId) =>
    computeVesselMetrics({
      velocity,
      roiMask: activeMask,
      isDynamicRoi: activeDynamic,
      nx,
      ny,
      nt,
      pixelAreaMm2,
      rrIntervalMs,
      labelId,
      labelName: roiMask ? `ROI ${labelId}` : `Vessel ${labelId}`,
      backgroundSurface: bg.backgroundSurface,
      loopFailedMask,
    })
  );

  for (const v of vessels) {
    if (v.emptyFrameCount > 0) {
      warnings.push(`${v.labelName} had 0 lumen pixels in ${v.emptyFrameCount}/${nt} cardiac frame(s) (counted as 0 flow).`);
    }
  }
  if (unwrapAliasing && spatialVisitedMask && unwrapSummary.spatialSeedCount > 0) {
    let unreachedRoi = 0;
    const frames = activeDynamic ? nt : 1;
    const checked = new Uint8Array(nPix);
    for (let t = 0; t < frames; t++) {
      const base = t * nPix;
      for (let i = 0; i < nPix; i++) {
        if (activeMask[base + i] > 0 && !checked[i]) {
          checked[i] = 1;
          if (!spatialVisitedMask[i]) unreachedRoi++;
        }
      }
    }
    if (unreachedRoi > 0) {
      warnings.push(
        `${unreachedRoi} vessel ROI pixel(s) were not connected to static-tissue spatial unwrapping seeds.`
      );
    }
  }

  // Build summary 2D maps (nx * ny) — finite Float32-safe values
  const meanVelocityMap = new Float32Array(nPix);
  const peakSpeedMap = new Float32Array(nPix);
  const backgroundOffsetMap = new Float32Array(nPix);
  const lumenMaskMap = new Uint16Array(nPix);

  for (let i = 0; i < nPix; i++) {
    let sum = 0;
    let maxAbs = 0;
    for (let t = 0; t < nt; t++) {
      const v = velocity[t * nPix + i];
      sum += v;
      const av = Math.abs(v);
      if (av > maxAbs) maxAbs = av;
    }
    meanVelocityMap[i] = sum / nt;
    peakSpeedMap[i] = maxAbs;
    backgroundOffsetMap[i] = bg.backgroundSurface[i];
  }

  // Union lumen mask (for dynamic 4D ROI, keep latest/union label ID per pixel)
  if (activeDynamic) {
    for (let t = 0; t < nt; t++) {
      const base = t * nPix;
      for (let i = 0; i < nPix; i++) {
        const lbl = activeMask[base + i];
        if (lbl > 0) lumenMaskMap[i] = lbl;
      }
    }
  } else {
    for (let i = 0; i < nPix; i++) {
      lumenMaskMap[i] = activeMask[i];
    }
  }

  return {
    nx,
    ny,
    nt,
    pixelAreaMm2,
    phaseEncoding,
    vencCmS: resolvedVenc,
    rrIntervalMs,
    maskSource,
    vessels,
    background: {
      requestedOrder: bg.requestedOrder,
      appliedOrder: bg.appliedOrder,
      downgraded: bg.downgraded,
      fallbackReason: bg.fallbackReason,
      staticPixelCount: bg.staticPixelCount,
      residualSdCmS: bg.residualSdCmS,
      maxPredSeCmS: bg.maxPredSeCmS,
      rCondRatio: bg.rCondRatio,
      coefficients: bg.coefficients,
    },
    unwrap: unwrapSummary,
    detection: detectionSummary,
    warnings,
    maps: {
      meanVelocityMap,
      peakSpeedMap,
      backgroundOffsetMap,
      lumenMaskMap,
      staticTissueMask: bg.staticMask,
      correctedVelocity: velocity,
      backgroundSurfaceF64: bg.backgroundSurface,
    },
  };
}
