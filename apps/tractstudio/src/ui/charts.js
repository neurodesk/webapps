// Token-styled inline SVG charts for quantitative feedback (length distribution & along-tract profiles).
// Uses CSS custom properties (`var(--nd-*)`) so charts automatically adapt to light & dark themes.

function esc(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Render an Original vs Refined length histogram as compact responsive SVG. */
export function renderLengthHistogramSvg(origBins, refinedBins = null) {
  if (!origBins || origBins.length === 0) {
    return '<p class="nd-hint">No streamlines to plot.</p>';
  }
  const w = 260;
  const h = 92;
  const padL = 26;
  const padR = 8;
  const padT = 8;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const maxCount = Math.max(
    1,
    ...origBins.map((b) => b.count),
    ...(refinedBins ? refinedBins.map((b) => b.count) : [0]),
  );
  const barW = plotW / origBins.length;
  const bars = [];
  for (let i = 0; i < origBins.length; i += 1) {
    const x = padL + i * barW;
    const hOrig = (origBins[i].count / maxCount) * plotH;
    bars.push(
      `<rect x="${x.toFixed(1)}" y="${(padT + plotH - hOrig).toFixed(1)}" width="${Math.max(1, barW - 1.5).toFixed(1)}" height="${hOrig.toFixed(1)}" fill="var(--nd-color-border-light)" opacity="0.7" />`,
    );
    if (refinedBins && refinedBins[i]) {
      const hRef = (refinedBins[i].count / maxCount) * plotH;
      bars.push(
        `<rect x="${x.toFixed(1)}" y="${(padT + plotH - hRef).toFixed(1)}" width="${Math.max(1, barW - 1.5).toFixed(1)}" height="${hRef.toFixed(1)}" fill="var(--nd-color-primary)" opacity="0.88" />`,
      );
    }
  }

  const minMm = origBins[0].startMm.toFixed(0);
  const maxMm = origBins[origBins.length - 1].endMm.toFixed(0);
  return `<svg class="ts-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Streamline length histogram">
    <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="var(--nd-color-border)" />
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="var(--nd-color-border)" />
    ${bars.join("")}
    <text x="${padL}" y="${h - 4}" fill="var(--nd-color-text-muted)" font-size="9">${esc(minMm)} mm</text>
    <text x="${w - padR}" y="${h - 4}" text-anchor="end" fill="var(--nd-color-text-muted)" font-size="9">${esc(maxMm)} mm</text>
    <text x="${padL - 4}" y="${padT + 8}" text-anchor="end" fill="var(--nd-color-text-muted)" font-size="9">${maxCount}</text>
  </svg>`;
}

/** Render an along-tract scalar profile (Original dashed grey vs Refined solid primary + SD band). */
export function renderAlongTractProfileSvg(origProfile, refinedProfile = null, label = "Scalar") {
  if (!origProfile || origProfile.length < 2) {
    return '<p class="nd-hint">Load a scalar MRI map to plot along-tract profiles.</p>';
  }
  const w = 260;
  const h = 104;
  const padL = 34;
  const padR = 8;
  const padT = 10;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  let yMin = Infinity;
  let yMax = -Infinity;
  const scan = (prof) => {
    if (!prof) return;
    for (const p of prof) {
      if (!Number.isFinite(p.mean)) continue;
      const sd = Number.isFinite(p.sd) ? p.sd : 0;
      if (p.mean - sd < yMin) yMin = p.mean - sd;
      if (p.mean + sd > yMax) yMax = p.mean + sd;
    }
  };
  scan(origProfile);
  scan(refinedProfile);
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    return '<p class="nd-hint">All sampled positions fell outside the MRI volume.</p>';
  }
  if (Math.abs(yMax - yMin) < 1e-6) {
    yMin -= 0.1;
    yMax += 0.1;
  }

  const xOf = (frac) => padL + frac * plotW;
  const yOf = (val) => padT + (1 - (val - yMin) / (yMax - yMin)) * plotH;

  const linePath = (prof) => {
    const pts = [];
    for (const p of prof) {
      if (!Number.isFinite(p.mean)) continue;
      pts.push(`${pts.length ? "L" : "M"}${xOf(p.positionFraction).toFixed(1)},${yOf(p.mean).toFixed(1)}`);
    }
    return pts.join(" ");
  };

  const bandPath = (prof) => {
    const upper = [];
    const lower = [];
    for (const p of prof) {
      if (!Number.isFinite(p.mean)) continue;
      const sd = Number.isFinite(p.sd) ? p.sd : 0;
      const x = xOf(p.positionFraction).toFixed(1);
      upper.push(`${x},${yOf(p.mean + sd).toFixed(1)}`);
      lower.unshift(`${x},${yOf(p.mean - sd).toFixed(1)}`);
    }
    if (upper.length < 2) return "";
    return `M${upper.join(" L")} L${lower.join(" L")} Z`;
  };

  const activeProf = refinedProfile ?? origProfile;
  const band = bandPath(activeProf);
  const origLine = linePath(origProfile);
  const refLine = refinedProfile ? linePath(refinedProfile) : "";

  return `<svg class="ts-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Along-tract ${esc(label)} profile">
    <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="var(--nd-color-border)" />
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="var(--nd-color-border)" />
    ${band ? `<path d="${band}" fill="var(--nd-color-primary)" opacity="0.18" />` : ""}
    ${origLine ? `<path d="${origLine}" fill="none" stroke="var(--nd-color-text-muted)" stroke-width="1.4" stroke-dasharray="3 2" />` : ""}
    ${refLine ? `<path d="${refLine}" fill="none" stroke="var(--nd-color-primary)" stroke-width="1.8" />` : ""}
    <text x="${padL - 4}" y="${padT + 8}" text-anchor="end" fill="var(--nd-color-text-muted)" font-size="8.5">${yMax.toFixed(2)}</text>
    <text x="${padL - 4}" y="${padT + plotH}" text-anchor="end" fill="var(--nd-color-text-muted)" font-size="8.5">${yMin.toFixed(2)}</text>
    <text x="${padL}" y="${h - 4}" fill="var(--nd-color-text-muted)" font-size="8.5">0%</text>
    <text x="${padL + plotW * 0.5}" y="${h - 4}" text-anchor="middle" fill="var(--nd-color-text-muted)" font-size="8.5">${esc(label)}</text>
    <text x="${w - padR}" y="${h - 4}" text-anchor="end" fill="var(--nd-color-text-muted)" font-size="8.5">100%</text>
  </svg>`;
}

/** Clear derived scalar-profile and QC panels when a new tractogram replaces the current one. */
export function clearDerivedTractPanels({
  scalarSummary = null,
  profileChartHost = null,
  qcSummary = null,
} = {}) {
  if (scalarSummary) {
    scalarSummary.hidden = true;
    scalarSummary.textContent = "";
  }
  if (profileChartHost) {
    profileChartHost.innerHTML = "";
  }
  if (qcSummary) {
    qcSummary.textContent = "";
  }
}
