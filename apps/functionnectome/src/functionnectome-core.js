// Core regionwise Functionnectome projection engine (pure, DOM-independent).
// Matches upstream NotaCS/Functionnectome 2.5.0 regionwise math bit-for-bit in IEEE-754 float32
// (verified in test/reference-parity.mjs), while fixing four upstream edge-case defects:
//   1. Regions that become empty after masking are excluded from both W and S (instead of crashing).
//   2. Output is always float32 (never quantized back to int16).
//   3. RAS output masks are flipped along x only (not all three axes).
//   4. Denominator sum map S is always accumulated and retained in float32.

const FLT_MAX = Math.fround(3.4028234663852886e38);

/**
 * Match numpy.nan_to_num for float32 values:
 * NaN -> 0, +Infinity -> FLT_MAX, -Infinity -> -FLT_MAX.
 */
export function nanToNumFloat32(value) {
  if (Number.isNaN(value)) return 0;
  if (value === Infinity) return FLT_MAX;
  if (value === -Infinity) return -FLT_MAX;
  return Math.fround(value);
}

/**
 * Exact numpy.median on a float32 scratch buffer [0..count).
 * Sorts buffer in-place for the active prefix and returns float32.
 */
export function medianFloat32(buffer, count) {
  if (count <= 0) return 0;
  if (count === 1) return Math.fround(buffer[0]);
  const slice = count === buffer.length ? buffer : buffer.subarray(0, count);
  slice.sort();
  const mid = count >>> 1;
  if ((count & 1) === 1) {
    return Math.fround(slice[mid]);
  }
  return Math.fround(Math.fround(slice[mid - 1] + slice[mid]) * 0.5);
}

/**
 * Flip a 3D volume (nx * ny * nz) along the x-axis (axis 0) in place or into out.
 */
export function flipVolumeX(src, dims, out = new Float32Array(src.length)) {
  const [nx, ny, nz] = dims;
  const sliceSize = nx * ny;
  for (let z = 0; z < nz; z++) {
    const zOff = z * sliceSize;
    for (let y = 0; y < ny; y++) {
      const rowOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        out[rowOff + x] = src[rowOff + (nx - 1 - x)];
      }
    }
  }
  return out;
}

/**
 * Compute regionwise Functionnectome projection frame-by-frame in float32.
 *
 * @param {object} options
 * @param {(t: number) => Float32Array} options.getFrame - Returns frame t (nvox float32, in prior grid order or x-flipped if flipLR=true).
 * @param {number} options.nFrames - Number of timepoints T (>= 1).
 * @param {[number, number, number]} options.dims - Prior 3D grid dimensions [nx, ny, nz].
 * @param {object} options.prior - Sparse regionwise prior:
 *   { name, templateMask: Uint8Array, regions: Array<{ id, label, maskIndices: Uint32Array, pmapIndices: Uint32Array, pmapWeights: Float32Array }> }
 * @param {Uint8Array|null} [options.wmMask] - Optional white-matter output mask on prior grid.
 * @param {boolean} [options.maskOutput=true] - Mask output by wmMask (if given) or templateMask.
 * @param {boolean} [options.flipLR=false] - Flip input axis 0 before projection and output axis 0 back afterward.
 * @param {Uint8Array|null} [options.fovMask=null] - Optional in-FOV mask; out-of-FOV voxels are excluded from region medians.
 * @param {(fraction: number, done: number, total: number) => void} [options.onProgress]
 */
export function computeRegionwiseFunctionnectome({
  getFrame,
  nFrames,
  dims,
  prior,
  wmMask = null,
  maskOutput = true,
  flipLR = false,
  fovMask = null,
  outputTarget = null,
  onProgress = null,
}) {
  const [nx, ny, nz] = dims;
  const nvox = nx * ny * nz;
  if (!(nFrames >= 1)) throw new Error("Input volume must contain at least one frame.");
  if (!prior || !Array.isArray(prior.regions) || !prior.regions.length) {
    throw new Error("Structural prior contains no regions.");
  }

  const templateMask = prior.templateMask;
  if (!templateMask || templateMask.length !== nvox) {
    throw new Error("Prior template mask dimensions do not match the prior grid.");
  }
  if (wmMask && wmMask.length !== nvox) {
    throw new Error("White-matter output mask dimensions do not match the prior grid.");
  }
  if (fovMask && fovMask.length !== nvox) {
    throw new Error("Field-of-view mask dimensions do not match the prior grid.");
  }

  // Sort regions lexicographically by ID to guarantee deterministic float32 summation order
  // matching upstream Functionnectome's listRegions.sort().
  const sortedRegions = [...prior.regions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Filter each region's mask by templateMask (and fovMask when resampled from partial FOV).
  const activeRegions = [];
  const droppedRegions = [];
  const regionMeta = [];
  let maxMaskSize = 0;

  for (const region of sortedRegions) {
    const rawMask = region.maskIndices;
    let inTemplateCount = 0;
    const activeIdx = [];
    for (let i = 0; i < rawMask.length; i++) {
      const v = rawMask[i];
      if (!templateMask[v]) continue;
      inTemplateCount++;
      if (fovMask && !fovMask[v]) continue;
      activeIdx.push(v);
    }

    const fovCoverage = inTemplateCount > 0 ? activeIdx.length / inTemplateCount : 0;
    if (activeIdx.length === 0 || !region.pmapIndices.length) {
      droppedRegions.push(region.id);
      regionMeta.push({
        id: region.id,
        label: region.label || region.id,
        gmVoxels: 0,
        templateGmVoxels: inTemplateCount,
        fovCoverage,
        wmVoxels: region.pmapIndices.length,
        dropped: true,
        activeIndex: -1,
      });
      continue;
    }

    if (activeIdx.length > maxMaskSize) maxMaskSize = activeIdx.length;
    const activeIndex = activeRegions.length;
    activeRegions.push({
      id: region.id,
      label: region.label || region.id,
      maskIndices: Uint32Array.from(activeIdx),
      pmapIndices: region.pmapIndices,
      pmapWeights: region.pmapWeights,
    });
    regionMeta.push({
      id: region.id,
      label: region.label || region.id,
      gmVoxels: activeIdx.length,
      templateGmVoxels: inTemplateCount,
      fovCoverage,
      wmVoxels: region.pmapIndices.length,
      dropped: false,
      activeIndex,
    });
  }

  if (!activeRegions.length) {
    throw new Error(
      "No prior regions overlap the input field of view. Verify the image is normalized to MNI152 space.",
    );
  }

  // Compute denominator sum map S(v) = sum_r P_r(v) in float32 over active regions only.
  const sumPmap = new Float32Array(nvox);
  const overlapCounts = new Uint16Array(nvox);
  for (let r = 0; r < activeRegions.length; r++) {
    const idx = activeRegions[r].pmapIndices;
    const weights = activeRegions[r].pmapWeights;
    for (let i = 0; i < idx.length; i++) {
      const v = idx[i];
      const w = weights[i];
      if (w !== 0) {
        sumPmap[v] = Math.fround(sumPmap[v] + w);
        overlapCounts[v]++;
      }
    }
  }

  // Effective output mask: wmMask overrides templateMask when provided.
  const outMask = wmMask || (maskOutput ? templateMask : null);

  let coveredVoxels = 0;
  let multiParcelVoxels = 0;
  let zeroCoverageVoxels = 0;
  for (let v = 0; v < nvox; v++) {
    if (outMask && !outMask[v]) continue;
    if (sumPmap[v] !== 0) {
      coveredVoxels++;
      if (overlapCounts[v] >= 2) multiParcelVoxels++;
    } else {
      zeroCoverageVoxels++;
    }
  }

  // Reuse caller-provided output view (e.g. directly inside the final NIfTI ArrayBuffer)
  // to avoid duplicating the full 4D volume in RAM.
  const outputData =
    outputTarget && outputTarget.length === nvox * nFrames
      ? outputTarget
      : new Float32Array(nvox * nFrames);
  const meanMap = new Float32Array(nvox);
  const frameWork = new Float32Array(nvox);
  const flippedInput = flipLR ? new Float32Array(nvox) : null;
  const flippedOutput = flipLR ? new Float32Array(nvox) : null;
  const medianScratch = new Float32Array(Math.max(1, maxMaskSize));
  const frameMedians = new Float32Array(activeRegions.length);
  const sumRegionMedians = new Float64Array(activeRegions.length);

  for (let t = 0; t < nFrames; t++) {
    const rawFrame = getFrame(t);
    if (!rawFrame || rawFrame.length !== nvox) {
      throw new Error(`Frame ${t} length mismatch (expected ${nvox}).`);
    }
    const frame = flipLR ? flipVolumeX(rawFrame, dims, flippedInput) : rawFrame;

    // 1. Compute median BOLD value per active region.
    for (let r = 0; r < activeRegions.length; r++) {
      const maskIdx = activeRegions[r].maskIndices;
      const count = maskIdx.length;
      for (let i = 0; i < count; i++) {
        medianScratch[i] = nanToNumFloat32(frame[maskIdx[i]]);
      }
      const med = medianFloat32(medianScratch, count);
      frameMedians[r] = med;
      sumRegionMedians[r] += med;
    }

    // 2. Accumulate weighted sum W(v, t) = sum_r P_r(v) * m_r(t) in float32.
    frameWork.fill(0);
    for (let r = 0; r < activeRegions.length; r++) {
      const med = frameMedians[r];
      if (med === 0) continue;
      const idx = activeRegions[r].pmapIndices;
      const weights = activeRegions[r].pmapWeights;
      for (let i = 0; i < idx.length; i++) {
        const v = idx[i];
        frameWork[v] = Math.fround(frameWork[v] + Math.fround(weights[i] * med));
      }
    }

    // 3. Proportionality normalization (zero-weight safe) + output masking in float32.
    for (let v = 0; v < nvox; v++) {
      const s = sumPmap[v];
      if (s !== 0 && (!outMask || outMask[v])) {
        frameWork[v] = Math.fround(frameWork[v] / s);
      } else {
        frameWork[v] = 0;
      }
    }

    // 4. Restore L-R orientation if input was RAS-flipped relative to LAS prior.
    const finalFrame = flipLR ? flipVolumeX(frameWork, dims, flippedOutput) : frameWork;
    outputData.set(finalFrame, t * nvox);

    // Accumulate temporal mean in prior orientation (or final orientation) for summary/display.
    for (let v = 0; v < nvox; v++) {
      meanMap[v] += finalFrame[v];
    }

    if (onProgress) onProgress((t + 1) / nFrames, t + 1, nFrames);
  }

  if (nFrames > 1) {
    const invT = 1 / nFrames;
    for (let v = 0; v < nvox; v++) {
      meanMap[v] = Math.fround(meanMap[v] * invT);
    }
  }

  // Compute per-region projected white-matter summary on the temporal mean map (in prior orientation).
  const meanInPriorSpace = flipLR ? flipVolumeX(meanMap, dims) : meanMap;
  const regionStats = regionMeta.map((meta) => {
    if (meta.dropped) {
      return {
        id: meta.id,
        label: meta.label,
        gmVoxels: 0,
        templateGmVoxels: meta.templateGmVoxels,
        fovCoverage: meta.fovCoverage,
        meanMedianSignal: null,
        wmVoxels: 0,
        wmMeanProjected: null,
        wmPeakProjected: null,
        status: "dropped (outside FOV/mask)",
      };
    }

    const r = activeRegions[meta.activeIndex];
    const meanMedianSignal = sumRegionMedians[meta.activeIndex] / nFrames;
    let wmCount = 0;
    let wmSum = 0;
    let wmAbsPeak = 0;
    let wmPeak = 0;
    for (let i = 0; i < r.pmapIndices.length; i++) {
      const v = r.pmapIndices[i];
      if (sumPmap[v] === 0 || (outMask && !outMask[v])) continue;
      const val = meanInPriorSpace[v];
      wmCount++;
      wmSum += val;
      if (Math.abs(val) > wmAbsPeak) {
        wmAbsPeak = Math.abs(val);
        wmPeak = val;
      }
    }

    return {
      id: meta.id,
      label: meta.label,
      gmVoxels: meta.gmVoxels,
      templateGmVoxels: meta.templateGmVoxels,
      fovCoverage: meta.fovCoverage,
      meanMedianSignal,
      wmVoxels: wmCount,
      wmMeanProjected: wmCount > 0 ? wmSum / wmCount : null,
      wmPeakProjected: wmCount > 0 ? wmPeak : null,
      status: wmCount > 0 ? "ok" : "no prior coverage",
    };
  });

  // Output sumPmap in input orientation if flipLR so it overlays directly with outputData.
  const outSumPmap = flipLR ? flipVolumeX(sumPmap, dims) : sumPmap;

  return {
    outputData,
    meanMap,
    sumPmap: outSumPmap,
    regionStats,
    activeRegionCount: activeRegions.length,
    totalRegionCount: sortedRegions.length,
    droppedRegions,
    coveredVoxels,
    multiParcelVoxels,
    zeroCoverageVoxels,
  };
}
