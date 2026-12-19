// @neurodesk/fnirs-explorer: browser & Node quantitative fNIRS analysis engine.
// Pipeline: SNIRF HDF5 parse -> Optical Density -> SCI QC -> TDDR -> Wavelength-matched SCR
//           -> Modified Beer-Lambert Law (Prahl/OMLC) -> Butterworth Bandpass -> Event-Locked HRF.

import { defaultSosPadlen, designButterworthSos, sosFiltFilt } from "@neurodesk/eeg-explorer/filter";
import { parseSnirf } from "./snirf.js";
import { computeOpticalDensity } from "./optical.js";
import { computeScalpCouplingIndex } from "./qc.js";
import { applyTddr } from "./tddr.js";
import { applyShortChannelRegression } from "./scr.js";
import { applyBeerLambertLaw } from "./mbll.js";
import { computeHrfByCondition, roundHalfToEven } from "./hrf.js";
import { projectMontage2D } from "./montage.js";

export {
  parseSnirf,
  computeOpticalDensity,
  computeScalpCouplingIndex,
  applyTddr,
  applyShortChannelRegression,
  applyBeerLambertLaw,
  computeHrfByCondition,
  roundHalfToEven,
  projectMontage2D,
};

export const DEFAULT_FNIRS_OPTIONS = {
  lengthUnit: "auto",
  applyTddr: true,
  applyShortChannel: true,
  requireGoodShortChannels: true,
  shortChannelMaxMm: 15,
  sciThreshold: 0.7,
  ppf: 6.0,
  highpassHz: 0.01,
  lowpassHz: 0.2,
  filterOrder: 4,
  epochStartSec: -2,
  epochEndSec: 15,
  baselineStartSec: -2,
  taskWindowStartSec: 3,
  taskWindowEndSec: 10,
  selectedCondition: "auto",
};

function medianFinite(values) {
  const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const mid = finite.length >> 1;
  return finite.length % 2 === 1 ? finite[mid] : 0.5 * (finite[mid - 1] + finite[mid]);
}

function csvNum(value) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) return "";
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvText(value) {
  if (value == null) return "";
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildMetricsCsv(result) {
  const header = [
    "channel",
    "source",
    "detector",
    "type",
    "distance_mm",
    "wl1_nm",
    "wl2_nm",
    "raw_cv_pct",
    "sci",
    "qc_status",
    "qc_reason",
    "short_regressor",
    "condition",
    "task_mean_hbo_uM",
    "task_mean_hbr_uM",
    "task_mean_hbt_uM",
    "peak_hbo_uM",
    "peak_time_s",
    "t_stat_hbo",
  ];
  const lines = [header.join(",")];
  const condName = result.activeCondition ?? "";
  const condData = condName ? result.hrf?.resultsByCondition?.[condName] : null;

  for (let i = 0; i < result.channels.length; i += 1) {
    const ch = result.channels[i];
    const hrfCh = condData?.channels?.[i] ?? null;
    lines.push(
      [
        csvText(ch.id),
        csvText(ch.sourceLabel),
        csvText(ch.detectorLabel),
        csvText(ch.isShort ? "short" : "long"),
        csvNum(ch.distanceMm.toFixed(3)),
        csvNum(ch.wavelengthsNm[0].toFixed(1)),
        csvNum(ch.wavelengthsNm[1].toFixed(1)),
        csvNum(Number.isFinite(ch.rawCvPct) ? ch.rawCvPct.toFixed(3) : ""),
        csvNum(Number.isFinite(ch.sci) ? ch.sci.toFixed(6) : ""),
        csvText(ch.qcStatus),
        csvText(ch.qcReason),
        csvText(ch.shortChannelUsed ?? ""),
        csvText(condName),
        csvNum(hrfCh?.taskMeanHbo != null ? hrfCh.taskMeanHbo.toFixed(6) : ""),
        csvNum(hrfCh?.taskMeanHbr != null ? hrfCh.taskMeanHbr.toFixed(6) : ""),
        csvNum(hrfCh?.taskMeanHbt != null ? hrfCh.taskMeanHbt.toFixed(6) : ""),
        csvNum(hrfCh?.peakHbo != null ? hrfCh.peakHbo.toFixed(6) : ""),
        csvNum(hrfCh?.peakTimeSec != null ? hrfCh.peakTimeSec.toFixed(4) : ""),
        csvNum(hrfCh?.tStatHbo != null ? hrfCh.tStatHbo.toFixed(4) : ""),
      ].join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

export function buildHrfCurvesCsv(result) {
  if (!result.hrf || !result.hrf.conditions.length) return null;
  const header = [
    "condition",
    "time_s",
    "grand_hbo_uM",
    "grand_hbo_sem_uM",
    "grand_hbr_uM",
    "grand_hbr_sem_uM",
    "grand_hbt_uM",
    "grand_hbt_sem_uM",
    "top_channel",
    "top_hbo_uM",
    "top_hbr_uM",
    "top_hbt_uM",
  ];
  const lines = [header.join(",")];
  for (const cond of result.hrf.conditions) {
    const cRes = result.hrf.resultsByCondition[cond];
    if (!cRes || cRes.nTrials === 0) continue;
    const ga = cRes.grandAverage;
    const topCh = findTopChannel(cRes);
    for (let i = 0; i < cRes.timesRelSec.length; i += 1) {
      lines.push(
        [
          csvText(cond),
          csvNum(cRes.timesRelSec[i].toFixed(6)),
          csvNum(ga ? ga.meanHbo[i].toFixed(6) : ""),
          csvNum(ga?.semHbo ? ga.semHbo[i].toFixed(6) : ""),
          csvNum(ga ? ga.meanHbr[i].toFixed(6) : ""),
          csvNum(ga?.semHbr ? ga.semHbr[i].toFixed(6) : ""),
          csvNum(ga ? ga.meanHbt[i].toFixed(6) : ""),
          csvNum(ga?.semHbt ? ga.semHbt[i].toFixed(6) : ""),
          csvText(topCh ? topCh.id : ""),
          csvNum(topCh?.meanHbo ? topCh.meanHbo[i].toFixed(6) : ""),
          csvNum(topCh?.meanHbr ? topCh.meanHbr[i].toFixed(6) : ""),
          csvNum(topCh?.meanHbt ? topCh.meanHbt[i].toFixed(6) : ""),
        ].join(",")
      );
    }
  }
  return lines.length > 1 ? `${lines.join("\n")}\n` : null;
}

export function buildEventsCsv(events) {
  if (!events || events.length === 0) return null;
  const lines = ["condition,onset_s,duration_s,amplitude"];
  for (const ev of events) {
    lines.push(
      [
        csvText(ev.condition),
        csvNum(ev.onsetSec.toFixed(6)),
        csvNum(ev.durationSec.toFixed(6)),
        csvNum(ev.amplitude.toFixed(6)),
      ].join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

export function findTopChannel(condData) {
  if (!condData || !condData.channels) return null;
  let best = null;
  let bestVal = -Infinity;
  for (const ch of condData.channels) {
    if (ch.isShort || ch.qc !== "good" || ch.taskMeanHbo == null) continue;
    if (ch.taskMeanHbo > bestVal) {
      bestVal = ch.taskMeanHbo;
      best = ch;
    }
  }
  return best;
}

function validateBandpassParameters({ highpassHz, lowpassHz, filterOrder, sfreq, nSamples }) {
  if (!Number.isInteger(filterOrder) || filterOrder < 1 || filterOrder > 6) {
    throw new Error(`Filter order must be an integer between 1 and 6 (got ${filterOrder}).`);
  }
  if (!Number.isFinite(highpassHz) || highpassHz < 0) {
    throw new Error(`Invalid highpassHz (${highpassHz}).`);
  }
  if (!Number.isFinite(lowpassHz) || lowpassHz < 0) {
    throw new Error(`Invalid lowpassHz (${lowpassHz}).`);
  }
  const nyquist = sfreq / 2;
  if (highpassHz > 0 && highpassHz >= nyquist) {
    throw new Error(`High-pass cutoff (${highpassHz} Hz) must be below Nyquist (${nyquist.toFixed(3)} Hz).`);
  }
  if (lowpassHz > 0 && lowpassHz >= nyquist) {
    throw new Error(`Low-pass cutoff (${lowpassHz} Hz) must be below Nyquist (${nyquist.toFixed(3)} Hz).`);
  }
  if (highpassHz > 0 && lowpassHz > 0 && highpassHz >= lowpassHz) {
    throw new Error(`High-pass cutoff (${highpassHz} Hz) must be below low-pass cutoff (${lowpassHz} Hz).`);
  }
  if (highpassHz === 0 && lowpassHz === 0) return { sos: null, padlen: 0 };
  const sos = designButterworthSos({ order: filterOrder, highpassHz, lowpassHz, fs: sfreq });
  const padlen = defaultSosPadlen(sos);
  if (nSamples <= padlen) {
    throw new Error(
      `Recording (${nSamples} samples) is too short for order-${filterOrder} Butterworth sosfiltfilt (requires > ${padlen} samples).`
    );
  }
  return { sos, padlen };
}

export async function analyzeFnirs(inputBytes, rawOptions = {}, onProgress = null) {
  const options = { ...DEFAULT_FNIRS_OPTIONS, ...rawOptions };
  const progress = (pct, msg) => {
    if (typeof onProgress === "function") onProgress(pct, msg);
  };

  progress(0.05, "Parsing SNIRF HDF5 container");
  const snirf = await parseSnirf(inputBytes, { lengthUnit: options.lengthUnit });
  const warnings = [...snirf.warnings];

  progress(0.18, "Computing optical density");
  const { sos: bandpassSos } = validateBandpassParameters({
    highpassHz: options.highpassHz,
    lowpassHz: options.lowpassHz,
    filterOrder: options.filterOrder,
    sfreq: snirf.sfreq,
    nSamples: snirf.nSamples,
  });
  const odRes = computeOpticalDensity(snirf.pairs);
  warnings.push(...odRes.warnings);

  progress(0.32, "Evaluating Scalp Coupling Index (SCI)");
  const qcRes = computeScalpCouplingIndex(odRes.odPairs, odRes.channelFinite, odRes.channelZero, snirf.sfreq, {
    sciThreshold: options.sciThreshold,
    channelFlat: odRes.channelFlat,
  });
  warnings.push(...qcRes.warnings);

  progress(0.46, options.applyTddr ? "Applying TDDR motion artifact repair" : "Skipping TDDR");
  const odAfterTddr = options.applyTddr
    ? applyTddr(odRes.odPairs, odRes.channelZero, snirf.sfreq)
    : odRes.odPairs.map((p) => [Float64Array.from(p[0]), Float64Array.from(p[1])]);

  let tddrMaxDeltaOd = 0;
  if (options.applyTddr) {
    for (let p = 0; p < odRes.odPairs.length; p += 1) {
      for (let w = 0; w < 2; w += 1) {
        const a = odRes.odPairs[p][w];
        const b = odAfterTddr[p][w];
        for (let t = 0; t < a.length; t += 1) {
          const d = Math.abs(b[t] - a[t]);
          if (d > tddrMaxDeltaOd) tddrMaxDeltaOd = d;
        }
      }
    }
  }

  let isShort = snirf.pairs.map((p) => p.distanceMm < options.shortChannelMaxMm);
  let shortChannelUsed = new Array(snirf.pairs.length).fill(null);
  let scrApplied = false;
  let odForMbll = odAfterTddr;

  if (snirf.geometryTrusted && options.applyShortChannel) {
    progress(0.58, "Running wavelength-matched short-channel regression");
    const scrRes = applyShortChannelRegression(odAfterTddr, snirf.pairs, qcRes.qcStatus, odRes.channelZero, {
      shortChannelMaxMm: options.shortChannelMaxMm,
      requireGoodShortChannels: options.requireGoodShortChannels,
    });
    odForMbll = scrRes.odPairs;
    isShort = scrRes.isShort;
    shortChannelUsed = scrRes.shortChannelUsed;
    scrApplied = scrRes.scrApplied;
    warnings.push(...scrRes.warnings);
  } else if (!snirf.geometryTrusted) {
    isShort = snirf.pairs.map(() => false);
  }

  let mbllAvailable = snirf.geometryTrusted;
  let haemoRaw = null;
  let haemoFiltered = null;
  let bandpassApplied = false;

  if (mbllAvailable) {
    progress(0.7, "Applying Modified Beer-Lambert Law");
    haemoRaw = applyBeerLambertLaw(odForMbll, snirf.pairs, odRes.channelZero, { ppf: options.ppf });

    progress(0.8, "Bandpass filtering hemoglobin time series");
    if (bandpassSos) {
      bandpassApplied = true;
      const filtArr = (arr) =>
        arr.map((sig, idx) => {
          if (odRes.channelZero[idx]) return new Float64Array(sig.length);
          const y = sosFiltFilt(bandpassSos, sig);
          for (let i = 0; i < y.length; i += 1) {
            if (!Number.isFinite(y[i])) {
              throw new Error(`Hemodynamic bandpass filter produced non-finite output on channel ${snirf.pairs[idx].id}.`);
            }
          }
          return y;
        });
      haemoFiltered = {
        hbo: filtArr(haemoRaw.hbo),
        hbr: filtArr(haemoRaw.hbr),
        hbt: filtArr(haemoRaw.hbt),
      };
    } else {
      haemoFiltered = haemoRaw;
    }
  }

  let hrf = null;
  let activeCondition = null;
  if (mbllAvailable && snirf.events.length > 0 && haemoFiltered) {
    progress(0.88, "Computing event-locked HRF block averages");
    hrf = computeHrfByCondition({
      hbo: haemoFiltered.hbo,
      hbr: haemoFiltered.hbr,
      hbt: haemoFiltered.hbt,
      pairs: snirf.pairs,
      isShort,
      qcStatus: qcRes.qcStatus,
      events: snirf.events,
      timeSec: snirf.timeSec,
      sfreq: snirf.sfreq,
      epochStartSec: options.epochStartSec,
      epochEndSec: options.epochEndSec,
      baselineStartSec: options.baselineStartSec,
      taskWindowStartSec: options.taskWindowStartSec,
      taskWindowEndSec: options.taskWindowEndSec,
    });
    warnings.push(...hrf.warnings);
    if (hrf.conditions.length > 0) {
      if (options.selectedCondition !== "auto" && hrf.conditions.includes(options.selectedCondition)) {
        activeCondition = options.selectedCondition;
      } else {
        // Default to first non-Control condition with kept trials, else first condition with kept trials
        const withTrials = hrf.conditions.filter((c) => hrf.resultsByCondition[c].nTrials > 0);
        const preferred = withTrials.find((c) => !/^(control|rest|baseline)$/i.test(c));
        activeCondition = preferred ?? withTrials[0] ?? hrf.conditions[0];
        if (options.selectedCondition !== "auto") {
          warnings.push(`Requested condition was not found in this recording; defaulted to '${activeCondition}'.`);
        }
      }
    }
  } else if (mbllAvailable && snirf.events.length === 0) {
    warnings.push("No stimulus events found in SNIRF file; event-locked HRF averaging skipped.");
  }

  const goodPairs = qcRes.qcStatus.filter((s) => s === "good").length;
  const uncheckedPairs = qcRes.qcStatus.filter((s) => s === "unchecked").length;
  const shortPairCount = isShort.filter(Boolean).length;
  const longPairCount = snirf.pairs.length - shortPairCount;
  const goodLongCount = snirf.pairs.filter((_, i) => !isShort[i] && qcRes.qcStatus[i] === "good").length;
  if (goodLongCount === 0 && longPairCount > 0) {
    warnings.push(
      qcRes.sciComputable
        ? "All long-separation channels failed QC; cortical grand-average HRF is unavailable."
        : "SCI could not be computed; cortical grand-average HRF requires SCI-verified channels and is unavailable."
    );
  }

  progress(0.95, "Projecting 2D optode montage");
  const montage = projectMontage2D({
    sources: snirf.sources,
    detectors: snirf.detectors,
    pairs: snirf.pairs,
    landmarks: snirf.landmarks,
    is3D: snirf.is3D,
  });

  const channels = snirf.pairs.map((p, i) => ({
    id: p.id,
    sourceIndex: p.sourceIndex,
    detectorIndex: p.detectorIndex,
    sourceLabel: p.sourceLabel,
    detectorLabel: p.detectorLabel,
    distanceMm: p.distanceMm,
    wavelengthsNm: p.wavelengthsNm,
    isShort: isShort[i],
    rawCvPct: odRes.rawCvPct[i],
    sci: qcRes.sciValues[i],
    qcStatus: qcRes.qcStatus[i],
    qcReason: qcRes.qcReasons[i],
    shortChannelUsed: shortChannelUsed[i],
  }));

  const activeCondData = activeCondition ? hrf?.resultsByCondition?.[activeCondition] : null;
  const topChannel = findTopChannel(activeCondData);

  const summary = {
    formatVersion: snirf.formatVersion,
    nirsBlock: snirf.nirsBlock,
    dataBlock: snirf.dataBlock,
    nSamples: snirf.nSamples,
    sfreq: snirf.sfreq,
    durationSec: snirf.durationSec,
    lengthUnit: snirf.lengthUnit,
    geometryTrusted: snirf.geometryTrusted,
    is3D: snirf.is3D,
    mbllAvailable,
    hrfAvailable: Boolean(hrf && activeCondData && activeCondData.nTrials > 0),
    wavelengthsNm: snirf.wavelengthsNm,
    totalPairs: snirf.pairs.length,
    shortPairs: shortPairCount,
    longPairs: longPairCount,
    goodPairs,
    uncheckedPairs,
    goodLongPairs: goodLongCount,
    medianSci: medianFinite(Array.from(qcRes.sciValues)),
    tddrApplied: options.applyTddr,
    tddrMaxDeltaOd,
    scrApplied,
    bandpassApplied,
    nEvents: snirf.events.length,
    conditions: hrf?.conditions ?? [],
    activeCondition,
    activeTrials: activeCondData?.nTrials ?? 0,
    grandTaskMeanHbo: activeCondData?.grandAverage?.taskMeanHbo ?? null,
    grandTaskMeanHbr: activeCondData?.grandAverage?.taskMeanHbr ?? null,
    topChannelId: topChannel?.id ?? null,
    topChannelTaskMeanHbo: topChannel?.taskMeanHbo ?? null,
    topChannelTaskMeanHbr: topChannel?.taskMeanHbr ?? null,
    topChannelPeakHbo: topChannel?.peakHbo ?? null,
    topChannelTStat: topChannel?.tStatHbo ?? null,
  };

  progress(1, "Analysis complete");

  return {
    options,
    summary,
    channels,
    montage,
    events: snirf.events,
    timeSec: snirf.timeSec,
    odRaw: odRes.odPairs,
    odAfterTddr,
    odAfterScr: odForMbll,
    haemoRaw,
    haemo: haemoFiltered,
    hrf,
    activeCondition,
    warnings,
  };
}
