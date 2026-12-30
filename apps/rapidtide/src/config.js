// DOM-independent app config, TSV formatters, and SVG diagnostic renderers.
// Kept pure so it can be unit-tested under Node without a browser.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "rapidtide",
  title: automation.title,
  version: packageJson.version,
});

/** Strip .nii.gz / .nii extension to derive BIDS-style output stem. */
export function stemName(fileName) {
  return String(fileName || "rapidtide").replace(/\.nii(\.gz)?$/i, "");
}

/** Build BIDS-style Rapidtide derivative filenames. */
export function outputFileName(stem, desc, suffix = "map.nii.gz") {
  return `${stem}_desc-${desc}_${suffix}`;
}

/** Parse a single-column 1D probe regressor from TSV, CSV, or plain text. */
export function parseRegressorText(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const values = [];
  for (let i = 0; i < lines.length; i += 1) {
    const tokens = lines[i].split(/[\t,; ]+/).filter(Boolean);
    if (!tokens.length) continue;
    if (tokens.length > 1) {
      throw new Error(
        `Probe regressor must contain a single numeric column (found ${tokens.length} columns on line ${i + 1}).`,
      );
    }
    const v = Number(tokens[0]);
    if (Number.isFinite(v)) {
      values.push(v);
    } else if (i === 0) {
      // Allow a single header label on line 0
      continue;
    } else {
      throw new Error(`Non-numeric value "${tokens[0]}" on line ${i + 1} of probe regressor.`);
    }
  }
  if (values.length < 16) {
    throw new Error(`Probe regressor has only ${values.length} numeric samples; expected at least 16.`);
  }
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] < minV) minV = values[i];
    if (values[i] > maxV) maxV = values[i];
  }
  const maxAbs = Math.max(Math.abs(minV), Math.abs(maxV));
  if (!(maxV - minV > 0) || maxV - minV < 1e-12 * maxAbs) {
    throw new Error("Probe regressor is constant (zero variance).");
  }
  return Float64Array.from(values);
}

/** Validate and normalize Rapidtide run options shared by UI and WebMCP automation. */
export function validateRapidtideOptions(raw) {
  const trSec = Number(raw.trSec);
  if (!Number.isFinite(trSec) || trSec <= 0) {
    throw Object.assign(new Error("Enter a positive TR in seconds."), { field: "trSec" });
  }
  const lagMinSec = Number(raw.lagMinSec);
  const lagMaxSec = Number(raw.lagMaxSec);
  if (!Number.isFinite(lagMinSec) || !Number.isFinite(lagMaxSec) || lagMinSec >= lagMaxSec) {
    throw Object.assign(new Error("Lag max must be greater than lag min."), { field: "lagMaxSec" });
  }
  const filterBand = String(raw.filterBand ?? "lfo");
  const lowerPassHz = Number(raw.lowerPassHz ?? 0.01);
  const upperPassHz = Number(raw.upperPassHz ?? 0.15);
  if (filterBand === "arb") {
    if (!Number.isFinite(lowerPassHz) || !Number.isFinite(upperPassHz) || lowerPassHz < 0 || upperPassHz <= 0 || lowerPassHz >= upperPassHz) {
      throw Object.assign(new Error("Custom band requires 0 <= low cutoff < high cutoff."), { field: "upperPassHz" });
    }
  }
  const passes = Math.max(1, Math.min(6, Math.round(Number(raw.passes ?? 3))));
  const despecklePasses = Math.max(0, Math.min(4, Math.round(Number(raw.despecklePasses ?? 2))));
  const spatialSigmaMm = Number(raw.spatialSigmaMm ?? -1);
  if (!Number.isFinite(spatialSigmaMm) || spatialSigmaMm < -1 || spatialSigmaMm > 12) {
    throw Object.assign(new Error("Spatial smoothing sigma must be between -1 (auto) and 12 mm."), { field: "spatialSigmaMm" });
  }
  return {
    filterBand,
    lowerPassHz,
    upperPassHz,
    trSec,
    lagMinSec,
    lagMaxSec,
    passes,
    corrWeighting: String(raw.corrWeighting ?? "phat"),
    peakFitType: String(raw.peakFitType ?? "gauss"),
    refineType: String(raw.refineType ?? "pca"),
    despecklePasses,
    spatialSigmaMm,
    doDenoise: raw.doDenoise !== false,
    externalRegressor: raw.externalRegressor ?? null,
  };
}

/** Format pass-by-pass sLFO regressors as a BIDS-style TSV. */
export function formatRegressorsTsv(timeSec, passRegressors) {
  const cols = ["time_s", ...passRegressors.map((r) => (r.pass === 0 ? "initial_probe" : `pass${r.pass}_refined`))];
  const lines = [cols.join("\t")];
  for (let t = 0; t < timeSec.length; t += 1) {
    const row = [timeSec[t].toFixed(3)];
    for (const r of passRegressors) {
      row.push((r.values[t] ?? 0).toFixed(6));
    }
    lines.push(row.join("\t"));
  }
  return `${lines.join("\n")}\n`;
}

/** Format global lag-time histogram as a TSV. */
export function formatLagHistogramTsv(lagHistogram) {
  const lines = ["lag_center_s\tvoxel_count"];
  for (let i = 0; i < lagHistogram.centers.length; i += 1) {
    lines.push(`${lagHistogram.centers[i].toFixed(4)}\t${lagHistogram.counts[i]}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Format summary & pass convergence metrics as a TSV. */
export function formatSummaryTsv(summary, passHistory) {
  const lines = [
    "section\tmetric\tvalue",
    `run\tdims\t${summary.dims.join("x")}`,
    `run\ttr_s\t${summary.trSec}`,
    `run\tfilter_band\t${summary.filterBand}`,
    `run\tpassband_hz\t${summary.lowerPassHz.toFixed(4)}-${summary.upperPassHz.toFixed(4)}`,
    `run\tcorr_weighting\t${summary.corrWeighting}`,
    `run\tpeak_fit\t${summary.peakFitType}`,
    `run\tpasses\t${summary.passes}`,
    `run\tregressor_source\t${summary.regressorSource}`,
    `run\tbrain_voxels\t${summary.brainVoxels}`,
    `run\tfitted_voxels\t${summary.fittedVoxels}`,
    `run\tfitted_pct\t${summary.fittedPct.toFixed(2)}`,
    `lag\tpeak_lag_s\t${summary.peakLagSec.toFixed(4)}`,
    `lag\tmedian_s\t${summary.lag.median.toFixed(4)}`,
    `lag\tiqr_s\t${summary.lag.iqr.toFixed(4)}`,
    `corr\tmedian_r\t${summary.corr.median.toFixed(4)}`,
    `corr\tiqr_r\t${summary.corr.iqr.toFixed(4)}`,
    `width\tmedian_s\t${summary.width.median.toFixed(4)}`,
    `r2\tmedian\t${summary.r2.median.toFixed(4)}`,
  ];
  if (summary.varianceExplainedPct != null) {
    lines.push(`denoise\tvariance_explained_pct\t${summary.varianceExplainedPct.toFixed(2)}`);
  }
  for (const p of passHistory) {
    lines.push(
      `pass_${p.pass}\tmedian_r\t${p.medianCorr.toFixed(4)}`,
      `pass_${p.pass}\tmedian_lag_s\t${p.medianLagSec.toFixed(4)}`,
      `pass_${p.pass}\trefine_voxels\t${p.refineVoxels}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function escapeXml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Render lag-time histogram as an accessible token-styled SVG string. */
export function renderHistogramSvg(lagHistogram) {
  const { centers, counts, peakLag } = lagHistogram;
  const w = 360;
  const h = 150;
  const padL = 36;
  const padR = 12;
  const padT = 12;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  if (!centers.length) {
    return `<svg class="rapidtide-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Empty lag histogram"></svg>`;
  }

  let maxCount = 1;
  for (let i = 0; i < counts.length; i += 1) {
    if (counts[i] > maxCount) maxCount = counts[i];
  }

  const barW = Math.max(1, plotW / centers.length - 0.6);
  const bars = [];
  for (let i = 0; i < centers.length; i += 1) {
    const bh = (counts[i] / maxCount) * plotH;
    const x = padL + (i / centers.length) * plotW;
    const y = padT + plotH - bh;
    bars.push(
      `<rect class="rapidtide-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}"><title>${centers[i].toFixed(2)} s: ${counts[i]} voxels</title></rect>`,
    );
  }

  const lo = centers[0];
  const hi = centers[centers.length - 1];
  const xOf = (v) => padL + ((v - lo) / (hi - lo || 1)) * plotW;
  const zeroX = xOf(0);
  const peakX = xOf(peakLag);

  return `
<div class="rapidtide-chart-card">
  <p class="rapidtide-chart-title">Hemodynamic lag distribution (peak ${peakLag.toFixed(2)} s)</p>
  <svg width="100%" viewBox="0 0 ${w} ${h}" role="img" aria-label="Lag time histogram">
    <line class="rapidtide-axis" x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" />
    <line class="rapidtide-axis" x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" />
    ${lo < 0 && hi > 0 ? `<line class="rapidtide-line-muted" x1="${zeroX.toFixed(1)}" y1="${padT}" x2="${zeroX.toFixed(1)}" y2="${padT + plotH}" />` : ""}
    ${bars.join("")}
    <line class="rapidtide-line-primary" x1="${peakX.toFixed(1)}" y1="${padT}" x2="${peakX.toFixed(1)}" y2="${padT + plotH}" />
    <text class="rapidtide-label" x="${padL}" y="${h - 8}" text-anchor="start">${lo.toFixed(0)} s</text>
    <text class="rapidtide-label" x="${(padL + plotW / 2).toFixed(1)}" y="${h - 8}" text-anchor="middle">0 s</text>
    <text class="rapidtide-label" x="${padL + plotW}" y="${h - 8}" text-anchor="end">${hi.toFixed(0)} s</text>
    <text class="rapidtide-label" x="${padL - 4}" y="${padT + 8}" text-anchor="end">${maxCount}</text>
    <text class="rapidtide-label" x="${padL - 4}" y="${padT + plotH}" text-anchor="end">0</text>
  </svg>
</div>`.trim();
}

/** Render initial vs final refined sLFO probe regressor timecourse as an SVG string. */
export function renderRegressorSvg(timeSec, passRegressors) {
  const w = 360;
  const h = 150;
  const padL = 34;
  const padR = 12;
  const padT = 12;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const init = passRegressors[0]?.values ?? [];
  const finalReg = passRegressors[passRegressors.length - 1]?.values ?? init;
  if (!timeSec.length || !finalReg.length) return "";

  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < finalReg.length; i += 1) {
    if (init[i] < minV) minV = init[i];
    if (init[i] > maxV) maxV = init[i];
    if (finalReg[i] < minV) minV = finalReg[i];
    if (finalReg[i] > maxV) maxV = finalReg[i];
  }
  const span = maxV > minV ? maxV - minV : 1;
  const tMax = timeSec[timeSec.length - 1] || 1;
  const toPoints = (arr) =>
    Array.from({ length: arr.length }, (_, i) => {
      const x = padL + (timeSec[i] / tMax) * plotW;
      const y = padT + plotH - ((arr[i] - minV) / span) * plotH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");

  const finalLabel = escapeXml(passRegressors[passRegressors.length - 1]?.label ?? "Final");
  return `
<div class="rapidtide-chart-card">
  <p class="rapidtide-chart-title">sLFO probe regressor (dashed: initial, solid: ${finalLabel})</p>
  <svg width="100%" viewBox="0 0 ${w} ${h}" role="img" aria-label="sLFO probe regressor timecourse">
    <line class="rapidtide-axis" x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" />
    <line class="rapidtide-axis" x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" />
    <polyline class="rapidtide-line-muted" points="${toPoints(init)}" />
    <polyline class="rapidtide-line-primary" points="${toPoints(finalReg)}" />
    <text class="rapidtide-label" x="${padL}" y="${h - 8}" text-anchor="start">0 s</text>
    <text class="rapidtide-label" x="${(padL + plotW / 2).toFixed(1)}" y="${h - 8}" text-anchor="middle">${(tMax / 2).toFixed(0)} s</text>
    <text class="rapidtide-label" x="${padL + plotW}" y="${h - 8}" text-anchor="end">${tMax.toFixed(0)} s</text>
    <text class="rapidtide-label" x="${padL - 4}" y="${padT + 8}" text-anchor="end">${maxV.toFixed(1)}</text>
    <text class="rapidtide-label" x="${padL - 4}" y="${padT + plotH}" text-anchor="end">${minV.toFixed(1)}</text>
  </svg>
</div>`.trim();
}

/** Render single-sided power spectrum of the refined sLFO probe regressor. */
export function renderSpectrumSvg(initialSpectrum, finalSpectrum) {
  const w = 360;
  const h = 150;
  const padL = 34;
  const padR = 12;
  const padT = 12;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const { freqs, power } = finalSpectrum;
  if (!freqs.length) return "";
  let maxP = 1e-9;
  for (let i = 0; i < power.length; i += 1) {
    if (power[i] > maxP) maxP = power[i];
    if (initialSpectrum.power[i] > maxP) maxP = initialSpectrum.power[i];
  }
  const fMax = freqs[freqs.length - 1] || 0.25;
  const toPoints = (arr) =>
    Array.from({ length: freqs.length }, (_, i) => {
      const x = padL + (freqs[i] / fMax) * plotW;
      const y = padT + plotH - (arr[i] / maxP) * plotH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");

  return `
<div class="rapidtide-chart-card">
  <p class="rapidtide-chart-title">sLFO power spectrum (0–${fMax.toFixed(2)} Hz)</p>
  <svg width="100%" viewBox="0 0 ${w} ${h}" role="img" aria-label="sLFO regressor power spectrum">
    <line class="rapidtide-axis" x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" />
    <line class="rapidtide-axis" x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" />
    <polyline class="rapidtide-line-muted" points="${toPoints(initialSpectrum.power)}" />
    <polyline class="rapidtide-line-primary" points="${toPoints(power)}" />
    <text class="rapidtide-label" x="${padL}" y="${h - 8}" text-anchor="start">0 Hz</text>
    <text class="rapidtide-label" x="${(padL + plotW / 2).toFixed(1)}" y="${h - 8}" text-anchor="middle">${(fMax / 2).toFixed(2)} Hz</text>
    <text class="rapidtide-label" x="${padL + plotW}" y="${h - 8}" text-anchor="end">${fMax.toFixed(2)} Hz</text>
  </svg>
</div>`.trim();
}
