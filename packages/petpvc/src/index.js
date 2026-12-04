// High-level API for @neurodesk/petpvc (UCL/PETPVC v1.2.12 pure-JS port, Apache-2.0).
import {
  ITK_DEFAULT_MAX_ERROR,
  ITK_DEFAULT_MAX_KERNEL_WIDTH,
  MAX_FWHM_VOXELS,
  createGaussianConvolver,
  fwhmToVarianceMm,
  generateItkGaussianKernel,
  resolveVoxelVariances,
} from './gaussian.js';
import { MAX_CONDITION_NUMBER, factorSvd, solveFromFactor, solveSvd } from './linalg.js';
import {
  DEFAULT_ITERATIONS,
  ITK_DIVIDE_EPS,
  MAX_IY_ITERATIONS,
  MAX_RL_ITERATIONS,
  METHODS,
  MIN_ITERATIONS,
  computeRegionStats,
  runGtm,
  runIy,
  runRbv,
  runRl,
} from './methods.js';
import {
  AFFINE_TOLERANCE_MM,
  MASK_SUM_TOLERANCE,
  MAX_4D_MASK_BYTES,
  MAX_DECOMPRESSED_BYTES,
  MAX_REGIONS,
  MAX_VOXELS,
  SHEAR_TOLERANCE,
  SPACING_TOLERANCE_MM,
  gridMismatchRefusal,
  readMaskNifti,
  readPetNifti,
  spacingFromAffine,
  writeCorrectedPetNifti,
} from './nifti.js';

export const PETPVC_UPSTREAM_VERSION = '1.2.12';
export const PETPVC_UPSTREAM_COMMIT = '8a62640dacc91cc4438829f897b5fa6c5b5e9aaa';
export const PETPVC_ORACLE_ITK_VERSION = '5.4.8';

export {
  AFFINE_TOLERANCE_MM,
  DEFAULT_ITERATIONS,
  ITK_DEFAULT_MAX_ERROR,
  ITK_DEFAULT_MAX_KERNEL_WIDTH,
  ITK_DIVIDE_EPS,
  MASK_SUM_TOLERANCE,
  MAX_4D_MASK_BYTES,
  MAX_CONDITION_NUMBER,
  MAX_DECOMPRESSED_BYTES,
  MAX_FWHM_VOXELS,
  MAX_IY_ITERATIONS,
  MAX_REGIONS,
  MAX_RL_ITERATIONS,
  MAX_VOXELS,
  METHODS,
  MIN_ITERATIONS,
  SHEAR_TOLERANCE,
  SPACING_TOLERANCE_MM,
  computeRegionStats,
  createGaussianConvolver,
  factorSvd,
  fwhmToVarianceMm,
  generateItkGaussianKernel,
  gridMismatchRefusal,
  readMaskNifti,
  readPetNifti,
  resolveVoxelVariances,
  runGtm,
  runIy,
  runRbv,
  runRl,
  solveFromFactor,
  solveSvd,
  spacingFromAffine,
  writeCorrectedPetNifti,
};

export function methodRequiresMask(method) {
  return method !== 'RL';
}

function buildRegionalRows(result, mask, labelNames = null) {
  if (!mask || !result.rawMeans) return [];
  const R = mask.regionCount;
  const rows = [];
  for (let i = 0; i < R; i++) {
    const labelId = mask.labelIds[i];
    const name = labelNames?.[String(labelId)] ?? (mask.kind === 'discrete' ? `Label ${labelId}` : `Region ${i + 1}`);
    const membershipSum = result.regionSums[i];
    const rawMean = result.rawMeans[i];
    const correctedMean = result.correctedMeans[i];
    const gtmObservation = result.gtmObservations ? result.gtmObservations[i] : null;
    const gtmCorrectedMean = result.gtmCorrectedMeans
      ? result.gtmCorrectedMeans[i]
      : result.method === 'GTM'
        ? result.correctedMeans[i]
        : null;
    const changePct = rawMean !== 0 && Number.isFinite(rawMean) && Number.isFinite(correctedMean)
      ? ((correctedMean - rawMean) / Math.abs(rawMean)) * 100
      : null;

    rows.push({
      regionIndex: i + 1,
      labelId,
      name,
      maskKind: mask.kind,
      membershipSum,
      rawMean,
      gtmObservation,
      gtmCorrectedMean,
      correctedMean,
      changePct,
    });
  }
  return rows;
}

/** Format regional before/after uptake table as CSV (distinguishing ordinary ROI mean, GTM obs, and corrected mean). */
export function formatRegionalCsv(rows, method) {
  const hasGtm = method === 'GTM' || method === 'RBV';
  const countCol = rows[0]?.maskKind === 'discrete' ? 'voxels' : 'membership_sum';
  const headers = hasGtm
    ? ['region_index', 'label_id', 'region', countCol, 'raw_mean', 'gtm_observation', 'gtm_corrected_mean', 'corrected_mean', 'change_pct']
    : ['region_index', 'label_id', 'region', countCol, 'raw_mean', 'corrected_mean', 'change_pct'];

  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const fmt = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '' : Number(v).toPrecision(7));

  const lines = [headers.join(',')];
  for (const row of rows) {
    const countVal = row.maskKind === 'discrete' ? Math.round(row.membershipSum) : fmt(row.membershipSum);
    const pctVal = row.changePct === null ? '' : row.changePct.toFixed(2);
    const cols = hasGtm
      ? [
          row.regionIndex,
          row.labelId,
          esc(row.name),
          countVal,
          fmt(row.rawMean),
          fmt(row.gtmObservation),
          fmt(row.gtmCorrectedMean),
          fmt(row.correctedMean),
          pctVal,
        ]
      : [
          row.regionIndex,
          row.labelId,
          esc(row.name),
          countVal,
          fmt(row.rawMean),
          fmt(row.correctedMean),
          pctVal,
        ];
    lines.push(cols.join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** Format PETPVC-compatible GTM TSV (`REGION\tMEAN`, 1-based channel IDs, full double precision). */
export function formatNativeGtmTsv(rows) {
  const lines = ['REGION\tMEAN'];
  for (const row of rows) {
    const val = row.gtmCorrectedMean ?? row.correctedMean;
    lines.push(`${row.regionIndex}\t${val}`);
  }
  return `${lines.join('\n')}\n`;
}

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./=-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

/** Build matching native `petpvc` (+ `pvc_make4d` when input mask is 3D) CLI provenance commands. */
export function petpvcNativeCommands({
  petName = 'pet.nii.gz',
  maskName = null,
  maskKind = null,
  outputName = 'pet_pvc.nii.gz',
  method = 'IY',
  fwhmMm = [5, 5, 5],
  iterations = DEFAULT_ITERATIONS,
}) {
  const commands = [];
  let effectiveMask = maskName;
  if (maskName && methodRequiresMask(method) && maskKind === 'discrete') {
    const mask4d = `${String(maskName).replace(/\.nii(\.gz)?$/i, '')}_4d.nii.gz`;
    commands.push(`pvc_make4d -i ${shellQuote(maskName)} -o ${shellQuote(mask4d)}`);
    effectiveMask = mask4d;
  }
  const args = [
    '-i', shellQuote(petName),
    '-o', shellQuote(outputName),
    '-p', method,
    '-x', String(fwhmMm[0]),
    '-y', String(fwhmMm[1]),
    '-z', String(fwhmMm[2]),
  ];
  if (effectiveMask && methodRequiresMask(method)) {
    args.splice(2, 0, '-m', shellQuote(effectiveMask));
  }
  if (method === 'IY') {
    args.push('-n', String(iterations));
  } else if (method === 'RL') {
    args.push('-k', String(iterations));
  }
  commands.push(`petpvc ${args.join(' ')}`);
  return commands;
}

/**
 * End-to-end NIfTI-in -> NIfTI/CSV/JSON-out PETPVC execution.
 */
export async function runPetpvc({
  petBytes,
  maskBytes = null,
  method = 'IY',
  fwhmMm = [5, 5, 5],
  iterations = DEFAULT_ITERATIONS,
  labelNames = null,
  decompress = null,
  onProgress = () => {},
}) {
  if (!METHODS.includes(method)) {
    throw new Error(`Unsupported PETPVC method "${method}". Choose one of: ${METHODS.join(', ')}.`);
  }
  if (methodRequiresMask(method) && !maskBytes) {
    throw new Error(`Method ${method} requires a 3D integer parcellation or 4D region probability mask.`);
  }

  onProgress(0.05, 'Reading PET NIfTI volume…');
  const pet = await readPetNifti(petBytes, { decompress });

  let mask = null;
  if (maskBytes) {
    onProgress(0.12, 'Reading parcellation mask…');
    mask = await readMaskNifti(maskBytes, { decompress });
    const mismatch = gridMismatchRefusal(pet, mask);
    if (mismatch) throw new Error(mismatch);
  }

  // Validate FWHM against PET voxel spacing before running
  resolveVoxelVariances(fwhmMm, pet.spacingMm);

  const forwardProgress = (p, msg) => onProgress(0.15 + p * 0.8, msg);
  let core;
  if (method === 'GTM') {
    core = runGtm({
      pet: pet.data,
      mask,
      dims: pet.dims,
      spacingMm: pet.spacingMm,
      fwhmMm,
      onProgress: forwardProgress,
    });
  } else if (method === 'RBV') {
    core = runRbv({
      pet: pet.data,
      mask,
      dims: pet.dims,
      spacingMm: pet.spacingMm,
      fwhmMm,
      onProgress: forwardProgress,
    });
  } else if (method === 'IY') {
    core = runIy({
      pet: pet.data,
      mask,
      dims: pet.dims,
      spacingMm: pet.spacingMm,
      fwhmMm,
      iterations,
      onProgress: forwardProgress,
    });
  } else {
    core = runRl({
      pet: pet.data,
      mask,
      dims: pet.dims,
      spacingMm: pet.spacingMm,
      fwhmMm,
      iterations,
      onProgress: forwardProgress,
    });
  }

  let correctedNiftiBytes = null;
  if (core.correctedPet) {
    for (let i = 0; i < core.correctedPet.length; i++) {
      if (!Number.isFinite(core.correctedPet[i])) {
        throw new Error('Corrected PET contains non-finite values after processing. Rescale PET intensities and retry.');
      }
    }
    onProgress(0.96, 'Encoding corrected NIfTI volume…');
    correctedNiftiBytes = writeCorrectedPetNifti(
      core.correctedPet,
      pet,
      `PETPVC ${method} FWHM=${fwhmMm.join(',')}mm`,
    );
  }
  if (core.correctedMeans) {
    for (let i = 0; i < core.correctedMeans.length; i++) {
      if (!Number.isFinite(core.correctedMeans[i])) {
        throw new Error('Solved regional means contain non-finite values. Check PET intensity scaling and mask regions.');
      }
    }
  }

  const regionalRows = buildRegionalRows(core, mask, labelNames);
  const regionalCsv = regionalRows.length ? formatRegionalCsv(regionalRows, method) : null;
  const nativeGtmTsv = method === 'GTM' && regionalRows.length ? formatNativeGtmTsv(regionalRows) : null;

  let gtmMatrixJson = null;
  if (core.gtmMatrix && mask) {
    const R = mask.regionCount;
    const matrix2d = Array.from({ length: R }, (_, i) =>
      Array.from({ length: R }, (__, j) => core.gtmMatrix[i * R + j]),
    );
    gtmMatrixJson = `${JSON.stringify({
      method,
      upstream: `UCL/PETPVC v${PETPVC_UPSTREAM_VERSION} (${PETPVC_UPSTREAM_COMMIT.slice(0, 8)})`,
      fwhmMm,
      spacingMm: pet.spacingMm,
      conditionNumber: core.conditionNumber,
      rank: core.rank,
      labelIds: mask.labelIds,
      matrix: matrix2d,
    }, null, 2)}\n`;
  }

  const warnings = [...(mask?.warnings ?? []), ...(core.warnings ?? [])];

  onProgress(1.0, 'Done');
  return {
    method,
    dims: pet.dims,
    spacingMm: pet.spacingMm,
    maskKind: mask?.kind ?? null,
    regionCount: mask?.regionCount ?? 0,
    correctedNiftiBytes,
    regionalRows,
    regionalCsv,
    nativeGtmTsv,
    gtmMatrixJson,
    conditionNumber: core.conditionNumber ?? null,
    zeroDenominatorVoxels: core.zeroDenominatorVoxels ?? 0,
    logLikelihoods: core.logLikelihoods ?? null,
    warnings,
  };
}
