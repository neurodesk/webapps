// Radiograph overlay builders and structured HTML report renderer for Bone Level.
import { angle3PointsDeg, dist2d, projectPointOnLine } from "@neurodesk/dental-core/geometry2d";
import { isCalibrated, pxToMm } from "@neurodesk/dental-core/calibration";
import { LANDMARK_SPECS, MIN_ROOT_LENGTH_PX } from "./config.js";

const SITE_COLOR = {
  mesial: "#22c55e",
  distal: "#38bdf8",
};
const LOSS_COLOR = "#f59e0b";
const DEFECT_COLOR = "#e879f9";
const ACTIVE_COLOR = "#facc15";

function isValidPoint(pt) {
  return Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));
}

/** Build draggable landmark descriptors for createRadiographViewer. */
export function buildViewerLandmarks(landmarks, activeId) {
  const out = [];
  for (const spec of LANDMARK_SPECS) {
    const pt = landmarks?.[spec.id];
    if (!isValidPoint(pt)) continue;
    const isDefect = spec.role === "defect";
    const baseColor = isDefect ? DEFECT_COLOR : SITE_COLOR[spec.surface];
    out.push({
      id: spec.id,
      x: pt.x,
      y: pt.y,
      label: spec.shortLabel,
      color: spec.id === activeId ? ACTIVE_COLOR : baseColor,
    });
  }
  return out;
}

/** Build vector overlays for mesial and distal CEJ-Apex axes, crest projections, and defect angles. */
export function buildViewerOverlays(landmarks, analysis, calibration) {
  const overlays = [];
  const cal = analysis?.calibration ?? calibration;
  const calibrated = isCalibrated(cal);

  for (const siteConfig of [
    { key: "mesial", prefix: "M", cejId: "M_CEJ", crestId: "M_CREST", apexId: "M_APEX", defectId: "M_DEFECT" },
    { key: "distal", prefix: "D", cejId: "D_CEJ", crestId: "D_CREST", apexId: "D_APEX", defectId: "D_DEFECT" },
  ]) {
    const cej = landmarks?.[siteConfig.cejId];
    const crest = landmarks?.[siteConfig.crestId];
    const apex = landmarks?.[siteConfig.apexId];
    const defect = landmarks?.[siteConfig.defectId];
    const color = SITE_COLOR[siteConfig.key];

    if (isValidPoint(cej) && isValidPoint(apex)) {
      overlays.push({
        type: "segment",
        a: cej,
        b: apex,
        color,
        width: 2,
      });

      const rootLen = dist2d(cej, apex);
      if (rootLen >= MIN_ROOT_LENGTH_PX && isValidPoint(crest)) {
        const siteResult = analysis?.sites?.[siteConfig.key] ?? null;
        const proj = projectPointOnLine(crest, cej, apex);
        if (proj) {
          const foot = proj.foot;
          // Perpendicular projection line from crest landmark to root axis.
          if (proj.distance > 0.75) {
            overlays.push({
              type: "segment",
              a: crest,
              b: foot,
              color: LOSS_COLOR,
              width: 1.5,
              dash: [4, 3],
            });
          }

          const pct =
            siteResult && siteResult.status === "complete"
              ? siteResult.scheiPercent
              : (100 * Math.max(0, Math.min(rootLen, proj.alongPx))) / rootLen;
          const distText = calibrated
            ? `${pxToMm(proj.alongPx, cal).toFixed(1)} mm`
            : `${proj.alongPx.toFixed(0)} px`;

          overlays.push({
            type: "segment",
            a: cej,
            b: foot,
            color: LOSS_COLOR,
            width: 3,
            label: `${siteConfig.prefix} ${pct.toFixed(1)}% · ${distText}`,
          });
        }
      }
    }

    if (isValidPoint(defect) && isValidPoint(cej) && isValidPoint(crest)) {
      const angle = angle3PointsDeg(cej, defect, crest);
      overlays.push({
        type: "segment",
        a: defect,
        b: cej,
        color: DEFECT_COLOR,
        width: 1.5,
        dash: [3, 3],
      });
      overlays.push({
        type: "segment",
        a: defect,
        b: crest,
        color: DEFECT_COLOR,
        width: 1.5,
        dash: [3, 3],
        label: angle !== null ? `${siteConfig.prefix} defect ${angle.toFixed(1)}°` : undefined,
      });
    }
  }

  return overlays;
}

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const label of header) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = doc.createElement("tbody");
  for (const { cells, flag } of rows) {
    const tr = doc.createElement("tr");
    if (flag) tr.dataset.flag = flag;
    cells.forEach((text, index) => {
      const td = doc.createElement("td");
      if (numeric.includes(index)) td.className = "nd-numeric";
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  wrapper.append(table);
  return wrapper;
}

function fmtPt(pt) {
  if (!isValidPoint(pt)) return "—";
  return `(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`;
}

function fmtDist(px, mm, calibrated) {
  if (!Number.isFinite(px)) return "—";
  if (calibrated && Number.isFinite(mm)) {
    return `${mm.toFixed(2)} mm (${px.toFixed(1)} px)`;
  }
  return `${px.toFixed(1)} px (uncalibrated)`;
}

/** Populate `#report` with structured Bone Level measurement tables and reference categories. */
export function renderBoneLevelReport(container, analysis, inputName) {
  const doc = container.ownerDocument;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = analysis.disclaimer;

  const { tooth, summary, calibration, settings } = analysis;
  const calibrated = isCalibrated(calibration);
  const toothHeader = `Tooth ${tooth.active} (${tooth.notation.toUpperCase()} · FDI ${tooth.fdi} · Univ ${tooth.universal} · Palmer ${tooth.palmer} · ${tooth.name})`;

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  const mesialSite = analysis.sites.mesial;
  const distalSite = analysis.sites.distal;
  const mesialTxt =
    mesialSite?.status === "complete"
      ? `Mesial ${mesialSite.scheiPercent.toFixed(1)}%${calibrated ? ` (${mesialSite.cejToCrestMm.toFixed(2)} mm)` : ""}`
      : "Mesial incomplete";
  const distalTxt =
    distalSite?.status === "complete"
      ? `Distal ${distalSite.scheiPercent.toFixed(1)}%${calibrated ? ` (${distalSite.cejToCrestMm.toFixed(2)} mm)` : ""}`
      : "Distal incomplete";
  lead.textContent = `${toothHeader}: ${mesialTxt} · ${distalTxt} · Worst site ${summary.worstSiteLabel} (${summary.rblBand.band})`;

  const siteRows = [];
  for (const key of ["mesial", "distal"]) {
    const s = analysis.sites[key];
    if (!s) continue;
    if (s.status !== "complete") {
      siteRows.push({
        flag: "incomplete",
        cells: [
          s.label,
          "Incomplete",
          "—",
          "—",
          "—",
          "—",
          s.reason || "Missing required landmarks",
          "—",
        ],
      });
      continue;
    }
    siteRows.push({
      flag: summary.worstSite === key ? "worst" : undefined,
      cells: [
        s.label,
        `${s.scheiPercent.toFixed(1)}%`,
        fmtDist(s.projectedCejToCrestPx, s.cejToCrestMm, calibrated),
        fmtDist(s.directCejToCrestPx, s.directCejToCrestMm, calibrated),
        fmtDist(s.rootLengthPx, s.rootLengthMm, calibrated),
        s.angularDefect?.angleDeg !== null && s.angularDefect?.angleDeg !== undefined
          ? `${s.angularDefect.angleDeg.toFixed(1)}°`
          : "—",
        s.rblBand.referenceCategory,
        s.rblAgeRatio ? `${s.rblAgeRatio.ratio.toFixed(2)} (${s.rblAgeRatio.band})` : "Omitted",
      ],
    });
  }
  siteRows.push({
    flag: "summary",
    cells: [
      `Tooth summary (worst: ${summary.worstSiteLabel})`,
      `${summary.maxScheiPercent.toFixed(1)}%`,
      fmtDist(summary.maxCejToCrestPx, summary.maxCejToCrestMm, calibrated),
      fmtDist(summary.maxDirectCejToCrestPx, summary.maxDirectCejToCrestMm, calibrated),
      "—",
      "—",
      summary.rblBand.referenceCategory,
      summary.rblAgeRatio ? `${summary.rblAgeRatio.ratio.toFixed(2)} (${summary.rblAgeRatio.band})` : "Omitted",
    ],
  });

  const siteTable = makeTable(
    doc,
    `Interproximal alveolar bone level (${inputName})`,
    [
      "Site",
      "Schei RBL (%)",
      "Projected CEJ–crest (root axis)",
      "Direct CEJ–crest (Euclidean)",
      "Root length",
      "Defect angle",
      "2018 World Workshop RBL reference category",
      "%RBL / age",
    ],
    siteRows,
    { numeric: [1, 2, 3, 4, 5, 7] },
  );

  const geomRows = [];
  for (const key of ["mesial", "distal"]) {
    const s = analysis.sites[key];
    if (!s) continue;
    if (s.status !== "complete") {
      geomRows.push({
        cells: [
          s.label,
          fmtPt(s.landmarks?.cej),
          fmtPt(s.landmarks?.crest),
          fmtPt(s.landmarks?.apex),
          "—",
          "—",
          s.landmarks?.defect ? fmtPt(s.landmarks.defect) : "Not marked",
        ],
      });
      continue;
    }
    geomRows.push({
      cells: [
        s.label,
        fmtPt(s.landmarks.cej),
        fmtPt(s.landmarks.crest),
        fmtPt(s.landmarks.apex),
        fmtPt(s.crestFoot),
        fmtDist(s.perpendicularOffsetPx, s.perpendicularOffsetMm, calibrated),
        s.angularDefect
          ? `${fmtPt(s.angularDefect.point)} · depth ${fmtDist(s.angularDefect.intrabonyDepthPx, s.angularDefect.intrabonyDepthMm, calibrated)}`
          : "Not marked",
      ],
    });
  }

  const geomTable = makeTable(
    doc,
    "Landmark coordinates & root-axis projection geometry",
    ["Site", "CEJ (px)", "Crest (px)", "Apex (px)", "Projected foot (px)", "Perp. offset", "Angular defect base"],
    geomRows,
    { numeric: [5] },
  );

  const provRows = [
    {
      cells: [
        "Spatial calibration",
        calibrated
          ? `${calibration.pixelsPerMm.toFixed(3)} px/mm (${calibration.kind})`
          : "Uncalibrated (px only; millimetres not fabricated)",
        calibration.note || "—",
      ],
    },
    {
      cells: [
        "Physiologic CEJ–crest allowance",
        `${settings.physiologicAllowanceMm.toFixed(2)} mm`,
        settings.physiologicAllowanceMm > 0
          ? calibrated
            ? "Subtracted from projected CEJ–crest numerator only (full CEJ–apex denominator)"
            : "Requires calibration; raw Schei % reported"
          : "0 mm (raw Schei CEJ-to-crest ratio)",
      ],
    },
    {
      cells: [
        "Patient age (%RBL / age)",
        settings.patientAgeYears > 0 ? `${settings.patientAgeYears} years` : "Omitted (0)",
        summary.rblAgeRatio ? summary.rblAgeRatio.referenceCategory : "Enter age > 0 to compute %RBL / age",
      ],
    },
    {
      cells: [
        "Tooth notation",
        `${tooth.active} (${tooth.notation.toUpperCase()})`,
        `Canonical FDI ${tooth.fdi} · Universal ${tooth.universal} · Palmer ${tooth.palmer}`,
      ],
    },
  ];
  if (analysis.warnings.length > 0) {
    provRows.push({
      flag: "warning",
      cells: ["Warnings", `${analysis.warnings.length} notice(s)`, analysis.warnings.join(" ")],
    });
  }

  const provTable = makeTable(
    doc,
    "Calibration & method provenance",
    ["Parameter", "Value", "Detail"],
    provRows,
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "2018 World Workshop radiographic bone-loss bands and %RBL/age ratios are reported strictly as published reference categories (Tonetti et al. 2018), not clinical diagnoses. Root-length projection follows Schei et al. (1959).";

  stack.append(warning, lead, siteTable, geomTable, provTable, notes);
  container.replaceChildren(stack);
}
