// Viewer pin/caliper overlay builders and structured HTML report renderer for Dental Age.
import { formatTooth } from "@neurodesk/dental-core";
import { renderDentalReport } from "@neurodesk/dental-core/report";
import { APP, LATERALITY, TOOTH_SPECS } from "./config.js";
import { DEMIRJIAN_CRITERIA } from "./core/dentalAge.js";

/**
 * Parse a viewer landmark ID (`{fdi}_{part}`) such as `33_CROWN`, `33_APEX`, `33_A1`, `33_A2`.
 */
export function parsePinId(pinId) {
  const match = /^(3[1-7])_(CROWN|APEX|A1|A2)$/.exec(String(pinId || ""));
  if (!match) return null;
  return { fdi: match[1], part: match[2] };
}

/**
 * Build interactive viewer landmarks (pins) for teeth 31–37.
 * Each tooth displays its crown tip, apex center, and (when open) two open-apex edge pins.
 */
export function buildViewerLandmarks(teeth, { activeFdi = null, tokens = {} } = {}) {
  const primaryColor = tokens.primary || "#22c55e";
  const accentColor = tokens.accent || "#38bdf8";
  const warningColor = tokens.warning || "#f59e0b";
  const out = [];

  for (const spec of TOOTH_SPECS) {
    const t = teeth?.[spec.fdi];
    if (!t) continue;
    const isActiveTooth = spec.fdi === activeFdi;
    const axisColor = isActiveTooth ? warningColor : primaryColor;
    const apexColor = isActiveTooth ? warningColor : accentColor;

    if (t.crownTip && Number.isFinite(t.crownTip.x) && Number.isFinite(t.crownTip.y)) {
      out.push({
        id: `${spec.fdi}_CROWN`,
        x: t.crownTip.x,
        y: t.crownTip.y,
        label: `${spec.fdi} (${t.stage})`,
        color: axisColor,
      });
    }
    if (t.apexCenter && Number.isFinite(t.apexCenter.x) && Number.isFinite(t.apexCenter.y)) {
      out.push({
        id: `${spec.fdi}_APEX`,
        x: t.apexCenter.x,
        y: t.apexCenter.y,
        label: "",
        color: axisColor,
      });
    }
    if (!t.closed && t.apexLeft && Number.isFinite(t.apexLeft.x) && Number.isFinite(t.apexLeft.y)) {
      out.push({
        id: `${spec.fdi}_A1`,
        x: t.apexLeft.x,
        y: t.apexLeft.y,
        label: "",
        color: apexColor,
      });
    }
    if (!t.closed && t.apexRight && Number.isFinite(t.apexRight.x) && Number.isFinite(t.apexRight.y)) {
      out.push({
        id: `${spec.fdi}_A2`,
        x: t.apexRight.x,
        y: t.apexRight.y,
        label: "",
        color: apexColor,
      });
    }
  }
  return out;
}

/**
 * Build geometric vector overlays:
 * - Radiological midline & laterality badges (Patient Right = Image Left; Patient Left = Image Right)
 * - Crown-to-apex length bars (L_i) for every tooth 31–37
 * - Open-apex width bars (A_i) and compact measurement labels on open apices
 * - Summary badge when an estimate run is present
 */
export function buildViewerOverlays(
  teeth,
  { width = 0, height = 0, activeFdi = null, estimate = null, tokens = {} } = {},
) {
  const overlays = [];
  const primaryColor = tokens.primary || "#22c55e";
  const accentColor = tokens.accent || "#38bdf8";
  const warningColor = tokens.warning || "#f59e0b";
  const mutedColor = tokens.muted || "#94a3b8";

  if (width > 0 && height > 0) {
    overlays.push({
      type: "segment",
      a: { x: width * 0.5, y: 12 },
      b: { x: width * 0.5, y: height - 12 },
      color: mutedColor,
      width: 1,
      dash: [5, 5],
    });
    overlays.push({
      type: "label",
      point: { x: 10, y: 20 },
      text: LATERALITY.R.label,
      color: mutedColor,
    });
    overlays.push({
      type: "label",
      point: { x: Math.max(width * 0.5 + 10, width - 190), y: 20 },
      text: LATERALITY.L.label,
      color: primaryColor,
    });
  }

  for (const spec of TOOTH_SPECS) {
    const t = teeth?.[spec.fdi];
    if (!t) continue;
    const isActiveTooth = spec.fdi === activeFdi;
    const lineColor = isActiveTooth ? warningColor : primaryColor;
    const openColor = isActiveTooth ? warningColor : accentColor;

    if (t.crownTip && t.apexCenter) {
      overlays.push({
        type: "segment",
        a: t.crownTip,
        b: t.apexCenter,
        color: lineColor,
        width: isActiveTooth ? 2.5 : 1.75,
      });
    }

    if (!t.closed && t.apexLeft && t.apexRight) {
      overlays.push({
        type: "segment",
        a: t.apexLeft,
        b: t.apexRight,
        color: openColor,
        width: isActiveTooth ? 3 : 2.25,
      });
      if (t.apexCenter) {
        overlays.push({
          type: "label",
          point: { x: t.apexCenter.x - 14, y: t.apexCenter.y + 18 },
          text: `A:${t.openApexPx.toFixed(0)}`,
          color: openColor,
        });
      }
    } else if (t.closed && t.apexCenter) {
      overlays.push({
        type: "label",
        point: { x: t.apexCenter.x - 10, y: t.apexCenter.y + 18 },
        text: "closed",
        color: mutedColor,
      });
    }
  }

  if (estimate && height > 0) {
    const wStr = estimate.willems.atMaturityCeiling
      ? `${estimate.willems.ageYears.toFixed(2)} y (saturated)`
      : `${estimate.willems.ageYears.toFixed(2)} y`;
    const cStr = `${estimate.cameriere.ageYears.toFixed(2)} y`;
    overlays.push({
      type: "label",
      point: { x: 10, y: Math.max(40, height - 14) },
      text: `Willems ${wStr} · Cameriere ${cStr} (N0=${estimate.cameriere.variables.N0})`,
      color: primaryColor,
    });
  }

  return overlays;
}

function fmtSigned(value, decimals = 2, suffix = " y") {
  if (!Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(decimals)}${suffix}`;
}

/** Populate `#report` with structured Willems, Cameriere, Mincer, and Demirjian tables. */
export function renderDentalAgeReport(container, run, inputName) {
  const { estimate } = run;
  const { willems, cameriere, mincer, residuals, perTooth, warnings } = estimate;

  const wLead = willems.atMaturityCeiling
    ? `${willems.ageYears.toFixed(2)} y (saturated)`
    : `${willems.ageYears.toFixed(2)} y`;
  const cLead = cameriere.atMaturityCeiling
    ? `${cameriere.ageYears.toFixed(2)} y (N0=7 saturation)`
    : `${cameriere.ageYears.toFixed(2)} y`;
  const chronoLead =
    residuals.chronologicalAgeYears !== null
      ? `Chronological ${residuals.chronologicalAgeYears.toFixed(2)} y`
      : null;

  const summaryRows = [
    {
      cells: [
        "Willems (2001)",
        willems.atMaturityCeiling ? `${willems.ageYears.toFixed(2)} y (saturated)` : `${willems.ageYears.toFixed(2)} y`,
        fmtSigned(residuals.willemsMinusChronologicalYears),
        willems.atMaturityCeiling
          ? `Saturated score sum (${willems.maturityCeilingYears.toFixed(2)} y, all 7 teeth Stage H; chronological age unresolved beyond dental maturity)`
          : willems.outOfTableCount > 0
            ? `${willems.outOfTableCount} tooth/teeth below minimum table stage (scored 0.00 y)`
            : "Sum of 7 sex-specific direct age scores (Belgian reference)",
      ],
      flag: willems.atMaturityCeiling || willems.outOfTableCount > 0 ? "warning" : undefined,
    },
    {
      cells: [
        "Cameriere (2006)",
        `${cameriere.ageYears.toFixed(2)} y`,
        fmtSigned(residuals.cameriereMinusChronologicalYears),
        `g=${cameriere.variables.g}, N0=${cameriere.variables.N0}, s=${cameriere.variables.s.toFixed(4)}, x5=${cameriere.variables.x5.toFixed(4)} (dimensionless, scale-invariant)`,
      ],
      flag: cameriere.atMaturityCeiling ? "warning" : undefined,
    },
  ];

  if (mincer.evaluated) {
    const sdStr = mincer.sdYears !== null ? ` ± ${mincer.sdYears.toFixed(2)} y` : " (SD not reported)";
    const probStr =
      mincer.probAtLeast18Pct !== null
        ? `P(age >= 18) ≈ ${mincer.probAtLeast18Pct.toFixed(1)}%`
        : "P(age >= 18) omitted (no SD)";
    summaryRows.push({
      cells: [
        `Mincer (1993) 3rd molar (${mincer.jaw}, Stage ${mincer.stage})`,
        `${mincer.meanYears.toFixed(1)} y${sdStr}`,
        "—",
        `${probStr} · ${mincer.approximationLabel}`,
      ],
      flag: mincer.isTerminalStageH ? "warning" : undefined,
    });
  }

  const toothRows = perTooth.map((t) => ({
    cells: [
      `${t.fdi} (${formatTooth(Number(t.fdi), "universal")} / ${formatTooth(Number(t.fdi), "palmer")})`,
      t.shortName,
      t.stage,
      `${t.willemsContributionYears.toFixed(2)}${t.willemsOutOfTable ? "*" : ""}`,
      t.lengthPx.toFixed(1),
      t.closed ? "0.0" : t.openApexPx.toFixed(1),
      t.xi.toFixed(4),
      t.closed ? "Closed" : "Open",
    ],
    flag: t.willemsOutOfTable ? "warning" : undefined,
  }));

  const stageRows = Object.entries(DEMIRJIAN_CRITERIA).map(([stage, desc]) => ({
    cells: [stage, desc],
  }));

  renderDentalReport(container, {
    disclaimer: APP.disclaimer,
    warnings,
    lead: [
      `Sex: ${estimate.sex}`,
      `Willems (2001): ${wLead}`,
      `Cameriere (2006): ${cLead}`,
      chronoLead,
    ],
    tables: [
      {
        caption: `Dental age summary (${inputName})`,
        headers: ["Method", "Estimated age", "Residual (Dental − Chrono)", "Details / Notes"],
        rows: summaryRows,
        numeric: [1, 2],
      },
      {
        caption: "Left mandibular permanent teeth (FDI 31–37; Universal / Palmer shown)",
        headers: ["Tooth", "Anatomy", "Stage", "Willems (y)", "L (px)", "A (px)", "x = A/L", "Apex"],
        rows: toothRows,
        numeric: [3, 4, 5, 6],
      },
      {
        caption: "Demirjian (1973) eight-stage radiographic criteria",
        headers: ["Stage", "Radiographic description"],
        rows: stageRows,
      },
    ],
    notes: `${estimate.rightSideSubstitutionNote} Radiological convention: Patient Left = Image Right (x > width/2). Cameriere (2006) ratios x_i = A_i / L_i are dimensionless and scale-invariant on uncalibrated OPGs. References: Demirjian et al. 1973; Willems et al. 2001; Cameriere et al. 2006; Mincer et al. 1993.`,
  });
}
