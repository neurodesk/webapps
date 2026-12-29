// DOM-independent configuration, unit-tested under Node (test/config.test.js).
import manifest from '../../../models/disconnectome.manifest.json' with { type: 'json' };

export const APP = Object.freeze({ id: 'disconnectome' });

const asset = (filename) => {
  const entry = manifest.assets.find((item) => item.filename === filename);
  if (!entry) throw new Error(`Not in the disconnectome manifest: ${filename}`);
  // The revision is baked into base_url, so a changed asset is a changed URL and the browser
  // cache can never serve a stale atlas under a new manifest.
  return Object.freeze({ ...entry, url: manifest.base_url + entry.filename });
};

/** The selectable atlases, each pairing the TVX the numbers come from with the decimated TRX
 *  drawn on screen, in the order they are offered. */
export const ATLASES = Object.freeze(manifest.atlases.map((entry) => Object.freeze({
  id: entry.id,
  label: entry.label,
  bundles: entry.bundles,
  tvx: Object.freeze({ ...asset(entry.tvx), label: entry.label }),
  trx: asset(entry.trx),
  source: Object.freeze({ ...entry.source }),
  default: entry.default === true,
})));

export const DEFAULT_ATLAS = ATLASES.find((atlas) => atlas.default) ?? ATLASES[0];

// Examples live in examples.json, the catalog's own contract; the shared
// nd-example-selector downloads and checksums them.

export const GRID = Object.freeze({ ...manifest.grid });

/** Load-bearing 3D clip plane: opens the opaque volume render so internal bundles are visible,
 *  with a fully transparent plane colour so NiiVue does not draw a magenta slab across the brain. */
export const CLIP_PLANES = Object.freeze([Object.freeze([0.1, 180, 20])]);
export const CLIP_PLANE_COLOR = Object.freeze([0, 0, 0, 0]);

/** The backdrop for a lesion dropped without its anatomical scan: the pinned copy ANTs and
 *  Greedy offer, not a bundled one, since the site may not carry NIfTI. */
export const TEMPLATE = Object.freeze({
  url: 'https://huggingface.co/datasets/neurodeskorg/webapps/resolve/544f1362f367355e61a85e0694f5075aba2792b6/reg/templates/MNI152_T1_1mm_brain.nii.gz',
  name: 'MNI152_T1_1mm_brain.nii.gz',
  bytes: 3219212,
  sha256: '32d5be33460f995a5d305507053c8862c823d9ca6bfb543381308df14590f212',
});

const LESION_RANK = Object.freeze({
  binary: 0,
  discrete: 1,
  probabilistic: 2,
  empty: 3,
  continuous: 4,
  invalid: 5,
});

const LESION_NAME_TOKEN = /(^|[-_.\s])(lesion|mask|roi)($|[-_.\s])/i;

/** Which files a dropped selection should be treated as: when voxel inspections are provided,
 *  a binary or discrete mask wins over a continuous anatomical scan regardless of file size
 *  (e.g. uncompressed .nii mask vs gzipped .nii.gz T1). Falls back to filename tokens and size. */
export function assignInputs(files, inspections = null) {
  const images = files.filter((file) => /\.nii(\.gz)?$/i.test(file.name));
  if (!images.length) return { error: 'Choose a .nii or .nii.gz lesion map.' };
  if (images.length > 2) return { error: 'Choose one lesion map and at most one anatomical image or DICOM series.' };
  if (images.length === 1) return { lesion: images[0], anatomical: null };

  if (Array.isArray(inspections) && inspections.length === 2) {
    const rank0 = LESION_RANK[inspections[0]?.kind] ?? 5;
    const rank1 = LESION_RANK[inspections[1]?.kind] ?? 5;
    if (rank0 !== rank1) {
      return rank0 < rank1
        ? { lesion: images[0], anatomical: images[1] }
        : { lesion: images[1], anatomical: images[0] };
    }
  }

  const byName = images.filter((file) => LESION_NAME_TOKEN.test(file.name.replace(/\.nii(\.gz)?$/i, '')));
  const lesion = byName.length === 1 ? byName[0] : [...images].sort((a, b) => a.size - b.size)[0];
  const anatomical = images.find((file) => file !== lesion) ?? null;
  return { lesion, anatomical };
}

/** Bundles at or above the threshold, worst first: what the viewer draws and the summary counts. */
export function damagedBundles(tracts, fractions, threshold) {
  const rows = [];
  for (let i = 0; i < tracts.length; i += 1) {
    const fraction = fractions[i];
    // NaN means the bundle has no streamlines in the volume: no data, so it is not drawn.
    if (Number.isNaN(fraction) || fraction < threshold) continue;
    rows.push({ name: tracts[i], fraction });
  }
  return rows.sort((a, b) => b.fraction - a.fraction);
}
