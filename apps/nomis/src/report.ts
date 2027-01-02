import {
  renderAsymmetryScatter,
  renderDistributionPlot,
  renderTopDeviationsPlot,
} from "./plots.ts";
import type { CnrSource, MeasureZScore, NomisRunResult, SubjectResult } from "./types.ts";

export type ReportTab = "overview" | "outliers" | "asymmetry" | "provenance";

export interface ReportFilterState {
  tab: ReportTab;
  subjectIndex: number;
  atlasGroup: string;
  metricType: string;
  search: string;
  outliersOnly: boolean;
  sortBy: "absZ" | "zAsc" | "zDesc" | "name";
  stale: boolean;
}

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtZ(z: number): string {
  if (!Number.isFinite(z)) return "—";
  return z >= 0 ? `+${z.toFixed(3)}` : z.toFixed(3);
}

function fmtNum(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return "—";
  return v.toFixed(digits);
}

function formatCnrSource(source: CnrSource): string {
  switch (source) {
    case "mgz":
      return "Computed from MGZ";
    case "partial_mgz":
      return "Partial MGZ (missing atlas at mean)";
    case "csv":
      return "Provided CSV";
    case "partial_csv":
      return "Partial CSV (missing atlas at mean)";
    case "normative_mean":
      return "Normative mean";
  }
}

function filterMeasures(measures: MeasureZScore[], state: ReportFilterState): MeasureZScore[] {
  const q = state.search.trim().toLowerCase();
  const applyOutliersOnly = state.tab === "outliers" && state.outliersOnly;
  const filtered = measures.filter((m) => {
    if (state.atlasGroup !== "all" && m.atlasGroup !== state.atlasGroup) return false;
    if (state.metricType !== "all" && m.metricType !== state.metricType) return false;
    if (applyOutliersOnly && !m.isOutlier) return false;
    if (q && !m.displayName.toLowerCase().includes(q) && !m.atlasGroup.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });
  filtered.sort((a, b) => {
    if (state.sortBy === "absZ") return Math.abs(b.zScore) - Math.abs(a.zScore);
    if (state.sortBy === "zAsc") return a.zScore - b.zScore;
    if (state.sortBy === "zDesc") return b.zScore - a.zScore;
    return a.displayName.localeCompare(b.displayName);
  });
  return filtered;
}

function buildControlsMarkup(
  result: NomisRunResult,
  subject: SubjectResult,
  state: ReportFilterState,
  includeTableFilters: boolean,
): string {
  const subjectOptions = result.subjects
    .map(
      (s, i) =>
        `<option value="${i}"${i === state.subjectIndex ? " selected" : ""}>${esc(s.id)} (${s.summary.measureCount} measures, ${s.summary.outlierCount} outliers)</option>`,
    )
    .join("");

  const groups = [...new Set(subject.measures.map((m) => m.atlasGroup))].sort();
  const groupOptions = [
    `<option value="all"${state.atlasGroup === "all" ? " selected" : ""}>All groups (${subject.measures.length})</option>`,
    ...groups.map(
      (g) => `<option value="${esc(g)}"${state.atlasGroup === g ? " selected" : ""}>${esc(g)}</option>`,
    ),
  ].join("");

  const metricOptions = [
    ["all", "All metrics"],
    ["volume", "Volume"],
    ["thickness", "Thickness"],
    ["area", "Surface area"],
    ["pial_area", "Pial area"],
    ["global", "Global"],
  ]
    .map(
      ([v, label]) =>
        `<option value="${v}"${state.metricType === v ? " selected" : ""}>${label}</option>`,
    )
    .join("");

  const sortOptions = [
    ["absZ", "|Z| descending"],
    ["zAsc", "Z ascending (lowest)"],
    ["zDesc", "Z descending (highest)"],
    ["name", "Region name"],
  ]
    .map(
      ([v, label]) =>
        `<option value="${v}"${state.sortBy === v ? " selected" : ""}>${label}</option>`,
    )
    .join("");

  return `${
    result.subjects.length > 1
      ? `<div class="nd-field"><label for="nomisSubjectSelect">Subject</label><select id="nomisSubjectSelect">${subjectOptions}</select></div>`
      : ""
  }${
    includeTableFilters
      ? `<div class="nd-field"><label for="nomisGroupFilter">Atlas group</label><select id="nomisGroupFilter">${groupOptions}</select></div>
         <div class="nd-field"><label for="nomisMetricFilter">Metric</label><select id="nomisMetricFilter">${metricOptions}</select></div>
         <div class="nd-field"><label for="nomisSearch">Filter region</label><input id="nomisSearch" type="search" value="${esc(state.search)}" placeholder="e.g. hippocampus, entorhinal" /></div>
         ${
           state.tab === "outliers"
             ? `<div class="nd-field"><label for="nomisSort">Sort</label><select id="nomisSort">${sortOptions}</select></div>
                <label class="nd-check"><input id="nomisOutliersOnly" type="checkbox"${state.outliersOnly ? " checked" : ""} /> Outliers only (|Z| ≥ ${result.outlierThreshold})</label>`
             : ""
         }`
      : ""
  }`;
}

function renderStaleBanner(state: ReportFilterState): string {
  if (!state.stale) return "";
  return `<p class="nd-message info" id="nomisStaleNotice">Settings changed since the last run. Click Compute Z-scores to update results and downloads.</p>`;
}

function renderSummaryMetrics(result: NomisRunResult, subject: SubjectResult): string {
  const s = subject.summary;
  const cov = subject.covariatesUsed;
  return `<div class="nomis-kpi-grid">
    <div class="nomis-kpi"><span class="nomis-kpi-label">Measures</span><strong class="nomis-kpi-value">${s.measureCount}</strong></div>
    <div class="nomis-kpi"><span class="nomis-kpi-label">Outliers (|Z| ≥ ${result.outlierThreshold})</span><strong class="nomis-kpi-value">${s.outlierCount} (${s.lowOutlierCount}↓ / ${s.highOutlierCount}↑)</strong></div>
    <div class="nomis-kpi"><span class="nomis-kpi-label">Mean Z / Centile</span><strong class="nomis-kpi-value">${fmtZ(s.meanZ)} · ${fmtNum(s.meanCentile, 1)}%</strong></div>
    <div class="nomis-kpi"><span class="nomis-kpi-label">Z range</span><strong class="nomis-kpi-value">${fmtZ(s.minZ)} to ${fmtZ(s.maxZ)}</strong></div>
    <div class="nomis-kpi"><span class="nomis-kpi-label">CNR source</span><strong class="nomis-kpi-value">${esc(formatCnrSource(cov.cnrSource))}</strong></div>
  </div>`;
}

function renderOverviewBody(
  result: NomisRunResult,
  subject: SubjectResult,
  state: ReportFilterState,
): string {
  const filtered = filterMeasures(subject.measures, state);
  const warnings = [...result.warnings, ...subject.warnings];
  const warnHtml = warnings.length
    ? `<p class="nd-message warning">${warnings.map((w) => esc(w)).join(" ")}</p>`
    : "";

  const groupRows = [...new Set(subject.measures.map((m) => m.atlasGroup))]
    .sort()
    .map((group) => {
      const items = subject.measures.filter((m) => m.atlasGroup === group);
      const meanZ = items.reduce((a, b) => a + b.zScore, 0) / items.length;
      const meanCentile = items.reduce((a, b) => a + b.centile, 0) / items.length;
      const outs = items.filter((m) => m.isOutlier).length;
      const peak = items.reduce(
        (best, cur) => (Math.abs(cur.zScore) > Math.abs(best.zScore) ? cur : best),
        items[0],
      );
      return `<tr${outs > 0 ? ' data-flag="outlier"' : ""}>
        <td>${esc(group)}</td>
        <td class="nd-numeric">${items.length}</td>
        <td class="nd-numeric">${outs}</td>
        <td class="nd-numeric">${fmtZ(meanZ)}</td>
        <td class="nd-numeric">${fmtNum(meanCentile, 1)}%</td>
        <td>${esc(peak.displayName)} (${fmtZ(peak.zScore)})</td>
      </tr>`;
    })
    .join("");

  return `<div class="nd-report-stack">
    ${renderStaleBanner(state)}
    ${warnHtml}
    ${renderSummaryMetrics(result, subject)}
    <section>
      <p class="nd-report-lead">Z-score distribution (${filtered.length} measures, ${esc(result.atlas)} atlas, ${esc(result.modelVersion)} model)</p>
      ${renderDistributionPlot(filtered, result.outlierThreshold)}
    </section>
    <section>
      <p class="nd-report-lead">Top 20 regional deviations ranked by |Z|</p>
      ${renderTopDeviationsPlot(filtered, result.outlierThreshold, 20)}
    </section>
    <div class="nd-table-scroll" tabindex="0" role="region" aria-label="Summary by atlas group">
      <table class="nd-data-table nd-wrap-words">
        <caption>Summary by atlas group</caption>
        <thead>
          <tr><th scope="col">Atlas group</th><th scope="col" class="nd-numeric">Measures</th><th scope="col" class="nd-numeric">Outliers</th><th scope="col" class="nd-numeric">Mean Z</th><th scope="col" class="nd-numeric">Mean centile</th><th scope="col">Largest deviation</th></tr>
        </thead>
        <tbody>${groupRows}</tbody>
      </table>
    </div>
  </div>`;
}

function renderOutliersBody(
  result: NomisRunResult,
  subject: SubjectResult,
  state: ReportFilterState,
): string {
  const filtered = filterMeasures(subject.measures, state);
  const rows = filtered
    .map(
      (m) => `<tr${m.isOutlier ? ' data-flag="outlier"' : ""}>
        <td>${esc(m.displayName)}</td>
        <td>${esc(m.atlasGroup)}</td>
        <td class="nd-numeric">${fmtZ(m.zScore)}</td>
        <td class="nd-numeric">${fmtNum(m.centile, 1)}%</td>
        <td class="nd-numeric">${fmtNum(m.rawValue, 3)}</td>
        <td class="nd-numeric">${fmtNum(m.cnrValue, 2)}</td>
      </tr>`,
    )
    .join("");

  return `${renderStaleBanner(state)}
  <p class="nd-report-notes">Showing ${filtered.length} of ${subject.measures.length} measures for ${esc(subject.id)} (bold rows exceed |Z| ≥ ${result.outlierThreshold}).</p>
  <div class="nd-table-scroll" tabindex="0" role="region" aria-label="Normative Z-scores and centiles">
    <table class="nd-data-table nd-wrap-words">
      <caption>Normative Z-scores and centiles</caption>
      <thead>
        <tr><th scope="col">Region</th><th scope="col">Atlas group</th><th scope="col" class="nd-numeric">Z-score</th><th scope="col" class="nd-numeric">Centile</th><th scope="col" class="nd-numeric">Raw value</th><th scope="col" class="nd-numeric">CNR</th></tr>
      </thead>
      <tbody>${rows || '<tr><td colspan="6">No measures match the current filter.</td></tr>'}</tbody>
    </table>
  </div>`;
}

function renderAsymmetryBody(
  result: NomisRunResult,
  subject: SubjectResult,
  state: ReportFilterState,
): string {
  const q = state.search.trim().toLowerCase();
  const rows = subject.asymmetry.filter((r) => {
    if (state.atlasGroup !== "all" && r.atlasGroup !== state.atlasGroup) return false;
    if (state.metricType !== "all" && r.metricType !== state.metricType) return false;
    if (q && !r.structure.toLowerCase().includes(q) && !r.atlasGroup.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });

  const body = rows
    .map(
      (r) => `<tr${Math.abs(r.zDiff) >= result.outlierThreshold ? ' data-flag="outlier"' : ""}>
        <td>${esc(r.structure)}</td>
        <td>${esc(r.atlasGroup)}</td>
        <td class="nd-numeric">${fmtZ(r.lhZ)}</td>
        <td class="nd-numeric">${fmtZ(r.rhZ)}</td>
        <td class="nd-numeric">${fmtZ(r.zDiff)}</td>
        <td class="nd-numeric">${fmtNum(r.rawAsymmetryPct, 2)}%</td>
      </tr>`,
    )
    .join("");

  return `<div class="nd-report-stack">
    ${renderStaleBanner(state)}
    <section>
      <p class="nd-report-lead">Hemisphere normative Z-score comparison (${rows.length} bilateral pairs)</p>
      ${renderAsymmetryScatter(rows, result.outlierThreshold)}
    </section>
    <div class="nd-table-scroll" tabindex="0" role="region" aria-label="Bilateral hemisphere asymmetry">
      <table class="nd-data-table nd-wrap-words">
        <caption>Bilateral asymmetry ranked by |LH Z − RH Z|</caption>
        <thead>
          <tr><th scope="col">Structure</th><th scope="col">Atlas group</th><th scope="col" class="nd-numeric">LH Z</th><th scope="col" class="nd-numeric">RH Z</th><th scope="col" class="nd-numeric">ΔZ (L−R)</th><th scope="col" class="nd-numeric">Raw AI (%)</th></tr>
        </thead>
        <tbody>${body || '<tr><td colspan="6">No paired hemisphere regions found.</td></tr>'}</tbody>
      </table>
    </div>
  </div>`;
}

function renderProvenanceBody(
  result: NomisRunResult,
  subject: SubjectResult,
  state: ReportFilterState,
): string {
  const c = subject.covariatesUsed;
  const rows: Array<[string, string]> = [
    ["Subject ID", subject.id],
    ["Cortical atlas", result.atlas],
    ["Model version", result.modelVersion],
    ["Age (years)", `${fmtNum(c.age, 2)} (${c.ageAdjusted ? "adjusted" : "held at normative mean"})`],
    ["Sex", `${c.sex} (${c.sexAdjusted ? "adjusted" : "reference level F"})`],
    ["eTIV (mm³)", `${fmtNum(c.etiv, 1)} (${c.etivAdjusted ? c.etivSource : "held at normative mean"})`],
    [
      "Surface holes",
      `${fmtNum(c.surfaceHoles, 2)} (ln=${fmtNum(c.logSurfaceHoles, 4)}, ${c.iqAdjusted ? c.surfaceHolesSource : "held at normative mean"})`,
    ],
    ["Voxel size (mm³)", `${fmtNum(c.voxelSize, 4)} (${c.iqAdjusted ? c.voxelSource : "1.0 nominal"})`],
    ["Regional CNR", c.iqAdjusted ? formatCnrSource(c.cnrSource) : "held at normative mean"],
    [
      "Scanner / field",
      c.manufacturer || c.fieldStrength
        ? `${c.manufacturer ?? "—"} · ${c.fieldStrength ? `${c.fieldStrength} T` : "—"} (metadata only; NOMIS v2022 adjusts via CNR, voxel size & surface holes)`
        : "Not provided",
    ],
    ["NOMIS model revision", result.modelRevision],
    ["Z-score formula", "((y − ŷ_noise) − ŷ_main) / √MSE; log10 applied to ventricular volumes"],
  ];

  const warnings = [...result.warnings, ...subject.warnings];
  return `<div class="nd-report-stack">
    ${renderStaleBanner(state)}
    ${warnings.length ? `<p class="nd-message warning">${warnings.map((w) => esc(w)).join(" ")}</p>` : ""}
    <div class="nd-table-scroll" tabindex="0" role="region" aria-label="Covariates and model provenance">
      <table class="nd-data-table nd-wrap-words">
        <caption>Covariates, QC &amp; model provenance</caption>
        <thead><tr><th scope="col">Field</th><th scope="col">Value</th></tr></thead>
        <tbody>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</tbody>
      </table>
    </div>
  </div>`;
}

// Keep the filter controls bar mounted across search/filter edits so typing in
// #nomisSearch or toggling #nomisOutliersOnly never loses keyboard focus.
const mountedState = new WeakMap<
  HTMLElement,
  { result: NomisRunResult; tab: ReportTab; subjectIndex: number }
>();

export function renderNomisReport(
  container: HTMLElement,
  result: NomisRunResult,
  state: ReportFilterState,
  onStateChange: (next: Partial<ReportFilterState>) => void,
): void {
  const subject = result.subjects[state.subjectIndex] ?? result.subjects[0];
  if (!subject) {
    container.innerHTML = `<p class="nd-message warning">No subject results available.</p>`;
    mountedState.delete(container);
    return;
  }

  let controlsHost = container.querySelector<HTMLElement>("[data-nomis-controls]");
  let bodyHost = container.querySelector<HTMLElement>("[data-nomis-body]");
  const prev = mountedState.get(container);
  const needControlsRebuild =
    !controlsHost ||
    !bodyHost ||
    !prev ||
    prev.result !== result ||
    prev.tab !== state.tab ||
    prev.subjectIndex !== state.subjectIndex;

  if (!controlsHost || !bodyHost) {
    container.innerHTML = `<div class="nd-report-controls" data-nomis-controls></div><div data-nomis-body></div>`;
    controlsHost = container.querySelector<HTMLElement>("[data-nomis-controls]")!;
    bodyHost = container.querySelector<HTMLElement>("[data-nomis-body]")!;
  }

  if (needControlsRebuild) {
    const includeFilters = state.tab !== "provenance";
    const markup = buildControlsMarkup(result, subject, state, includeFilters);
    controlsHost.innerHTML = markup;
    controlsHost.hidden = markup.trim().length === 0;
    mountedState.set(container, { result, tab: state.tab, subjectIndex: state.subjectIndex });

    const subjectEl = controlsHost.querySelector<HTMLSelectElement>("#nomisSubjectSelect");
    subjectEl?.addEventListener("change", () => {
      onStateChange({ subjectIndex: Number(subjectEl.value), atlasGroup: "all" });
    });
    const groupEl = controlsHost.querySelector<HTMLSelectElement>("#nomisGroupFilter");
    groupEl?.addEventListener("change", () => {
      onStateChange({ atlasGroup: groupEl.value });
    });
    const metricEl = controlsHost.querySelector<HTMLSelectElement>("#nomisMetricFilter");
    metricEl?.addEventListener("change", () => {
      onStateChange({ metricType: metricEl.value });
    });
    const searchEl = controlsHost.querySelector<HTMLInputElement>("#nomisSearch");
    searchEl?.addEventListener("input", () => {
      onStateChange({ search: searchEl.value });
    });
    const sortEl = controlsHost.querySelector<HTMLSelectElement>("#nomisSort");
    sortEl?.addEventListener("change", () => {
      onStateChange({ sortBy: sortEl.value as ReportFilterState["sortBy"] });
    });
    const outEl = controlsHost.querySelector<HTMLInputElement>("#nomisOutliersOnly");
    outEl?.addEventListener("change", () => {
      onStateChange({ outliersOnly: outEl.checked });
    });
  }

  if (state.tab === "overview") {
    bodyHost.innerHTML = renderOverviewBody(result, subject, state);
  } else if (state.tab === "outliers") {
    bodyHost.innerHTML = renderOutliersBody(result, subject, state);
  } else if (state.tab === "asymmetry") {
    bodyHost.innerHTML = renderAsymmetryBody(result, subject, state);
  } else {
    bodyHost.innerHTML = renderProvenanceBody(result, subject, state);
  }
}
