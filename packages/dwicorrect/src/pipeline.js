// DOM-free steps of the dwicorrect workflow shared by the portable CLI.
import { phaseEncoding } from './sdc-cpu.js';

export const B0_MAX = 50;
export const SHELL_WIDTH = 100;
export const SHELLED_AT_MOST = 6;
export const SHORE_MIN_DWI = 72;
export const DEFAULT_READOUT_SECONDS = 0.05;

export function numbers(text) {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean).map(Number);
}

export function readGradients(bvalText, bvecText, frames) {
  const bvals = numbers(bvalText);
  if (bvals.length !== frames || bvals.some((b) => !Number.isFinite(b))) {
    throw new Error(`The bval has ${bvals.length} values for ${frames} volumes.`);
  }
  const rows = String(bvecText ?? '').trim().split(/\n/).map(numbers).filter((row) => row.length);
  const columns = rows.length === 3 && rows.every((row) => row.length === frames);
  const byRow = rows.length === frames && rows.every((row) => row.length === 3);
  if (!columns && !byRow) throw new Error(`The bvec does not hold ${frames} directions.`);
  const bvecs = columns ? rows : [0, 1, 2].map((c) => rows.map((row) => row[c]));
  if (bvecs.flat().some((v) => !Number.isFinite(v))) throw new Error('The bvec holds a value that is not a number.');
  return { bvals, bvecs };
}

export function shellOf(bvals) {
  const centres = [];
  for (const b of bvals) {
    if (b > B0_MAX && !centres.some((c) => Math.abs(c - b) <= SHELL_WIDTH)) centres.push(b);
  }
  return bvals.map((b) => (b <= B0_MAX ? 0 : centres.reduce((best, c) => (Math.abs(c - b) < Math.abs(best - b) ? c : best))));
}

function declaredMultiband(sidecar, slices) {
  const declared = Number(sidecar?.MultibandAccelerationFactor);
  return Number.isInteger(declared) && declared >= 1 && slices % declared === 0 ? declared : null;
}

export function sliceTiming(sidecar, slices) {
  const timing = sidecar?.SliceTiming;
  if (!Array.isArray(timing) || timing.length !== slices || timing.some((t) => !Number.isFinite(Number(t)))) return null;
  return timing.map(Number);
}

export function multibandFactor(sidecar, slices) {
  const declared = declaredMultiband(sidecar, slices);
  if (declared > 1) return declared;
  const timing = sliceTiming(sidecar, slices);
  if (!timing) return 1;
  const groups = new Set(timing).size;
  return slices % groups === 0 && slices / groups > 1 ? slices / groups : 1;
}

export function describeSeries({ bvals, sidecar, dims }) {
  const shells = shellOf(bvals);
  const dwi = shells.filter((s) => s > 0).length;
  const counts = new Map();
  for (const s of shells) if (s > 0) counts.set(s, (counts.get(s) ?? 0) + 1);
  const slices = dims[2];
  const pe = sidecar?.PhaseEncodingDirection ?? null;
  if (pe !== null) phaseEncoding(pe);
  const readout = Number(sidecar?.TotalReadoutTime ?? sidecar?.EstimatedTotalReadoutTime);
  const dwiB = bvals.filter((b) => b > B0_MAX);
  return {
    bRange: dwiB.length ? [Math.min(...dwiB), Math.max(...dwiB)] : null,
    volumes: bvals.length,
    b0: bvals.length - dwi,
    dwi,
    shells: [...counts].sort((a, b) => a[0] - b[0]).map(([b, count]) => ({ b, count })),
    shelled: counts.size <= SHELLED_AT_MOST,
    slices,
    multiband: multibandFactor(sidecar, slices),
    multibandKnown: declaredMultiband(sidecar, slices) !== null || sliceTiming(sidecar, slices) !== null,
    sliceTiming: sliceTiming(sidecar, slices) !== null,
    phaseEncodingDirection: pe,
    totalReadoutTime: Number.isFinite(readout) && readout > 0 ? readout : null,
  };
}

export function defaultSettings(series) {
  const shore = series.dwi >= SHORE_MIN_DWI;
  const grouped = series.multiband > 1;
  return {
    model: shore ? 'shore' : 'gp',
    eddyCurrents: 'quadratic',
    iterations: 5,
    replaceOutliers: true,
    outliers: grouped ? 'both' : 'sw',
    sliceToVolume: false,
  };
}

function determinant(a) {
  return a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
    - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
    + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
}

export function acqpRow(code, readout, affine) {
  const { axis, sign } = phaseEncoding(code);
  const vector = [0, 0, 0];
  vector[axis] = sign;
  if (axis === 0 && determinant(affine) > 0) vector[0] = -vector[0];
  return `${vector.join(' ')} ${readout}`;
}

export const SESSION = Object.freeze({
  series: 'dwi.nii.gz',
  mask: 'mask.nii.gz',
  field: 'field.nii.gz',
  topup: 'topup',
  sidecar: 'dwi.json',
  acqp: 'acqp',
  index: 'index',
  bvals: 'bvals',
  bvecs: 'bvecs',
  out: 'out',
});

export function shorelineArgs({ settings, series, field, threads = 1 }) {
  const flm = settings.eddyCurrents === 'cubic' ? 'quadratic' : settings.eddyCurrents;
  const slm = settings.eddyCurrents === 'movement'
    ? 'none'
    : (settings.eddyCurrents === 'cubic' ? 'quadratic' : 'linear');
  const args = [
    `--imain=${SESSION.series}`,
    `--mask=${SESSION.mask}`,
    `--acqp=${SESSION.acqp}`,
    `--index=${SESSION.index}`,
    `--bvecs=${SESSION.bvecs}`,
    `--bvals=${SESSION.bvals}`,
    `--out=${SESSION.out}`,
    `--niter=${settings.iterations}`,
    '--fwhm=2',
    `--flm=${flm}`,
    `--slm=${slm}`,
    `--model=${settings.model}`,
    `--nthr=${threads}`,
  ];
  if (settings.replaceOutliers !== false) args.push('--repol', `--ol_type=${settings.outliers}`);
  if (field === 'topup') args.push(`--topup=${SESSION.topup}`);
  else if (field === 'hz' || field === 'estimated') args.push(`--field=${SESSION.field}`);
  if (series.sliceTiming) args.push(`--json=${SESSION.sidecar}`);
  else if (series.multiband > 1) args.push(`--mb=${series.multiband}`);
  if (settings.sliceToVolume && series.sliceTiming) args.push('--mporder=6');
  return args;
}

const SUFFIXES = new Set(['dwi', 'epi', 'sbref']);

export function bidsStem(fileName) {
  const base = fileName.replace(/\.nii(\.gz)?$/i, '');
  const match = base.match(/^(.*)_([A-Za-z0-9]+)$/);
  const stem = match && SUFFIXES.has(match[2]) ? match[1] : base;
  return stem.split('_').filter((entity) => !entity.startsWith('desc-')).join('_');
}

export function outputNames(seriesName) {
  const stem = bidsStem(seriesName);
  return {
    dwi: `${stem}_desc-preproc_dwi.nii.gz`,
    meanB0: `${stem}_desc-preproc_b0.nii.gz`,
    bval: `${stem}_desc-preproc_dwi.bval`,
    bvec: `${stem}_desc-preproc_dwi.bvec`,
    sidecar: `${stem}_desc-preproc_dwi.json`,
    confounds: `${stem}_desc-confounds_timeseries.tsv`,
    outliers: `${stem}_desc-sliceoutliers_timeseries.tsv`,
    mask: `${stem}_desc-brain_mask.nii.gz`,
    field: `${stem}_fieldmap.nii.gz`,
    fieldSidecar: `${stem}_fieldmap.json`,
    log: `${stem}_desc-dwicorrect_log.txt`,
  };
}

export function table(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[-+0-9.]/.test(line))
    .map(numbers);
}

export function confoundsTsv({ parameters, movementRms, outlierMap }) {
  const motion = table(parameters);
  const rms = table(movementRms);
  const outliers = outlierMap ? table(outlierMap) : null;
  const header = ['trans_x', 'trans_y', 'trans_z', 'rot_x', 'rot_y', 'rot_z', 'rms_reference', 'rms_previous', 'outlier_slices'];
  const rows = motion.map((row, v) => [
    ...row.slice(0, 6).map((x) => x.toFixed(6)),
    ...(rms[v] ?? [NaN, NaN]).map((x) => x.toFixed(6)),
    String(outliers ? outliers[v].reduce((sum, flag) => sum + flag, 0) : 0),
  ]);
  return `${[header, ...rows].map((row) => row.join('\t')).join('\n')}\n`;
}

export function outliersTsv(outlierMap, slices) {
  const rows = table(outlierMap);
  const header = Array.from({ length: slices }, (_, s) => `slice_${s}`);
  return `${[header, ...rows.map((row) => row.map(String))].map((row) => row.join('\t')).join('\n')}\n`;
}

export function meanB0Data(data, voxels, frames, bvals) {
  const keep = Array.from({ length: frames }, (_, k) => k).filter((k) => !bvals || bvals[k] <= B0_MAX);
  if (!keep.length) throw new Error(`The series has no volume with b <= ${B0_MAX}.`);
  const out = new Float64Array(voxels);
  for (const k of keep) {
    const offset = k * voxels;
    for (let i = 0; i < voxels; i += 1) out[i] += data[offset + i];
  }
  for (let i = 0; i < voxels; i += 1) out[i] /= keep.length;
  return out;
}

export function fieldmapSidecar({ pe, readout, reverse, version }) {
  return {
    Units: 'Hz',
    Description: `Susceptibility off-resonance field estimated by PyHySCO from the mean b0 of the series and of ${reverse}.`,
    PhaseEncodingDirection: pe,
    TotalReadoutTime: readout,
    GeneratedBy: [{ Name: 'dwicorrect', Version: version, CodeURL: 'https://github.com/neurodesk/webapps' }],
  };
}

export function shellLeaveOneOutCorrelations(data, voxels, frames, bvals, mask) {
  const shells = shellOf(bvals);
  const byShell = new Map();
  for (let v = 0; v < frames; v += 1) {
    if (shells[v] > 0) {
      if (!byShell.has(shells[v])) byShell.set(shells[v], []);
      byShell.get(shells[v]).push(v);
    }
  }
  const indices = [];
  for (let i = 0; i < voxels; i += 1) if (!mask || mask[i]) indices.push(i);
  const n = indices.length;
  const out = new Map();
  if (n < 2) return out;
  for (const [shell, vols] of byShell) {
    if (vols.length < 4) continue;
    const sum = new Float64Array(n);
    for (const v of vols) {
      const off = v * voxels;
      for (let k = 0; k < n; k += 1) sum[k] += data[off + indices[k]];
    }
    const denomCount = vols.length - 1;
    for (const v of vols) {
      const off = v * voxels;
      let meanX = 0;
      let meanY = 0;
      for (let k = 0; k < n; k += 1) {
        const x = data[off + indices[k]];
        const y = (sum[k] - x) / denomCount;
        meanX += x;
        meanY += y;
      }
      meanX /= n;
      meanY /= n;
      let sxx = 0;
      let syy = 0;
      let sxy = 0;
      for (let k = 0; k < n; k += 1) {
        const dx = data[off + indices[k]] - meanX;
        const dy = (sum[k] - data[off + indices[k]]) / denomCount - meanY;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
      }
      const r = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
      out.set(v, { volume: v, shell, r });
    }
  }
  return out;
}

export function describeGridDifference(entry, dwi) {
  if (!entry.dims || !dwi.dims) return 'grid differs from DWI';
  if (entry.dims.join() !== dwi.dims.join()) {
    return `dimensions ${entry.dims.join('×')} differ from DWI ${dwi.dims.join('×')}; resample to the DWI grid`;
  }
  if (!entry.affine || !dwi.affine) return 'affine differs from DWI; resample to the DWI grid';
  const world = (a, [i, j, k]) => [
    a[0][0] * i + a[0][1] * j + a[0][2] * k + a[0][3],
    a[1][0] * i + a[1][1] * j + a[1][2] * k + a[1][3],
    a[2][0] * i + a[2][1] * j + a[2][2] * k + a[2][3],
  ];
  let maxCornerMm = 0;
  for (const i of [0, Math.max(0, dwi.dims[0] - 1)]) {
    for (const j of [0, Math.max(0, dwi.dims[1] - 1)]) {
      for (const k of [0, Math.max(0, dwi.dims[2] - 1)]) {
        const p = world(entry.affine, [i, j, k]);
        const q = world(dwi.affine, [i, j, k]);
        const distance = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
        if (distance > maxCornerMm) maxCornerMm = distance;
      }
    }
  }
  let maxAngleDeg = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    const n1 = Math.hypot(entry.affine[0][axis], entry.affine[1][axis], entry.affine[2][axis]);
    const n2 = Math.hypot(dwi.affine[0][axis], dwi.affine[1][axis], dwi.affine[2][axis]);
    if (n1 > 0 && n2 > 0) {
      const dot = (entry.affine[0][axis] * dwi.affine[0][axis] + entry.affine[1][axis] * dwi.affine[1][axis] + entry.affine[2][axis] * dwi.affine[2][axis]) / (n1 * n2);
      const angle = (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI;
      if (angle > maxAngleDeg) maxAngleDeg = angle;
    }
  }
  const parts = [];
  if (maxAngleDeg >= 0.05) parts.push(`${maxAngleDeg.toFixed(1)}°`);
  const cornerText = maxCornerMm >= 0.1
    ? maxCornerMm.toFixed(1)
    : maxCornerMm >= 0.01
      ? maxCornerMm.toFixed(2)
      : maxCornerMm > 0
        ? maxCornerMm.toFixed(3)
        : '0';
  parts.push(`up to ${cornerText} mm`);
  return `grid differs from DWI (${parts.join(', ')}); resample to the DWI grid`;
}

export function medianOf(sorted) {
  if (!sorted.length) return 0;
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function assessCorrectionAlignment({ before, after, voxels, frames, bvals, mask, parametersText }) {
  const beforeMap = before ? shellLeaveOneOutCorrelations(before, voxels, frames, bvals, mask) : new Map();
  const afterMap = shellLeaveOneOutCorrelations(after, voxels, frames, bvals, mask);
  const byShell = new Map();
  for (const entry of afterMap.values()) {
    if (!byShell.has(entry.shell)) byShell.set(entry.shell, []);
    byShell.get(entry.shell).push(entry);
  }
  const poorVolumes = [];
  const degradedVolumes = [];
  let minAfterR = 1;
  for (const entries of byShell.values()) {
    const sorted = entries.map((e) => e.r).sort((a, b) => a - b);
    const median = medianOf(sorted);
    for (const entry of entries) {
      if (entry.r < minAfterR) minAfterR = entry.r;
      const rBefore = beforeMap.get(entry.volume)?.r;
      if (rBefore !== undefined && entry.r < rBefore - 0.02) {
        degradedVolumes.push({ volume: entry.volume + 1, rBefore, rAfter: entry.r });
      } else if (entry.r < 0.90 && median - entry.r > 0.06) {
        poorVolumes.push({ volume: entry.volume + 1, rAfter: entry.r, median });
      }
    }
  }
  const rows = table(parametersText);
  const maxRotationDeg = rows.reduce(
    (max, row) => Math.max(max, ...row.slice(3, 6).map((rad) => Math.abs((rad * 180) / Math.PI))),
    0,
  );
  const warnings = [];
  if (degradedVolumes.length) {
    const list = degradedVolumes.slice(0, 5).map((v) => `#${v.volume} (r ${v.rBefore.toFixed(2)}->${v.rAfter.toFixed(2)})`).join(', ');
    const more = degradedVolumes.length > 5 ? ` and ${degradedVolumes.length - 5} more` : '';
    warnings.push(`Possible residual misalignment: ${degradedVolumes.length} volume${degradedVolumes.length === 1 ? '' : 's'} correlated worse with the shell mean after correction (${list}${more}).`);
  }
  if (poorVolumes.length) {
    const list = poorVolumes.slice(0, 5).map((v) => `#${v.volume} (r=${v.rAfter.toFixed(2)})`).join(', ');
    const more = poorVolumes.length > 5 ? ` and ${poorVolumes.length - 5} more` : '';
    warnings.push(`Possible residual misalignment: ${poorVolumes.length} volume${poorVolumes.length === 1 ? ' disagrees' : 's disagree'} with the rest of the shell after correction (${list}${more}).`);
  }
  return { warnings, degradedVolumes, poorVolumes, minAfterR, maxRotationDeg };
}
