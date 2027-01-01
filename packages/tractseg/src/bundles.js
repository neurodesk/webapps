/**
 * Official MIC-DKFZ/TractSeg 2.10.0 TractQuerier+ bundle and ending definitions.
 * Exact channel ordering matches `tractseg.data.dataset_specific_utils.get_bundle_names`.
 */

export const BUNDLES_72 = Object.freeze([
  'AF_left', 'AF_right', 'ATR_left', 'ATR_right', 'CA',
  'CC_1', 'CC_2', 'CC_3', 'CC_4', 'CC_5', 'CC_6', 'CC_7',
  'CG_left', 'CG_right', 'CST_left', 'CST_right',
  'MLF_left', 'MLF_right', 'FPT_left', 'FPT_right',
  'FX_left', 'FX_right', 'ICP_left', 'ICP_right',
  'IFO_left', 'IFO_right', 'ILF_left', 'ILF_right',
  'MCP', 'OR_left', 'OR_right', 'POPT_left', 'POPT_right',
  'SCP_left', 'SCP_right',
  'SLF_I_left', 'SLF_I_right', 'SLF_II_left', 'SLF_II_right', 'SLF_III_left', 'SLF_III_right',
  'STR_left', 'STR_right', 'UF_left', 'UF_right', 'CC',
  'T_PREF_left', 'T_PREF_right', 'T_PREM_left', 'T_PREM_right',
  'T_PREC_left', 'T_PREC_right', 'T_POSTC_left', 'T_POSTC_right',
  'T_PAR_left', 'T_PAR_right', 'T_OCC_left', 'T_OCC_right',
  'ST_FO_left', 'ST_FO_right', 'ST_PREF_left', 'ST_PREF_right',
  'ST_PREM_left', 'ST_PREM_right', 'ST_PREC_left', 'ST_PREC_right',
  'ST_POSTC_left', 'ST_POSTC_right', 'ST_PAR_left', 'ST_PAR_right',
  'ST_OCC_left', 'ST_OCC_right',
]);

export const ENDINGS_144 = Object.freeze(
  BUNDLES_72.flatMap((name) => [`${name}_b`, `${name}_e`]),
);

const GROUP_RULES = [
  ['Commissural', /^(CA|CC(_\d)?)$/],
  ['Association', /^(AF|CG|IFO|ILF|MLF|SLF|UF)_/],
  ['Projection', /^(CST|FPT|FX|OR|POPT|STR)_/],
  ['Cerebellar', /^(ICP|MCP|SCP)(_|$)/],
  ['Thalamo-cortical', /^(ATR|T_)/],
  ['Striato-cortical', /^ST_/],
];

export const BUNDLE_GROUPS = Object.freeze([
  'All',
  'Association',
  'Commissural',
  'Projection',
  'Cerebellar',
  'Thalamo-cortical',
  'Striato-cortical',
]);

export function bundleGroup(name) {
  const base = name.replace(/_[be]$/, '');
  for (const [group, pattern] of GROUP_RULES) {
    if (pattern.test(base)) return group;
  }
  return 'Other';
}

export const BUNDLE_DESCRIPTIONS = Object.freeze({
  AF: 'Arcuate fascicle',
  ATR: 'Anterior thalamic radiation',
  CA: 'Anterior commissure',
  CC: 'Corpus callosum (whole)',
  CC_1: 'Corpus callosum — rostrum',
  CC_2: 'Corpus callosum — genu',
  CC_3: 'Corpus callosum — rostral body',
  CC_4: 'Corpus callosum — anterior midbody',
  CC_5: 'Corpus callosum — posterior midbody',
  CC_6: 'Corpus callosum — isthmus',
  CC_7: 'Corpus callosum — splenium',
  CG: 'Cingulum',
  CST: 'Corticospinal tract',
  FPT: 'Fronto-pontine tract',
  FX: 'Fornix',
  ICP: 'Inferior cerebellar peduncle',
  IFO: 'Inferior occipito-frontal fascicle',
  ILF: 'Inferior longitudinal fascicle',
  MCP: 'Middle cerebellar peduncle',
  MLF: 'Middle longitudinal fascicle',
  OR: 'Optic radiation',
  POPT: 'Parieto-occipital pontine tract',
  SCP: 'Superior cerebellar peduncle',
  SLF_I: 'Superior longitudinal fascicle I',
  SLF_II: 'Superior longitudinal fascicle II',
  SLF_III: 'Superior longitudinal fascicle III',
  STR: 'Superior thalamic radiation',
  UF: 'Uncinate fascicle',
  T_PREF: 'Thalamo-prefrontal',
  T_PREM: 'Thalamo-premotor',
  T_PREC: 'Thalamo-precentral',
  T_POSTC: 'Thalamo-postcentral',
  T_PAR: 'Thalamo-parietal',
  T_OCC: 'Thalamo-occipital',
  ST_FO: 'Striato-fronto-orbital',
  ST_PREF: 'Striato-prefrontal',
  ST_PREM: 'Striato-premotor',
  ST_PREC: 'Striato-precentral',
  ST_POSTC: 'Striato-postcentral',
  ST_PAR: 'Striato-parietal',
  ST_OCC: 'Striato-occipital',
});

export function bundleLabel(name) {
  const endingMatch = name.match(/^(.*)_(b|e)$/);
  const stem = endingMatch ? endingMatch[1] : name;
  const sideMatch = stem.match(/^(.*)_(left|right)$/);
  const key = sideMatch ? sideMatch[1] : stem;
  const base = BUNDLE_DESCRIPTIONS[key] || key;
  const side = sideMatch ? ` (${sideMatch[2]})` : '';
  const ending = endingMatch ? (endingMatch[2] === 'b' ? ' — start' : ' — end') : '';
  return `${base}${side}${ending}`;
}

/**
 * Deterministic distinct RGB colormap for NiiVue (label 0 = transparent, labels 1..N = tracts).
 */
export function buildTractColormap(names = BUNDLES_72) {
  const n = names.length;
  const R = new Array(n + 1).fill(0);
  const G = new Array(n + 1).fill(0);
  const B = new Array(n + 1).fill(0);
  const A = new Array(n + 1).fill(0);
  const labels = ['Background', ...names];

  for (let i = 0; i < n; i++) {
    // Golden-angle hue spacing gives well-separated colors across all 72 tracts.
    const h = ((i * 137.507764) % 360) / 60;
    const s = 0.78;
    const v = 0.92 - (i % 3) * 0.1;
    const c = v * s;
    const x = c * (1 - Math.abs((h % 2) - 1));
    const m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 1) [r, g, b] = [c, x, 0];
    else if (h < 2) [r, g, b] = [x, c, 0];
    else if (h < 3) [r, g, b] = [0, c, x];
    else if (h < 4) [r, g, b] = [0, x, c];
    else if (h < 5) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    R[i + 1] = Math.round((r + m) * 255);
    G[i + 1] = Math.round((g + m) * 255);
    B[i + 1] = Math.round((b + m) * 255);
    A[i + 1] = 255;
  }
  return { R, G, B, A, labels };
}
