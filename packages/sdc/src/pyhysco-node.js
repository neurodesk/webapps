// Node runner for reverse phase-encoding PyHySCO susceptibility distortion correction.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { inflateGzip } from '@neurodesk/webapp-components/file-io/nifti';
import { companions } from '@neurodesk/n4/node';
import {
  parseNiftiVolumeHeader,
  readNiftiVolume,
  writeNiftiVolume,
} from '@neurodesk/webapp-components/file-io/nifti-volume';
import { isReversePair, loadSdcCpu as loadSdc, phaseEncoding } from './wasm-cpu.js';

export const DEFAULT_READOUT_SECONDS = 0.05;
export const VALID_PE_DIR_OPTIONS = Object.freeze(['auto', 'i', 'i-', 'j', 'j-']);

function stripNiftiExt(name) {
  return name.replace(/\.nii(\.gz)?$/i, '');
}

function positiveFinite(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function axisFromDirection(dir) {
  const s = String(dir ?? '').trim();
  return s === 'i' || s === 'i-' ? 'i' : s === 'j' || s === 'j-' ? 'j' : null;
}

function sidecarReadout(sidecar, dims, peDir) {
  if (positiveFinite(sidecar?.TotalReadoutTime)) return sidecar.TotalReadoutTime;
  const axisChar = axisFromDirection(peDir ?? sidecar?.PhaseEncodingDirection ?? sidecar?.PhaseEncodingAxis);
  const axisIndex = axisChar === 'i' ? 0 : axisChar === 'j' ? 1 : -1;
  const lines = axisIndex >= 0 ? dims[axisIndex] : 0;
  if (positiveFinite(sidecar?.EffectiveEchoSpacing) && lines > 1) {
    return Number((sidecar.EffectiveEchoSpacing * (lines - 1)).toPrecision(12));
  }
  return null;
}

async function readOptionalJson(path) {
  if (!path) return null;
  const raw = await readFile(path, 'utf8');
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

function voxelSizesFromAffine(affine) {
  return [0, 1, 2].map((col) => Math.hypot(affine[0][col], affine[1][col], affine[2][col]));
}

async function read3dOrSingleVolume(rawBytes, label, { singleVolume = false } = {}) {
  const bytes = await inflateGzip(rawBytes);
  const hdr = parseNiftiVolumeHeader(bytes);
  const nt = hdr.dims[0] >= 4 ? hdr.dims[4] : 1;
  if (singleVolume && nt > 1) {
    throw new Error(`${label} is a 4D volume (${nt} frames); --single-volume requires a single 3D volume.`);
  }
  if (nt > 1) {
    throw new Error(`${label} has ${nt} volumes; PyHySCO CLI currently expects 3D b0 volumes.`);
  }
  return readNiftiVolume(bytes);
}

function assertMatchingGrids(vol1, vol2) {
  for (let a = 0; a < 3; a++) {
    if (vol1.dims[a] !== vol2.dims[a]) {
      throw new Error(`Input grid mismatch: image1 is ${vol1.dims.join('x')}, image2 is ${vol2.dims.join('x')}; resample one onto the other's grid first.`);
    }
  }
  let differs = false;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      if (Math.abs(vol1.affine[r][c] - vol2.affine[r][c]) > 1e-2) differs = true;
    }
  }
  if (!differs) return;
  const world = (a, [i, j, k]) => [
    a[0][0] * i + a[0][1] * j + a[0][2] * k + a[0][3],
    a[1][0] * i + a[1][1] * j + a[1][2] * k + a[1][3],
    a[2][0] * i + a[2][1] * j + a[2][2] * k + a[2][3],
  ];
  let maxCornerMm = 0;
  for (const i of [0, Math.max(0, vol1.dims[0] - 1)]) {
    for (const j of [0, Math.max(0, vol1.dims[1] - 1)]) {
      for (const k of [0, Math.max(0, vol1.dims[2] - 1)]) {
        const p = world(vol1.affine, [i, j, k]);
        const q = world(vol2.affine, [i, j, k]);
        maxCornerMm = Math.max(maxCornerMm, Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
      }
    }
  }
  let maxAngleDeg = 0;
  for (let axis = 0; axis < 3; axis++) {
    const n1 = Math.hypot(vol1.affine[0][axis], vol1.affine[1][axis], vol1.affine[2][axis]);
    const n2 = Math.hypot(vol2.affine[0][axis], vol2.affine[1][axis], vol2.affine[2][axis]);
    if (n1 > 0 && n2 > 0) {
      const dot = (vol1.affine[0][axis] * vol2.affine[0][axis] + vol1.affine[1][axis] * vol2.affine[1][axis] + vol1.affine[2][axis] * vol2.affine[2][axis]) / (n1 * n2);
      maxAngleDeg = Math.max(maxAngleDeg, (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI);
    }
  }
  const parts = [];
  if (maxAngleDeg >= 0.05) parts.push(`${maxAngleDeg.toFixed(1)}° orientation offset`);
  const cornerText = maxCornerMm >= 0.1
    ? maxCornerMm.toFixed(1)
    : maxCornerMm >= 0.01
      ? maxCornerMm.toFixed(2)
      : maxCornerMm > 0
        ? maxCornerMm.toFixed(3)
        : '0';
  parts.push(`up to ${cornerText} mm at the grid corners`);
  throw new Error(`Input images share matrix size (${vol1.dims.join('x')}) but their affines differ (${parts.join(', ')}); resample one onto the other's grid first.`);
}

export function resolvePhaseEncoding({ peDir = 'auto', sidecar1 = null, sidecar2 = null } = {}) {
  const mode = String(peDir ?? 'auto').trim();
  if (!VALID_PE_DIR_OPTIONS.includes(mode)) {
    throw new Error(`--pe-dir must be one of ${VALID_PE_DIR_OPTIONS.join(', ')}, got "${mode}".`);
  }

  // Always inspect both sidecars so explicit --pe-dir can supply missing polarity/direction
  // without silently overriding contradictory acquisitions (same-direction or orthogonal axes).
  const d1 = sidecar1?.PhaseEncodingDirection ? String(sidecar1.PhaseEncodingDirection).trim() : null;
  const d2 = sidecar2?.PhaseEncodingDirection ? String(sidecar2.PhaseEncodingDirection).trim() : null;
  if (d1) phaseEncoding(d1);
  if (d2) phaseEncoding(d2);
  if (d1 && d2 && !isReversePair(d1, d2)) {
    throw new Error(`Input sidecars do not have opposite PhaseEncodingDirection (${d1} vs ${d2}).`);
  }
  const a1 = axisFromDirection(d1 ?? sidecar1?.PhaseEncodingAxis);
  const a2 = axisFromDirection(d2 ?? sidecar2?.PhaseEncodingAxis);
  if (a1 && a2 && a1 !== a2) {
    throw new Error(`Input sidecars disagree on phase-encoding axis (${a1} vs ${a2}).`);
  }

  if (mode !== 'auto') {
    phaseEncoding(mode);
    const modeAxis = axisFromDirection(mode);
    if (a1 && a1 !== modeAxis) {
      throw new Error(`Specified --pe-dir ${mode} conflicts with image1 sidecar axis (${a1}).`);
    }
    if (a2 && a2 !== modeAxis) {
      throw new Error(`Specified --pe-dir ${mode} conflicts with image2 sidecar axis (${a2}).`);
    }
    if (d1 && d1 !== mode) {
      throw new Error(`Specified --pe-dir ${mode} conflicts with image1 PhaseEncodingDirection (${d1}).`);
    }
    if (d2 && !isReversePair(mode, d2)) {
      throw new Error(`Specified --pe-dir ${mode} does not oppose image2 PhaseEncodingDirection (${d2}).`);
    }
    return { direction: mode, polarityAssumed: false, source: 'cli' };
  }

  if (d1) {
    return { direction: d1, polarityAssumed: false, source: 'sidecar' };
  }
  if (d2) {
    const rev = d2.endsWith('-') ? d2.slice(0, -1) : `${d2}-`;
    return { direction: rev, polarityAssumed: false, source: 'sidecar' };
  }

  // Philips dcm2niix sidecars expose PhaseEncodingAxis ("i" or "j") without sign polarity.
  if (a1) {
    return { direction: a1, polarityAssumed: true, source: 'sidecar-axis-assumed-polarity' };
  }

  throw new Error(
    'Missing PhaseEncodingDirection (and PhaseEncodingAxis) in image1 JSON sidecar. Supply --pe-dir i|i-|j|j- or provide BIDS JSON sidecars.',
  );
}

export async function runPyhyscoFiles({
  image1,
  image2,
  outputDir,
  json1 = undefined,
  json2 = undefined,
  peDir = 'auto',
  totalReadoutTime = undefined,
  singleVolume = false,
  reportPath = undefined,
  onProgress = () => {},
}) {
  const [comp1, comp2] = await Promise.all([
    companions(image1, { json: json1 }),
    companions(image2, { json: json2 }),
  ]);
  const [raw1, raw2, sidecar1, sidecar2] = await Promise.all([
    readFile(image1),
    readFile(image2),
    readOptionalJson(comp1.json),
    readOptionalJson(comp2.json),
  ]);

  const vol1 = await read3dOrSingleVolume(raw1, 'image1', { singleVolume });
  const vol2 = await read3dOrSingleVolume(raw2, 'image2', { singleVolume });
  assertMatchingGrids(vol1, vol2);

  const pe = resolvePhaseEncoding({ peDir, sidecar1, sidecar2 });

  let readout;
  let readoutAssumed = false;
  let readoutSource = 'cli';
  if (totalReadoutTime !== undefined) {
    if (!positiveFinite(totalReadoutTime)) {
      throw new Error('--readout must be a positive finite number of seconds.');
    }
    readout = totalReadoutTime;
  } else {
    const r1 = sidecarReadout(sidecar1, vol1.dims, pe.direction);
    const r2 = sidecarReadout(sidecar2, vol2.dims, pe.direction);
    if (r1 !== null && r2 !== null && Math.abs(r1 - r2) > 1e-6) {
      throw new Error(`Input sidecars have unequal TotalReadoutTime (${r1} s vs ${r2} s); PyHySCO requires equal readout times.`);
    }
    if (r1 !== null || r2 !== null) {
      readout = r1 ?? r2;
      readoutSource = 'sidecar';
    } else {
      readout = DEFAULT_READOUT_SECONDS;
      readoutAssumed = true;
      readoutSource = 'default';
    }
  }

  onProgress(`Running PyHySCO (PE=${pe.direction}, readout=${readout}s)...`);
  const wasmBytes = await readFile(new URL('./sdc.wasm', import.meta.url));
  const sdc = await loadSdc(wasmBytes);
  const voxel = voxelSizesFromAffine(vol1.affine);
  const img1F64 = Float64Array.from(vol1.data);
  const img2F64 = Float64Array.from(vol2.data);
  const res = sdc.pyhysco(img1F64, img2F64, vol1.dims, voxel, {
    phaseEncodingDirection: pe.direction,
    totalReadoutTime: readout,
  });

  const outAbs = resolve(outputDir);
  await mkdir(outAbs, { recursive: true });
  const stem1 = stripNiftiExt(basename(image1));
  const stem2 = stripNiftiExt(basename(image2));
  const sameStem = stem1 === stem2;
  const out1Name = `${stem1}${sameStem ? '_1' : ''}_desc-sdc.nii.gz`;
  const out2Name = `${stem2}${sameStem ? '_2' : ''}_desc-sdc.nii.gz`;
  const fieldName = `${stem1}_desc-field_hz.nii.gz`;
  const sidecarName = `${stem1}_desc-field_hz.json`;

  const writeFloat32Gz = async (filename, f64Data, desc) => {
    const nii = writeNiftiVolume(
      {
        data: Float32Array.from(f64Data),
        dims: vol1.dims,
        affine: vol1.affine,
        transforms: vol1.transforms,
      },
      desc,
    );
    const dest = join(outAbs, filename);
    await writeFile(dest, gzipSync(nii));
    return dest;
  };

  const corrected1Path = await writeFloat32Gz(out1Name, res.corrected1, 'PyHySCO SDC corrected image 1');
  const corrected2Path = await writeFloat32Gz(out2Name, res.corrected2, 'PyHySCO SDC corrected image 2');

  const publishField = !pe.polarityAssumed && !readoutAssumed;
  const artifacts = [
    { role: 'corrected1', path: corrected1Path },
    { role: 'corrected2', path: corrected2Path },
  ];
  let fieldPath = null;
  if (publishField) {
    fieldPath = await writeFloat32Gz(fieldName, res.field, 'PyHySCO B0 susceptibility field (Hz)');
    artifacts.push({ role: 'field', path: fieldPath });
  }

  const provenance = {
    algorithm: 'PyHySCO 0.0.4 (WebAssembly CPU)',
    phaseEncodingDirection: pe.direction,
    phaseEncodingSource: pe.source,
    polarityAssumed: pe.polarityAssumed,
    totalReadoutTimeSeconds: readout,
    readoutSource,
    readoutAssumed,
    fieldPublished: publishField,
    iterations: res.iterations,
  };
  const sidecarPath = join(outAbs, sidecarName);
  await writeFile(
    sidecarPath,
    `${JSON.stringify({ Units: 'Hz', ...provenance }, null, 2)}\n`,
    'utf8',
  );
  artifacts.push({ role: 'sidecar', path: sidecarPath });

  const report = {
    schemaVersion: 1,
    app: 'sdc',
    operation: 'pyhysco',
    ok: true,
    output: outAbs,
    files: artifacts.map((a) => basename(a.path)),
    artifacts,
    provenance,
  };
  if (reportPath) {
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report;
}
