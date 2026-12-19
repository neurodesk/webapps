/**
 * Published liver iron concentration (LIC) calibrations from R2* (s^-1).
 *
 * Units:
 *  - mg Fe / g dry weight (dw)
 *  - umol Fe / g dry weight (dw) using IUPAC standard atomic weight of Fe = 55.845 g/mol
 *    (1 mg Fe/g dw = 1000 / 55.845 = 17.90670606142 umol Fe/g dw).
 *
 * Field-labeled calibrations require the user to confirm scanner B0 field strength
 * (NIfTI headers do not carry field strength). Research use only; not for clinical diagnosis.
 */

export const IRON_MOLAR_MASS_G_PER_MOL = 55.845;
export const MG_TO_UMOL_FE = 1000 / IRON_MOLAR_MASS_G_PER_MOL;

export const LIC_CALIBRATIONS = Object.freeze({
  none: Object.freeze({
    id: "none",
    label: "None (R2* / T2* only)",
    fieldStrengthT: null,
    upperPracticalMgG: null,
    originalModel: null,
    citation: null,
    doi: null,
  }),
  hernando_2023_15t: Object.freeze({
    id: "hernando_2023_15t",
    label: "Hernando 2023 (1.5 T)",
    fieldStrengthT: 1.5,
    upperPracticalMgG: 40,
    originalModel: "complex confounder-corrected R2*",
    citation: "Hernando et al., Radiology 2023;306(2):e213256",
    doi: "10.1148/radiol.213256",
  }),
  hernando_2023_289t: Object.freeze({
    id: "hernando_2023_289t",
    label: "Hernando 2023 (2.89 T, Siemens 3T)",
    fieldStrengthT: 2.89,
    upperPracticalMgG: 26,
    originalModel: "complex confounder-corrected R2*",
    citation: "Hernando et al., Radiology 2023;306(2):e213256",
    doi: "10.1148/radiol.213256",
  }),
  hernando_2023_30t: Object.freeze({
    id: "hernando_2023_30t",
    label: "Hernando 2023 (3.0 T)",
    fieldStrengthT: 3.0,
    upperPracticalMgG: 26,
    originalModel: "complex confounder-corrected R2*",
    citation: "Hernando et al., Radiology 2023;306(2):e213256",
    doi: "10.1148/radiol.213256",
  }),
  wood_2005_15t: Object.freeze({
    id: "wood_2005_15t",
    label: "Wood 2005 (1.5 T)",
    fieldStrengthT: 1.5,
    upperPracticalMgG: 40,
    originalModel: "constant-offset R2*",
    citation: "Wood et al., Blood 2005;106(4):1460-1465",
    doi: "10.1182/blood-2004-10-3982",
  }),
  hankins_2009_15t: Object.freeze({
    id: "hankins_2009_15t",
    label: "Hankins 2009 (1.5 T)",
    fieldStrengthT: 1.5,
    upperPracticalMgG: 40,
    originalModel: "noise-subtracted R2*",
    citation: "Hankins et al., Blood 2009;113(20):4853-4855",
    doi: "10.1182/blood-2008-12-191643",
  }),
  garbowski_2014_15t: Object.freeze({
    id: "garbowski_2014_15t",
    label: "Garbowski 2014 (1.5 T)",
    fieldStrengthT: 1.5,
    upperPracticalMgG: 40,
    originalModel: "truncated T2*",
    citation: "Garbowski et al., JCMR 2014;16(1):40",
    doi: "10.1186/1532-429X-16-40",
  }),
});

export const LIC_CALIBRATION_IDS = Object.freeze(Object.keys(LIC_CALIBRATIONS));

/**
 * Convert R2* (s^-1) to estimated liver iron concentration (mg Fe / g dry weight).
 * Returns NaN when calibration is "none" or R2* <= 0 (flat/unidentifiable zero-rate voxels).
 */
export function computeLicMgPerG(r2starS1, calibrationId) {
  if (!Object.prototype.hasOwnProperty.call(LIC_CALIBRATIONS, calibrationId)) {
    throw new Error(`Unknown LIC calibration "${calibrationId}".`);
  }
  if (calibrationId === "none") return NaN;
  if (!Number.isFinite(r2starS1) || r2starS1 <= 0) return NaN;

  switch (calibrationId) {
    case "hernando_2023_15t":
      return Math.max(0, -0.16 + 0.02603 * r2starS1);
    case "hernando_2023_289t":
      return Math.max(0, -0.03 + 0.014 * r2starS1);
    case "hernando_2023_30t":
      return Math.max(0, -0.03 + 0.01349 * r2starS1);
    case "wood_2005_15t":
      return 0.0254 * r2starS1 + 0.202;
    case "hankins_2009_15t":
      return Math.max(0, 0.028 * r2starS1 - 0.45);
    case "garbowski_2014_15t":
      return 31.94 * Math.pow(r2starS1 / 1000, 1.014);
    default:
      return NaN;
  }
}

export function licMgToUmol(mgPerG) {
  return Number.isFinite(mgPerG) ? mgPerG * MG_TO_UMOL_FE : NaN;
}
