// Pure, DOM-independent dental age estimation engine implementing:
// 1. Demirjian et al. (1973) eight-stage (A–H) permanent tooth mineralization criteria
// 2. Willems et al. (2001) sex-specific direct age score tables (J Forensic Sci 2001;46(4):893–895)
// 3. Cameriere et al. (2006) scale-invariant open-apex linear regression (Int J Legal Med 2006;120(1):49–52)
// 4. Mincer et al. (1993) third-molar Table 2 reference (J Forensic Sci 1993;38(2):379–390)

import { DEMIRJIAN_STAGES, TOOTH_FDIS, TOOTH_SPECS } from "../config.js";

/**
 * Demirjian et al. (1973) 8-stage radiographic mineralization criteria (A–H)
 * for permanent mandibular teeth (left quadrant FDI 31–37; homologous right-side
 * tooth 41–47 may be substituted when a left tooth is congenitally absent or extracted).
 */
export const DEMIRJIAN_CRITERIA = Object.freeze({
  A: "Beginning of calcification at superior level of crypt as inverted cone(s); no fusion of calcified points.",
  B: "Fusion of calcified points forms one or several cusps creating a regularly outlined occlusal surface.",
  C: "Enamel formation complete at occlusal surface; dentine deposition begun; curved pulp chamber outline.",
  D: "Crown formation complete down to CEJ; superior pulp chamber border curved/trapezoidal; initial root spicule.",
  E: "Pulp chamber walls form straighter lines; root length still less than crown height; initial molar furcation.",
  F: "Pulp chamber walls form an isosceles triangle with funnel-shaped apex; root length >= crown height.",
  G: "Root canal walls parallel; apical end remains partially open (distal root in molars).",
  H: "Apical end of root canal completely closed; uniform periodontal membrane width around root and apex.",
});

export const RIGHT_SIDE_SUBSTITUTION_NOTE =
  "Per Demirjian (1973), Willems (2001), and Cameriere (2006), if a left mandibular permanent tooth (31–37) is missing, substitute its homologous contralateral right mandibular tooth (41–47).";

/**
 * Willems et al. (2001) verified direct sex-specific age score tables (in years).
 * Source: Willems G, Van Olmen A, Spiessens B, Carels C. J Forensic Sci. 2001;46(4):893–895.
 * Exact stage-H maturity ceilings: male = 16.03 y, female = 15.79 y.
 */
export const WILLEMS_TABLES = Object.freeze({
  male: Object.freeze({
    "31": Object.freeze({ C: 1.68, D: 1.49, E: 1.50, F: 1.86, G: 2.07, H: 2.19 }),
    "32": Object.freeze({ C: 0.55, D: 0.63, E: 0.74, F: 1.08, G: 1.32, H: 1.64 }),
    "33": Object.freeze({ D: 0.04, E: 0.31, F: 0.47, G: 1.09, H: 1.90 }),
    "34": Object.freeze({ A: 0.15, B: 0.56, C: 0.75, D: 1.11, E: 1.48, F: 2.03, G: 2.43, H: 2.83 }),
    "35": Object.freeze({ A: 0.08, B: 0.05, C: 0.12, D: 0.27, E: 0.33, F: 0.45, G: 0.40, H: 1.15 }),
    "36": Object.freeze({ D: 0.69, E: 1.14, F: 1.60, G: 1.95, H: 2.15 }),
    "37": Object.freeze({ A: 0.18, B: 0.48, C: 0.71, D: 0.80, E: 1.31, F: 2.00, G: 2.48, H: 4.17 }),
  }),
  female: Object.freeze({
    "31": Object.freeze({ C: 1.83, D: 2.19, E: 2.34, F: 2.82, G: 3.19, H: 3.14 }),
    "32": Object.freeze({ D: 0.29, E: 0.32, F: 0.49, G: 0.79, H: 0.70 }),
    "33": Object.freeze({ C: 0.60, D: 0.54, E: 0.62, F: 1.08, G: 1.72, H: 2.00 }),
    "34": Object.freeze({ A: -0.95, B: -0.15, C: 0.16, D: 0.41, E: 0.60, F: 1.27, G: 1.58, H: 2.19 }),
    "35": Object.freeze({ A: -0.19, B: 0.01, C: 0.27, D: 0.17, E: 0.35, F: 0.35, G: 0.55, H: 1.51 }),
    "36": Object.freeze({ D: 0.62, E: 0.90, F: 1.56, G: 1.82, H: 2.21 }),
    "37": Object.freeze({ A: 0.14, B: 0.11, C: 0.21, D: 0.32, E: 0.66, F: 1.28, G: 2.09, H: 4.04 }),
  }),
});

export const WILLEMS_MATURITY_CEILING = Object.freeze({
  male: 16.03,
  female: 15.79,
});

/**
 * Mincer et al. (1993) Table 2 third-molar reference values (American White cohort;
 * upper sample age cutoff 24.9 years).
 * Source: Mincer HH, Harris EF, Berryman HE. J Forensic Sci. 1993;38(2):379–390.
 */
export const MINCER_TABLE_2 = Object.freeze({
  male: Object.freeze({
    maxilla: Object.freeze({
      D: Object.freeze({ mean: 16.0, sd: 1.97 }),
      E: Object.freeze({ mean: 16.6, sd: 2.38 }),
      F: Object.freeze({ mean: 17.7, sd: 2.28 }),
      G: Object.freeze({ mean: 18.2, sd: 1.91 }),
      H: Object.freeze({ mean: 20.2, sd: 2.09 }),
    }),
    mandible: Object.freeze({
      D: Object.freeze({ mean: 15.5, sd: 1.59 }),
      E: Object.freeze({ mean: 17.3, sd: 2.47 }),
      F: Object.freeze({ mean: 17.5, sd: 2.14 }),
      G: Object.freeze({ mean: 18.3, sd: 1.93 }),
      H: Object.freeze({ mean: 20.5, sd: 1.97 }),
    }),
  }),
  female: Object.freeze({
    maxilla: Object.freeze({
      D: Object.freeze({ mean: 16.0, sd: 1.55 }),
      E: Object.freeze({ mean: 16.9, sd: 1.85 }),
      F: Object.freeze({ mean: 18.0, sd: 1.95 }),
      G: Object.freeze({ mean: 18.8, sd: 2.27 }),
      H: Object.freeze({ mean: 20.6, sd: 2.09 }),
    }),
    mandible: Object.freeze({
      D: Object.freeze({ mean: 16.0, sd: 1.64 }),
      E: Object.freeze({ mean: 16.9, sd: 1.75 }),
      F: Object.freeze({ mean: 17.7, sd: 1.80 }),
      G: Object.freeze({ mean: 19.1, sd: 2.18 }),
      H: Object.freeze({ mean: 20.9, sd: 2.01 }),
    }),
  }),
});

export const MINCER_APPROXIMATION_LABEL =
  "Gaussian approximation from Mincer 1993 Table 2 mean/SD (American White cohort; population variation applies)";

export const MINCER_STAGE_H_CAVEAT =
  "Stage H is an open-ended terminal maturation stage; Mincer et al. (1993) truncated the American White reference sample at 24.9 years, so the tabulated mean/SD reflect sample age distribution rather than an upper chronological bound.";

export const CITATIONS = Object.freeze([
  "Demirjian A, Goldstein H, Tanner JM. A new system of dental age assessment. Human Biology. 1973;45(2):211–227.",
  "Willems G, Van Olmen A, Spiessens B, Carels C. Dental age estimation in Belgian children: Demirjian's technique revisited. Journal of Forensic Sciences. 2001;46(4):893–895.",
  "Cameriere R, Ferrante L, Cingolani M. Age estimation in children by measurement of open apices in teeth. International Journal of Legal Medicine. 2006;120(1):49–52.",
  "Mincer HH, Harris EF, Berryman HE. The A.B.F.O. study of third molar development and its use as an estimator of chronological age. Journal of Forensic Sciences. 1993;38(2):379–390.",
]);

/** Error function approximation (Abramowitz & Stegun 7.1.26, max error < 1.5e-7). */
export function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t);
  const y = 1 - poly * Math.exp(-ax * ax);
  return sign * y;
}

/** Standard normal CDF Phi(z). */
export function normalCdf(z) {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

function roundTo(value, decimals = 4) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Evaluate Willems et al. (2001) direct dental age from 7 left mandibular teeth (31–37).
 * - Early stages below a tooth's minimum published Willems stage contribute 0.0 with an explicit warning.
 * - All 7 teeth at Stage H flags the maturity ceiling (>= 16.03 y male / >= 15.79 y female).
 */
export function evaluateWillems({ sex, teeth }) {
  const sexKey = sex === "female" ? "female" : "male";
  const table = WILLEMS_TABLES[sexKey];
  const warnings = [];
  const breakdown = [];

  let sum = 0;
  let allStageH = true;
  let outOfTableCount = 0;

  for (const spec of TOOTH_SPECS) {
    const entry = teeth?.[spec.fdi];
    const stage = typeof entry?.stage === "string" ? entry.stage.trim().toUpperCase() : "";
    if (!DEMIRJIAN_STAGES.includes(stage)) {
      throw new RangeError(`Tooth ${spec.fdi} requires a valid Demirjian stage (A–H); got "${entry?.stage}".`);
    }
    if (stage !== "H") allStageH = false;

    const toothTable = table[spec.fdi];
    const minStage = Object.keys(toothTable)[0];
    const hasPublishedValue = Object.prototype.hasOwnProperty.call(toothTable, stage);
    const contributionYears = hasPublishedValue ? toothTable[stage] : 0.0;
    const outOfTable = !hasPublishedValue;

    if (outOfTable) {
      outOfTableCount += 1;
      warnings.push(
        `Tooth ${spec.fdi} (${spec.shortName}) stage ${stage} is earlier than the minimum published Willems (2001) ${sexKey} table stage (${minStage}); scored as 0.00 y.`,
      );
    }

    sum += contributionYears;
    breakdown.push({
      fdi: spec.fdi,
      shortName: spec.shortName,
      stage,
      contributionYears: roundTo(contributionYears, 4),
      outOfTable,
      minPublishedStage: minStage,
    });
  }

  const willemsAgeYears = roundTo(sum, 2);
  const ceilingYears = WILLEMS_MATURITY_CEILING[sexKey];
  if (allStageH) {
    warnings.push(
      `All 7 mandibular teeth (31–37) are at Demirjian Stage H: Willems (2001) reaches its saturated maturity ceiling (${ceilingYears.toFixed(2)} y for ${sexKey}; chronological age unresolved beyond dental maturity); use third-molar assessment (Mincer 1993) for late adolescents and adults.`,
    );
  }

  return {
    method: "Willems (2001)",
    sex: sexKey,
    ageYears: willemsAgeYears,
    atMaturityCeiling: allStageH,
    maturityCeilingYears: ceilingYears,
    outOfTableCount,
    breakdown,
    warnings,
  };
}

/**
 * Evaluate Cameriere et al. (2006) normalized open-apex linear regression:
 *   Age = 8.971 + 0.375 * g + 1.631 * x5 + 0.674 * N0 - 1.034 * s - 0.176 * s * N0
 * where:
 *   x_i = closed ? 0 : (A_i / L_i)   (strictly dimensionless & scale-invariant)
 *   N0  = count of teeth with completely closed apices (x_i === 0)
 *   s   = sum(x_i) across all 7 teeth (31–37)
 *   x5  = x_35 (left mandibular second premolar)
 *   g   = sex === 'male' ? 1 : 0
 */
export function evaluateCameriere({ sex, teeth }) {
  const sexKey = sex === "female" ? "female" : "male";
  const g = sexKey === "male" ? 1 : 0;
  const warnings = [];
  const breakdown = [];

  let n0 = 0;
  let sumX = 0;
  let x5 = 0;

  for (const spec of TOOTH_SPECS) {
    const entry = teeth?.[spec.fdi];
    if (!entry) {
      throw new RangeError(`Missing measurement for tooth ${spec.fdi}.`);
    }
    const lengthPx = Number(entry.lengthPx);
    const rawOpenPx = Number(entry.openApexPx);
    const closedInput = Boolean(entry.closed);

    if (!Number.isFinite(lengthPx) || lengthPx < 0) {
      throw new RangeError(`Tooth ${spec.fdi} length L must be a non-negative finite number.`);
    }
    if (!Number.isFinite(rawOpenPx) || rawOpenPx < 0) {
      throw new RangeError(`Tooth ${spec.fdi} open-apex width A must be a non-negative finite number.`);
    }

    const openApexPx = closedInput ? 0 : rawOpenPx;
    let xi = 0;
    let effectivelyClosed = closedInput || openApexPx === 0;

    if (!effectivelyClosed) {
      if (lengthPx <= 0) {
        throw new RangeError(`Tooth ${spec.fdi} has an open apex (A=${openApexPx} px) but tooth length L <= 0.`);
      }
      xi = openApexPx / lengthPx;
      if (xi > 1.5) {
        warnings.push(
          `Tooth ${spec.fdi} open-apex ratio x=${xi.toFixed(3)} exceeds 1.5 (A=${openApexPx.toFixed(1)} px > L=${lengthPx.toFixed(1)} px); verify caliper placement.`,
        );
      }
    } else {
      xi = 0;
      effectivelyClosed = true;
    }

    if (xi === 0) {
      n0 += 1;
    }
    sumX += xi;
    if (spec.fdi === "35") {
      x5 = xi;
    }

    breakdown.push({
      fdi: spec.fdi,
      shortName: spec.shortName,
      roots: spec.roots,
      lengthPx: roundTo(lengthPx, 2),
      openApexPx: roundTo(openApexPx, 2),
      closed: effectivelyClosed,
      xi: roundTo(xi, 6),
    });
  }

  const rawAge = 8.971 + 0.375 * g + 1.631 * x5 + 0.674 * n0 - 1.034 * sumX - 0.176 * sumX * n0;
  const atMaturityCeiling = n0 === TOOTH_FDIS.length;

  if (atMaturityCeiling) {
    warnings.push(
      `All 7 mandibular teeth have closed apices (N0 = 7): Cameriere (2006) reaches saturation (~${rawAge.toFixed(2)} y; ~13.7–14.1 y ceiling); recommend third-molar assessment (Mincer 1993) for late adolescents.`,
    );
  }

  return {
    method: "Cameriere (2006)",
    sex: sexKey,
    ageYears: roundTo(rawAge, 4),
    variables: {
      g,
      N0: n0,
      s: roundTo(sumX, 6),
      x5: roundTo(x5, 6),
    },
    atMaturityCeiling,
    breakdown,
    warnings,
  };
}

/**
 * Evaluate optional Mincer et al. (1993) third-molar Table 2 lookup (American White cohort).
 */
export function evaluateMincer({ sex, stage = "none", jaw = "mandible" }) {
  const sexKey = sex === "female" ? "female" : "male";
  const stageKey = typeof stage === "string" ? stage.trim() : "none";
  const jawKey = jaw === "maxilla" ? "maxilla" : "mandible";

  if (!stageKey || stageKey === "none") {
    return {
      evaluated: false,
      method: "Mincer (1993)",
      sex: sexKey,
      jaw: jawKey,
      stage: "none",
      meanYears: null,
      sdYears: null,
      probAtLeast18: null,
      approximationLabel: MINCER_APPROXIMATION_LABEL,
      warnings: [],
    };
  }

  const upperStage = stageKey.toUpperCase();
  const row = MINCER_TABLE_2[sexKey]?.[jawKey]?.[upperStage];
  if (!row) {
    throw new RangeError(`Mincer (1993) Table 2 supports stages D–H; got "${stageKey}".`);
  }

  const warnings = [MINCER_APPROXIMATION_LABEL];
  let probAtLeast18 = null;

  if (row.sd !== null && row.sd > 0) {
    const z = (18 - row.mean) / row.sd;
    probAtLeast18 = roundTo(1 - normalCdf(z), 4);
  } else {
    warnings.push(
      `Mincer (1993) Table 2 does not report SD for ${sexKey} ${jawKey} Stage ${upperStage}; Gaussian P(age >= 18) is omitted.`,
    );
  }

  const isTerminalStageH = upperStage === "H";
  if (isTerminalStageH) {
    warnings.push(MINCER_STAGE_H_CAVEAT);
  }

  return {
    evaluated: true,
    method: "Mincer (1993)",
    cohort: "American White (A.B.F.O. Table 2; upper age cutoff 24.9 y)",
    sex: sexKey,
    jaw: jawKey,
    stage: upperStage,
    meanYears: row.mean,
    sdYears: row.sd,
    probAtLeast18,
    probAtLeast18Pct: probAtLeast18 !== null ? roundTo(probAtLeast18 * 100, 1) : null,
    isTerminalStageH,
    approximationLabel: MINCER_APPROXIMATION_LABEL,
    terminalStageCaveat: isTerminalStageH ? MINCER_STAGE_H_CAVEAT : null,
    warnings,
  };
}

/**
 * Run complete multi-method dental age estimation (Willems 2001 + Cameriere 2006 +
 * optional Mincer 1993 + optional chronological residuals).
 */
export function estimateDentalAge({
  sex = "male",
  teeth,
  chronologicalAgeYears = null,
  thirdMolarStage = "none",
  thirdMolarJaw = "mandible",
}) {
  const willems = evaluateWillems({ sex, teeth });
  const cameriere = evaluateCameriere({ sex, teeth });
  const mincer = evaluateMincer({ sex, stage: thirdMolarStage, jaw: thirdMolarJaw });

  const hasChrono =
    chronologicalAgeYears !== null &&
    chronologicalAgeYears !== undefined &&
    Number.isFinite(Number(chronologicalAgeYears));
  const chrono = hasChrono ? Number(chronologicalAgeYears) : null;

  const residuals = {
    chronologicalAgeYears: chrono,
    willemsMinusChronologicalYears: chrono !== null ? roundTo(willems.ageYears - chrono, 2) : null,
    cameriereMinusChronologicalYears: chrono !== null ? roundTo(cameriere.ageYears - chrono, 2) : null,
  };

  const perTooth = TOOTH_SPECS.map((spec, idx) => {
    const w = willems.breakdown[idx];
    const c = cameriere.breakdown[idx];
    return {
      fdi: spec.fdi,
      shortName: spec.shortName,
      roots: spec.roots,
      substituteFdi: spec.substituteFdi,
      stage: w.stage,
      stageCriteria: DEMIRJIAN_CRITERIA[w.stage],
      willemsContributionYears: w.contributionYears,
      willemsOutOfTable: w.outOfTable,
      lengthPx: c.lengthPx,
      openApexPx: c.openApexPx,
      closed: c.closed,
      xi: c.xi,
    };
  });

  const warnings = [...willems.warnings, ...cameriere.warnings, ...mincer.warnings];

  return {
    sex: willems.sex,
    willems,
    cameriere,
    mincer,
    residuals,
    perTooth,
    warnings,
    rightSideSubstitutionNote: RIGHT_SIDE_SUBSTITUTION_NOTE,
  };
}
