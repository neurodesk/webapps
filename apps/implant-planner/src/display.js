// Structured HTML report renderer for `#report` (.nd-viewer-report) in Implant Site Planner.
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import {
  CBCT_GREY_VALUE_NOTE,
  CLINICAL_CLEARANCE_NOTE,
  COORDINATE_FRAME_NOTE,
  formatClearanceStatusLabel,
} from "./core/implantPlanner.js";

function formatPoint3(pt) {
  if (!Array.isArray(pt) || pt.length !== 3) return "—";
  return `(${pt[0].toFixed(2)}, ${pt[1].toFixed(2)}, ${pt[2].toFixed(2)})`;
}

function formatStatusLabel(status) {
  switch (status) {
    case "adequate":
      return "Meets reference";
    case "caution":
      return "Below reference";
    case "violation":
      return "Below minimum";
    case "not-marked":
      return "Wall point not marked";
    case "narrow":
      return "Narrow ridge";
    case "insufficient":
      return "Insufficient bone height";
    case "relative-non-hu":
      return "Relative (non-HU)";
    case "planned":
      return "Planned";
    default:
      return status || "Measured";
  }
}

export function renderImplantReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { plan } = run;
  const { summary, tooth, pose, ridge, walls, clearance, greyValues } = plan;

  const clrLabel = summary.clearanceLabel || formatClearanceStatusLabel(summary.clearanceStatus);
  const clrSummary =
    summary.clearanceMm !== null
      ? `3D Wall Clearance ${summary.clearanceMm.toFixed(2)} mm (${clrLabel})`
      : "3D Wall Clearance: Wall point not marked";

  const modeSuffix = clearance?.centerlineMode
    ? ` (canal centerline mode: −${clearance.hazardRadiusMm.toFixed(1)} mm radius)`
    : "";

  const banners = [];
  if (clearance?.status === "violation") {
    banners.push({
      kind: "error",
      text: `${clearance.statusLabel}: 3D distance to marked superior canal wall / sinus floor${modeSuffix} is ${clearance.clearanceMm.toFixed(2)} mm. ${CLINICAL_CLEARANCE_NOTE}`,
    });
  } else if (clearance?.status === "caution") {
    banners.push({
      kind: "warning",
      text: `${clearance.statusLabel}: 3D distance to marked superior canal wall / sinus floor${modeSuffix} is ${clearance.clearanceMm.toFixed(2)} mm (< 2.0 mm Greenstein & Tarnow 2006 reference). ${CLINICAL_CLEARANCE_NOTE}`,
    });
  } else if (clearance?.status === "adequate") {
    banners.push({
      kind: "success",
      text: `${clearance.statusLabel}: 3D distance to marked superior canal wall / sinus floor${modeSuffix} is ${clearance.clearanceMm.toFixed(2)} mm. ${CLINICAL_CLEARANCE_NOTE}`,
    });
  } else {
    banners.push({
      kind: "info",
      text: `No superior canal wall / sinus floor point marked. ${CLINICAL_CLEARANCE_NOTE}`,
    });
  }

  if (ridge?.heightInsufficient) {
    banners.push({
      kind: "error",
      text: `Available bone height along implant axis (${ridge.ridgeHeightMm.toFixed(2)} mm) is less than implant length + subcrestal depth (${ridge.requiredDepthMm.toFixed(2)} mm).`,
    });
  }

  const measureRows = plan.measures.map((m) => ({
    cells: [
      m.label,
      m.group,
      formatOpt(m.value, 2),
      m.unit,
      formatStatusLabel(m.status),
      m.citation || "",
    ],
    flag:
      m.status === "violation" ||
      m.status === "insufficient" ||
      m.status === "< 1.0 mm wall clearance / contact"
        ? "violation"
        : m.status === "caution" || m.status === "1.0–2.0 mm wall clearance"
          ? "caution"
          : undefined,
  }));

  const greyNote = doc.createElement("p");
  greyNote.className = "nd-message info";
  greyNote.textContent = `${CBCT_GREY_VALUE_NOTE} ${COORDINATE_FRAME_NOTE}`;

  const histRows = greyValues.histogram.map((bin) => ({
    cells: [
      bin.label,
      String(bin.count),
      `${(bin.fraction * 100).toFixed(1)}%`,
    ],
  }));

  const landmarkRows = [
    { cells: ["Crest Entry", "Alveolar crest point (scanner RAS mm)", formatPoint3(pose.crestMm)] },
    { cells: ["Implant Platform", `Subcrestal ${pose.subcrestalDepthMm.toFixed(2)} mm`, formatPoint3(pose.platformMm)] },
    { cells: ["Implant Apex", `Length ${pose.lengthMm.toFixed(1)} mm (axis relative to scanner ±Z)`, formatPoint3(pose.apexMm)] },
    {
      cells: [
        "Superior Canal Wall / Sinus Floor",
        clearance
          ? `Closest on ${clearance.closestRegion}${clearance.centerlineMode ? ` · centerline radius −${clearance.hazardRadiusMm.toFixed(1)} mm` : ""}`
          : "Not placed",
        clearance ? formatPoint3(clearance.hazardMm) : "—",
      ],
    },
    {
      cells: [
        "Residual Cortical Walls",
        `Buccal min @ ${walls.minBuccalDepthMm.toFixed(1)} mm · Lingual min @ ${walls.minLingualDepthMm.toFixed(1)} mm`,
        `B ${walls.minBuccalWallMm.toFixed(2)} mm · L ${walls.minLingualWallMm.toFixed(2)} mm`,
      ],
    },
    {
      cells: [
        "Virtual Implant STL",
        "Outward-wound binary STL mesh in scanner RAS mm",
        `${plan.stl.triangleCount} triangles (${plan.stl.stlBytes.byteLength} bytes)`,
      ],
    },
  ];

  renderDentalReport(container, {
    disclaimer: plan.disclaimer,
    lead: `FDI #${tooth.fdi} (${tooth.name}) · Implant ${pose.diameterMm.toFixed(1)} × ${pose.lengthMm.toFixed(1)} mm (taper ${pose.taperRatio.toFixed(2)}) · Ridge W(1/3/5 mm) ${summary.width1Mm.toFixed(1)} / ${summary.width3Mm.toFixed(1)} / ${summary.width5Mm.toFixed(1)} mm · Height ${summary.ridgeHeightMm.toFixed(1)} mm · ${clrSummary}`,
    banners,
    tables: [
      {
        caption: `Alveolar ridge, wall thickness, and 3D wall clearance (${inputName})`,
        headers: ["Measurement", "Group", "Value", "Unit", "Status", "Reference"],
        rows: measureRows,
        numeric: [2],
        headerNumeric: true,
      },
      greyNote,
      {
        caption: `Per-implant relative CBCT grey-value histogram (${greyValues.sampleCount} samples · mean ${greyValues.mean.toFixed(1)} ± ${greyValues.sd.toFixed(1)} · P10/P50/P90: ${formatOpt(greyValues.p10, 0)} / ${formatOpt(greyValues.p50, 0)} / ${formatOpt(greyValues.p90, 0)})`,
        headers: ["CBCT grey-value bin (non-calibrated)", "Samples", "Share"],
        rows: histRows,
        numeric: [1, 2],
        headerNumeric: true,
      },
      {
        caption: "3D scanner RAS coordinates (mm) and virtual implant export summary",
        headers: ["Entity", "Detail", "Value (mm)"],
        rows: landmarkRows,
      },
    ],
    notes:
      "References: Greenstein G & Tarnow D (2006) J Periodontol 77(12):1933–1943 (>= 2.0 mm inferior alveolar nerve clearance reference); Spray JR, Black CG, Morris HF & Ochi S (2000) Ann Periodontol 5(1):119–128 (doi:10.1902/annals.2000.5.1.119, >= 2.0 mm facial/buccal bone wall reference); Tyndall DA et al. (2012) AAOMR Oral Surg Oral Med Oral Pathol Oral Radiol 113(6):817–826 & Benavides E et al. (2012) ICOI Implant Dent 21(2):78–86 (CBCT cross-sectional imaging & non-calibrated grey-value caveats). Vertical reference axis is scanner ±Z (not an occlusal plane); STL export uses scanner RAS mm. Research and educational tool only; not a medical device, surgical guide, or clinical diagnosis.",
  });
}
