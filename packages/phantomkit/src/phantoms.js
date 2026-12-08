import calibrationData from './calibration-data.json' with { type: 'json' };

export const UPSTREAM_REPO = 'Australian-Imaging-Service/phantomkit';
export const UPSTREAM_COMMIT = '22aae4e1df118824ce66e9b4803070d164155763';
export const UPSTREAM_RAW_BASE = `https://raw.githubusercontent.com/${UPSTREAM_REPO}/${UPSTREAM_COMMIT}/template_data`;
export const HF_DATASET_COMMIT = '148479cd86aa4f8c40f6d20b52e02f0673c885da';
export const HF_EXAMPLES_BASE = `https://huggingface.co/datasets/neurodeskorg/webapps/resolve/${HF_DATASET_COMMIT}/examples/phantomkit`;

function letterRange(startChar, endChar) {
  const out = [];
  for (let code = startChar.charCodeAt(0); code <= endChar.charCodeAt(0); code += 1) {
    out.push(String.fromCharCode(code));
  }
  return out;
}

const SPIRIT_VIALS = [...letterRange('A', 'T'), 'Noise'];
const PHANTOM_120E_VIALS = [...letterRange('A', 'X'), 'Noise'];
const PET_VIALS = letterRange('A', 'E');

function buildVialUrls(phantomId, vials) {
  return vials.map((vial) => ({
    vial,
    name: `${vial}.nii.gz`,
    url: `${UPSTREAM_RAW_BASE}/${phantomId}/VialsLabelled/${vial}.nii.gz`,
  }));
}

export const PHANTOMS = {
  '120E': {
    id: '120E',
    label: 'Gold Standard Phantom 120E (MRI)',
    modality: 'mri',
    templateUrl: `${HF_EXAMPLES_BASE}/gsp-120e-t1/120E_ImageTemplate.nii.gz`,
    templateName: '120E_ImageTemplate.nii.gz',
    maskUrl: null,
    vials: PHANTOM_120E_VIALS,
    vialAssets: buildVialUrls('120E', PHANTOM_120E_VIALS),
    adcVials: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X'],
    relaxometryGroups: [
      ['D', 'K'],
      ['B', 'L'],
      ['J', 'M'],
      ['I', 'N'],
      ['H', 'O'],
      ['P', 'W'],
      ['Q', 'X'],
      ['G', 'R'],
      ['F', 'S'],
      ['E', 'T'],
      ['A', 'U'],
      ['C', 'V'],
    ],
  },
  SPIRIT: {
    id: 'SPIRIT',
    label: 'SPIRIT Phantom (MRI)',
    modality: 'mri',
    templateUrl: `${HF_EXAMPLES_BASE}/spirit-t1/SPIRIT_ImageTemplate.nii.gz`,
    templateName: 'SPIRIT_ImageTemplate.nii.gz',
    maskUrl: null,
    vials: SPIRIT_VIALS,
    vialAssets: buildVialUrls('SPIRIT', SPIRIT_VIALS),
    adcVials: ['E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'],
    relaxometryGroups: [
      ['S'],
      ['D', 'P'],
      ['M'],
      ['C', 'N'],
      ['B', 'T'],
      ['A', 'R'],
      ['O'],
      ['Q'],
    ],
  },
  PET: {
    id: 'PET',
    label: 'NEMA PET Phantom (PET)',
    modality: 'pet',
    templateUrl: `${HF_EXAMPLES_BASE}/nema-pet/PET_ImageTemplate.nii.gz`,
    templateName: 'PET_ImageTemplate.nii.gz',
    maskUrl: `${UPSTREAM_RAW_BASE}/PET/ImageTemplate_mask.nii.gz`,
    maskName: 'PET_ImageTemplate_mask.nii.gz',
    vials: PET_VIALS,
    vialAssets: buildVialUrls('PET', PET_VIALS),
    adcVials: [],
    relaxometryGroups: [],
  },
};

export function getPhantomSpec(phantomId) {
  const key = String(phantomId || '120E').toUpperCase();
  const spec = PHANTOMS[key];
  if (!spec) {
    throw new Error(`Unknown phantom '${phantomId}'. Expected one of: ${Object.keys(PHANTOMS).join(', ')}`);
  }
  return spec;
}

export function listPhantomIds() {
  return Object.keys(PHANTOMS);
}

export function getVialFormulations(phantomId) {
  const spec = getPhantomSpec(phantomId);
  const config = calibrationData.phantomConfig[spec.id] || {};
  const map = new Map();
  for (const [formulation, vialList] of Object.entries(config)) {
    for (const vial of vialList) {
      const key = vial.toUpperCase();
      const existing = map.get(key);
      map.set(key, existing ? `${existing} / ${formulation}` : formulation);
    }
  }
  return map;
}

// Perceptually distinct categorical RGB palette (25 entries) for NiiVue label overlays.
const VIAL_PALETTE = [
  [230, 57, 70],
  [244, 162, 97],
  [233, 196, 106],
  [42, 157, 143],
  [38, 70, 83],
  [69, 123, 157],
  [168, 218, 220],
  [106, 76, 147],
  [255, 89, 94],
  [255, 202, 58],
  [138, 201, 38],
  [25, 130, 196],
  [181, 131, 141],
  [229, 152, 155],
  [109, 104, 117],
  [0, 180, 216],
  [144, 224, 239],
  [247, 127, 0],
  [214, 40, 40],
  [128, 185, 24],
  [114, 9, 183],
  [247, 37, 133],
  [76, 201, 240],
  [67, 97, 238],
  [158, 158, 158],
];

/**
 * Build a NiiVue label colormap object for the combined integer-labeled vial atlas.
 * Label 0 is transparent background; labels 1..N map to spec.vials[0..N-1].
 */
export function buildVialLabelColormap(phantomId) {
  const spec = getPhantomSpec(phantomId);
  const formulations = getVialFormulations(spec.id);
  const R = [0];
  const G = [0];
  const B = [0];
  const A = [0];
  const I = [0];
  const labels = ['Background'];

  spec.vials.forEach((vial, index) => {
    const isNoise = vial.toLowerCase() === 'noise';
    const [r, g, b] = isNoise ? [180, 180, 180] : VIAL_PALETTE[index % VIAL_PALETTE.length];
    R.push(r);
    G.push(g);
    B.push(b);
    A.push(isNoise ? 140 : 210);
    I.push(index + 1);
    const form = formulations.get(vial.toUpperCase());
    labels.push(form ? `${vial} (${form})` : vial);
  });

  return { R, G, B, A, I, labels };
}
