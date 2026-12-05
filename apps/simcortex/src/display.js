// Display state of the SimCortex viewer and the sidebar controls that edit it.
// Everything here is presentation: it never reads or changes voxel data, meshes or
// exported files. The viewer is rebuilt for every input and result set; this state
// carries the user's display choices across those rebuilds.
import { DEFAULT_SEG_OPACITY, DEFAULT_SURFACE_COLORS, SURFACES } from "./viewer/viewer";
import { DEFAULT_CONTOUR_STYLE, DEFAULT_CROSSHAIR_STYLE } from "./viewer/contours";
import { SEG9_CLASSES } from "./viewer/classes";
import { SEG9_COLORS } from "./viewer/seg9";

export const SURFACE_LABELS = {
  lh_white: "Left white",
  rh_white: "Right white",
  lh_pial: "Left pial",
  rh_pial: "Right pial",
};

/** Sidebar order: white surfaces first, left before right. */
const SURFACE_ORDER = ["lh_white", "rh_white", "lh_pial", "rh_pial"];

/** Toolbar layouts: four slice layouts and the 3-D surface scene. */
export const LAYOUTS = [
  { id: "all", label: "3-Plane" },
  { id: "axial", label: "Axial" },
  { id: "coronal", label: "Coronal" },
  { id: "sagittal", label: "Sagittal" },
  { id: "render", label: "3D" },
];

export const VIEW_HINTS = {
  slices: "Click: crosshair · scroll or ↑↓: slice · Ctrl/⌘+scroll: zoom · right-drag: pan",
  surfaces: "Drag: rotate · scroll: zoom",
};

const TOUCH_VIEW_HINTS = {
  slices: "Tap: crosshair · pinch: zoom",
  surfaces: "Drag: rotate · pinch: zoom",
};

export function viewHint(view, coarse = false) {
  return (coarse ? TOUCH_VIEW_HINTS : VIEW_HINTS)[view] ?? "";
}

export const SPACE_LABELS = { native: "Native", MNI152: "MNI152" };

export function defaultDisplay() {
  return {
    space: "native",
    view: "slices",
    plane: "all",
    contours: true,
    contour: { ...DEFAULT_CONTOUR_STYLE },
    surfaces: Object.fromEntries(SURFACES.map(sid => [sid, { visible: true, color: DEFAULT_SURFACE_COLORS[sid] }])),
    opacity3D: { white: 1, pial: 1 },
    seg: { visible: false, opacity: DEFAULT_SEG_OPACITY, outline: false, hidden: new Set() },
    radiological: false,
    crosshair: { ...DEFAULT_CROSSHAIR_STYLE },
  };
}

export function cloneDisplay(state) {
  return {
    ...state,
    contour: { ...state.contour },
    surfaces: Object.fromEntries(SURFACES.map(sid => [sid, { ...state.surfaces[sid] }])),
    opacity3D: { ...state.opacity3D },
    seg: { ...state.seg, hidden: new Set(state.seg.hidden) },
    crosshair: { ...state.crosshair },
  };
}

/** The layout tab that represents a display state. */
export function layoutOf(state) {
  return state.view === "surfaces" ? "render" : state.plane;
}

/**
 * Display changes implied by a result row's View button. Surfaces open the 3-D scene in
 * their own space with only that surface shown; volumes open the slices of their space.
 */
export function viewResult(state, entry) {
  const space = entry.space === "native" ? "native" : "MNI152";
  if (entry.kind === "surface") {
    const sid = SURFACES.find(id => entry.key.startsWith(`${id}_`));
    const surfaces = Object.fromEntries(SURFACES.map(id => [id, { ...state.surfaces[id], visible: id === sid }]));
    return { ...state, surfaces, space, view: "surfaces" };
  }
  const next = { ...state, space, view: "slices" };
  if (entry.key === "seg9") next.seg = { ...state.seg, visible: true };
  return next;
}

/**
 * Bring a CortexViewer to `state`. Every viewer call is idempotent or cheap, so this
 * can run after any control change. `current()` returns false once the request is stale.
 */
export async function applyDisplay(viewer, state, current = () => true) {
  const mni = state.space === "MNI152";
  const seg = { visible: mni && state.seg.visible, opacity: state.seg.opacity };
  const vs = viewer.state;
  if (viewer.space !== state.space) {
    // A space load reads the whole state once (which volumes and meshes to load, and how).
    Object.assign(vs, {
      view: state.view,
      plane: state.plane,
      surfacesOnSlices: state.contours,
      opacity3D: { ...state.opacity3D },
      contour: { ...state.contour },
      crosshair: { ...state.crosshair },
      segOutline: state.seg.outline,
      hiddenClasses: new Set(state.seg.hidden),
    });
    for (const sid of SURFACES) Object.assign(vs.surfaces[sid], state.surfaces[sid]);
    Object.assign(vs.volumes.seg9, seg);
    await viewer.showSpace(state.space);
    if (!current()) return false;
  }
  // Each setter below is a no-op when nothing changed, so this runs after every control edit.
  if (viewer.layersAvailable(state.space).includes("t1")) {
    await viewer.setVolume("t1", { visible: true });
    if (!current()) return false;
  }
  await viewer.setSegmentation({ ...seg, outline: state.seg.outline, hidden: state.seg.hidden });
  if (!current()) return false;
  if (vs.radiological !== state.radiological) viewer.setRadiological(state.radiological);
  for (const sid of SURFACES) viewer.setSurface(sid, state.surfaces[sid]);
  if (vs.plane !== state.plane) viewer.setPlane(state.plane);
  viewer.setView(state.view);
  if (vs.surfacesOnSlices !== state.contours) viewer.setSurfacesOnSlices(state.contours);
  for (const kind of ["white", "pial"]) {
    if (vs.opacity3D[kind] !== state.opacity3D[kind]) viewer.setOpacity3D(kind, state.opacity3D[kind]);
  }
  if (Object.keys(state.contour).some(key => vs.contour[key] !== state.contour[key])) viewer.setContourStyle(state.contour);
  if (Object.keys(state.crosshair).some(key => vs.crosshair[key] !== state.crosshair[key])) viewer.setCrosshair(state.crosshair);
  return true;
}

const percent = value => `${Math.round(value * 100)}%`;

/**
 * Bind the Display section and the toolbar's coordinate-space selector. `onChange(state)`
 * runs after every user edit; `setAvailability` reflects which outputs exist for the input.
 */
export function bindDisplayControls(root, { onChange, spaceSelect }) {
  const $ = id => root.querySelector(`#${id}`);
  let state = defaultDisplay();
  let available = { input: false, outputs: false };
  let staging = false;
  const changed = () => {
    sync();
    onChange(state);
  };

  const surfaceInputs = {};
  for (const sid of SURFACE_ORDER) {
    const visible = Object.assign(document.createElement("input"), { type: "checkbox", id: `surface-${sid}`, checked: true });
    const color = Object.assign(document.createElement("input"), { type: "color", id: `color-${sid}`, className: "nd-color-swatch", value: DEFAULT_SURFACE_COLORS[sid] });
    color.setAttribute("aria-label", `${SURFACE_LABELS[sid]} surface colour`);
    color.title = `${SURFACE_LABELS[sid]} surface colour`;
    const label = document.createElement("label");
    label.className = "nd-check";
    label.append(visible, ` ${SURFACE_LABELS[sid]}`);
    const row = document.createElement("div");
    row.className = "nd-color-row";
    row.append(label, color);
    $("surfaceList").append(row);
    surfaceInputs[sid] = { visible, color };
    visible.addEventListener("change", () => {
      state.surfaces[sid].visible = visible.checked;
      changed();
    });
    color.addEventListener("input", () => {
      state.surfaces[sid].color = color.value;
      changed();
    });
  }

  const classInputs = [];
  SEG9_CLASSES.forEach((name, label) => {
    if (label === 0) return;
    const box = Object.assign(document.createElement("input"), { type: "checkbox", id: `segClass-${label}`, checked: true });
    const swatch = document.createElement("span");
    swatch.className = "nd-legend-swatch";
    swatch.setAttribute("aria-hidden", "true");
    swatch.style.backgroundColor = `rgb(${SEG9_COLORS[label].join(", ")})`;
    const item = document.createElement("label");
    item.className = "nd-check";
    item.append(box, swatch, ` ${name}`);
    $("segLegend").append(item);
    classInputs[label] = box;
    box.addEventListener("change", () => {
      const hidden = new Set(state.seg.hidden);
      if (box.checked) hidden.delete(label);
      else hidden.add(label);
      state.seg = { ...state.seg, hidden, visible: state.seg.visible || box.checked };
      changed();
    });
  });
  const setAllClasses = visible => {
    const hidden = new Set();
    if (!visible) for (let label = 1; label < SEG9_CLASSES.length; label++) hidden.add(label);
    state.seg = { ...state.seg, hidden, visible: state.seg.visible || visible };
    changed();
  };
  $("segShowAll").addEventListener("click", () => setAllClasses(true));
  $("segHideAll").addEventListener("click", () => setAllClasses(false));

  spaceSelect.addEventListener("change", () => {
    state.space = spaceSelect.value;
    changed();
  });
  $("segSwitchSpace").addEventListener("click", () => {
    state.space = "MNI152";
    if (state.view === "surfaces") state.view = "slices";
    changed();
    $("segToggle").focus();
  });
  $("contoursToggle").addEventListener("change", event => {
    state.contours = event.currentTarget.checked;
    changed();
  });
  for (const kind of ["white", "pial"]) {
    $(`${kind}Opacity`).addEventListener("input", event => {
      state.opacity3D = { ...state.opacity3D, [kind]: Number(event.currentTarget.value) / 100 };
      changed();
    });
  }
  $("contourWidth").addEventListener("input", event => {
    state.contour = { ...state.contour, width: Number(event.currentTarget.value) };
    changed();
  });
  $("contourOpacity").addEventListener("input", event => {
    state.contour = { ...state.contour, opacity: Number(event.currentTarget.value) / 100 };
    changed();
  });
  $("contourHalo").addEventListener("change", event => {
    state.contour = { ...state.contour, halo: event.currentTarget.checked };
    changed();
  });
  $("resetSurfaces").addEventListener("click", () => {
    const fresh = defaultDisplay();
    state.surfaces = fresh.surfaces;
    state.opacity3D = fresh.opacity3D;
    state.contours = fresh.contours;
    state.contour = fresh.contour;
    changed();
  });
  $("segToggle").addEventListener("change", event => {
    state.seg = { ...state.seg, visible: event.currentTarget.checked };
    // The class legend opens with the first segmentation shown, so its colours are found.
    if (state.seg.visible && !legendShown) $("segClasses").open = legendShown = true;
    changed();
  });
  let legendShown = false;
  $("segOpacity").addEventListener("input", event => {
    state.seg = { ...state.seg, opacity: Number(event.currentTarget.value) / 100, visible: true };
    changed();
  });
  $("segStyle").addEventListener("change", event => {
    state.seg = { ...state.seg, outline: event.currentTarget.value === "outline", visible: true };
    changed();
  });
  $("resetSeg").addEventListener("click", () => {
    // Appearance back to the defaults; which layers are shown stays the user's choice.
    const fresh = defaultDisplay();
    state.seg = { ...fresh.seg, visible: state.seg.visible };
    changed();
  });
  $("conventionSelect").addEventListener("change", event => {
    state.radiological = event.currentTarget.value === "radiological";
    changed();
  });
  $("crosshairToggle").addEventListener("change", event => {
    state.crosshair = { ...state.crosshair, visible: event.currentTarget.checked };
    changed();
  });
  $("crosshairOpacity").addEventListener("input", event => {
    state.crosshair = { ...state.crosshair, opacity: Number(event.currentTarget.value) / 100, visible: true };
    changed();
  });

  function setDisabled(ids, disabled) {
    for (const id of ids) $(id).disabled = disabled;
  }

  function setRange(id, value, text) {
    const input = $(id);
    input.value = String(value);
    input.setAttribute("aria-valuetext", text);
    $(`${id}Value`).textContent = text;
  }

  /** Write the state into every control and show only what the view and outputs support. */
  function sync() {
    const { input, outputs } = available;
    const mni = state.space === "MNI152";
    const slices = state.view === "slices";
    spaceSelect.value = state.space;
    spaceSelect.hidden = !outputs;
    spaceSelect.disabled = staging;
    $("segSwitchSpace").disabled = staging;
    $("displayHint").hidden = outputs;
    $("surfaceSettings").hidden = !outputs;
    $("segSettings").hidden = !outputs || !slices;
    $("mriSettings").hidden = !slices;

    $("contoursRow").hidden = !slices;
    $("contourStyle").hidden = !slices;
    $("opacity3D").hidden = slices;
    $("contoursToggle").checked = state.contours;
    for (const kind of ["white", "pial"]) {
      setRange(`${kind}Opacity`, Math.round(state.opacity3D[kind] * 100), percent(state.opacity3D[kind]));
    }
    setRange("contourWidth", state.contour.width, `${state.contour.width} px`);
    setRange("contourOpacity", Math.round(state.contour.opacity * 100), percent(state.contour.opacity));
    $("contourHalo").checked = state.contour.halo;
    for (const sid of SURFACES) {
      surfaceInputs[sid].visible.checked = state.surfaces[sid].visible;
      surfaceInputs[sid].color.value = state.surfaces[sid].color;
    }

    $("segNative").hidden = mni;
    $("segControls").hidden = !mni;
    $("segToggle").checked = state.seg.visible;
    setRange("segOpacity", Math.round(state.seg.opacity * 100), percent(state.seg.opacity));
    $("segStyle").value = state.seg.outline ? "outline" : "filled";
    classInputs.forEach((box, label) => {
      if (box) box.checked = !state.seg.hidden.has(label);
    });
    $("conventionSelect").value = state.radiological ? "radiological" : "neurological";
    $("crosshairToggle").checked = state.crosshair.visible;
    setRange("crosshairOpacity", Math.round(state.crosshair.opacity * 100), percent(state.crosshair.opacity));
    setDisabled(["conventionSelect", "crosshairToggle", "crosshairOpacity"], !input);
  }

  sync();
  return {
    get state() {
      return state;
    },
    /** Replace the state (e.g. from a toolbar tab or a result's View button) without notifying. */
    set(next) {
      state = cloneDisplay(next);
      sync();
    },
    setStaging(next) {
      staging = Boolean(next);
      sync();
    },
    setAvailability(next) {
      available = { ...available, ...next };
      if (!available.outputs) {
        state.space = "native";
        if (state.view === "surfaces") state.view = "slices";
      }
      sync();
    },
  };
}
