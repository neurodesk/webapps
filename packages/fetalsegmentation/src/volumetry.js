/**
 * BOUNTI 19-label fetal brain volumetry calculation and CSV/JSON report generation.
 */
import {
  BOUNTI_COMPOSITE_REGIONS,
  BOUNTI_LABELS,
  computeNormativePercentile,
  groupLabelFor,
} from './labels.js';
import { computeVoxelVolumeMm3 } from './nifti.js';

/**
 * Compute per-label (1..19) and composite fetal brain volumes (mm³ & mL),
 * intensity statistics (mean, SD), and optional gestational-age percentiles.
 */
export function computeBountiVolumetry({ labels, imageData = null, affine, voxelVolumeMm3 = null, gaWeeks = null }) {
  const voxVol = voxelVolumeMm3 ?? computeVoxelVolumeMm3(affine);
  const n = labels.length;
  const counts = new Int32Array(20);
  const sumInt = new Float64Array(20);
  const sumSq = new Float64Array(20);
  const hasImg = imageData && imageData.length === n;

  for (let i = 0; i < n; i++) {
    const k = labels[i];
    if (k >= 1 && k <= 19) {
      counts[k] += 1;
      if (hasImg) {
        const v = imageData[i];
        if (Number.isFinite(v)) {
          sumInt[k] += v;
          sumSq[k] += v * v;
        }
      }
    }
  }

  const reportedGa = Number.isFinite(gaWeeks) && gaWeeks >= 16 && gaWeeks <= 40 ? gaWeeks : null;
  const centileGa = reportedGa !== null && reportedGa >= 20 ? reportedGa : null;

  const structures = BOUNTI_LABELS.map((entry) => {
    const voxels = counts[entry.id];
    const volumeMm3 = voxels * voxVol;
    const volumeMl = volumeMm3 / 1000;
    let meanIntensity = null;
    let sdIntensity = null;
    if (hasImg && voxels > 0) {
      meanIntensity = sumInt[entry.id] / voxels;
      const variance = Math.max(0, sumSq[entry.id] / voxels - meanIntensity * meanIntensity);
      sdIntensity = Math.sqrt(variance);
    }
    let normKey = null;
    if (entry.id === 7 || entry.id === 8) normKey = 'lr_ventricle';
    else if (entry.id === 9) normKey = 'cavum';
    else if (entry.id === 10) normKey = 'brainstem';
    else if (entry.id === 18) normKey = 'third_ventricle';
    else if (entry.id === 19) normKey = 'fourth_ventricle';
    const normative = centileGa !== null && normKey ? computeNormativePercentile(normKey, centileGa, volumeMl) : null;

    return {
      id: entry.id,
      name: entry.name,
      shortName: entry.shortName,
      side: entry.side,
      group: entry.group,
      groupLabel: groupLabelFor(entry.group),
      rgb: entry.rgb,
      voxels,
      volumeMm3: Number(volumeMm3.toFixed(2)),
      volumeMl: Number(volumeMl.toFixed(4)),
      meanIntensity: meanIntensity === null ? null : Number(meanIntensity.toFixed(2)),
      sdIntensity: sdIntensity === null ? null : Number(sdIntensity.toFixed(2)),
      normative,
    };
  });

  const byId = new Map(structures.map((s) => [s.id, s]));

  const composites = BOUNTI_COMPOSITE_REGIONS.map((region) => {
    let voxels = 0;
    let volumeMm3 = 0;
    for (const id of region.labels) {
      const s = byId.get(id);
      if (s) {
        voxels += s.voxels;
        volumeMm3 += s.voxels * voxVol;
      }
    }
    const volumeMl = volumeMm3 / 1000;
    const normative = centileGa !== null && region.normKey
      ? computeNormativePercentile(region.normKey, centileGa, volumeMl)
      : null;
    return {
      id: region.id,
      name: region.name,
      labels: region.labels,
      voxels,
      volumeMm3: Number(volumeMm3.toFixed(2)),
      volumeMl: Number(volumeMl.toFixed(4)),
      normative,
    };
  });

  const detectedCount = structures.filter((s) => s.voxels > 0).length;
  const totalBrainVoxels = composites.find((c) => c.id === 'total_icv')?.voxels ?? 0;

  return {
    voxelVolumeMm3: Number(voxVol.toFixed(6)),
    gaWeeks: reportedGa,
    centilesAvailable: centileGa !== null,
    detectedCount,
    totalVoxels: totalBrainVoxels,
    totalIcvMl: Number(((totalBrainVoxels * voxVol) / 1000).toFixed(4)),
    structures,
    composites,
  };
}

function escapeCsvCell(value, { neutralizeFormula = false } = {}) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (neutralizeFormula && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Format BOUNTI per-structure volumetry table as CSV.
 */
export function buildVolumetryCsv(volumetry, { neutralizeFormula = true } = {}) {
  const hasGa = volumetry.gaWeeks !== null;
  const header = [
    'label_id',
    'structure',
    'side',
    'group',
    'voxels',
    'volume_mm3',
    'volume_ml',
    'mean_intensity',
    'sd_intensity',
    ...(hasGa ? ['ga_weeks', 'normative_percentile', 'normative_zscore'] : []),
  ];
  const lines = [header.join(',')];
  for (const s of volumetry.structures) {
    const row = [
      s.id,
      s.name,
      s.side,
      s.groupLabel,
      s.voxels,
      s.volumeMm3.toFixed(2),
      s.volumeMl.toFixed(4),
      s.meanIntensity === null ? '' : s.meanIntensity.toFixed(2),
      s.sdIntensity === null ? '' : s.sdIntensity.toFixed(2),
      ...(hasGa ? [
        volumetry.gaWeeks,
        s.normative ? s.normative.percentile.toFixed(1) : '',
        s.normative ? s.normative.zScore.toFixed(2) : '',
      ] : []),
    ];
    lines.push(row.map((v) => escapeCsvCell(v, { neutralizeFormula })).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Build a structured JSON volumetry report including provenance, per-label
 * metrics, composite tissue regions, and optional GA normative centiles.
 */
export function buildVolumetryJson(volumetry, metadata = {}) {
  return JSON.stringify(
    {
      schema: 'neurodesk.fetalsegmentation.bounti.v1',
      disclaimer: 'Research and educational use only — not a cleared clinical diagnostic device.',
      ...metadata,
      volumetry,
    },
    null,
    2,
  ) + '\n';
}
