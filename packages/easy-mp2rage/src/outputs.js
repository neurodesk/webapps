// The files a run produces, shared by the web downloads and the command line so both name and
// describe their results the same way. Keys are the automation artifact roles in automation.json.

// Unit codes the WASM core takes for a measured B1 map.
export const B1_MAP_KINDS = Object.freeze({ tfl: 0, percent: 1, relative: 2 });

export function outputFiles(task, mode) {
  if (task === 'denoise') return [['unic', 'UNI_denoised.nii.gz']];
  const b1 = mode === 'sa2rage' ? 'B1map_from_SA2RAGE.nii.gz' : 'B1map.nii.gz';
  if (task === 'b1only') return [['b1', b1]];
  return [
    ['t1', 'T1map.nii.gz'],
    ['b1', b1],
    ['t1u', 'T1map_uncorrected.nii.gz'],
    ['unic', 'UNI_b1corrected.nii.gz'],
  ];
}

export const MP2RAGE_PARAM_KEYS = Object.freeze([
  'tr',
  'ti1',
  'ti2',
  'fa1',
  'fa2',
  'nz1',
  'nz2',
  'trflash',
  'inveff',
]);

export const MP2RAGE_PARAM_LABELS = Object.freeze({
  tr: 'TR',
  ti1: 'TI1',
  ti2: 'TI2',
  fa1: 'FA1',
  fa2: 'FA2',
  nz1: 'NZ1',
  nz2: 'NZ2',
  trflash: 'TRFLASH',
  inveff: 'invEff',
});

function positiveFinite(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Extract MP2RAGE sequence parameters from one or more BIDS / dcm2niix JSON sidecars.
 * Supports standard BIDS MP2RAGE fields (`RepetitionTimePreparation`,
 * `RepetitionTimeExcitation`, `NumberShots`) as well as dcm2niix's `RepetitionTime`,
 * and reports which parameter keys were found vs left at preset defaults.
 *
 * @param {Array<{name: string, json: object}>} jsons
 * @returns {{values: Record<string, number>, fromSidecar: string[], presetKeys: string[]}}
 */
export function extractSidecarParams(jsons) {
  const values = {};
  let hasRepetitionTimePrep = false;
  for (const item of jsons || []) {
    const name = String(item?.name ?? '').toLowerCase();
    const js = item?.json;
    if (!js || typeof js !== 'object') continue;
    if (/inv-?1|inv1/.test(name)) {
      const ti1 = positiveFinite(js.InversionTime);
      const fa1 = positiveFinite(js.FlipAngle);
      if (ti1 != null) values.ti1 = ti1;
      if (fa1 != null) values.fa1 = fa1;
    }
    if (/inv-?2|inv2/.test(name)) {
      const ti2 = positiveFinite(js.InversionTime);
      const fa2 = positiveFinite(js.FlipAngle);
      if (ti2 != null) values.ti2 = ti2;
      if (fa2 != null) values.fa2 = fa2;
    }
    if (/mp2rage|uni|inv/.test(name)) {
      const trPrep = positiveFinite(js.RepetitionTimePreparation);
      const trLegacy = positiveFinite(js.RepetitionTime);
      if (trPrep != null) {
        values.tr = trPrep;
        hasRepetitionTimePrep = true;
      } else if (!hasRepetitionTimePrep && trLegacy != null) {
        values.tr = trLegacy;
      }
      const trFlash = positiveFinite(js.RepetitionTimeExcitation);
      if (trFlash != null) values.trflash = trFlash;
      if (Array.isArray(js.NumberShots) && js.NumberShots.length >= 2) {
        const nz1 = positiveFinite(js.NumberShots[0]);
        const nz2 = positiveFinite(js.NumberShots[1]);
        if (nz1 != null && nz2 != null && nz1 <= 512 && nz2 <= 512) {
          values.nz1 = nz1;
          values.nz2 = nz2;
        }
      } else if (js.NumberShots != null && !Array.isArray(js.NumberShots)) {
        // BIDS MP2RAGE uses a 2-element [before, after] array; dcm2niix sometimes writes
        // total shots across the whole 3D scan (e.g. >1000), which is not per-block NZslices.
        const total = positiveFinite(js.NumberShots);
        if (total != null && total >= 2 && total <= 512) {
          const rounded = Math.round(total);
          values.nz1 = Math.floor(rounded / 2);
          values.nz2 = rounded - values.nz1;
        }
      }
      const invEff = positiveFinite(js.InversionEfficiency);
      if (invEff != null && invEff <= 1) values.inveff = invEff;
    }
  }
  const fromSidecar = MP2RAGE_PARAM_KEYS.filter((k) => values[k] != null);
  const presetKeys = MP2RAGE_PARAM_KEYS.filter((k) => values[k] == null);
  return { values, fromSidecar, presetKeys };
}

export function formatSidecarSourceNote(presetKeys, fromSidecarCount) {
  if (!fromSidecarCount) return 'preset (no MP2RAGE parameters in sidecars)';
  if (!presetKeys?.length) return 'from sidecars';
  return `from sidecars (preset: ${presetKeys.map((k) => MP2RAGE_PARAM_LABELS[k] || k).join(', ')})`;
}

/**
 * Validate the 9 MP2RAGE acquisition parameters `[TR, TI1, TI2, FA1, FA2, NZ1, NZ2, TRFLASH, invEff]`.
 * Catches millisecond unit mistakes (TR >= 20 s or TRFLASH >= 0.05 s) and swapped/non-increasing times
 * before the Rust/WASM lookup-table builder can trap or zero out the T1 map.
 */
export function validateMp2rageParams(params) {
  if (!Array.isArray(params) && !(params instanceof Float64Array)) {
    return 'Supply all nine MP2RAGE acquisition parameters.';
  }
  if (params.length !== 9) {
    return 'Supply all nine MP2RAGE acquisition parameters in the declared order.';
  }
  const [tr, ti1, ti2, fa1, fa2, nz1, nz2, trflash, inveff] = params;
  if (![tr, ti1, ti2, fa1, fa2, nz1, nz2, trflash, inveff].every(Number.isFinite)) {
    return 'All MP2RAGE acquisition parameters must be finite numbers.';
  }
  if (tr >= 20 || ti1 >= 20 || ti2 >= 20 || trflash >= 0.05) {
    return 'MP2RAGE TR, TI1, TI2 and TRFLASH must be in seconds (not milliseconds): expected TR < 20 s and TRFLASH < 0.05 s.';
  }
  if (!(ti1 > 0 && ti2 > ti1 && tr > ti2)) {
    return `MP2RAGE timing must satisfy 0 < TI1 < TI2 < TR (in seconds); got TI1=${ti1}, TI2=${ti2}, TR=${tr}.`;
  }
  if (!(trflash > 0)) {
    return 'TRFLASH must be a positive number in seconds.';
  }
  if (!(fa1 > 0 && fa1 <= 180 && fa2 > 0 && fa2 <= 180)) {
    return 'MP2RAGE flip angles FA1 and FA2 must be between 0 and 180 degrees.';
  }
  if (!(nz1 > 0 && nz2 > 0)) {
    return 'MP2RAGE slice counts NZ1 and NZ2 must be positive.';
  }
  if (!(inveff > 0)) {
    return 'Inversion efficiency must be a positive number.';
  }
  if (inveff > 1) {
    return 'Inversion efficiency must not exceed 1.';
  }
  return null;
}

/**
 * Validate the 9 SA2RAGE acquisition parameters `[TR, TD1, TD2, FA1, FA2, NZ1, NZ2, TRFLASH, avgT1]`.
 */
export function validateSa2rageParams(params) {
  if (!Array.isArray(params) && !(params instanceof Float64Array)) {
    return 'Supply all nine SA2RAGE acquisition parameters.';
  }
  if (params.length !== 9) {
    return 'Supply all nine SA2RAGE acquisition parameters in the declared order.';
  }
  const [tr, td1, td2, fa1, fa2, nz1, nz2, trflash, avgT1] = params;
  if (![tr, td1, td2, fa1, fa2, nz1, nz2, trflash, avgT1].every(Number.isFinite)) {
    return 'All SA2RAGE acquisition parameters must be finite numbers.';
  }
  if (tr >= 20 || td1 >= 20 || td2 >= 20 || trflash >= 0.05) {
    return 'SA2RAGE TR, TD1, TD2 and TRFLASH must be in seconds (not milliseconds): expected TR < 20 s and TRFLASH < 0.05 s.';
  }
  if (!(td1 > 0 && td2 > td1 && tr > td2)) {
    return `SA2RAGE timing must satisfy 0 < TD1 < TD2 < TR (in seconds); got TD1=${td1}, TD2=${td2}, TR=${tr}.`;
  }
  if (!(trflash > 0)) {
    return 'SA2RAGE TRFLASH must be a positive number in seconds.';
  }
  if (!(fa1 > 0 && fa1 <= 180 && fa2 > 0 && fa2 <= 180)) {
    return 'SA2RAGE flip angles FA1 and FA2 must be between 0 and 180 degrees.';
  }
  if (!(nz1 > 0 && nz2 > 0)) {
    return 'SA2RAGE slice counts NZ1 and NZ2 must be positive.';
  }
  if (!(avgT1 > 0 && avgT1 <= 20)) {
    return 'SA2RAGE average T1 must be in seconds (0 to 20 s).';
  }
  return null;
}

/**
 * Normalize a UNI volume before B1-corrected T1 mapping.
 * Accepts standard Siemens/integer scaling (0..4095) unchanged and converts
 * float-scaled UNI images (-0.5..0.5) onto 0..4095 so both the uncorrected and
 * B1-corrected paths in the WASM core see the same intensity scale.
 * Refuses volumes whose finite values fall outside both supported ranges.
 */
export function normalizeUniForT1(data) {
  let minVal = Infinity;
  let maxVal = -Infinity;
  let finiteCount = 0;
  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    finiteCount += 1;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  if (finiteCount === 0) {
    throw new Error('UNI image contains no finite values.');
  }
  if (minVal >= -0.55 && maxVal <= 0.55 && maxVal > minVal) {
    const scaled = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      const v = data[i];
      scaled[i] = Number.isFinite(v) ? (v + 0.5) * 4095.0 : Number.NaN;
    }
    return { data: scaled, scaledFromHalf: true, min: minVal, max: maxVal };
  }
  if (minVal >= -1.0 && maxVal > 1.0 && maxVal <= 4096.5) {
    return { data, scaledFromHalf: false, min: minVal, max: maxVal };
  }
  throw new Error(
    `UNI intensity range [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}] is outside supported MP2RAGE UNI ranges (0..4095 or -0.5..0.5). Rescale UNI to 0..4095 or -0.5..0.5.`,
  );
}

// Every setting that changes a result is recorded, so parameters.json reproduces the run.
export function parametersRecord({
  software,
  note,
  task,
  mode,
  mp2rage,
  sa2rage,
  b1MapType,
  referenceAngle,
  extendFov,
  fallbackUncorrected,
  maskSource,
  regularization,
}) {
  const denoise = task === 'denoise';
  const b1map = !denoise && mode === 'b1map';
  return {
    software,
    task,
    mode: denoise ? undefined : mode,
    mp2rage: denoise ? undefined : mp2rage,
    sa2rage: !denoise && mode === 'sa2rage' ? sa2rage : undefined,
    b1_map_type: b1map ? b1MapType : undefined,
    b1_reference_angle_deg: b1map && b1MapType === 'tfl' ? referenceAngle : undefined,
    extend_fov: b1map ? extendFov : undefined,
    fallback_uncorrected: task === 't1' ? fallbackUncorrected : undefined,
    mask_source: denoise ? undefined : maskSource,
    regularization: denoise ? regularization : undefined,
    note,
  };
}
