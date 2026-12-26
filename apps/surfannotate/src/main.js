import { registerAppAutomation, createNiivueAdapter } from '@neurodesk/webapp-components/automation';
import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import './styles.css';
import {
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  renderInfoIcon
} from '@neurodesk/webapp-components/ui';
import examples from '../examples.json';

import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { Niivue } from '@niivue/niivue';
import {
  registerExtraColormaps, colormapWindow, sampledColormap, colormapKey, baseColormap,
  isFlipped, canFlip
} from './niivue/colormaps.js';
import {
  legendKind, legendTicks, paintLegend, rangeDecimals
} from './niivue/colorLegend.js';
import {
  toBinaryMask, maskedInCount, maskedValues, isCurvatureName
} from './niivue/overlayMask.js';

import { buildAdjacency, findBoundaryVertices, isIsolated } from './surface/adjacency.js';
import { excludeVertices, unionMasks } from './surface/exclude.js';
import {
  resolveParcellation, anchorVertex, ROI_ERRORS
} from './surface/parcellation.js';
import { SurfacePathfinder } from './surface/pathfinder.js';
import { buildVertexIndex } from './surface/vertexLookup.js';
import {
  RoiSession, MODE_ROI, MODE_POINTS, SESSION_ERRORS, CLOSURE_EDGE
} from './surface/roiSession.js';
import { FILL_ERRORS, maskToIndices } from './surface/fill.js';
import {
  loadMeshFromFile, loadOverlay, getGeometry, pickWorldMm, resolveVertex,
  attachLabelLayer, commitLayer, setOverlayDisplay, makeLabelLut, attachValueLayer,
  readLayerValues, renderMatrices, vertexNormals, overlayLayerState, setOverlayWindow,
  setOverlayValues, replaceLayerStack, updateLabelLayerLut
} from './niivue/meshAdapter.js';
import {
  projectMarkers, markerSprite, surfaceOrientation, MARKER_COLORS,
  MARKER_CIRCLE, MARKER_CROSS
} from './niivue/markers.js';

import { writeFreeSurferLabel, labelToValues } from './io/freesurferLabel.js';
import { writeGiftiLabel, maskToLabelArray } from './io/gifti.js';
import { writeFreeSurferAnnot, uniqueAnnotColors } from './io/freesurferAnnot.js';
import { parcellationLabels } from './io/parcellationExport.js';
import {
  writeSession, readSession, sessionFits, sessionFromGiftiMetadata, SESSION_METADATA_KEY,
  resolveLoadedTopologyKey, buildTopologyKey, parseTopologyKey,
  sessionHemisphere, migrateTopologyState
} from './io/session.js';
import { writePointsJson, hashTriangles } from './io/points.js';
import { isCurvFormat, readCurvValues } from './io/freesurferCurv.js';
import { extractOverlayFrame, robustRange } from './io/overlayValues.js';
import {
  exportStem as buildExportStem, hasAnatomicalCoordinates, hemispherePrefix,
  surfaceKind, FLAT, SPHERE, INFLATED
} from './io/naming.js';
import { classifyFile, SNIFF_BYTES, SURFACE, OVERLAY, MASK, UNKNOWN } from './io/classify.js';

// Label keys painted into the ROI layer. The clicked border points and the
// landmarks are NOT here: they are screen-space markers now, because a vertex
// label cannot have a crisp edge and its 1-ring overstated the ROI. See
// niivue/markers.js. The traced chain stays a label — it genuinely is a path
// over the surface, and it should follow the folds.
const LABEL_NONE = 0;
const LABEL_BOUNDARY = 1;
const LABEL_REGION = 2;

const LABEL_TABLE = [
  { key: LABEL_NONE, name: 'unlabelled', rgba: [0, 0, 0, 0] },
  { key: LABEL_BOUNDARY, name: 'boundary', rgba: [1, 0.85, 0.1, 1] },
  { key: LABEL_REGION, name: 'roi', rgba: [0.9, 0.2, 0.2, 0.55] }
];

/** Marker geometry, in CSS pixels before the device-pixel ratio is applied. */
const MARKER_RADIUS = 4.5;
const MARKER_STROKE = 1.8;
const MARKER_HALO = 1.6;
/** How far off-canvas a marker may sit and still be drawn. */
const MARKER_MARGIN = 24;

// Completed ROIs are painted from a palette, starting well clear of the keys
// above so the two sets never collide.
const LABEL_SAVED_BASE = 16;
// Sixteen, in the order they are handed out. The first eight are the original
// set; the second eight are picked to stay apart from them and from the two
// colours the working region uses (its red fill and yellow traced border), so
// a saved ROI is never mistaken for an unsaved one. Indices are stored in
// session files, so entries are only ever appended, never reordered.
const SAVED_ROI_COLORS = [
  [0.30, 0.69, 0.31], // green
  [0.13, 0.59, 0.95], // blue
  [1.00, 0.60, 0.00], // orange
  [0.61, 0.35, 0.71], // purple
  [0.00, 0.74, 0.83], // cyan
  [0.91, 0.12, 0.39], // pink
  [0.55, 0.76, 0.29], // lime
  [0.80, 0.52, 0.25], // brown
  [0.00, 0.47, 0.42], // teal
  [0.40, 0.23, 0.72], // indigo
  [0.16, 0.35, 0.60], // navy
  [0.55, 0.27, 0.07], // dark brown
  [0.86, 0.62, 0.86], // lilac
  [0.42, 0.56, 0.14], // olive
  [0.98, 0.45, 0.30], // coral
  [0.55, 0.80, 0.98]  // sky — not grey, which vanishes into curvature shading
];

const el = (id) => document.getElementById(id);

/** Input types where a keystroke edits text rather than driving the viewer. */
const TEXT_INPUT_TYPES = new Set([
  'text', 'search', 'url', 'tel', 'email', 'password', 'number'
]);

/**
 * True when a key event belongs to a field the user is typing into. Sliders,
 * checkboxes and buttons deliberately do not count: focus stays on the ROI
 * opacity slider after you drag it, and the undo shortcut should still work
 * there.
 */
function isTextEntry(target) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true;
  return target.tagName === 'INPUT' && TEXT_INPUT_TYPES.has(target.type);
}

const ui = {
  surfaceInput: el('surfaceInput'),
  surfaceList: el('surfaceList'),
  overlayInput: el('overlayInput'),
  overlayList: el('overlayList'),
  overlaySelectedHint: el('overlaySelectedHint'),
  overlayFrameRow: el('overlayFrameRow'),
  overlayFrameLabel: el('overlayFrameLabel'),
  overlayFrame: el('overlayFrame'),
  overlayOpacity: el('overlayOpacity'),
  overlayColormap: el('overlayColormap'),
  overlayFlip: el('overlayFlip'),
  overlayShare: el('overlayShare'),
  overlayMin: el('overlayMin'),
  overlayMax: el('overlayMax'),
  overlayRangeReset: el('overlayRangeReset'),
  overlayIgnoreMask: el('overlayIgnoreMask'),
  maskInput: el('maskInput'),
  maskClear: el('maskClear'),
  maskHint: el('maskHint'),
  showLegend: el('showLegend'),
  colorLegend: el('colorLegend'),
  colorLegendCanvas: el('colorLegendCanvas'),
  colorLegendTicks: el('colorLegendTicks'),
  colorLegendCaption: el('colorLegendCaption'),
  colorLegendClose: el('colorLegendClose'),
  modeRoi: el('modeRoi'),
  modePoints: el('modePoints'),
  roiControls: el('roiControls'),
  pointControls: el('pointControls'),
  undoPoint: el('undoPoint'),
  closePath: el('closePath'),
  closeOnEdge: el('closeOnEdge'),
  edgeRow: el('edgeRow'),
  edgeHint: el('edgeHint'),
  fillRegion: el('fillRegion'),
  flipRegion: el('flipRegion'),
  clearRoi: el('clearRoi'),
  includeBoundary: el('includeBoundary'),
  markerShape: el('markerShape'),
  markerColor: el('markerColor'),
  markerOverlay: el('markerOverlay'),
  roiOpacity: el('roiOpacity'),
  roiOpacityValue: el('roiOpacityValue'),
  undoPointSelection: el('undoPointSelection'),
  clearPoints: el('clearPoints'),
  pointList: el('pointList'),
  saveRoi: el('saveRoi'),
  roiList: el('roiList'),
  roiName: el('roiName'),
  exportLabel: el('exportLabel'),
  exportGifti: el('exportGifti'),
  exportPoints: el('exportPoints'),
  parcellationName: el('parcellationName'),
  exportAnnot: el('exportAnnot'),
  exportAllGifti: el('exportAllGifti'),
  exportSession: el('exportSession'),
  roiImport: el('roiImport'),
  exportHint: el('exportHint'),
  statusText: el('statusText'),
  elapsed: el('elapsed'),
  progress: el('progress'),
  cancelButton: el('cancelButton'),
  vertexReadout: el('vertexReadout'),
  dropHint: el('dropHint'),
  viewer: el('viewer'),
  canvas: el('gl')
};

mountImagingWorkspace({
  root: el('app'),
  controls: el('controls'),
  viewer: el('viewer'),
  status: el('status'),
  title: 'SurfAnnotate',
  subtitle: 'Surface ROIs and vertex selection',
  // Hidden in styles.css — the shell has no option to omit it. Kept as a
  // sensible value rather than removed, so unhiding is a one-line change.
  mark: 'S',
  // Cite is rendered by the shared app bar from registry/app-information.yml.
  controlsContract: { about: '#aboutBtn' }
});

// The technical log sits below the viewer, collapsed; the footer carries the
// one-clause status and the log keeps the detail.
const log = createConsole({ id: 'technicalLog' });
ui.viewer.append(log);

const info = createInfoDialog();
el('aboutBtn').addEventListener('click', () => info.open('About SurfAnnotate', el('aboutContent')));
bindInfoTooltips(document);

const state = {
  nv: null,

  // Every loaded surface, and which one is shown. Exactly one is visible at a
  // time: cortical surfaces occlude each other, and more importantly the depth
  // picker returns a position rather than an identity, so a click over two
  // overlapping meshes could not be attributed to either.
  surfaces: [],
  activeId: null,
  nextId: 1,

  // ROI work is keyed by topology, not by file. Surfaces that share a vertex
  // indexing — one subject's white, pial, inflated and sphere — share a
  // session, so a border drawn on the inflated surface is still there after
  // switching to the folded one. See RoiSession.rebind.
  sessions: new Map(),

  // And so is the overlay mask, for the same reason: it is one value per vertex,
  // so it describes the subject rather than any one surface file. Keyed by
  // topologyKey, holding { name, mask } where mask is a Uint8Array.
  masks: new Map(),

  // Completed ROIs, each tied to a topology like the sessions. Ticking one as an
  // edge cuts it out of the working graph — see bindSession.
  // ROIs are *definitions* — border points, how they were closed, which side
  // was taken. The masks on them are derived by resolveParcellation and are
  // rewritten on every recompute, so the list order is what decides who owns a
  // vertex when two ROIs would claim it.
  rois: [],
  selectedRoiId: null,
  // The ROI lifted out of the list by the pencil. It lives here, not in
  // `rois`, until it is saved again — see restoreEdited.
  editing: null,
  // While an ROI is being edited, its position in the list. ROIs before it
  // constrain the drawing; ROIs after it are re-derived when it is saved.
  // -1 means a new ROI, which goes on the end.
  editIndex: -1,
  // The colour of the ROI being edited, so re-saving it does not recolour it.
  editColor: null,
  parcellationVersion: 0,
  excluded: null,
  boundKey: '',
  // What the session's open edge is currently made of. The two sources close a
  // region identically, but they are worth telling apart in the UI: "surface
  // edge" read as flat-patches-only and hid the fact that a finished ROI's rim
  // closes just as well, which is the whole of the abutment workflow.
  edgeSources: { mesh: false, roi: false },

  // Mirrors of the active surface. The rest of the app reads these rather than
  // reaching into the list, which keeps this change off every call site.
  mesh: null,
  geometry: null,
  graph: null,
  finder: null,
  index: null,
  session: null,
  labelValues: null,
  meshIdentity: null,
  sourceName: '',
  hasOpenBoundary: false,
  overlayLayer: null,
  overlayAutoRange: null,
  legendVisible: true,

  pressOrigin: null,
  hoverPending: false,
  pickMemo: { x: -1, y: -1, mm: null },
  awaitingSeed: false,
  roiOpacity: 0.55,

  // The marker overlay. `spriteCache` is keyed by shape|colour|ratio and holds
  // a small canvas each, because drawImage blends where putImageData would
  // punch the sprite's transparent corners through whatever it overlaps.
  markersPending: false,
  spriteCache: new Map()
};

/** Completed ROIs of the shown surface's topology, in the order they were saved. */
function savedRois() {
  const entry = activeSurface();
  if (!entry) return [];
  return state.rois.filter((roi) => roi.topologyKey === entry.topologyKey);
}

/**
 * The vertices cut out of the working surface: every completed ROI ticked as an
 * edge, merged. Null when there are none, so the untouched graph is used.
 */
function exclusionMask() {
  const entry = activeSurface();
  if (!entry) return null;
  const rois = savedRois();
  // Every ROI above this one in the list is already resolved and owns its
  // vertices, so the ROI being drawn sees the surface they have left. That is
  // the whole of the parcellation rule: order decides ownership.
  const upto = state.editIndex >= 0 ? state.editIndex : rois.length;
  const masks = rois.slice(0, upto).map((roi) => roi.mask).filter(Boolean);
  if (!masks.length) return null;
  return unionMasks(entry.geometry.vertexCount, masks);
}

/**
 * Point the session at the active surface, with completed ROIs cut out of it.
 *
 * Everything the drawing tools do runs on the graph handed to the session, so
 * cutting the graph here is the whole of the "use a finished ROI as an edge"
 * feature: paths will not route through it, fills cannot cross it, and its rim
 * is reported as an edge for `closeOnEdge` to anchor to.
 */
function bindSession(entry, session) {
  // Rebinding discards the traced border and the fill, so do it only when the
  // surface or the set of edge ROIs actually changed — otherwise re-activating
  // the surface already shown would throw away work in progress.
  const key = `${entry.id}|${state.editIndex}|${state.parcellationVersion}`;
  if (state.boundKey === key && session.graph === state.graph) return;
  state.boundKey = key;

  const excluded = exclusionMask();
  const base = entry.openEdge;
  state.edgeSources = { mesh: Boolean(base), roi: Boolean(excluded) };
  if (!excluded) {
    session.rebind(entry.graph, entry.finder, entry.geometry.positions, { openEdge: base });
    state.graph = entry.graph;
    state.finder = entry.finder;
    state.excluded = null;
    return;
  }
  const cut = excludeVertices(entry.graph, excluded, base);
  const finder = new SurfacePathfinder(cut.graph, entry.geometry.positions);
  session.rebind(cut.graph, finder, entry.geometry.positions, { openEdge: cut.openEdge });
  state.graph = cut.graph;
  state.finder = finder;
  state.excluded = excluded;
}

/**
 * Re-derive every ROI's region from its border points, in list order.
 *
 * This is what makes the ROIs a parcellation rather than a pile of masks:
 * each is resolved on the surface the ones above it have left, so they cannot
 * overlap, and editing one re-derives everything below it. Move V1's border and
 * V2 follows, because V2 was always defined as "my line, and whatever lies
 * between it and the ROI above me".
 */
function recomputeParcellation() {
  const entry = activeSurface();
  if (!entry) return;
  const rois = savedRois();
  // One uninterruptible task, ~13 ms per ROI on a 150k-vertex surface. Past a
  // handful of ROIs that is long enough to look like a hang, and the status
  // line would otherwise still be showing whatever it said before.
  if (rois.length > 3) {
    setStatus(`Re-resolving ${rois.length} ROIs…`, { busy: true });
  }
  const { rois: resolved } = resolveParcellation({
    graph: entry.graph,
    positions: entry.geometry.positions,
    openEdge: entry.openEdge
  }, rois);

  resolved.forEach((result, index) => {
    rois[index].mask = result.mask;
      rois[index].error = result.error;
  });
  state.parcellationVersion++;

  if (state.session) bindSession(entry, state.session);
  renderLayerLists();
  repaint();
  return resolved.filter((roi) => roi.error);
}

/**
 * Put a reopened ROI back where it came from.
 *
 * Reopening lifts an ROI off the list and into the working session, so until it
 * is saved the list is not the whole truth. Anything that walks away from the
 * edit — opening another ROI, switching surface, clearing — has to put it back,
 * or the only copy goes with the session.
 *
 * @returns {object|null} the ROI that was restored
 */
function restoreEdited() {
  const roi = state.editing;
  if (!roi) return null;
  const at = state.editIndex >= 0 ? state.editIndex : savedRois().length;
  const rois = savedRois();
  const anchor = rois[at];
  const position = anchor ? state.rois.indexOf(anchor) : state.rois.length;
  state.rois.splice(position, 0, roi);
  document.getElementById('roiPanel').open = true;
  document.getElementById('exportPanel').open = true;
  state.editing = null;
  state.editIndex = -1;
  state.editColor = null;
  // The list is authoritative again, so the session's copy of the clicks has to
  // go: leaving it means a later Save appends the same ROI a second time, with
  // a new id and colour, and the duplicate then resolves as unresolvable
  // because the original already owns the territory.
  state.session?.clearRoi();
  return roi;
}

/** The first palette colour no ROI is using, so neighbours stay distinct. */
function nextColorIndex() {
  const used = new Set(savedRois().map((roi) => roi.colorIndex));
  for (let i = 0; i < SAVED_ROI_COLORS.length; i++) {
    if (!used.has(i)) return i;
  }
  return savedRois().length % SAVED_ROI_COLORS.length;
}

/** One sentence naming any ROIs the last change left unresolvable. */
function unresolvedNote(failed) {
  if (!failed || !failed.length) return '';
  const names = failed.map((roi) => roi.name).join(', ');
  return ` ${names} could not be resolved: ${ROI_ERRORS[failed[0].error] || failed[0].error}`;
}

/**
 * Move the filled region out of the working session and into the ROI list.
 *
 * The region itself is not what is stored — the border points are, along with
 * how they were closed and a vertex deep inside the region. The mask is derived
 * from those every time the list changes.
 */
function saveRoi() {
  const entry = activeSurface();
  const session = state.session;
  if (!entry || !session?.filled) {
    setStatus('Fill a region before saving it.');
    return;
  }
  const name = roiName();
  const roi = {
    id: state.nextId++,
    name,
    topologyKey: entry.topologyKey,
    clicks: Array.from(session.clicks),
    // The border as traced on this surface. Kept alongside the clicks so the
    // ROI is the same vertices on every surface sharing the indexing.
    border: Array.from(session.chain),
    closure: session.closure,
    regionIndex: session.regionIndex,
    includeBoundary: ui.includeBoundary.checked,
    // A vertex deep inside the region, so it can be recognised again after a
    // neighbouring border moves. The size ordering alone is not enough.
    anchor: anchorVertex(state.graph, session.filled, session.chain),
    visible: true,
    colorIndex: state.editColor ?? nextColorIndex(),
    mask: null,
    chain: new Int32Array(0),
    error: null
  };

  const rois = savedRois();
  const at = state.editIndex >= 0 ? Math.min(state.editIndex, rois.length) : rois.length;
  const anchorArea = rois[at];
  const position = anchorArea ? state.rois.indexOf(anchorArea) : state.rois.length;
  state.rois.splice(position, 0, roi);
  document.getElementById('roiPanel').open = true;
  document.getElementById('exportPanel').open = true;

  // Selected, so the flow is draw, save, export. This used to be unsafe
  // because the export name came from the name field, which goes on naming
  // the next ROI; it now comes from the selected ROI itself.
  state.selectedRoiId = roi.id;
  state.editIndex = -1;
  state.editColor = null;
  state.editing = null;
  session.clearRoi();

  const failed = recomputeParcellation();
  const size = roi.mask ? countMask(roi.mask) : 0;
  setStatus(`Saved ${name} — ${size.toLocaleString()} vertices`, {
    detail: `Selected for export.${unresolvedNote(failed)}`
  });
}

/**
 * Put an ROI back on the drawing board.
 *
 * Reopening is un-saving, and it keeps the ROI's position: the ROIs above it
 * still constrain the border, exactly as when it was drawn, and the ROIs below
 * it are re-derived when it is saved again. That is also why no neighbour has to
 * be released by hand — an ROI is never blocked by one that came after it.
 */
function reopenRoi(id) {
  const entry = activeSurface();
  const roi = state.rois.find((candidate) => candidate.id === id);
  if (!entry || !roi || roi.topologyKey !== entry.topologyKey) return;

  // Anything already being edited goes back on the list first: the ROI is held
  // only by the session while it is open, so reopening a second one, switching
  // surfaces, or clearing would otherwise drop it for good.
  restoreEdited();
  state.editIndex = savedRois().indexOf(roi);
  state.editColor = roi.colorIndex;
  state.editing = roi;
  state.rois.splice(state.rois.indexOf(roi), 1);
  if (state.selectedRoiId === id) state.selectedRoiId = null;
  recomputeParcellation();

  const session = state.session;
  session.clearRoi();
  for (const vertex of roi.clicks) session.addClick(vertex);
  ui.roiName.value = roi.name;
  ui.includeBoundary.checked = Boolean(roi.includeBoundary);

  const closed = roi.closure === CLOSURE_EDGE ? session.closeOnEdge() : session.closePath();
  let filled = { ok: false };
  if (closed.ok) {
    filled = roi.closure === CLOSURE_EDGE
      ? session.fill({
        region: roi.regionIndex,
        preferVertex: roi.anchor,
        includeBoundary: roi.includeBoundary
      })
      : session.fill({ seed: roi.anchor ?? -1, includeBoundary: roi.includeBoundary });
  }

  renderLayerLists();
  showExportName();
  repaint();
  setStatus(`Reopened ${roi.name} — ${session.clicks.length} border points restored`, {
    detail: filled.ok
      ? 'Adjust it and save again; the ROIs below it will follow.'
      : 'The border could not be retraced on the surface as it is now. Close it again.'
  });
}

function removeRoi(id) {
  const position = state.rois.findIndex((roi) => roi.id === id);
  if (position < 0) return;
  const [roi] = state.rois.splice(position, 1);
  if (state.selectedRoiId === id) state.selectedRoiId = null;
  const failed = recomputeParcellation();
  setStatus(`Removed ${roi.name}`, { detail: unresolvedNote(failed).trim() });
}

/**
 * Move an ROI up or down the list, which changes who owns the overlap.
 *
 * Order is meaning here, not presentation: an ROI drawn later can be squeezed
 * out entirely by one above it, and promoting it takes those vertices back.
 */
function moveRoi(id, delta) {
  const rois = savedRois();
  const from = rois.findIndex((roi) => roi.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= rois.length) return;

  const moving = state.rois.indexOf(rois[from]);
  const target = state.rois.indexOf(rois[to]);
  const [roi] = state.rois.splice(moving, 1);
  state.rois.splice(target, 0, roi);

  const failed = recomputeParcellation();
  setStatus(`${roi.name} is now ${to + 1} of ${rois.length}`, { detail: unresolvedNote(failed).trim() });
}

function setRoiVisible(id, visible) {
  const roi = state.rois.find((candidate) => candidate.id === id);
  if (!roi) return;
  roi.visible = visible;
  repaint();
}

/** Select the ROI the export buttons act on. */
function selectRoi(id) {
  state.selectedRoiId = state.selectedRoiId === id ? null : id;
  const roi = state.rois.find((candidate) => candidate.id === id);
  if (roi && state.selectedRoiId === id) {
    ui.roiName.value = roi.name;
    setStatus(`${roi.name} selected for export`);
  } else {
    setStatus('No ROI selected for export.');
  }
  // renderLayerLists refreshes the export hint, so deselecting, removing or
  // reopening the selected ROI all clear "Exporting the saved ROI …" too.
  renderLayerLists();
  repaint();
}

/** The ROI the export buttons target, or null for the working region. */
function selectedRoi() {
  if (state.selectedRoiId === null) return null;
  const roi = savedRois().find((roi) => roi.id === state.selectedRoiId) || null;
  return roi && roi.mask ? roi : null;
}

function countMask(mask) {
  let n = 0;
  for (let v = 0; v < mask.length; v++) if (mask[v]) n++;
  return n;
}

/** The surface currently shown, or null when nothing is loaded. */
function activeSurface() {
  return state.surfaces.find((entry) => entry.id === state.activeId) || null;
}

/** The overlay whose colour map and range the controls are editing. */
function activeOverlay() {
  const entry = activeSurface();
  if (!entry) return null;
  return entry.overlays.find((overlay) => overlay.id === entry.activeOverlayId) || null;
}

/**
 * Loads run one at a time.
 *
 * A file input fires `change` as soon as the files are set, not when our async
 * handler finishes, so picking two files in quick succession — or picking one
 * while a drop is still parsing — starts two `loadSurface` calls at once. They
 * then interleave on `state.surfaces` and on the active-surface mirrors, and the
 * app ends up showing one surface while the tools point at another.
 */
let loadQueue = Promise.resolve();
function enqueueLoad(task) {
  loadQueue = loadQueue.then(task, task);
  return loadQueue;
}

/**
 * The footer status: one short clause, with the detail in the technical log.
 *
 * `busy` marks a load, index or trace that may take a moment: the progress bar
 * goes indeterminate and an m:ss timer runs until the next non-busy status,
 * which fills the bar (or empties it on an error). `cancel` shows the × for the
 * loads that can be abandoned.
 */
const busy = { since: 0, timer: 0 };

function showElapsed() {
  const seconds = Math.floor((performance.now() - busy.since) / 1000);
  ui.elapsed.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function setStatus(text, { busy: working = false, error = false, cancel = false, detail = '' } = {}) {
  ui.statusText.textContent = text;
  ui.statusText.classList.toggle('error', error);
  log.log(detail ? `${text} ${detail}` : text, error ? 'error' : 'info');
  ui.cancelButton.hidden = !(working && cancel);
  if (working) {
    ui.progress.removeAttribute('value');
    if (!busy.timer) {
      busy.since = performance.now();
      showElapsed();
      busy.timer = setInterval(showElapsed, 1000);
    }
    return;
  }
  if (busy.timer) {
    clearInterval(busy.timer);
    busy.timer = 0;
    showElapsed();
    ui.progress.value = error ? 0 : 1;
  } else if (error) {
    ui.progress.value = 0;
  }
}

/** A colour-map note as a status clause and the explanation behind it. */
function noteParts(note) {
  const match = note.match(/^(.*?)(?:, because |, so |\. )/s);
  const summary = match ? match[1] : note;
  return [summary, note.slice(summary.length).replace(/^[,.]\s*/, '')];
}

/** A failure the user should see in the log, with its stack-free reason. */
function logError(context, error) {
  log.log(`${context}: ${error?.message || error}`, 'error');
}

/**
 * Surface loads are cancelled by generation: the × bumps it, and a load that
 * started under an older one stops at its next checkpoint.
 */
let loadGeneration = 0;
function cancelledError() {
  const error = new Error('Loading cancelled');
  error.name = 'AbortError';
  return error;
}

async function init() {
  state.nv = new Niivue({
    isAntiAlias: false,
    backColor: [0.09, 0.1, 0.12, 1],
    show3Dcrosshair: false,
    // NiiVue installs its own drop handler on the canvas and routes the file to
    // its volume loader. Turning this off is necessary but NOT sufficient — see
    // the capture-phase listeners below.
    dragAndDropEnabled: false,
    // NiiVue paints "loading ..." over an empty canvas by default, which reads
    // as a stuck spinner when the app is simply waiting for a file.
    loadingText: ''
  });
  await state.nv.attachToCanvas(ui.canvas);
  automation.registerViewer('main', createNiivueAdapter(state.nv, {
    tabs: {
      list: () => state.surfaces.map(entry => ({ id: `surface-${entry.id}`, label: entry.name, active: activeSurface()?.id === entry.id })),
      select: id => activateSurface(Number(id.slice('surface-'.length))),
    },
    regions: { list: () => savedRois().map(roi => ({
      id: String(roi.id), name: roi.name, vertices: roi.mask ? maskToIndices(roi.mask).length : 0,
      visible: roi.visible, error: roi.error ?? null,
    })) },
  }));
  registerExtraColormaps(state.nv);
  state.nv.setSliceType(state.nv.sliceTypeRender);

  // The markers live on their own canvas, so nothing redraws them when the
  // camera moves unless we ask. These two callbacks are every way the render
  // view can change without the app already calling repaint.
  state.nv.onAzimuthElevationChange = () => scheduleMarkers();
  state.nv.onZoom3DChange = () => scheduleMarkers();
  // The overlay is sized from its own clientWidth, so a resize has to re-measure
  // as well as redraw.
  window.addEventListener('resize', scheduleMarkers);

  const exampleSelector = createExampleSelector({
    examples,
    // The selector's own messages are long sentences: the footer gets a clause
    // and the log keeps them whole.
    onStatus(text, error) {
      if (error) setStatus('Example failed to load', { error: true, detail: text });
      else if (/^Loading /.test(text)) setStatus(text, { busy: true, cancel: true });
      else if (/cancelled/i.test(text)) setStatus('Example loading cancelled', { detail: text });
      else log.log(text);
    },
    async onLoad(example, { fetchFiles, assertCurrent }) {
      const files = await fetchFiles();
      await enqueueLoad(async () => {
        const loadedSurfaces = [];
        for (let idx = 0; idx < files.length; idx++) {
          assertCurrent();
          const role = example.files?.[idx]?.role;
          if (role === 'overlay') {
            const targetEntry = loadedSurfaces[loadedSurfaces.length - 1] ?? activeSurface();
            await addOverlay(files[idx], {
              assertCurrent,
              rethrow: true,
              targetEntry,
              shareToEntries: loadedSurfaces.filter(entry => entry !== targetEntry),
            });
          } else {
            await loadSurface(files[idx], { assertCurrent, rethrow: true });
            const active = activeSurface();
            if (active && !loadedSurfaces.includes(active)) loadedSurfaces.push(active);
          }
        }
      });
    },
  });
  ui.surfaceInput.closest('label').before(exampleSelector);
  window.addEventListener('pagehide', () => exampleSelector.destroy(), { once: true });
  ui.cancelButton.addEventListener('click', () => {
    loadGeneration++;
    exampleSelector.cancel();
  });

  ui.surfaceInput.addEventListener('change', (event) => {
    const files = Array.from(event.target.files || []);
    // Clear it now, not after loading: picking the same file twice in a row
    // fires no change event otherwise, and clearing later would wipe the files
    // a second pick had already put there.
    event.target.value = '';
    const generation = loadGeneration;
    enqueueLoad(async () => {
      for (const file of files) {
        if (generation !== loadGeneration) break;
        await loadSurface(file);
      }
    });
  });
  ui.overlayInput.addEventListener('change', (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    enqueueLoad(async () => {
      for (const file of files) await addOverlay(file);
    });
  });

  ui.maskInput.addEventListener('change', (event) => {
    const [file] = Array.from(event.target.files || []);
    event.target.value = '';
    if (file) enqueueLoad(() => loadMask(file));
  });
  ui.maskClear.addEventListener('click', clearMask);
  ui.roiImport.addEventListener('change', (event) => {
    const [file] = Array.from(event.target.files || []);
    event.target.value = '';
    if (file) enqueueLoad(() => importRois(file));
  });

  // These MUST be capture-phase. NiiVue's own drop listener lives on the canvas
  // and calls stopPropagation()/preventDefault() before it consults
  // opts.dragAndDropEnabled, so with a bubble-phase listener on the viewer the
  // event never reaches us however that option is set. Capture runs root->target,
  // so we see the event first and stop it there.
  const CAPTURE = { capture: true };
  const stop = (event) => { event.preventDefault(); event.stopPropagation(); };

  ui.viewer.addEventListener('dragenter', (event) => {
    stop(event);
    ui.viewer.classList.add('dragging');
  }, CAPTURE);
  ui.viewer.addEventListener('dragover', (event) => {
    stop(event);
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    ui.viewer.classList.add('dragging');
  }, CAPTURE);
  ui.viewer.addEventListener('dragleave', (event) => {
    // dragleave also fires when crossing into a child element, so only clear the
    // highlight when the pointer has actually left the viewer.
    if (event.relatedTarget && ui.viewer.contains(event.relatedTarget)) return;
    ui.viewer.classList.remove('dragging');
  }, CAPTURE);
  ui.viewer.addEventListener('drop', (event) => {
    stop(event);
    ui.viewer.classList.remove('dragging');
    const files = event.dataTransfer?.files;
    if (!files?.length) {
      setStatus('That drop contained no file', { detail: 'Drag the file itself, not a shortcut.' });
      return;
    }
    enqueueLoad(() => handleDroppedFiles(Array.from(files)));
  }, CAPTURE);

  // The browser's default is to navigate away when a file is dropped anywhere
  // else on the page, which silently discards the user's work.
  for (const type of ['dragover', 'drop']) {
    window.addEventListener(type, (event) => {
      if (!ui.viewer.contains(event.target)) event.preventDefault();
    });
  }

  // Placing a point on pointerdown would fire on every rotate, because
  // orbiting the surface starts with a press on the canvas. Commit on
  // pointerup instead, and only when the pointer barely moved.
  ui.canvas.addEventListener('pointerdown', onPointerDown);
  ui.canvas.addEventListener('pointerup', onPointerUp);
  ui.canvas.addEventListener('pointermove', onCanvasHover);

  ui.modeRoi.addEventListener('click', () => setMode(MODE_ROI));
  ui.modePoints.addEventListener('click', () => setMode(MODE_POINTS));

  ui.undoPoint.addEventListener('click', () => {
    state.session.undoClick();
    state.awaitingSeed = false;
    repaint();
  });
  ui.closePath.addEventListener('click', () => {
    const session = state.session;
    if (session.clicks.length < 3) {
      setStatus('Place at least three border points before closing the ROI.');
      return;
    }
    setStatus('Tracing the border…', { busy: true });
    const result = session.closePath();
    if (result.ok) {
      setStatus(`ROI closed — ${result.chainLength.toLocaleString()} boundary vertices`, {
        detail: 'Now fill the region.'
      });
    } else {
      setStatus('Could not join every border point', {
        error: true,
        detail: 'Try placing points closer together, or on the same connected surface.'
      });
    }
    repaint();
  });
  ui.closeOnEdge.addEventListener('click', () => {
    const session = state.session;
    setStatus('Tracing the border to the surface edge…', { busy: true });
    const result = session.closeOnEdge();
    if (!result.ok) {
      setStatus(FILL_ERRORS[result.error] || SESSION_ERRORS[result.error] || result.error, { error: true });
      repaint();
      return;
    }
    setStatus('Border closed against the surface edge', {
      detail: `${result.chainLength.toLocaleString()} boundary vertices, ` +
        `${result.regions} regions. Now fill the region.`
    });
    repaint();
  });
  ui.fillRegion.addEventListener('click', () => runFill());
  ui.flipRegion.addEventListener('click', () => {
    const session = state.session;
    const result = session.nextRegion({ includeBoundary: ui.includeBoundary.checked });
    if (!result) return;
    setStatus(`Region ${session.regionIndex + 1} of ${session.regionOrder.length} — ` +
      `${result.count.toLocaleString()} vertices`);
    repaint();
  });
  ui.clearRoi.addEventListener('click', () => {
    const restored = restoreEdited();
    state.session.clearRoi();
    state.awaitingSeed = false;
    if (restored) recomputeParcellation();
    setStatus(restored
      ? `Cleared; ${restored.name} went back on the list unchanged`
      : 'Boundary cleared');
    repaint();
  });
  ui.undoPointSelection.addEventListener('click', () => {
    state.session.undoPoint();
    repaint();
  });
  ui.clearPoints.addEventListener('click', () => {
    state.session.clearPoints();
    repaint();
  });

  const applyOverlayDisplay = () => {
    const overlay = activeOverlay();
    if (!overlay) return;
    overlay.opacity = Number(ui.overlayOpacity.value);
    setOverlayDisplay(state.nv, state.mesh, overlay.layer, {
      colormap: selectedColormapKey(),
      opacity: overlay.visible ? overlay.opacity : 0
    });
  };
  ui.overlayOpacity.addEventListener('input', applyOverlayDisplay);
  // Deliberately NOT inside applyOverlayDisplay: the opacity slider shares it
  // and fires per frame of a drag, which would re-snap a window typed over.
  ui.overlayColormap.addEventListener('change', () => {
    syncFlipControl();
    applyOverlayDisplay();
    const snapped = applyColormapWindow();
    if (snapped) {
      const [summary, detail] = noteParts(snapped.note);
      setStatus(summary, { detail });
    }
    // applyColormapWindow only redraws the legend when it had a window to apply.
    renderColorLegend();
  });
  // The flip changes the colours, not the window: the mirrored map spans the
  // same turn, so a window the user typed is left alone.
  ui.overlayShare.addEventListener('change', () => {
    if (ui.overlayShare.checked) shareAllOverlays();
  });

  ui.overlayFlip.addEventListener('change', () => {
    applyOverlayDisplay();
    renderColorLegend();
    repaint();
    setStatus(ui.overlayFlip.checked
      ? 'Polar angle mirrored for the other hemisphere'
      : 'Polar angle shown unmirrored');
  });

  ui.overlayIgnoreMask.addEventListener('change', () => {
    const entry = activeSurface();
    const overlay = activeOverlay();
    if (!entry || !overlay) return;
    overlay.ignoreMask = ui.overlayIgnoreMask.checked;
    applyOverlayMask(entry, overlay);
    // Exempt overlays belong under the masked ones, so this changes the stack.
    restackLayers(entry);
    commitLayer(state.nv, entry.mesh);
    renderLayerLists();
    repaint();
    setStatus(overlay.ignoreMask
      ? `${overlay.name} is now always shown`
      : `${overlay.name} now follows the mask`);
  });

  ui.showLegend.addEventListener('change', () => {
    state.legendVisible = ui.showLegend.checked;
    renderColorLegend();
  });
  ui.colorLegendClose.addEventListener('click', () => {
    // Through the checkbox rather than straight to the flag, so the way back is
    // visible in the panel instead of being a state the user cannot undo.
    ui.showLegend.checked = false;
    ui.showLegend.dispatchEvent(new Event('change'));
  });

  const applyOverlayRange = () => {
    const layer = state.overlayLayer;
    if (!layer) return;
    const low = Number(ui.overlayMin.value);
    const high = Number(ui.overlayMax.value);
    if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
      setStatus('Colour range needs a maximum greater than the minimum', { error: true });
      return;
    }
    setOverlayWindow(layer, low, high);
    commitOverlay();
    renderColorLegend();
    setStatus(`Colour range set to ${low} – ${high}`);
  };
  ui.overlayMin.addEventListener('change', applyOverlayRange);
  ui.overlayMax.addEventListener('change', applyOverlayRange);
  ui.overlayRangeReset.addEventListener('click', () => {
    const layer = state.overlayLayer;
    if (!layer || !state.overlayAutoRange) return;
    setOverlayWindow(layer, state.overlayAutoRange.low, state.overlayAutoRange.high);
    showOverlayRange(layer);
    commitOverlay();
    renderColorLegend();
    setStatus('Colour range reset to the 2nd–98th percentile');
  });

  ui.overlayFrame.addEventListener('change', () => {
    const entry = activeSurface();
    const overlay = activeOverlay();
    if (!entry || !overlay || overlay.frameCount <= 1 || !overlay.allValues) return;
    const requested = Math.round(Number(ui.overlayFrame.value));
    if (!Number.isFinite(requested)) {
      ui.overlayFrame.value = String(overlay.frameIndex + 1);
      return;
    }
    const frameIndex = Math.min(Math.max(0, requested - 1), overlay.frameCount - 1);
    ui.overlayFrame.value = String(frameIndex + 1);
    overlay.frameIndex = frameIndex;
    overlay.baseValues = extractOverlayFrame(
      overlay.allValues, entry.geometry.vertexCount, frameIndex, overlay.frameCount
    );
    overlay.autoRange = robustRange(overlay.baseValues);
    state.overlayAutoRange = overlay.autoRange;
    setOverlayWindow(overlay.layer, overlay.autoRange.low, overlay.autoRange.high);
    const snapped = applyColormapWindow();
    if (!snapped) {
      showOverlayRange(overlay.layer);
      commitOverlay();
      renderColorLegend();
    }
    setStatus(`Showing map ${frameIndex + 1} of ${overlay.frameCount} of ${overlay.name}`);
  });

  // Only the overlay changes, so there is no need to recomposite the mesh.
  ui.markerShape.addEventListener('change', scheduleMarkers);
  ui.markerColor.addEventListener('change', scheduleMarkers);
  ui.roiOpacity.addEventListener('input', () => {
    state.roiOpacity = Number(ui.roiOpacity.value);
    ui.roiOpacityValue.textContent = state.roiOpacity.toFixed(2);
    repaint();
  });

  ui.roiName.addEventListener('input', showExportName);

  ui.saveRoi.addEventListener('click', saveRoi);
  ui.exportLabel.addEventListener('click', exportFreeSurferLabel);
  ui.exportGifti.addEventListener('click', exportGiftiLabel);
  ui.exportPoints.addEventListener('click', exportPoints);
  ui.exportAnnot.addEventListener('click', exportAnnot);
  ui.exportAllGifti.addEventListener('click', exportAllGifti);
  ui.exportSession.addEventListener('click', exportSession);

  document.addEventListener('keydown', (event) => {
    // Backspace and Delete are the undo shortcut for the viewer, but they are
    // also how you edit text. Without this guard the shortcut swallows every
    // keystroke aimed at the ROI name or the colour-range fields, and those
    // boxes can only be cleared by selecting all and overtyping.
    if (isTextEntry(event.target)) return;

    if (event.key === 'Escape' && state.awaitingSeed) {
      state.awaitingSeed = false;
      setStatus('Cancelled');
    }
    if ((event.key === 'Backspace' || event.key === 'Delete') && state.session) {
      event.preventDefault();
      if (state.session.mode === MODE_ROI) state.session.undoClick();
      else state.session.undoPoint();
      repaint();
    }
  });

  setStatus('Drag and drop files');
}

/**
 * Route each dropped file to the surface list, the overlay list, or the mask.
 *
 * The old rule was positional — first drop is the surface, everything after is
 * an overlay — which cannot express "add a second surface". So each file is
 * classified from its own magic number and name instead. Files that cannot be
 * identified fall back to the positional rule, which is right often enough and
 * is what the user was already used to.
 *
 * The mask is the only destination that cannot be told from the bytes — it is
 * the same per-vertex formats as any overlay — so it is recognised by name.
 * That inference belongs to the drop path alone: `#overlayInput` still loads
 * whatever it is handed as an overlay, which is both the explicit statement the
 * button makes and the way to look at a mask as data.
 */
async function handleDroppedFiles(files) {
  for (const file of files) {
    let kind = UNKNOWN;
    try {
      const head = await file.slice(0, SNIFF_BYTES).arrayBuffer();
      kind = classifyFile(file.name, head);
    } catch (error) {
      logError(`Could not read the head of ${file.name}`, error);
    }
    if (kind === UNKNOWN) kind = activeSurface() ? OVERLAY : SURFACE;

    if (kind === SURFACE) await loadSurface(file);
    else if (!activeSurface()) {
      setStatus(`${file.name} looks like ${kind === MASK ? 'a mask' : 'an overlay'}; load a surface first`);
    } else if (kind === MASK) await loadMask(file);
    else await addOverlay(file);
  }
}

async function loadSurface(file, { assertCurrent = () => {}, rethrow = false } = {}) {
  const generation = loadGeneration;
  const checkpoint = () => {
    assertCurrent();
    if (generation !== loadGeneration) throw cancelledError();
  };
  setStatus(`Loading ${file.name}…`, { busy: true, cancel: true });
  let mesh;
  try {
    mesh = await loadMeshFromFile(state.nv, file);
    checkpoint();
    const geometry = getGeometry(mesh);

    setStatus(`Indexing ${geometry.vertexCount.toLocaleString()} vertices…`, { busy: true, cancel: true });
    // Yield so the status paints before the synchronous build.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const graph = buildAdjacency(geometry.positions, geometry.triangles);
    const finder = new SurfacePathfinder(graph, geometry.positions);
    const index = buildVertexIndex(geometry.positions);

    const openBoundary = findBoundaryVertices(geometry.triangles, geometry.vertexCount);
    let openCount = 0;
    for (let v = 0; v < openBoundary.length; v++) if (openBoundary[v]) openCount++;

    const triangleHash = await hashTriangles(geometry.triangles);
    checkpoint();
    // Both only for the marker overlay's back-face test, and both computed once
    // here rather than per repaint. The orientation is measured from the normals
    // that will actually be used, never inferred from the winding — see
    // surfaceOrientation. It is only meaningful on a closed mesh, which is also
    // the only case the test runs in: a cut surface has no far side to hide a
    // marker on.
    const normals = vertexNormals(mesh);
    const hemisphere = hemispherePrefix({
      anatomicalStructure: mesh.anatomicalStructurePrimary || '',
      filename: file.name
    });
    const resolvedTopology = resolveLoadedTopologyKey({
      vertexCount: geometry.vertexCount,
      triangleHash,
      hemisphere,
      surfaces: state.surfaces,
      rois: state.rois
    });
    if (resolvedTopology.adoptUnnamedKey) {
      // Put any reopened ROI back on the list before migrating keys so it is
      // never restored later under an obsolete topology key.
      restoreEdited();
      migrateTopologyState(
        state,
        resolvedTopology.adoptUnnamedKey,
        resolvedTopology.topologyKey,
        hemisphere
      );
    }
    const entry = {
      id: state.nextId++,
      name: file.name,
      hemisphere,
      mesh,
      geometry,
      graph,
      finder,
      index,
      openEdge: openCount > 0 ? openBoundary : null,
      normals,
      orientation: openCount > 0
        ? 1
        : surfaceOrientation(geometry.positions, normals),
      // What the loader added to every vertex, so exports can take it back off.
      translation: mesh.surfannotateTranslation || [0, 0, 0],
      // A label records coordinates as well as vertex indices, and they only
      // mean anything if this surface sits in the subject's anatomy.
      anatomical: hasAnatomicalCoordinates(file.name, isPlanar(geometry.positions)),
      labelValues: new Float32Array(geometry.vertexCount),
      overlays: [],
      activeOverlayId: null,
      identity: {
        numVertices: geometry.vertexCount,
        numTriangles: geometry.triangles.length / 3,
        sourceFile: file.name,
        triangleHash,
        ...(hemisphere ? { hemisphere } : {})
      },
      // Two surfaces are interchangeable for ROI purposes when they share
      // vertex count, triangulation, and hemisphere (fsaverage lh and rh share
      // one triangle list and must not share ROIs; unnamed surfaces share with
      // an existing same-triangulation surface with a notice).
      topologyKey: resolvedTopology.topologyKey
    };

    attachLabelLayer(mesh, entry.labelValues, currentLabelTable());
    const firstSurface = state.surfaces.length === 0;
    state.surfaces.push(entry);
    // Shared overlays already on a matching surface come onto this one too.
    if (ui.overlayShare.checked) {
      const seen = new Set();
      for (const other of matchingSurfaces(entry)) {
        for (const overlay of other.overlays) {
          if (overlay.groupId === undefined || seen.has(overlay.groupId)) continue;
          seen.add(overlay.groupId);
          cloneOverlayTo(entry, overlay);
        }
      }
    }
    activateSurface(entry.id);
    // The tools for the loaded surface; Saved ROIs and Export open when they
    // have something in them.
    if (firstSurface) {
      document.getElementById('overlayPanel').open = true;
      document.getElementById('annotationPanel').open = true;
    }

    const note = openCount > 0
      ? ' This surface is cut, so you can close an ROI against its edge.'
      : '';
    const shared = state.sessions.get(entry.topologyKey);
    const carried = shared && shared.clicks.length
      ? ` Border points carried over from ${state.surfaces.filter(
        (s) => s.topologyKey === entry.topologyKey).length - 1} matching surface(s).`
      : '';
    const elsewhere = state.rois.filter((roi) => roi.topologyKey !== entry.topologyKey);
    const hiddenBrief = elsewhere.length
      ? ` ${elsewhere.length} ROI(s) on other surfaces reappear when you switch back.`
      : '';
    const otherRoisNote = elsewhere.length
      ? ` ${elsewhere.length} ROI(s) on other surfaces are not shown here and reappear when you switch back.`
      : '';
    const sharedHemiNotice = !hemisphere && resolvedTopology.sharedWith
      ? ` No hemisphere in filename — sharing ROIs with ${resolvedTopology.sharedWith}.`
      : '';
    // Being able to close an ROI on the cut edge changes what the user can do; say so.
    setStatus(
      `${file.name}: ${geometry.vertexCount.toLocaleString()} vertices.${openCount > 0 ? ' This surface is cut.' : ''}${sharedHemiNotice}${hiddenBrief}`,
      {
        detail: `${(geometry.triangles.length / 3).toLocaleString()} faces.${note}${carried}${sharedHemiNotice}${otherRoisNote}`
      }
    );
  } catch (error) {
    if (mesh && !state.surfaces.some(entry => entry.mesh === mesh)) state.nv.removeMesh(mesh);
    if (error?.name === 'AbortError' && generation !== loadGeneration) {
      setStatus('Loading cancelled', { detail: file.name });
      renderLayerLists();
      return;
    }
    if (rethrow) throw error;
    // A parse failure deep inside NiiVue is otherwise silent and looks like
    // "nothing happened", so the reason goes to the status and the log.
    setStatus(`Could not read ${file.name} as a surface: ${error.message}`, {
      error: true,
      detail: 'Supported: FreeSurfer (lh.pial, lh.white, lh.inflated), GIfTI .surf.gii, ' +
        '.mz3, .obj, .stl, .ply, .vtk, .srf, .off.'
    });
    renderLayerLists();
  }
}

/**
 * Show one surface and hide the rest, then point every mirror in `state` at it.
 *
 * The ROI session follows the *topology*, not the file: switching between two
 * surfaces of the same subject keeps the border points, while switching to an
 * unrelated mesh gets a fresh session and leaves the first one intact to come
 * back to.
 */
function activateSurface(id, { announce = false } = {}) {
  const entry = state.surfaces.find((surface) => surface.id === id);
  if (!entry) return;
  // Before the active topology changes, or savedRois() would put it back on the
  // wrong surface's list.
  restoreEdited();
  syncSharedOverlays(activeSurface());

  state.activeId = id;
  for (const surface of state.surfaces) {
    surface.mesh.visible = surface.id === id;
  }

  let session = state.sessions.get(entry.topologyKey);
  if (!session) {
    session = new RoiSession(entry.graph, entry.finder, entry.geometry.positions, {
      openEdge: entry.openEdge
    });
    state.sessions.set(entry.topologyKey, session);
  }
  state.session = session;
  state.editIndex = -1;
  bindSession(entry, session);

  state.mesh = entry.mesh;
  state.geometry = entry.geometry;
  // state.graph and state.finder are bindSession's to write — it has just set
  // them to the CUT graph, and assigning entry.graph here would put the uncut
  // one back, defeat bindSession's own short-circuit, and force a second full
  // excludeVertices + pathfinder rebuild on every activation.
  state.index = entry.index;
  state.session = session;
  state.labelValues = entry.labelValues;
  state.meshIdentity = entry.identity;
  state.sourceName = entry.name;
  state.hasOpenBoundary = Boolean(entry.openEdge);
  state.awaitingSeed = false;

  const overlay = activeOverlay();
  state.overlayLayer = overlay ? overlay.layer : null;
  state.overlayAutoRange = overlay ? overlay.autoRange : null;

  ui.dropHint.hidden = true;
  ui.overlayInput.disabled = false;
  ui.overlayOpacity.disabled = false;
  showExportName();
  showCoordinateSource();
  syncOverlayControls();
  commitLayer(state.nv, entry.mesh);
  recomputeParcellation();

  if (announce) {
    const carried = session.clicks.length
      ? ` ${session.clicks.length} border point(s) carried over.`
      : '';
    // ROIs belong to a vertex indexing, so switching to a surface with a
    // different one hides them rather than losing them — say which, or it looks
    // like the work is gone.
    const elsewhere = state.rois.filter((roi) => roi.topologyKey !== entry.topologyKey);
    const hidden = elsewhere.length
      ? ` ${elsewhere.length} ROI(s) on other surfaces are not shown here — they use `
        + 'a different vertex indexing, and reappear when you switch back.'
      : '';
    // Hidden ROIs must stay visible in the status line, or the work looks lost.
    const hiddenBrief = elsewhere.length ? ` ${elsewhere.length} ROI(s) on other surfaces reappear when you switch back.` : '';
    setStatus(`Showing ${entry.name} — ` +
      `${entry.geometry.vertexCount.toLocaleString()} vertices.${hiddenBrief}`, { detail: `${carried}${hidden}`.trim() });
  }
}

function removeSurface(id) {
  const position = state.surfaces.findIndex((entry) => entry.id === id);
  if (position < 0) return;
  if (state.activeId === id) {
    restoreEdited();
    syncSharedOverlays(activeSurface());
  }
  const [entry] = state.surfaces.splice(position, 1);
  state.nv.removeMesh(entry.mesh);

  // Drop the shared session only once the last surface using that topology has
  // gone, or switching away and back would silently lose the border points.
  const stillUsed = state.surfaces.some((s) => s.topologyKey === entry.topologyKey);
  if (!stillUsed) {
    state.sessions.delete(entry.topologyKey);
    state.masks.delete(entry.topologyKey);
  }

  if (state.activeId !== id) {
    renderLayerLists();
    return;
  }
  const next = state.surfaces[position] || state.surfaces[position - 1];
  if (next) {
    activateSurface(next.id);
    setStatus(`Removed ${entry.name}; showing ${next.name}`);
    return;
  }

  // Nothing left.
  state.activeId = null;
  for (const key of ['mesh', 'geometry', 'graph', 'finder', 'index', 'session',
    'labelValues', 'meshIdentity', 'overlayLayer', 'overlayAutoRange']) {
    state[key] = null;
  }
  state.sourceName = '';
  state.hasOpenBoundary = false;
  ui.dropHint.hidden = false;
  ui.overlayInput.disabled = true;
  showExportName();
  showCoordinateSource();
  syncOverlayControls();
  renderLayerLists();
  // repaint() cannot do this: it returns early without a session, so every
  // control would keep the enabled state it had and then dereference null.
  resetControls();
  setStatus(`Removed ${entry.name}; load a surface to begin`);
}

async function addOverlay(file, { assertCurrent, rethrow = false, targetEntry = null, shareToEntries = null } = {}) {
  const entry = targetEntry ?? activeSurface();
  if (!entry) return;
  setStatus(`Loading overlay ${file.name}…`, { busy: true, cancel: Boolean(assertCurrent) });
  let layer = null;
  try {
    const currentColormap = selectedColormapKey();
    const defaultColormap = activeOverlay()?.autoInvertedGray && currentColormap === 'gray_inv'
      ? 'gray'
      : currentColormap;
    const display = {
      opacity: Number(ui.overlayOpacity.value),
      colormap: defaultColormap
    };
    const isLabel = await isFreeSurferLabel(file);
    assertCurrent?.();
    // NiiVue cannot read a FreeSurfer .label, so we expand it ourselves. It is
    // also sparse — a list of the vertices in the region — where every format
    // NiiVue does read is one value per vertex.
    if (isLabel) {
      const text = await file.text();
      assertCurrent?.();
      layer = attachValueLayer(state.nv, entry.mesh,
        labelToValues(text, entry.geometry.vertexCount).values,
        { ...display, name: file.name });
    } else {
      layer = await loadOverlay(state.nv, entry.mesh, file, display);
      assertCurrent?.();
    }

    const initialLayerState = overlayLayerState(layer);
    const overlay = {
      id: state.nextId++,
      name: file.name,
      layer,
      visible: true,
      opacity: Number(ui.overlayOpacity.value),
      autoRange: initialLayerState.range,
      // The mask is written into layer.values, so the originals have to survive
      // somewhere — this is the only copy of what the file actually said.
      baseValues: initialLayerState.values,
      allValues: initialLayerState.frames?.values ?? null,
      frameCount: initialLayerState.frames?.count ?? 1,
      frameIndex: 0,
      baseTransparentBelowCalMin: initialLayerState.transparentBelowCalMin,
      maskedBuffer: null,
      // Curvature is the anatomy the mask is meant to reveal, not data to be
      // masked. A default, not a rule: a curvature file under another name is
      // one checkbox away.
      ignoreMask: isCurvatureName(file.name),
      autoInvertedGray: initialLayerState.colormap === 'gray_inv' && defaultColormap === 'gray'
    };
    const prevActiveOverlayId = entry.activeOverlayId;
    const prevOverlayLayer = state.overlayLayer;
    const prevOverlayAutoRange = state.overlayAutoRange;
    const sharedClones = [];
    try {
      entry.overlays.push(overlay);
      entry.activeOverlayId = overlay.id;
      state.overlayLayer = layer;
      state.overlayAutoRange = overlay.autoRange;

      // readLayer appends, so the ROI layer is no longer last, and an exempt
      // overlay has to sink below the ones the mask cuts holes in.
      applyOverlayMask(entry, overlay);
      restackLayers(entry);

      syncOverlayControls();
      // Before the status line, so an overlay loaded while one of these maps is
      // already selected gets the same window, and the message reports it.
      const snapped = applyColormapWindow();
      // After the window, so the copies start with the same one. Same subject
      // means the same vertex indexing, and one value per vertex means the file
      // says the same thing on lh.white as on lh.inflated.
      const shareTargets = ui.overlayShare.checked ? null : shareToEntries;
      const shared = (ui.overlayShare.checked || (shareTargets && shareTargets.length > 0))
        ? shareOverlay(entry, overlay, shareTargets, sharedClones)
        : 0;
      const sharedNote = shared ? ` Applied to ${shared} matching surface${shared === 1 ? '' : 's'} too.` : '';
      const displayedRange = overlayLayerState(layer).range;
      const mapSuffix = overlay.frameCount > 1 ? ` (map 1 of ${overlay.frameCount})` : '';
      setStatus(`Overlay ${file.name} loaded${mapSuffix}`, {
        detail: (snapped
          ? snapped.note
          : `Display window ${displayedRange.low.toFixed(3)} to ${displayedRange.high.toFixed(3)}.`)
          + sharedNote
      });
      repaint();
    } catch (commitError) {
      const ovIdx = entry.overlays.indexOf(overlay);
      if (ovIdx !== -1) entry.overlays.splice(ovIdx, 1);
      entry.activeOverlayId = prevActiveOverlayId;
      state.overlayLayer = prevOverlayLayer;
      state.overlayAutoRange = prevOverlayAutoRange;
      for (const { surface, cloned } of sharedClones) {
        const ci = surface.overlays.indexOf(cloned);
        if (ci !== -1) surface.overlays.splice(ci, 1);
        const li = surface.mesh?.layers?.indexOf(cloned.layer) ?? -1;
        if (li !== -1) surface.mesh.layers.splice(li, 1);
      }
      throw commitError;
    }
  } catch (error) {
    if (layer && entry.mesh?.layers) {
      const idx = entry.mesh.layers.indexOf(layer);
      if (idx !== -1) entry.mesh.layers.splice(idx, 1);
    }
    if (rethrow) throw error;
    setStatus(`Could not load overlay ${file.name}: ${error.message}`, { error: true });
  }
}

/** True for a FreeSurfer .label, by extension or by its fixed first line. */
/**
 * Load the binary mask that decides where overlays are drawn at all.
 *
 * The FreeSurfer curv branch is not an optimisation. `NVMeshLoaders.readLayer`
 * picks its reader by sniffing the magic bytes, not the filename, so `lh.V1.mask`
 * lands in `readCURV` — which min-max normalises AND inverts. A binary mask
 * through that path comes back with every 1 as a 0, masking exactly the cortex
 * it was meant to keep, and looking entirely reasonable while it does.
 */
async function loadMask(file) {
  const entry = activeSurface();
  if (!entry) return;
  setStatus(`Loading mask ${file.name}…`, { busy: true });
  try {
    const vertexCount = entry.geometry.vertexCount;
    let values;
    if (await isFreeSurferLabel(file)) {
      values = labelToValues(await file.text(), vertexCount).values;
    } else {
      const buffer = await file.arrayBuffer();
      values = isCurvFormat(buffer)
        ? readCurvValues(buffer, vertexCount)
        : await readLayerValues(entry.mesh, file);
    }

    const mask = toBinaryMask(values);
    const kept = maskedInCount(mask);
    state.masks.set(entry.topologyKey, { name: file.name, mask });
    applyMaskToTopology(entry.topologyKey);
    syncMaskControls();
    commitLayer(state.nv, entry.mesh);
    repaint();
    setStatus(`Mask ${file.name}: overlays limited to ` +
      `${kept.toLocaleString()} of ${vertexCount.toLocaleString()} vertices`);
  } catch (error) {
    setStatus(`Could not load mask ${file.name}: ${error.message}`, { error: true });
  }
}

function clearMask() {
  const entry = activeSurface();
  if (!entry || !state.masks.delete(entry.topologyKey)) return;
  applyMaskToTopology(entry.topologyKey);
  syncMaskControls();
  commitLayer(state.nv, entry.mesh);
  repaint();
  setStatus('Mask cleared', { detail: 'Every overlay is drawn everywhere again.' });
}

/** Enable, disable and fill the mask controls for whatever surface is shown. */
function syncMaskControls() {
  const entry = activeSurface();
  const mask = activeMask(entry);
  ui.maskInput.disabled = !entry;
  ui.maskClear.disabled = !mask;
  // Both texts name the rule, not just its effect: "curvature is always shown"
  // says nothing about what counts as curvature, and a curvature file under
  // another name gets masked until the user finds the per-overlay switch.
  // The full rule — what counts as curvature — is in About.
  ui.maskHint.textContent = mask
    ? `${mask.name}: ${maskedInCount(mask.mask).toLocaleString()} vertices; curvature always shown.`
    : 'Optional: overlays are drawn only where the mask is non-zero.';
}

async function isFreeSurferLabel(file) {
  if (/\.label$/i.test(file.name)) return true;
  try {
    const head = await file.slice(0, 32).text();
    return head.startsWith('#!ascii label');
  } catch {
    return false;
  }
}

/** Make one of the active surface's overlays the one the controls edit. */
function selectOverlay(id) {
  const entry = activeSurface();
  if (!entry) return;
  entry.activeOverlayId = id;
  const overlay = activeOverlay();
  state.overlayLayer = overlay ? overlay.layer : null;
  state.overlayAutoRange = overlay ? overlay.autoRange : null;
  syncOverlayControls();
  repaint();
}

/**
 * Show or hide one overlay.
 *
 * NiiVue mesh layers have no visibility flag, so this rides on opacity — which
 * means the user's chosen opacity has to be remembered separately, or hiding
 * and re-showing a layer would silently reset it to opaque.
 */
function setOverlayVisible(id, visible) {
  const entry = activeSurface();
  const overlay = entry?.overlays.find((candidate) => candidate.id === id);
  if (!overlay) return;
  overlay.visible = visible;
  setOverlayDisplay(state.nv, entry.mesh, overlay.layer, {
    opacity: visible ? overlay.opacity : 0
  });
  renderLayerLists();
  renderColorLegend();
  repaint();
}

function removeOverlay(id) {
  const entry = activeSurface();
  if (!entry) return;
  const position = entry.overlays.findIndex((overlay) => overlay.id === id);
  if (position < 0) return;
  const [overlay] = entry.overlays.splice(position, 1);
  restackLayers(entry);
  // A shared overlay is one overlay on several surfaces; it goes from all of them.
  let elsewhere = 0;
  if (overlay.groupId !== undefined) {
    for (const other of matchingSurfaces(entry)) {
      const at = other.overlays.findIndex((candidate) => candidate.groupId === overlay.groupId);
      if (at < 0) continue;
      const [twin] = other.overlays.splice(at, 1);
      if (other.activeOverlayId === twin.id) other.activeOverlayId = other.overlays[0]?.id ?? null;
      restackLayers(other);
      commitLayer(state.nv, other.mesh);
      elsewhere++;
    }
  }

  if (entry.activeOverlayId === id) {
    const next = entry.overlays[position] || entry.overlays[position - 1];
    entry.activeOverlayId = next ? next.id : null;
  }
  const active = activeOverlay();
  state.overlayLayer = active ? active.layer : null;
  state.overlayAutoRange = active ? active.autoRange : null;

  syncOverlayControls();
  commitLayer(state.nv, entry.mesh);
  repaint();
  setStatus(`Removed overlay ${overlay.name}` +
    (elsewhere ? ` from this and ${elsewhere} matching surface${elsewhere === 1 ? '' : 's'}` : ''));
}

/** The other loaded surfaces with this one's vertex indexing — the same subject. */
function matchingSurfaces(entry) {
  return state.surfaces.filter((other) => other !== entry && other.topologyKey === entry.topologyKey);
}

/**
 * Put an overlay onto every matching surface as well, as one shared overlay.
 *
 * A NiiVue layer belongs to one mesh, so each surface gets its own layer built
 * from the same values; the copies are tied together by `groupId`, which is
 * what makes removing one remove all, and what lets a surface switch carry the
 * colour map, window, opacity and visibility across (`syncSharedOverlays`).
 *
 * @returns {number} how many surfaces received a copy
 */
function shareOverlay(entry, overlay, targets = null, record = null) {
  overlay.groupId ??= state.nextId++;
  let copies = 0;
  const candidates = targets
    ? matchingSurfaces(entry).filter((other) => targets.includes(other))
    : matchingSurfaces(entry);
  for (const other of candidates) {
    if (other.overlays.some((candidate) => candidate.groupId === overlay.groupId)) continue;
    // Separate loads retain their identity even when filenames match.
    const before = other.overlays.length;
    cloneOverlayTo(other, overlay);
    if (record && other.overlays.length > before) {
      record.push({ surface: other, cloned: other.overlays[other.overlays.length - 1] });
    }
    copies++;
  }
  return copies;
}

/**
 * Ticking the box after overlays are already loaded shares every one of them,
 * on every surface, so the order of loading and ticking does not matter.
 * Unticking only stops future sharing; what is already shared stays one
 * overlay, which the hint says.
 */
function shareAllOverlays() {
  const entry = activeSurface();
  if (!entry) return;
  let copies = 0;
  let shared = 0;
  for (const surface of state.surfaces) {
    for (const overlay of [...surface.overlays]) {
      const before = overlay.groupId;
      copies += shareOverlay(surface, overlay);
      if (before === undefined) shared++;
    }
  }
  syncSharedOverlays(entry);
  renderLayerLists();
  repaint();
  if (!matchingSurfaces(entry).length) {
    setStatus(`No other loaded surface has the same vertices as ${entry.name}`, {
      detail: 'A surface of the same subject loaded later will receive the overlays.'
    });
    return;
  }
  if (shared) {
    setStatus(`${shared} overlay${shared === 1 ? '' : 's'} now shared`, {
      detail: `Across every surface with the same vertices (${copies} cop${copies === 1 ? 'y' : 'ies'} made).`
    });
  } else {
    setStatus('Every overlay is already shared');
  }
}

/** A copy of `source` on `target`, with the same values and display. */
function cloneOverlayTo(target, source) {
  const sourceState = overlayLayerState(source.layer);
  const layer = attachValueLayer(state.nv, target.mesh, Float32Array.from(source.baseValues), {
    name: source.name,
    colormap: sourceState.colormap,
    opacity: source.visible ? source.opacity : 0
  });
  setOverlayWindow(layer, sourceState.range.low, sourceState.range.high);
  const copy = {
    id: state.nextId++,
    name: source.name,
    layer,
    visible: source.visible,
    opacity: source.opacity,
    autoRange: source.autoRange,
    baseValues: layer.values,
    allValues: source.allValues,
    frameCount: source.frameCount,
    frameIndex: source.frameIndex,
    baseTransparentBelowCalMin: source.baseTransparentBelowCalMin,
    maskedBuffer: null,
    ignoreMask: source.ignoreMask,
    groupId: source.groupId
  };
  target.overlays.push(copy);
  target.activeOverlayId ??= copy.id;
  applyOverlayMask(target, copy);
  restackLayers(target);
  commitLayer(state.nv, target.mesh);
  return copy;
}

/**
 * Publish the active surface's shared settings before leaving or removing it.
 * Updating every sibling also covers navigation through unrelated topologies.
 */
function syncSharedOverlays(from) {
  if (!from) return;
  for (const to of matchingSurfaces(from)) syncOverlaySettings(from, to);
}

function syncOverlaySettings(from, to) {
  let changed = false;
  for (const overlay of to.overlays) {
    if (overlay.groupId === undefined) continue;
    const sibling = from.overlays.find((candidate) => candidate.groupId === overlay.groupId);
    if (!sibling) continue;
    const siblingState = overlayLayerState(sibling.layer);
    overlay.visible = sibling.visible;
    overlay.opacity = sibling.opacity;
    overlay.ignoreMask = sibling.ignoreMask;
    if (sibling.frameIndex !== overlay.frameIndex && overlay.allValues) {
      overlay.frameIndex = sibling.frameIndex;
      overlay.baseValues = extractOverlayFrame(
        overlay.allValues, to.geometry.vertexCount, overlay.frameIndex, overlay.frameCount
      );
      overlay.autoRange = sibling.autoRange;
    }
    setOverlayDisplay(state.nv, to.mesh, overlay.layer, {
      colormap: siblingState.colormap,
      opacity: overlay.visible ? overlay.opacity : 0
    });
    setOverlayWindow(overlay.layer, siblingState.range.low, siblingState.range.high);
    applyOverlayMask(to, overlay);
    changed = true;
  }
  const active = from.overlays.find((candidate) => candidate.id === from.activeOverlayId);
  if (active && active.groupId !== undefined) {
    const twin = to.overlays.find((candidate) => candidate.groupId === active.groupId);
    if (twin) to.activeOverlayId = twin.id;
  }
  if (changed) {
    restackLayers(to);
    commitLayer(state.nv, to.mesh);
  }
}

/** Enable, disable and fill the overlay controls for whatever is selected. */
function syncOverlayControls() {
  const overlay = activeOverlay();
  const controls = [ui.overlayColormap, ui.overlayMin, ui.overlayMax, ui.overlayRangeReset,
    ui.overlayIgnoreMask];
  for (const control of controls) control.disabled = !overlay;
  ui.overlayOpacity.disabled = !overlay;

  ui.overlaySelectedHint.hidden = !overlay;
  const multiFrame = Boolean(overlay && overlay.frameCount > 1);
  ui.overlayFrameRow.hidden = !multiFrame;
  ui.overlayFrame.disabled = !multiFrame;
  if (multiFrame) {
    ui.overlayFrameLabel.textContent = `Map (1–${overlay.frameCount})`;
    ui.overlayFrame.max = String(overlay.frameCount);
    ui.overlayFrame.value = String(overlay.frameIndex + 1);
  } else {
    ui.overlayFrameLabel.textContent = 'Map';
    ui.overlayFrame.value = '1';
  }
  if (overlay) {
    const layerState = overlayLayerState(overlay.layer);
    ui.overlaySelectedHint.textContent = `Editing ${overlay.name}.`;
    // The layer holds one key; the picker and the flip box are its two halves.
    ui.overlayColormap.value = baseColormap(layerState.colormap);
    ui.overlayFlip.checked = isFlipped(layerState.colormap);
    ui.overlayOpacity.value = String(overlay.opacity);
    ui.overlayIgnoreMask.checked = overlay.ignoreMask;
    showOverlayRange(overlay.layer);
  } else {
    // Blank rather than leave another surface's numbers sitting in the boxes,
    // where they read as this surface's settings.
    ui.overlayMin.value = '';
    ui.overlayMax.value = '';
    ui.overlayIgnoreMask.checked = false;
    ui.overlayFlip.checked = false;
  }
  syncFlipControl();
  syncMaskControls();
  renderColorLegend();
  renderLayerLists();
}

/**
 * The flip box is live only for a polar-angle map. It keeps its state while
 * disabled, so a flip set for one hemisphere survives a look at eccentricity
 * and comes back with the next polar-angle map.
 */
function syncFlipControl() {
  ui.overlayFlip.disabled = !activeOverlay() || !canFlip(ui.overlayColormap.value);
}

/** The key the controls currently describe: the picked map, mirrored if asked. */
function selectedColormapKey() {
  return colormapKey(ui.overlayColormap.value, ui.overlayFlip.checked);
}

/**
 * Give the selected colour map the display window it needs, if it needs one.
 * `colormapWindow` owns the rule; `state.overlayAutoRange` is untouched, so Auto
 * remains the way back.
 *
 * @returns {{low: number, high: number, note: string}|null} what was applied
 */
function applyColormapWindow() {
  const overlay = activeOverlay();
  const layer = state.overlayLayer;
  if (!overlay || !layer) return null;
  // The overlay's own values, not the layer's: under a mask those are mostly
  // -Infinity, and the window should describe the data, not the visible remnant
  // of it. It is also what makes the window survive loading a mask.
  const snapped = colormapWindow(
    selectedColormapKey(), overlay.baseValues, state.overlayAutoRange
  );
  if (!snapped) return null;

  setOverlayWindow(layer, snapped.low, snapped.high);
  showOverlayRange(layer);
  commitOverlay();
  renderColorLegend();
  return snapped;
}

/** How big the colour field is drawn, in CSS pixels. */
const LEGEND_WHEEL_SIZE = 96;
const LEGEND_BAR_WIDTH = 132;
const LEGEND_BAR_HEIGHT = 10;

/**
 * Draw the active overlay's colour scale over the bottom-left of the view.
 *
 * `sampledColormap()` returns the LUT that the shader samples. Reading that LUT
 * instead of this app's control points keeps the legend and the surface in sync,
 * and it gives NiiVue's own maps a legend too.
 */
function renderColorLegend() {
  const overlay = activeOverlay();
  const layer = overlay?.layer;
  const showing = Boolean(layer) && overlay.visible && state.legendVisible;
  ui.colorLegend.hidden = !showing;
  if (!showing) return;

  const key = selectedColormapKey();
  const kind = legendKind(key);
  ui.colorLegend.dataset.kind = kind;

  const width = kind === 'bar' ? LEGEND_BAR_WIDTH : LEGEND_WHEEL_SIZE;
  const height = kind === 'bar' ? LEGEND_BAR_HEIGHT : LEGEND_WHEEL_SIZE;
  paintLegendCanvas(kind, sampledColormap(state.nv, key), width, height);

  const range = overlayLayerState(layer).range;
  ui.colorLegendTicks.replaceChildren(
    ...legendRings(kind),
    ...legendTicks(kind, range.low, range.high).map((tick) => placeTick(kind, tick))
  );
  ui.colorLegendCaption.textContent = overlay.name;
}

/** Paint at device resolution, so the wheel's rim is not a staircase. */
function paintLegendCanvas(kind, lut, width, height) {
  const canvas = ui.colorLegendCanvas;
  const ratio = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  // The plot box, not the canvas: the shared viewer stylesheet stretches every
  // canvas under the canvas wrapper to its container, so the box sets the size.
  const plot = canvas.parentElement;
  plot.style.width = `${width}px`;
  plot.style.height = `${height}px`;

  const pixels = paintLegend(kind, lut, canvas.width, canvas.height);
  canvas.getContext('2d').putImageData(
    new ImageData(pixels, canvas.width, canvas.height), 0, 0
  );
}

/**
 * Turn one tick's unit coordinates into a positioned label. A bar tick has only
 * an x along the bar; a wheel tick is on a unit circle with y upward, which is
 * the flip in the second branch.
 */
function placeTick(kind, tick) {
  const label = document.createElement('span');
  label.className = 'color-legend-tick';
  label.textContent = tick.label;
  if (kind === 'bar') {
    label.style.left = `${tick.x * 100}%`;
  } else {
    label.style.left = `${50 + tick.x * 50}%`;
    label.style.top = `${50 - tick.y * 50}%`;
  }
  return label;
}

/** The eccentricity rings the labels are read against; the other kinds have none. */
function legendRings(kind) {
  if (kind !== 'eccentricity') return [];
  return [1 / 3, 2 / 3].map((fraction) => {
    const ring = document.createElement('span');
    ring.className = 'color-legend-ring';
    ring.style.width = `${fraction * 100}%`;
    return ring;
  });
}

/**
 * Rebuild the layer stack bottom-up: overlays exempt from the mask, then the
 * overlays it applies to, then the ROI layer on top.
 *
 * The exempt ones have to be underneath or the mask reveals nothing — curvature
 * loaded *after* a retinotopy map would sit over the holes the mask punches and
 * the whole feature would look broken. `entry.overlays` is reordered to match so
 * the list in the panel reads bottom-to-top like the render does.
 */
function restackLayers(entry) {
  entry.overlays.sort((a, b) => Number(b.ignoreMask) - Number(a.ignoreMask));
  replaceLayerStack(entry.mesh, entry.overlays.map((overlay) => overlay.layer));
  attachLabelLayer(entry.mesh, entry.labelValues, currentLabelTable());
}

/** The mask covering a surface's topology, or null when none is loaded. */
function activeMask(entry) {
  return entry ? state.masks.get(entry.topologyKey) || null : null;
}

/**
 * Point one overlay's layer at the values it should render.
 *
 * NiiVue mesh layers have no per-vertex alpha — `blendColormap` drops a vertex
 * only when its value is below `cal_min` — so the mask lives in the values
 * themselves, and the untouched originals have to be kept on the side. See
 * niivue/overlayMask.js for why the sentinel is -Infinity and why the kept
 * values are clamped.
 */
function applyOverlayMask(entry, overlay) {
  const mask = overlay.ignoreMask ? null : activeMask(entry);
  const layer = overlay.layer;

  if (!mask) {
    setOverlayValues(layer, overlay.baseValues, overlay.baseTransparentBelowCalMin);
    return;
  }
  overlay.maskedBuffer ||= new Float32Array(overlay.baseValues.length);
  const values = maskedValues(
    overlay.baseValues, mask.mask, overlayLayerState(layer).range.low, overlay.maskedBuffer
  );
  setOverlayValues(layer, values, true);
}

/** Re-derive every overlay of every surface the mask covers. */
function applyMaskToTopology(topologyKey) {
  for (const entry of state.surfaces) {
    if (entry.topologyKey !== topologyKey) continue;
    for (const overlay of entry.overlays) applyOverlayMask(entry, overlay);
    restackLayers(entry);
  }
}

/**
 * Push the active overlay to the GPU, re-deriving its values first.
 *
 * Every path that moves the display window has to go through here rather than
 * calling commitLayer directly: the mask clamps kept values up to `cal_min`, so
 * a window that moved without a re-derive would render the old clamp.
 */
function commitOverlay() {
  const entry = activeSurface();
  const overlay = activeOverlay();
  if (entry && overlay) applyOverlayMask(entry, overlay);
  commitLayer(state.nv, state.mesh);
}

// -- the layer lists ------------------------------------------------------

/** A compact icon button for the layer rows. */
/**
 * @param {string|Node} glyph a character, or an element such as `arrowIcon()`
 */
function iconButton(glyph, title, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'layer-icon nd-btn-icon nd-btn-icon-sm';
  button.title = title;
  button.setAttribute('aria-label', title);
  if (typeof glyph === 'string') button.textContent = glyph;
  else button.append(glyph);
  button.addEventListener('click', onClick);
  return button;
}

/**
 * A triangle drawn as SVG rather than typed as ▲/▼. A text glyph is centred by
 * its line box, and the ink of a triangle sits off-centre inside that box, so
 * the flat edge and the apex were never symmetric about the button. A 10×8
 * polygon in a grid cell is centred by construction.
 * @param {'up'|'down'} direction
 */
function arrowIcon(direction) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 10 8');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('layer-arrow');
  const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
  polygon.setAttribute('points', direction === 'up' ? '5,0 10,8 0,8' : '0,0 10,0 5,8');
  svg.append(polygon);
  return svg;
}

function makeRemoveButton(title, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'layer-remove nd-btn-icon nd-btn-icon-sm';
  button.title = title;
  button.setAttribute('aria-label', title);
  // U+2715, from the same Dingbats block as the pencil, so the two match in
  // weight; the multiplication sign renders tiny in Pontano Sans.
  button.textContent = '\u2715';
  button.addEventListener('click', onClick);
  return button;
}

/**
 * Rebuild both lists from state.
 *
 * These lists, not the file inputs, are the record of what is loaded. A native
 * `<input type="file">` shows only the last file picked through it and shows
 * nothing at all for a drag-and-drop, which is why dropping a surface used to
 * look like nothing had happened.
 */
function renderLayerLists() {
  ui.surfaceList.innerHTML = '';
  for (const entry of state.surfaces) {
    const item = document.createElement('li');
    if (entry.id === state.activeId) item.classList.add('selected');

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'activeSurface';
    radio.checked = entry.id === state.activeId;
    radio.id = `surface-${entry.id}`;
    radio.addEventListener('change', () => activateSurface(entry.id, { announce: true }));

    const name = document.createElement('label');
    name.className = 'layer-name';
    name.htmlFor = radio.id;
    name.textContent = entry.name;
    name.title = entry.name;

    const meta = document.createElement('span');
    meta.className = 'layer-meta';
    meta.textContent = `${Math.round(entry.geometry.vertexCount / 1000)}k`;
    meta.title = `${entry.geometry.vertexCount.toLocaleString()} vertices`;

    item.append(radio, name, meta,
      makeRemoveButton(`Remove ${entry.name}`, () => removeSurface(entry.id)));
    ui.surfaceList.appendChild(item);
  }

  ui.roiList.innerHTML = '';
  const rois = savedRois();
  rois.forEach((roi, index) => {
    const item = document.createElement('li');
    const isTarget = roi.id === state.selectedRoiId;
    // `selected` is the shared "active row" look; `export-target` is stronger,
    // because this selection changes what a button *writes* and a pale tint
    // was not enough to tell which ROI the next export would be.
    if (isTarget) item.classList.add('selected', 'export-target', 'nd-result-selected');
    if (roi.error) item.classList.add('unresolved');

    const show = document.createElement('input');
    show.type = 'checkbox';
    show.checked = roi.visible;
    show.title = `Show ${roi.name} on the surface`;
    show.setAttribute('aria-label', `Show ${roi.name}`);
    show.addEventListener('change', () => setRoiVisible(roi.id, show.checked));

    const order = document.createElement('span');
    order.className = 'layer-meta';
    order.textContent = `${index + 1}.`;

    // The ROI's own fill colour, so the row and the surface can be matched.
    const swatch = document.createElement('span');
    swatch.className = 'layer-swatch nd-result-swatch';
    swatch.style.background = cssColor(SAVED_ROI_COLORS[roi.colorIndex % SAVED_ROI_COLORS.length]);
    swatch.setAttribute('aria-hidden', 'true');

    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'layer-name';
    name.textContent = roi.name;
    name.title = roi.error
      ? `${roi.name}: ${ROI_ERRORS[roi.error] || roi.error}`
      : isTarget
        ? `${roi.name} is what the export buttons write. Click to deselect`
        : `Select ${roi.name} for export`;
    name.setAttribute('aria-pressed', String(isTarget));
    name.addEventListener('click', () => selectRoi(roi.id));


    const up = iconButton(arrowIcon('up'), `Move ${roi.name} up`, () => moveRoi(roi.id, -1));
    up.disabled = index === 0;
    const down = iconButton(arrowIcon('down'), `Move ${roi.name} down`, () => moveRoi(roi.id, 1));
    down.disabled = index === rois.length - 1;
    const reopen = iconButton('\u270e', `Reopen ${roi.name} to adjust its border`,
      () => reopenRoi(roi.id));
    reopen.classList.add('layer-edit');

    item.append(show, order, swatch, name, up, down, reopen,
      makeRemoveButton(`Remove ${roi.name}`, () => removeRoi(roi.id)));
    ui.roiList.appendChild(item);
  });

  ui.overlayList.innerHTML = '';
  const entry = activeSurface();
  for (const overlay of entry ? entry.overlays : []) {
    const item = document.createElement('li');
    if (overlay.id === entry.activeOverlayId) item.classList.add('selected');

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = overlay.visible;
    check.title = 'Show this overlay';
    check.setAttribute('aria-label', `Show ${overlay.name}`);
    check.addEventListener('change', () => setOverlayVisible(overlay.id, check.checked));

    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'layer-name';
    name.textContent = overlay.name;
    name.title = `Edit the colour map and range of ${overlay.name}`;
    name.addEventListener('click', () => selectOverlay(overlay.id));

    item.append(check, name,
      makeRemoveButton(`Remove ${overlay.name}`, () => removeOverlay(overlay.id)));
    ui.overlayList.appendChild(item);
  }
  showExportName();
  ui.roiImport.disabled = !activeSurface();
}

/** Show a sensible number of decimals for whatever the overlay's units are. */
function showOverlayRange(layer) {
  const { low, high } = overlayLayerState(layer).range;
  const span = Math.abs(high - low);
  const decimals = rangeDecimals(span);
  ui.overlayMin.value = Number(low.toFixed(decimals));
  ui.overlayMax.value = Number(high.toFixed(decimals));
  ui.overlayMin.step = String(Number((span / 100).toFixed(decimals)) || 'any');
  ui.overlayMax.step = ui.overlayMin.step;
}

/**
 * True when the geometry has no thickness — a flattened patch, whatever it is
 * called. Cheaper and more reliable than trusting the filename.
 */
function isPlanar(positions) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let v = 0; v < positions.length; v += 3) {
    if (positions[v] < minX) minX = positions[v];
    if (positions[v] > maxX) maxX = positions[v];
    if (positions[v + 1] < minY) minY = positions[v + 1];
    if (positions[v + 1] > maxY) maxY = positions[v + 1];
    if (positions[v + 2] < minZ) minZ = positions[v + 2];
    if (positions[v + 2] > maxZ) maxZ = positions[v + 2];
  }
  const spans = [maxX - minX, maxY - minY, maxZ - minZ];
  const largest = Math.max(...spans);
  return largest > 0 && spans.some((span) => span < largest * 1e-4);
}

/**
 * Say where the exported coordinates come from, and warn when they are not
 * anatomical.
 *
 * A label's vertex indices are right whatever surface it was drawn on, and that
 * is all freeview and mris_anatomical_stats read. The x/y/z are only meaningful
 * on a surface that sits in the subject's anatomy, and nothing in the file says
 * which — so it has to be said here, before the file is written.
 */
function showCoordinateSource() {
  const entry = activeSurface();
  // The hint is one line; the reasoning behind a warning is its tooltip.
  if (!entry) {
    ui.exportHint.textContent = "Coordinates are written in the loaded surface's space.";
    ui.exportHint.classList.remove('warn');
    return;
  }
  if (entry.anatomical) {
    ui.exportHint.textContent =
      `Coordinates come from ${entry.name}, in tkreg (surface) RAS.`;
    ui.exportHint.classList.remove('warn');
    return;
  }

  const kind = surfaceKind(entry.name);
  const flattened = kind === FLAT || isPlanar(entry.geometry.positions);
  // An anatomical surface only helps if it shares the vertex indexing: that is
  // what makes it the same ROI. A different indexing is a different surface as
  // far as every ROI, click and label index is concerned.
  const donor = state.surfaces.find((other) => other.anatomical
    && other.topologyKey === entry.topologyKey);

  const what = flattened ? 'a flat patch' : kind === SPHERE ? 'a sphere'
    : kind === INFLATED ? 'an inflated surface' : `${kind}`;
  const where = flattened ? 'the patch' : kind === SPHERE ? 'the sphere' : 'the inflated shape';
  let advice;
  let brief;
  if (donor) {
    brief = `Switch to ${donor.name} before exporting for brain coordinates.`;
    advice = `Switch to ${donor.name} before exporting if you need brain coordinates — `
      + 'the ROIs come with you, because the vertices are the same. Vertex indices are '
      + 'correct either way, which is all freeview and mris_anatomical_stats use.';
  } else if (flattened) {
    brief = 'Its vertex indices belong to this patch alone.';
    // A patch is a cut of a surface, renumbered, so it has fewer vertices than
    // the native surface. Sending someone to lh.pial here would hide their work
    // rather than fix anything — the ROIs belong to this indexing.
    advice = 'A flat patch also has a different number of vertices from the native '
      + 'surface it was cut from, so its vertex indices — and the ROIs drawn on it — '
      + 'belong to this patch alone. Export from here and use the file with the patch.';
  } else {
    brief = 'Vertex indices are fine; export from lh.white or lh.pial for x/y/z.';
    advice = 'Vertex indices are correct, which is all freeview, mris_anatomical_stats '
      + 'and mri_label2label (by index) use, so exporting from here is fine for them. '
      + 'Tools that read the coordinates — mri_label2vol, mri_label2label --regmethod '
      + "coords — need a folded surface: load this subject's lh.white or lh.pial, "
      + 'switch to it and export from there. The ROIs come with you, because the '
      + 'vertices are the same.';
  }

  ui.exportHint.textContent = `${entry.name} x/y/z are not anatomical. ${brief} `;
  // A tooltip, not a title attribute, so the reasoning is reachable by keyboard and touch.
  ui.exportHint.append(renderInfoIcon(`${entry.name} is ${what}, so its x/y/z are not anatomical: they are `
    + `positions on ${where}, not in the brain. ` + advice, { label: 'About these coordinates' }));
  bindInfoTooltips(ui.exportHint);
  ui.exportHint.classList.add('warn');
}

/** A palette entry in 0..1 as a CSS colour. */
function cssColor([r, g, b]) {
  return `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)})`;
}

function showExportName() {
  const hint = el('exportNameHint');
  if (!state.mesh) {
    hint.textContent = 'Used in the file name and inside the file.';
    return;
  }
  if (state.editing) {
    hint.textContent = `${state.editing.name} is reopened for editing; save or clear it first.`;
    return;
  }
  const chosen = selectedRoi();
  if (chosen) {
    hint.textContent = `Exporting the saved ROI ${chosen.name}, as ${exportStem()}.\u2026`;
  } else if (savedRois().length) {
    hint.textContent = 'Select a saved ROI in the list to export it.';
  } else {
    hint.textContent = 'Exports write saved ROIs: save the filled region, then export it from here.';
  }
}

function setMode(mode) {
  if (!state.session) return;
  // A pending "click inside the region you want" would otherwise swallow the
  // first click in the new mode, which lands as a fill instead of a landmark.
  state.awaitingSeed = false;
  state.session.setMode(mode);
  const isRoi = mode === MODE_ROI;
  ui.modeRoi.classList.toggle('active', isRoi);
  ui.modePoints.classList.toggle('active', !isRoi);
  ui.modeRoi.setAttribute('aria-checked', String(isRoi));
  ui.modePoints.setAttribute('aria-checked', String(!isRoi));
  ui.roiControls.hidden = !isRoi;
  ui.pointControls.hidden = isRoi;
  setStatus(isRoi ? 'Click along the ROI border' : 'Click to place landmarks');
  repaint();
}

function vertexAt(event) {
  if (!state.mesh) return -1;
  const rect = ui.canvas.getBoundingClientRect();
  const mm = pickWorldMm(
    state.nv, event.clientX - rect.left, event.clientY - rect.top, state.pickMemo
  );
  return resolveVertex(state.index, mm);
}

/** The same cap the legend uses, so both overlays rasterise at one ratio. */
function pixelRatio() {
  return Math.min(window.devicePixelRatio || 1, 3);
}

/**
 * One marker, rasterised once and kept. Cached on shape, colour and ratio
 * together: all three change what the pixels are, and nothing else does.
 */
function markerCanvas(shape, colorKey, ratio) {
  const key = `${shape}|${colorKey}|${ratio}`;
  const cached = state.spriteCache.get(key);
  if (cached) return cached;

  const { core, rim } = MARKER_COLORS[colorKey] || MARKER_COLORS.white;
  const sprite = markerSprite({
    shape,
    radius: MARKER_RADIUS * ratio,
    core,
    rim,
    stroke: MARKER_STROKE * ratio,
    halo: MARKER_HALO * ratio
  });

  const canvas = document.createElement('canvas');
  canvas.width = sprite.size;
  canvas.height = sprite.size;
  canvas.getContext('2d').putImageData(
    new ImageData(sprite.pixels, sprite.size, sprite.size), 0, 0
  );

  const entry = { canvas, centre: sprite.centre };
  state.spriteCache.set(key, entry);
  return entry;
}

/**
 * Project the clicks and the landmarks onto the overlay canvas.
 *
 * Reads the matrices back from NiiVue rather than tracking the camera itself,
 * so there is no second copy of the view state to keep in step. Back-facing
 * markers are dropped on a closed surface; on a cut one there is no far side to
 * hide, and `meshOrientation` would have nothing to measure either.
 */
function renderMarkers() {
  const canvas = ui.markerOverlay;
  const session = state.session;
  const ratio = pixelRatio();
  const width = Math.round(canvas.clientWidth * ratio);
  const height = Math.round(canvas.clientHeight * ratio);
  if (width <= 0 || height <= 0) return;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);
  const entry = activeSurface();
  if (!session || !entry || !state.mesh) return;

  const { mvp, normal } = renderMatrices(state.nv);
  const cull = entry.openEdge ? null : entry.normals;
  const shape = ui.markerShape.value;
  const colorKey = ui.markerColor.value;

  // Border points and landmarks differ by shape, not by colour: colour is
  // carrying contrast against the surface now, so it is not free to carry
  // identity as well.
  const groups = [
    { vertices: session.clicks, shape },
    {
      vertices: session.points.map((point) => point.vertex),
      shape: shape === MARKER_CROSS ? MARKER_CIRCLE : MARKER_CROSS
    }
  ];

  for (const group of groups) {
    if (!group.vertices.length) continue;
    const sprite = markerCanvas(group.shape, colorKey, ratio);
    const placed = projectMarkers({
      mvp,
      positions: entry.geometry.positions,
      vertices: group.vertices,
      width,
      height,
      normals: cull,
      normalMatrix: normal,
      orientation: entry.orientation,
      margin: MARKER_MARGIN * ratio
    });
    for (const marker of placed) {
      ctx.drawImage(
        sprite.canvas,
        Math.round(marker.x) - sprite.centre,
        Math.round(marker.y) - sprite.centre
      );
    }
  }
}

/**
 * Coalesce marker redraws onto one animation frame.
 *
 * The camera callbacks fire far more often than once a frame during a rotate
 * drag — the same reason the hover picker is throttled — and every one of them
 * would otherwise re-project and re-blit the whole set.
 */
function scheduleMarkers() {
  if (state.markersPending) return;
  state.markersPending = true;
  requestAnimationFrame(() => {
    state.markersPending = false;
    renderMarkers();
  });
}

/** A press that moves more than this many CSS pixels is a rotate, not a click. */
const CLICK_SLOP_PX = 5;

function onPointerDown(event) {
  if (event.button !== 0) return;
  state.pressOrigin = { x: event.clientX, y: event.clientY, time: performance.now() };
}

function onPointerUp(event) {
  const press = state.pressOrigin;
  state.pressOrigin = null;
  if (!press || event.button !== 0) return;

  const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y);
  if (moved > CLICK_SLOP_PX) return; // the user was rotating the surface
  onCanvasClick(event);
}

function onCanvasClick(event) {
  if (!state.session) return;
  const vertex = vertexAt(event);
  if (vertex < 0) return; // the ray missed the surface
  handleVertexClick(vertex);
}

/**
 * Everything a click means once the picker has resolved it to a vertex.
 *
 * Split from onCanvasClick so it can be driven by index: aiming a synthetic
 * mouse event at one particular vertex of a 163k-vertex mesh in a 3D view is
 * not something a test can do reliably.
 */
function handleVertexClick(vertex) {
  // A vertex owned by an ROI above this one in the list is cut out of the
  // graph, so no path can reach it. Say whose it is, rather than accept the
  // click and fail at "Close ROI" with an unexplained gap.
  //
  // Lead with the edge closure. Reaching into a finished ROI is almost always
  // an attempt to share its border, and closing against it does that exactly —
  // no shared points to click at all. Reordering and reopening stay as the
  // answer for the rarer case where the point really does have to be inside.
  if (state.excluded && isIsolated(state.graph, vertex)) {
    const owner = savedRois().find((roi) => roi.mask && roi.mask[vertex]);
    const whose = owner ? owner.name : 'an ROI above this one in the list';
    setStatus(`That point belongs to ${whose}; use "${EDGE_LABELS.roi.label}" to share its border`, {
      detail: 'Place your points on open cortex: its rim closes the region for you. ' +
        `To draw inside it, move this ROI below ${whose} in the list, or reopen it.`
    });
    return;
  }

  if (state.awaitingSeed) {
    state.awaitingSeed = false;
    runFill(vertex);
    return;
  }

  if (state.session.mode === MODE_ROI) {
    state.session.addClick(vertex);
    setStatus(`${state.session.clicks.length} point(s) on the border`);
  } else {
    const result = state.session.togglePoint(vertex);
    setStatus(result.added
      ? `Landmark at vertex ${vertex}`
      : `Removed the landmark at vertex ${vertex}`);
    if (result.added) document.getElementById('exportPanel').open = true;
  }
  repaint();
}

function onCanvasHover(event) {
  if (!state.mesh || event.buttons !== 0) return;
  // Read-out only. An earlier version traced a live path from the last click to
  // the cursor; it made the surface busy, and every hover moved NiiVue's
  // crosshair, which is the same state the click picker reads - so the next
  // click was frequently mistaken for a miss and dropped.
  // A depth pick is two full-scene renders and a synchronous gl.readPixels. Run
  // one per animation frame at most, and never while one is in flight: without
  // this, every mouse move over the canvas costs a pick, which on a software
  // renderer — a Neurodesk container or VDI session, not just CI — is half a
  // second each and the app appears frozen whenever the pointer is over it.
  if (state.hoverPending) return;
  state.hoverPending = true;
  requestAnimationFrame(() => {
    state.hoverPending = false;
    if (!state.session) return;
    const vertex = vertexAt(event);
    ui.vertexReadout.textContent = vertex >= 0 ? `vertex ${vertex}` : '';
  });
}

function runFill(seed = -1) {
  const session = state.session;
  if (!session.closed) {
    setStatus(SESSION_ERRORS.NOT_CLOSED, { error: true });
    return;
  }
  // A *loop* on a surface with an open edge is not necessarily split in two, so
  // automatic interior detection is not safe there. An edge closure is different:
  // closeOnEdge has already proved the border separates the surface, and the
  // candidate regions are enumerated rather than guessed at.
  const needsSeed = state.hasOpenBoundary && seed < 0 && session.closure !== CLOSURE_EDGE;
  if (needsSeed) {
    state.awaitingSeed = true;
    setStatus('This surface has an open edge — click inside the region you want');
    return;
  }

  const result = session.fill({
    seed,
    includeBoundary: ui.includeBoundary.checked
  });

  if (!result.ok) {
    const message = FILL_ERRORS[result.error] || SESSION_ERRORS[result.error] || result.error;
    setStatus(message);
    if (result.error === 'AMBIGUOUS_REGION' || result.error === 'FILL_ESCAPED') {
      state.awaitingSeed = true;
    }
    repaint();
    return;
  }

  const pieces = result.components > 1
    ? `In ${result.components} separate pieces — the boundary probably crosses itself. `
    : '';
  const otherSide = session.regionOrder.length > 1
    ? 'If that is the wrong side of the border, take the other side.'
    : '';
  // Save lives in Saved ROIs, so that is the panel with something to do now.
  document.getElementById('roiPanel').open = true;
  setStatus(`Filled ${result.count.toLocaleString()} vertices`, { detail: `${pieces}${otherSide}`.trim() });
  repaint();
}

/**
 * Rebuild the label array from session state and push it to the GPU.
 * `previewPath` is the not-yet-committed segment under the cursor.
 */
function paintLabels() {
  const session = state.session;
  if (!session || !state.mesh) return;

  state.labelValues.fill(LABEL_NONE);

  // Completed ROIs sit underneath whatever is being drawn now.
  savedRois().forEach((roi, index) => {
    if (!roi.visible || !roi.mask) return;
    const key = LABEL_SAVED_BASE + index;
    for (let v = 0; v < state.labelValues.length; v++) {
      if (roi.mask[v]) state.labelValues[v] = key;
    }
  });

  if (session.filled) {
    for (let v = 0; v < state.labelValues.length; v++) {
      if (session.filled[v]) state.labelValues[v] = LABEL_REGION;
    }
  }

  // The traced boundary sits on top of everything else. The clicks and the
  // landmarks are no longer painted here at all — they go on the overlay, which
  // is also why they no longer have to be hidden once a region is filled: a
  // screen-space marker is a fixed few pixels wide and cannot be mistaken for
  // part of the region the way a 1-ring could.
  for (const v of session.chain) state.labelValues[v] = LABEL_BOUNDARY;

  updateLabelLayerLut(state.mesh, makeLabelLut(currentLabelTable()));

  commitLayer(state.nv, state.mesh);
}

/** The palette with the region's alpha taken from the opacity slider. */
function currentLabelTable() {
  const base = LABEL_TABLE.map((entry) => entry.key === LABEL_REGION
    ? { ...entry, rgba: [entry.rgba[0], entry.rgba[1], entry.rgba[2], state.roiOpacity] }
    : entry);
  const saved = savedRois().map((roi, index) => {
    const [r, g, b] = SAVED_ROI_COLORS[roi.colorIndex];
    return {
      key: LABEL_SAVED_BASE + index,
      name: roi.name,
      rgba: [r, g, b, state.roiOpacity]
    };
  });
  return base.concat(saved);
}

function repaint() {
  // Before the guard: with no session there is nothing on the surface to paint,
  // but there may still be markers left on the overlay to clear.
  scheduleMarkers();
  if (!state.session) return;
  paintLabels();
  syncControls();
}

/** Put every drawing control back to how it starts, with nothing loaded. */
function resetControls() {
  for (const control of [ui.undoPoint, ui.closePath, ui.closeOnEdge, ui.fillRegion,
    ui.clearRoi, ui.undoPointSelection, ui.clearPoints, ui.saveRoi,
    ui.exportLabel, ui.exportGifti, ui.exportPoints, ui.exportAnnot, ui.exportAllGifti,
    ui.exportSession, ui.roiImport]) {
    control.disabled = true;
  }
  ui.flipRegion.hidden = true;
  ui.edgeRow.hidden = true;
  ui.edgeHint.hidden = true;
  state.edgeSources = { mesh: false, roi: false };
  ui.pointList.innerHTML = '';
  ui.roiList.innerHTML = '';
  scheduleMarkers();
}

/**
 * What to call the edge-closure button, given what the edge is currently made
 * of. A finished ROI's rim closes a region exactly as the mesh's own cut does —
 * `excludeVertices` makes them the same thing — but naming both "surface edge"
 * hid the ROI case entirely: on a whole hemisphere there is no visible edge, so
 * the button read as inapplicable at the very moment it was the right tool.
 */
const EDGE_LABELS = {
  mesh: {
    label: 'Close on surface edge',
    hint: 'Draw only the crossing part; both ends extend to the edge. Two points are enough.'
  },
  roi: {
    label: 'Close on ROI edge',
    hint: 'A finished ROI acts as an edge: draw only the part of the border you do not share.'
  },
  both: {
    label: 'Close on edge',
    hint: 'The surface edge and finished ROIs both close a region; draw only the open part.'
  }
};

/** Which of the three EDGE_LABELS entries applies right now. */
function edgeLabelKind(sources) {
  if (sources.mesh && sources.roi) return 'both';
  return sources.roi ? 'roi' : 'mesh';
}

function syncControls() {
  const session = state.session;
  const hasClicks = session.clicks.length > 0;
  const hasRegion = Boolean(session.filled);
  const hasPoints = session.points.length > 0;

  ui.undoPoint.disabled = !hasClicks;
  ui.closePath.disabled = session.clicks.length < 3;
  // Needs an edge to close against — the mesh's own cut, or the rim of a
  // finished ROI, which excludeVertices has made into one. Two points are
  // enough, unlike a loop.
  ui.edgeRow.hidden = !session.hasOpenEdge;
  ui.edgeHint.hidden = !session.hasOpenEdge;
  if (session.hasOpenEdge) {
    const edge = EDGE_LABELS[edgeLabelKind(state.edgeSources)];
    ui.closeOnEdge.textContent = edge.label;
    ui.edgeHint.textContent = edge.hint;
  }
  ui.closeOnEdge.disabled = session.clicks.length < 2;
  ui.fillRegion.disabled = !session.closed;
  ui.flipRegion.hidden = !(hasRegion && session.regionOrder.length > 1);
  ui.clearRoi.disabled = !hasClicks;
  ui.undoPointSelection.disabled = !hasPoints;
  ui.clearPoints.disabled = !hasPoints;

  ui.saveRoi.disabled = !hasRegion;
  // Exports write saved ROIs only — the one selected in the list — and nothing
  // exports while an ROI is reopened. The region being drawn is never written
  // directly: save it, and saving selects it.
  const reopened = Boolean(state.editing);
  const exportable = Boolean(selectedRoi()) && !reopened;
  ui.exportLabel.disabled = !exportable;
  ui.exportGifti.disabled = !exportable;
  ui.exportPoints.disabled = !hasPoints;
  // The whole-parcellation exports write the list, so they follow the list,
  // not the session: one resolved ROI is enough, a reopened one does not count
  // until it is saved again.
  // While an ROI is reopened it is off the list, so a whole-list file would
  // silently lack it; the buttons wait until it is saved or discarded.
  const editing = Boolean(state.editing);
  const parcellable = savedRois().some((roi) => roi.mask);
  ui.exportAnnot.disabled = !parcellable || editing;
  ui.exportAllGifti.disabled = !parcellable || editing;
  // The session is the editable form, so an unresolved ROI is still worth
  // keeping — its border points are what would fix it.
  ui.exportSession.disabled = (savedRois().length === 0 && !hasPoints) || editing;

  ui.pointList.innerHTML = '';
  for (const point of session.points) {
    const item = document.createElement('li');
    item.textContent = `${point.name} — vertex ${point.vertex}`;
    ui.pointList.appendChild(item);
  }
}

// -- export ---------------------------------------------------------------

function download(filename, text, mime = 'text/plain') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function baseName() {
  return (state.sourceName || 'surface').replace(/\.[^.]+$/, '');
}

/** The user's ROI name, or a sensible default if they cleared the field. */
function roiName() {
  return ui.roiName.value.trim() || 'roi';
}

/**
 * `lh.V1` — the hemisphere, not the source surface. An ROI drawn on
 * lh.sphere.reg applies to lh.white and lh.pial too, so carrying the whole
 * source filename into the name would be misleading as well as unwieldy.
 */
function exportStem() {
  return buildExportStem(selectedRoi()?.name ?? roiName(), {
    hemisphere: activeSurface()?.hemisphere || '',
    anatomicalStructure: state.mesh?.anatomicalStructurePrimary || '',
    filename: state.sourceName || ''
  });
}

/**
 * The ROI a single-ROI export writes: the saved ROI selected in the list, and
 * only that. The region being drawn is not exportable until saved — what is
 * on screen can still change, and a file of it would be a snapshot nothing
 * else refers to.
 * @returns {object|null}
 */
function requireSavedRoi() {
  if (refuseWhileEditing()) return null;
  const chosen = selectedRoi();
  if (chosen) return chosen;
  setStatus(savedRois().length
    ? 'Select a saved ROI in the list to export it'
    : 'Save the filled region first; exports write saved ROIs only');
  return null;
}

function exportFreeSurferLabel() {
  const chosen = requireSavedRoi();
  if (!chosen) return;
  const indices = maskToIndices(chosen.mask);
  const text = writeFreeSurferLabel(indices, state.geometry.positions, {
    name: chosen.name,
    subject: baseName(),
    offset: activeSurface()?.translation
  });
  const filename = `${exportStem()}.label`;
  download(filename, text);
  setStatus(`Exported ${chosen.name} as ${filename}`, { detail: `${indices.length.toLocaleString()} vertices.` });
}

async function exportGiftiLabel() {
  const chosen = requireSavedRoi();
  if (!chosen) return;
  const filename = `${exportStem()}.label.gii`;
  const xml = await writeGiftiLabel(maskToLabelArray(chosen.mask, LABEL_REGION), [
    { key: LABEL_NONE, name: '???', rgba: [0, 0, 0, 0] },
    { key: LABEL_REGION, name: chosen.name, rgba: [0.9, 0.2, 0.2, 1] }
  ], {
    arrayName: chosen.name,
    metadata: sessionMetadata(savedRois().slice(0, savedRois().indexOf(chosen) + 1))
  });

  download(filename, xml, 'application/xml');
  setStatus(`Exported ${chosen.name} as ${filename}`);
}

/** The session as GIfTI file metadata, or nothing when there is nothing to carry. */
function sessionMetadata(rois) {
  if (!rois.length && !state.session?.points.length) return {};
  return { [SESSION_METADATA_KEY]: sessionText(rois) };
}

/** The editable form of the given ROIs plus the landmarks, as JSON. */
function sessionText(rois) {
  return writeSession({
    rois,
    points: state.session?.points || [],
    mesh: state.meshIdentity,
    topologyKey: activeSurface()?.topologyKey,
    created: new Date().toISOString()
  });
}

/**
 * Exports refuse while an ROI is reopened, rather than writing a file that
 * lacks it (the whole-list files) or holds it half-edited (the single-ROI
 * files) under a status line saying so — a warning next to a download reads
 * as "done", and the file was wrong.
 * @returns {boolean} true when the export must not proceed
 */
function refuseWhileEditing() {
  if (!state.editing) return false;
  setStatus(`${state.editing.name} is reopened for editing; save or clear it first`, {
    detail: 'It would be left out of the export. Clearing the drawing discards the edit.'
  });
  return true;
}

function exportSession() {
  if (refuseWhileEditing()) return;
  const rois = savedRois();
  const points = state.session?.points || [];
  const filename = `${parcellationStem()}.surfannotate.json`;
  download(filename, sessionText(rois), 'application/json');
  const note = `${rois.length} ROI${rois.length === 1 ? '' : 's'} and ${points.length} landmark${points.length === 1 ? '' : 's'}`;
  setStatus(`Exported ${filename} (${note})`, { detail: 'Load it onto the same surface to continue editing.' });
}

/**
 * Load ROI definitions — border points, not masks — from a session file or a
 * .label.gii this app wrote, and append them to the list. The file has to
 * belong to this surface: every number in it is a vertex index, so a mismatch
 * is refused rather than mapped.
 */
async function importRois(file, { rethrow = false } = {}) {
  const entry = activeSurface();
  if (!entry) {
    if (rethrow) throw new Error('Load a surface before importing ROI definitions.');
    return;
  }
  setStatus(`Loading ROIs from ${file.name}…`, { busy: true });
  let session;
  try {
    let text = await file.text();
    if (/\.gii$/i.test(file.name)) {
      text = sessionFromGiftiMetadata(text);
      if (!text) {
        if (rethrow) throw new Error(`${file.name} carries no SurfAnnotate border points`);
        setStatus(`${file.name} carries no SurfAnnotate border points`, {
          error: true,
          detail: 'Only sessions and .label.gii files this app exported can be loaded for now.'
        });
        return;
      }
    }
    session = readSession(text);
  } catch (error) {
    if (rethrow) throw error;
    setStatus(`Could not load ${file.name}: ${error.message}`, { error: true });
    return;
  }
  const fit = sessionFits(session, {
    vertexCount: entry.geometry.vertexCount,
    topologyKey: entry.topologyKey,
    hemisphere: entry.hemisphere,
    filename: entry.name
  });
  if (!fit.ok) {
    if (rethrow) throw new Error(fit.reason);
    setStatus(`Not loaded: ${fit.reason}`, {
      error: true,
      detail: 'Load the surface it was drawn on and try again.'
    });
    return;
  }

  // An ROI mid-edit goes back on the list first, so the appended ones land
  // after it rather than in its place.
  restoreEdited();

  // If the session names a hemisphere and this surface is still unnamed, bind
  // the unnamed topology to the session's hemisphere so opposite-hemisphere
  // surfaces with identical triangulation (e.g. fsaverage rh) cannot adopt it.
  const importedHemi = sessionHemisphere(session);
  let boundHemiLabel = '';
  if (importedHemi && !parseTopologyKey(entry.topologyKey).hemisphere) {
    const oldKey = entry.topologyKey;
    const newKey = buildTopologyKey(
      entry.geometry.vertexCount, entry.identity.triangleHash, importedHemi
    );
    migrateTopologyState(state, oldKey, newKey, importedHemi);
    state.meshIdentity = entry.identity;
    showExportName();
    boundHemiLabel = importedHemi === 'lh' ? 'left' : 'right';
  }
  const existing = savedRois();
  for (const roi of session.rois) {
    state.rois.push({
      id: state.nextId++,
      name: roi.name,
      topologyKey: entry.topologyKey,
      clicks: Array.from(roi.clicks),
      border: Array.isArray(roi.border) ? Array.from(roi.border) : undefined,
      closure: roi.closure,
      regionIndex: roi.regionIndex ?? 0,
      includeBoundary: Boolean(roi.includeBoundary),
      anchor: Number.isInteger(roi.anchor) ? roi.anchor : -1,
      visible: roi.visible !== false,
      // The file's colour, clamped so a file written against a longer palette
      // still colours; ROIs drawn afterwards pick the first colour not in use.
      colorIndex: Number.isInteger(roi.colorIndex)
        ? roi.colorIndex % SAVED_ROI_COLORS.length : nextColorIndex(),
      mask: null,
      chain: new Int32Array(0),
      error: null
    });
  }
  // The file's colours win: a loaded parcellation should look as it did when
  // it was saved. An ROI already on the list that shares a colour with one of
  // them moves to a free colour, while any is free.
  const imported = new Set(state.rois.slice(state.rois.length - session.rois.length)
    .map((roi) => roi.colorIndex));
  const recoloured = [];
  for (const roi of existing) {
    if (!imported.has(roi.colorIndex)) continue;
    const used = new Set(savedRois().map((other) => other.colorIndex));
    const free = SAVED_ROI_COLORS.findIndex((_, index) => !used.has(index));
    if (free < 0) continue;
    roi.colorIndex = free;
    recoloured.push(roi.name);
  }
  let landmarks = 0;
  if (state.session) {
    for (const point of session.points) {
      if (state.session.points.some((existing) => existing.vertex === point.vertex)) continue;
      state.session.points.push({ vertex: point.vertex, name: point.name || `p${state.session.points.length + 1}` });
      landmarks++;
    }
  }
  document.getElementById('roiPanel').open = true;

  const failed = recomputeParcellation();
  syncControls();
  scheduleMarkers();
  if (rethrow && failed.length) throw new Error('Some imported ROIs could not be reconstructed on this surface.');
  const n = session.rois.length;
  const hemiStatus = boundHemiLabel ? ` · surface now treated as ${boundHemiLabel} hemisphere` : '';
  const hemiDetail = boundHemiLabel
    ? ` Surface is now treated as ${boundHemiLabel} hemisphere from this session.`
    : '';
  setStatus(
    `Loaded ${n} ROI${n === 1 ? '' : 's'} and ${landmarks} landmark${landmarks === 1 ? '' : 's'}${hemiStatus}`,
    {
      detail: `From ${file.name}.` +
        hemiDetail +
        (recoloured.length ? ` Recoloured ${recoloured.join(', ')} to stay distinct.` : '') +
        unresolvedNote(failed)
    }
  );
}

/** The name field for the whole-parcellation files, or a sensible default. */
function parcellationName() {
  return ui.parcellationName.value.trim() || 'rois';
}

/** `lh.retinotopy` — the hemisphere and the parcellation, never a single ROI. */
function parcellationStem() {
  return buildExportStem(parcellationName(), {
    hemisphere: activeSurface()?.hemisphere || '',
    anatomicalStructure: state.mesh?.anatomicalStructurePrimary || '',
    filename: state.sourceName || ''
  });
}

/**
 * Every saved ROI on this surface as one label per vertex, in list order.
 * The masks are already disjoint — that is what the list order resolved —
 * so this only stacks them. An ROI that did not resolve is left out and named
 * in the status, rather than silently written as nothing.
 */
function parcellationForExport() {
  const result = parcellationLabels(savedRois(), state.geometry.vertexCount, SAVED_ROI_COLORS);
  let note = `${result.entries.length} ROI${result.entries.length === 1 ? '' : 's'}`;
  if (result.skipped.length) note += `; left out (unresolved): ${result.skipped.join(', ')}`;
  return { ...result, note };
}

function exportAnnot() {
  if (refuseWhileEditing()) return;
  const { labels, entries, note } = parcellationForExport();
  // .annot identifies a label by its colour, so two ROIs sharing a palette
  // colour would merge into one on the way out.
  const colors = uniqueAnnotColors(entries.map((entry) => entry.rgb));
  const bytes = writeFreeSurferAnnot(labels, entries.map((entry, i) => ({
    name: entry.name, rgb: colors[i]
  })));
  const filename = `${parcellationStem()}.annot`;
  download(filename, bytes, 'application/octet-stream');
  setStatus(`Exported ${filename} (${note})`);
}

async function exportAllGifti() {
  if (refuseWhileEditing()) return;
  const { labels, entries, note } = parcellationForExport();
  const xml = await writeGiftiLabel(labels, [
    { key: LABEL_NONE, name: '???', rgba: [0, 0, 0, 0] },
    ...entries.map((entry, i) => ({
      key: i + 1, name: entry.name, rgba: [...entry.rgb.map((c) => c / 255), 1]
    }))
  ], { arrayName: parcellationName(), metadata: sessionMetadata(savedRois()) });
  const filename = `${parcellationStem()}.label.gii`;
  download(filename, xml, 'application/xml');
  setStatus(`Exported ${filename} (${note})`);
}

function exportPoints() {
  const text = writePointsJson(
    state.session.points, state.geometry.positions, state.meshIdentity,
    { created: new Date().toISOString(), offset: activeSurface()?.translation }
  );
  const filename = `${exportStem()}.points.json`;
  download(filename, text, 'application/json');
  setStatus(`Exported ${state.session.points.length} landmark(s) as ${filename}`);
}

const automation = registerAppAutomation({
  app: 'surfannotate',
  operations: {
    'open-surface': async ({ inputs, signal, progress }) => {
      await initialized;
      await enqueueLoad(async () => {
        for (const file of inputs.surfaces) {
          signal.throwIfAborted();
          progress({ message: `Indexing ${file.name}` });
          await loadSurface(file, { assertCurrent: () => signal.throwIfAborted(), rethrow: true });
        }
        if (inputs.regions.length) await importRois(inputs.regions[0], { rethrow: true });
      });
      signal.throwIfAborted();
      if (!activeSurface()) throw new Error('No surface was loaded.');
      return { artifacts: [], summary: {
        surfaces: state.surfaces.map(entry => ({ ...entry.identity, topologyKey: entry.topologyKey, active: entry.id === activeSurface().id })),
        regions: savedRois().map(roi => ({ name: roi.name, vertices: roi.mask ? maskToIndices(roi.mask).length : 0 })),
      } };
    },
  },
});
const initialized = init();
void initialized.catch(error => setStatus(`Startup failed: ${error.message}`, { error: true }));

// Exposed for the e2e smoke test, which drives the pipeline without a mouse.
// The serialisers are re-exported here because the production build bundles the
// modules, so the test cannot import them by path.
window.__surfannotate = state;
window.__surfannotateIo = {
  writeFreeSurferLabel, writeGiftiLabel, maskToLabelArray, writePointsJson
};
// The same actions the buttons invoke, so a test can drive the real code path
// (including the repaint and control-state sync) without synthesising a click
// that has to land on a specific vertex in the 3D view.
// Only what the e2e suite drives. Everything here is module-private in the
// bundle otherwise, and a shipping app should not export its internals wholesale.
window.__surfannotateUi = {
  repaint, runFill, setMode, activateSurface, activeSurface, activeOverlay, savedRois,
  recomputeParcellation,
  // Synchronous, unlike the scheduled path: a test that had to race the
  // animation frame would be flaky in exactly the way the drag-and-drop tests
  // already warn about.
  renderMarkers,
  // By index, because the picker cannot be aimed at a chosen vertex from a test.
  handleVertexClick
};
