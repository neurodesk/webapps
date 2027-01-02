// Structured HTML report renderer for `#report` (.nd-viewer-report).
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import { JOINT_SPACE_KEYS } from "./config.js";

export function formatNormStatus(status, distanceMm) {
  if (distanceMm !== undefined && !Number.isFinite(distanceMm)) {
    return "Not detected";
  }
  switch (status) {
    case "within-1sd":
      return "Within ±1 SD";
    case "within-2sd":
      return "Within ±2 SD";
    case "above-2sd":
      return "Above +2 SD";
    case "below-2sd":
      return "Below −2 SD";
    case "unavailable":
      return "Bite undocumented";
    default:
      return "Not detected";
  }
}

function sideSummaryText(sideRes) {
  const tag = sideRes.side === "right" ? "Right" : "Left";
  const ajs = formatOpt(sideRes.spaces.ajs.distanceMm);
  const sjs = formatOpt(sideRes.spaces.sjs.distanceMm);
  const pjs = formatOpt(sideRes.spaces.pjs.distanceMm);
  const pct = Number.isFinite(sideRes.pullinger.linearRatioPct)
    ? `${sideRes.pullinger.linearRatioPct >= 0 ? "+" : ""}${sideRes.pullinger.linearRatioPct.toFixed(1)}%`
    : "—";
  const logR = formatOpt(sideRes.pullinger.logRatio, 3);
  return `${tag}: AJS ${ajs} · SJS ${sjs} · PJS ${pjs} mm · Pullinger ${pct} (ln ${logR})`;
}

export function renderTmjReport(container, analysis, inputName) {
  const doc = container.ownerDocument;
  const leadParts = [];
  if (analysis.right) leadParts.push(sideSummaryText(analysis.right));
  if (analysis.left) leadParts.push(sideSummaryText(analysis.left));

  const tables = [];

  // Pullinger & Hollender (1986) concentricity summary table
  const pullingerRows = [];
  for (const sideRes of [analysis.right, analysis.left]) {
    if (!sideRes) continue;
    const p = sideRes.pullinger;
    const pctStr = Number.isFinite(p.linearRatioPct)
      ? `${p.linearRatioPct >= 0 ? "+" : ""}${p.linearRatioPct.toFixed(1)}%`
      : "—";
    pullingerRows.push({
      cells: [
        sideRes.side === "right" ? "Right TMJ" : "Left TMJ",
        formatOpt(sideRes.spaces.ajs.distanceMm),
        formatOpt(sideRes.spaces.pjs.distanceMm),
        pctStr,
        formatOpt(p.logRatio, 3),
        p.bandLabel,
      ],
      flag: p.category === "anterior" || p.category === "posterior" ? "outlier" : undefined,
    });
  }
  tables.push({
    caption: `Pullinger & Hollender (1986) Condylar Concentricity (${inputName})`,
    headers: [
      "Side",
      "AJS (mm)",
      "PJS (mm)",
      "Linear Ratio ((PJS−AJS)/(PJS+AJS))",
      "Exploratory symmetric log ratio (ln(PJS/AJS))",
      "Pullinger & Hollender (1986) Reference Band",
    ],
    rows: pullingerRows,
    numeric: [1, 2, 3, 4],
    wrapWords: true,
    headerNumeric: true,
  });

  // Per-side Ikeda & Kawamura (2009, 2011) joint space & condylar dimension tables
  for (const sideRes of [analysis.right, analysis.left]) {
    if (!sideRes) continue;
    const label = sideRes.side === "right" ? "Right TMJ" : "Left TMJ";
    const spaceRows = JOINT_SPACE_KEYS.map((key) => {
      const sp = sideRes.spaces[key];
      const zStr = Number.isFinite(sp.zScore)
        ? `${sp.zScore >= 0 ? "+" : ""}${sp.zScore.toFixed(2)}`
        : "—";
      return {
        cells: [
          sp.label,
          sp.plane,
          formatOpt(sp.distanceMm),
          `${sp.normMeanMm.toFixed(1)} ± ${sp.normSdMm.toFixed(1)}`,
          zStr,
          formatNormStatus(sp.status, sp.distanceMm),
          sp.source === "manual"
            ? "Manual pair"
            : sp.source === "zenith-tangent"
              ? "SF tangent"
              : sp.source === "zenith-vertical"
                ? "SF vertical"
                : "Ray cast",
          sp.citation,
        ],
        flag:
          sp.status === "above-2sd" || sp.status === "below-2sd" ? "outlier" : undefined,
      };
    });

    spaceRows.push(
      {
        cells: [
          "Condylar Mediolateral Width",
          "Oblique Coronal",
          formatOpt(sideRes.condyle.mediolateralWidthMm),
          "—",
          "—",
          "Measured",
          "Ray cast",
          "Ikeda, Kawamura & Ikeda (2011)",
        ],
      },
      {
        cells: [
          "Condylar Anteroposterior Depth",
          "Oblique Sagittal",
          formatOpt(sideRes.condyle.anteroposteriorDepthMm),
          "—",
          "—",
          "Measured",
          "Ray cast",
          "Ikeda & Kawamura (2009)",
        ],
      },
    );

    tables.push({
      caption: `${label} — Ikeda & Kawamura (2009) / Ikeda, Kawamura & Ikeda (2011) Joint Spaces & Condylar Dimensions (center [${sideRes.centerMm.map((v) => v.toFixed(1)).join(", ")}] mm, angle ${sideRes.horizontalAngleDeg.toFixed(1)}°)`,
      headers: [
        "Measurement",
        "Plane",
        "Value (mm)",
        "Lit. Ref. Mean ± SD (mm)",
        "Z-score",
        "Ref. Position",
        "Method",
        "Citation",
      ],
      rows: spaceRows,
      numeric: [2, 3, 4],
      wrapWords: true,
      headerNumeric: true,
    });
  }

  // Bilateral Right-Left Asymmetry table
  if (analysis.asymmetry) {
    const asymRows = analysis.asymmetry.rows.map((item) => {
      const dec = item.unit === "%" ? 1 : 2;
      const dStr = Number.isFinite(item.signedDiff)
        ? `${item.signedDiff >= 0 ? "+" : ""}${item.signedDiff.toFixed(dec)}`
        : "—";
      return {
        cells: [
          item.label,
          item.unit,
          formatOpt(item.rightValue, dec),
          formatOpt(item.leftValue, dec),
          dStr,
          formatOpt(item.absDiff, dec),
          formatOpt(item.asymmetryPct, 1, "%"),
        ],
      };
    });

    tables.push({
      caption: "Bilateral Right–Left Joint Space Asymmetry",
      headers: [
        "Measurement",
        "Unit",
        "Right",
        "Left",
        "Right − Left",
        "|Right − Left|",
        "Rel. Asymmetry",
      ],
      rows: asymRows,
      numeric: [2, 3, 4, 5, 6],
      wrapWords: true,
      headerNumeric: true,
    });
  }

  const sections = [];
  if (analysis.warnings.length > 0) {
    const warnNote = doc.createElement("p");
    warnNote.className = "nd-message warning";
    warnNote.textContent = `Notes: ${analysis.warnings.join(" · ")}`;
    sections.push(warnNote);
  }

  renderDentalReport(container, {
    disclaimer: analysis.disclaimer,
    lead: leadParts.join("  |  "),
    banners: [{ text: `${analysis.normCaveat} ${analysis.pullingerNote}`, kind: "info" }],
    tables,
    sections,
    notes:
      "Automated condyle-center refinement and superior-fossa-zenith (SF) ray/tangent measurements are a CBCT approximation of the Ikeda & Kawamura (2009, Am J Orthod Dentofacial Orthop 135:495–501) and Ikeda, Kawamura & Ikeda (2011, J Prosthodont 20:432–438) manual tangent methodology; literature means represent adolescent/young-adult CBCT optimal-position reference samples and are not diagnostic cutoffs. Pullinger & Hollender (1986, Oral Surg Oral Med Oral Pathol 1986;62(6):719–727) concentricity bands (−12% to +12% concentric, > +12% anterior, < −12% posterior) are reference bands only (note that Ikeda's optimal-position means AJS 1.3 / PJS 2.1 mm correspond to Pullinger +23.5%, outside Pullinger's ±12% band because the two frameworks use different reference cohorts and definitions); ln(PJS/AJS) is an exploratory symmetric log ratio. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
