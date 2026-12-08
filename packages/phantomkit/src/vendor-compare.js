/**
 * Vendor parametric map comparison matching upstream PhantomKit vendor_compare.py
 * and vendor_compare_html.py:
 * - Compares PhantomKit's own ADC, T1, or T2 estimates against one or more
 *   vendor-generated parametric maps (extracted with nearest-neighbor vial masks,
 *   never interpolating the vendor map)
 * - Auto-infers per-vendor ADC scale (mm²/s ×1000, 10⁻³ mm²/s ×1, 10⁻⁶ mm²/s ×0.001)
 * - Reports both Vendor vs PhantomKit delta/% diff AND each series' % diff vs calibration reference
 * - Computes Measure-aware (mean / median) summaries cleanly
 */
import { detectAdcUnit, loadCalibrationReference } from './calibration.js';

export function inferVendorAdcScale(rows) {
  const means = (rows || [])
    .filter((r) => r && r.vial?.toLowerCase() !== 'noise' && Number.isFinite(r.mean) && r.count > 0)
    .map((r) => Math.abs(r.mean))
    .sort((a, b) => a - b);
  if (means.length === 0) {
    return { scale: 1000, unit: 'mm^2/s' };
  }
  const typical = means[Math.floor(means.length / 2)];
  if (typical < 0.05) {
    return { scale: 1000, unit: 'mm^2/s' };
  }
  if (typical < 50) {
    return { scale: 1, unit: '10^-3 mm^2/s' };
  }
  return { scale: 0.001, unit: '10^-6 mm^2/s' };
}

function pearsonCorrelation(xs, ys) {
  const n = xs.length;
  if (n < 2) {
    return null;
  }
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    const vx = xs[i] - mx;
    const vy = ys[i] - my;
    num += vx * vy;
    dx += vx * vx;
    dy += vy * vy;
  }
  const denom = Math.sqrt(dx * dy);
  return denom > 1e-12 ? num / denom : null;
}

/**
 * Build a vendor comparison bundle for a single metric ('ADC', 'T1', or 'T2').
 * Measure ('mean' or 'median') drives values, deltas, bias, correlation, and CSV exports consistently.
 */
export function buildVendorComparison({
  phantom,
  mapType,
  phantomkitRows = null,
  phantomkitComputed = false,
  phantomkitFits = null,
  phantomkitFitsMedian = null,
  vendorSeriesList = [],
  referenceTemp = null,
  measure = 'mean',
}) {
  const metric = String(mapType || '').toUpperCase();
  if (!['ADC', 'T1', 'T2'].includes(metric)) {
    throw new Error(`Unsupported vendor comparison mapType "${mapType}". Expected ADC, T1, or T2.`);
  }
  if (!Array.isArray(vendorSeriesList) || vendorSeriesList.length === 0) {
    return null;
  }

  const activeMeasure = measure === 'median' ? 'median' : 'mean';
  const refData = loadCalibrationReference(phantom, metric);
  const tempKey = referenceTemp != null && referenceTemp !== '' ? String(referenceTemp) : null;
  const activeTemp =
    tempKey && refData?.valuesByTemp?.[tempKey]
      ? tempKey
      : refData?.defaultTemp || null;
  const refMap = activeTemp ? refData?.valuesByTemp?.[activeTemp] || {} : {};

  // Build PhantomKit per-vial map in display units (ADC in 10^-3 mm²/s, T1/T2 in ms).
  const pkByVial = new Map();
  let pkUnit = metric === 'ADC' ? '10^-3 mm^2/s' : 'ms';
  let pkScale = 1;

  if (metric === 'ADC' && Array.isArray(phantomkitRows)) {
    if (phantomkitComputed) {
      pkScale = 1000;
      pkUnit = 'mm^2/s';
    } else {
      const detected = detectAdcUnit(
        phantomkitRows.filter((r) => r.vial?.toLowerCase() !== 'noise' && r.count > 0).map((r) => r.mean),
      );
      pkScale = detected.scaleTo1e3;
      pkUnit = detected.unit;
    }
    for (const row of phantomkitRows) {
      if (row.vial?.toLowerCase() === 'noise' || !(row.count > 0) || !Number.isFinite(row.mean)) {
        continue;
      }
      const meanVal = row.mean * pkScale;
      const medVal = Number.isFinite(row.median) ? row.median * pkScale : meanVal;
      if (!Number.isFinite(meanVal)) continue;
      pkByVial.set(row.vial.toUpperCase(), {
        vial: row.vial,
        hasDistribution: true,
        scale: pkScale,
        row,
        mean: meanVal,
        median: medVal,
        se: Number.isFinite(row.std) && row.count > 0 ? (row.std * pkScale) / Math.sqrt(row.count) : null,
      });
    }
  } else if ((metric === 'T1' || metric === 'T2') && Array.isArray(phantomkitFits)) {
    const getFitVal = (f) => (metric === 'T1' ? f.T1_ms ?? f.t1_ms : f.T2_ms ?? f.t2_ms);
    const getFitSe = (f) => (metric === 'T1' ? f.T1_se_ms ?? f.t1_se_ms : f.T2_se_ms ?? f.t2_se_ms);
    const medMap = new Map(
      (phantomkitFitsMedian || [])
        .filter((f) => f.status === 'ok' && Number.isFinite(getFitVal(f)))
        .map((f) => [f.vial.toUpperCase(), f]),
    );
    for (const fit of phantomkitFits) {
      const val = getFitVal(fit);
      if (fit.status !== 'ok' || !Number.isFinite(val)) {
        continue;
      }
      const medFit = medMap.get(fit.vial.toUpperCase());
      const medVal = medFit ? getFitVal(medFit) : val;
      const seRaw = getFitSe(fit);
      const se = Number.isFinite(seRaw) ? seRaw : null;
      const medSeRaw = medFit ? getFitSe(medFit) : seRaw;
      const medSe = Number.isFinite(medSeRaw) ? medSeRaw : se;
      pkByVial.set(fit.vial.toUpperCase(), {
        vial: fit.vial,
        hasDistribution: false,
        scale: 1,
        row: {
          vial: fit.vial,
          count: 1,
          mean: val,
          median: medVal,
          std: se ?? NaN,
          min: se !== null ? val - se : val,
          max: se !== null ? val + se : val,
          p25: se !== null ? val - se : val,
          p75: se !== null ? val + se : val,
          mean_mad: se ?? NaN,
          median_mad: medSe ?? NaN,
        },
        mean: val,
        median: medVal,
        se,
      });
    }
  }

  const vendors = vendorSeriesList.map((vs, idx) => {
    const scaleInfo = metric === 'ADC' ? inferVendorAdcScale(vs.rows) : { scale: 1, unit: 'ms' };
    const byVial = new Map();
    for (const row of vs.rows || []) {
      if (row.vial?.toLowerCase() === 'noise' || !(row.count > 0) || !Number.isFinite(row.mean)) {
        continue;
      }
      byVial.set(row.vial.toUpperCase(), row);
    }
    return {
      seriesId: vs.id || `vendor-${idx}`,
      label: vs.name || vs.label || `Vendor ${metric}`,
      scale: scaleInfo.scale,
      detectedUnit: scaleInfo.unit,
      byVial,
    };
  });

  const orderedKeys = [];
  const seen = new Set();
  for (const v of refData?.vials || []) {
    const key = v.toUpperCase();
    if (!seen.has(key) && (pkByVial.has(key) || vendors.some((vnd) => vnd.byVial.has(key)))) {
      seen.add(key);
      orderedKeys.push(key);
    }
  }
  for (const key of pkByVial.keys()) {
    if (!seen.has(key)) {
      seen.add(key);
      orderedKeys.push(key);
    }
  }
  for (const vnd of vendors) {
    for (const key of vnd.byVial.keys()) {
      if (!seen.has(key)) {
        seen.add(key);
        orderedKeys.push(key);
      }
    }
  }

  if (orderedKeys.length === 0) {
    return null;
  }

  const vendorSummaries = vendors.map((vnd) => {
    const pkVals = [];
    const vndVals = [];
    const absPctDiffs = [];
    const signedDiffs = [];
    const perVial = orderedKeys.map((key) => {
      const pk = pkByVial.get(key) || null;
      const vRow = vnd.byVial.get(key) || null;
      const pkMean = pk && Number.isFinite(pk.mean) ? pk.mean : null;
      const pkMedian = pk && Number.isFinite(pk.median) ? pk.median : pkMean;
      const vMean = vRow && Number.isFinite(vRow.mean * vnd.scale) ? vRow.mean * vnd.scale : null;
      const vMed = vRow && Number.isFinite(vRow.median * vnd.scale) ? vRow.median * vnd.scale : vMean;
      const refVal = Number.isFinite(refMap[key]) ? refMap[key] : null;

      const pkActive = activeMeasure === 'median' ? pkMedian : pkMean;
      const vActive = activeMeasure === 'median' ? vMed : vMean;
      const delta = Number.isFinite(pkActive) && Number.isFinite(vActive) ? vActive - pkActive : null;
      const pctDiff =
        Number.isFinite(pkActive) && Number.isFinite(vActive) && Math.abs(pkActive) > 1e-12
          ? ((vActive - pkActive) / pkActive) * 100
          : null;
      const pkRefPctDiff =
        Number.isFinite(pkActive) && Number.isFinite(refVal) && Math.abs(refVal) > 1e-12
          ? ((pkActive - refVal) / refVal) * 100
          : null;
      const vendorRefPctDiff =
        Number.isFinite(vActive) && Number.isFinite(refVal) && Math.abs(refVal) > 1e-12
          ? ((vActive - refVal) / refVal) * 100
          : null;

      if (Number.isFinite(pkActive) && Number.isFinite(vActive)) {
        pkVals.push(pkActive);
        vndVals.push(vActive);
        signedDiffs.push(delta);
        if (Number.isFinite(pctDiff)) {
          absPctDiffs.push(Math.abs(pctDiff));
        }
      }
      return {
        vial: pk?.vial || vRow?.vial || key,
        phantomkitMean: pkMean,
        phantomkitMedian: pkMedian,
        phantomkitValue: pkActive,
        phantomkitRow: pk ? pk.row : null,
        phantomkitScale: pk ? pk.scale : 1,
        vendorMean: vMean,
        vendorMedian: vMed,
        vendorValue: vActive,
        vendorRow: vRow,
        vendorScale: vnd.scale,
        reference: refVal,
        delta,
        pctDiff,
        pkRefPctDiff,
        vendorRefPctDiff,
      };
    });

    const meanAbsPctDiff = absPctDiffs.length ? absPctDiffs.reduce((a, b) => a + b, 0) / absPctDiffs.length : null;
    const maxAbsPctDiff = absPctDiffs.length ? Math.max(...absPctDiffs) : null;
    const meanBias = signedDiffs.length ? signedDiffs.reduce((a, b) => a + b, 0) / signedDiffs.length : null;

    return {
      seriesId: vnd.seriesId,
      label: vnd.label,
      scale: vnd.scale,
      detectedUnit: vnd.detectedUnit,
      nCommonVials: pkVals.length,
      meanBias,
      meanAbsPctDiff,
      maxAbsPctDiff,
      pearsonR: pearsonCorrelation(pkVals, vndVals),
      perVial,
    };
  });

  return {
    metric,
    measure: activeMeasure,
    phantom,
    units: metric === 'ADC' ? '×10⁻³ mm²/s' : 'ms',
    phantomkitDetectedUnit: pkUnit,
    referenceTemp: activeTemp,
    vials: orderedKeys,
    phantomkitAvailable: pkByVial.size > 0,
    phantomkitByVial: Object.fromEntries(
      orderedKeys.map((k) => {
        const entry = pkByVial.get(k);
        return [
          k,
          entry
            ? {
                mean: entry.mean,
                median: entry.median,
                scale: entry.scale,
                row: entry.row,
                hasDistribution: entry.hasDistribution,
              }
            : null,
        ];
      }),
    ),
    referenceByVial: Object.fromEntries(orderedKeys.map((k) => [k, Number.isFinite(refMap[k]) ? refMap[k] : null])),
    vendors: vendorSummaries,
  };
}
