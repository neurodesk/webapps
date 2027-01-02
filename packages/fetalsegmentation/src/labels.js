/**
 * Official SVRTK BOUNTI 19-label fetal brain tissue parcellation definitions,
 * ITK-SNAP colour scheme (from KCL dHCP fetal brain atlas), left/right flip
 * symmetry map (matching SVRTK `replace_dhcp`), composite tissue groups, and
 * quadratic gestational-age normative volume centile curves (20–40 weeks GA).
 */

export const BOUNTI_GROUPS = Object.freeze([
  { id: 'csf', label: 'External CSF' },
  { id: 'cortical-gm', label: 'Cortical GM' },
  { id: 'white-matter', label: 'Fetal WM' },
  { id: 'ventricles', label: 'Ventricles' },
  { id: 'deep-gm', label: 'Deep GM' },
  { id: 'posterior-fossa', label: 'Posterior Fossa' },
  { id: 'midline', label: 'Midline' },
]);

const GROUP_LABEL_MAP = new Map(BOUNTI_GROUPS.map((g) => [g.id, g.label]));

/**
 * 19 BOUNTI anatomical tissue labels (1..19; 0 is background).
 * RGB values come directly from `dhcp-atlas-ITKSNAP-19-labels-colour-scheme.txt`.
 */
export const BOUNTI_LABELS = Object.freeze([
  { id: 1, name: 'External CSF Left', shortName: 'eCSF L', side: 'left', group: 'csf', rgb: [235, 77, 98] },
  { id: 2, name: 'External CSF Right', shortName: 'eCSF R', side: 'right', group: 'csf', rgb: [255, 183, 0] },
  { id: 3, name: 'Cortical GM Left', shortName: 'cGM L', side: 'left', group: 'cortical-gm', rgb: [0, 0, 255] },
  { id: 4, name: 'Cortical GM Right', shortName: 'cGM R', side: 'right', group: 'cortical-gm', rgb: [177, 0, 253] },
  { id: 5, name: 'Fetal WM Left', shortName: 'WM L', side: 'left', group: 'white-matter', rgb: [0, 255, 255] },
  { id: 6, name: 'Fetal WM Right', shortName: 'WM R', side: 'right', group: 'white-matter', rgb: [182, 255, 79] },
  { id: 7, name: 'Lateral Ventricle Left', shortName: 'Lat Vent L', side: 'left', group: 'ventricles', rgb: [74, 140, 0] },
  { id: 8, name: 'Lateral Ventricle Right', shortName: 'Lat Vent R', side: 'right', group: 'ventricles', rgb: [0, 51, 205] },
  { id: 9, name: 'Cavum Septum Pellucidum', shortName: 'Cavum', side: 'midline', group: 'midline', rgb: [244, 93, 222] },
  { id: 10, name: 'Brainstem', shortName: 'Brainstem', side: 'midline', group: 'posterior-fossa', rgb: [0, 74, 140] },
  { id: 11, name: 'Cerebellum Left', shortName: 'Cerebellum L', side: 'left', group: 'posterior-fossa', rgb: [102, 205, 104] },
  { id: 12, name: 'Cerebellum Right', shortName: 'Cerebellum R', side: 'right', group: 'posterior-fossa', rgb: [104, 104, 239] },
  { id: 13, name: 'Cerebellar Vermis', shortName: 'Vermis', side: 'midline', group: 'posterior-fossa', rgb: [117, 0, 60] },
  { id: 14, name: 'Basal Ganglia Left', shortName: 'BG L', side: 'left', group: 'deep-gm', rgb: [235, 0, 161] },
  { id: 15, name: 'Basal Ganglia Right', shortName: 'BG R', side: 'right', group: 'deep-gm', rgb: [255, 8, 0] },
  { id: 16, name: 'Thalamus Left', shortName: 'Thalamus L', side: 'left', group: 'deep-gm', rgb: [96, 36, 144] },
  { id: 17, name: 'Thalamus Right', shortName: 'Thalamus R', side: 'right', group: 'deep-gm', rgb: [153, 120, 0] },
  { id: 18, name: 'Third Ventricle', shortName: '3rd Vent', side: 'midline', group: 'ventricles', rgb: [132, 65, 255] },
  { id: 19, name: 'Fourth Ventricle', shortName: '4th Vent', side: 'midline', group: 'ventricles', rgb: [0, 144, 139] },
]);

export const BOUNTI_LABEL_BY_ID = new Map(BOUNTI_LABELS.map((entry) => [entry.id, entry]));

export function groupLabelFor(groupId) {
  return GROUP_LABEL_MAP.get(groupId) ?? groupId;
}

/**
 * Channel permutation for left-right flip test-time augmentation, matching
 * `replace_dhcp` in SVRTK `run_monai_comb_red_atunet_unet_segmentation-2022-lr.py`.
 * Index = output class, value = source class in the horizontally flipped prediction.
 */
export const LR_FLIP_LABEL_MAP = Object.freeze([
  0,
  2, 1,   // eCSF L <-> R
  4, 3,   // Cortical GM L <-> R
  6, 5,   // Fetal WM L <-> R
  8, 7,   // Lateral Ventricle L <-> R
  9,      // Cavum (midline)
  10,     // Brainstem (midline)
  12, 11, // Cerebellum L <-> R
  13,     // Cerebellar Vermis (midline)
  15, 14, // Basal Ganglia L <-> R
  17, 16, // Thalamus L <-> R
  18,     // Third Ventricle (midline)
  19,     // Fourth Ventricle (midline)
]);

/**
 * Composite anatomical summary regions matching SVRTK `auto-reporting-brain-volumetry.py`.
 */
export const BOUNTI_COMPOSITE_REGIONS = Object.freeze([
  { id: 'supratentorial_brain', name: 'Supratentorial Brain', labels: [3, 4, 5, 6, 14, 15, 16, 17], normKey: null },
  { id: 'cortical_gm', name: 'Cortical GM (Total)', labels: [3, 4], normKey: 'cortical_gm' },
  { id: 'fetal_wm', name: 'Fetal WM (Total)', labels: [5, 6], normKey: 'fetal_wm' },
  { id: 'deep_gm', name: 'Deep GM (BG + Thalamus)', labels: [14, 15, 16, 17], normKey: 'deep_gm' },
  { id: 'external_csf', name: 'External CSF (Total)', labels: [1, 2], normKey: 'external_csf' },
  { id: 'lat_ventricles', name: 'Lateral Ventricles (Total)', labels: [7, 8], normKey: 'lat_ventricles' },
  { id: 'cavum', name: 'Cavum Septum Pellucidum', labels: [9], normKey: 'cavum' },
  { id: 'brainstem', name: 'Brainstem', labels: [10], normKey: 'brainstem' },
  { id: 'cerebellum', name: 'Cerebellum and Vermis', labels: [11, 12, 13], normKey: 'cerebellum' },
  { id: 'third_ventricle', name: 'Third Ventricle', labels: [18], normKey: 'third_ventricle' },
  { id: 'fourth_ventricle', name: 'Fourth Ventricle', labels: [19], normKey: 'fourth_ventricle' },
  { id: 'total_brain_tissue', name: 'Total Brain Tissue (excl. CSF)', labels: [3, 4, 5, 6, 10, 11, 12, 13, 14, 15, 16, 17], normKey: null },
  { id: 'total_icv', name: 'Total Intracranial Volume (All 19 ROIs)', labels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19], normKey: null },
]);

/**
 * Quadratic normative volume trajectories (mL) for 20–40 weeks gestational age
 * from SVRTK `auto-reporting-brain-volumetry.py` (Uus et al., eLife 2023):
 *   mean(GA) = a * GA^2 + b * GA + c
 *   sd(GA)   = a5 * GA^2 + b5 * GA + c5
 */
export const BOUNTI_NORMATIVE_CURVES = Object.freeze({
  external_csf: { a: -0.23580, b: 17.9930, c: -250.0000, a5: 0.01105, b5: -0.00364, c5: 0.92868 },
  cortical_gm: { a: 0.30520, b: -11.82800, c: 123.0000, a5: 0.01647, b5: -0.47701, c5: 3.76905 },
  fetal_wm: { a: 0.02230, b: 7.34710, c: -145.28000, a5: 0.0098622, b5: 0.10410, c5: -3.9009446 },
  deep_gm: { a: 0.0149, b: -0.0475, c: -3.5148, a5: -0.0005329, b5: 0.0765574, c5: -1.1757984 },
  lat_ventricles: { a: -0.0033, b: 0.4438, c: -5.6119, a5: -0.0039848, b5: 0.2970984, c5: -4.0358433 },
  lr_ventricle: { a: -0.00329, b: 0.31120, c: -3.99901, a5: -0.00451, b5: 0.29420, c5: -3.99013 },
  cavum: { a: -0.0044, b: 0.2808, c: -3.76, a5: 0.00014, b5: 0.00304, c5: 0.001 },
  brainstem: { a: 0.0038, b: 0.086, c: -2.1428, a5: -0.0002952, b5: 0.0340193, c5: -0.4995123 },
  cerebellum: { a: 0.0451, b: -1.6575, c: 16.314, a5: 0.0011411, b5: 0.0112348, c5: -0.5235345 },
  third_ventricle: { a: -0.00016, b: 0.02617, c: -0.45036, a5: 0.0, b5: 0.00277, c5: -0.05600 },
  fourth_ventricle: { a: 0.00044, b: -0.01590, c: 0.18471, a5: 0.0, b5: 0.00192, c5: -0.03908 },
});

/** Standard normal CDF using Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7). */
function normalCdf(z) {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = sign * (1 - poly * Math.exp(-x * x));
  return 0.5 * (1 + erf);
}

/**
 * Compute normative percentile (0–100) and z-score for a BOUNTI tissue volume (mL)
 * at a given gestational age (20–40 weeks). Returns null if curve unavailable or GA out of range.
 */
export function computeNormativePercentile(normKey, gaWeeks, volumeMl) {
  if (!normKey || !Number.isFinite(gaWeeks) || !Number.isFinite(volumeMl)) return null;
  if (gaWeeks < 20 || gaWeeks > 40) return null;
  const coeff = BOUNTI_NORMATIVE_CURVES[normKey];
  if (!coeff) return null;
  const mean = coeff.a * gaWeeks * gaWeeks + coeff.b * gaWeeks + coeff.c;
  const sd = coeff.a5 * gaWeeks * gaWeeks + coeff.b5 * gaWeeks + coeff.c5;
  if (!Number.isFinite(sd) || sd <= 1e-6) return null;
  const z = (volumeMl - mean) / sd;
  const percentile = Math.max(0, Math.min(100, normalCdf(z) * 100));
  return {
    meanMl: Number(mean.toFixed(3)),
    sdMl: Number(sd.toFixed(3)),
    zScore: Number(z.toFixed(2)),
    percentile: Number(percentile.toFixed(1)),
  };
}

/**
 * Build a NiiVue 1.0 discrete label colormap table for BOUNTI 19-label segmentation.
 */
export function buildBountiColormap() {
  const R = [0];
  const G = [0];
  const B = [0];
  const A = [0];
  const I = [0];
  const labels = ['Background'];
  for (const entry of BOUNTI_LABELS) {
    R.push(entry.rgb[0]);
    G.push(entry.rgb[1]);
    B.push(entry.rgb[2]);
    A.push(255);
    I.push(entry.id);
    labels.push(entry.name);
  }
  return { R, G, B, A, I, labels };
}

/**
 * Build a NiiVue 1.0 discrete label colormap table for binary BET fetal brain mask.
 */
export function buildBetColormap() {
  return {
    R: [0, 107],
    G: [0, 164],
    B: [0, 66],
    A: [0, 220],
    I: [0, 1],
    labels: ['Background', 'Fetal Brain (BET)'],
  };
}
