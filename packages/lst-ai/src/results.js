import { writeHarmonizedNifti, voxelSpacing } from './nifti.js';
import { connectedComponents3D, MCDONALD_REGIONS } from './pipeline.js';

const REGION_BY_ID = Object.freeze(Object.fromEntries(MCDONALD_REGIONS.map((r) => [r.id, r])));

export function outputStem(inputName) {
  return inputName.replace(/\.nii(\.gz)?$/i, '');
}

export function outputNames(flairName, { annotated = true, modelProbabilities = [] } = {}) {
  const stem = outputStem(flairName);
  const names = {
    mask: `${stem}_space-flair_seg-lst.nii`,
    probability: `${stem}_space-flair_seg-lst_prob.nii`,
    stats: `${stem}_lesion_stats.csv`,
    table: `${stem}_lesions.tsv`,
  };
  if (annotated) {
    names.annotated = `${stem}_space-flair_desc-annotated_seg-lst.nii`;
    names.annotatedStats = `${stem}_annotated_lesion_stats.csv`;
  }
  for (const variant of modelProbabilities) {
    names[`prob_${variant}`] = `${stem}_space-flair_seg-lst_prob_${variant}.nii`;
  }
  return names;
}

// Binary summary CSV matching CompImg/LST-AI lst_ai/stats.py (6-connected Num_Lesions in col 1)
// with 26-connected Num_Lesions_26 appended as the final column so positional readers stay intact.
export function computeBinaryStats(mask, dims, spacing) {
  const { components: c6 } = connectedComponents3D(mask, dims, 1);
  const { components: c26 } = connectedComponents3D(mask, dims, 3);
  let numVox = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) numVox++;
  const volumeMm3 = numVox * spacing[0] * spacing[1] * spacing[2];
  const csv = `Num_Lesions,Num_Vox,Lesion_Volume,Num_Lesions_26\n${c6.length},${numVox},${volumeMm3.toFixed(4)},${c26.length}\n`;
  return { numLesions: c6.length, numLesions26: c26.length, numVox, volumeMm3, totalMl: volumeMm3 / 1000, csv };
}

// Multi-class McDonald region CSV matching CompImg/LST-AI lst_ai/stats.py (6-connected Num_Lesions,
// Num_Vox, Lesion_Volume) with 26-connected Num_Lesions_26 appended last from the per-lesion table
// so edited multi-class lesions stay consistent with lesions.tsv. Unclassified lesions (regionId 0)
// are not counted in any region, so the regional Num_Lesions_26 sum can be smaller than the total.
export function computeAnnotatedStats(annotatedMask, dims, spacing, { lesions = null } = {}) {
  const voxelMm3 = spacing[0] * spacing[1] * spacing[2];
  const count26ByRegion = new Map();
  if (Array.isArray(lesions)) {
    for (const lesion of lesions) {
      if (lesion.regionId > 0) {
        count26ByRegion.set(lesion.regionId, (count26ByRegion.get(lesion.regionId) || 0) + 1);
      }
    }
  } else {
    const unionMask = Uint8Array.from(annotatedMask, (v) => (v > 0 ? 1 : 0));
    const { components } = connectedComponents3D(unionMask, dims, 3);
    for (const voxels of components) {
      const counts = new Map();
      for (let i = 0; i < voxels.length; i += 1) {
        const cls = annotatedMask[voxels[i]];
        if (cls > 0) counts.set(cls, (counts.get(cls) || 0) + 1);
      }
      let regionId = 0;
      let bestCount = 0;
      for (const [cls, count] of counts) {
        if (count > bestCount) {
          bestCount = count;
          regionId = cls;
        }
      }
      if (regionId > 0) {
        count26ByRegion.set(regionId, (count26ByRegion.get(regionId) || 0) + 1);
      }
    }
  }
  const rows = [];
  const lines = ['Region,Num_Lesions,Num_Vox,Lesion_Volume,Num_Lesions_26'];
  for (const region of MCDONALD_REGIONS) {
    const classMask = Uint8Array.from(annotatedMask, (v) => (v === region.id ? 1 : 0));
    const { components: c6 } = connectedComponents3D(classMask, dims, 1);
    const numLesions26 = count26ByRegion.get(region.id) || 0;
    let numVox = 0;
    for (let i = 0; i < classMask.length; i++) if (classMask[i]) numVox++;
    const volumeMm3 = numVox * voxelMm3;
    rows.push({
      id: region.id,
      key: region.key,
      region: region.name,
      short: region.short,
      numLesions: c6.length,
      numLesions26,
      numVox,
      volumeMm3,
      volumeMl: volumeMm3 / 1000,
    });
    lines.push(`${region.name},${c6.length},${numVox},${volumeMm3.toFixed(4)},${numLesions26}`);
  }
  return { rows, csv: `${lines.join('\n')}\n` };
}

// Per-lesion table (26-connected, sorted largest first) with centroid in scanner RAS mm and McDonald region.
export function computeLesionTable(mask, annotatedMask, dims, affine) {
  const [nx, ny] = dims;
  const plane = nx * ny;
  const spacing = voxelSpacing(affine);
  const voxelMl = (spacing[0] * spacing[1] * spacing[2]) / 1000;
  const { components } = connectedComponents3D(mask, dims, 3);
  const rows = components.map((voxels) => {
    let sx = 0, sy = 0, sz = 0;
    const counts = new Map();
    for (let i = 0; i < voxels.length; i++) {
      const idx = voxels[i];
      const z = Math.floor(idx / plane);
      const rem = idx - z * plane;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      sx += x; sy += y; sz += z;
      if (annotatedMask) {
        const cls = annotatedMask[idx];
        if (cls > 0) counts.set(cls, (counts.get(cls) || 0) + 1);
      }
    }
    const cx = sx / voxels.length;
    const cy = sy / voxels.length;
    const cz = sz / voxels.length;
    const world = [0, 1, 2].map((r) => affine[r][0] * cx + affine[r][1] * cy + affine[r][2] * cz + affine[r][3]);
    let regionId = 0;
    let bestCount = 0;
    for (const [cls, count] of counts) {
      if (count > bestCount) { bestCount = count; regionId = cls; }
    }
    const region = REGION_BY_ID[regionId]?.name ?? 'Unclassified';
    return {
      voxels: voxels.length,
      ml: voxels.length * voxelMl,
      regionId,
      region,
      world,
    };
  }).sort((a, b) => b.voxels - a.voxels);

  const header = 'lesion\tregion\tvoxels\tvolume_ml\tx_mm\ty_mm\tz_mm';
  const lines = rows.map((row, idx) => [
    idx + 1,
    row.region,
    row.voxels,
    row.ml.toFixed(4),
    ...row.world.map((v) => v.toFixed(2)),
  ].join('\t'));
  const totalMl = rows.reduce((sum, r) => sum + r.ml, 0);
  return { rows, totalMl, tsv: `${[header, ...lines].join('\n')}\n` };
}

export function buildLstResults({ flairVolume, mask, annotatedMask, probability, modelProbabilities = [] }) {
  const geometry = { dims: flairVolume.dims, affine: flairVolume.affine };
  const spacing = voxelSpacing(flairVolume.affine);
  const binaryStats = computeBinaryStats(mask, flairVolume.dims, spacing);
  const table = computeLesionTable(mask, annotatedMask, flairVolume.dims, flairVolume.affine);
  const annotatedStats = annotatedMask
    ? computeAnnotatedStats(annotatedMask, flairVolume.dims, spacing, { lesions: table.rows })
    : null;
  return {
    mask: writeHarmonizedNifti({ ...geometry, data: mask }, 'LST-AI lesion mask'),
    annotated: annotatedMask ? writeHarmonizedNifti({ ...geometry, data: annotatedMask }, 'LST-AI McDonald regions') : null,
    probability: writeHarmonizedNifti({ ...geometry, data: probability }, 'LST-AI lesion probability'),
    modelProbabilities: modelProbabilities.map(({ variant, data }) => ({
      variant,
      buffer: writeHarmonizedNifti({ ...geometry, data }, `LST-AI ${variant} probability`),
    })),
    statsCsv: binaryStats.csv,
    annotatedStatsCsv: annotatedStats?.csv ?? null,
    tsv: table.tsv,
    summary: {
      count: table.rows.length,
      count6: binaryStats.numLesions,
      totalMl: table.totalMl,
      maskVoxels: binaryStats.numVox,
      regions: annotatedStats?.rows ?? null,
    },
    lesions: table.rows.map(({ ml, region, regionId, world }) => ({ ml, region, regionId, world })),
  };
}
