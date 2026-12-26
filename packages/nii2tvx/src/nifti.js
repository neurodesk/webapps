// Pure, zero-dependency NIfTI-1 lesion reader, validator, binarizer and
// exact axis-flip/permutation reorienter for nii2tvx.
//
// Why this lives in JS rather than only in nii2tvx.c:
//  - Handles little- and big-endian NIfTI-1 and every scalar datatype (int8..float64)
//    plus scl_slope/scl_inter without rebuilding WASM.
//  - Rejects 4D volumes and continuous anatomical scans before scoring.
//  - Treats NaN/Inf as background and thresholds non-binary [0, 1] spline/probabilistic
//    lesion maps at > 0.5 with explicit user-visible notices.
//  - Reorients exact axis flips/permutations (such as RAS TemplateFlow/fMRIPrep masks
//    on the 182x218x182 MNI152NLin6Asym grid) to match the TVX atlas grid exactly.

const NIFTI1_HEADER_SIZE = 348;
const NIFTI1_VOX_OFFSET = 352;
const TVX_SIGNATURE = 0x0a585654; // "TVX\n"

const MAX_DISTINCT_TRACKED = 512;
const MAX_ALWAYS_DISCRETE_LABELS = 16;
const MAX_PROBABILISTIC_BRAIN_FRACTION = 0.12;

const DATATYPE_INFO = Object.freeze({
  2: { name: 'uint8', bpp: 1, read: (v, o) => v.getUint8(o) },
  4: { name: 'int16', bpp: 2, read: (v, o, le) => v.getInt16(o, le) },
  8: { name: 'int32', bpp: 4, read: (v, o, le) => v.getInt32(o, le) },
  16: { name: 'float32', bpp: 4, read: (v, o, le) => v.getFloat32(o, le) },
  64: { name: 'float64', bpp: 8, read: (v, o, le) => v.getFloat64(o, le) },
  256: { name: 'int8', bpp: 1, read: (v, o) => v.getInt8(o) },
  512: { name: 'uint16', bpp: 2, read: (v, o, le) => v.getUint16(o, le) },
  768: { name: 'uint32', bpp: 4, read: (v, o, le) => v.getUint32(o, le) },
  1024: { name: 'int64', bpp: 8, read: (v, o, le) => Number(v.getBigInt64(o, le)) },
  1280: { name: 'uint64', bpp: 8, read: (v, o, le) => Number(v.getBigUint64(o, le)) },
});

function closeEnough(a, b) {
  return Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(a));
}

function invertAffine4(m) {
  const [[a, b, c, tx], [d, e, f, ty], [g, h, i, tz]] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const r00 = (e * i - f * h) / det;
  const r01 = (c * h - b * i) / det;
  const r02 = (b * f - c * e) / det;
  const r10 = (f * g - d * i) / det;
  const r11 = (a * i - c * g) / det;
  const r12 = (c * d - a * f) / det;
  const r20 = (d * h - e * g) / det;
  const r21 = (b * g - a * h) / det;
  const r22 = (a * e - b * d) / det;
  return [
    [r00, r01, r02, -(r00 * tx + r01 * ty + r02 * tz)],
    [r10, r11, r12, -(r10 * tx + r11 * ty + r12 * tz)],
    [r20, r21, r22, -(r20 * tx + r21 * ty + r22 * tz)],
    [0, 0, 0, 1],
  ];
}

function multiplyAffine4(a, b) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r][c] = (
        a[r][0] * b[0][c]
        + a[r][1] * b[1][c]
        + a[r][2] * b[2][c]
        + a[r][3] * (c === 3 ? 1 : 0)
      );
    }
  }
  return out;
}

function applyAffine(m, x, y, z) {
  return [
    m[0][0] * x + m[0][1] * y + m[0][2] * z + m[0][3],
    m[1][0] * x + m[1][1] * y + m[1][2] * z + m[1][3],
    m[2][0] * x + m[2][1] * y + m[2][2] * z + m[2][3],
  ];
}

function orientationCode(affine) {
  const pos = ['R', 'A', 'S'];
  const neg = ['L', 'P', 'I'];
  let code = '';
  for (let col = 0; col < 3; col += 1) {
    let bestRow = 0;
    let bestVal = Math.abs(affine[0][col]);
    for (let row = 1; row < 3; row += 1) {
      const val = Math.abs(affine[row][col]);
      if (val > bestVal) {
        bestVal = val;
        bestRow = row;
      }
    }
    code += affine[bestRow][col] >= 0 ? pos[bestRow] : neg[bestRow];
  }
  return code;
}

/** Read target grid { dim, sform } from an uncompressed TVX atlas buffer. */
export function parseTvxHeader(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < 68) throw new Error('Not a valid TVX file.');
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (view.getUint32(0, true) !== TVX_SIGNATURE) throw new Error('Not a valid TVX file.');
  const dim = [view.getUint32(4, true), view.getUint32(8, true), view.getUint32(12, true)];
  const readRow = (offset) => [
    view.getFloat32(offset, true),
    view.getFloat32(offset + 4, true),
    view.getFloat32(offset + 8, true),
    view.getFloat32(offset + 12, true),
  ];
  const sform = [readRow(16), readRow(32), readRow(48), [0, 0, 0, 1]];
  return { dim, sform };
}

/**
 * Parse an uncompressed NIfTI-1 image (little- or big-endian, any scalar datatype).
 * Rejects 4D volumes and inactive sform headers unless allowInactiveSform is true.
 */
export function parseNifti1(bytes, { allowInactiveSform = false, allow4D = false } = {}) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < NIFTI1_HEADER_SIZE) {
    throw new Error('Not a valid NIfTI-1 image.');
  }
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let littleEndian;
  if (view.getInt32(0, true) === NIFTI1_HEADER_SIZE) {
    littleEndian = true;
  } else if (view.getInt32(0, false) === NIFTI1_HEADER_SIZE) {
    littleEndian = false;
  } else {
    throw new Error('Not a valid NIfTI-1 image.');
  }

  const dim = [];
  for (let i = 0; i < 8; i += 1) {
    dim.push(view.getInt16(40 + i * 2, littleEndian));
  }
  const ndim = dim[0];
  if (ndim < 3 || ndim > 7 || dim[1] < 1 || dim[2] < 1 || dim[3] < 1) {
    throw new Error('Bad image dimensions in NIfTI header.');
  }
  const is4D = (ndim >= 4 && dim[4] > 1) || (ndim >= 5 && dim[5] > 1);
  if (is4D && !allow4D) {
    const extra = ndim >= 4 && dim[4] > 1 ? dim[4] : dim[5];
    throw new Error(
      `4D lesion files (${dim[1]} × ${dim[2]} × ${dim[3]} × ${extra}) are not supported. Extract a single 3D volume first.`,
    );
  }

  const datatype = view.getInt16(70, littleEndian);
  const dtype = DATATYPE_INFO[datatype];
  if (!dtype) {
    throw new Error(`Unsupported NIfTI datatype ${datatype}.`);
  }

  const voxOffset = view.getFloat32(108, littleEndian);
  const sclSlope = view.getFloat32(112, littleEndian);
  const sclInter = view.getFloat32(116, littleEndian);
  const sformCode = view.getInt16(254, littleEndian);

  if (!allowInactiveSform && sformCode <= 0) {
    throw new Error('NIfTI header has an inactive sform (sto_xyz); cannot verify atlas grid alignment.');
  }

  const readRow = (offset) => [
    view.getFloat32(offset, littleEndian),
    view.getFloat32(offset + 4, littleEndian),
    view.getFloat32(offset + 8, littleEndian),
    view.getFloat32(offset + 12, littleEndian),
  ];
  const sform = [readRow(280), readRow(296), readRow(312), [0, 0, 0, 1]];

  const nvox = dim[1] * dim[2] * dim[3];
  if (!Number.isFinite(voxOffset) || voxOffset < NIFTI1_HEADER_SIZE || voxOffset + nvox * dtype.bpp > u8.byteLength) {
    throw new Error('Truncated NIfTI image.');
  }

  const useScaling = Number.isFinite(sclSlope) && sclSlope !== 0 && (sclSlope !== 1 || (Number.isFinite(sclInter) && sclInter !== 0));
  const inter = Number.isFinite(sclInter) ? sclInter : 0;
  const data = new Float32Array(nvox);
  const base = Math.trunc(voxOffset);
  const { bpp, read } = dtype;

  if (littleEndian && !useScaling && datatype === 2) {
    for (let i = 0; i < nvox; i += 1) data[i] = u8[base + i];
  } else if (useScaling) {
    for (let i = 0; i < nvox; i += 1) {
      data[i] = read(view, base + i * bpp, littleEndian) * sclSlope + inter;
    }
  } else {
    for (let i = 0; i < nvox; i += 1) {
      data[i] = read(view, base + i * bpp, littleEndian);
    }
  }

  return {
    dims: [dim[1], dim[2], dim[3]],
    sform,
    sformCode,
    datatype,
    littleEndian,
    is4D,
    data,
  };
}

/**
 * Inspect voxel intensities of a decoded volume to distinguish binary lesion masks,
 * discrete label maps, spline-resampled / [0, 1] probabilistic masks, and continuous scans.
 */
export function inspectLesionData(data) {
  const distinctPositive = new Set();
  let allIntegers = true;
  let positiveCount = 0;
  let negativeCount = 0;
  let aboveHalf = 0;
  let nanCount = 0;
  let minFinite = Infinity;
  let maxPositive = -Infinity;

  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    if (!Number.isFinite(v)) {
      nanCount += 1;
      continue;
    }
    if (v < minFinite) minFinite = v;
    if (Math.abs(v) <= 1e-4) continue;
    if (v < 0) {
      negativeCount += 1;
      continue;
    }
    positiveCount += 1;
    if (v > 0.5) aboveHalf += 1;
    if (v > maxPositive) maxPositive = v;
    const rounded = Math.round(v);
    if (Math.abs(v - rounded) >= 1e-4) {
      allIntegers = false;
    }
    if (distinctPositive.size < MAX_DISTINCT_TRACKED) {
      distinctPositive.add(allIntegers ? rounded : v);
    }
  }

  const nonZeroCount = positiveCount + negativeCount;
  if (positiveCount === 0) {
    return {
      kind: 'empty',
      labels: [],
      positiveCount,
      negativeCount,
      nonZeroCount,
      aboveHalf,
      nanCount,
      minFinite: Number.isFinite(minFinite) ? minFinite : 0,
      maxPositive: 0,
    };
  }
  if (distinctPositive.size === 1) {
    return {
      kind: 'binary',
      labels: [...distinctPositive],
      positiveCount,
      negativeCount,
      nonZeroCount,
      aboveHalf,
      nanCount,
      minFinite,
      maxPositive,
    };
  }
  const isDiscreteMultiLabel = allIntegers && (
    distinctPositive.size <= MAX_ALWAYS_DISCRETE_LABELS
    || (
      distinctPositive.size < MAX_DISTINCT_TRACKED
      && distinctPositive.size <= positiveCount * 0.25
      && (distinctPositive.size <= 64 || positiveCount <= data.length * 0.25)
    )
  );
  if (isDiscreteMultiLabel) {
    return {
      kind: 'discrete',
      labels: [...distinctPositive].sort((a, b) => a - b),
      positiveCount,
      negativeCount,
      nonZeroCount,
      aboveHalf,
      nanCount,
      minFinite,
      maxPositive,
    };
  }
  const looksSplineOrProb = (
    maxPositive >= 0.5
    && maxPositive <= 1.5
    && minFinite >= -0.5
    && aboveHalf > 0
    && aboveHalf <= Math.ceil(data.length * MAX_PROBABILISTIC_BRAIN_FRACTION)
  );
  return {
    kind: looksSplineOrProb ? 'probabilistic' : 'continuous',
    labels: [],
    positiveCount,
    negativeCount,
    nonZeroCount,
    aboveHalf,
    nanCount,
    minFinite,
    maxPositive,
  };
}

/**
 * Check whether src and dst share the exact same physical voxel centres up to
 * an axis permutation and/or axis flip. Returns null when grids differ.
 */
export function matchAxisReorientation(srcDims, srcAffine, dstDims, dstAffine) {
  let exactIdentity = srcDims[0] === dstDims[0] && srcDims[1] === dstDims[1] && srcDims[2] === dstDims[2];
  if (exactIdentity) {
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        if (!closeEnough(srcAffine[r][c], dstAffine[r][c])) {
          exactIdentity = false;
          break;
        }
      }
      if (!exactIdentity) break;
    }
  }
  if (exactIdentity) {
    return { identity: true, perm: [0, 1, 2], sign: [1, 1, 1], description: '' };
  }

  const invSrc = invertAffine4(srcAffine);
  if (!invSrc) return null;
  const m = multiplyAffine4(invSrc, dstAffine);

  const perm = [-1, -1, -1];
  const sign = [0, 0, 0];
  const usedRows = new Set();

  for (let col = 0; col < 3; col += 1) {
    let bestRow = -1;
    let bestAbs = 0;
    for (let row = 0; row < 3; row += 1) {
      const val = Math.abs(m[row][col]);
      if (val > bestAbs) {
        bestAbs = val;
        bestRow = row;
      }
    }
    if (bestRow < 0 || usedRows.has(bestRow) || Math.abs(bestAbs - 1) > 1e-3) return null;
    for (let row = 0; row < 3; row += 1) {
      if (row !== bestRow && Math.abs(m[row][col]) > 1e-3) return null;
    }
    usedRows.add(bestRow);
    perm[col] = bestRow;
    sign[col] = m[bestRow][col] > 0 ? 1 : -1;
    if (srcDims[bestRow] !== dstDims[col]) return null;
    const expectedOffset = sign[col] > 0 ? 0 : srcDims[bestRow] - 1;
    if (Math.abs(m[bestRow][3] - expectedOffset) > 0.02) return null;
  }

  // Verify every volume corner maps to the same physical RAS coordinate.
  for (const dx of [0, dstDims[0] - 1]) {
    for (const dy of [0, dstDims[1] - 1]) {
      for (const dz of [0, dstDims[2] - 1]) {
        const d = [dx, dy, dz];
        const s = [0, 0, 0];
        for (let c = 0; c < 3; c += 1) {
          const r = perm[c];
          s[r] = sign[c] > 0 ? d[c] : srcDims[r] - 1 - d[c];
        }
        const pa = applyAffine(srcAffine, s[0], s[1], s[2]);
        const pb = applyAffine(dstAffine, dx, dy, dz);
        if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]) > 0.05) {
          return null;
        }
      }
    }
  }

  const fromCode = orientationCode(srcAffine);
  const toCode = orientationCode(dstAffine);
  const description = fromCode !== toCode ? `${fromCode} to ${toCode}` : 'axis order';
  return { identity: false, perm, sign, description };
}

function reorientBinaryMask(mask, srcDims, dstDims, perm, sign) {
  const [sxN, syN] = srcDims;
  const [dxN, dyN, dzN] = dstDims;
  const sxy = sxN * syN;
  const out = new Uint8Array(dxN * dyN * dzN);
  const s = [0, 0, 0];

  for (let dz = 0; dz < dzN; dz += 1) {
    const szIdx = perm[2];
    s[szIdx] = sign[2] > 0 ? dz : srcDims[szIdx] - 1 - dz;
    const dstZ = dz * dxN * dyN;
    for (let dy = 0; dy < dyN; dy += 1) {
      const syIdx = perm[1];
      s[syIdx] = sign[1] > 0 ? dy : srcDims[syIdx] - 1 - dy;
      const dstYZ = dstZ + dy * dxN;
      const sxIdx = perm[0];
      const sxSign = sign[0];
      const sxMax = srcDims[sxIdx] - 1;
      for (let dx = 0; dx < dxN; dx += 1) {
        s[sxIdx] = sxSign > 0 ? dx : sxMax - dx;
        out[dstYZ + dx] = mask[s[0] + s[1] * sxN + s[2] * sxy];
      }
    }
  }
  return out;
}

/** Serialize a binary Uint8Array mask as an uncompressed little-endian NIfTI-1 buffer. */
export function writeUint8Nifti1(mask, dims, sform) {
  const out = new Uint8Array(NIFTI1_VOX_OFFSET + mask.length);
  const view = new DataView(out.buffer);
  view.setInt32(0, NIFTI1_HEADER_SIZE, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, dims[0], true);
  view.setInt16(44, dims[1], true);
  view.setInt16(46, dims[2], true);
  view.setInt16(48, 1, true);
  view.setInt16(70, 2, true); // DT_UINT8
  view.setInt16(72, 8, true); // bitpix
  view.setFloat32(76, 1, true);
  for (let a = 0; a < 3; a += 1) {
    const sp = Math.hypot(sform[0][a], sform[1][a], sform[2][a]);
    view.setFloat32(80 + a * 4, sp, true);
  }
  view.setFloat32(108, NIFTI1_VOX_OFFSET, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setInt16(254, 4, true); // sform_code = MNI_152
  for (let c = 0; c < 4; c += 1) {
    view.setFloat32(280 + c * 4, sform[0][c], true);
    view.setFloat32(296 + c * 4, sform[1][c], true);
    view.setFloat32(312 + c * 4, sform[2][c], true);
  }
  out[344] = 0x6e; // 'n'
  out[345] = 0x2b; // '+'
  out[346] = 0x31; // '1'
  out[347] = 0x00;
  out.set(mask, NIFTI1_VOX_OFFSET);
  return out;
}

/**
 * Validate, binarize (ignoring NaN and thresholding spline/probabilistic [0, 1] maps at > 0.5),
 * and optionally reorient an axis-flipped/permuted NIfTI-1 lesion mask to match targetGrid.
 */
export function prepareLesionNifti(bytes, targetGrid = null) {
  const parsed = parseNifti1(bytes);
  const info = inspectLesionData(parsed.data);
  const warnings = [];
  const notices = [];

  if (info.kind === 'continuous') {
    throw new Error(
      `This file has continuous intensities (${info.minFinite.toFixed(1)} to ${info.maxPositive.toFixed(1)}) rather than a binary lesion mask. Choose a binary (or 0–1 probabilistic) lesion mask, not an anatomical scan.`,
    );
  }

  let thresholded = false;
  let writtenCount = 0;
  const binary = new Uint8Array(parsed.data.length);
  if (info.kind === 'probabilistic') {
    thresholded = true;
    for (let i = 0; i < parsed.data.length; i += 1) {
      const v = parsed.data[i];
      if (Number.isFinite(v) && v > 0.5) {
        binary[i] = 1;
        writtenCount += 1;
      }
    }
    warnings.push(
      `Non-binary lesion map (${info.minFinite.toFixed(2)} to ${info.maxPositive.toFixed(2)}); thresholded at > 0.5 (${info.aboveHalf.toLocaleString()} of ${info.nonZeroCount.toLocaleString()} non-zero voxels kept).`,
    );
  } else if (info.kind === 'binary' || info.kind === 'discrete') {
    for (let i = 0; i < parsed.data.length; i += 1) {
      const v = parsed.data[i];
      if (Number.isFinite(v) && v > 1e-4) {
        binary[i] = 1;
        writtenCount += 1;
      }
    }
    if (info.kind === 'discrete') {
      const labelText = info.labels.length <= 16
        ? info.labels.join(', ')
        : `${info.labels.length} labels: ${info.labels[0]}..${info.labels[info.labels.length - 1]}`;
      warnings.push(
        `Lesion mask contains multiple discrete labels (${labelText}); all non-zero labels were included.`,
      );
    }
  }

  if (info.kind === 'empty' || writtenCount === 0) {
    warnings.push('The lesion mask has no lesion voxels; every bundle is scored 0.');
  }

  if (info.nanCount > 0) {
    warnings.push(`Ignored ${info.nanCount.toLocaleString()} NaN/non-finite background voxels in lesion mask.`);
  }

  let outMask = binary;
  let outDims = parsed.dims;
  let outSform = parsed.sform;
  let reoriented = false;

  if (targetGrid) {
    const match = matchAxisReorientation(parsed.dims, parsed.sform, targetGrid.dim, targetGrid.sform);
    if (!match) {
      throw new Error(
        `NIfTI and TVX grids differ (dim ${parsed.dims.join(' × ')} vs ${targetGrid.dim.join(' × ')}, sto_xyz mismatch).`,
      );
    }
    if (!match.identity) {
      outMask = reorientBinaryMask(binary, parsed.dims, targetGrid.dim, match.perm, match.sign);
      outDims = targetGrid.dim;
      outSform = targetGrid.sform;
      reoriented = true;
      notices.push(`Reoriented lesion mask (${match.description}) to match the atlas grid.`);
    }
  }

  return {
    nii: writeUint8Nifti1(outMask, outDims, outSform),
    warnings,
    notices,
    info,
    thresholded,
    reoriented,
  };
}
