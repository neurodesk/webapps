// Extended MRSI study ingest & lazy File.slice() voxel streaming:
// - Lazy uncompressed NIfTI-MRS (NIfTI-1 / NIfTI-2, multi-GB friendly, DIM_COIL / DIM_DYN, 1H / 31P / 2H)
// - Lazy Siemens Enhanced (XA) and Classic (VE, CSA) MR Spectroscopy DICOM MRSI
// - Pre-fitted LCModel .coord grid folders (preserving PPMGAP excised windows)
// - 2H Deuterium Metabolic Imaging (DMI) COMPLEX64 NIfTI + JSON sidecar (single or multi-repetition)
// Pure JS (uses fflate for gzip and @neurodesk/webapp-components/file-io for NIfTI scalar loading).

import { gunzipSync } from "fflate";
import { parseNiftiHeader, readNiftiImageData } from "@neurodesk/webapp-components/file-io";
import { parseCoord, presentRows } from "./lcmodel-io.js";
import { aggregateMrsiMaps, MRSI_VOXEL_STATUS } from "./mrsi.js";
import {
  defaultRefPpm,
  fftComplex,
  fftShift,
  fieldStrengthT,
  parseNucleus,
} from "./mrsi-analysis.js";

const TEXT_DEC = new TextDecoder("latin1");
const UTF8_DEC = new TextDecoder("utf-8");

/** Detect gzip magic bytes (0x1f 0x8b) and decompress when needed. */
export function maybeGunzip(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
    return gunzipSync(u8);
  }
  return u8;
}

/** True when `bytes` is a NIfTI-1 file with COMPLEX64 (datatype 32). */
export function isComplex64Nifti(bytes) {
  try {
    const raw = maybeGunzip(bytes);
    if (raw.byteLength < 76) return false;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const little = dv.getInt32(0, true) === 348;
    if (!little && dv.getInt32(0, false) !== 348) return false;
    return dv.getInt16(70, little) === 32;
  } catch {
    return false;
  }
}

/**
 * Read spatial dimensions and mm-scaled world affine from ANY NIfTI-1 or NIfTI-2
 * file header (including complex NIfTI-MRS cubes with datatype 32/1792) without
 * decoding the voxel payload.
 */
export function readNiftiGridGeometry(bytes, name = "volume.nii") {
  const raw = maybeGunzip(bytes);
  if (raw.byteLength < 348) throw new Error(`${name}: file is too small to be a NIfTI volume.`);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const sLE = dv.getInt32(0, true);
  const sBE = dv.getInt32(0, false);
  const isN2 = sLE === 540 || sBE === 540;
  const isN1 = sLE === 348 || sBE === 348;
  if (!isN1 && !isN2) throw new Error(`${name}: not a recognized NIfTI-1 or NIfTI-2 header.`);
  const little = isN2 ? sLE === 540 : sLE === 348;
  let dims;
  let affine;
  let sformCode = 0;
  let qformCode = 0;
  let xyzScale = 1;
  if (isN2) {
    if (raw.byteLength < 540) throw new Error(`${name}: truncated NIfTI-2 header.`);
    dims = [
      Number(dv.getBigInt64(24, little)),
      Number(dv.getBigInt64(32, little)),
      Number(dv.getBigInt64(40, little)),
    ];
    qformCode = dv.getInt32(344, little);
    sformCode = dv.getInt32(348, little);
    xyzScale = xyztScales(dv.getInt32(500, little) & 0x07).xyzScale;
    const pix = [
      Math.abs(dv.getFloat64(112, little)) || 1,
      Math.abs(dv.getFloat64(120, little)) || 1,
      Math.abs(dv.getFloat64(128, little)) || 1,
    ];
    if (sformCode > 0) {
      affine = scaleAffineXyz([
        [dv.getFloat64(400, little), dv.getFloat64(408, little), dv.getFloat64(416, little), dv.getFloat64(424, little)],
        [dv.getFloat64(432, little), dv.getFloat64(440, little), dv.getFloat64(448, little), dv.getFloat64(456, little)],
        [dv.getFloat64(464, little), dv.getFloat64(472, little), dv.getFloat64(480, little), dv.getFloat64(488, little)],
        [0, 0, 0, 1],
      ], xyzScale);
    } else if (qformCode > 0) {
      const qfac = dv.getFloat64(104, little) < 0 ? -1 : 1;
      affine = scaleAffineXyz(qformAffine(
        qfac, pix,
        dv.getFloat64(352, little), dv.getFloat64(360, little), dv.getFloat64(368, little),
        [dv.getFloat64(376, little), dv.getFloat64(384, little), dv.getFloat64(392, little)],
      ), xyzScale);
    } else {
      affine = scaleAffineXyz([
        [pix[0], 0, 0, 0],
        [0, pix[1], 0, 0],
        [0, 0, pix[2], 0],
        [0, 0, 0, 1],
      ], xyzScale);
    }
  } else {
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + Math.min(raw.byteLength, 512));
    const header = parseNiftiHeader(ab);
    dims = [header.nx, header.ny, header.nz];
    qformCode = dv.getInt16(252, little);
    sformCode = dv.getInt16(254, little);
    xyzScale = xyztScales(raw.byteLength > 123 ? (raw[123] & 0x07) : 0).xyzScale;
    affine = scaleAffineXyz(header.affine.map((row) => Array.from(row)), xyzScale);
  }
  if (!dims.every((d) => Number.isInteger(d) && d >= 1)) {
    throw new Error(`${name}: invalid spatial dimensions (${dims.join("×")}).`);
  }
  return {
    name,
    dims,
    affine,
    sform: affine,
    qform: affine,
    sformCode: sformCode || 1,
    qformCode: qformCode || 1,
    voxelSizeMm: colNorms(affine),
    sourceNiftiVersion: isN2 ? 2 : 1,
    source: `Reference NIfTI (${name})`,
    synthetic: false,
  };
}

/** Decode a NIfTI-1 (.nii or .nii.gz) scalar volume using the shared file-io parser. */
export function loadNiftiScalarVolume(bytes, name = "volume.nii") {
  const raw = maybeGunzip(bytes);
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const header = parseNiftiHeader(ab);
  const { data: typed } = readNiftiImageData(ab);
  const count = header.nx * header.ny * header.nz;
  const data = new Float32Array(count);
  for (let i = 0; i < count; i += 1) data[i] = typed[i];
  // Convert NIfTI-1 spatial units (xyzt_units bits 0..2) to mm so masks/B0 maps
  // stored in meters or micrometers align with mm-scaled MRSI affines.
  const { xyzScale } = xyztScales(raw.byteLength > 123 ? (raw[123] & 0x07) : 0);
  const affine = scaleAffineXyz(header.affine.map((row) => Array.from(row)), xyzScale);
  return {
    name,
    dims: [header.nx, header.ny, header.nz],
    affine,
    data,
    datatype: header.datatype,
    descrip: header.descrip ?? "",
  };
}

/**
 * Format a single FID-A-convention complex FID as an LCModel `.RAW` file.
 * Matches `exes/fida/src/io/lcm.rs`: writes `(re, -im)` of the FID-A FID.
 */
export function formatLcmodelRaw(fidRe, fidIm, {
  id = "voxel",
  hzpppm = 123.25,
  deltat = 0.0005,
  teMs = 30,
  sequence = "CSI",
  volume = 1,
} = {}) {
  const lines = [
    " $SEQPAR",
    ` hzpppm = ${Number(hzpppm).toPrecision(8)}`,
    ` echot = ${Number(teMs || 30).toPrecision(6)}`,
    ` dwellTime = ${Number(deltat).toPrecision(8)}`,
    ` seq = '${String(sequence || "CSI").replace(/'/g, "")}'`,
    " $END",
    " $NMID",
    ` id = '${String(id).replace(/'/g, "").slice(0, 60)}'`,
    " fmtdat = '(2E15.6)'",
    ` volume = ${Number(volume) || 1}`,
    " tramp = 1.0",
    " $END",
  ];
  for (let i = 0; i < fidRe.length; i += 1) {
    lines.push(` ${fidRe[i].toExponential(6).padStart(14)} ${(-fidIm[i]).toExponential(6).padStart(14)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Build an exact `fftshift(ifft(fid))` MRS ppm axis (high -> low ppm):
 * matches `exes/fida/src/mrsi/mod.rs:ppm_axis`, placing 0 Hz (`refPpm`)
 * exactly at index `Math.floor(nPts / 2)` for both even and odd point counts.
 */
export function buildPpmAxis(nPts, spectralWidthHz, frequencyMhz, refPpm) {
  const n = Math.max(1, nPts);
  const ppm = new Float32Array(n);
  const swPpm = frequencyMhz > 0 ? spectralWidthHz / frequencyMhz : 10;
  const mid = Math.floor(n / 2);
  const step = swPpm / n;
  for (let k = 0; k < n; k += 1) {
    ppm[k] = refPpm - (k - mid) * step;
  }
  return ppm;
}

/**
 * Compute FID-A spectrum `{ ppm, real, imag } = fftshift(ifft(fid))` from a
 * FID-A-convention time-domain complex FID (matches `fida::spectra::spec_of`).
 */
export function fidToSpectrum(fidRe, fidIm, { spectralWidthHz, frequencyMhz, refPpm } = {}) {
  const n = fidRe.length;
  const ft = fftComplex(fidRe, fidIm, true);
  return {
    ppm: buildPpmAxis(n, spectralWidthHz, frequencyMhz, refPpm),
    real: fftShift(ft.real),
    imag: fftShift(ft.imag),
  };
}

/** Read a byte slice from a browser File/Blob or Node Buffer/Uint8Array wrapper. */
async function readSlice(source, start, end) {
  const lo = Math.max(0, start);
  const hi = Math.min(source.size ?? source.byteLength, end);
  if (typeof source.slice === "function" && typeof source.arrayBuffer === "function") {
    const ab = await source.slice(lo, hi).arrayBuffer();
    return new Uint8Array(ab);
  }
  if (source instanceof Uint8Array) return source.subarray(lo, hi);
  if (source instanceof ArrayBuffer) return new Uint8Array(source, lo, hi - lo);
  if (source?.bytes instanceof Uint8Array) return source.bytes.subarray(lo, hi);
  throw new Error("Unsupported binary source for lazy slice read.");
}

function sourceSize(source) {
  return source?.size ?? source?.byteLength ?? source?.bytes?.byteLength ?? 0;
}

function qformAffine(qfac, pixdim, qb, qc, qd, qoffset) {
  const qa = Math.sqrt(Math.max(0, 1 - (qb * qb + qc * qc + qd * qd)));
  const r00 = qa * qa + qb * qb - qc * qc - qd * qd;
  const r01 = 2 * (qb * qc - qa * qd);
  const r02 = 2 * (qb * qd + qa * qc);
  const r10 = 2 * (qb * qc + qa * qd);
  const r11 = qa * qa + qc * qc - qb * qb - qd * qd;
  const r12 = 2 * (qc * qd - qa * qb);
  const r20 = 2 * (qb * qd - qa * qc);
  const r21 = 2 * (qc * qd + qa * qb);
  const r22 = qa * qa + qd * qd - qb * qb - qc * qc;
  const sx = pixdim[0] || 1;
  const sy = pixdim[1] || 1;
  const sz = (pixdim[2] || 1) * (qfac < 0 ? -1 : 1);
  return [
    [r00 * sx, r01 * sy, r02 * sz, qoffset[0]],
    [r10 * sx, r11 * sy, r12 * sz, qoffset[1]],
    [r20 * sx, r21 * sy, r22 * sz, qoffset[2]],
    [0, 0, 0, 1],
  ];
}

function colNorms(affine) {
  return [0, 1, 2].map((c) => Math.hypot(affine[0][c], affine[1][c], affine[2][c]) || 1);
}

/** Decode NIfTI xyzt_units spatial/temporal scale factors matching exes/fida/src/mrsi/niimrs.rs. */
function xyztScales(xyztUnits) {
  const xyzCode = xyztUnits & 0x07;
  let xyzScale = 1.0;
  if (xyzCode === 0 || xyzCode === 2) xyzScale = 1.0;
  else if (xyzCode === 1) xyzScale = 1000.0;
  else if (xyzCode === 3) xyzScale = 1e-3;
  else throw new Error(`Unsupported NIfTI spatial unit code ${xyzCode}.`);

  const tCode = xyztUnits & 0x38;
  let tScale = 1.0;
  if (tCode === 0 || tCode === 8) tScale = 1.0;
  else if (tCode === 16) tScale = 1e-3;
  else if (tCode === 24) tScale = 1e-6;
  else throw new Error(`Unsupported NIfTI temporal unit code ${tCode} (expected seconds, ms, or us).`);

  return { xyzScale, tScale };
}

function scaleAffineXyz(affine, scale) {
  if (!affine || Math.abs(scale - 1.0) <= 1e-15) return affine;
  return [
    affine[0].map((v) => v * scale),
    affine[1].map((v) => v * scale),
    affine[2].map((v) => v * scale),
    [0, 0, 0, 1],
  ];
}

function affinesMatch(a, b, linTol = 1e-4, transTol = 1e-3) {
  if (!a || !b) return a === b;
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      const tol = c === 3 ? transTol : linTol;
      if (Math.abs((a[r]?.[c] ?? 0) - (b[r]?.[c] ?? 0)) > tol) return false;
    }
  }
  return true;
}

/**
 * Compute a real metabolite-band SNR & lipid-ratio auto-mask for a lazy 1H MRSI
 * cube so lazy fitting honors `snrThreshold` and `excludeLipids`.
 * Streams contiguous slabs via `cube.streamAllVoxels` when available to avoid
 * per-sample slice overhead on large files.
 */
export async function computeLazyMrsiMask(cube, { snrThreshold = null, excludeLipids = false, maxLipidRatio = 5.0, signal = null } = {}) {
  const [nx, ny, nz] = cube.dims;
  const total = nx * ny * nz;
  const snr = new Float32Array(total);
  const lipidRatio = new Float32Array(total);
  const isZero = new Uint8Array(total);
  const selected = new Array(total).fill(false);
  const reasons = new Array(total).fill("low_snr");

  const ppmAxis = buildPpmAxis(
    cube.nPts,
    cube.header?.spectralWidthHz ?? 2000,
    cube.header?.hzpppm ?? 123.25,
    cube.header?.refPpm ?? defaultRefPpm(cube.nucleus),
  );
  const metabBins = [];
  const lipidBins = [];
  const fidaNoiseBins = [];
  const wideNoiseBins = [];
  for (let k = 0; k < ppmAxis.length; k += 1) {
    const p = ppmAxis[k];
    if (p >= 1.8 && p <= 3.4) metabBins.push(k);
    if (p >= 0.9 && p <= 1.6) lipidBins.push(k);
    if (p >= -2.0 && p <= 0.0) fidaNoiseBins.push(k);
    if (p < 0.2 || p > 6.5) wideNoiseBins.push(k);
  }
  const activeNoiseBins = fidaNoiseBins.length >= 16 ? fidaNoiseBins : (wideNoiseBins.length >= 4 ? wideNoiseBins : null);

  function scoreVoxel(idx, fidRe, fidIm, spec) {
    if (fidRe && fidIm) {
      let maxMag = 0;
      for (let t = 0; t < fidRe.length; t += 1) {
        const m = Math.hypot(fidRe[t], fidIm[t]);
        if (m > maxMag) maxMag = m;
      }
      if (!(maxMag > 1e-12) || !Number.isFinite(maxMag)) {
        isZero[idx] = 1;
        return;
      }
    }
    const sp = spec ?? (cube.isFrequencyDomain
      ? { real: fidRe, imag: fidIm }
      : fidToSpectrum(fidRe, fidIm, {
          spectralWidthHz: cube.header?.spectralWidthHz ?? 2000,
          frequencyMhz: cube.header?.hzpppm ?? 123.25,
          refPpm: cube.header?.refPpm ?? defaultRefPpm(cube.nucleus),
        }));
    const { real, imag } = sp;
    if (!real?.length) {
      isZero[idx] = 1;
      return;
    }
    let metabPeak = 0;
    for (let i = 0; i < metabBins.length; i += 1) {
      const k = metabBins[i];
      const mag = Math.hypot(real[k], imag ? imag[k] : 0);
      if (mag > metabPeak) metabPeak = mag;
    }
    let lipidPeak = 0;
    for (let i = 0; i < lipidBins.length; i += 1) {
      const k = lipidBins[i];
      const mag = Math.hypot(real[k], imag ? imag[k] : 0);
      if (mag > lipidPeak) lipidPeak = mag;
    }
    let noiseSd = 0;
    if (activeNoiseBins) {
      const nB = activeNoiseBins.length;
      let sum = 0;
      for (let i = 0; i < nB; i += 1) sum += real[activeNoiseBins[i]];
      const mean = sum / nB;
      let varSum = 0;
      for (let i = 0; i < nB; i += 1) {
        const d = real[activeNoiseBins[i]] - mean;
        varSum += d * d;
      }
      noiseSd = Math.sqrt(varSum / (nB - 1));
    } else if (fidRe && fidIm && fidRe.length > 0) {
      // Match exes/fida/src/mrsi/mask.rs tail-noise fallback when spectral noise window is too small.
      const n = fidRe.length;
      const tail = Math.min(n, Math.max(16, Math.floor(n / 8)));
      const start = n - tail;
      let ss = 0;
      for (let t = start; t < n; t += 1) ss += fidRe[t] * fidRe[t] + fidIm[t] * fidIm[t];
      noiseSd = Math.sqrt(ss / (2 * tail)) * Math.sqrt(n);
    }
    if (noiseSd > 1e-30) {
      const vSnr = metabPeak / noiseSd;
      snr[idx] = Number.isFinite(vSnr) ? vSnr : 0;
    } else {
      snr[idx] = 0;
    }
    if (metabPeak > 1e-30) {
      const r = lipidPeak / metabPeak;
      lipidRatio[idx] = Number.isFinite(r) ? r : 0;
    } else {
      lipidRatio[idx] = 0;
    }
  }

  if (typeof cube.streamAllVoxels === "function") {
    await cube.streamAllVoxels((idx, fidRe, fidIm) => {
      scoreVoxel(idx, fidRe, fidIm, null);
    }, { signal });
  } else {
    for (let z = 0; z < nz; z += 1) {
      signal?.throwIfAborted();
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const idx = x + nx * (y + ny * z);
          const fid = typeof cube.readVoxelFid === "function" ? await cube.readVoxelFid(x, y, z) : null;
          if (fid) {
            scoreVoxel(idx, fid.real, fid.imag, null);
          } else {
            const spec = await cube.readVoxelSpectrum(x, y, z);
            scoreVoxel(idx, null, null, spec);
          }
        }
      }
    }
  }

  const pos = [];
  for (let i = 0; i < total; i += 1) {
    if (!isZero[i]) pos.push(snr[i]);
  }
  pos.sort((a, b) => a - b);
  const p95 = pos.length ? pos[Math.round((pos.length - 1) * 0.95)] : 0;
  const effThr = Number.isFinite(snrThreshold) && snrThreshold >= 0
    ? snrThreshold
    : Math.max(5.0, 0.25 * p95);
  let selectedCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (isZero[i]) {
      reasons[i] = "zero";
      continue;
    }
    if (snr[i] < effThr) {
      reasons[i] = "low_snr";
      continue;
    }
    if (excludeLipids && lipidRatio[i] > maxLipidRatio) {
      reasons[i] = "lipid";
      continue;
    }
    selected[i] = true;
    reasons[i] = "selected";
    selectedCount += 1;
  }
  return {
    dims: [...cube.dims],
    totalVoxels: total,
    selectedCount,
    selected,
    snr: Array.from(snr),
    lipidRatio: Array.from(lipidRatio),
    inVoi: selected.slice(),
    reasons,
    effectiveSnrThreshold: effThr,
  };
}

// ---------------------------------------------------------------------------
// 1. Lazy File.slice() NIfTI-MRS multi-voxel reader (NIfTI-1 & NIfTI-2)
// ---------------------------------------------------------------------------

/**
 * Inspect an uncompressed NIfTI-MRS File/Blob lazily without loading the full
 * payload. Returns null if the file is not a multi-voxel complex NIfTI-MRS cube.
 * Matches `exes/fida/src/mrsi/niimrs.rs` conjugation, dimension validation, and
 * coil-combination rules bit-for-bit.
 */
export async function openLazyNiftiMrs(source, name = source?.name ?? "mrsi.nii") {
  const totalBytes = sourceSize(source);
  if (totalBytes < 352) return null;
  const probe = await readSlice(source, 0, Math.min(totalBytes, 65536));
  if (probe[0] === 0x1f && probe[1] === 0x8b) return null;

  const dv = new DataView(probe.buffer, probe.byteOffset, probe.byteLength);
  let version = 0;
  let little = true;
  if (dv.getInt32(0, true) === 348) { version = 1; little = true; }
  else if (dv.getInt32(0, false) === 348) { version = 1; little = false; }
  else if (dv.getInt32(0, true) === 540) { version = 2; little = true; }
  else if (dv.getInt32(0, false) === 540) { version = 2; little = false; }
  else return null;

  let dims;
  let pixdim;
  let datatype;
  let voxOffset;
  let qformCode;
  let sformCode;
  let xyztUnits = 0;
  let sform = null;
  let qform = null;
  let extStart;

  if (version === 1) {
    dims = Array.from({ length: 8 }, (_, k) => dv.getInt16(40 + k * 2, little));
    datatype = dv.getInt16(70, little);
    pixdim = Array.from({ length: 8 }, (_, k) => dv.getFloat32(76 + k * 4, little));
    voxOffset = Math.max(352, Math.round(dv.getFloat32(108, little)) || 352);
    xyztUnits = probe[123];
    qformCode = dv.getInt16(252, little);
    sformCode = dv.getInt16(254, little);
    if (sformCode > 0) {
      sform = [
        [dv.getFloat32(280, little), dv.getFloat32(284, little), dv.getFloat32(288, little), dv.getFloat32(292, little)],
        [dv.getFloat32(296, little), dv.getFloat32(300, little), dv.getFloat32(304, little), dv.getFloat32(308, little)],
        [dv.getFloat32(312, little), dv.getFloat32(316, little), dv.getFloat32(320, little), dv.getFloat32(324, little)],
        [0, 0, 0, 1],
      ];
    }
    if (qformCode > 0) {
      qform = qformAffine(
        pixdim[0] < 0 ? -1 : 1,
        [Math.abs(pixdim[1]) || 1, Math.abs(pixdim[2]) || 1, Math.abs(pixdim[3]) || 1],
        dv.getFloat32(256, little),
        dv.getFloat32(260, little),
        dv.getFloat32(264, little),
        [dv.getFloat32(268, little), dv.getFloat32(272, little), dv.getFloat32(276, little)],
      );
    }
    extStart = 352;
  } else {
    if (probe.byteLength < 544) return null;
    datatype = dv.getInt16(12, little);
    dims = Array.from({ length: 8 }, (_, k) => Number(dv.getBigInt64(16 + k * 8, little)));
    pixdim = Array.from({ length: 8 }, (_, k) => dv.getFloat64(104 + k * 8, little));
    voxOffset = Math.max(544, Number(dv.getBigInt64(168, little)) || 544);
    qformCode = dv.getInt32(344, little);
    sformCode = dv.getInt32(348, little);
    xyztUnits = dv.getInt32(500, little);
    if (sformCode > 0) {
      sform = [
        [dv.getFloat64(400, little), dv.getFloat64(408, little), dv.getFloat64(416, little), dv.getFloat64(424, little)],
        [dv.getFloat64(432, little), dv.getFloat64(440, little), dv.getFloat64(448, little), dv.getFloat64(456, little)],
        [dv.getFloat64(464, little), dv.getFloat64(472, little), dv.getFloat64(480, little), dv.getFloat64(488, little)],
        [0, 0, 0, 1],
      ];
    }
    if (qformCode > 0) {
      qform = qformAffine(
        pixdim[0] < 0 ? -1 : 1,
        [Math.abs(pixdim[1]) || 1, Math.abs(pixdim[2]) || 1, Math.abs(pixdim[3]) || 1],
        dv.getFloat64(352, little),
        dv.getFloat64(360, little),
        dv.getFloat64(368, little),
        [dv.getFloat64(376, little), dv.getFloat64(384, little), dv.getFloat64(392, little)],
      );
    }
    extStart = 544;
  }

  if (datatype !== 32 && datatype !== 1792) return null;
  const nd = Math.min(7, Math.max(1, dims[0] || 4));
  const nx = Math.max(1, dims[1] || 1);
  const ny = Math.max(1, dims[2] || 1);
  const nz = Math.max(1, dims[3] || 1);
  const nt = Math.max(1, dims[4] || 1);
  if (
    !Number.isSafeInteger(nx) || !Number.isSafeInteger(ny)
    || !Number.isSafeInteger(nz) || !Number.isSafeInteger(nt)
    || nx * ny * nz <= 1 || nt < 16
  ) return null;

  const MAX_LAZY_VOXELS = 2_000_000;
  const nVoxCheck = nx * ny * nz;
  if (!Number.isSafeInteger(nVoxCheck) || nVoxCheck > MAX_LAZY_VOXELS) {
    throw new Error(`${name}: NIfTI-MRS spatial grid (${nx}×${ny}×${nz}) exceeds supported voxel limit (${MAX_LAZY_VOXELS}).`);
  }
  if (!Number.isSafeInteger(voxOffset) || voxOffset < (version === 1 ? 352 : 544) || voxOffset > totalBytes) {
    throw new Error(`${name}: NIfTI-MRS has invalid vox_offset (${voxOffset}) for file size ${totalBytes}.`);
  }

  const fullHead = voxOffset <= probe.byteLength ? probe : await readSlice(source, 0, Math.min(totalBytes, voxOffset));
  const hdv = new DataView(fullHead.buffer, fullHead.byteOffset, fullHead.byteLength);
  let meta = null;
  const extFlagPos = version === 1 ? 348 : 540;
  if (fullHead.byteLength >= extStart && fullHead[extFlagPos] === 1) {
    let off = extStart;
    while (off + 8 <= Math.min(fullHead.byteLength, voxOffset)) {
      const esize = hdv.getInt32(off, little);
      const ecode = hdv.getInt32(off + 4, little);
      if (esize < 8 || off + esize > voxOffset) break;
      if (ecode === 44) {
        const raw = fullHead.subarray(off + 8, off + esize);
        const nul = raw.indexOf(0);
        const text = UTF8_DEC.decode(nul >= 0 ? raw.subarray(0, nul) : raw).trim();
        try { meta = JSON.parse(text); } catch { meta = null; }
        break;
      }
      off += esize;
    }
  }
  if (!meta) return null;

  const { xyzScale, tScale } = xyztScales(xyztUnits);
  sform = scaleAffineXyz(sform, xyzScale);
  qform = scaleAffineXyz(qform, xyzScale);
  const isKSpace = meta.kSpace === true || (Array.isArray(meta.kSpace) && meta.kSpace.some(Boolean));
  if (isKSpace) {
    throw new Error(`${name}: k-space NIfTI-MRS is not supported; reconstruct to spatial image space first.`);
  }

  // Validate dim_5..dim_7 strictly per NIfTI-MRS spec & exes/fida/src/mrsi/niimrs.rs
  const extraDims = [1, 1, 1];
  let coilAxis = -1;
  let dynAxis = -1;
  for (let k = 5; k <= nd; k += 1) {
    const sz = dims[k] ?? 1;
    if (sz <= 0) throw new Error(`${name}: NIfTI-MRS has a zero-length dim[${k}].`);
    extraDims[k - 5] = sz;
    if (sz <= 1) continue;
    const tag = typeof meta[`dim_${k}`] === "string" ? meta[`dim_${k}`] : "";
    if (tag === "DIM_COIL") {
      if (coilAxis >= 0) throw new Error(`${name}: duplicate DIM_COIL axes.`);
      coilAxis = k - 5;
    } else if (tag === "DIM_DYN") {
      if (dynAxis >= 0) throw new Error(`${name}: duplicate DIM_DYN axes.`);
      dynAxis = k - 5;
    } else if (!tag) {
      throw new Error(`${name}: dim_${k} has length ${sz} without a required NIfTI-MRS dimension tag (expected DIM_COIL or DIM_DYN).`);
    } else {
      throw new Error(`${name}: unsupported NIfTI-MRS higher dimension dim_${k} = ${tag} (size ${sz}); MRSI supports DIM_COIL and DIM_DYN only.`);
    }
  }
  const nCoils = coilAxis >= 0 ? extraDims[coilAxis] : 1;
  const nDyn = dynAxis >= 0 ? extraDims[dynAxis] : 1;

  const nucleus = parseNucleus(meta.ResonantNucleus);
  const rawFreq = Array.isArray(meta.SpectrometerFrequency) ? meta.SpectrometerFrequency[0] : meta.SpectrometerFrequency;
  const frequencyMhz = Number(rawFreq);
  if (!(frequencyMhz > 0 && Number.isFinite(frequencyMhz))) {
    throw new Error(`${name}: NIfTI-MRS header has no valid SpectrometerFrequency.`);
  }
  const scaledDt = pixdim[4] * tScale;
  const dwellS = scaledDt > 0 && Number.isFinite(scaledDt)
    ? scaledDt
    : (Number(meta.SpectralWidth) > 0 ? 1 / Number(meta.SpectralWidth) : 0);
  if (!(dwellS > 0 && Number.isFinite(dwellS))) {
    throw new Error(`${name}: NIfTI-MRS has invalid dwell time pixdim[4] = ${pixdim[4]}.`);
  }
  const spectralWidthHz = 1 / dwellS;
  const teMs = meta.EchoTime != null ? Number(meta.EchoTime) * 1000 : 0;
  const trMs = meta.RepetitionTime != null ? Number(meta.RepetitionTime) * 1000 : 0;
  const refPpm = defaultRefPpm(nucleus);
  const affine = sform ?? qform ?? [
    [(Math.abs(pixdim[1]) > 0 ? Math.abs(pixdim[1]) * xyzScale : 10), 0, 0, 0],
    [0, (Math.abs(pixdim[2]) > 0 ? Math.abs(pixdim[2]) * xyzScale : 10), 0, 0],
    [0, 0, (Math.abs(pixdim[3]) > 0 ? Math.abs(pixdim[3]) * xyzScale : 10), 0],
    [0, 0, 0, 1],
  ];
  const geometry = {
    affine,
    sform,
    qform,
    sformCode: sform ? sformCode : 0,
    qformCode: qform ? qformCode : 0,
    voxelSizeMm: colNorms(affine),
    sourceNiftiVersion: version,
    source: sform ? "NIfTI-MRS sform" : qform ? "NIfTI-MRS qform" : "NIfTI-MRS pixdim",
  };

  const bpe = datatype === 1792 ? 16 : 8;
  const nVox = nx * ny * nz;
  const totalSamples = nVox * nt * extraDims[0] * extraDims[1] * extraDims[2];
  const requiredBytes = totalSamples * bpe;
  if (!Number.isSafeInteger(requiredBytes) || voxOffset + requiredBytes > totalBytes) {
    throw new Error(`${name}: truncated NIfTI-MRS payload (need ${voxOffset + requiredBytes} bytes, file has ${totalBytes}).`);
  }
  const strides = [nVox * nt, nVox * nt * extraDims[0], nVox * nt * extraDims[0] * extraDims[1]];
  let residentBytes = null;
  let combinedSlabCache = null;
  const voxelCache = new Map();
  let cacheBytes = 0;
  const MAX_CACHE_BYTES = 16 * 1024 * 1024;
  // Only coalesce a single contiguous slice read when the span is <= 1 MiB.
  const MAX_COALESCED_SPAN = 1024 * 1024;
  const SLAB_READ_BYTES = 4 * 1024 * 1024;
  const SLAB_RAM_BUDGET = 32 * 1024 * 1024;
  const earlyLen = Math.min(nt, Math.max(1, Math.round(0.100 / dwellS)));

  // Read one complex sample in FID-A internal convention (conjugated on read, matching niimrs.rs:435).
  function decodeSample(view, byteOff) {
    const re = datatype === 1792 ? view.getFloat64(byteOff, little) : view.getFloat32(byteOff, little);
    const im = datatype === 1792 ? view.getFloat64(byteOff + bpe / 2, little) : view.getFloat32(byteOff + bpe / 2, little);
    return [re, -im];
  }

  async function readSingleSeries(base) {
    const outRe = new Float64Array(nt);
    const outIm = new Float64Array(nt);
    if (residentBytes) {
      const rdv = new DataView(residentBytes.buffer, residentBytes.byteOffset, residentBytes.byteLength);
      for (let t = 0; t < nt; t += 1) {
        const [re, im] = decodeSample(rdv, voxOffset + (base + t * nVox) * bpe);
        outRe[t] = re;
        outIm[t] = im;
      }
      return { re: outRe, im: outIm };
    }
    const spanBytes = ((nt - 1) * nVox + 1) * bpe;
    if (spanBytes <= MAX_COALESCED_SPAN) {
      const startOff = voxOffset + base * bpe;
      const chunk = await readSlice(source, startOff, startOff + spanBytes);
      const cdv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (let t = 0; t < nt; t += 1) {
        const [re, im] = decodeSample(cdv, t * nVox * bpe);
        outRe[t] = re;
        outIm[t] = im;
      }
      return { re: outRe, im: outIm };
    }
    // Large multi-voxel cube: slice only this voxel's points in small parallel batches.
    const BATCH = 32;
    for (let t0 = 0; t0 < nt; t0 += BATCH) {
      const len = Math.min(BATCH, nt - t0);
      const slices = await Promise.all(Array.from({ length: len }, (_, j) => {
        const off = voxOffset + (base + (t0 + j) * nVox) * bpe;
        return readSlice(source, off, off + bpe);
      }));
      for (let j = 0; j < len; j += 1) {
        const sdv = new DataView(slices[j].buffer, slices[j].byteOffset, slices[j].byteLength);
        const [re, im] = decodeSample(sdv, 0);
        outRe[t0 + j] = re;
        outIm[t0 + j] = im;
      }
    }
    return { re: outRe, im: outIm };
  }

  /**
   * Stream all voxels in bounded-memory contiguous voxel/time slabs so whole-grid
   * masking and spectral maps never fall back to O(nVox * nt) per-sample slice calls,
   * even for multi-GB 3D grids, while matching `niimrs.rs` coil-combine and
   * phase-aligned `DIM_DYN` averaging bit-for-bit.
   */
  async function streamAllVoxels(onVoxel, { coil = "combined", signal = null } = {}) {
    const singleCoil = typeof coil === "number" && coil >= 0 && coil < nCoils ? coil : null;
    if (singleCoil === null && combinedSlabCache) {
      for (let v = 0; v < nVox; v += 1) {
        if ((v & 63) === 0) signal?.throwIfAborted();
        const off = v * nt;
        onVoxel(v, combinedSlabCache.re.subarray(off, off + nt), combinedSlabCache.im.subarray(off, off + nt));
      }
      return;
    }

    const cStride = coilAxis >= 0 ? strides[coilAxis] : 0;
    const dStride = dynAxis >= 0 ? strides[dynAxis] : 0;
    const invD = 1 / nDyn;

    async function readChunk(elemStart, elemCount) {
      const byteStart = voxOffset + elemStart * bpe;
      const byteLen = elemCount * bpe;
      if (residentBytes) return residentBytes.subarray(byteStart, byteStart + byteLen);
      return readSlice(source, byteStart, byteStart + byteLen);
    }

    // Read contiguous `[vStart..vStart+vLen)` across `[t0..t0+tLen)` for one (c, d).
    // When `vLen === nVox` this is one contiguous slice; otherwise one contiguous
    // `vLen * bpe` slice per timepoint in parallel batches (e.g. 32 KiB per slice).
    async function readBlockTimeRange(baseCD, vStart, vLen, t0, tLen, cb) {
      if (vLen === nVox) {
        const chunk = await readChunk(baseCD + t0 * nVox, tLen * nVox);
        const cdv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        for (let dt = 0; dt < tLen; dt += 1) {
          cb(t0 + dt, cdv, dt * nVox * bpe);
        }
        return;
      }
      const BATCH = 16;
      for (let dt0 = 0; dt0 < tLen; dt0 += BATCH) {
        signal?.throwIfAborted();
        const blen = Math.min(BATCH, tLen - dt0);
        const chunks = await Promise.all(Array.from({ length: blen }, (_, j) =>
          readChunk(baseCD + (t0 + dt0 + j) * nVox + vStart, vLen)));
        for (let j = 0; j < blen; j += 1) {
          const cdv = new DataView(chunks[j].buffer, chunks[j].byteOffset, chunks[j].byteLength);
          cb(t0 + dt0 + j, cdv, 0);
        }
      }
    }

    // Choose voxel block size so float64 accumulator stays within SLAB_RAM_BUDGET.
    const vBatch = Math.max(1, Math.min(nVox, Math.floor(SLAB_RAM_BUDGET / Math.max(1, nt * 16))));
    const cacheWhole = singleCoil === null && vBatch === nVox && nVox * nt * 8 <= MAX_CACHE_BYTES;
    const wholeRe = cacheWhole ? new Float32Array(nVox * nt) : null;
    const wholeIm = cacheWhole ? new Float32Array(nVox * nt) : null;

    for (let vStart = 0; vStart < nVox; vStart += vBatch) {
      signal?.throwIfAborted();
      const vLen = Math.min(vBatch, nVox - vStart);
      const blockRe64 = new Float64Array(vLen * nt);
      const blockIm64 = new Float64Array(vLen * nt);

      // Step 1: pick reference dynamic `bestD` and normalized coil weights for this block.
      const bestD = new Int32Array(vLen);
      let weightsRe = null;
      let weightsIm = null;
      if (nCoils > 1 || nDyn > 1) {
        const bestPow = new Float64Array(vLen).fill(-1);
        for (let d = 0; d < nDyn; d += 1) {
          signal?.throwIfAborted();
          const dynPow = new Float64Array(vLen);
          for (let c = 0; c < nCoils; c += 1) {
            const chunk = await readChunk(c * cStride + d * dStride + vStart, vLen);
            const cdv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            for (let i = 0; i < vLen; i += 1) {
              const [re, im] = decodeSample(cdv, i * bpe);
              dynPow[i] += re * re + im * im;
            }
          }
          for (let i = 0; i < vLen; i += 1) {
            if (dynPow[i] > bestPow[i]) {
              bestPow[i] = dynPow[i];
              bestD[i] = d;
            }
          }
        }
        // Fallback to early-FID energy for voxels whose t=0 vanishes across all dynamics.
        let anyZeroT0 = false;
        for (let i = 0; i < vLen; i += 1) {
          if (bestPow[i] <= 1e-30) { anyZeroT0 = true; break; }
        }
        if (anyZeroT0 && nDyn > 1) {
          const bestE = new Float64Array(vLen).fill(-1);
          for (let d = 0; d < nDyn; d += 1) {
            const dynE = new Float64Array(vLen);
            for (let c = 0; c < nCoils; c += 1) {
              await readBlockTimeRange(c * cStride + d * dStride, vStart, vLen, 0, earlyLen, (_t, cdv, rowOff) => {
                for (let i = 0; i < vLen; i += 1) {
                  if (bestPow[i] > 1e-30) continue;
                  const [re, im] = decodeSample(cdv, rowOff + i * bpe);
                  dynE[i] += re * re + im * im;
                }
              });
            }
            for (let i = 0; i < vLen; i += 1) {
              if (bestPow[i] <= 1e-30 && dynE[i] > bestE[i]) {
                bestE[i] = dynE[i];
                bestD[i] = d;
              }
            }
          }
        }
      }

      if (nCoils > 1) {
        weightsRe = new Float64Array(vLen * nCoils);
        weightsIm = new Float64Array(vLen * nCoils);
        // Only read dynamics that are actually referenced as `bestD` for at least one voxel in this block.
        const neededDyn = new Set();
        for (let i = 0; i < vLen; i += 1) neededDyn.add(bestD[i]);
        for (const d of neededDyn) {
          for (let c = 0; c < nCoils; c += 1) {
            const chunk = await readChunk(c * cStride + d * dStride + vStart, vLen);
            const cdv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            for (let i = 0; i < vLen; i += 1) {
              if (bestD[i] !== d) continue;
              const [re, im] = decodeSample(cdv, i * bpe);
              weightsRe[i * nCoils + c] = re;
              weightsIm[i * nCoils + c] = -im;
            }
          }
        }
        for (let i = 0; i < vLen; i += 1) {
          let wNorm = 0;
          for (let c = 0; c < nCoils; c += 1) {
            const wr = weightsRe[i * nCoils + c];
            const wi = weightsIm[i * nCoils + c];
            wNorm += wr * wr + wi * wi;
          }
          const denom = Math.sqrt(wNorm);
          if (denom > 1e-30) {
            for (let c = 0; c < nCoils; c += 1) {
              weightsRe[i * nCoils + c] /= denom;
              weightsIm[i * nCoils + c] /= denom;
            }
          } else {
            for (let c = 0; c < nCoils; c += 1) {
              weightsRe[i * nCoils + c] = 0;
              weightsIm[i * nCoils + c] = 0;
            }
          }
        }
      }

      // Step 2: when nDyn > 1, build refEarly [vLen * earlyLen] for each voxel's bestD.
      let refEarlyRe = null;
      let refEarlyIm = null;
      let curEarlyRe = null;
      let curEarlyIm = null;
      if (nDyn > 1) {
        refEarlyRe = new Float64Array(vLen * earlyLen);
        refEarlyIm = new Float64Array(vLen * earlyLen);
        curEarlyRe = new Float64Array(vLen * earlyLen);
        curEarlyIm = new Float64Array(vLen * earlyLen);
        const neededDyn = new Set();
        for (let i = 0; i < vLen; i += 1) neededDyn.add(bestD[i]);
        for (const d of neededDyn) {
          for (let c = 0; c < nCoils; c += 1) {
            await readBlockTimeRange(c * cStride + d * dStride, vStart, vLen, 0, earlyLen, (t, cdv, rowOff) => {
              for (let i = 0; i < vLen; i += 1) {
                if (bestD[i] !== d) continue;
                const [re, im] = decodeSample(cdv, rowOff + i * bpe);
                const eOff = i * earlyLen + t;
                if (nCoils === 1) {
                  refEarlyRe[eOff] += re;
                  refEarlyIm[eOff] += im;
                } else {
                  const wr = weightsRe[i * nCoils + c];
                  const wi = weightsIm[i * nCoils + c];
                  refEarlyRe[eOff] += re * wr - im * wi;
                  refEarlyIm[eOff] += re * wi + im * wr;
                }
              }
            });
          }
        }
      }

      // Step 3: accumulate dynamics in d -> c -> t order matching niimrs.rs.
      const tSlab = Math.max(1, Math.min(nt, Math.floor(SLAB_READ_BYTES / Math.max(1, nVox * bpe))));
      const uRe = new Float64Array(vLen);
      const uIm = new Float64Array(vLen);
      for (let d = 0; d < nDyn; d += 1) {
        signal?.throwIfAborted();
        if (nDyn === 1) {
          uRe.fill(1);
          uIm.fill(0);
        } else {
          curEarlyRe.fill(0);
          curEarlyIm.fill(0);
          for (let c = 0; c < nCoils; c += 1) {
            await readBlockTimeRange(c * cStride + d * dStride, vStart, vLen, 0, earlyLen, (t, cdv, rowOff) => {
              for (let i = 0; i < vLen; i += 1) {
                if (bestD[i] === d) continue;
                const [re, im] = decodeSample(cdv, rowOff + i * bpe);
                const eOff = i * earlyLen + t;
                if (nCoils === 1) {
                  curEarlyRe[eOff] += re;
                  curEarlyIm[eOff] += im;
                } else {
                  const wr = weightsRe[i * nCoils + c];
                  const wi = weightsIm[i * nCoils + c];
                  curEarlyRe[eOff] += re * wr - im * wi;
                  curEarlyIm[eOff] += re * wi + im * wr;
                }
              }
            });
          }
          for (let i = 0; i < vLen; i += 1) {
            if (bestD[i] === d) {
              uRe[i] = 1;
              uIm[i] = 0;
              continue;
            }
            let qRe = 0;
            let qIm = 0;
            const eBase = i * earlyLen;
            for (let t = 0; t < earlyLen; t += 1) {
              const rr = refEarlyRe[eBase + t];
              const ri = refEarlyIm[eBase + t];
              const cr = curEarlyRe[eBase + t];
              const ci = curEarlyIm[eBase + t];
              // ref * conj(cur)
              qRe += rr * cr + ri * ci;
              qIm += ri * cr - rr * ci;
            }
            const qn = Math.sqrt(qRe * qRe + qIm * qIm);
            if (qn > 1e-30) {
              uRe[i] = qRe / qn;
              uIm[i] = qIm / qn;
            } else {
              uRe[i] = 1;
              uIm[i] = 0;
            }
          }
        }

        const cStart = singleCoil !== null ? singleCoil : 0;
        const cEnd = singleCoil !== null ? singleCoil + 1 : nCoils;
        for (let c = cStart; c < cEnd; c += 1) {
          const baseCD = c * cStride + d * dStride;
          for (let t0 = 0; t0 < nt; t0 += tSlab) {
            signal?.throwIfAborted();
            const tLen = Math.min(tSlab, nt - t0);
            await readBlockTimeRange(baseCD, vStart, vLen, t0, tLen, (t, cdv, rowOff) => {
              if (nCoils === 1 || singleCoil !== null) {
                for (let i = 0; i < vLen; i += 1) {
                  const [re, im] = decodeSample(cdv, rowOff + i * bpe);
                  const fr = uRe[i] * invD;
                  const fi = uIm[i] * invD;
                  const outIdx = i * nt + t;
                  blockRe64[outIdx] += re * fr - im * fi;
                  blockIm64[outIdx] += re * fi + im * fr;
                }
              } else {
                for (let i = 0; i < vLen; i += 1) {
                  const wr = weightsRe[i * nCoils + c];
                  const wi = weightsIm[i * nCoils + c];
                  if (wr === 0 && wi === 0) continue;
                  // wc = w[c] * u[d] * invD
                  const ur = uRe[i];
                  const ui = uIm[i];
                  const fr = (wr * ur - wi * ui) * invD;
                  const fi = (wr * ui + wi * ur) * invD;
                  const [re, im] = decodeSample(cdv, rowOff + i * bpe);
                  const outIdx = i * nt + t;
                  blockRe64[outIdx] += re * fr - im * fi;
                  blockIm64[outIdx] += re * fi + im * fr;
                }
              }
            });
          }
        }
      }

      const outRe32 = cacheWhole ? wholeRe : new Float32Array(vLen * nt);
      const outIm32 = cacheWhole ? wholeIm : new Float32Array(vLen * nt);
      for (let k = 0; k < blockRe64.length; k += 1) {
        outRe32[k] = blockRe64[k];
        outIm32[k] = blockIm64[k];
      }
      if (cacheWhole) {
        combinedSlabCache = { re: wholeRe, im: wholeIm };
      }
      for (let i = 0; i < vLen; i += 1) {
        if ((i & 63) === 0) signal?.throwIfAborted();
        const off = i * nt;
        onVoxel(vStart + i, outRe32.subarray(off, off + nt), outIm32.subarray(off, off + nt));
      }
    }
  }

  async function readVoxelRawChannels(x, y, z) {
    const vIdx = x + nx * (y + ny * z);
    const key = `${x},${y},${z}`;
    if (voxelCache.has(key)) return voxelCache.get(key);

    const cStride = coilAxis >= 0 ? strides[coilAxis] : 0;
    const dStride = dynAxis >= 0 ? strides[dynAxis] : 0;
    const invD = 1 / nDyn;

    // Read all [c][d] traces so we combine coils BEFORE phase-aligned dynamic averaging (matching niimrs.rs).
    const grid = Array.from({ length: nCoils }, () => new Array(nDyn));
    for (let c = 0; c < nCoils; c += 1) {
      for (let d = 0; d < nDyn; d += 1) {
        grid[c][d] = await readSingleSeries(vIdx + c * cStride + d * dStride);
      }
    }

    // Select reference dynamic `bestD` by highest t=0 power (earliest on ties; early-FID fallback).
    let bestD = 0;
    let bestPow = -1;
    for (let d = 0; d < nDyn; d += 1) {
      let p = 0;
      for (let c = 0; c < nCoils; c += 1) {
        const r0 = grid[c][d].re[0];
        const i0 = grid[c][d].im[0];
        p += r0 * r0 + i0 * i0;
      }
      if (p > bestPow) { bestPow = p; bestD = d; }
    }
    if (bestPow <= 1e-30 && nDyn > 1) {
      let bestE = -1;
      for (let d = 0; d < nDyn; d += 1) {
        let e = 0;
        for (let c = 0; c < nCoils; c += 1) {
          const { re, im } = grid[c][d];
          for (let t = 0; t < earlyLen; t += 1) e += re[t] * re[t] + im[t] * im[t];
        }
        if (e > bestE) { bestE = e; bestD = d; }
      }
    }

    // Coil weights from `bestD` at t=0.
    const wRe = new Float64Array(nCoils);
    const wIm = new Float64Array(nCoils);
    let hasWeights = nCoils === 1;
    if (nCoils === 1) {
      wRe[0] = 1;
      wIm[0] = 0;
    } else {
      let wNorm = 0;
      for (let c = 0; c < nCoils; c += 1) {
        wRe[c] = grid[c][bestD].re[0];
        wIm[c] = -grid[c][bestD].im[0];
        wNorm += wRe[c] * wRe[c] + wIm[c] * wIm[c];
      }
      const denom = Math.sqrt(wNorm);
      if (denom > 1e-30) {
        hasWeights = true;
        for (let c = 0; c < nCoils; c += 1) {
          wRe[c] /= denom;
          wIm[c] /= denom;
        }
      }
    }

    // Compute per-dynamic phase rotation `u[d]` from combined early-FID inner product.
    const uRe = new Float64Array(nDyn).fill(1);
    const uIm = new Float64Array(nDyn);
    if (nDyn > 1 && hasWeights) {
      const refEarlyRe = new Float64Array(earlyLen);
      const refEarlyIm = new Float64Array(earlyLen);
      for (let c = 0; c < nCoils; c += 1) {
        const wr = wRe[c];
        const wi = wIm[c];
        const { re, im } = grid[c][bestD];
        for (let t = 0; t < earlyLen; t += 1) {
          refEarlyRe[t] += re[t] * wr - im[t] * wi;
          refEarlyIm[t] += re[t] * wi + im[t] * wr;
        }
      }
      const curEarlyRe = new Float64Array(earlyLen);
      const curEarlyIm = new Float64Array(earlyLen);
      for (let d = 0; d < nDyn; d += 1) {
        if (d === bestD) continue;
        curEarlyRe.fill(0);
        curEarlyIm.fill(0);
        for (let c = 0; c < nCoils; c += 1) {
          const wr = wRe[c];
          const wi = wIm[c];
          const { re, im } = grid[c][d];
          for (let t = 0; t < earlyLen; t += 1) {
            curEarlyRe[t] += re[t] * wr - im[t] * wi;
            curEarlyIm[t] += re[t] * wi + im[t] * wr;
          }
        }
        let qRe = 0;
        let qIm = 0;
        for (let t = 0; t < earlyLen; t += 1) {
          qRe += refEarlyRe[t] * curEarlyRe[t] + refEarlyIm[t] * curEarlyIm[t];
          qIm += refEarlyIm[t] * curEarlyRe[t] - refEarlyRe[t] * curEarlyIm[t];
        }
        const qn = Math.sqrt(qRe * qRe + qIm * qIm);
        if (qn > 1e-30) {
          uRe[d] = qRe / qn;
          uIm[d] = qIm / qn;
        }
      }
    }

    // Per-coil phase-aligned averaged trace (for optional single-channel inspection).
    const coilRe = Array.from({ length: nCoils }, () => new Float32Array(nt));
    const coilIm = Array.from({ length: nCoils }, () => new Float32Array(nt));
    for (let c = 0; c < nCoils; c += 1) {
      const accRe = new Float64Array(nt);
      const accIm = new Float64Array(nt);
      for (let d = 0; d < nDyn; d += 1) {
        const fr = uRe[d] * invD;
        const fi = uIm[d] * invD;
        const { re, im } = grid[c][d];
        for (let t = 0; t < nt; t += 1) {
          accRe[t] += re[t] * fr - im[t] * fi;
          accIm[t] += re[t] * fi + im[t] * fr;
        }
      }
      for (let t = 0; t < nt; t += 1) {
        coilRe[c][t] = accRe[t];
        coilIm[c][t] = accIm[t];
      }
    }

    // Combined trace in d -> c -> t float64 order matching niimrs.rs.
    const combRe = new Float32Array(nt);
    const combIm = new Float32Array(nt);
    if (nCoils === 1) {
      combRe.set(coilRe[0]);
      combIm.set(coilIm[0]);
    } else if (hasWeights) {
      const accRe = new Float64Array(nt);
      const accIm = new Float64Array(nt);
      for (let d = 0; d < nDyn; d += 1) {
        const ur = uRe[d];
        const ui = uIm[d];
        for (let c = 0; c < nCoils; c += 1) {
          const fr = (wRe[c] * ur - wIm[c] * ui) * invD;
          const fi = (wRe[c] * ui + wIm[c] * ur) * invD;
          const { re, im } = grid[c][d];
          for (let t = 0; t < nt; t += 1) {
            accRe[t] += re[t] * fr - im[t] * fi;
            accIm[t] += re[t] * fi + im[t] * fr;
          }
        }
      }
      for (let t = 0; t < nt; t += 1) {
        combRe[t] = accRe[t];
        combIm[t] = accIm[t];
      }
    }

    const entry = { combRe, combIm, coilRe, coilIm };
    const entryBytes = (nCoils + 1) * nt * 8;
    while (cacheBytes + entryBytes > MAX_CACHE_BYTES && voxelCache.size > 0) {
      const oldestKey = voxelCache.keys().next().value;
      const old = voxelCache.get(oldestKey);
      voxelCache.delete(oldestKey);
      cacheBytes -= (old.coilRe.length + 1) * old.combRe.length * 8;
    }
    voxelCache.set(key, entry);
    cacheBytes += entryBytes;
    return entry;
  }

  return {
    kind: "lazy-mrsi",
    format: `NIfTI-MRS v${version} (lazy)`,
    name,
    dims: [nx, ny, nz],
    nPts: nt,
    nCoils,
    nDyn,
    nucleus,
    totalBytes,
    geometry,
    header: {
      hzpppm: frequencyMhz,
      fieldT: fieldStrengthT(frequencyMhz, nucleus),
      teMs,
      trMs,
      spectralWidthHz,
      dwellS,
      nucleus,
      sequence: meta.SequenceName || meta.ProtocolName || "MRSI",
      family: meta.SequenceName || "MRSI",
      refPpm,
    },
    get isPreloaded() { return Boolean(residentBytes); },
    async preload(onProgress = null, signal = null) {
      if (residentBytes) return;
      signal?.throwIfAborted();
      onProgress?.(0.1, `Loading ${name} into memory…`);
      residentBytes = await readSlice(source, 0, totalBytes);
      signal?.throwIfAborted();
      onProgress?.(1, "Spectra loaded into memory");
    },
    streamAllVoxels,
    async readVoxelFid(x, y, z, { coil = "combined" } = {}) {
      if (coil === "combined" && combinedSlabCache) {
        const vIdx = x + nx * (y + ny * z);
        const off = vIdx * nt;
        return {
          real: combinedSlabCache.re.subarray(off, off + nt),
          imag: combinedSlabCache.im.subarray(off, off + nt),
        };
      }
      const ch = await readVoxelRawChannels(x, y, z);
      if (typeof coil === "number" && coil >= 0 && coil < nCoils) {
        return { real: ch.coilRe[coil], imag: ch.coilIm[coil] };
      }
      return { real: ch.combRe, imag: ch.combIm };
    },
    async readVoxelSpectrum(x, y, z, { coil = "combined" } = {}) {
      const { real, imag } = await this.readVoxelFid(x, y, z, { coil });
      const spec = fidToSpectrum(real, imag, { spectralWidthHz, frequencyMhz, refPpm });
      return { ...spec, coilCount: nCoils, nucleus, dwellS, frequencyMhz };
    },
    async packVoxelRaw(x, y, z) {
      const { real, imag } = await this.readVoxelFid(x, y, z);
      const raw = formatLcmodelRaw(real, imag, {
        id: `${name}_${x}_${y}_${z}`,
        hzpppm: frequencyMhz,
        deltat: dwellS,
        teMs,
        sequence: meta.SequenceName || "CSI",
      });
      const a = geometry.affine;
      const centerMm = [
        a[0][0] * x + a[0][1] * y + a[0][2] * z + a[0][3],
        a[1][0] * x + a[1][1] * y + a[1][2] * z + a[1][3],
        a[2][0] * x + a[2][1] * y + a[2][2] * z + a[2][3],
      ];
      return {
        coords: [x, y, z],
        raw,
        h2o: null,
        nunfil: nt,
        deltat: dwellS,
        hzpppm: frequencyMhz,
        teMs,
        centerMm,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Lazy File.slice() Siemens Enhanced (XA) & Classic (VE) DICOM MRSI reader
// ---------------------------------------------------------------------------

const LONG_VRS = new Set(["OB", "OD", "OF", "OL", "OW", "SQ", "UC", "UN", "UR", "UT"]);
const ASCII_VRS = new Set(["AE", "AS", "CS", "DA", "DS", "DT", "IS", "LO", "LT", "PN", "SH", "ST", "TM", "UC", "UI", "UR", "UT"]);

/** Implicit-VR fallback dictionary for tags required by MR Spectroscopy DICOM parsing. */
const IMPLICIT_VR_MAP = Object.freeze({
  "0008,0016": "UI",
  "0008,0018": "UI",
  "0008,103e": "LO",
  "0018,0024": "SH",
  "0018,0050": "DS",
  "0018,0080": "DS",
  "0018,0081": "DS",
  "0018,0084": "DS",
  "0018,0088": "DS",
  "0018,1250": "SH",
  "0018,9042": "SQ",
  "0018,9052": "FD",
  "0018,9053": "FD",
  "0018,9082": "FD",
  "0018,9098": "FD",
  "0018,9100": "CS",
  "0018,9200": "CS",
  "0020,000d": "UI",
  "0020,000e": "UI",
  "0020,0012": "IS",
  "0020,0013": "IS",
  "0020,0032": "DS",
  "0020,0037": "DS",
  "0020,9057": "UL",
  "0020,9113": "SQ",
  "0020,9116": "SQ",
  "0028,0008": "IS",
  "0028,0010": "US",
  "0028,0011": "US",
  "0028,0030": "DS",
  "0028,9001": "UL",
  "0028,9002": "UL",
  "0028,9003": "CS",
  "0028,9108": "CS",
  "0028,9235": "CS",
  "0028,9110": "SQ",
  "0029,1010": "OB",
  "0029,1020": "OB",
  "5200,9229": "SQ",
  "5200,9230": "SQ",
});

function readDicomHeaderTags(bytes) {
  if (bytes.byteLength < 136) return null;
  if (TEXT_DEC.decode(bytes.subarray(128, 132)) !== "DICM") return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tags = new Map();
  const ippList = [];
  let csaCreatorSlot = null;
  let off = 132;
  let explicit = true;
  let dataLittle = true;
  let specDataOffset = -1;
  let specDataLength = 0;
  let specDataExplicitLength = false;
  let specTagKey = null;

  function readString(start, len) {
    return TEXT_DEC.decode(bytes.subarray(start, start + len)).replace(/\0+$/, "").trim();
  }

  function walk(endOff, depth = 0) {
    while (off + 8 <= endOff && specDataOffset < 0) {
      // Group 0002 File Meta Information is always Explicit VR Little Endian (DICOM Part 10).
      const peekGroupLe = dv.getUint16(off, true);
      const inMeta = peekGroupLe === 0x0002;
      const le = inMeta ? true : dataLittle;
      const group = dv.getUint16(off, le);
      const elem = dv.getUint16(off + 2, le);
      off += 4;
      if (group === 0xfffe) {
        const len = dv.getUint32(off, le);
        off += 4;
        if (elem === 0xe0dd) return; // sequence delimiter ends this SQ
        if (elem === 0xe00d) return; // item delimiter ends this item
        if (elem === 0xe000) {
          if (len === 0xffffffff) {
            walk(endOff, depth + 1);
          } else {
            const itemEnd = Math.min(endOff, off + len);
            walk(itemEnd, depth + 1);
            off = itemEnd;
          }
          continue;
        }
        continue;
      }

      const key = `${group.toString(16).padStart(4, "0")},${elem.toString(16).padStart(4, "0")}`;
      let vr = "";
      let len = 0;
      if (inMeta || explicit) {
        vr = TEXT_DEC.decode(bytes.subarray(off, off + 2));
        if (LONG_VRS.has(vr)) {
          if (off + 8 > endOff) break;
          len = dv.getUint32(off + 4, le);
          off += 8;
        } else {
          if (off + 4 > endOff) break;
          len = dv.getUint16(off + 2, le);
          off += 4;
        }
      } else {
        vr = IMPLICIT_VR_MAP[key] ?? (group === 0x0029 && elem >= 0x0010 && elem <= 0x00ff ? "LO" : group === 0x0029 && ((elem & 0x00ff) === 0x10 || (elem & 0x00ff) === 0x20) ? "OB" : "");
        len = dv.getUint32(off, le);
        off += 4;
      }

      if (key === "5600,0020" || key === "7fe1,1010") {
        specDataOffset = off;
        specDataExplicitLength = len !== 0xffffffff;
        specDataLength = specDataExplicitLength ? len : Math.max(0, bytes.byteLength - off);
        specTagKey = key;
        return;
      }

      if (vr === "SQ" || len === 0xffffffff) {
        if (len === 0xffffffff) {
          // Undefined-length sequence: walk consumes up to (fffe,e0dd) and leaves `off` right after it!
          if (depth < 8) walk(endOff, depth + 1);
          else break;
        } else {
          const sqEnd = Math.min(endOff, off + len);
          if (depth < 8) walk(sqEnd, depth + 1);
          off = sqEnd;
        }
        continue;
      }
      if (off + len > endOff) break;

      if (key === "0020,0032" && ASCII_VRS.has(vr)) {
        const s = readString(off, len);
        if (s) ippList.push(s);
      }
      if (group === 0x0029 && elem >= 0x0010 && elem <= 0x00ff) {
        const creator = readString(off, len).toUpperCase();
        if (creator === "SIEMENS CSA HEADER") {
          csaCreatorSlot = elem;
        }
      }
      if (!tags.has(key)) {
        if (key === "0002,0010") {
          const ts = readString(off, len);
          tags.set(key, ts);
          if (ts === "1.2.840.10008.1.2") explicit = false;
          else if (ts === "1.2.840.10008.1.2.2") dataLittle = false;
        } else if (group === 0x0029 && elem >= 0x1000 && ((elem & 0x00ff) === 0x10 || (elem & 0x00ff) === 0x20)) {
          tags.set(key, bytes.subarray(off, off + len));
        } else if (ASCII_VRS.has(vr)) {
          tags.set(key, readString(off, len));
        } else if (vr === "US" && len >= 2) {
          tags.set(key, dv.getUint16(off, le));
        } else if (vr === "UL" && len >= 4) {
          tags.set(key, dv.getUint32(off, le));
        } else if (vr === "SS" && len >= 2) {
          tags.set(key, dv.getInt16(off, le));
        } else if (vr === "SL" && len >= 4) {
          tags.set(key, dv.getInt32(off, le));
        } else if (vr === "FL" && len >= 4) {
          tags.set(key, dv.getFloat32(off, le));
        } else if (vr === "FD" && len >= 8) {
          tags.set(key, dv.getFloat64(off, le));
        }
      }
      off += len;
    }
  }

  walk(bytes.byteLength, 0);
  return { tags, ippList, csaCreatorSlot, specDataOffset, specDataLength, specDataExplicitLength, specTagKey, dataLittle };
}

/** Extract Siemens Phoenix ASCCONV protocol block from CSA series header or raw header bytes. */
function extractPhoenixProtocol(csaSeriesMap, headBytes) {
  const fromCsa = csaSeriesMap?.get("MrPhoenixProtocol")?.join("\n") ?? "";
  if (fromCsa.includes("ASCCONV BEGIN")) return fromCsa;
  if (!headBytes?.byteLength) return "";
  const txt = TEXT_DEC.decode(headBytes);
  const i1 = txt.indexOf("ASCCONV BEGIN");
  const i2 = txt.indexOf("ASCCONV END");
  if (i1 < 0 || i2 <= i1) return "";
  return txt.slice(i1, i2 + "ASCCONV END".length);
}

/** Parse a numeric value (decimal or 0x hex) from Siemens Phoenix ASCCONV text. */
function parsePhoenixNumber(phoenix, key) {
  if (!phoenix) return null;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = phoenix.match(new RegExp(`(?:^|[\\r\\n.])${escaped}\\s*=\\s*([^\\r\\n]+)`));
  if (!m) return null;
  const raw = m[1].trim();
  const n = /^0x[0-9a-f]+$/i.test(raw) ? parseInt(raw, 16) : Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Parse Siemens CSA SV10 header bytes into a map of string arrays. */
export function parseSiemensCsa(bytes) {
  const out = new Map();
  if (!bytes || bytes.byteLength < 16) return out;
  if (TEXT_DEC.decode(bytes.subarray(0, 4)) !== "SV10") return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nTags = dv.getUint32(8, true);
  let off = 16;
  for (let i = 0; i < nTags && off + 84 <= bytes.byteLength; i += 1) {
    const nameRaw = bytes.subarray(off, off + 64);
    const nul = nameRaw.indexOf(0);
    const name = TEXT_DEC.decode(nul >= 0 ? nameRaw.subarray(0, nul) : nameRaw).trim();
    const nItems = dv.getUint32(off + 76, true);
    off += 84;
    const vals = [];
    for (let j = 0; j < nItems && off + 16 <= bytes.byteLength; j += 1) {
      const len = dv.getUint32(off, true);
      off += 16;
      const padded = (len + 3) & ~3;
      if (off + len > bytes.byteLength) break;
      if (len > 0) {
        const s = TEXT_DEC.decode(bytes.subarray(off, off + len)).replace(/\0+$/, "").trim();
        if (s) vals.push(s);
      }
      off += padded;
    }
    if (name && vals.length) out.set(name, vals);
  }
  return out;
}

function parseNums(val) {
  if (Array.isArray(val)) return val.map(Number).filter(Number.isFinite);
  if (typeof val === "number") return Number.isFinite(val) ? [val] : [];
  if (typeof val !== "string") return [];
  return val.split("\\").map((s) => Number(s.trim())).filter(Number.isFinite);
}

/**
 * Open a Siemens Enhanced (XA) or Classic (VE) MR Spectroscopy DICOM MRSI file
 * lazily via File.slice(). Returns null for single-voxel DICOM/IMA files so
 * FID-A's SVS readers handle them untouched.
 */
export async function openLazyDicomMrsi(source, name = source?.name ?? "mrsi.dcm") {
  const totalBytes = sourceSize(source);
  if (totalBytes < 256) return null;
  const headCap = Math.min(totalBytes, 4 * 1024 * 1024);
  const head = await readSlice(source, 0, headCap);
  const parsed = readDicomHeaderTags(head);
  if (!parsed || parsed.specDataOffset < 0) return null;

  const { tags, specDataOffset, specTagKey, dataLittle } = parsed;
  const sop = tags.get("0008,0016") ?? "";
  const isMrsSop = sop === "1.2.840.10008.5.1.4.1.1.4.2" || sop === "1.3.12.2.1107.5.9.1";
  if (!isMrsSop && !tags.has("0028,9002")) return null;

  // Never route single-voxel DICOM/IMA acquisitions to the MRSI loader (H2).
  const acqType = String(tags.get("0018,9200") ?? "").toUpperCase();
  if (acqType === "SINGLE_VOXEL") return null;

  const csaSlotHex = (parsed.csaCreatorSlot ?? 0x10).toString(16).padStart(2, "0");
  const csaImg = parseSiemensCsa(tags.get(`0029,${csaSlotHex}10`) ?? tags.get("0029,1010"));
  const csaSer = parseSiemensCsa(tags.get(`0029,${csaSlotHex}20`) ?? tags.get("0029,1020"));
  const csaVal = (k) => csaImg.get(k)?.[0] ?? csaSer.get(k)?.[0];
  const phoenix = extractPhoenixProtocol(csaSer, head);
  const isXa = specTagKey === "5600,0020";

  // For VE Classic CSA non-image files (7fe1,1010), FID-A's IMA reader uses CSA
  // Columns/Rows/Frames for coils/averages/subspectra on SVS data! Only treat VE
  // as MRSI when spatial CSI matrix tags explicitly indicate >1 spatial voxel.
  if (!isXa) {
    const csiCols = Number(csaVal("SpectroscopyAcquisitionPhaseColumns") ?? 0);
    const csiRows = Number(csaVal("SpectroscopyAcquisitionPhaseRows") ?? 0);
    const csiSlices = Number(csaVal("SpectroscopyAcquisitionOut-of-planePhaseSteps") ?? 1);
    const hasSpatialSpacing = parseNums(tags.get("0028,0030") ?? csaImg.get("PixelSpacing")).length >= 2;
    const isExplicitCsi = csiCols * csiRows * Math.max(1, csiSlices) > 1 || (acqType === "CSI") || (hasSpatialSpacing && Number(tags.get("0028,0010") ?? 1) * Number(tags.get("0028,0011") ?? 1) > 1);
    if (!isExplicitCsi) return null;
  }

  const cols = Number(tags.get("0028,0011") ?? csaVal("Columns") ?? 1) || 1;
  const rows = Number(tags.get("0028,0010") ?? csaVal("Rows") ?? 1) || 1;
  const frames = Number(tags.get("0028,0008") ?? csaVal("NumberOfFrames") ?? 1) || 1;
  const nx = Math.max(1, cols);
  const ny = Math.max(1, rows);
  const nz = Math.max(1, frames);
  if (nx * ny * nz <= 1) return null;
  // Without (0018,9200), a 1x1xN multi-frame XA file is likely multi-average SVS, not MRSI.
  if (isXa && !acqType && nx === 1 && ny === 1) return null;

  const declaredBytes = parsed.specDataExplicitLength
    ? parsed.specDataLength
    : Math.max(0, totalBytes - specDataOffset);
  const nPts = Number(tags.get("0028,9002") ?? csaVal("DataPointColumns") ?? Math.floor(declaredBytes / (8 * nx * ny * nz))) || 0;
  const requiredDataBytes = nx * ny * nz * nPts * 8;
  if (
    nPts < 16
    || !Number.isSafeInteger(requiredDataBytes)
    || requiredDataBytes > declaredBytes
    || specDataOffset + requiredDataBytes > totalBytes
  ) return null;

  // Validate DICOM Spectroscopy Data Representation (0028,9108) and Signal Domain Columns/Rows (0028,9003)/(0028,9235) per PS3.3 C.8.14.4.
  const dataRep = String(tags.get("0028,9108") ?? "").toUpperCase();
  if (dataRep && dataRep !== "COMPLEX") {
    throw new Error(`${name}: unsupported DICOM spectroscopy DataRepresentation '${dataRep}' (expected COMPLEX).`);
  }
  const signalDomain = String(tags.get("0028,9003") ?? tags.get("0028,9235") ?? "").toUpperCase();
  if (signalDomain && signalDomain !== "TIME" && signalDomain !== "FREQUENCY") {
    throw new Error(`${name}: unsupported DICOM spectroscopy SignalDomain '${signalDomain}' (expected TIME or FREQUENCY).`);
  }
  const isFrequencyDomain = signalDomain === "FREQUENCY";

  const nucleus = parseNucleus(tags.get("0018,9100") ?? csaVal("ImagedNucleus") ?? "1H");
  const phoenixFreqHz = parsePhoenixNumber(phoenix, "lFrequency");
  const frequencyMhz = Number(tags.get("0018,9098") ?? tags.get("0018,0084") ?? csaVal("ImagingFrequency") ?? (phoenixFreqHz ? phoenixFreqHz / 1e6 : 123.25)) || 123.25;
  const rawSw = Number(tags.get("0018,9052"));
  const phoenixDwellNs = parsePhoenixNumber(phoenix, "alDwellTime[0]");
  const rmOs = parsePhoenixNumber(phoenix, "sSpecPara.ucRemoveOversampling");
  const csaDwellNs = Number(csaVal("RealDwellTime"));
  let spectralWidthHz;
  if (rawSw > 0 && Number.isFinite(rawSw)) {
    spectralWidthHz = rawSw;
  } else if (phoenixDwellNs > 0) {
    // Match exes/fida/src/io/dicom_siemens.rs:335-345 (double alDwellTime when oversampling removed).
    let dt = phoenixDwellNs * 1e-9;
    if (rmOs != null && rmOs !== 0) dt *= 2;
    spectralWidthHz = 1 / dt;
  } else if (csaDwellNs > 0) {
    let dt = csaDwellNs * 1e-9;
    if (rmOs != null && rmOs !== 0) dt *= 2;
    spectralWidthHz = 1 / dt;
  } else {
    spectralWidthHz = 2000;
  }
  const dwellS = 1 / spectralWidthHz;
  const phoenixTeMs = parsePhoenixNumber(phoenix, "alTE[0]");
  const phoenixTrMs = parsePhoenixNumber(phoenix, "alTR[0]");
  const teMs = Number(tags.get("0018,0081") ?? tags.get("0018,9082") ?? csaVal("EchoTime") ?? (phoenixTeMs ? phoenixTeMs * 1e-3 : 30)) || 30;
  const trMs = Number(tags.get("0018,0080") ?? csaVal("RepetitionTime") ?? (phoenixTrMs ? phoenixTrMs * 1e-3 : 2000)) || 2000;
  const rawChemShiftRef = Number(tags.get("0018,9053"));
  const refPpm = Number.isFinite(rawChemShiftRef) && rawChemShiftRef >= -100 && rawChemShiftRef <= 100
    ? rawChemShiftRef
    : defaultRefPpm(nucleus);

  // Build RAS+ affine from DICOM tags or Siemens CSA fallback (LPS -> RAS).
  const iop = parseNums(tags.get("0020,0037") ?? csaImg.get("ImageOrientationPatient"));
  const ipp = parseNums(tags.get("0020,0032") ?? csaImg.get("ImagePositionPatient"));
  const spacing = parseNums(tags.get("0028,0030") ?? csaImg.get("PixelSpacing"));
  const sliceThick = Number(tags.get("0018,0088") ?? tags.get("0018,0050") ?? csaVal("SliceThickness") ?? 10) || 10;
  let affine;
  let synthetic = false;
  if (iop.length === 6 && ipp.length === 3) {
    const dx = spacing[1] || spacing[0] || 10;
    const dy = spacing[0] || 10;
    const rx = [iop[0], iop[1], iop[2]];
    const cy = [iop[3], iop[4], iop[5]];
    const sn = [
      rx[1] * cy[2] - rx[2] * cy[1],
      rx[2] * cy[0] - rx[0] * cy[2],
      rx[0] * cy[1] - rx[1] * cy[0],
    ];
    let xStep = [-rx[0] * dx, -rx[1] * dx, rx[2] * dx];
    let yStep = [-cy[0] * dy, -cy[1] * dy, cy[2] * dy];
    let zStep = [-sn[0] * sliceThick, -sn[1] * sliceThick, sn[2] * sliceThick];
    // For multi-slice Enhanced DICOM with distinct per-slice IPPs, derive slice step from first/last unique IPP.
    const seenIpp = new Set();
    const uniqueIpps = [];
    for (const rawIpp of parsed.ippList ?? []) {
      const p = parseNums(rawIpp);
      if (p.length !== 3) continue;
      const key = `${p[0].toFixed(4)},${p[1].toFixed(4)},${p[2].toFixed(4)}`;
      if (!seenIpp.has(key)) {
        seenIpp.add(key);
        uniqueIpps.push(p);
      }
    }
    if (nz > 1 && uniqueIpps.length === nz) {
      const pFirst = uniqueIpps[0];
      const pLast = uniqueIpps[uniqueIpps.length - 1];
      const dzLps = [
        (pLast[0] - pFirst[0]) / (nz - 1),
        (pLast[1] - pFirst[1]) / (nz - 1),
        (pLast[2] - pFirst[2]) / (nz - 1),
      ];
      if (Math.hypot(dzLps[0], dzLps[1], dzLps[2]) > 1e-4) {
        zStep = [-dzLps[0], -dzLps[1], dzLps[2]];
      }
    }
    // Classic Siemens VE (7fe1,1010) stores the FOV corner edge rather than voxel (0,0,0) center
    // (matching exes/fida/src/mrsi/rda.rs and MRSI-VoxelSpectrum-Viewer dicomGeometry.ts).
    const halfShift = isXa ? 0 : 0.5;
    const origin = [
      -ipp[0] + halfShift * (xStep[0] + yStep[0]),
      -ipp[1] + halfShift * (xStep[1] + yStep[1]),
      ipp[2] + halfShift * (xStep[2] + yStep[2]),
    ];
    affine = [
      [xStep[0], yStep[0], zStep[0], origin[0]],
      [xStep[1], yStep[1], zStep[1], origin[1]],
      [xStep[2], yStep[2], zStep[2], origin[2]],
      [0, 0, 0, 1],
    ];
  } else {
    synthetic = true;
    affine = [
      [10, 0, 0, 0],
      [0, 10, 0, 0],
      [0, 0, sliceThick, 0],
      [0, 0, 0, 1],
    ];
  }
  const geometry = {
    affine,
    sform: affine,
    qform: affine,
    sformCode: 1,
    qformCode: 1,
    voxelSizeMm: colNorms(affine),
    sourceNiftiVersion: null,
    source: synthetic ? "Siemens DICOM MRSI (index-space fallback)" : `Siemens DICOM MRSI (${isXa ? "XA" : "VE"})`,
    synthetic,
  };

  // Match exes/fida/src/io/dicom_siemens.rs conjugation per DICOM flavor:
  // XA (5600,0020) reads (re, +im); VE (7fe1,1010) reads (re, -im).
  const imSign = isXa ? 1 : -1;
  let residentBytes = null;
  const voxBytes = nPts * 8;
  const nVox = nx * ny * nz;
  const rawAcqNum = tags.get("0020,0012");
  const acquisitionNumber = rawAcqNum != null && String(rawAcqNum).trim() !== "" ? Number(rawAcqNum) : null;
  const coilId = String(
    tags.get("0018,1250")
    ?? csaVal("CoilString")
    ?? csaVal("CoilElementID")
    ?? csaVal("sCoilElementID")
    ?? "",
  ).trim() || null;

  return {
    kind: "lazy-mrsi",
    format: `Siemens ${isXa ? "XA" : "VE"} DICOM MRSI (lazy)`,
    name,
    dims: [nx, ny, nz],
    nPts,
    nCoils: 1,
    nDyn: 1,
    nucleus,
    isFrequencyDomain,
    totalBytes,
    geometry,
    studyUid: tags.get("0020,000d") ?? null,
    seriesUid: tags.get("0020,000e") ?? null,
    sopInstanceUid: tags.get("0008,0018") ?? null,
    acquisitionNumber: Number.isFinite(acquisitionNumber) ? acquisitionNumber : null,
    instanceNumber: Number(tags.get("0020,0013") ?? 0) || 0,
    coilId,
    seriesDescription: tags.get("0008,103e") ?? name,
    dicomMeta: {
      iop: iop.length === 6 ? iop : null,
      ipp: ipp.length === 3 ? ipp : null,
      spacing: spacing.length >= 2 ? spacing : null,
      sliceThickness: sliceThick,
      isXa,
    },
    header: {
      hzpppm: frequencyMhz,
      fieldT: fieldStrengthT(frequencyMhz, nucleus),
      teMs,
      trMs,
      spectralWidthHz,
      dwellS,
      nucleus,
      sequence: tags.get("0018,0024") || tags.get("0008,103e") || "CSI",
      family: tags.get("0018,0024") || "CSI",
      refPpm,
    },
    get isPreloaded() { return Boolean(residentBytes); },
    async preload(onProgress = null, signal = null) {
      if (residentBytes) return;
      signal?.throwIfAborted();
      onProgress?.(0.1, `Loading ${name} into memory…`);
      residentBytes = await readSlice(source, specDataOffset, specDataOffset + nVox * voxBytes);
      signal?.throwIfAborted();
      onProgress?.(1, "Spectra loaded into memory");
    },
    async streamAllVoxels(onVoxel, { signal = null } = {}) {
      const voxPerSlab = Math.max(1, Math.min(nVox, Math.floor((4 * 1024 * 1024) / Math.max(1, voxBytes))));
      const real = new Float32Array(nPts);
      const imag = new Float32Array(nPts);
      for (let v0 = 0; v0 < nVox; v0 += voxPerSlab) {
        signal?.throwIfAborted();
        const vLen = Math.min(voxPerSlab, nVox - v0);
        const rel = v0 * voxBytes;
        const lenBytes = vLen * voxBytes;
        const chunk = residentBytes
          ? residentBytes.subarray(rel, rel + lenBytes)
          : await readSlice(source, specDataOffset + rel, specDataOffset + rel + lenBytes);
        const cdv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        for (let j = 0; j < vLen; j += 1) {
          const base = j * voxBytes;
          for (let t = 0; t < nPts; t += 1) {
            real[t] = cdv.getFloat32(base + t * 8, dataLittle);
            imag[t] = cdv.getFloat32(base + t * 8 + 4, dataLittle) * imSign;
          }
          onVoxel(v0 + j, real, imag);
        }
      }
    },
    async readVoxelFid(x, y, z) {
      const vIdx = x + nx * (y + ny * z);
      const rel = vIdx * voxBytes;
      const bytes = residentBytes
        ? residentBytes.subarray(rel, rel + voxBytes)
        : await readSlice(source, specDataOffset + rel, specDataOffset + rel + voxBytes);
      const sdv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const real = new Float32Array(nPts);
      const imag = new Float32Array(nPts);
      for (let t = 0; t < nPts; t += 1) {
        real[t] = sdv.getFloat32(t * 8, dataLittle);
        imag[t] = sdv.getFloat32(t * 8 + 4, dataLittle) * imSign;
      }
      return { real, imag };
    },
    async readVoxelSpectrum(x, y, z) {
      const { real, imag } = await this.readVoxelFid(x, y, z);
      const spec = isFrequencyDomain
        ? { ppm: buildPpmAxis(nPts, spectralWidthHz, frequencyMhz, refPpm), real, imag }
        : fidToSpectrum(real, imag, { spectralWidthHz, frequencyMhz, refPpm });
      return { ...spec, coilCount: 1, nucleus, dwellS, frequencyMhz };
    },
    async packVoxelRaw(x, y, z) {
      if (isFrequencyDomain) {
        throw new Error(`${name}: frequency-domain DICOM spectroscopy cannot be packed as time-domain LCModel .RAW.`);
      }
      const { real, imag } = await this.readVoxelFid(x, y, z);
      const raw = formatLcmodelRaw(real, imag, {
        id: `${name}_${x}_${y}_${z}`,
        hzpppm: frequencyMhz,
        deltat: dwellS,
        teMs,
        sequence: this.header.sequence,
      });
      const a = geometry.affine;
      const centerMm = [
        a[0][0] * x + a[0][1] * y + a[0][2] * z + a[0][3],
        a[1][0] * x + a[1][1] * y + a[1][2] * z + a[1][3],
        a[2][0] * x + a[2][1] * y + a[2][2] * z + a[2][3],
      ];
      return {
        coords: [x, y, z],
        raw,
        h2o: null,
        nunfil: nPts,
        deltat: dwellS,
        hzpppm: frequencyMhz,
        teMs,
        centerMm,
      };
    },
  };
}

/**
 * True only when a set of DICOM MRSI cubes represent distinct receiver channels
 * of the same acquisition (matching series/study/acquisition/geometry/spectrum,
 * distinct SOPInstanceUIDs when present, and explicit distinct coil identities).
 */
export function areCompatibleDicomCoils(cubes) {
  if (!cubes || cubes.length < 2) return false;
  const a = cubes[0];
  if (!a.seriesUid) return false;
  const seenCoils = new Set();
  const seenSopUids = new Set();
  if (!a.coilId) return false;
  seenCoils.add(a.coilId);
  if (a.sopInstanceUid) seenSopUids.add(a.sopInstanceUid);

  for (let i = 1; i < cubes.length; i += 1) {
    const b = cubes[i];
    if (b.seriesUid !== a.seriesUid) return false;
    if (b.studyUid !== a.studyUid) return false;
    if (a.acquisitionNumber != null || b.acquisitionNumber != null) {
      if (b.acquisitionNumber !== a.acquisitionNumber) return false;
    }
    if (!b.coilId || seenCoils.has(b.coilId)) return false;
    seenCoils.add(b.coilId);
    if (b.sopInstanceUid) {
      if (seenSopUids.has(b.sopInstanceUid)) return false;
      seenSopUids.add(b.sopInstanceUid);
    }
    if (b.dims.join(",") !== a.dims.join(",") || b.nPts !== a.nPts) return false;
    if (b.nucleus !== a.nucleus) return false;
    if (Boolean(b.isFrequencyDomain) !== Boolean(a.isFrequencyDomain)) return false;
    if (Math.abs((b.header.hzpppm ?? 0) - (a.header.hzpppm ?? 0)) > 1e-3) return false;
    if (Math.abs((b.header.spectralWidthHz ?? 0) - (a.header.spectralWidthHz ?? 0)) > 1e-2) return false;
    if (!affinesMatch(b.geometry?.affine, a.geometry?.affine)) return false;
  }
  return true;
}

/**
 * Combine multiple per-channel Siemens DICOM MRSI cubes from the same series
 * into one multi-coil lazy cube with first-point phase/SNR combination.
 */
export function combineDicomCoilCubes(cubes) {
  if (!cubes?.length) return null;
  if (cubes.length === 1) return cubes[0];
  const base = cubes[0];
  if (cubes.some((c) => Boolean(c.isFrequencyDomain) !== Boolean(base.isFrequencyDomain))) {
    throw new Error("Cannot combine mixed time-domain and frequency-domain DICOM coil cubes.");
  }
  const nCoils = cubes.length;
  return {
    ...base,
    format: `Siemens DICOM MRSI (${nCoils} coils, lazy)`,
    nCoils,
    streamAllVoxels: undefined,
    get isPreloaded() { return cubes.every((c) => c.isPreloaded); },
    async preload(onProgress = null, signal = null) {
      for (let i = 0; i < nCoils; i += 1) {
        await cubes[i].preload(null, signal);
        onProgress?.((i + 1) / nCoils, `Loaded coil ${i + 1}/${nCoils}`);
      }
    },
    async readVoxelFid(x, y, z, { coil = "combined" } = {}) {
      if (typeof coil === "number" && coil >= 0 && coil < nCoils) {
        return cubes[coil].readVoxelFid(x, y, z);
      }
      const parts = await Promise.all(cubes.map((c) => c.readVoxelFid(x, y, z)));
      const nt = base.nPts;
      const combRe = new Float32Array(nt);
      const combIm = new Float32Array(nt);
      let refBin = 0;
      if (base.isFrequencyDomain) {
        let bestPower = -1;
        for (let t = 0; t < nt; t += 1) {
          let p = 0;
          for (let c = 0; c < nCoils; c += 1) {
            const r = parts[c].real[t];
            const im = parts[c].imag[t];
            p += r * r + im * im;
          }
          if (p > bestPower) {
            bestPower = p;
            refBin = t;
          }
        }
      }
      let wNorm = 0;
      const wRe = new Float64Array(nCoils);
      const wIm = new Float64Array(nCoils);
      for (let c = 0; c < nCoils; c += 1) {
        wRe[c] = parts[c].real[refBin];
        wIm[c] = -parts[c].imag[refBin];
        wNorm += wRe[c] * wRe[c] + wIm[c] * wIm[c];
      }
      const denom = Math.sqrt(wNorm);
      if (denom > 1e-30) {
        for (let c = 0; c < nCoils; c += 1) {
          const wr = wRe[c] / denom;
          const wi = wIm[c] / denom;
          for (let t = 0; t < nt; t += 1) {
            combRe[t] += parts[c].real[t] * wr - parts[c].imag[t] * wi;
            combIm[t] += parts[c].real[t] * wi + parts[c].imag[t] * wr;
          }
        }
      }
      return { real: combRe, imag: combIm };
    },
    async readVoxelSpectrum(x, y, z, { coil = "combined" } = {}) {
      const { real, imag } = await this.readVoxelFid(x, y, z, { coil });
      const spec = base.isFrequencyDomain
        ? { ppm: buildPpmAxis(base.nPts, base.header.spectralWidthHz, base.header.hzpppm, base.header.refPpm), real, imag }
        : fidToSpectrum(real, imag, {
            spectralWidthHz: base.header.spectralWidthHz,
            frequencyMhz: base.header.hzpppm,
            refPpm: base.header.refPpm,
          });
      return { ...spec, coilCount: nCoils, nucleus: base.nucleus, dwellS: base.header.dwellS, frequencyMhz: base.header.hzpppm };
    },
    async packVoxelRaw(x, y, z) {
      if (base.isFrequencyDomain) {
        throw new Error(`${base.name}: frequency-domain DICOM spectroscopy cannot be packed as time-domain LCModel .RAW.`);
      }
      const { real, imag } = await this.readVoxelFid(x, y, z);
      const raw = formatLcmodelRaw(real, imag, {
        id: `${base.name}_${x}_${y}_${z}`,
        hzpppm: base.header.hzpppm,
        deltat: base.header.dwellS,
        teMs: base.header.teMs,
        sequence: base.header.sequence,
      });
      const a = base.geometry.affine;
      const centerMm = [
        a[0][0] * x + a[0][1] * y + a[0][2] * z + a[0][3],
        a[1][0] * x + a[1][1] * y + a[1][2] * z + a[1][3],
        a[2][0] * x + a[2][1] * y + a[2][2] * z + a[2][3],
      ];
      return {
        coords: [x, y, z],
        raw,
        h2o: null,
        nunfil: base.nPts,
        deltat: base.header.dwellS,
        hzpppm: base.header.hzpppm,
        teMs: base.header.teMs,
        centerMm,
      };
    },
  };
}

/**
 * Assemble one or more Siemens DICOM MRSI cubes from dropped files:
 * - Single cube -> returned directly.
 * - Multiple receiver channels of one acquisition -> coil-combined lazy cube.
 * - One-file-per-slice series (optionally with multiple coils per slice) ->
 *   3D slice-stacked lazy cube sorted along the slice normal.
 * - Multiple distinct series or incompatible geometry -> throws a clear error
 *   naming the specific reason.
 */
export function assembleDicomMrsiCubes(cubes) {
  if (!cubes?.length) return null;
  if (cubes.length === 1) return cubes[0];

  // Check for multiple distinct series first so folders with 2+ spectroscopy series get a clear message.
  const seriesUids = new Set(cubes.map((c) => c.seriesUid || c.seriesDescription || c.name));
  if (seriesUids.size > 1) {
    const labels = [...new Set(cubes.map((c) => c.seriesDescription || c.seriesUid || c.name))].slice(0, 4);
    throw new Error(`Found ${seriesUids.size} separate DICOM MRSI series (${labels.join(", ")}); load one spectroscopy series at a time.`);
  }

  // Case 1: distinct receiver channels of one single acquisition.
  if (areCompatibleDicomCoils(cubes)) {
    const sorted = [...cubes].sort((a, b) => (a.instanceNumber - b.instanceNumber) || a.name.localeCompare(b.name));
    return combineDicomCoilCubes(sorted);
  }

  // Case 2: one-file-per-slice 3D series (with 1 coil or matching coil sets per slice).
  const a = cubes[0];
  if (cubes.some((c) => c.dims[2] !== 1)) {
    throw new Error(`Cannot combine ${cubes.length} multi-slice DICOM MRSI files that are neither matching receiver channels nor single-slice files of one series.`);
  }
  for (let i = 1; i < cubes.length; i += 1) {
    const b = cubes[i];
    if (b.studyUid !== a.studyUid) {
      throw new Error("Cannot combine DICOM MRSI files from different studies.");
    }
    if (a.acquisitionNumber != null || b.acquisitionNumber != null) {
      if (b.acquisitionNumber !== a.acquisitionNumber) {
        throw new Error("Cannot combine DICOM MRSI files from different acquisition numbers.");
      }
    }
    if (b.dims[0] !== a.dims[0] || b.dims[1] !== a.dims[1] || b.nPts !== a.nPts) {
      throw new Error(`Cannot stack DICOM MRSI slices with differing matrix sizes (${a.dims.join("×")}×${a.nPts} vs ${b.dims.join("×")}×${b.nPts}).`);
    }
    if (b.nucleus !== a.nucleus || Boolean(b.isFrequencyDomain) !== Boolean(a.isFrequencyDomain)) {
      throw new Error("Cannot stack DICOM MRSI slices with differing nucleus or signal domain.");
    }
    if (Math.abs((b.header.hzpppm ?? 0) - (a.header.hzpppm ?? 0)) > 1e-3 || Math.abs((b.header.spectralWidthHz ?? 0) - (a.header.spectralWidthHz ?? 0)) > 1e-2) {
      throw new Error("Cannot stack DICOM MRSI slices with differing frequency or spectral width.");
    }
  }

  // Verify shared orientation (IOP) and distinct slice positions along the slice normal.
  const iop = a.dicomMeta?.iop;
  if (!iop || cubes.some((c) => !c.dicomMeta?.iop || !c.dicomMeta?.ipp)) {
    throw new Error(`Found ${cubes.length} DICOM MRSI files in the same series without distinct coil IDs or complete slice position metadata (IOP/IPP).`);
  }
  for (let i = 1; i < cubes.length; i += 1) {
    const bIop = cubes[i].dicomMeta.iop;
    if (bIop.some((v, k) => Math.abs(v - iop[k]) > 1e-3)) {
      throw new Error("Cannot stack DICOM MRSI files with differing slice orientations (ImageOrientationPatient).");
    }
    const aAx = a.geometry?.affine;
    const bAx = cubes[i].geometry?.affine;
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 2; c += 1) {
        if (Math.abs((aAx?.[r]?.[c] ?? 0) - (bAx?.[r]?.[c] ?? 0)) > 1e-3) {
          throw new Error("Cannot stack DICOM MRSI slices with differing in-plane pixel spacing.");
        }
      }
    }
  }

  // Check duplicate SOPInstanceUIDs.
  const seenSop = new Set();
  for (const c of cubes) {
    if (c.sopInstanceUid) {
      if (seenSop.has(c.sopInstanceUid)) {
        throw new Error(`Duplicate DICOM MRSI file detected (SOPInstanceUID ${c.sopInstanceUid}).`);
      }
      seenSop.add(c.sopInstanceUid);
    }
  }

  // Compute RAS slice normal from IOP (LPS -> RAS).
  const rx = [iop[0], iop[1], iop[2]];
  const cy = [iop[3], iop[4], iop[5]];
  const snLps = [
    rx[1] * cy[2] - rx[2] * cy[1],
    rx[2] * cy[0] - rx[0] * cy[2],
    rx[0] * cy[1] - rx[1] * cy[0],
  ];
  const snRas = [-snLps[0], -snLps[1], snLps[2]];
  const snNorm = Math.hypot(snRas[0], snRas[1], snRas[2]) || 1;
  const snUnit = [snRas[0] / snNorm, snRas[1] / snNorm, snRas[2] / snNorm];

  // Group files by slice origin (rounded to 0.05 mm).
  const sliceGroups = new Map();
  for (const c of cubes) {
    const o = [c.geometry.affine[0][3], c.geometry.affine[1][3], c.geometry.affine[2][3]];
    const proj = o[0] * snUnit[0] + o[1] * snUnit[1] + o[2] * snUnit[2];
    const key = Math.round(proj * 20);
    if (!sliceGroups.has(key)) sliceGroups.set(key, { proj, origin: o, cubes: [] });
    sliceGroups.get(key).cubes.push(c);
  }

  const orderedGroups = [...sliceGroups.values()].sort((u, v) => u.proj - v.proj);
  if (orderedGroups.length < 2) {
    throw new Error(`Found ${cubes.length} DICOM MRSI files at the same slice position without distinct receiver coil IDs.`);
  }
  const coilsPerSlice = orderedGroups[0].cubes.length;
  const sliceCubes = [];
  for (const grp of orderedGroups) {
    if (grp.cubes.length !== coilsPerSlice) {
      throw new Error("Cannot stack DICOM MRSI slices: unequal number of coil files per slice.");
    }
    if (coilsPerSlice === 1) {
      sliceCubes.push(grp.cubes[0]);
    } else {
      if (!areCompatibleDicomCoils(grp.cubes)) {
        throw new Error("Cannot stack DICOM MRSI slices: duplicate slice files lack distinct compatible coil IDs.");
      }
      const sortedCoils = [...grp.cubes].sort((u, v) => (u.instanceNumber - v.instanceNumber) || u.name.localeCompare(v.name));
      sliceCubes.push(combineDicomCoilCubes(sortedCoils));
    }
  }

  // Verify slices are collinear along the slice normal and evenly spaced.
  const nz = sliceCubes.length;
  const firstOrigin = orderedGroups[0].origin;
  const lastOrigin = orderedGroups[nz - 1].origin;
  const zStep = [
    (lastOrigin[0] - firstOrigin[0]) / (nz - 1),
    (lastOrigin[1] - firstOrigin[1]) / (nz - 1),
    (lastOrigin[2] - firstOrigin[2]) / (nz - 1),
  ];
  const stepLen = Math.hypot(zStep[0], zStep[1], zStep[2]);
  if (!(stepLen > 1e-3)) {
    throw new Error("Cannot stack DICOM MRSI slices with zero slice spacing.");
  }
  for (let s = 0; s < nz; s += 1) {
    const o = orderedGroups[s].origin;
    const expected = [firstOrigin[0] + s * zStep[0], firstOrigin[1] + s * zStep[1], firstOrigin[2] + s * zStep[2]];
    const err = Math.hypot(o[0] - expected[0], o[1] - expected[1], o[2] - expected[2]);
    if (err > Math.max(0.5, stepLen * 0.1)) {
      throw new Error(`Cannot stack DICOM MRSI slices: slice ${s + 1} is off-grid by ${err.toFixed(1)} mm (non-uniform spacing or shifted FOV).`);
    }
  }

  const base = sliceCubes[0];
  const [nx, ny] = base.dims;
  const affine = [
    [base.geometry.affine[0][0], base.geometry.affine[0][1], zStep[0], firstOrigin[0]],
    [base.geometry.affine[1][0], base.geometry.affine[1][1], zStep[1], firstOrigin[1]],
    [base.geometry.affine[2][0], base.geometry.affine[2][1], zStep[2], firstOrigin[2]],
    [0, 0, 0, 1],
  ];
  const geometry = {
    ...base.geometry,
    affine,
    sform: affine,
    qform: affine,
    voxelSizeMm: colNorms(affine),
    source: `${base.geometry.source} (${nz} slices stacked)`,
    synthetic: false,
  };
  return {
    ...base,
    format: `Siemens ${base.dicomMeta?.isXa ? "XA" : "VE"} DICOM MRSI (${nz} slices${coilsPerSlice > 1 ? `, ${coilsPerSlice} coils` : ""}, lazy)`,
    dims: [nx, ny, nz],
    nCoils: coilsPerSlice,
    totalBytes: cubes.reduce((sum, c) => sum + (c.totalBytes ?? 0), 0),
    geometry,
    get isPreloaded() { return sliceCubes.every((s) => s.isPreloaded); },
    async preload(onProgress = null, signal = null) {
      for (let z = 0; z < nz; z += 1) {
        await sliceCubes[z].preload(null, signal);
        onProgress?.((z + 1) / nz, `Loaded slice ${z + 1}/${nz}`);
      }
    },
    async streamAllVoxels(onVoxel, { coil = "combined", signal = null } = {}) {
      const sliceSize = nx * ny;
      for (let z = 0; z < nz; z += 1) {
        signal?.throwIfAborted();
        const sc = sliceCubes[z];
        if (typeof sc.streamAllVoxels === "function" && coil === "combined") {
          await sc.streamAllVoxels((localIdx, re, im) => {
            onVoxel(z * sliceSize + localIdx, re, im);
          }, { signal });
        } else {
          for (let y = 0; y < ny; y += 1) {
            for (let x = 0; x < nx; x += 1) {
              const { real, imag } = await sc.readVoxelFid(x, y, 0, { coil });
              onVoxel(x + nx * (y + ny * z), real, imag);
            }
          }
        }
      }
    },
    async readVoxelFid(x, y, z, opts = {}) {
      return sliceCubes[z].readVoxelFid(x, y, 0, opts);
    },
    async readVoxelSpectrum(x, y, z, opts = {}) {
      return sliceCubes[z].readVoxelSpectrum(x, y, 0, opts);
    },
    async packVoxelRaw(x, y, z) {
      const packed = await sliceCubes[z].packVoxelRaw(x, y, 0);
      const centerMm = [
        affine[0][0] * x + affine[0][1] * y + affine[0][2] * z + affine[0][3],
        affine[1][0] * x + affine[1][1] * y + affine[1][2] * z + affine[1][3],
        affine[2][0] * x + affine[2][1] * y + affine[2][2] * z + affine[2][3],
      ];
      return { ...packed, coords: [x, y, z], centerMm };
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Pre-fitted LCModel .coord grid study loader
// ---------------------------------------------------------------------------

const MAX_COORD_AXIS = 256;
const MAX_COORD_VOXELS = 65536;

/**
 * Extract 3D voxel coordinates and naming metadata from LCModel `.coord` filenames:
 * - Native LCModel multi-voxel naming `sl<slice>_<row>-<col>` -> `[col, row, slice]` (1-based)
 * - Explicit row/col/slice `r<row>_c<col>(_s<slice>)?` -> `[col, row, slice]`
 * - Explicit x/y/z `x<x>_y<y>(_z<z>)?` -> `[x, y, z]`
 * - Trailing 3 or 2 small grid integers `<a>_<b>(_<c>)?`
 * Preserves omitted Z as `null` (`hasZ: false`) so 2D grids do not falsely imply 0-based indexing.
 */
export function parseCoordVoxelMeta(filename) {
  const base = filename.split(/[\\/]/).pop().replace(/\.coord$/i, "");
  // Pattern 0: LCModel default multi-voxel naming `sl<slice>_<row>-<col>` (exes/lcmodel/src/control.rs:4103-4120).
  let m = base.match(/(?:^|[_.-])sl(\d{1,3})[_-]r?(\d{1,3})[_-]c?(\d{1,3})(?:$|[_.-])/i);
  if (m) {
    const slice = Number(m[1]);
    const row = Number(m[2]);
    const col = Number(m[3]);
    if (col < MAX_COORD_AXIS && row < MAX_COORD_AXIS && slice < MAX_COORD_AXIS) {
      return { coords: [col, row, slice], hasZ: true, nativeLcmodel: true };
    }
  }
  // Pattern 1a: explicit x/y(/z)
  m = base.match(/(?:^|[_.-])x(\d{1,3})[_-]?y(\d{1,3})(?:[_-]?z(\d{1,3}))?(?:$|[_.-])/i);
  if (m) {
    return { coords: [Number(m[1]), Number(m[2]), m[3] != null ? Number(m[3]) : null], hasZ: m[3] != null, nativeLcmodel: false };
  }
  // Pattern 1b: explicit r<row>_c<col>(_s<slice>)? -> col is x, row is y, slice is z.
  m = base.match(/(?:^|[_.-])r(\d{1,3})[_-]?c(\d{1,3})(?:[_-]?s(\d{1,3}))?(?:$|[_.-])/i);
  if (m) {
    return { coords: [Number(m[2]), Number(m[1]), m[3] != null ? Number(m[3]) : null], hasZ: m[3] != null, nativeLcmodel: false };
  }
  // Reject trailing ISO-like date stamps (e.g. scan_2024_06_01) so _06_01 is never read as (x, y).
  if (/(?:^|[_.-])(19|20)\d{2}[_.-]\d{1,2}[_.-]\d{1,2}$/.test(base)) return null;
  // Pattern 2: trailing 3 small grid integers preceded by a delimiter boundary (rejects te30_120_300).
  m = base.match(/(?:^|[_.-])(\d{1,3})[_.-](\d{1,3})[_.-](\d{1,3})$/);
  if (m && Number(m[1]) < MAX_COORD_AXIS && Number(m[2]) < MAX_COORD_AXIS && Number(m[3]) < MAX_COORD_AXIS) {
    return { coords: [Number(m[1]), Number(m[2]), Number(m[3])], hasZ: true, nativeLcmodel: false };
  }
  // Pattern 3: trailing 2 small grid integers preceded by a delimiter boundary.
  m = base.match(/(?:^|[_.-])(\d{1,3})[_.-](\d{1,3})$/);
  if (m && Number(m[1]) < MAX_COORD_AXIS && Number(m[2]) < MAX_COORD_AXIS) {
    return { coords: [Number(m[1]), Number(m[2]), null], hasZ: false, nativeLcmodel: false };
  }
  return null;
}

/** Extract 3D voxel coordinates `[x, y, z]` (with omitted z as 0) from common LCModel .coord filenames. */
export function parseCoordVoxelCoords(filename) {
  const info = parseCoordVoxelMeta(filename);
  if (!info) return null;
  return [info.coords[0], info.coords[1], info.coords[2] ?? 0];
}

/**
 * Assemble a pre-fitted MRSI result directly from an array of `{ name, text }`
 * LCModel `.coord` files (preserving PPMGAP windows and per-voxel tables/curves).
 * Supports one study-wide `indexBase` (`"auto" | 0 | 1`) and an optional
 * `referenceGeometry` (`{ dims, affine, sform?, qform?, sformCode?, qformCode?, source? }`)
 * from a user-supplied NIfTI defining the true world-space grid affine.
 */
export function loadCoordGridStudy(entries, {
  name = "LCModel .coord study",
  voxelMm = null,
  dims: explicitDims = null,
  referenceGeometry = null,
  indexBase = "auto",
} = {}) {
  const parsed = [];
  const warnings = [];
  for (const e of entries ?? []) {
    const meta = parseCoordVoxelMeta(e.name);
    if (!meta) continue;
    const coord = parseCoord(e.text);
    if (!coord.ppm.length && !coord.rows.length) continue;
    if (coord.ppm.some((p) => !Number.isFinite(p))) {
      throw new Error(`${e.name}: unreadable value in .coord ppm axis.`);
    }
    if (coord.parseWarnings?.length) {
      warnings.push(`${e.name}: ${coord.parseWarnings[0]}${coord.parseWarnings.length > 1 ? ` (+${coord.parseWarnings.length - 1} more)` : ""}`);
    }
    parsed.push({ name: e.name, coords: meta.coords, hasZ: meta.hasZ, nativeLcmodel: meta.nativeLcmodel, coord });
  }
  if (!parsed.length) throw new Error("No readable LCModel .coord files with voxel coordinates were found.");

  // Compute global min/max across explicitly parsed coordinates only (omitted Z does NOT count as 0!).
  const anyZ = parsed.some((p) => p.hasZ);
  const anyNative = parsed.some((p) => p.nativeLcmodel);
  let minExplicit = Infinity;
  const maxRaw = [-Infinity, -Infinity, -Infinity];
  for (const p of parsed) {
    if (p.coords[0] < minExplicit) minExplicit = p.coords[0];
    if (p.coords[1] < minExplicit) minExplicit = p.coords[1];
    if (p.hasZ && p.coords[2] < minExplicit) minExplicit = p.coords[2];
    if (p.coords[0] > maxRaw[0]) maxRaw[0] = p.coords[0];
    if (p.coords[1] > maxRaw[1]) maxRaw[1] = p.coords[1];
    if (p.hasZ && p.coords[2] > maxRaw[2]) maxRaw[2] = p.coords[2];
  }

  const targetDims = referenceGeometry?.dims ? [...referenceGeometry.dims] : (explicitDims ? [...explicitDims] : null);
  const fitsDims = (base, d) => parsed.every((p) => {
    const x = p.coords[0] - base;
    const y = p.coords[1] - base;
    const z = p.hasZ ? p.coords[2] - base : 0;
    return x >= 0 && y >= 0 && z >= 0 && x < d[0] && y < d[1] && z < d[2];
  });

  // One study-wide index base decision (0-based or 1-based) applied to all explicit axes.
  let resolvedBase;
  let indexBaseAmbiguous = false;
  if (indexBase === 0 || indexBase === 1) {
    resolvedBase = indexBase;
    if (minExplicit - resolvedBase < 0) {
      throw new Error(`Cannot apply ${resolvedBase}-based indexing: filenames contain coordinate ${minExplicit}.`);
    }
    if (targetDims && !fitsDims(resolvedBase, targetDims)) {
      throw new Error(`Parsed .coord coordinates (${resolvedBase}-based) do not fit grid dimensions ${targetDims.join("×")}.`);
    }
  } else if (targetDims) {
    const ok0 = fitsDims(0, targetDims);
    const ok1 = minExplicit >= 1 && fitsDims(1, targetDims);
    if (!ok0 && !ok1) {
      throw new Error(`Parsed .coord coordinates do not fit reference grid dimensions ${targetDims.join("×")} under either 0-based or 1-based indexing.`);
    }
    if (ok0 && !ok1) resolvedBase = 0;
    else if (ok1 && !ok0) resolvedBase = 1;
    else if (minExplicit === 0) resolvedBase = 0;
    else if (anyNative || minExplicit === 1) resolvedBase = 1;
    else {
      resolvedBase = 0;
      indexBaseAmbiguous = true;
    }
  } else if (minExplicit === 0) {
    resolvedBase = 0;
  } else if (anyNative || minExplicit === 1) {
    resolvedBase = 1;
  } else {
    resolvedBase = 0;
    indexBaseAmbiguous = true;
  }

  if (indexBaseAmbiguous) {
    warnings.push(`Partial .coord indices start at ${minExplicit}; assumed 0-based indexing (switch to 1-based in the viewer if coordinates are 1-based).`);
  }

  const dims = targetDims ?? [
    maxRaw[0] - resolvedBase + 1,
    maxRaw[1] - resolvedBase + 1,
    anyZ ? maxRaw[2] - resolvedBase + 1 : 1,
  ];
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  if (nx > MAX_COORD_AXIS || ny > MAX_COORD_AXIS || nz > MAX_COORD_AXIS || total > MAX_COORD_VOXELS) {
    throw new Error(`Parsed .coord grid dimensions (${nx}×${ny}×${nz} = ${total} voxels) exceed the ${MAX_COORD_VOXELS}-voxel limit; check that filenames end in voxel grid indices.`);
  }

  let geometry;
  if (referenceGeometry?.affine) {
    const refAff = referenceGeometry.affine.map((row) => Array.from(row));
    geometry = {
      affine: refAff,
      sform: referenceGeometry.sform ? referenceGeometry.sform.map((row) => Array.from(row)) : refAff,
      qform: referenceGeometry.qform ? referenceGeometry.qform.map((row) => Array.from(row)) : refAff,
      sformCode: referenceGeometry.sformCode ?? 1,
      qformCode: referenceGeometry.qformCode ?? 1,
      voxelSizeMm: colNorms(refAff),
      sourceNiftiVersion: referenceGeometry.sourceNiftiVersion ?? 1,
      source: referenceGeometry.source ?? "Reference NIfTI geometry",
      synthetic: false,
    };
  } else {
    const synthetic = !voxelMm;
    const vmm = voxelMm ?? [10, 10, 10];
    const affine = [
      [vmm[0], 0, 0, -((nx - 1) * vmm[0]) / 2],
      [0, vmm[1], 0, -((ny - 1) * vmm[1]) / 2],
      [0, 0, vmm[2], -((nz - 1) * vmm[2]) / 2],
      [0, 0, 0, 1],
    ];
    geometry = {
      affine,
      sform: affine,
      qform: affine,
      sformCode: 1,
      qformCode: 1,
      voxelSizeMm: [...vmm],
      sourceNiftiVersion: null,
      source: synthetic ? "LCModel .coord grid (index space — no world geometry)" : "LCModel .coord grid (voxel spacing)",
      synthetic,
    };
  }
  const affine = geometry.affine;

  const mask = {
    dims,
    totalVoxels: total,
    selectedCount: 0,
    selected: new Array(total).fill(false),
    snr: new Array(total).fill(0),
    lipidRatio: new Array(total).fill(0),
    inVoi: new Array(total).fill(false),
    reasons: new Array(total).fill("no_coord"),
  };

  const voxels = Array.from({ length: total }, (_, idx) => ({
    index: idx,
    coords: [idx % nx, Math.floor(idx / nx) % ny, Math.floor(idx / (nx * ny))],
    status: MRSI_VOXEL_STATUS.masked,
    maskReason: "no_coord",
    rawSnr: 0,
    lipidRatio: 0,
    inVoi: false,
    centerMm: null,
    fit: null,
    error: null,
  }));

  const seenIndices = new Map();
  let ppmRange = [4.0, 0.2];
  for (const p of parsed) {
    const x = p.coords[0] - resolvedBase;
    const y = p.coords[1] - resolvedBase;
    const z = p.hasZ ? p.coords[2] - resolvedBase : 0;
    if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz) {
      throw new Error(`${p.name}: voxel coordinate (${x}, ${y}, ${z}) lies outside the ${nx}×${ny}×${nz} grid.`);
    }
    const idx = x + nx * (y + ny * z);
    if (seenIndices.has(idx)) {
      throw new Error(`Duplicate .coord voxel (${x}, ${y}, ${z}) from "${seenIndices.get(idx)}" and "${p.name}".`);
    }
    seenIndices.set(idx, p.name);
    const rows = presentRows(p.coord.rows ?? []);
    if (p.coord.ppm.length >= 2) {
      ppmRange = [Math.max(p.coord.ppm[0], p.coord.ppm[p.coord.ppm.length - 1]), Math.min(p.coord.ppm[0], p.coord.ppm[p.coord.ppm.length - 1])];
    }
    const snr = p.coord.summary?.snr ?? 0;
    mask.selected[idx] = true;
    mask.selectedCount += 1;
    mask.snr[idx] = snr;
    mask.inVoi[idx] = true;
    mask.reasons[idx] = "coord_file";
    voxels[idx] = {
      index: idx,
      coords: [x, y, z],
      status: MRSI_VOXEL_STATUS.fitted,
      maskReason: "coord_file",
      rawSnr: snr,
      lipidRatio: 0,
      inVoi: true,
      centerMm: [
        affine[0][0] * x + affine[0][1] * y + affine[0][2] * z + affine[0][3],
        affine[1][0] * x + affine[1][1] * y + affine[1][2] * z + affine[1][3],
        affine[2][0] * x + affine[2][1] * y + affine[2][2] * z + affine[2][3],
      ],
      fit: {
        method: "lcmodel",
        coord: p.coord,
        rows,
        ratioTo: p.coord.ratioTo,
        unit: "a.u.",
        water: false,
        eccApplied: false,
        range: ppmRange,
      },
      error: null,
    };
  }

  const agg = aggregateMrsiMaps(dims, voxels, mask);
  const representative = voxels
    .filter((v) => v.status === MRSI_VOXEL_STATUS.fitted)
    .sort((a, b) => (b.fit?.coord?.summary?.snr ?? 0) - (a.fit?.coord?.summary?.snr ?? 0))[0] ?? null;

  return {
    kind: "mrsi",
    prefitted: true,
    name,
    format: "LCModel .coord grid",
    dims,
    nucleus: "1H",
    geometry,
    hammingApplied: false,
    mask,
    method: "lcmodel",
    basis: { id: "external-coord", label: "Pre-fitted LCModel .coord files" },
    range: ppmRange,
    generated: new Date(),
    voxels,
    representativeIndex: representative?.index ?? null,
    indexBase: resolvedBase,
    indexBaseAmbiguous,
    warnings,
    _coordEntries: entries,
    ...agg,
  };
}

// ---------------------------------------------------------------------------
// 4. 2H Deuterium Metabolic Imaging (DMI) COMPLEX64 NIfTI + JSON sidecar loader
// ---------------------------------------------------------------------------

/**
 * Load one or more repetitions of a 2H DMI study (`COMPLEX64` 4D NIfTI + JSON sidecar).
 * Validates matching dimensions & spectral metadata across repetitions and preserves
 * valid qform geometry when sform is absent.
 */
export function loadDmiStudy(repetitions, { name = "2H DMI study" } = {}) {
  if (!repetitions?.length) throw new Error("No DMI repetition files supplied.");
  const cubes = repetitions.map((rep, rIdx) => {
    const raw = maybeGunzip(rep.bytes);
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const little = dv.getInt32(0, true) === 348;
    if (!little && dv.getInt32(0, false) !== 348) throw new Error(`${rep.name}: expected NIfTI-1 file.`);
    const datatype = dv.getInt16(70, little);
    if (datatype !== 32) throw new Error(`${rep.name}: expected COMPLEX64 (datatype 32), got ${datatype}.`);
    const ndim = dv.getInt16(40, little);
    if (ndim < 4 || ndim > 7) throw new Error(`${rep.name}: expected 4D DMI NIfTI (got ndim=${ndim}).`);
    const nx = dv.getInt16(42, little);
    const ny = dv.getInt16(44, little);
    const nz = Math.max(1, dv.getInt16(46, little));
    const nt = dv.getInt16(48, little);
    if (!(nx > 0 && ny > 0 && nz > 0 && nt > 0)) {
      throw new Error(`${rep.name}: DMI NIfTI has non-positive dimensions (${nx}×${ny}×${nz}×${nt}).`);
    }
    const meta = rep.meta ?? {};
    let nCoils = 1;
    for (let k = 5; k <= ndim; k += 1) {
      const sz = dv.getInt16(40 + k * 2, little);
      if (sz <= 0) throw new Error(`${rep.name}: DMI NIfTI has non-positive dim_${k}=${sz}.`);
      if (sz <= 1) continue;
      const tag = typeof meta[`dim_${k}`] === "string" ? meta[`dim_${k}`].trim().toUpperCase() : "";
      if (k === 5 && tag === "DIM_COIL" && nCoils === 1) {
        nCoils = sz;
      } else {
        throw new Error(`${rep.name}: DMI file has dim_${k}=${sz}. This reader requires one coil-combined 4D spectrum cube per repetition (or an explicit dim_5="DIM_COIL" sidecar tag). Combine coils or split repetitions before loading.`);
      }
    }
    const voxOffset = Math.max(352, Math.round(dv.getFloat32(108, little)) || 352);
    const count = nx * ny * nz * nt * nCoils;
    if (!Number.isSafeInteger(count * 8) || voxOffset + count * 8 > raw.byteLength) {
      throw new Error(`${rep.name}: truncated COMPLEX64 cube.`);
    }

    const nucleus = parseNucleus(meta.nucleus ?? "2H");
    const spectralWidthHz = Number(meta.spectralWidthHz) || 1000;
    const frequencyMhz = Number(meta.spectrometerFrequencyMhz) || 46.0;
    const refPpm = Number.isFinite(meta.referencePpm) ? Number(meta.referencePpm) : defaultRefPpm(nucleus);
    const isTimeDomain = meta.isTimeDomain !== false;
    const imagSign = meta.imagSign === -1 ? -1 : 1;

    // Always prefer valid sform, then qform (scaled by xyzt_units); only synthesize
    // centered isotropic FOV when the NIfTI header provides no valid geometry.
    const { xyzScale } = xyztScales(raw[123] & 0x07);
    const qformCode = dv.getInt16(252, little);
    const sformCode = dv.getInt16(254, little);
    let affine = null;
    let synthetic = false;
    if (sformCode > 0) {
      affine = scaleAffineXyz([
        [dv.getFloat32(280, little), dv.getFloat32(284, little), dv.getFloat32(288, little), dv.getFloat32(292, little)],
        [dv.getFloat32(296, little), dv.getFloat32(300, little), dv.getFloat32(304, little), dv.getFloat32(308, little)],
        [dv.getFloat32(312, little), dv.getFloat32(316, little), dv.getFloat32(320, little), dv.getFloat32(324, little)],
        [0, 0, 0, 1],
      ], xyzScale);
    } else if (qformCode > 0) {
      const qfac = dv.getFloat32(76, little) < 0 ? -1 : 1;
      const pix = [Math.abs(dv.getFloat32(80, little)) || 1, Math.abs(dv.getFloat32(84, little)) || 1, Math.abs(dv.getFloat32(88, little)) || 1];
      affine = scaleAffineXyz(qformAffine(
        qfac,
        pix,
        dv.getFloat32(256, little),
        dv.getFloat32(260, little),
        dv.getFloat32(264, little),
        [dv.getFloat32(268, little), dv.getFloat32(272, little), dv.getFloat32(276, little)],
      ), xyzScale);
    } else {
      synthetic = true;
      const fov = Number(meta.fovMm) || 240;
      const step = fov / Math.max(nx, ny, nz);
      affine = [
        [step, 0, 0, -((nx - 1) * step) / 2],
        [0, step, 0, -((ny - 1) * step) / 2],
        [0, 0, step, -((nz - 1) * step) / 2],
        [0, 0, 0, 1],
      ];
    }

    const nVox = nx * ny * nz;
    const specRe = new Float32Array(nVox * nt);
    const specIm = new Float32Array(nVox * nt);
    const totalSignal = new Float32Array(nVox);
    const ppm = buildPpmAxis(nt, spectralWidthHz, frequencyMhz, refPpm);

    const tmpRe = new Float32Array(nt);
    const tmpIm = new Float32Array(nt);
    // Conjugate time-domain FIDs to match FID-A internal convention; keep already
    // frequency-domain spectra un-flipped unless the sidecar sets imagSign: -1.
    const tdConj = isTimeDomain ? -1 : 1;
    const coilStride = nVox * nt;
    for (let v = 0; v < nVox; v += 1) {
      if (nCoils === 1) {
        for (let t = 0; t < nt; t += 1) {
          const off = voxOffset + (v + t * nVox) * 8;
          tmpRe[t] = dv.getFloat32(off, little);
          tmpIm[t] = dv.getFloat32(off + 4, little) * tdConj * imagSign;
        }
      } else {
        // Explicitly tagged DIM_COIL: phase/SNR-weighted coil combination.
        // Use t = 0 for time-domain FIDs; for frequency-domain spectra use the
        // highest-power frequency bin so zero/noisy spectrum edges never collapse the signal.
        let refT = 0;
        if (!isTimeDomain) {
          let bestPow = -1;
          for (let t = 0; t < nt; t += 1) {
            let p = 0;
            for (let c = 0; c < nCoils; c += 1) {
              const off = voxOffset + (v + t * nVox + c * coilStride) * 8;
              const r = dv.getFloat32(off, little);
              const im = dv.getFloat32(off + 4, little);
              p += r * r + im * im;
            }
            if (p > bestPow) {
              bestPow = p;
              refT = t;
            }
          }
        }
        const wRe = new Float64Array(nCoils);
        const wIm = new Float64Array(nCoils);
        let wNorm = 0;
        for (let c = 0; c < nCoils; c += 1) {
          const off0 = voxOffset + (v + refT * nVox + c * coilStride) * 8;
          const r0 = dv.getFloat32(off0, little);
          const i0 = dv.getFloat32(off0 + 4, little) * tdConj * imagSign;
          wRe[c] = r0;
          wIm[c] = -i0;
          wNorm += r0 * r0 + i0 * i0;
        }
        const denom = Math.sqrt(wNorm);
        tmpRe.fill(0);
        tmpIm.fill(0);
        if (denom > 1e-30) {
          for (let c = 0; c < nCoils; c += 1) {
            const wr = wRe[c] / denom;
            const wi = wIm[c] / denom;
            const cBase = v + c * coilStride;
            for (let t = 0; t < nt; t += 1) {
              const off = voxOffset + (cBase + t * nVox) * 8;
              const re = dv.getFloat32(off, little);
              const im = dv.getFloat32(off + 4, little) * tdConj * imagSign;
              tmpRe[t] += re * wr - im * wi;
              tmpIm[t] += re * wi + im * wr;
            }
          }
        }
      }
      let outRe;
      let outIm;
      if (isTimeDomain) {
        const ft = fftComplex(tmpRe, tmpIm, true);
        outRe = fftShift(ft.real);
        outIm = fftShift(ft.imag);
      } else {
        outRe = Float32Array.from(tmpRe);
        outIm = Float32Array.from(tmpIm);
      }
      let magSum = 0;
      for (let t = 0; t < nt; t += 1) {
        specRe[v * nt + t] = outRe[t];
        specIm[v * nt + t] = outIm[t];
        magSum += Math.hypot(outRe[t], outIm[t]);
      }
      totalSignal[v] = magSum;
    }

    return {
      repetitionIndex: rIdx,
      name: rep.name,
      acquisitionTimeS: Number.isFinite(meta.acquisitionTimeS) ? Number(meta.acquisitionTimeS) : null,
      dims: [nx, ny, nz],
      nPts: nt,
      nucleus,
      ppm,
      specRe,
      specIm,
      totalSignal,
      spectralWidthHz,
      frequencyMhz,
      refPpm,
      dwellS: 1 / spectralWidthHz,
      geometry: {
        affine,
        sform: affine,
        qform: affine,
        sformCode: 1,
        qformCode: 1,
        voxelSizeMm: colNorms(affine),
        sourceNiftiVersion: 1,
        source: synthetic ? `${nucleus} DMI NIfTI (synthesized FOV)` : `${nucleus} DMI NIfTI + JSON sidecar`,
        synthetic,
      },
    };
  });

  // Validate all repetitions share identical spatial dimensions, geometry, & spectral axis.
  const first = cubes[0];
  for (let i = 1; i < cubes.length; i += 1) {
    const c = cubes[i];
    if (c.dims.join(",") !== first.dims.join(",") || c.nPts !== first.nPts) {
      throw new Error(`DMI repetition ${c.name} (${c.dims.join("×")}×${c.nPts}) does not match ${first.name} (${first.dims.join("×")}×${first.nPts}).`);
    }
    if (c.nucleus !== first.nucleus || Math.abs(c.spectralWidthHz - first.spectralWidthHz) > 1e-2 || Math.abs(c.frequencyMhz - first.frequencyMhz) > 1e-2) {
      throw new Error(`DMI repetition ${c.name} has mismatched spectral metadata compared to ${first.name}.`);
    }
    if (!affinesMatch(c.geometry.affine, first.geometry.affine)) {
      throw new Error(`DMI repetition ${c.name} has mismatched spatial geometry (affine) compared to ${first.name}.`);
    }
  }

  const [nx, ny, nz] = first.dims;
  const total = nx * ny * nz;
  let snrMax = 1e-12;
  for (let i = 0; i < first.totalSignal.length; i += 1) {
    if (first.totalSignal[i] > snrMax) snrMax = first.totalSignal[i];
  }
  const selected = Array.from(first.totalSignal, (v) => v >= snrMax * 0.1);

  return {
    kind: "lazy-mrsi",
    dmi: true,
    format: `${first.nucleus} DMI MRSI (${cubes.length} rep${cubes.length > 1 ? "s" : ""})`,
    name,
    dims: first.dims,
    nPts: first.nPts,
    nCoils: 1,
    nDyn: cubes.length,
    nucleus: first.nucleus,
    totalBytes: repetitions.reduce((s, r) => s + (r.bytes?.byteLength ?? 0), 0),
    geometry: first.geometry,
    repetitions: cubes,
    timesS: cubes.map((c) => c.acquisitionTimeS),
    totalSignal: first.totalSignal,
    mask: {
      dims: first.dims,
      totalVoxels: total,
      selectedCount: selected.filter(Boolean).length,
      selected,
      snr: Array.from(first.totalSignal),
      lipidRatio: new Array(total).fill(0),
      inVoi: selected,
      reasons: selected.map((s) => (s ? "selected" : "low_signal")),
    },
    header: {
      hzpppm: first.frequencyMhz,
      fieldT: fieldStrengthT(first.frequencyMhz, first.nucleus),
      teMs: 0,
      trMs: 0,
      spectralWidthHz: first.spectralWidthHz,
      dwellS: first.dwellS,
      nucleus: first.nucleus,
      sequence: "2H-DMI",
      family: "DMI",
      refPpm: first.refPpm,
    },
    isPreloaded: true,
    async preload() {},
    async readVoxelSpectrum(x, y, z, { repetition = 0 } = {}) {
      const rep = cubes[Math.max(0, Math.min(cubes.length - 1, repetition))];
      const v = x + nx * (y + ny * z);
      const off = v * rep.nPts;
      return {
        ppm: rep.ppm,
        real: rep.specRe.subarray(off, off + rep.nPts),
        imag: rep.specIm.subarray(off, off + rep.nPts),
        coilCount: 1,
        nucleus: rep.nucleus,
        dwellS: rep.dwellS,
        frequencyMhz: rep.frequencyMhz,
      };
    },
    async readVoxelRepetitions(x, y, z) {
      return Promise.all(cubes.map((_, r) => this.readVoxelSpectrum(x, y, z, { repetition: r })));
    },
  };
}
