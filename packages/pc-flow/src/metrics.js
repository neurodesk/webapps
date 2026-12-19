/**
 * Per-vessel hemodynamic quantification over a periodic 2D cine cardiac cycle.
 *
 * Units:
 * - Velocity: cm/s
 * - Pixel area: mm² (1 cm/s × 1 mm² = 0.01 mL/s = 0.6 mL/min)
 * - Flow rate Q(t): mL/min
 * - Stroke volumes: mL (periodic uniform trapezoidal rule = sample sum * dt)
 */
export function computeVesselMetrics({
  velocity,
  roiMask,
  isDynamicRoi = false,
  nx,
  ny,
  nt,
  pixelAreaMm2,
  rrIntervalMs = 1000,
  labelId = 1,
  labelName = null,
  backgroundSurface = null,
  loopFailedMask = null,
}) {
  if (!Number.isFinite(pixelAreaMm2) || pixelAreaMm2 <= 0) {
    throw new Error("In-plane pixel area must be positive.");
  }
  if (!Number.isFinite(rrIntervalMs) || rrIntervalMs <= 0) {
    throw new Error("RR interval must be a positive number in milliseconds.");
  }

  const nPix = nx * ny;
  const flowMlMin = new Float64Array(nt);
  const areaMm2 = new Float64Array(nt);
  const frameMeanVelCmS = new Float64Array(nt);
  const framePeakPosVelCmS = new Float64Array(nt);
  const framePeakNegVelCmS = new Float64Array(nt);
  const framePeakSpeedCmS = new Float64Array(nt);
  const pixelCounts = new Int32Array(nt);
  const roiUnion = new Uint8Array(nPix);

  for (let t = 0; t < nt; t++) {
    const vBase = t * nPix;
    const mBase = isDynamicRoi ? t * nPix : 0;
    let count = 0;
    let sumV = 0;
    let maxPos = 0;
    let minNeg = 0;
    let maxAbs = 0;

    for (let i = 0; i < nPix; i++) {
      if (roiMask[mBase + i] !== labelId) continue;
      roiUnion[i] = 1;
      count++;
      const v = velocity[vBase + i];
      sumV += v;
      if (v > maxPos) maxPos = v;
      if (v < minNeg) minNeg = v;
      const av = Math.abs(v);
      if (av > maxAbs) maxAbs = av;
    }

    pixelCounts[t] = count;
    const a = count * pixelAreaMm2;
    areaMm2[t] = a;
    flowMlMin[t] = sumV * pixelAreaMm2 * 0.6;
    frameMeanVelCmS[t] = count > 0 ? sumV / count : 0;
    framePeakPosVelCmS[t] = maxPos;
    framePeakNegVelCmS[t] = minNeg;
    framePeakSpeedCmS[t] = maxAbs;
  }

  let sumFlow = 0;
  let sumArea = 0;
  let sumFrameMeanV = 0;
  let qMax = -Infinity;
  let qMin = Infinity;
  let peakPosFlowMlMin = 0;
  let peakNegFlowMlMin = 0;
  let peakPositiveVelocityCmS = 0;
  let peakNegativeVelocityCmS = 0;
  let peakSpeedCmS = 0;
  let positiveStrokeVolumeMl = 0;
  let negativeStrokeVolumeMl = 0;
  let minPixelCount = Infinity;
  let maxPixelCount = 0;
  let emptyFrameCount = 0;

  const dtSec = rrIntervalMs / 1000 / nt;

  for (let t = 0; t < nt; t++) {
    const q = flowMlMin[t];
    sumFlow += q;
    sumArea += areaMm2[t];
    sumFrameMeanV += frameMeanVelCmS[t];
    if (q > qMax) qMax = q;
    if (q < qMin) qMin = q;
    if (q > peakPosFlowMlMin) peakPosFlowMlMin = q;
    if (q < peakNegFlowMlMin) peakNegFlowMlMin = q;
    if (framePeakPosVelCmS[t] > peakPositiveVelocityCmS) peakPositiveVelocityCmS = framePeakPosVelCmS[t];
    if (framePeakNegVelCmS[t] < peakNegativeVelocityCmS) peakNegativeVelocityCmS = framePeakNegVelCmS[t];
    if (framePeakSpeedCmS[t] > peakSpeedCmS) peakSpeedCmS = framePeakSpeedCmS[t];

    const qMlSec = q / 60;
    if (qMlSec > 0) positiveStrokeVolumeMl += qMlSec * dtSec;
    else if (qMlSec < 0) negativeStrokeVolumeMl += -qMlSec * dtSec;

    if (pixelCounts[t] === 0) emptyFrameCount++;
    if (pixelCounts[t] < minPixelCount) minPixelCount = pixelCounts[t];
    if (pixelCounts[t] > maxPixelCount) maxPixelCount = pixelCounts[t];
  }

  const meanFlowMlMin = sumFlow / nt;
  const meanAreaMm2 = sumArea / nt;
  const timeAvgSpatialMeanVelCmS = sumFrameMeanV / nt;
  const flowWeightedMeanVelCmS = meanAreaMm2 > 0 ? meanFlowMlMin / (meanAreaMm2 * 0.6) : 0;
  const netStrokeVolumeMl = (meanFlowMlMin / 60) * (rrIntervalMs / 1000);

  const dominantSign = meanFlowMlMin >= 0 ? 1 : -1;
  const dominantStrokeVolumeMl = dominantSign > 0 ? positiveStrokeVolumeMl : negativeStrokeVolumeMl;
  const opposingStrokeVolumeMl = dominantSign > 0 ? negativeStrokeVolumeMl : positiveStrokeVolumeMl;

  // Undefined when total flow is zero
  const bidirectionalFractionPct =
    dominantStrokeVolumeMl > 1e-12 ? (100 * opposingStrokeVolumeMl) / dominantStrokeVolumeMl : null;

  const qAmp = qMax - qMin;
  const dominantPeakFlowMlMin = dominantSign > 0 ? qMax : -qMin;
  const isOscillatory = qAmp > 1e-12 && Math.abs(meanFlowMlMin) < 0.05 * qAmp;

  // Gosling Flow Pulsatility Index: (Q_max - Q_min) / |Q_mean|, undefined for oscillatory/zero-net flow
  const flowPulsatilityIndex =
    !isOscillatory && Math.abs(meanFlowMlMin) > 1e-12 ? qAmp / Math.abs(meanFlowMlMin) : null;

  // Flow Resistive Index: (Q_max - Q_min) / Q_dominant_peak, undefined for oscillatory/zero flow
  const flowResistiveIndex =
    !isOscillatory && dominantPeakFlowMlMin > 1e-12 ? qAmp / dominantPeakFlowMlMin : null;

  // Mean background offset and loop-closure failures inside ROI union
  let unionPixelCount = 0;
  let sumBg = 0;
  let loopFailedPixelsInRoi = 0;
  for (let i = 0; i < nPix; i++) {
    if (!roiUnion[i]) continue;
    unionPixelCount++;
    if (backgroundSurface) sumBg += backgroundSurface[i];
    if (loopFailedMask && loopFailedMask[i]) loopFailedPixelsInRoi++;
  }
  const meanBackgroundOffsetCmS = unionPixelCount > 0 ? sumBg / unionPixelCount : 0;

  return {
    labelId,
    labelName: labelName ?? `Vessel ${labelId}`,
    dominantDirection: isOscillatory ? "oscillatory" : dominantSign > 0 ? "positive" : "negative",
    isDynamicRoi,
    unionPixelCount,
    minPixelCount: Number.isFinite(minPixelCount) ? minPixelCount : 0,
    maxPixelCount,
    emptyFrameCount,
    meanAreaMm2,
    meanFlowMlMin,
    peakPositiveFlowMlMin: peakPosFlowMlMin,
    peakNegativeFlowMlMin: peakNegFlowMlMin,
    netStrokeVolumeMl,
    positiveStrokeVolumeMl,
    negativeStrokeVolumeMl,
    dominantStrokeVolumeMl,
    opposingStrokeVolumeMl,
    bidirectionalFractionPct,
    timeAvgSpatialMeanVelCmS,
    flowWeightedMeanVelCmS,
    peakPositiveVelocityCmS,
    peakNegativeVelocityCmS,
    peakSpeedCmS,
    flowPulsatilityIndex,
    flowResistiveIndex,
    isOscillatory,
    meanBackgroundOffsetCmS,
    loopFailedPixelsInRoi,
    heartRateBpmAssumed: 60000 / rrIntervalMs,
    rrIntervalMs,
    waveform: {
      frame: Array.from({ length: nt }, (_, t) => t),
      timeMs: Array.from({ length: nt }, (_, t) => (t * rrIntervalMs) / nt),
      flowMlMin: Array.from(flowMlMin),
      areaMm2: Array.from(areaMm2),
      meanVelocityCmS: Array.from(frameMeanVelCmS),
      peakPositiveVelocityCmS: Array.from(framePeakPosVelCmS),
      peakNegativeVelocityCmS: Array.from(framePeakNegVelCmS),
      peakSpeedCmS: Array.from(framePeakSpeedCmS),
      pixelCount: Array.from(pixelCounts),
    },
  };
}
