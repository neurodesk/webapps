/**
 * Multi-session comparison and longitudinal drift analysis matching upstream
 * PhantomKit compare_plots.py and longitudinal.py.
 *
 * Accepts BOTH:
 *   1. Neurodesk PhantomKit qa_report.json (and qa_report.html) documents
 *   2. Upstream PhantomKit interactive HTML reports containing
 *      <script id="phantomkit-data" type="application/json">{...}</script>
 *      (including Python-emitted bare NaN/Infinity tokens)
 */
import { detectAdcUnit, loadCalibrationReference } from './calibration.js';
import { PHANTOMS } from './phantoms.js';

const SUPPORTED_PHANTOMS = new Set(Object.keys(PHANTOMS));

function sanitizePythonJson(raw) {
  // Replace bare NaN / Infinity / -Infinity outside JSON string literals with null.
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    const rest = raw.slice(i);
    const tok = rest.match(/^(?:-?Infinity|NaN)(?=\s*[,}\]])/);
    if (tok) {
      out += 'null';
      i += tok[0].length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseStrictCalendarDate(raw) {
  const str = String(raw || '').trim();
  if (!str) {
    return null;
  }
  let y;
  let m;
  let d;
  const compact = str.match(/^(\d{4})(\d{2})(\d{2})$/);
  const iso = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (compact) {
    y = Number(compact[1]);
    m = Number(compact[2]);
    d = Number(compact[3]);
  } else if (iso) {
    y = Number(iso[1]);
    m = Number(iso[2]);
    d = Number(iso[3]);
  } else {
    return null;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  const dateStr = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return { dateStr, dateMs: dt.getTime() };
}

function scalarOrMean(v) {
  if (v == null || v === '') {
    return null;
  }
  if (Array.isArray(v)) {
    const valid = [];
    for (const item of v) {
      if (item == null || item === '') continue;
      const num = Number(item);
      if (Number.isFinite(num)) valid.push(num);
    }
    return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
  }
  const num = Number(v);
  return Number.isFinite(num) ? num : null;
}

function makeStableSessionId(label, dateStr, sourceFormat, seqHint = '') {
  return `${sourceFormat}:${label}:${dateStr || 'undated'}:${seqHint}`;
}

function countUsableMeasurements(metrics) {
  let count = 0;
  for (const m of Object.values(metrics || {})) {
    for (const v of Object.values(m?.vals || {})) {
      if (Number.isFinite(v)) count += 1;
    }
  }
  return count;
}

function safeLoadCalibrationRef(phantom, metric) {
  if (!phantom || !SUPPORTED_PHANTOMS.has(String(phantom).toUpperCase())) {
    return null;
  }
  if (!['ADC', 'T1', 'T2'].includes(metric)) {
    return null;
  }
  try {
    return loadCalibrationReference(String(phantom).toUpperCase(), metric);
  } catch {
    return null;
  }
}

function extractFromUpstreamEmbedded(data, filename) {
  const dtype = String(data?.type || '');
  const phantomRaw = data?.phantom ? String(data.phantom).toUpperCase() : null;
  const phantom = phantomRaw && SUPPORTED_PHANTOMS.has(phantomRaw) ? phantomRaw : phantomRaw;
  const parsedDate = parseStrictCalendarDate(data?.scan_date || data?.scanDate || data?.date);
  const label = data?.session_name || data?.label || String(filename || 'Session').replace(/\.(html|htm|json)$/i, '');
  const metrics = {};

  if (dtype === 'vial_intensity' || dtype === 'pet_vial_activity') {
    const vials = data.vials || [];
    const means = data.means || [];
    const stds = data.stds || [];
    const mode = String(data.contrast_mode || '').toLowerCase();
    const metricKey = dtype === 'pet_vial_activity' ? 'PET' : mode === 'adc' ? 'ADC' : 'Intensity';
    const vals = {};
    const se = {};
    const validVials = [];
    for (let i = 0; i < vials.length; i += 1) {
      const val = scalarOrMean(means[i]);
      if (!Number.isFinite(val)) continue;
      const k = String(vials[i]).toUpperCase();
      validVials.push(k);
      vals[k] = val;
      se[k] = stds[i] != null ? scalarOrMean(stds[i]) : null;
    }
    if (validVials.length) {
      metrics[metricKey] = { vals, se, vials: validVials };
    }
  } else if (dtype === 'maps_ir') {
    const vals = {};
    const se = {};
    const vials = [];
    for (const r of data.fit_results || []) {
      const k = String(r.Vial || r.vial || '').toUpperCase();
      const val = scalarOrMean(r.T1_ms ?? r.t1_ms);
      if (!k || !Number.isFinite(val)) continue;
      vials.push(k);
      vals[k] = val;
      se[k] = scalarOrMean(r.T1_se_ms ?? r.t1_se_ms);
    }
    if (vials.length) {
      metrics.T1 = { vals, se, vials };
    }
  } else if (dtype === 'maps_te') {
    const vals = {};
    const se = {};
    const vials = [];
    for (const r of data.fit_results || []) {
      const k = String(r.Vial || r.vial || '').toUpperCase();
      const val = scalarOrMean(r.T2_ms ?? r.t2_ms);
      if (!k || !Number.isFinite(val)) continue;
      vials.push(k);
      vals[k] = val;
      se[k] = scalarOrMean(r.T2_se_ms ?? r.t2_se_ms);
    }
    if (vials.length) {
      metrics.T2 = { vals, se, vials };
    }
  } else if (dtype === 'phantomkit_qa_report' && data.report) {
    return normalizeQaReportObject(data.report, filename);
  } else {
    throw new Error(`Unsupported embedded phantomkit-data type "${dtype}".`);
  }

  if (countUsableMeasurements(metrics) === 0) {
    throw new Error(`Report "${filename}" contains no numeric vial measurements.`);
  }

  return {
    id: makeStableSessionId(label, parsedDate?.dateStr, 'upstream-html', filename),
    label,
    phantom,
    dateStr: parsedDate?.dateStr || null,
    dateMs: parsedDate?.dateMs ?? null,
    sourceFormat: 'upstream-html',
    metrics,
  };
}

export function normalizeQaReportObject(report, filename = 'Session') {
  const phantom = report?.phantom ? String(report.phantom).toUpperCase() : null;
  // Never fall back to execution.timestamp or generatedAt: keep acquisition date strictly separate from processing time.
  const parsedDate = parseStrictCalendarDate(
    report?.scanDate || report?.scan_date || report?.execution?.scanDate || null,
  );
  const label =
    report?.sessionLabel ||
    report?.execution?.referenceSeries ||
    report?.referenceSeries ||
    String(filename || 'Session').replace(/\.(json|html|htm)$/i, '');

  const metrics = {};
  const t1Fits = report?.analytics?.t1Fits || report?.t1Fits || [];
  const t2Fits = report?.analytics?.t2Fits || report?.t2Fits || [];
  const seriesStats = report?.vialStats || report?.seriesStats || [];

  if (Array.isArray(t1Fits) && t1Fits.length) {
    const vals = {};
    const se = {};
    const vials = [];
    for (const fit of t1Fits) {
      const val = fit.T1_ms ?? fit.t1_ms;
      const seVal = fit.T1_se_ms ?? fit.t1_se_ms;
      if (fit.status !== 'ok' || !Number.isFinite(val)) continue;
      const k = String(fit.vial).toUpperCase();
      vials.push(k);
      vals[k] = val;
      se[k] = Number.isFinite(seVal) ? seVal : null;
    }
    if (vials.length) {
      metrics.T1 = { vals, se, vials };
    }
  }

  if (Array.isArray(t2Fits) && t2Fits.length) {
    const vals = {};
    const se = {};
    const vials = [];
    for (const fit of t2Fits) {
      const val = fit.T2_ms ?? fit.t2_ms;
      const seVal = fit.T2_se_ms ?? fit.t2_se_ms;
      if (fit.status !== 'ok' || !Number.isFinite(val)) continue;
      const k = String(fit.vial).toUpperCase();
      vials.push(k);
      vals[k] = val;
      se[k] = Number.isFinite(seVal) ? seVal : null;
    }
    if (vials.length) {
      metrics.T2 = { vals, se, vials };
    }
  }

  const adcVials = report?.analytics?.temperature?.estimates || report?.adcTemperature?.vials;
  if (Array.isArray(adcVials) && adcVials.length) {
    const vals = {};
    const se = {};
    const vials = [];
    for (const row of adcVials) {
      const val = row.measured ?? row.adc_1e3;
      if (!Number.isFinite(val)) continue;
      const k = String(row.vial).toUpperCase();
      vials.push(k);
      vals[k] = val;
      se[k] = null;
    }
    if (vials.length) {
      metrics.ADC = { vals, se, vials };
    }
  }

  if (!metrics.ADC && Array.isArray(seriesStats)) {
    const adcEntry = seriesStats.find((s) => s.role === 'adc');
    if (adcEntry?.rows?.length) {
      const validRows = adcEntry.rows.filter(
        (r) => r.vial?.toLowerCase() !== 'noise' && r.count > 0 && Number.isFinite(r.mean),
      );
      const { scaleTo1e3 } = detectAdcUnit(validRows.map((r) => r.mean));
      const vals = {};
      const se = {};
      const vials = [];
      for (const r of validRows) {
        const val = r.mean * scaleTo1e3;
        if (!Number.isFinite(val)) continue;
        const k = String(r.vial).toUpperCase();
        vials.push(k);
        vals[k] = val;
        se[k] = Number.isFinite(r.std) ? r.std * scaleTo1e3 : null;
      }
      if (vials.length) {
        metrics.ADC = { vals, se, vials };
      }
    }
  }

  if (Array.isArray(seriesStats)) {
    const petEntry = seriesStats.find((s) => s.role === 'pet');
    if (petEntry?.rows?.length) {
      const vals = {};
      const se = {};
      const vials = [];
      for (const r of petEntry.rows) {
        if (r.vial?.toLowerCase() === 'noise' || !(r.count > 0) || !Number.isFinite(r.mean)) continue;
        const k = String(r.vial).toUpperCase();
        vials.push(k);
        vals[k] = r.mean;
        se[k] = Number.isFinite(r.std) ? r.std : null;
      }
      if (vials.length) {
        metrics.PET = { vals, se, vials };
      }
    }

    // Only pull SNR from raw signal contrasts (exclude parametric ADC/FA/vendor maps).
    const snrSource = seriesStats.find(
      (s) =>
        !['adc', 'fa', 'vendor_adc', 'vendor_t1', 'vendor_t2'].includes(s.role) &&
        s.rows?.some((r) => Number.isFinite(r.snr)),
    );
    if (snrSource) {
      const vals = {};
      const se = {};
      const vials = [];
      for (const r of snrSource.rows) {
        if (!Number.isFinite(r.snr)) continue;
        const k = String(r.vial).toUpperCase();
        vials.push(k);
        vals[k] = r.snr;
        se[k] = null;
      }
      if (vials.length) {
        metrics.SNR = { vals, se, vials };
      }
    }
  }

  return {
    id: makeStableSessionId(label, parsedDate?.dateStr, 'qa-report-json', filename),
    label,
    phantom,
    dateStr: parsedDate?.dateStr || null,
    dateMs: parsedDate?.dateMs ?? null,
    sourceFormat: 'qa-report-json',
    metrics,
  };
}

/**
 * Parse either a qa_report.json or a PhantomKit HTML report containing
 * <script id="phantomkit-data" type="application/json">.
 */
export function parsePhantomKitReportDocument(text, filename = 'report') {
  const raw = String(text || '').trim();
  if (!raw) {
    throw new Error(`Empty report document "${filename}".`);
  }

  let session;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(sanitizePythonJson(raw));
    if (
      parsed.type &&
      ['vial_intensity', 'maps_ir', 'maps_te', 'pet_vial_activity', 'phantomkit_qa_report'].includes(parsed.type)
    ) {
      session = extractFromUpstreamEmbedded(parsed, filename);
    } else {
      session = normalizeQaReportObject(parsed, filename);
    }
  } else {
    const match = raw.match(/<script\s+[^>]*id=["']phantomkit-data["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match) {
      throw new Error(`No phantomkit-data JSON block found in "${filename}".`);
    }
    const embedded = JSON.parse(sanitizePythonJson(match[1].trim()));
    session = extractFromUpstreamEmbedded(embedded, filename);
  }

  if (countUsableMeasurements(session.metrics) === 0) {
    throw new Error(`Report "${filename}" contains no usable vial measurements.`);
  }
  return session;
}

/**
 * Build a multi-session comparison model with live group mean ± SD and reference overlay.
 * Requires a common phantom model to pool Group Mean and show calibration references.
 */
export function buildSessionComparison(sessions, options = {}) {
  const { metric = 'T1', selectedIds = null, selectedIndices = null, referenceTemp = null } = options;
  const eligible = (sessions || []).filter((s) => s?.metrics?.[metric]);
  if (eligible.length === 0) {
    return null;
  }

  const uniquePhantoms = Array.from(new Set(eligible.map((s) => s.phantom).filter(Boolean)));
  const mixedPhantoms = uniquePhantoms.length > 1;
  const phantom = mixedPhantoms ? null : uniquePhantoms[0] || null;
  const refData = !mixedPhantoms ? safeLoadCalibrationRef(phantom, metric) : null;
  const tempKey = referenceTemp != null && referenceTemp !== '' ? String(referenceTemp) : null;
  const activeTemp =
    tempKey && refData?.valuesByTemp?.[tempKey]
      ? tempKey
      : refData?.defaultTemp || null;
  const refMap = activeTemp ? refData?.valuesByTemp?.[activeTemp] || {} : {};

  const vials = [];
  const seen = new Set();
  for (const v of refData?.vials || []) {
    const k = v.toUpperCase();
    if (!seen.has(k) && eligible.some((s) => Number.isFinite(s.metrics[metric].vals[k]))) {
      seen.add(k);
      vials.push(k);
    }
  }
  for (const s of eligible) {
    for (const v of s.metrics[metric].vials || Object.keys(s.metrics[metric].vals)) {
      const k = v.toUpperCase();
      if (!seen.has(k) && Number.isFinite(s.metrics[metric].vals[k])) {
        seen.add(k);
        vials.push(k);
      }
    }
  }

  const isIncluded = (sess, idx) => {
    if (selectedIds instanceof Set) {
      return selectedIds.has(sess.id);
    }
    if (Array.isArray(selectedIds)) {
      return selectedIds.includes(sess.id);
    }
    if (Array.isArray(selectedIndices)) {
      return selectedIndices.includes(idx);
    }
    return true;
  };

  const groupMean = {};
  const groupStd = {};
  for (const v of vials) {
    if (mixedPhantoms) {
      groupMean[v] = null;
      groupStd[v] = null;
      continue;
    }
    const vals = [];
    eligible.forEach((s, idx) => {
      if (!isIncluded(s, idx)) return;
      const val = s.metrics[metric].vals[v];
      if (Number.isFinite(val)) {
        vals.push(val);
      }
    });
    if (vals.length > 0) {
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const variance = vals.length > 1 ? vals.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (vals.length - 1) : 0;
      groupMean[v] = mean;
      groupStd[v] = vals.length > 1 ? Math.sqrt(variance) : 0;
    } else {
      groupMean[v] = null;
      groupStd[v] = null;
    }
  }

  return {
    metric,
    phantom,
    mixedPhantoms,
    phantomsFound: uniquePhantoms,
    referenceTemp: activeTemp,
    vials,
    sessions: eligible.map((s, idx) => ({
      id: s.id,
      index: idx,
      label: s.label,
      phantom: s.phantom,
      dateStr: s.dateStr,
      dateMs: s.dateMs,
      includedInGroupMean: !mixedPhantoms && isIncluded(s, idx),
      vals: s.metrics[metric].vals,
      se: s.metrics[metric].se || {},
    })),
    groupMean,
    groupStd,
    referenceByVial: Object.fromEntries(vials.map((v) => [v, Number.isFinite(refMap[v]) ? refMap[v] : null])),
  };
}

/**
 * Build a longitudinal trend model sorted by real scan dates.
 * Undated sessions are retained for visibility but excluded from drift slope
 * and baseline-to-latest % change so unknown dates never fabricate numerical drift.
 */
export function buildLongitudinalTrend(sessions, options = {}) {
  const { metric = 'T1', referenceTemp = null } = options;
  const eligible = (sessions || []).filter((s) => s?.metrics?.[metric]);
  if (eligible.length === 0) {
    return null;
  }

  const dated = eligible
    .filter((s) => Number.isFinite(s.dateMs))
    .sort((a, b) => a.dateMs - b.dateMs);
  const undated = eligible.filter((s) => !Number.isFinite(s.dateMs));
  const ordered = [
    ...dated.map((s) => ({ ...s, hasRealDate: true, displayDate: s.dateStr })),
    ...undated.map((s, idx) => ({ ...s, hasRealDate: false, displayDate: `Undated #${idx + 1}` })),
  ];

  const comparison = buildSessionComparison(ordered, { metric, referenceTemp });
  const msPerMonth = 30.4375 * 24 * 3600 * 1000;
  const t0 = dated.length ? dated[0].dateMs : null;

  const driftByVial = {};
  for (const vial of comparison.vials) {
    const allPts = [];
    const datedPts = [];
    for (const s of ordered) {
      const y = s.metrics[metric].vals[vial];
      if (!Number.isFinite(y)) continue;
      const pt = {
        dateMs: s.hasRealDate ? s.dateMs : null,
        tMonths: s.hasRealDate && t0 != null ? (s.dateMs - t0) / msPerMonth : null,
        y,
        dateStr: s.displayDate,
        label: s.label,
        hasRealDate: s.hasRealDate,
      };
      allPts.push(pt);
      if (s.hasRealDate) datedPts.push(pt);
    }
    if (allPts.length === 0) continue;

    const mean = allPts.reduce((a, p) => a + p.y, 0) / allPts.length;
    const std =
      allPts.length > 1
        ? Math.sqrt(allPts.reduce((a, p) => a + (p.y - mean) ** 2, 0) / (allPts.length - 1))
        : 0;
    const cvPct = Math.abs(mean) > 1e-12 ? (std / Math.abs(mean)) * 100 : null;

    // Require real calendar dates for baseline, latest, % change, and drift slope.
    const baseline = datedPts.length >= 1 ? datedPts[0].y : null;
    const latest = datedPts.length >= 1 ? datedPts[datedPts.length - 1].y : null;
    const pctChange =
      datedPts.length >= 2 && Math.abs(baseline) > 1e-12 ? ((latest - baseline) / baseline) * 100 : null;

    let slopePerMonth = null;
    if (datedPts.length >= 2) {
      const mt = datedPts.reduce((a, p) => a + p.tMonths, 0) / datedPts.length;
      const my = datedPts.reduce((a, p) => a + p.y, 0) / datedPts.length;
      let sxx = 0;
      let sxy = 0;
      for (const p of datedPts) {
        sxx += (p.tMonths - mt) ** 2;
        sxy += (p.tMonths - mt) * (p.y - my);
      }
      if (sxx > 1e-12) {
        slopePerMonth = sxy / sxx;
      }
    }

    driftByVial[vial] = {
      vial,
      n: allPts.length,
      nDated: datedPts.length,
      mean,
      std,
      cvPct,
      baseline,
      latest,
      pctChange,
      slopePerMonth,
      reference: comparison.referenceByVial[vial],
      points: allPts,
    };
  }

  return {
    metric,
    phantom: comparison.phantom,
    mixedPhantoms: comparison.mixedPhantoms,
    referenceTemp: comparison.referenceTemp,
    nDatedSessions: dated.length,
    nUndatedSessions: undated.length,
    vials: comparison.vials,
    sessions: ordered.map((s, idx) => ({
      id: s.id,
      index: idx,
      label: s.label,
      dateStr: s.displayDate,
      dateMs: s.hasRealDate ? s.dateMs : null,
      hasRealDate: s.hasRealDate,
      vals: s.metrics[metric].vals,
      se: s.metrics[metric].se || {},
    })),
    referenceByVial: comparison.referenceByVial,
    driftByVial,
  };
}
