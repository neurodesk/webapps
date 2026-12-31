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

const ACQ_ROLE_SUFFIXES = ['uniden', 'unit1', 'uni', 'den', 'inv-1', 'inv-2', 'inv1', 'inv2'];

export function normalizeAcqGroup(acq) {
  if (acq == null) return '';
  const raw = String(acq).trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  for (const suffix of ACQ_ROLE_SUFFIXES) {
    if (lower === suffix) return '';
    if (lower.endsWith(suffix) && raw.length > suffix.length) {
      let end = raw.length - suffix.length;
      while (end > 0 && raw[end - 1] === '-') end -= 1;
      return raw.slice(0, end);
    }
  }
  return raw;
}

function fileStemLower(name) {
  const raw = String(name ?? '');
  const slash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
  const base = (slash >= 0 ? raw.slice(slash + 1) : raw).toLowerCase();
  if (base.endsWith('.nii.gz')) return base.slice(0, -7);
  if (base.endsWith('.nii')) return base.slice(0, -4);
  if (base.endsWith('.json')) return base.slice(0, -5);
  return base;
}

export function parseBidsAcqRun(name) {
  const base = fileStemLower(name);
  let acq = '';
  let run = '';
  for (const tok of base.split('_')) {
    const dash = tok.indexOf('-');
    if (dash <= 0) continue;
    const key = tok.slice(0, dash).toLowerCase();
    const val = tok.slice(dash + 1);
    if (key === 'acq') acq = normalizeAcqGroup(val);
    else if (key === 'run') run = val;
  }
  return { acq: acq.toLowerCase(), run: run.toLowerCase(), acqRaw: acq, runRaw: run };
}

/**
 * Filter JSON sidecars to the selected MP2RAGE image files:
 * 1. Any sidecar with the exact same file stem as a selected image always counts.
 * 2. Ungrouped session-level sidecars (BIDS inheritance) and sidecars matching the
 *    selected images' normalized `(acq, run)` group also count.
 * 3. When active images carry neither `acq` nor `run` and have no sidecar of their own,
 *    fall back to all sidecars only if all MP2RAGE sidecars belong to at most one
 *    `(acq, run)` group.
 */
function parseBidsPart(name) {
  const m = fileStemLower(name).match(/(?:^|_)part-([a-z0-9]+)/i);
  return m ? m[1].toLowerCase() : '';
}

export function filterMatchingSidecars(selectedImageNames, jsons) {
  if (!Array.isArray(jsons) || !jsons.length) return [];
  const names = (selectedImageNames || []).filter(Boolean);
  if (!names.length) return jsons;
  const selectedStems = new Set(names.map(fileStemLower));
  const selectedParts = new Set(names.map(parseBidsPart).filter(Boolean));
  const partCompatible = (item) => {
    const p = parseBidsPart(item?.name);
    if (!p) return true;
    if (selectedParts.size) return selectedParts.has(p);
    return p === 'mag';
  };
  let target = null;
  for (const name of names) {
    const g = parseBidsAcqRun(name);
    if (g.acq || g.run) {
      target = g;
      break;
    }
  }
  const exactMatches = [];
  const exactSet = new Set();
  for (const item of jsons) {
    if (selectedStems.has(fileStemLower(item?.name))) {
      exactMatches.push(item);
      exactSet.add(item);
    }
  }
  const inherited = [];
  const groupMatches = [];
  for (const item of jsons) {
    if (exactSet.has(item)) continue;
    if (!partCompatible(item)) continue;
    const g = parseBidsAcqRun(item?.name);
    if (!g.acq && !g.run) {
      inherited.push(item);
    } else if (target && g.acq === target.acq && g.run === target.run) {
      groupMatches.push(item);
    }
  }
  if (target) return [...inherited, ...groupMatches, ...exactMatches];
  const distinctGroups = new Set();
  for (const item of jsons) {
    if (isNonMp2rageSidecar(item?.name, item?.json)) continue;
    const g = parseBidsAcqRun(item?.name);
    if (g.acq || g.run) distinctGroups.add(`${g.acq}\0${g.run}`);
  }
  if (distinctGroups.size <= 1 && !exactMatches.length) return jsons.filter((item) => exactSet.has(item) || partCompatible(item));
  return [...inherited, ...exactMatches];
}

function positiveFinite(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isNonMp2rageSidecar(name, js) {
  const lower = String(name ?? '').toLowerCase();
  const base = lower.split(/[/\\]/).pop() ?? lower;
  if (/(?:^|[/\\])fmap(?:[/\\]|$)/.test(lower)) return true;
  if (
    /(?:^|[_\-.])(?:tb1[a-z0-9]*|rb1[a-z0-9]*|sa2rage|sa2|b1map|tfl[_-]?b1|b1[_-]?map|famp|fieldmap|phasediff)(?:[_\-.]|$)/.test(
      base,
    )
  ) {
    return true;
  }
  const meta = [js?.SequenceName, js?.SeriesDescription, js?.ProtocolName, js?.PulseSequenceType]
    .filter((v) => typeof v === 'string')
    .join(' ');
  if (/sa2rage|tb1|rb1|b1[_ -]?map|tfl[_ -]?b1/i.test(meta) && !/mp2rage/i.test(meta)) {
    return true;
  }
  // "uni" inside sub-uni01 or task-unimanual does not make a scan an MP2RAGE
  return !/mp2rage|uni(?:t1|den)?(?![a-z])|inv-?[12]/.test(base.replace(/(?:^|_)(?:sub|ses|task)-[^_.]*/g, '_'));
}

function slicePartialFourierFactor(js) {
  const slicePf = positiveFinite(js?.SlicePartialFourier);
  if (slicePf != null && slicePf > 0.5 && slicePf <= 1) return slicePf;
  const pf = positiveFinite(js?.PartialFourier);
  if (pf == null || pf <= 0.5 || pf > 1) return null;
  if (pf === 1) return 1;
  const dir = String(js?.PartialFourierDirection ?? '').trim();
  if (/slice|slc|^[+-]?[kz]$/i.test(dir)) return pf;
  return null;
}

const SA2RAGE_PARAM_KEYS = ['tr', 'ti1', 'ti2', 'fa1', 'fa2', 'nz1', 'nz2', 'trflash'];

function inversionTimeSeconds(value) {
  const n = positiveFinite(value);
  if (n == null) return null;
  return n > 10 ? n / 1000 : n;
}

/**
 * Extract MP2RAGE (or SA2RAGE) sequence parameters from one or more BIDS / dcm2niix JSON sidecars.
 * Ignores B1-mapping / SA2RAGE / fmap sidecars when reading MP2RAGE so they cannot overwrite MP2RAGE values.
 * Supports standard BIDS MP2RAGE/SA2RAGE fields (`RepetitionTimePreparation`,
 * `RepetitionTimeExcitation`, `NumberShots` as a 2-element array or scalar with optional
 * slice `PartialFourier`) as well as dcm2niix's `RepetitionTime`, and reports which
 * parameter keys were read, assumed, or left at preset defaults.
 *
 * @param {Array<{name: string, json: object}>} jsons
 * @param {{sa2rage?: boolean}} [options] `sa2rage` reads SA2RAGE sidecars instead
 * @returns {{values: Record<string, number>, fromSidecar: string[], presetKeys: string[], assumedKeys: string[]}}
 */
export function extractSidecarParams(jsons, { sa2rage = false } = {}) {
  const values = {};
  let hasRepetitionTimePrep = false;
  let hasRepetitionTimeExcitation = false;
  const legacyTrCandidates = [];
  // 0 = none, 1 = scalar symmetric assumption, 2 = scalar with slice PF, 3 = explicit [nz1, nz2]
  let nzPriority = 0;

  const mpItems = [];
  let sharedSlicePf = null;
  const isCommonName = (name) => (sa2rage ? /tb1srge|sa2rage/.test(name) : /mp2rage|uni|inv/.test(name));
  for (const item of jsons || []) {
    const name = String(item?.name ?? '').toLowerCase();
    const js = item?.json;
    if (!js || typeof js !== 'object') continue;
    if (sa2rage) {
      if (!/tb1srge|sa2rage/.test(name)) continue;
      if (/(?:^|_)part-(?!mag(?:[_.]|$))[a-z0-9]+/i.test(name)) continue;
    } else if (isNonMp2rageSidecar(name, js)) {
      continue;
    }
    mpItems.push({ name, js });
    if (isCommonName(name) && sharedSlicePf == null) {
      const pf = slicePartialFourierFactor(js);
      if (pf != null) sharedSlicePf = pf;
    }
  }

  for (const { name, js } of mpItems) {
    const hasInv1 = /inv-?1|inv1/.test(name);
    const hasInv2 = /inv-?2|inv2/.test(name);
    if (hasInv1) {
      const ti1 = inversionTimeSeconds(js.InversionTime);
      const fa1 = positiveFinite(js.FlipAngle);
      if (ti1 != null) values.ti1 = ti1;
      if (fa1 != null) values.fa1 = fa1;
    }
    if (hasInv2) {
      const ti2 = inversionTimeSeconds(js.InversionTime);
      const fa2 = positiveFinite(js.FlipAngle);
      if (ti2 != null) values.ti2 = ti2;
      if (fa2 != null) values.fa2 = fa2;
    }
    if (sa2rage && !hasInv1 && !hasInv2) {
      const ti = inversionTimeSeconds(js.InversionTime);
      if (ti != null && ti < 0.5 && values.ti1 == null) values.ti1 = ti;
      const fa = positiveFinite(js.FlipAngle);
      if (fa != null && values.fa1 == null) values.fa1 = fa;
    }
    if (isCommonName(name)) {
      const trPrep = positiveFinite(js.RepetitionTimePreparation);
      const trLegacy = positiveFinite(js.RepetitionTime);
      if (trPrep != null) {
        values.tr = trPrep;
        hasRepetitionTimePrep = true;
      } else if (!hasRepetitionTimePrep && trLegacy != null) {
        if (sa2rage) {
          if (trLegacy > 0.001 && trLegacy < 0.05) {
            if (!hasRepetitionTimeExcitation) values.trflash = trLegacy;
          } else {
            legacyTrCandidates.push(trLegacy);
          }
        } else if (trLegacy >= 0.05) {
          values.tr = trLegacy;
        } else if (!hasRepetitionTimeExcitation) {
          values.trflash = trLegacy;
        }
      }
      const trFlash = positiveFinite(js.RepetitionTimeExcitation);
      if (trFlash != null && (!sa2rage || (trFlash > 0.001 && trFlash < 0.05))) {
        values.trflash = trFlash;
        hasRepetitionTimeExcitation = true;
      }
      if (Array.isArray(js.NumberShots) && js.NumberShots.length >= 2) {
        const nz1 = positiveFinite(js.NumberShots[0]);
        const nz2 = positiveFinite(js.NumberShots[1]);
        if (nz1 != null && nz2 != null && nz1 <= 512 && nz2 <= 512) {
          values.nz1 = nz1;
          values.nz2 = nz2;
          nzPriority = 3;
        }
      } else if (js.NumberShots != null) {
        // BIDS allows NumberShots as either a 2-element [before, after] array or a scalar
        // (or 1-element array). dcm2niix sometimes writes whole-volume shot totals (> 512),
        // which are not per-block NZslices.
        const rawScalar = Array.isArray(js.NumberShots)
          ? (js.NumberShots.length === 1 ? js.NumberShots[0] : null)
          : js.NumberShots;
        const total = positiveFinite(rawScalar);
        if (total != null && total >= 2 && total <= 512) {
          const slicePf = slicePartialFourierFactor(js) ?? sharedSlicePf;
          if (slicePf != null && nzPriority < 3) {
            // BIDS quantitative MRI appendix / pymp2rage: for full matrix N and slice
            // PartialFourier f, NZ2 = N/2 and NZ1 = N * (f - 0.5).
            const nz1 = Math.round(total * (slicePf - 0.5));
            const nz2 = Math.round(total * 0.5);
            if (nz1 > 0 && nz2 > 0) {
              values.nz1 = nz1;
              values.nz2 = nz2;
              nzPriority = 2;
            }
          } else if (nzPriority < 2) {
            const rounded = Math.round(total);
            values.nz1 = Math.floor(rounded / 2);
            values.nz2 = rounded - values.nz1;
            nzPriority = 1;
          }
        }
      }
      if (!sa2rage) {
        const invEff = positiveFinite(js.InversionEfficiency);
        if (invEff != null && invEff <= 1) values.inveff = invEff;
      }
    }
  }
  if (sa2rage && !hasRepetitionTimePrep && legacyTrCandidates.length) {
    // Match build_sa2rage_params: RepetitionTime can hold the second delay (e.g. 1.5 s);
    // accept it as the outer TR only when the second readout fits within it.
    const td2 = values.ti2 ?? 1.5;
    const nz2 = values.nz2 ?? 24;
    const trflash = values.trflash ?? 0.005;
    const fit = legacyTrCandidates.find((t) => t >= td2 + nz2 * trflash);
    if (fit != null) values.tr = fit;
  }
  const keys = sa2rage ? SA2RAGE_PARAM_KEYS : MP2RAGE_PARAM_KEYS;
  const fromSidecar = keys.filter((k) => values[k] != null);
  const presetKeys = keys.filter((k) => values[k] == null);
  const assumedKeys = nzPriority === 1 ? ['nz1', 'nz2'] : [];
  return { values, fromSidecar, presetKeys, assumedKeys };
}

export function formatSidecarSourceNote(presetKeys, fromSidecarCount, assumedKeys = []) {
  if (!fromSidecarCount) return 'preset (no MP2RAGE parameters in sidecars)';
  const parts = [];
  if (assumedKeys?.length) {
    parts.push(`assumed: ${assumedKeys.map((k) => MP2RAGE_PARAM_LABELS[k] || k).join(', ')}`);
  }
  if (presetKeys?.length) {
    parts.push(`preset: ${presetKeys.map((k) => MP2RAGE_PARAM_LABELS[k] || k).join(', ')}`);
  }
  if (!parts.length) return 'from sidecars';
  return `from sidecars (${parts.join('; ')})`;
}

// Match _timing_valid in mp2rage_t1/model.py and validate_sequence in input.rs.
function readoutConflict(scan, time, tr, t1, t2, nz1, nz2, trflash) {
  const before = nz1 * trflash;
  const between = (nz1 + nz2) * trflash;
  const after = nz2 * trflash;
  let conflict;
  if (before > t1) {
    conflict = `NZ1 x TRFLASH = ${before.toFixed(6)} s exceeds ${time}1 = ${t1} s`;
  } else if (between > t2 - t1) {
    conflict = `(NZ1 + NZ2) x TRFLASH = ${between.toFixed(6)} s exceeds ${time}2 - ${time}1 = ${(t2 - t1).toFixed(6)} s`;
  } else if (t2 > tr - after) {
    conflict = `NZ2 x TRFLASH = ${after.toFixed(6)} s exceeds TR - ${time}2 = ${(tr - t2).toFixed(6)} s`;
  } else {
    return null;
  }
  return `The ${scan} readouts do not fit the inversion times. ${conflict}. Check NZ1, NZ2 and TRFLASH.`;
}

/**
 * Validate the 9 MP2RAGE acquisition parameters `[TR, TI1, TI2, FA1, FA2, NZ1, NZ2, TRFLASH, invEff]`.
 * Catches millisecond unit mistakes (TR >= 20 s or TRFLASH >= 0.05 s) and swapped/non-increasing times
 * and verifies the readouts fit the inversion times before building the T1 lookup table.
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
  return readoutConflict('MP2RAGE', 'TI', tr, ti1, ti2, nz1, nz2, trflash);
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
  return readoutConflict('SA2RAGE', 'TD', tr, td1, td2, nz1, nz2, trflash);
}

function gcd(a, b) {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function foregroundPercentiles(data, nonZeroCount, maxSamples = 65536) {
  let step = Math.max(1, Math.floor(data.length / maxSamples));
  if (step > 1) {
    while (gcd(step, 2) !== 1 || gcd(step, 3) !== 1 || gcd(step, 5) !== 1 || gcd(step, 7) !== 1) {
      step += 1;
    }
  }
  const sample = [];
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (Number.isFinite(v) && v !== 0) sample.push(v);
  }
  if (sample.length < Math.min(nonZeroCount, 256)) {
    sample.length = 0;
    const fgStep = Math.max(1, Math.floor(nonZeroCount / maxSamples));
    let seen = 0;
    for (let i = 0; i < data.length && sample.length < maxSamples; i += 1) {
      const v = data[i];
      if (!Number.isFinite(v) || v === 0) continue;
      if (seen % fgStep === 0) sample.push(v);
      seen += 1;
    }
  }
  sample.sort((a, b) => a - b);
  const at = (arr, q) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(q * (arr.length - 1))))];
  let p005 = at(sample, 0.005);
  let p995 = at(sample, 0.995);
  if (p005 === p995) {
    // Handle masked float volumes where >99.5% of non-zero voxels share a constant background (e.g. -0.5).
    const bg = p005;
    const nonBg = [];
    for (let i = 0; i < data.length && nonBg.length < maxSamples; i += 1) {
      const v = data[i];
      if (Number.isFinite(v) && v !== 0 && v !== bg) nonBg.push(v);
    }
    if (nonBg.length) {
      nonBg.sort((a, b) => a - b);
      p005 = at(nonBg, 0.005);
      p995 = at(nonBg, 0.995);
    }
  }
  return { p005, p995 };
}

/**
 * Normalize a UNI volume before B1-corrected T1 mapping.
 * Selects among the four supported MP2RAGE UNI scales (0..4095, -4096..4094, 0..1, and -0.5..0.5)
 * using robust foreground percentiles (0.5% and 99.5%) rather than raw min/max, so
 * isolated resampling overshoots are clamped instead of misclassifying or refusing
 * the volume. Refuses unclear ranges or > 5% foreground outliers with an actionable error.
 */
export function normalizeUniForT1(data, { maxOutlierFraction = 0.05 } = {}) {
  let minVal = Infinity;
  let maxVal = -Infinity;
  let finiteCount = 0;
  let nonZeroCount = 0;
  let clampHalf = 0;
  let outHalfFg = 0;
  let clampUnit = 0;
  let outUnitFg = 0;
  let clamp4095 = 0;
  let out4095Fg = 0;
  let clampSignedDicom = 0;
  let outSignedDicomFg = 0;
  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    finiteCount += 1;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
    if (v < -0.5 || v > 0.5) clampHalf += 1;
    if (v < 0 || v > 1.0) clampUnit += 1;
    if (v < 0 || v > 4095.0) clamp4095 += 1;
    if (v < -4096.0 || v > 4094.0) clampSignedDicom += 1;
    if (v !== 0) {
      nonZeroCount += 1;
      if (v < -0.66 || v > 0.6) outHalfFg += 1;
      if (v < -0.16 || v > 1.10) outUnitFg += 1;
      if (v < -650 || v > 4505) out4095Fg += 1;
      if (v < -4100 || v > 4100) outSignedDicomFg += 1;
    }
  }
  if (finiteCount === 0) {
    throw new Error('UNI image contains no finite values.');
  }
  if (nonZeroCount === 0) {
    throw new Error('UNI image contains no non-zero foreground values.');
  }

  const { p005, p995 } = foregroundPercentiles(data, nonZeroCount);

  // DICOM rescale slope 2 and intercept -4096
  if (
    p005 >= -4100
    && p005 < -2200
    && p995 > p005
    && p995 <= 4100
    && outSignedDicomFg / nonZeroCount <= maxOutlierFraction
  ) {
    const scaled = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      const v = data[i];
      scaled[i] = Number.isFinite(v) ? Math.max(0, Math.min(4095, (v + 4096) / 2)) : Number.NaN;
    }
    return {
      data: scaled,
      rangeKind: '-4096..4094',
      scaledFromHalf: false,
      scaledFromUnit: false,
      clampedCount: clampSignedDicom,
      min: minVal,
      max: maxVal,
    };
  }

  if (
    p005 >= -650
    && p995 >= 50
    && p995 <= 4505
    && p995 > p005
    && (p005 >= -1 || p995 >= -5 * p005)
    && out4095Fg / nonZeroCount <= maxOutlierFraction
  ) {
    if (clamp4095 === 0) {
      return {
        data,
        rangeKind: '0..4095',
        scaledFromHalf: false,
        scaledFromUnit: false,
        clampedCount: 0,
        min: minVal,
        max: maxVal,
      };
    }
    const clamped = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      const v = data[i];
      clamped[i] = Number.isFinite(v) ? Math.max(0, Math.min(4095.0, v)) : Number.NaN;
    }
    return {
      data: clamped,
      rangeKind: '0..4095',
      scaledFromHalf: false,
      scaledFromUnit: false,
      clampedCount: clamp4095,
      min: minVal,
      max: maxVal,
    };
  }

  if (
    p005 >= -0.66
    && p005 <= -0.10
    && p995 <= 0.6
    && p995 > p005
    && outHalfFg / nonZeroCount <= maxOutlierFraction
  ) {
    const scaled = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      const v = data[i];
      scaled[i] = Number.isFinite(v) ? (Math.max(-0.5, Math.min(0.5, v)) + 0.5) * 4095.0 : Number.NaN;
    }
    return {
      data: scaled,
      rangeKind: '-0.5..0.5',
      scaledFromHalf: true,
      scaledFromUnit: false,
      clampedCount: clampHalf,
      min: minVal,
      max: maxVal,
    };
  }

  if (
    p005 >= -0.16
    && p995 > 0.1
    && p995 <= 1.10
    && p995 > p005
    && (p005 >= -0.02 || p995 > 0.6)
    && outUnitFg / nonZeroCount <= maxOutlierFraction
  ) {
    const scaled = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      const v = data[i];
      scaled[i] = Number.isFinite(v) ? Math.max(0, Math.min(1.0, v)) * 4095.0 : Number.NaN;
    }
    return {
      data: scaled,
      rangeKind: '0..1',
      scaledFromHalf: false,
      scaledFromUnit: true,
      clampedCount: clampUnit,
      min: minVal,
      max: maxVal,
    };
  }

  throw new Error(
    `UNI intensity range [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}] (foreground P0.5..P99.5 [${p005.toPrecision(4)}, ${p995.toPrecision(4)}]) is outside supported MP2RAGE UNI ranges (0..4095, -4096..4094, 0..1, or -0.5..0.5). Rescale UNI to 0..4095, 0..1, or -0.5..0.5.`,
  );
}

/**
 * Guard against silently returning an all-zero / empty T1 map as a successful run.
 */
export function assertNonEmptyT1Map(t1Data) {
  if (t1Data) {
    for (let i = 0; i < t1Data.length; i += 1) {
      const v = t1Data[i];
      if (Number.isFinite(v) && v > 0) return;
    }
  }
  throw new Error(
    'Computed T1 map contains no positive voxels. Check that the UNI intensity scale, B1 map, and MP2RAGE parameters match this acquisition.',
  );
}

// B1 holds at the transmitter's reference voltage of its own scan. This factor takes it to the MP2RAGE's.
export function b1VoltageFactor(volts, b1Volts) {
  if (!(volts > 0 && b1Volts > 0)) {
    return { factor: 1, text: 'The data do not give the reference voltage of both the MP2RAGE and the B1 scan, so it is taken to be the same' };
  }
  const factor = volts / b1Volts;
  return { factor, text: `B1 is multiplied by ${factor.toFixed(3)}: the MP2RAGE was scanned at a reference voltage of ${volts} V and the B1 scan at ${b1Volts} V` };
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
  b1Scale,
  t1B1Slope,
  extendFov,
  fallbackUncorrected,
  maskSource,
  regularization,
  inputs,
}) {
  const denoise = task === 'denoise';
  const b1map = !denoise && mode === 'b1map';
  return {
    software,
    task,
    mode: denoise ? undefined : mode,
    inputs,
    mp2rage: denoise ? undefined : mp2rage,
    sa2rage: !denoise && mode === 'sa2rage' ? sa2rage : undefined,
    b1_map_type: b1map ? b1MapType : undefined,
    b1_reference_angle_deg: b1map && b1MapType === 'tfl' ? referenceAngle : undefined,
    b1_voltage_factor: denoise ? undefined : b1Scale,
    t1_b1_slope_ms_per_tenth: task === 't1' ? t1B1Slope : undefined,
    extend_fov: b1map ? extendFov : undefined,
    fallback_uncorrected: task === 't1' ? fallbackUncorrected : undefined,
    mask_source: denoise ? undefined : maskSource,
    regularization: denoise ? regularization : undefined,
    note,
  };
}
