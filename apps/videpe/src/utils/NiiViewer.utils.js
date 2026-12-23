import { isMeshExt, isDicomExtension } from '@niivue/niivue';
import { CONNECTOME_EXTENSIONS } from '@/utils/imagingFormats';

// ─── Constants ──────────────────────────────────────────────────────────────

// Fixed id of the imaging loading toast, so its loading/success/error states update in place
// rather than stacking. Shared by PatientView, which shows it from the drop while the files are
// read (e.g. a DICOM series converted to NIfTI), and NiiViewer, which takes it over once mounted.
export const NII_LOADING_TOAST_ID = 'nii-viewer-loading';

const ANAT_BIDS_SUFFIXES = new Set([
  'T1w',
  'T2w',
  'FLAIR',
  'PDw',
  'T1map',
  'T2map',
  'T2star',
  'T1rho',
  'PD',
  'FLASH',
  'angio',
  'inplaneT1',
  'inplaneT2',
  'MTR',
  'MTsat',
  'MTS',
  'MPM',
]);

// Single source of truth for type → default colormap mapping.
export const TYPE_COLORMAP_DEFAULTS = {
  MRI: 'gray',
  PET: 'turbo',
  CT: 'ct_skull',
  SPECT: 'magma',
  'Electrical Source Imaging': 'inferno',
  DSEG: 'randomised',
};

// White matter segmentations are usually a single-label mask, which looks cleaner as plain white
// than as one random color. 'wm' only matches as a standalone token (e.g. 'label-WM', 'wm_seg'),
// so multi-label files like FreeSurfer's 'wmparc' keep the DSEG colormap.
const WHITE_MATTER_PATTERN = /(^|[^a-z])wm([^a-z]|$)|white[^a-z]?matter/;

// Every other layer is identified by its file's blob: URL.
// The electrode connectome isn't loaded from a file — it's built in memory from EEG
// data — so it has no real URL. This fixed string stands in for one, letting the
// connectome be tracked, reordered, and deleted the same way as any other layer.
export const ELECTRODE_LAYER_URL = '__electrodes__';

// Same sentinel-URL pattern for the ESI source-power connectome/volume layer.
export const ESI_LAYER_URL = '__esi-source-power__';

// Connectome node/edge scale defaults — exported so ImagingControls can mark each slider's
// reset point without the marker and the actual default drifting apart from each other.
export const DEFAULT_NODE_SCALE = 4;
export const DEFAULT_EDGE_SCALE = 0.5;

// Bounds for the connectome Node/Edge size sliders. Node radius = node.sizeValue (0-1, data-
// driven — see convertSourcePowersToConnectome) × nodeScale, so nodeScale is a plain multiplier,
// not a 0-1 fraction like opacity — this range just covers a sensible on-screen sphere size.
// Edge radius follows the same pattern from a typically-larger colorValue, hence the smaller range.
export const NODE_SCALE_STEP = 0.1;
export const NODE_SCALE_MIN = NODE_SCALE_STEP; // 0 makes NiiVue drop the mesh's 3D render entirely, not just shrink nodes to invisible
export const NODE_SCALE_MAX = 10;
export const EDGE_SCALE_STEP = 0.05;
export const EDGE_SCALE_MIN = EDGE_SCALE_STEP; // same NiiVue quirk as NODE_SCALE_MIN
export const EDGE_SCALE_MAX = 4;

// The colormaps a layer card's dropdown offers
export const COLORMAP_OPTIONS = [
  { value: 'gray', label: 'Grayscale' },
  { value: 'viridis', label: 'Viridis' },
  { value: 'cividis', label: 'Cividis' },
  { value: 'inferno', label: 'Inferno' },
  { value: 'magma', label: 'Magma' },
  { value: 'mako', label: 'Mako' },
  { value: 'rocket', label: 'Rocket' },
  { value: 'turbo', label: 'Turbo' },
  { value: 'ct_skull', label: 'CT Skull' },
  { value: 'ct_head', label: 'CT Head' },
  { value: 'random', label: 'Random (NiiVue preset)' },
  { value: 'randomised', label: 'Random (reshuffled each time)' },
];

// Mesh X-ray default — the starting value for a scene's first mesh/connectome. Exported for the
// same reason as the scale defaults above: ImagingControls' double-click reset uses it.
export const DEFAULT_MESH_XRAY = 0.3;

// The ESI's lower threshold default, as a fraction of its range. Never 0 (see getInitialLayerSettings)
export const DEFAULT_ESI_CAL_MIN = 0.4;

/**
 * Whether a file is a connectome file (.jcon/.json), by its name's extension.
 *
 * @param   {string}   filename  The file's name, e.g. 'network.jcon'
 * @return  {boolean}            Whether it ends in one of CONNECTOME_EXTENSIONS (case-insensitive)
 */
const isConnectomeFileName = (filename) =>
  CONNECTOME_EXTENSIONS.some((ext) => filename.toLowerCase().endsWith(ext));

// Volumes always render through a fixed 256-entry LUT texture, so a random per-label colormap
// is capped at 256 distinct labels. Each of the 256 slots gets the color of whichever label
// value would normalize to that slot (inverting NiiVue's own value->slot formula), so a label
// gets a consistent color instead of a gradient bleeding into its neighbors.
export const MAX_RANDOM_COLORMAP_LABELS = 256;

// ─── Layer type detection + default settings ────────────────────────────────

/**
 * Detects imaging modality from a filename using BIDS suffix first, then keyword fallback.
 *
 * @param   {string}  filename  The file's name, including its extension(s)
 * @return  {{type: string, subtype: (string|null)}}  type is 'ANAT', 'PET', 'SPECT', 'CT',
 *          'FUNC' or 'DSEG', or nameWithoutExtension for unknowns. subtype is
 *          nameWithoutExtension for every match (e.g. 'sub-01_T1w'), so files are
 *          distinguishable in the UI, and null for unknowns
 */
export const detectVolumeType = (filename) => {
  // Strip everything from the first '.' onward (handles .nii.gz, .dcm, etc.)
  const dotIndex = filename.indexOf('.');
  const nameWithoutExtension = dotIndex === -1 ? filename : filename.slice(0, dotIndex);
  const lastSegment = nameWithoutExtension.split('_').at(-1);
  const lower = filename.toLowerCase();

  // Pass 1: BIDS suffix (case-sensitive) — all use nameWithoutExtension as subtype for consistency
  if (ANAT_BIDS_SUFFIXES.has(lastSegment)) return { type: 'ANAT', subtype: nameWithoutExtension };
  if (lastSegment === 'pet') return { type: 'PET', subtype: nameWithoutExtension };
  if (lastSegment === 'spect') return { type: 'SPECT', subtype: nameWithoutExtension };
  if (lastSegment === 'ct') return { type: 'CT', subtype: nameWithoutExtension };
  if (lastSegment === 'bold') return { type: 'FUNC', subtype: nameWithoutExtension };
  if (lastSegment === 'dseg') return { type: 'DSEG', subtype: nameWithoutExtension };

  // Pass 2: keyword fallback (case-insensitive, for non-BIDS filenames) — use nameWithoutExtension as subtype so files are distinguishable in the UI
  // Bare 'seg'/'aseg' only match as standalone tokens, so joined words like 'phaseGRE' (ph-aseg-re) don't trigger it
  if (/atlas|dseg|segm|parc|label|(^|[^a-z])a?seg([^a-z]|$)/.test(lower))
    return { type: 'DSEG', subtype: nameWithoutExtension }; // do DSEG one first as dseg is often addtional to other keywords ,e.g. t1 and should overrule those
  if (/t1|t2|flair|mri|mprage|mp2rage|bravo/.test(lower))
    return { type: 'ANAT', subtype: nameWithoutExtension };
  if (/pet|fdg/.test(lower)) return { type: 'PET', subtype: nameWithoutExtension };
  if (/spect|siscom/.test(lower)) return { type: 'SPECT', subtype: nameWithoutExtension };
  if (/ct|os|bones/.test(lower)) return { type: 'CT', subtype: nameWithoutExtension };
  if (/func|epi|bold/.test(lower)) return { type: 'FUNC', subtype: nameWithoutExtension };

  return { type: nameWithoutExtension, subtype: null };
};

/**
 * Strips the extension(s) from a filename for use as a mesh layer's subtype — mirrors
 * detectVolumeType's nameWithoutExtension so a mesh card reads e.g. "Mesh - cortex".
 *
 * @param   {string}  filename  The file's name, e.g. 'cortex.surf.gii'
 * @return  {string}            Everything before the first '.', e.g. 'cortex'
 */
const nameWithoutExtension = (filename) => {
  const dotIndex = filename.indexOf('.');
  return dotIndex === -1 ? filename : filename.slice(0, dotIndex);
};

/**
 * True for layers backed by an entry in nv.volumes (not connectomes/meshes, which live in
 * nv.meshes). Used to index into nv.volumes and to decide reorderability: only volumes are
 * reorderable, since meshes/connectomes have no z-order and are pinned to the bottom. The ESI
 * layer follows its current kind — 'volume' in Volume mode, 'connectome' in Connectome mode.
 *
 * @param   {Object}   layer  The layer, with an optional `kind` ('connectome', 'mesh', ...)
 * @return  {boolean}         Whether the layer is an image volume
 */
export const isImageVolumeLayer = (layer) => layer.kind !== 'connectome' && layer.kind !== 'mesh';

/**
 * Default colormap for a layer: by type, with white matter DSEG layers overridden to gray.
 *
 * @param   {Object}  layer  The layer, with its detected `type` and `subtype`
 * @return  {string}         The NiiVue colormap name, 'gray' for types without a default
 */
const getDefaultColormap = (layer) => {
  if (layer.type === 'DSEG' && WHITE_MATTER_PATTERN.test(layer.subtype?.toLowerCase() ?? ''))
    return 'gray';
  return TYPE_COLORMAP_DEFAULTS[layer.type] ?? 'gray';
};

/**
 * Returns default display settings, one per layer. Settings are keyed by the layer's url
 * (not array position, which shifts as layers are added/reordered).
 * Called only by layerState.js, the one place layer defaults are created.
 *
 * @param   {Object[]}  layers             The layers to create settings for
 * @param   {number}    [startIndex]       Where `layers` starts among all loaded layers, so only
 *                                         the very first layer overall gets full opacity.
 *                                         Defaults to 0
 * @param   {boolean}   isEsiVolumeMode    Whether the ESI layer shows as a volume (true) or a
 *                                         connectome (false). Also makes every layer except the
 *                                         first start at 0.9 opacity instead of 0.6
 * @param   {number}    [currentMeshXRay]  Seeds the meshXRay field: DEFAULT_MESH_XRAY (the
 *                                         default) for a scene's first mesh/connectome, or the
 *                                         scene's current value when appending to an
 *                                         already-populated scene
 * @return  {Object[]}                     One settings object per layer, in the same order
 */
export const getInitialLayerSettings = (
  layers,
  startIndex = 0,
  isEsiVolumeMode,
  currentMeshXRay = DEFAULT_MESH_XRAY
) =>
  layers.map((layer, index) => ({
    url: layer.url, // identifier to link this settings entry to its layer, since array position can shift
    visible: true, // eye-toggle state — hidden layers get their opacity forced to 0 downstream
    expanded: false, // whether the layer's card is open — one at a time (kept by layerState.js)
    opacity:
      startIndex + index === 0
        ? 1.0 // first loaded layer is fully opaque, others slightly transparent by default
        : isEsiVolumeMode
          ? 0.9 // Esi Volumes are more opaque than other layers
          : 0.6,
    meshXRay: currentMeshXRay, // shared across all mesh/connectome layers
    nodeScale: DEFAULT_NODE_SCALE, // connectome-only — radius multiplier for node spheres, per-layer (unlike meshXRay)
    edgeScale: DEFAULT_EDGE_SCALE, // connectome-only — radius multiplier for edge tubes, per-layer (unlike meshXRay)
    colormap: getDefaultColormap(layer), // NiiVue colormap key, defaulted by modality
    invert: false, // flips the colormap direction (dark-to-light vs light-to-dark)
    showColorbar: false, // whether this layer's colorbar legend is drawn on the canvas
    ...(layer.url === ESI_LAYER_URL ? { isEsiVolume: isEsiVolumeMode } : {}), // ESI layer's Connectome/Volume mode toggle
    // The Threshold slider's floor always allows dragging down to 0 (so users can always
    // see every power value, however low — see getCalBounds in NiiViewer.jsx), but the
    // ESI layer starts higher, to show only the strongest sources. It can't default to 0
    // either: NiiVue's transparent-below-threshold shader ramp only kicks in when
    // cal_min > 0, so a literal 0 would leave the whole ESI volume opaque on first render.
    // Other volumes have no such shader quirk, so they default to showing everything (0)
    // with no thresholding.
    cal_min: layer.url === ESI_LAYER_URL ? DEFAULT_ESI_CAL_MIN : 0,
    cal_max: 1,
    ...(layer.url === ELECTRODE_LAYER_URL ? { electrodeDisplayMode: 'none' } : {}), // Electrodes layer's display-mode dropdown
  }));

const isBoolean = (value) => typeof value === 'boolean';
const isBetween = (min, max) => (value) =>
  typeof value === 'number' && value >= min && value <= max;

// The settings a scene can give a layer, and the values each can have: those its card's controls
// can show
const SETTING_CHECKS = {
  visible: isBoolean,
  expanded: isBoolean,
  opacity: isBetween(0, 1),
  colormap: (value) => COLORMAP_OPTIONS.some((option) => option.value === value),
  invert: isBoolean,
  showColorbar: isBoolean,
  cal_min: isBetween(0, 1),
  cal_max: isBetween(0, 1),
  meshXRay: isBetween(0, 1),
  nodeScale: isBetween(NODE_SCALE_MIN, NODE_SCALE_MAX),
  edgeScale: isBetween(EDGE_SCALE_MIN, EDGE_SCALE_MAX),
  isEsiVolume: isBoolean, // ESI only
  electrodeDisplayMode: (value) => typeof value === 'string', // electrodes only: 'none', 'voltage' or a metric of the electrodes (checked by PatientView, which knows them)
};

/**
 * The usable part of a layer's settings in a scene file, which can be edited by hand: unknown
 * settings and values out of range are left out, so the layer gets its default for those.
 *
 * @param   {Object}  [settings]  e.g. { colormap: 'inferno', opacity: 0.5 }
 * @return  {Object}              The valid ones, {} when there are none
 */
export function cleanLayerSettings(settings) {
  const cleaned = Object.fromEntries(
    Object.entries(settings ?? {}).filter(([key, value]) => SETTING_CHECKS[key]?.(value))
  );
  // A lower threshold above the upper one: leave out both, as there's no telling which is wrong
  if (cleaned.cal_min > cleaned.cal_max) {
    delete cleaned.cal_min;
    delete cleaned.cal_max;
  }
  return cleaned;
}

/**
 * The settings of a layer that go in a scene: those its card has controls for.
 *
 * @param   {Object}  layer     The layer
 * @param   {Object}  settings  All its settings (see getInitialLayerSettings)
 * @return  {Object}            The ones to save, readable by cleanLayerSettings
 */
export function getSavedLayerSettings(layer, settings) {
  const keys = ['visible'];
  if (settings.expanded) keys.push('expanded'); // only one card is open, so left out of the others
  if (isImageVolumeLayer(layer)) {
    keys.push('opacity', 'colormap', 'invert', 'showColorbar', 'cal_min', 'cal_max');
  } else {
    keys.push('meshXRay');
  }
  if (layer.kind === 'connectome') keys.push('nodeScale', 'edgeScale');
  if (layer.url === ELECTRODE_LAYER_URL) keys.push('electrodeDisplayMode', 'showColorbar');
  // The ESI has a threshold as a connectome too (as a volume it's already in the list)
  if (layer.url === ESI_LAYER_URL) keys.push('isEsiVolume', 'cal_min', 'cal_max');
  return Object.fromEntries(keys.map((key) => [key, settings[key]]));
}

// ─── Colormaps, thresholds + colorbars ──────────────────────────────────────

/**
 * NiiVue cal_min/cal_max values depend on the specific volume/source-power data values, so a
 * percentile 0-1 slider value would be meaningless applied directly. getCalBounds() resolves a
 * layer's actual bounds so a fraction can be converted to a real value (see fractionToCalValue).
 *
 * @param   {Object}  layer            The layer; ESI layers carry their own boundMin/boundMax
 * @param   {Object}  [nvVolume]       The layer's loaded NiiVue volume (NVImage), whose
 *                                     global_min/max or robust_min/max are used otherwise
 * @param   {string}  [colormapValue]  The layer's colormap; 'randomised' uses the global range
 *                                     so every label index gets its own color
 * @return  {{boundMin: number, boundMax: number}}  The range a 0-1 fraction maps onto
 *          (0-1 while nvVolume isn't loaded yet)
 */
export function getCalBounds(layer, nvVolume, colormapValue) {
  // for ESI layers use the predetermined bounds calculated for that layer
  if (layer.url === ESI_LAYER_URL) {
    return { boundMin: layer.boundMin, boundMax: layer.boundMax };
  }
  // if colormap is random, use the global_min/max to set the cal_min/max to ensure each index gets a random number
  if (colormapValue === 'randomised') {
    return { boundMin: nvVolume?.global_min ?? 0, boundMax: nvVolume?.global_max ?? 1 };
  }
  // for all the other colormaps it is better to use the robost_min/max to avoid blown out values
  return { boundMin: nvVolume?.robust_min ?? 0, boundMax: nvVolume?.robust_max ?? 1 };
}

/**
 * Converts a 0-1 Threshold-slider fraction into a real cal_min/cal_max value within
 * [boundMin, boundMax].
 *
 * @param   {number}  fraction  The slider value, 0-1
 * @param   {number}  boundMin  The lower bound, from getCalBounds
 * @param   {number}  boundMax  The upper bound, from getCalBounds
 * @return  {number}            The value to set as cal_min/cal_max
 */
export function fractionToCalValue(fraction, boundMin, boundMax) {
  return boundMin + fraction * (boundMax - boundMin);
}

// Source - https://stackoverflow.com/a/9493060
// Posted by Mohsen, modified by community. See post 'Timeline' for change history
// Retrieved 2026-09-17, License - CC BY-SA 4.0
/**
 * Converts an HSL color value to RGB. Conversion formula
 * adapted from https://en.wikipedia.org/wiki/HSL_color_space.
 * Assumes h, s, and l are contained in the set [0, 1] and
 * returns r, g, and b in the set [0, 255].
 *
 * @param   {number}  h       The hue
 * @param   {number}  s       The saturation
 * @param   {number}  l       The lightness
 * @return  {Array}           The RGB representation
 */
function hslToRgb(h, s, l) {
  let r, g, b;

  if (s === 0) {
    r = g = b = l; // achromatic
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hueToRgb(p, q, h + 1 / 3);
    g = hueToRgb(p, q, h);
    b = hueToRgb(p, q, h - 1 / 3);
  }

  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

/**
 * Helper for hslToRgb: converts one color channel's hue to its RGB component value.
 *
 * @param   {number}  p  The lower bound derived from the lightness and saturation
 * @param   {number}  q  The upper bound derived from the lightness and saturation
 * @param   {number}  t  The hue, offset per channel (+1/3 red, -1/3 blue), wrapped into [0, 1]
 * @return  {number}     The channel value in [0, 1]
 */
function hueToRgb(p, q, t) {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

/**
 * Builds a NiiVue colormap that gives each integer label in [minIndex, maxIndex] its own random,
 * fully saturated color, spread over the LUT slots as described at MAX_RANDOM_COLORMAP_LABELS.
 *
 * @param   {number}  minIndex  The lowest label value (the volume's global_min)
 * @param   {number}  maxIndex  The highest label value (the volume's global_max)
 * @return  {{R: number[], G: number[], B: number[], I: number[]}}  The colormap for
 *          nv.addColormap: one R/G/B value (0-255) per LUT slot, with I holding the slot indices
 */
export function makeRandomColormap(minIndex, maxIndex) {
  const nLabels = maxIndex - minIndex + 1;
  // assign as many colours as there are indices
  const labelColors = Array.from({ length: nLabels }, () => hslToRgb(Math.random(), 1, 0.5));

  const R = [];
  const G = [];
  const B = [];
  const I = [];
  // divide the range [minIndex, maxIndex] into 256 spots and assign for each spot the color value that is closest
  for (let lutSlot = 0; lutSlot < MAX_RANDOM_COLORMAP_LABELS; lutSlot++) {
    // work out which raw label value this LUT texel should show
    const labelValue = Math.round(minIndex + (lutSlot / 255) * (maxIndex - minIndex));
    // convert that raw label value back into a 0-based index into labelColors
    const labelColorIndex = labelValue - minIndex;
    const [red, green, blue] = labelColors[labelColorIndex];
    R.push(red);
    G.push(green);
    B.push(blue);
    I.push(lutSlot);
  }
  return { R, G, B, I };
}

/**
 * Applies a colormap to a loaded volume. 'randomised' is registered as a one-off named colormap
 * per volume (nv.setColormap only resolves by name); everything else goes straight through as a
 * real NiiVue colormap name.
 *
 * @param   {Object}  nv             The Niivue instance
 * @param   {Object}  nvVolume       The NiiVue volume (NVImage) to color
 * @param   {string}  colormapValue  A NiiVue colormap name, or 'randomised'
 */
export function applyColormap(nv, nvVolume, colormapValue) {
  if (colormapValue === 'randomised') {
    const colormapKey = `randomised-${nvVolume.id}`;
    nv.addColormap(colormapKey, makeRandomColormap(nvVolume.global_min, nvVolume.global_max));
    nv.setColormap(nvVolume.id, colormapKey);
  } else {
    nv.setColormap(nvVolume.id, colormapValue);
  }
}

/**
 * NiiVue's own colorbar-drawing logic only ever checks a volume/mesh's colorbarVisible flag,
 * never its opacity or visibility. This caused the bug that a hidden layer still showed
 * the colorbar if it was toggled. isAnyColorbarActive is a scene wide master switch that checks
 * if both the showColorbar toggle and the visibility toggle are active at the same time for any
 * layer. If not, the NiiVue global show colorbar setting is deactivated.
 *
 * @param   {Object[]}  layerSettings  The layers' settings, with `showColorbar` and `visible`
 * @return  {boolean}                  Whether any visible layer wants its colorbar shown
 */
export function isAnyColorbarActive(layerSettings) {
  return layerSettings.some((layerSetting) => layerSetting.showColorbar && layerSetting.visible);
}

// ─── Syncing layers into NiiVue ─────────────────────────────────────────────

/**
 * A layer's volume in nv.volumes, or undefined while it isn't loaded. Looked up by url: a file's
 * volume keeps its layer's url, and only the ESI volume has its raw bytes as url.
 *
 * @param   {Object}  nv     The Niivue instance
 * @param   {Object}  layer  An image-volume layer
 * @return  {Object|undefined}
 */
const findNvVolume = (nv, layer) =>
  nv.volumes.find((volume) =>
    layer.url === ESI_LAYER_URL ? typeof volume.url !== 'string' : volume.url === layer.url
  );

/**
 * Puts nv.volumes in the order of the layers. The order decides which volume is drawn on top,
 * and the settings are applied by position (see selectNvVolumeIndex). Volumes load at
 * different times, so one can end up at the wrong place. Does nothing when the order is right.
 *
 * @param   {Object}    nv      The Niivue instance
 * @param   {Object[]}  layers  All layers, in card order; those without a loaded volume are skipped
 */
export function orderNvVolumes(nv, layers) {
  layers
    .filter(isImageVolumeLayer)
    .map((layer) => findNvVolume(nv, layer))
    .filter(Boolean)
    .forEach((volume, index) => {
      if (nv.volumes[index] !== volume) nv.setVolume(volume, index);
    });
}

const batchedGlUpdateState = new WeakMap();

/**
 * Defers redundant NiiVue `updateGLVolume()` calls inside a batch (such as loading multiple
 * volumes and applying each layer's colormap/opacity) so 3D texture uploads and Sobel gradients
 * run once at the end instead of 10+ times. Safe under concurrent/nested batches via refcounting.
 *
 * @template T
 * @param   {Object}             nv  The Niivue instance
 * @param   {() => Promise<T>|T} fn  Batch body
 * @return  {Promise<T>}
 */
export async function withBatchedGlVolumeUpdate(nv, fn, { timeoutMs = 30_000 } = {}) {
  if (!nv || typeof nv.updateGLVolume !== 'function') {
    return await fn();
  }
  let state = batchedGlUpdateState.get(nv);
  if (!state) {
    state = {
      depth: 0,
      hasOwn: Object.prototype.hasOwnProperty.call(nv, 'updateGLVolume'),
      original: nv.updateGLVolume,
      dirty: false,
      released: false,
    };
    batchedGlUpdateState.set(nv, state);
    nv.updateGLVolume = () => {
      state.dirty = true;
    };
  }
  const restore = (shouldFlush) => {
    if (state.released) return;
    state.released = true;
    batchedGlUpdateState.delete(nv);
    if (state.hasOwn) {
      nv.updateGLVolume = state.original;
    } else {
      delete nv.updateGLVolume;
    }
    if (shouldFlush) {
      nv.updateGLVolume();
    }
  };
  state.depth += 1;
  let timer = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      restore(state.dirty);
    }, timeoutMs);
  }
  let succeeded = false;
  try {
    const result = await fn();
    succeeded = true;
    return result;
  } finally {
    if (timer !== null) clearTimeout(timer);
    state.depth -= 1;
    if (state.depth === 0) {
      if (!state.released) {
        restore(succeeded || state.dirty);
      } else if (succeeded) {
        nv.updateGLVolume();
      }
    }
  }
}

/**
 * Loads only new image volumes into nv (existing ones stay) and applies all settings.
 * Connectome/mesh layers are excluded — they're tracked separately by the build effects. So is
 * loading the ESI volume, but its settings are applied here too once it's there.
 *
 * @param   {Object}    nv             The Niivue instance
 * @param   {Object[]}  layers         The image-volume layers. Those not in nv.volumes are loaded
 * @param   {Object[]}  layerSettings  The settings for `layers`, matching them 1:1 by index
 * @return  {Promise<void>}            Resolves once the new volumes are loaded and redrawn
 */
export async function syncVolumesAndApplySettings(nv, layers, layerSettings) {
  await withBatchedGlVolumeUpdate(nv, async () => {
    const newLayers = layers.filter(
      (layer) => layer.url !== ESI_LAYER_URL && !findNvVolume(nv, layer)
    );
    if (newLayers.length > 0) {
      if (nv.volumes.length === 0) {
        await nv.loadVolumes(newLayers);
      } else {
        await nv.addVolumesFromUrl(newLayers);
      }
      // nv now has its own copy of the data — the blob: URL is redundant, so free it now.
      revokeLayerUrls(newLayers);
    }

    layerSettings.forEach((layerSetting, i) => {
      const nvVolume = findNvVolume(nv, layers[i]);
      if (!nvVolume) return; // the ESI volume is still loading
      const index = nv.volumes.indexOf(nvVolume);
      if (layerSetting.colormap === 'randomised' || nvVolume.colormap !== layerSetting.colormap) {
        applyColormap(nv, nvVolume, layerSetting.colormap);
      }
      nv.setOpacity(index, layerSetting.visible ? layerSetting.opacity : 0);
      if (layerSetting.invert) nvVolume.colormapInvert = true;
      // A hidden layer must not keep drawing its colorbar even if showColorbar is on — see
      // isAnyColorbarActive above.
      nvVolume.colorbarVisible = layerSetting.showColorbar && layerSetting.visible;
      // Applied after setColormap, same requirement as the ESI volume build effect below:
      // setColormap's internal updateGLVolume() re-triggers NiiVue's own cal_min/cal_max
      // auto-scan, which would otherwise silently overwrite these right after they're set.
      const { boundMin, boundMax } = getCalBounds(layers[i], nvVolume, layerSetting.colormap);
      nvVolume.cal_min = fractionToCalValue(layerSetting.cal_min, boundMin, boundMax);
      nvVolume.cal_max = fractionToCalValue(layerSetting.cal_max, boundMin, boundMax);
    });
    nv.opts.isColorbar = isAnyColorbarActive(layerSettings);
    // Single GL redraw runs when withBatchedGlVolumeUpdate unwinds.
  });
}

/**
 * Loads only new file meshes into nv (existing ones stay) and applies their card settings. Covers
 * surface meshes (.gii, .ply, …) and connectome files (.jcon/.json): NiiVue reads both as meshes.
 * Every mesh gets opacity/visibility and the scene-wide X-ray; a just-loaded connectome also gets
 * the card's node/edge size, since NiiVue builds it at the file's own sizes.
 *
 * @param   {Object}    nv                 The Niivue instance
 * @param   {Object[]}  meshLayers         The file-mesh layers: surface meshes and file connectomes
 * @param   {Object[]}  meshLayerSettings  The settings for `meshLayers`, matching them 1:1
 * @param   {Map<string, Object>}  meshMap  The file meshes already in the scene, keyed by their
 *          layer url; new meshes are added to it. Unlike volumes, nv.meshes can't be indexed
 *          positionally because it also holds connectome meshes built by the ESI/intracranial
 *          effects, so a url→mesh map is what distinguishes "already loaded" file meshes from
 *          new ones
 * @return  {Promise<void>}                Resolves once the new meshes are loaded and redrawn
 */
export async function syncMeshesAndApplySettings(nv, meshLayers, meshLayerSettings, meshMap) {
  if (meshLayers.length === 0) return; // no file meshes, so nothing to load or redraw

  // The cards whose mesh isn't in NiiVue yet: meshMap holds every mesh loaded by an earlier sync,
  // so this skips those instead of loading them twice.
  const newLayers = meshLayers.filter((layer) => !meshMap.has(layer.url));

  if (newLayers.length > 0) {
    // NiiVue picks the parser (.gii, .jcon, …) from the name's extension — a blob: url has none.
    // Resolves to one NiiVue mesh object per layer, in the same order as newLayers.
    const addedMeshes = await nv.addMeshesFromUrl(
      newLayers.map((layer) => ({ url: layer.url, name: layer.name }))
    );
    // Remember each loaded mesh under its card's url, so later syncs and settings can find it.
    newLayers.forEach((layer, i) => meshMap.set(layer.url, addedMeshes[i]));
    // NiiVue has its own copy of the file data now, so the blob: url's memory can be freed.
    revokeLayerUrls(newLayers);
  }

  // Apply each card's settings to its mesh, old and new alike — this runs on every sync. `index`
  // matches meshLayerSettings, since both follow the card order.
  meshLayers.forEach((layer, index) => {
    const mesh = meshMap.get(layer.url);
    if (!mesh) return;
    const setting = meshLayerSettings[index];
    // A just-loaded connectome is built at the file's node/edge sizes and with its node labels: set
    // the card's sizes, hide the labels and rebuild it (updateMesh). Later slider drags go via handleSettingChange.
    if (layer.kind === 'connectome' && newLayers.includes(layer)) {
      mesh.nodeScale = setting.nodeScale;
      mesh.edgeScale = setting.edgeScale;
      // No node name labels: NiiVue lists every node's name, an unreadable wall of text for a
      // large connectome. Same as the generated connectomes (useElectrodeConnectome/useEsiLayer).
      mesh.showLegend = false;
      mesh.updateMesh(nv.gl);
    }

    mesh.opacity = setting.visible ? setting.opacity : 0; // a hidden card is drawn at opacity 0
    // meshXRay is one NiiVue option for the whole scene, not per mesh. NiiVue's default is 0, so
    // it's set here on load, or meshes render opaque while the slider shows DEFAULT_MESH_XRAY.
    nv.opts.meshXRay = setting.meshXRay;
  });
  nv.updateGLVolume(); // redraw once, after every mesh is updated
}

// ─── Files → layers ─────────────────────────────────────────────────────────

/**
 * A DICOM series is many files (one per slice) representing a single volume, not one file per
 * layer like every other supported format, so dropped .dcm files are pulled out and converted
 * as a group instead of going through the same one-file-to-one-layer map as everything else.
 * isDicomExtension is NiiVue's own check (ext.toUpperCase() === 'DCM'), which misses DICOM
 * files with no extension at all — common in PACS exports (e.g. "IM000001"). Those fall back
 * to a DICOM magic-bytes check instead; files with a real (non-.dcm) extension are trusted and
 * skip that fallback entirely, so the extra read only happens where it's actually needed.
 *
 * @param   {File}  file    The dropped or selected file
 * @return  {Promise<boolean>}  Whether the file is a DICOM file
 */
async function isDicomFile(file) {
  // Extension check
  const extension = file.name.split('.').pop() ?? '';
  if (isDicomExtension(extension)) return true; // extension says it's a DICOM file

  // split('.').pop() returns the whole filename unchanged when there's no '.' at all, so
  // extension === file.name means "no extension". Anything else is a real (non-.dcm)
  // extension, which we trust outright => not a DICOM file.
  if (extension !== file.name) return false;

  // If the file doesn't have an extension it could still be a DICOM file
  // DICOM magic bytes check:
  // DICOM files follow the "Part 10" medical image file format and have a fixed structure at the start of the file:
  // Bytes 0–127 (Preamble): 128 bytes usually set to 0x00 (ignored for file identification).
  // Bytes 128–131 (Magic Bytes): 4 bytes ASCII string
  // 132+ (Data Set): File meta information and encoded medical dataset elements.
  // byte offset:  0                                    128        132
  //               ———————————————————————————————————— —————————— ———————————————————
  //               │ 128-byte preamble (usually zeros) │  "DICM"  │  actual DICOM data...
  //               ———————————————————————————————————— —————————— ———————————————————
  const buf = await file.slice(128, 132).arrayBuffer();
  const bytes = new Uint8Array(buf);
  const magicBytes = String.fromCharCode(...bytes); // 'DICM'
  if (magicBytes === 'DICM') return true; // magicBytes indicate it is a DICOM file => return true

  // all DICOM checks failed => not a DICOM file
  return false;
}

/**
 * Runs dcm2niix (WASM, via @niivue/dicom-loader) on a group of .dcm files and turns each
 * resulting NIfTI into an image-volume layer, same shape as a regular file drop. dcm2niix
 * splits multiple series back out on its own, so a folder containing several series still
 * produces one layer per series.
 *
 * @param   {File[]}  dicomFiles  The DICOM files, possibly from several series
 * @return  {Promise<Object[]>}   One { url, name, type, subtype } layer per converted series,
 *                                its url a blob: URL to the NIfTI data
 */
async function dicomFilesToLayers(dicomFiles) {
  const { dicomLoader } = await import('@niivue/dicom-loader');
  const converted = await dicomLoader(dicomFiles);
  return converted.map(({ name, data }) => {
    const url = URL.createObjectURL(new Blob([data]));
    const { type, subtype } = detectVolumeType(name);
    return { url, name, type, subtype, files: dicomFiles };
  });
}

/**
 * Convert a FileList (from input or drag-and-drop) to an array of layer objects with
 * { url, name, type, subtype } for image volumes, plus { kind: 'mesh' } for surface meshes and
 * { kind: 'connectome' } for connectome files. Each also has the `files` it came from, for saving a
 * scene.
 * DICOM files are converted to NIfTI as a group (see isDicomFile/dicomFilesToLayers).
 *
 * @param   {FileList|File[]}  files  The dropped or selected files
 * @param   {{ files: File[], settings: Object }[]}  [sceneImages]  The images among `files` that
 *                                    a scene lists (see getSceneImages)
 * @return  {Promise<Object[]>}       The layers, each with a blob: url: the scene's images in its
 *                                    order, with its settings as `initialSettings`, then the
 *                                    other files' layers, then the converted DICOM series
 */
export async function filesToLayers(files, sceneImages = []) {
  if (sceneImages.length > 0) {
    // One image at a time, as a converted DICOM series no longer tells which files it came from
    const layers = [];
    for (const image of sceneImages) {
      const initialSettings = cleanLayerSettings(image.settings);
      const imageLayers = await filesToLayers(image.files);
      layers.push(...imageLayers.map((layer) => ({ ...layer, initialSettings })));
    }
    const sceneFiles = new Set(sceneImages.flatMap((image) => image.files));
    const otherFiles = Array.from(files).filter((file) => !sceneFiles.has(file));
    return [...layers, ...(await filesToLayers(otherFiles))];
  }

  const fileArray = Array.from(files);
  const dicomFlags = await Promise.all(fileArray.map(isDicomFile)); // real true/false values, resolved

  const dicomFiles = fileArray.filter((f, i) => dicomFlags[i]);
  const otherLayers = fileArray
    .filter((f, i) => !dicomFlags[i])
    .map((f) => {
      // NiiVue calls fetch(url) internally, so a blob: URL is needed — a plain filename would resolve as a relative HTTP request
      const url = URL.createObjectURL(f);
      // Connectome files (.jcon/.json) are nodes + edges that NiiVue loads as a mesh — tagged
      // kind: 'connectome' so they also get the connectome controls (node/edge size).
      // Checked first: NiiVue's isMeshExt below matches them too.
      if (isConnectomeFileName(f.name)) {
        return {
          url,
          name: f.name,
          type: 'Connectome',
          subtype: nameWithoutExtension(f.name),
          kind: 'connectome',
          files: [f],
        };
      }
      // Surface meshes (GIFTI/PLY/OBJ/STL/…) are rendered as 3D meshes, not sliceable volumes,
      // so they take a different load path in NiiViewer (nv.addMeshesFromUrl vs nv.loadVolumes).
      // Tag them with kind: 'mesh' here so both drop entry points can route them correctly.
      // isMeshExt is NiiVue's own extension check, so this list stays in sync with what it can parse.
      if (isMeshExt(f.name)) {
        return {
          url,
          name: f.name,
          type: 'Mesh',
          subtype: nameWithoutExtension(f.name),
          kind: 'mesh',
          files: [f],
        };
      }
      const { type, subtype } = detectVolumeType(f.name);
      return { url, name: f.name, type, subtype, files: [f] };
    });

  const dicomLayers = dicomFiles.length > 0 ? await dicomFilesToLayers(dicomFiles) : [];
  return [...otherLayers, ...dicomLayers];
}

/**
 * Frees the blob: URLs backing dropped-file layers. Called right after nv loads a layer
 * (redundant by then) and defensively wherever a layer is discarded (failed load, deleted
 * card, unmount). Re-revoking is a harmless no-op; non-blob (sentinel/demo) URLs are skipped,
 * as are non-string ones — the ESI volume is loaded with its raw NIfTI bytes as its `url`.
 *
 * @param   {Object[]}  layers  The layers whose blob: URLs to free
 */
export function revokeLayerUrls(layers) {
  for (const layer of layers) {
    if (typeof layer.url === 'string' && layer.url.startsWith('blob:'))
      URL.revokeObjectURL(layer.url);
  }
}

// ─── 3D view ────────────────────────────────────────────────────────────────

/**
 * Calculates the NiiVue azimuth and elevation of the 3D render view that make a given 3D
 * position face the viewer. The camera is positioned on the axis through the pivot NiiVue
 * rotates around (nv.pivot3D, the centre of the scene's bounding box) and the position, on the
 * position's side — e.g. a point at the back of the head gives azimuth 0 (camera behind),
 * one on the left gives 90 and one straight above gives elevation 90.
 *
 * @param   {number[]}  position  The [x, y, z] position in world mm (RAS) to turn towards
 * @param   {number[]}  [pivot]   The [x, y, z] point the view rotates around, in world mm.
 *                                Defaults to the origin [0, 0, 0] when omitted or undefined
 *                                (nv.pivot3D is undefined until NiiVue first draws a 3D scene)
 * @return  {number[]}            [azimuth, elevation] in degrees, as taken by
 *                                nv.setRenderAzimuthElevation. The azimuth isn't wrapped
 *                                into [0, 360) — e.g. -270 for the left, the same as 90
 */
export function computeAzimuthElevation(position, pivot = [0, 0, 0]) {
  // offset position by the pivot point
  const x = position[0] - pivot[0];
  const y = position[1] - pivot[1];
  const z = position[2] - pivot[2];

  const r = Math.sqrt(x * x + y * y);
  const azi = (-180 / Math.PI) * Math.atan2(y, x) - 90; // remove 90 because -y and -x used as axis
  const elev = (180 / Math.PI) * Math.atan2(z, r);
  return [azi, elev];
}

/**
 * Rotates one or more NiiVue 3D views to the same azimuth/elevation so `position` faces the
 * viewer in all of them. Missing views (null/undefined) are skipped. The rotation pivot is taken
 * from the first view that has one, so callers list the most reliable view first.
 *
 * @param   {Object[]}  views     The Niivue instances to rotate, most reliable pivot first
 * @param   {number[]}  position  The [x, y, z] position in world mm (RAS) to face
 */
export function rotateViews(views, position) {
  const activeViews = views.filter(Boolean); // keep each view that are truthy
  const pivot = activeViews.find((nv) => nv.pivot3D)?.pivot3D; // takes the first pivot3D value from a view that has one
  const [azi, elev] = computeAzimuthElevation(position, pivot);
  // setRenderAzimuthElevation redraws by itself, so no updateGLVolume is needed
  activeViews.forEach((nv) => nv.setRenderAzimuthElevation(azi, elev));
}
