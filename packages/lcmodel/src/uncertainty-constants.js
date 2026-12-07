// Evidence-backed parameter dispersion priors (relative CVs, dimensionless)
// for analytical Gasparovic tissue and relaxation error propagation.
//
// Each entry pairs the point constants in `tissue.js` with literature
// between-subject / study-level relative standard deviations and provenance.
// Callers may override any CV and every budget JSON records the active table.

export const UNCERTAINTY_PRIOR_SET = "neurodesk-literature-v1";

/**
 * Relative CVs (fraction, e.g. 0.05 = 5% SD) for tissue water content and
 * relaxation times at 3 T and 7 T.
 *
 * Sources:
 * - Water content (GM/WM): Abbas et al. / Neeb et al. water-content mapping
 *   (Frontiers in Neurology 2019;10:1333, Table 1: ~1.43% GM, ~2.46% WM;
 *   CSF ~1% calibration floor).
 * - 3 T water T1/T2: Wansapura et al. 1999 (JMRI 9:531-538, Table 2: GM T1
 *   1331 ± 13 ms SE -> ~4.3% SD across N=19, WM T1 832 ± 10 ms SE -> ~5.2% SD;
 *   T2 ~7-8% inter-subject SD); Lu et al. 2005 (CSF T1 ~5%); Piechnik et al.
 *   2009 (Magn Reson Med 61:579-586: CSF T2 503 ± 64.3 ms -> 12.8%).
 * - 7 T water T1/T2: Rooney et al. 2007 (~5-6% T1); Bartha et al. 2002 (~8-10% T2).
 * - Metabolite T1/T2: Mlynarik et al. 2001 / Wyss et al. 2018 (3 T ~8-12%);
 *   Puts et al. 2013 (3 T GABA T1 1.31 ± 0.16 s -> 12.2%); Marjanska et al.
 *   2012 / Mlynarik et al. 2012 (7 T ~8-12%); fallback class default 15% when
 *   metabolite relaxation times are unmeasured (`relaxationKnown === false`).
 */
export const DEFAULT_UNCERTAINTY_PRIORS = Object.freeze({
  id: UNCERTAINTY_PRIOR_SET,
  description: "Between-subject literature relative SDs (CVs) paired with Gasparovic 2006 / Osprey constants.",
  waterConcentrationCv: Object.freeze({
    gm: 0.015,
    wm: 0.025,
    csf: 0.01,
  }),
  waterRelaxationCv: Object.freeze({
    3: Object.freeze({
      gm: Object.freeze({ t1: 0.045, t2: 0.075 }),
      wm: Object.freeze({ t1: 0.052, t2: 0.075 }),
      csf: Object.freeze({ t1: 0.05, t2: 0.128 }),
    }),
    7: Object.freeze({
      gm: Object.freeze({ t1: 0.055, t2: 0.09 }),
      wm: Object.freeze({ t1: 0.06, t2: 0.09 }),
      csf: Object.freeze({ t1: 0.06, t2: 0.12 }),
    }),
  }),
  metaboliteRelaxationCv: Object.freeze({
    3: Object.freeze({
      known: Object.freeze({ t1: 0.09, t2: 0.10 }),
      GABA: Object.freeze({ t1: 0.122, t2: 0.12 }),
      unknown: Object.freeze({ t1: 0.15, t2: 0.15 }),
    }),
    7: Object.freeze({
      known: Object.freeze({ t1: 0.10, t2: 0.11 }),
      GABA: Object.freeze({ t1: 0.12, t2: 0.12 }),
      unknown: Object.freeze({ t1: 0.15, t2: 0.15 }),
    }),
  }),
  provenance: Object.freeze({
    waterContent: "Abbas/Neeb water mapping (Front Neurol 2019;10:1333): GM ~1.5%, WM ~2.5%, CSF ~1%.",
    water3T: "Wansapura et al. 1999 (GM/WM T1/T2, N=19 SD), Lu et al. 2005 (CSF T1), Piechnik et al. 2009 (CSF T2 12.8%).",
    water7T: "Rooney et al. 2007 (T1), Bartha et al. 2002 (T2).",
    metabolite3T: "Mlynarik et al. 2001 (T1), Puts et al. 2013 (GABA T1 12.2%), Wyss et al. 2018 (T2); 15% fallback for unmeasured metabolites.",
    metabolite7T: "Marjanska et al. 2012, Mlynarik et al. 2012, Andreychenko et al. 2012; 15% fallback for unmeasured metabolites.",
  }),
});

/** Look up metabolite (t1Cv, t2Cv) for a field strength and metabolite row. */
export function metaboliteRelaxationCv(name, field, relaxationKnown, priors = DEFAULT_UNCERTAINTY_PRIORS) {
  const table = priors.metaboliteRelaxationCv[field] ?? priors.metaboliteRelaxationCv[3];
  if (name === "GABA" || name === "GABA+" || name === "GABA+MM3co" || name === "GABAplus") {
    return table.GABA ?? table.known;
  }
  return relaxationKnown ? table.known : table.unknown;
}
