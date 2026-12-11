// Structured HTML report renderer for `#report` (.nd-viewer-report) in Implant Site Planner.
import { CBCT_GREY_VALUE_NOTE, CLINICAL_CLEARANCE_NOTE } from "./core/implantPlanner.js";

function formatPoint3(pt) {
  if (!Array.isArray(pt) || pt.length !== 3) return "—";
  return `(${pt[0].toFixed(2)}, ${pt[1].toFixed(2)}, ${pt[2].toFixed(2)})`;
}

function formatStatusLabel(status) {
  switch (status) {
    case "adequate":
      return "Adequate";
    case "caution":
      return "Caution";
    case "violation":
      return "Violation";
    case "not-marked":
      return "Hazard not marked";
    case "narrow":
      return "Narrow ridge";
    case "insufficient":
      return "Insufficient height";
    case "relative-non-hu":
      return "Relative (non-HU)";
    case "planned":
      return "Planned";
    default:
      return status || "Measured";
  }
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

export function renderImplantReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { plan } = run;
  const { summary, tooth, pose, walls, clearance, greyValues } = plan;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = plan.disclaimer;

  const clrSummary =
    summary.clearanceMm !== null
      ? `3D Clearance ${summary.clearanceMm.toFixed(2)} mm (${formatStatusLabel(summary.clearanceStatus)})`
      : "3D Clearance: Hazard not marked";

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `FDI #${tooth.fdi} (${tooth.name}) · Implant ${pose.diameterMm.toFixed(1)} × ${pose.lengthMm.toFixed(1)} mm (taper ${pose.taperRatio.toFixed(2)}) · Ridge W(1/3/5 mm) ${summary.width1Mm.toFixed(1)} / ${summary.width3Mm.toFixed(1)} / ${summary.width5Mm.toFixed(1)} mm · ${clrSummary}`;

  const safetyBanner = doc.createElement("p");
  if (clearance?.status === "violation") {
    safetyBanner.className = "nd-message error";
    safetyBanner.textContent = `Safety margin violation (< 1.0 mm): 3D clearance is ${clearance.clearanceMm.toFixed(2)} mm. ${CLINICAL_CLEARANCE_NOTE}`;
  } else if (clearance?.status === "caution") {
    safetyBanner.className = "nd-message warning";
    safetyBanner.textContent = `Safety margin caution (1.0–2.0 mm): 3D clearance is ${clearance.clearanceMm.toFixed(2)} mm (< 2.0 mm reference). ${CLINICAL_CLEARANCE_NOTE}`;
  } else if (clearance?.status === "adequate") {
    safetyBanner.className = "nd-message success";
    safetyBanner.textContent = `Safety margin adequate (≥ 2.0 mm): 3D clearance is ${clearance.clearanceMm.toFixed(2)} mm. ${CLINICAL_CLEARANCE_NOTE}`;
  } else {
    safetyBanner.className = "nd-message info";
    safetyBanner.textContent = `No mandibular canal or maxillary sinus hazard landmark marked. ${CLINICAL_CLEARANCE_NOTE}`;
  }

  const measureRows = plan.measures.map((m) => ({
    cells: [
      m.label,
      m.group,
      Number.isFinite(m.value) ? m.value.toFixed(2) : "—",
      m.unit,
      formatStatusLabel(m.status),
      m.citation || "",
    ],
    flag: m.status === "violation" || m.status === "caution" ? m.status : undefined,
  }));

  const measuresTable = makeTable(
    doc,
    `Alveolar ridge, wall thickness, and 3D clearance (${inputName})`,
    ["Measurement", "Group", "Value", "Unit", "Status", "Citation"],
    measureRows,
    { numeric: [2] },
  );

  const greyNote = doc.createElement("p");
  greyNote.className = "nd-message info";
  greyNote.textContent = CBCT_GREY_VALUE_NOTE;

  const histRows = greyValues.histogram.map((bin) => ({
    cells: [
      bin.label,
      String(bin.count),
      `${(bin.fraction * 100).toFixed(1)}%`,
    ],
  }));

  const histTable = makeTable(
    doc,
    `Per-implant relative CBCT grey-value histogram (${greyValues.sampleCount} samples · mean ${greyValues.mean.toFixed(1)} ± ${greyValues.sd.toFixed(1)} · P10/P50/P90: ${greyValues.p10?.toFixed(0) ?? "—"} / ${greyValues.p50?.toFixed(0) ?? "—"} / ${greyValues.p90?.toFixed(0) ?? "—"})`,
    ["CBCT grey-value bin (non-calibrated)", "Samples", "Share"],
    histRows,
    { numeric: [1, 2] },
  );

  const landmarkRows = [
    { cells: ["Crest Entry", "Alveolar crest point", formatPoint3(pose.crestMm)] },
    { cells: ["Implant Platform", `Subcrestal ${pose.subcrestalDepthMm.toFixed(2)} mm`, formatPoint3(pose.platformMm)] },
    { cells: ["Implant Apex", `Length ${pose.lengthMm.toFixed(1)} mm`, formatPoint3(pose.apexMm)] },
    {
      cells: [
        "Canal / Sinus Hazard",
        clearance ? `Closest on ${clearance.closestRegion}` : "Not placed",
        clearance ? formatPoint3(clearance.hazardMm) : "—",
      ],
    },
    {
      cells: [
        "Residual Walls",
        `Buccal min @ ${walls.minBuccalDepthMm.toFixed(1)} mm · Lingual min @ ${walls.minLingualDepthMm.toFixed(1)} mm`,
        `B ${walls.minBuccalWallMm.toFixed(2)} mm · L ${walls.minLingualWallMm.toFixed(2)} mm`,
      ],
    },
    {
      cells: [
        "Virtual Implant STL",
        "Watertight binary STL mesh (patient-space mm)",
        `${plan.stl.triangleCount} triangles (${plan.stl.stlBytes.byteLength} bytes)`,
      ],
    },
  ];

  const landmarksTable = makeTable(
    doc,
    "3D patient-space coordinates and virtual implant export summary",
    ["Entity", "Detail", "Value (mm)"],
    landmarkRows,
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Citations: Tyndall DA et al. (2012) AAOMR position statement on CBCT in dental implantology, Oral Surg Oral Med Oral Pathol Oral Radiol 113(6):817–826; Benavides E et al. (2012) ICOI consensus report on CBCT in implant dentistry, Implant Dent 21(2):78–86; Greenstein G & Tarnow D (2006) J Periodontol 77(12):1933–1943. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(warning, lead, safetyBanner, measuresTable, greyNote, histTable, landmarksTable, notes);
  container.replaceChildren(stack);
}
