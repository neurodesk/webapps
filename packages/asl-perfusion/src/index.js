// Single-delay pCASL cerebral blood flow (CBF) consensus equation (Alsop et al., MRM 2015).
// Matches apps/asl-perfusion/src/analyze.js arithmetic identically.

export function bloodFlowFactor({ delay = 1800, duration = 1800, bloodT1 = 1650, efficiency = 0.85, partition = 0.9 } = {}) {
  return (
    (6000 * partition * Math.exp(delay / bloodT1)) /
    (2 * efficiency * (bloodT1 / 1000) * -Math.expm1(-duration / bloodT1))
  );
}

export function collapseToMean3d(data, dims, frames) {
  const n = dims[0] * dims[1] * dims[2];
  if (frames <= 1) return data.subarray(0, n);
  const out = new Float32Array(n);
  const inv = 1 / frames;
  for (let t = 0; t < frames; t += 1) {
    const off = t * n;
    for (let i = 0; i < n; i += 1) out[i] += data[off + i];
  }
  for (let i = 0; i < n; i += 1) out[i] *= inv;
  return out;
}

export function analyzeAslPerfusion({
  controlData,
  labelData,
  m0Data,
  dims,
  voxelVolumeMm3 = 1,
  delay = 1800,
  duration = 1800,
  bloodT1 = 1650,
  efficiency = 0.85,
  partition = 0.9,
  floor = 0,
}) {
  const n = dims[0] * dims[1] * dims[2];
  if (controlData.length !== n || labelData.length !== n || m0Data.length !== n) {
    throw new Error(`Input volume length mismatch for grid ${dims.join('x')}.`);
  }
  const factor = bloodFlowFactor({ delay, duration, bloodT1, efficiency, partition });
  if (!Number.isFinite(factor)) {
    throw new Error('Check T1 and timing parameters in milliseconds.');
  }
  const cbf = new Float32Array(n);
  const valid = new Uint8Array(n);
  let validCount = 0;
  let negativeCount = 0;
  let mean = 0;
  let m2 = 0;
  let min = Infinity;
  let max = -Infinity;

  for (let i = 0; i < n; i += 1) {
    const m0 = m0Data[i];
    if (!(m0 > floor)) continue;
    const val = (factor * (controlData[i] - labelData[i])) / m0;
    if (!Number.isFinite(val)) continue;
    cbf[i] = val;
    valid[i] = 1;
    validCount += 1;
    if (val < 0) negativeCount += 1;
    const delta = val - mean;
    mean += delta / validCount;
    m2 += delta * (val - mean);
    if (val < min) min = val;
    if (val > max) max = val;
  }

  const warnings = [];
  if ((delay > 0 && delay < 100) || duration < 100) {
    warnings.push(
      `Timing looks like seconds rather than milliseconds (delay = ${delay} ms, duration = ${duration} ms); enter post-label delay and labelling duration in milliseconds.`,
    );
  }
  if (bloodT1 < 100) {
    warnings.push(
      `Blood T1 (${bloodT1} ms) looks like seconds rather than milliseconds; enter blood T1 in milliseconds.`,
    );
  }
  if (validCount > 0 && negativeCount > validCount / 2) {
    warnings.push(
      `Most valid voxels have negative CBF (${negativeCount}/${validCount}, ${((100 * negativeCount) / validCount).toFixed(1)}%; median < 0); check whether Control and Label images are exchanged.`,
    );
  }

  return {
    dims,
    factor,
    maps: { cbf, valid },
    summary: {
      validVoxels: validCount,
      excludedVoxels: n - validCount,
      negativeVoxels: negativeCount,
      volumeMm3: validCount * voxelVolumeMm3,
      meanCbf: validCount > 0 ? mean : 0,
      sdCbf: validCount > 1 ? Math.sqrt(m2 / (validCount - 1)) : 0,
      minCbf: validCount > 0 ? min : 0,
      maxCbf: validCount > 0 ? max : 0,
    },
    warnings,
  };
}
