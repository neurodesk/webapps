import calibrationData from './calibration-data.json' with { type: 'json' };
import { getPhantomSpec } from './phantoms.js';

const METRIC_KEY = {
  ADC: 'D_val',
  T1: 'T1_val',
  T2: 'T2_val',
};

const METRIC_UNC_KEY = {
  ADC: 'D_unc',
  T1: 'T1_unc',
  T2: 'T2_unc',
};

const METRIC_UNITS = {
  ADC: '×10⁻³ mm²/s',
  T1: 'ms',
  T2: 'ms',
};

const DEFAULT_TEMP = 20;

export function getCalibrationMetadata() {
  return {
    source: calibrationData.source,
    diffusionWorkbook: calibrationData.diffusionWorkbook,
    relaxometryWorkbook: calibrationData.relaxometryWorkbook,
  };
}

export function getCalibrationBundle() {
  return calibrationData;
}

export function getDiffusionFormulations() {
  return calibrationData.diffusion;
}

export function getRelaxometryFormulations() {
  return calibrationData.relaxometry;
}

/**
 * Detect a single ADC unit scale factor for an entire series from its positive vial means:
 *   - median < 0.1  -> mm^2/s          (multiply by 1000 -> 10^-3 mm^2/s)
 *   - median > 100  -> 10^-6 mm^2/s    (divide by 1000   -> 10^-3 mm^2/s; Siemens/vendor DICOM ADC)
 *   - otherwise     -> 10^-3 mm^2/s    (scale 1)
 */
export function detectAdcUnit(values) {
  const positives = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!positives.length) {
    return { unit: '10^-3 mm^2/s', scaleTo1e3: 1 };
  }
  const mid = positives[Math.floor(positives.length / 2)];
  if (mid < 0.1) {
    return { unit: 'mm^2/s', scaleTo1e3: 1000 };
  }
  if (mid > 100) {
    return { unit: '10^-6 mm^2/s', scaleTo1e3: 0.001 };
  }
  return { unit: '10^-3 mm^2/s', scaleTo1e3: 1 };
}

export function autoconvertAdc(value, scaleOverride = null) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return NaN;
  }
  if (scaleOverride != null) {
    return num * scaleOverride;
  }
  if (num > 0 && num < 0.1) return num * 1000;
  if (num > 100) return num / 1000;
  return num;
}

export function buildVialMap(phantomId, metric = null) {
  const spec = getPhantomSpec(phantomId);
  const config = calibrationData.phantomConfig[spec.id];
  if (!config) {
    throw new Error(`Phantom '${phantomId}' not found in calibration config.`);
  }
  const allowedFormulations =
    metric === 'ADC'
      ? new Set(Object.keys(calibrationData.diffusion))
      : metric === 'T1' || metric === 'T2'
        ? new Set(Object.keys(calibrationData.relaxometry))
        : null;

  const flat = {};
  for (const [formulation, vials] of Object.entries(config)) {
    if (allowedFormulations && !allowedFormulations.has(formulation)) {
      continue;
    }
    for (const vial of vials) {
      flat[vial.trim().toUpperCase()] = formulation;
    }
  }
  return flat;
}

export function resolveFormulation(formulations, query) {
  const names = Object.keys(formulations);
  const asIndex = Number(query);
  if (Number.isInteger(asIndex) && String(query).trim() !== '' && asIndex >= 0 && asIndex < names.length) {
    return names[asIndex];
  }
  if (Object.prototype.hasOwnProperty.call(formulations, query)) {
    return query;
  }
  const needle = String(query).toLowerCase();
  const matches = names.filter((name) => name.toLowerCase().includes(needle));
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous formulation query '${query}': ${matches.join(', ')}`);
  }
  throw new Error(`No formulation matching '${query}'.`);
}

/**
 * Load temperature-dependent reference values for a phantom and metric ('ADC', 'T1', or 'T2').
 * Mirrors upstream phantomkit/plotting/_calibration_reference.py.
 */
export function loadCalibrationReference(phantomId, metric) {
  const metricUpper = String(metric || '').toUpperCase();
  if (!METRIC_KEY[metricUpper]) {
    return null;
  }
  const spec = getPhantomSpec(phantomId);
  const phantomMap = calibrationData.phantomConfig[spec.id];
  if (!phantomMap) {
    return null;
  }
  const formulations =
    metricUpper === 'ADC' ? calibrationData.diffusion : calibrationData.relaxometry;
  const valKey = METRIC_KEY[metricUpper];
  const uncKey = METRIC_UNC_KEY[metricUpper];

  const formByTemp = {};
  const uncByTemp = {};
  for (const [formName, records] of Object.entries(formulations)) {
    for (const rec of records) {
      const val = rec[valKey];
      const temp = rec.temperature;
      if (val == null || temp == null || !Number.isFinite(val) || !Number.isFinite(temp)) {
        continue;
      }
      const tInt = Math.round(temp);
      if (!formByTemp[formName]) {
        formByTemp[formName] = {};
        uncByTemp[formName] = {};
      }
      formByTemp[formName][tInt] = Number(val);
      if (rec[uncKey] != null && Number.isFinite(rec[uncKey])) {
        uncByTemp[formName][tInt] = Number(rec[uncKey]);
      }
    }
  }

  const vialToForm = {};
  const vialsOrdered = [];
  const seen = new Set();
  for (const [formulation, vialList] of Object.entries(phantomMap)) {
    if (!formByTemp[formulation]) {
      continue;
    }
    for (const v of vialList) {
      const vu = v.toUpperCase();
      vialToForm[vu] = formulation;
      if (!seen.has(vu)) {
        vialsOrdered.push(vu);
        seen.add(vu);
      }
    }
  }
  if (!vialsOrdered.length) {
    return null;
  }

  const allTemps = new Set();
  for (const form of new Set(Object.values(vialToForm))) {
    for (const t of Object.keys(formByTemp[form] || {})) {
      allTemps.add(Number(t));
    }
  }
  const temperatures = [...allTemps].sort((a, b) => a - b);
  if (!temperatures.length) {
    return null;
  }

  const valuesByTemp = {};
  const uncertaintiesByTemp = {};
  for (const temp of temperatures) {
    const entry = {};
    const uncEntry = {};
    for (const vial of vialsOrdered) {
      const form = vialToForm[vial];
      if (form && formByTemp[form] && formByTemp[form][temp] != null) {
        entry[vial] = formByTemp[form][temp];
        if (uncByTemp[form] && uncByTemp[form][temp] != null) {
          uncEntry[vial] = uncByTemp[form][temp];
        }
      }
    }
    if (Object.keys(entry).length) {
      valuesByTemp[String(temp)] = entry;
      uncertaintiesByTemp[String(temp)] = uncEntry;
    }
  }

  let defaultTemp = temperatures[0];
  let bestDiff = Math.abs(defaultTemp - DEFAULT_TEMP);
  for (const t of temperatures) {
    const diff = Math.abs(t - DEFAULT_TEMP);
    if (diff < bestDiff) {
      bestDiff = diff;
      defaultTemp = t;
    }
  }

  return {
    phantom: spec.id,
    metric: metricUpper,
    vials: vialsOrdered,
    vialToFormulation: vialToForm,
    temperatures,
    valuesByTemp,
    uncertaintiesByTemp,
    units: METRIC_UNITS[metricUpper],
    defaultTemp: String(defaultTemp),
  };
}
