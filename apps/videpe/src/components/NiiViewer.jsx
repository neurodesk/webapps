import {
  useRef,
  useState,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useImperativeHandle,
} from 'react';
import { cn } from '../utils/utils';
import { LoadingSpinner } from '@/components/LoadingSpinner';
import { SLICE_TYPE } from '@niivue/niivue';
import { move } from '@dnd-kit/helpers';
import toast from 'react-hot-toast';
import { BoomBox, Expand, Gauge, Shrink, Slice } from 'lucide-react';

const MIN_CANVAS_HEIGHT = 350; // px — matches the canvas row's original fixed floor
// Static — doesn't depend on any component state/props — so it lives at module scope rather
// than being rebuilt on every render.
const SLICE_TYPE_OPTIONS = [
  { sliceType: SLICE_TYPE.AXIAL, label: 'Axial', buttonLabel: 'Ax' },
  { sliceType: SLICE_TYPE.CORONAL, label: 'Coronal', buttonLabel: 'Co' },
  { sliceType: SLICE_TYPE.SAGITTAL, label: 'Sagittal', buttonLabel: 'Sa' },
  { sliceType: SLICE_TYPE.MULTIPLANAR, label: 'Multiplanar', buttonLabel: 'MP' },
  { sliceType: SLICE_TYPE.RENDER, label: '3D', buttonLabel: '3D' },
];
import {
  filesToLayers,
  getSavedLayerSettings,
  isImageVolumeLayer,
  getCalBounds,
  fractionToCalValue,
  syncVolumesAndApplySettings,
  syncMeshesAndApplySettings,
  orderNvVolumes,
  revokeLayerUrls,
  isAnyColorbarActive,
  ESI_LAYER_URL,
  ELECTRODE_LAYER_URL,
  applyColormap,
  NII_LOADING_TOAST_ID,
} from '../utils/NiiViewer.utils';
import {
  isFileMeshLayer,
  layerReducer,
  initLayerState,
  selectOrderedLayers,
  selectLayerSettings,
  selectEntry,
  selectNvVolumeIndex,
  APPEND_FILE_LAYERS,
  REMOVE_LAYERS,
  REORDER,
  UPDATE_SETTINGS,
} from '@/state/layerState';
import { ImagingControls } from './ImagingControls';
import { FileDropZone } from '../components/FileDropZone';
import { useCanvasAutoLayout } from '@/hooks/useCanvasAutoLayout';
import { useRowResize } from '@/hooks/useRowResize';
import { useSharedNiiVueInstance } from '@/hooks/useSharedNiiVueInstance';
import { usePerformanceMode } from '@/hooks/usePerformanceMode';
import { useLoadingToast } from '@/hooks/useLoadingToast';
import { useLayerLoader } from '@/hooks/useLayerLoader';
import { useElectrodeConnectome } from '@/hooks/useElectrodeConnectome';
import { useColorBlindMode } from '@/hooks/useColorBlindMode';
import { useEsiLayer } from '@/hooks/useEsiLayer';
import { getSavedImagingView, useSceneImagingView } from '@/hooks/useSceneImagingView';

// ─── handleSettingChange dispatch helpers ──────────────────────────────────────
// Image volumes are the default case — addressed by their index in nv.volumes (nvIndex, see
// selectNvVolumeIndex: connectome and mesh layers have a card but no slot in nv.volumes).
function applyVolumeSettingChange({
  layer,
  nvIndex,
  key,
  value,
  settings,
  nextLayerSettings,
  nv,
  opacityRafRef,
  thresholdRafRef,
}) {
  const nvVolume = nv.volumes[nvIndex];
  if (!nvVolume) return;

  if (key === 'visible') {
    nv.setOpacity(nvIndex, value ? settings.opacity : 0);
    // A hidden volume must not keep drawing its colorbar either — NiiVue only checks
    // colorbarVisible, never opacity, when deciding what to draw. Don't touch
    // settings.showColorbar itself (the persisted preference) — just mirror visibility onto
    // colorbarVisible, so the colorbar reappears on its own once the volume is shown again.
    nvVolume.colorbarVisible = value && settings.showColorbar;
    nv.opts.isColorbar = isAnyColorbarActive(nextLayerSettings);
    nv.updateGLVolume();
  } else if (key === 'opacity') {
    // Throttle to one GL redraw per frame — cancels any pending rAF so only the latest drag value redraws
    if (settings.visible) {
      if (opacityRafRef.current) cancelAnimationFrame(opacityRafRef.current);
      opacityRafRef.current = requestAnimationFrame(() => nv.setOpacity(nvIndex, value));
    }
  } else if (key === 'colormap') {
    applyColormap(nv, nvVolume, value);

    // setColormap's internal updateGLVolume() re-triggers NiiVue's own cal_min/cal_max
    // auto-scan, which would otherwise silently overwrite the user's chosen threshold right
    // after it's set (same requirement as syncVolumesAndApplySettings's initial-load path).
    const { boundMin, boundMax } = getCalBounds(layer, nvVolume, settings.colormap);
    nvVolume.cal_min = fractionToCalValue(settings.cal_min, boundMin, boundMax);
    nvVolume.cal_max = fractionToCalValue(settings.cal_max, boundMin, boundMax);
    nv.updateGLVolume();
  } else if (key === 'invert') {
    nvVolume.colormapInvert = value;
    nv.updateGLVolume();
  } else if (key === 'showColorbar') {
    // Same principle as the 'visible' branch above, the other direction: toggling the
    // preference on while the volume happens to be hidden shouldn't draw anything until it's
    // shown again.
    nvVolume.colorbarVisible = value && settings.visible;
    nv.opts.isColorbar = isAnyColorbarActive(nextLayerSettings);
    nv.updateGLVolume();
  } else if (key === 'cal_min' || key === 'cal_max' || key === 'cal_range') {
    // Throttle to one GL redraw per frame — cancels any pending rAF so only the latest drag value redraws
    if (settings.visible) {
      if (thresholdRafRef.current) cancelAnimationFrame(thresholdRafRef.current);
      thresholdRafRef.current = requestAnimationFrame(() => {
        // value alone (a 0-1 fraction) isn't a real cal_min/cal_max — it has to be resolved
        // against this volume's own data range first (see getCalBounds above).
        const { boundMin, boundMax } = getCalBounds(layer, nvVolume, settings.colormap);
        nvVolume.cal_min = fractionToCalValue(settings.cal_min, boundMin, boundMax);
        nvVolume.cal_max = fractionToCalValue(settings.cal_max, boundMin, boundMax);
        nv.updateGLVolume();
      });
    }
  }
}

// Meshes (surface meshes, file connectomes, and the electrode/ESI connectomes) aren't in
// nv.volumes at all, so settings are applied to the mesh object directly instead of through
// nv.setOpacity/setColormap. The caller finds `mesh` via its owner (see handleSettingChange).
function applyMeshSettingChange({
  layer,
  key,
  value,
  settings,
  nv,
  mesh,
  thresholdRafRef,
  meshXRayRafRef,
  nodeScaleRafRef,
}) {
  if (!mesh) return;

  // ImagingControls only renders an Opacity slider for image volumes (`{isImageVolume && (...)}`)
  // — a mesh never gets one — so there's no 'opacity' branch here; key === 'opacity' can
  // never fire for this layer kind. 'visible' sets mesh.opacity directly instead.
  if (key === 'visible') {
    mesh.opacity = value ? settings.opacity : 0;
    nv.updateGLVolume();
  } else if (key === 'cal_min' || key === 'cal_max' || key === 'cal_range') {
    // Threshold: only shown for the ESI connectome (and volumes), so only it gets here.
    // Throttle to one GL redraw per frame — cancels any pending rAF so only the latest drag value redraws
    if (settings.visible) {
      if (thresholdRafRef.current) cancelAnimationFrame(thresholdRafRef.current);
      thresholdRafRef.current = requestAnimationFrame(() => {
        // Unlike cal_min/cal_max on an NVImage, a connectome mesh's color range is only read when
        // its color buffers are rebuilt — mutating nodeMinColor/edgeMin etc. alone has no visual
        // effect until mesh.updateMesh(gl) recomputes them.
        const { boundMin, boundMax } = getCalBounds(layer);
        const calMin = fractionToCalValue(settings.cal_min, boundMin, boundMax);
        const calMax = fractionToCalValue(settings.cal_max, boundMin, boundMax);
        mesh.nodeMinColor = calMin;
        mesh.nodeMaxColor = calMax;
        mesh.edgeMin = calMin;
        mesh.edgeMax = calMax;
        mesh.updateMesh(nv.gl);
        nv.updateGLVolume();
      });
    }
  } else if (key === 'meshXRay') {
    // Throttle to one GL redraw per frame — cancels any pending rAF so only the latest drag value redraws
    if (settings.visible) {
      if (meshXRayRafRef.current) cancelAnimationFrame(meshXRayRafRef.current);
      meshXRayRafRef.current = requestAnimationFrame(() => {
        nv.opts.meshXRay = value;
        nv.updateGLVolume();
      });
    }
  } else if (key === 'nodeScale' || key === 'edgeScale') {
    // Node/edge size: only shown for connectomes (generated or from a file), never a surface mesh.
    // Throttle to one GL redraw per frame — cancels any pending rAF so only the latest drag value redraws
    if (nodeScaleRafRef.current) cancelAnimationFrame(nodeScaleRafRef.current);
    nodeScaleRafRef.current = requestAnimationFrame(() => {
      // Like nodeMinColor/edgeMin above, node/edge radii are only recomputed when the
      // color/size buffers are rebuilt — mutating mesh.nodeScale/edgeScale alone has no visual
      // effect until mesh.updateMesh(gl) recomputes them.
      mesh[key] = value;
      mesh.updateMesh(nv.gl);
      nv.updateGLVolume();
    });
  }
  // colormap/invert/showColorbar: ImagingControls doesn't render those controls for a mesh, so
  // there's nothing to apply here.
}

export const NiiViewer = ({
  nvRef,
  layers = [], // image volumes/meshes/connectomes loaded from files — e.g. .nii/.mgz/.gii/.ply/.obj/.jcon drops
  electrodeLayer = null, // kept separate from `layers` so a voltage-driven refresh never resets other layers' settings
  esiLayer = null, // same pattern — ESI source power connectome/volume layer
  electrodeInitialSettings, // the settings a scene gives the electrodes layer, for when its card is made
  esiInitialSettings, // same, for the ESI layer
  esiPosition = null, // the place a scene gives the ESI volume's card among the images, from 1
  imagingView = null, // how a scene shows this panel: camera, crosshair, slice type, … (see getImagingView)
  isSceneMoment = false, // the ESI is of the scene's own time point, so it keeps the scene's camera and crosshair
  onViewReady,
  onNiiNvReady,
  onHasContentChange, // reports orderedLayers.length > 0 — lets the parent see layers
  // dropped into this component's own dropzone, which never touch the layers/
  // electrodeLayer/esiLayer props, so it doesn't wrongly unmount this viewer when those go empty/null together.
  onHas3DExtentChange, // reports whether the scene has a volume/mesh (non-connectome) — gates the cross-panel rotation sync; see the effect below
  onElectrodeLayerDismissed, // the user closed the electrodes card — PatientView turns their toggle off
  onEsiLayerDismissed, // likewise for the ESI card
  onLoadError,
  clickedEegChannelPos, // {pos: {x,y,z}, clickId} The location of the clicked Eeg Channel the niiviewer cursor should move to
  nvTopoRef,
  appendImagingFilesRef, // hands appendImagingFiles to PatientView, so drops on other zones can append images too
  getImagingSceneRef, // hands PatientView a function that gives what a scene saves of this panel
  onFiles, // the shared intake (useFileIntake): routes this zone's drops to the EEG or imaging panel
}) => {
  // ─── State ─────────────────────────────────────────────────────────────────
  // layerState holds every layer (the `layers` prop's files, files dropped here, the electrode
  // connectome, the ESI layer) with its own settings, in display order. It changes only through
  // dispatchLayers(action): useReducer then runs the reducer on the latest state, stores the
  // result and re-renders (see layerState.js for the actions and the invariants they keep).
  //   layerReducer   — computes the next state from the current state and an action
  //   layers         — the starting input: the `layers` prop's file layers
  //   initLayerState — turns that input into the first state (called once, on the first render)
  const [layerState, dispatchLayers] = useReducer(layerReducer, layers, initLayerState);
  // The layers alone, in display order — for positional reads (the drag-reorder event's indices,
  // has-content checks). Derived from the one state, so it can't get out of step with it.
  const orderedLayers = useMemo(() => selectOrderedLayers(layerState), [layerState]);
  const [isLoading, setIsLoading] = useState(true);
  // Whether the load that just finished (or is about to start) ended in an error — isLoading
  // alone can't distinguish success from failure (it's just "in flight" vs "not"), so this is
  // what tells useLoadingToast below not to show its misleading "Imaging data loaded!" success
  // toast right alongside the real error toast(s) for the same failure. Reset to false whenever
  // a new `layers` prop load starts (see the effect below) or appendImagingFiles starts a new
  // internal-dropzone load, then flipped true by whichever failure branch actually hits.
  const [hasLoadError, setHasLoadError] = useState(false);
  const [activeSliceType, setActiveSliceType] = useState(SLICE_TYPE.MULTIPLANAR);
  const [isRadiologicalConvention, setIsRadiologicalConvention] = useState(false);
  const [isClipPlaneOn, setIsClipPlaneOn] = useState(false);
  // Connectome/Volume toggle for the ESI layer, read by the ESI effects below. Normally it just
  // mirrors the ESI entry's settings, but that entry disappears whenever handleDeleteLayer
  // deletes the ESI card — and falling back to a hardcoded `true` in that gap would look like
  // the user just switched from Connectome to Volume mode, making useEsiLayer rebuild the layer
  // it was just asked to delete. layerState.lastEsiVolumeMode is the fallback instead: the last
  // mode the user actually chose, which outlives the entry, so useEsiLayer sees no change.
  const isEsiVolumeMode =
    selectEntry(layerState, ESI_LAYER_URL)?.settings.isEsiVolume ?? layerState.lastEsiVolumeMode;

  // ─── Refs ───────────────────────────────────────────────────────────────────
  const opacityRafRef = useRef(null); // rAF id — cancelled on each drag so only the latest value redraws
  const thresholdRafRef = useRef(null); // rAF id — cancelled on each drag so only the latest value redraws
  const meshXRayRafRef = useRef(null); // rAF id — cancelled on each drag so only the latest value redraws
  const nodeScaleRafRef = useRef(null); // rAF id — shared by nodeScale/edgeScale (only one slider can be dragged at a time), cancelled on each drag so only the latest value redraws
  const settingsCommitRafRef = useRef(null); // rAF id — throttles the settings React commit itself to once per frame, so it matches the once-per-frame GL redraw above instead of re-rendering the whole card list on every Radix onValueChange tick
  const pendingSettingPatchesRef = useRef(new Map()); // url → settings patch waiting for that once-per-frame commit, merged per url
  const fileMeshesRef = useRef(new Map()); // url → NVMesh for meshes loaded from files (surface meshes + file connectomes); keyed by url since nv.meshes also holds the generated connectome meshes

  // ─── Derived values ─────────────────────────────────────────────────────────
  // hasImageVolumes is derived from orderedLayers (not `layers`) to also catch files dropped
  // into this component's own zone, which never touches the `layers` prop.
  // Meshes and connectomes are both excluded — neither has 2D slices, so a mesh-only scene
  // is 3D-only just like a connectome-only one.
  const hasImageVolumes = orderedLayers.some(isImageVolumeLayer);

  // ─── Hooks: canvas + NiiVue lifecycle ────────────────────────────────────────
  // Tracks the canvas container's size and switches nv between AUTO/GRID multiplanar layout.
  const { canvasContainerRef } = useCanvasAutoLayout({ nvRef });
  // Drag-to-resize for the canvas row's min-height.
  const {
    rowRef,
    handleResizeStart,
    isDragging: isRowResizing,
    handleResetSize,
  } = useRowResize(MIN_CANVAS_HEIGHT);
  // Attaches the shared NiiVue instance to the canvas on mount, and clears it on unmount.
  const { canvasRef } = useSharedNiiVueInstance({
    nvRef,
    hasImageVolumes,
    activeSliceType,
    onNiiNvReady,
    fileMeshesRef,
    onHas3DExtentChange,
  });
  // Lower-resolution rendering for slow devices; auto-on when the window is narrow.
  // Called after useSharedNiiVueInstance so its first sync runs once nv is attached.
  const { isPerformanceMode, handlePerformanceModeToggle, setScenePerformanceMode } =
    usePerformanceMode({ nvRef });

  // Expanded canvas: the layer controls panel is hidden, so the canvas fills the whole pane
  const [isCanvasExpanded, setIsCanvasExpanded] = useState(false);
  // Loading/success toast tracking isLoading, suppressed in favor of the error toast(s) below
  // when the load that just finished failed.
  useLoadingToast(isLoading, NII_LOADING_TOAST_ID, hasLoadError);

  // A new `layers` prop value means useLayerLoader below is about to start a new load (or clear
  // down to empty, which isn't a failure either) — reset ahead of that so a stale hasLoadError
  // from a previous failed load doesn't wrongly suppress this one's success toast. Can't derive
  // this at render instead: hasLoadError's whole purpose is to persist past this point, through
  // the async load that follows, until the matching success/failure callback fires.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHasLoadError(false);
  }, [layers]);

  // Wraps the parent-facing onLoadError so this component also learns locally that its current
  // load failed (for the toast-suppression above), without changing what the parent itself
  // receives.
  const handleLayerLoadError = useCallback(
    (failedUrls) => {
      setHasLoadError(true);
      onLoadError?.(failedUrls);
    },
    [onLoadError]
  );

  // ─── Hooks: layer loading/syncing ────────────────────────────────────────────
  // Loads image volumes/meshes into nv whenever the `layers` prop changes.
  useLayerLoader({
    layers,
    nvRef,
    fileMeshesRef,
    layerState,
    dispatchLayers,
    setIsLoading,
    onViewReady,
    onLoadError: handleLayerLoadError,
  });
  // App-wide colorblind colormap mode (PatientView header toggle) — swaps the connectome's voltage colormaps
  const { isColorBlindMode: colorBlindMode } = useColorBlindMode();
  // Merges the electrode connectome into the card list and builds/rebuilds its mesh.
  const { electrodeMeshRef, clearElectrodeMesh, dismissElectrodeLayer } = useElectrodeConnectome({
    electrodeLayer,
    initialSettings: electrodeInitialSettings,
    nvRef,
    layerState,
    dispatchLayers,
    colorBlindMode,
  });
  // Merges the ESI source-power layer into the card list and builds/rebuilds its mesh or volume.
  const { esiMeshRef, clearEsiMesh, clearEsiVolume, dismissEsiLayer, releaseEsiPosition } =
    useEsiLayer({
      esiLayer,
      initialSettings: esiInitialSettings,
      position: esiPosition,
      isEsiVolumeMode,
      isLoading,
      keepView: isSceneMoment && Boolean(imagingView?.camera || imagingView?.crosshair),
      onBuilt: () => applySceneView(),
      nvRef,
      layerState,
      dispatchLayers,
      nvTopoRef,
    });

  // ─── Handlers ───────────────────────────────────────────────────────────────
  // Switches the active 2D/3D slice view and syncs it to nv.
  const handleSliceTypeChange = (sliceType) => {
    releaseSceneView();
    setActiveSliceType(sliceType);
    nvRef.current?.setSliceType(sliceType);
  };

  // Toggles between neurological (left-is-left) and radiological (left-is-right) display convention.
  const handleRadiologicalConventionToggle = () => {
    releaseSceneView();
    const next = !isRadiologicalConvention;
    setIsRadiologicalConvention(next);
    nvRef.current?.setRadiologicalConvention(next);
  };

  // Toggles nv's clip plane on/off directly via its public setClipPlane API. Depth 2 is
  // niivue's own "disabled" sentinel (see DEFAULT_DEPTH_AZI_ELEV in its ClipPlaneManager) —
  // any depth past ~1.8 turns clipping off entirely, whereas depth 0 (its POSTERIOR preset
  // orientation) shows a clip plane through the volume's center. Only visible in the 3D
  // render view — clip planes have no effect on 2D slices.
  const handleClipPlaneToggle = () => {
    const nv = nvRef.current;
    if (!nv) return;
    releaseSceneView();
    const next = !isClipPlaneOn;
    setIsClipPlaneOn(next);
    nv.setClipPlane(next ? [0, 180, 0] : [2, 0, 0]); // depth 2 is niivue's default "disabled" value
  };

  // Applies a single ImagingControls setting change (opacity/colormap/threshold/etc.) to the
  // layer at `url`: commits it to React state, then dispatches to the right nv-mutation helper —
  // volumes and meshes live in a different part of nv and support a different subset of settings
  // (see applyVolumeSettingChange/applyMeshSettingChange above).
  const handleSettingChange = useCallback(
    (url, key, value) => {
      // 'cal_range' carries both fractions as a [min, max] pair in one call — the Threshold
      // slider's drag updates cal_min and cal_max together in a single patch.
      const patch =
        key === 'cal_range' ? { cal_min: value[0], cal_max: value[1] } : { [key]: value };
      // The settings as they'll be once this patch lands — the same reducer computes them, so
      // what nv gets now matches what React commits below (including meshXRay being written
      // onto every mesh/connectome, see UPDATE_SETTINGS in layerState.js).
      const nextState = layerReducer(layerState, { type: UPDATE_SETTINGS, url, patch });

      // The React commit is throttled to once per animation frame, which matters for slider
      // drags (opacity/threshold/meshXRay) that fire several times per frame. It only ever
      // commits a url-keyed patch, merged per url and applied by the reducer to whatever the
      // state is by then — never a whole settings array built now, which would overwrite any
      // layer merged in or re-sorted before the frame fires (the electrode/ESI black-render bug).
      const pending = pendingSettingPatchesRef.current;
      pending.set(url, { ...pending.get(url), ...patch });
      if (!settingsCommitRafRef.current) {
        settingsCommitRafRef.current = requestAnimationFrame(() => {
          settingsCommitRafRef.current = null;
          const patches = pendingSettingPatchesRef.current;
          pendingSettingPatchesRef.current = new Map();
          patches.forEach((urlPatch, patchUrl) =>
            dispatchLayers({ type: UPDATE_SETTINGS, url: patchUrl, patch: urlPatch })
          );
        });
      }

      if (!nvRef.current) return;
      const nv = nvRef.current;
      const entry = selectEntry(nextState, url);
      if (!entry) return;
      const { layer, settings } = entry; // this layer's own settings, post-update
      // The NiiVue mesh this card controls, found via its owner: the ESI/electrode hooks for the
      // generated connectomes, fileMeshesRef for surface meshes and file connectomes. Undefined for a volume.
      const mesh =
        layer.url === ESI_LAYER_URL
          ? esiMeshRef.current
          : layer.url === ELECTRODE_LAYER_URL
            ? electrodeMeshRef.current
            : fileMeshesRef.current.get(url);

      const nextLayerSettings = selectLayerSettings(nextState);
      if (isImageVolumeLayer(layer)) {
        // Image volume (a file volume, or the ESI layer in volume mode): lives in nv.volumes, so
        // it's changed through its index there, with the NiiVue volume API (setOpacity/setColormap…).
        applyVolumeSettingChange({
          layer,
          nvIndex: selectNvVolumeIndex(nextState, url),
          key,
          value,
          settings,
          nextLayerSettings,
          nv,
          opacityRafRef,
          thresholdRafRef,
        });
      } else {
        // Any mesh (surface mesh, file connectome, or a generated connectome): lives in nv.meshes,
        // so the change is applied to the mesh object found above.
        applyMeshSettingChange({
          layer,
          key,
          value,
          settings,
          nv,
          mesh,
          thresholdRafRef,
          meshXRayRafRef,
          nodeScaleRafRef,
        });
      }
    },
    [layerState, nvRef, esiMeshRef, electrodeMeshRef]
  );

  // Loads files dropped into this component's own drop zone, appending them alongside whatever's already loaded.
  // `sceneImages`: the images among them that a scene lists, with their settings (see filesToLayers).
  const appendImagingFiles = async (files, sceneImages) => {
    if (!nvRef.current) return;
    setIsLoading(true);
    setHasLoadError(false); // this internal-dropzone path never touches `layers`, so the effect above won't reset it
    let newLayers;
    try {
      // A dropped .dcm file runs dcm2niix conversion inside filesToLayers, which can reject on
      // corrupt/unsupported data — every other format just wraps the File in a blob: URL and
      // can't fail. PatientView's loadImagingFiles guards the same call for the same reason.
      newLayers = await filesToLayers(files, sceneImages);
    } catch (err) {
      setHasLoadError(true);
      toast.error(`Error loading imaging data:\n${err.message}`);
      requestAnimationFrame(() => setIsLoading(false));
      return;
    }
    // Add the cards right away (the reducer seeds their place and defaults), and load from the
    // same resulting state.
    const appendAction = { type: APPEND_FILE_LAYERS, layers: newLayers };
    const nextState = layerReducer(layerState, appendAction);
    dispatchLayers(appendAction);
    // Image volumes and file meshes (surface meshes + file connectomes) take separate NiiVue load
    // paths (nv.loadVolumes vs nv.addMeshesFromUrl); generated connectomes have their own effects.
    const imageEntries = nextState.entries.filter((entry) => isImageVolumeLayer(entry.layer));
    const meshEntries = nextState.entries.filter((entry) => isFileMeshLayer(entry.layer));
    const imageLayers = imageEntries.map((entry) => entry.layer);
    const imageLayerSettings = imageEntries.map((entry) => entry.settings);
    const meshLayers = meshEntries.map((entry) => entry.layer);
    const meshLayerSettings = meshEntries.map((entry) => entry.settings);

    // Load volumes and meshes independently (allSettled, not all) so one category failing
    // doesn't discard the other. Each NiiVue loader is all-or-nothing — it adds nothing to
    // the scene if any file in its batch fails — so on failure nv needs no cleanup; we only
    // roll back the optimistically-added cards for that category's newly-dropped files, by
    // url, leaving already-loaded layers untouched.
    const [volumeResult, meshResult] = await Promise.allSettled([
      syncVolumesAndApplySettings(nvRef.current, imageLayers, imageLayerSettings),
      syncMeshesAndApplySettings(
        nvRef.current,
        meshLayers,
        meshLayerSettings,
        fileMeshesRef.current
      ),
    ]);

    const failedUrls = new Set();
    if (volumeResult.status === 'rejected')
      newLayers.filter(isImageVolumeLayer).forEach((l) => failedUrls.add(l.url));
    if (meshResult.status === 'rejected')
      newLayers.filter(isFileMeshLayer).forEach((l) => failedUrls.add(l.url));

    if (failedUrls.size > 0) {
      // A rejected load never reaches syncVolumesAndApplySettings/syncMeshesAndApplySettings's
      // own revoke, so these blobs are still live — free them here instead.
      if (volumeResult.status === 'rejected') revokeLayerUrls(newLayers.filter(isImageVolumeLayer));
      if (meshResult.status === 'rejected') revokeLayerUrls(newLayers.filter(isFileMeshLayer));
      dispatchLayers({ type: REMOVE_LAYERS, urls: [...failedUrls] });
      setHasLoadError(true); // suppresses useLoadingToast's success toast once setIsLoading(false) below fires
      // One toast per failed layer, named by file rather than by its opaque blob: url — mirrors
      // useLayerLoader's failure handling (see its comment) for the same reason: each NiiVue
      // loader is all-or-nothing, so every layer in a failed category is reported, and a volume
      // failure and a mesh failure can have different reasons so they can't share one message.
      if (volumeResult.status === 'rejected') {
        newLayers
          .filter(isImageVolumeLayer)
          .forEach((layer) =>
            toast.error(`Failed to load image ${layer.name}:\n${volumeResult.reason.message}`)
          );
      }
      if (meshResult.status === 'rejected') {
        newLayers
          .filter(isFileMeshLayer)
          .forEach((layer) =>
            toast.error(`Failed to load image ${layer.name}:\n${meshResult.reason.message}`)
          );
      }
    }
    requestAnimationFrame(() => setIsLoading(false)); // wait one frame before clearing spinner
  };

  // Hands appendImagingFiles to PatientView, so drops on other zones can append images too
  // useImperativeHandle avoids the 'cannot access refs during render' warning by letting React
  // set the ref itself once the render is shown (and clear it on unmount), not during render
  useImperativeHandle(appendImagingFilesRef, () => appendImagingFiles);

  // What a scene saves of this panel: the images in card order, each { files, settings }, the
  // settings of the electrodes and ESI layers (left out when they aren't there), and the canvas's
  // view as `imaging`. Read when the user saves, so nothing has to be reported on every change
  useImperativeHandle(getImagingSceneRef, () => () => {
    const { entries } = layerState;
    const images = entries
      .filter(({ layer }) => layer.files) // not the electrodes, the ESI or a demo's images
      .map(({ layer, settings }) => ({
        files: layer.files,
        settings: getSavedLayerSettings(layer, settings),
      }));
    // No layers: the canvas is empty, so there's no view to save
    if (!nvRef.current || entries.length === 0) return { images };

    const electrodes = selectEntry(layerState, ELECTRODE_LAYER_URL);
    const esi = selectEntry(layerState, ESI_LAYER_URL);
    // The ESI volume's place among the images, from 1. Only needed when it's before one of them
    const volumes = entries.filter(({ layer }) => isImageVolumeLayer(layer));
    const esiIndex = volumes.indexOf(esi); // -1 without ESI, or when it's a connectome
    const isBeforeAnImage = esiIndex !== -1 && esiIndex < volumes.length - 1;
    return {
      images,
      ...(electrodes && {
        electrodes: getSavedLayerSettings(electrodes.layer, electrodes.settings),
      }),
      ...(esi && {
        esi: {
          ...getSavedLayerSettings(esi.layer, esi.settings),
          ...(isBeforeAnImage && { position: esiIndex + 1 }),
        },
      }),
      imaging: {
        ...getSavedImagingView(nvRef.current),
        performanceMode: isPerformanceMode,
        canvasExpanded: isCanvasExpanded,
      },
    };
  });

  // Reorders the cards after a drag, and moves the matching NVImage in nv if an image volume was moved.
  const handleReorder = useCallback(
    (event) => {
      if (!nvRef.current) return; // Guard clause — if NiiVue isn't initialized yet, we can't reorder

      const urls = orderedLayers.map((layer) => layer.url); // Get the current order of URLs
      const newUrls = move(urls, event); // Get the new order of URLs based on the drag event
      if (newUrls === urls) return; // no change (canceled or same position)
      releaseEsiPosition(); // the user's own order from here on

      // Reorder the cards (each layer moves together with its settings)
      const reorderAction = { type: REORDER, urls: newUrls };
      const nextState = layerReducer(layerState, reorderAction);
      dispatchLayers(reorderAction);

      // Connectome and mesh layers have no slot in nv.volumes at all, and reordering a mesh
      // relative to volumes has no rendering effect anyway (3D meshes vs. 2D slice
      // compositing have no shared z-order) — only move the NVImage when an actual
      // image volume was dragged.
      const movedLayer = orderedLayers[event.operation.source.initialIndex];
      if (movedLayer && isImageVolumeLayer(movedLayer)) {
        const fromIndex = selectNvVolumeIndex(layerState, movedLayer.url);
        const toIndex = selectNvVolumeIndex(nextState, movedLayer.url);
        setIsLoading(true);
        nvRef.current.setVolume(nvRef.current.volumes[fromIndex], toIndex);
        nvRef.current.updateGLVolume();
        // updateGLVolume schedules a GL redraw but returns before it paints — wait one frame before clearing the spinner
        requestAnimationFrame(() => setIsLoading(false));
      }
    },
    [orderedLayers, layerState, nvRef, releaseEsiPosition]
  );

  // Removes a layer's card and its underlying nv volume/mesh, dispatching by kind.
  const handleDeleteLayer = useCallback(
    (url) => {
      if (!nvRef.current) return; // Guard clause — if NiiVue isn't initialized yet, we can't delete
      const nv = nvRef.current;
      const layer = selectEntry(layerState, url)?.layer;
      // Defensive backstop — normally already revoked right after load; no-op for sentinel URLs.
      if (layer) revokeLayerUrls([layer]);

      if (isFileMeshLayer(layer)) {
        // File meshes (surface meshes + file connectomes) live in nv.meshes, tracked by
        // fileMeshesRef — drop it from both. Checked first: a file connectome is kind 'connectome' too.
        const mesh = fileMeshesRef.current.get(layer.url);
        if (mesh) {
          nv.removeMesh(mesh);
          fileMeshesRef.current.delete(layer.url);
        }
      } else if (layer?.kind === 'connectome') {
        // Only generated connectomes (ESI/electrodes) get here. Dispatch by URL — each tracks its own
        // mesh, owned by its own hook (mutating `.current` isn't allowed from outside, hence clear*Mesh).
        if (layer.url === ESI_LAYER_URL) {
          if (esiMeshRef.current) {
            nv.removeMesh(esiMeshRef.current);
            clearEsiMesh();
          }
          dismissEsiLayer();
          onEsiLayerDismissed?.();
        } else if (layer.url === ELECTRODE_LAYER_URL) {
          if (electrodeMeshRef.current) {
            nv.removeMesh(electrodeMeshRef.current);
            clearElectrodeMesh();
          }
          dismissElectrodeLayer();
          onElectrodeLayerDismissed?.(); // tells PatientView to flip the electrode toggle off
        }
      } else {
        // Everything else is an image volume (a file volume, or the ESI layer in volume mode):
        // it lives in nv.volumes, so it's removed by its index there (see selectNvVolumeIndex).
        nv.removeVolumeByIndex(selectNvVolumeIndex(layerState, url));
        // The ESI volume (volume mode) is a non-connectome layer too — clear its ref so the
        // ESI build effect doesn't try to remove an already-gone NVImage on its next rebuild,
        // and dismiss it for the same reason as the connectome branch above.
        if (layer?.url === ESI_LAYER_URL) {
          clearEsiVolume();
          dismissEsiLayer();
          onEsiLayerDismissed?.();
        }
      }
      dispatchLayers({ type: REMOVE_LAYERS, urls: [url] });
    },
    [
      layerState,
      nvRef,
      esiMeshRef,
      electrodeMeshRef,
      clearEsiMesh,
      clearEsiVolume,
      clearElectrodeMesh,
      dismissEsiLayer,
      dismissElectrodeLayer,
      onElectrodeLayerDismissed,
      onEsiLayerDismissed,
    ]
  );

  // ─── Effects: UI ────────────────────────────────────────────────────────────

  // Syncs the convention toggle to nv's actual current setting once on mount — nv is long-lived
  // and shared across remounts (see useSharedNiiVueInstance), so a hardcoded default here could
  // silently disagree with what's actually being displayed (e.g. after a fullscreen remount).
  useEffect(() => {
    if (!nvRef.current) return;
    setIsRadiologicalConvention(nvRef.current.getRadiologicalConvention());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Force 3D view when there are no image volumes — connectome-only scenes have no slices.
  // Only acts on the "no volumes" side: firing on re-appearance races with an in-flight
  // nv.loadVolumes() and can leave the spinner stuck.
  useEffect(() => {
    if (hasImageVolumes) return;
    // nv is never told to switch back to 2D when volumes reappear (deliberately, per above),
    // so activeSliceType has to be committed here rather than derived at render — otherwise the
    // buttons' pressed-state would drift out of sync with what nv is actually showing.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setActiveSliceType(SLICE_TYPE.RENDER);
    nvRef.current?.setSliceType(SLICE_TYPE.RENDER);
  }, [hasImageVolumes, nvRef]);

  // Keeps the volumes in card order, as they don't all load in that order. Before the scene's view
  // below: the crosshair position is relative to the first volume.
  useEffect(() => {
    if (nvRef.current && !isLoading) orderNvVolumes(nvRef.current, orderedLayers);
  }, [orderedLayers, isLoading, nvRef]);

  // Shows the canvas as a scene has it. After the two effects above, which would otherwise undo
  // its convention and slice type.
  const { applySceneView, releaseSceneView } = useSceneImagingView({
    imagingView,
    nvRef,
    isLoading,
    layerKey: orderedLayers.map((layer) => layer.url).join(),
    setActiveSliceType,
    setIsRadiologicalConvention,
    setIsClipPlaneOn,
    setIsCanvasExpanded,
    setScenePerformanceMode,
  });

  // Another time point's ESI moves the view, which then isn't the scene's any more
  useEffect(() => {
    if (esiLayer && !isSceneMoment) releaseSceneView();
  }, [esiLayer, isSceneMoment, releaseSceneView]);

  // Reports whether this viewer currently holds any layers at all — see onHasContentChange
  // above for why the parent needs this instead of inferring it from its own props.
  useEffect(() => {
    onHasContentChange?.(orderedLayers.length > 0);
  }, [orderedLayers, onHasContentChange]);

  // Reports whether the 3D scene has a usable spatial extent — i.e. at least one image
  // volume or surface mesh. A connectome-only scene (electrodes, the ESI layer in connectome
  // mode and/or connectome files) leaves NiiVue's scene extent at zero, which makes its per-frame
  // sync() crash (createOnLocationChange → toFixed(Infinity)) if another instance is broadcast-
  // linked to it. PatientView uses this to keep the cross-panel rotation link off whenever this
  // viewer holds nothing but connectomes — see the sync effect in PatientView. Covers every
  // case where the component stays mounted; useSharedNiiVueInstance's unmount cleanup separately
  // reports `false` once nv is actually emptied, since this effect body can't fire on unmount.
  useEffect(() => {
    onHas3DExtentChange?.(orderedLayers.some((layer) => layer.kind !== 'connectome'));
  }, [orderedLayers, onHas3DExtentChange]);

  // ─── Effects: Nii Vue interactions ─────────────────────────────────────────────────

  // move the main niivue canvas cursor to the position that is packed inside clickedEegChannelPos
  useEffect(() => {
    const nv = nvRef.current;
    const pos = clickedEegChannelPos?.pos;
    if (!nv || !pos) return; // if nv or pos is null / undefined
    releaseSceneView();
    nv.scene.crosshairPos = nv.mm2frac([pos.x, pos.y, pos.z]);
    nv.updateGLVolume();
  }, [clickedEegChannelPos, nvRef, releaseSceneView]);

  // ─── Render ─────────────────────────────────────────────────────────────────

  return (
    // pt-2 when expanded matches the gap above the resize handle, so the canvas doesn't touch the top of the pane
    <div className={cn('h-full flex flex-col pb-2.5 px-2 gap-2', isCanvasExpanded && 'pt-2')}>
      {/* Controls panel, with a compact drop zone below it for loading additional files while the NiiViewer is active.
          Capped at 30% of the viewer's height on short panes; shrink-0, so a growing canvas can't squeeze it */}
      <div
        data-testid="nii-controls-panel"
        className={cn(
          'flex flex-col gap-1 max-h-[30%] shrink-0',
          isCanvasExpanded && 'hidden' // hidden, not unmounted, so the cards keep their state
        )}
      >
        <ImagingControls
          entries={layerState.entries}
          onSettingChange={handleSettingChange}
          onReorder={handleReorder}
          onDeleteLayer={handleDeleteLayer}
          autoSelectVoltage={electrodeInitialSettings?.electrodeDisplayMode === undefined}
        />
        {/* No accepted_formats: NiiVue reads dozens of formats beyond the listed ones, and an
            accept list would hide those in the file picker (see src/utils/imagingFormats.js). */}
        <FileDropZone
          onFiles={onFiles}
          label="Browse or drop volumes / meshes / connectomes"
          compact
        />
      </div>

      {/* Canvas fills remaining height, min MIN_CANVAS_HEIGHT. Resize handle below can raise that floor. */}
      <div
        ref={rowRef}
        data-testid="nii-canvas-row"
        className="flex flex-row flex-1"
        style={{ minHeight: MIN_CANVAS_HEIGHT }}
      >
        {/* NiiVue Canvas */}
        {/* Rotating, zooming or moving the crosshair: a scene's view isn't applied any more */}
        <div
          ref={canvasContainerRef}
          className="relative flex-1 overflow-hidden"
          onPointerDownCapture={releaseSceneView}
          onWheelCapture={releaseSceneView}
          onKeyDownCapture={releaseSceneView}
        >
          {/* Loading spinner overlay — absolute to cover the canvas, with a higher z-index so it appears on top */}
          {isLoading && (
            <div
              data-testid="loading-spinner"
              className="absolute inset-0 z-10 flex items-center justify-center"
            >
              <LoadingSpinner />
            </div>
          )}
          <canvas ref={canvasRef} className="absolute inset-0" />
        </div>
        <div className="flex flex-col">
          <div
            className={cn(
              'flex flex-col gap-3 px-1 py-2 items-center',
              'rounded-r-md border-r-1 border-t-1 border-b-1 border-border'
            )}
          >
            {/* Expand canvas toggle: hides the layer controls so the canvas fills the pane */}
            <button
              type="button"
              className="button size-circle"
              onClick={() => setIsCanvasExpanded(!isCanvasExpanded)}
              title={
                isCanvasExpanded
                  ? 'Show the layer settings'
                  : 'Expand the canvas (hide the layer settings)'
              }
              aria-label="Expand canvas"
              aria-pressed={isCanvasExpanded}
            >
              {isCanvasExpanded ? <Shrink size={16} /> : <Expand size={16} />}
            </button>

            {/* Viewer controls with Ax, Co, Sa, MP and 3D buttons — the 2D ones are greyed
                out and inert without an image volume loaded (3D/connectome-only scenes
                have no slices to show), per the hasImageVolumes effect above. Grouped in one
                outline, as only one view can be active at a time. */}
            <div className="button-group" role="group" aria-label="View">
              {SLICE_TYPE_OPTIONS.map(({ sliceType, label, buttonLabel }) => {
                const disabled = sliceType !== SLICE_TYPE.RENDER && !hasImageVolumes;
                return (
                  <button
                    key={sliceType}
                    type="button"
                    className="button size-circle disabled:opacity-40 disabled:pointer-events-none"
                    onClick={() => handleSliceTypeChange(sliceType)}
                    disabled={disabled}
                    title={
                      disabled
                        ? 'No image volume loaded — only the 3D view is available'
                        : `${label} view`
                    }
                    aria-label={`${label} view`}
                    aria-pressed={activeSliceType === sliceType}
                  >
                    {buttonLabel}
                  </button>
                );
              })}
            </div>

            {/* Radiological/neurological display convention toggle. size-circle, like the
              slice-type buttons above, so the whole column is the same 28px circles. */}
            <button
              type="button"
              className="button size-circle"
              onClick={handleRadiologicalConventionToggle}
              title={
                isRadiologicalConvention
                  ? 'Radiological convention — click for neurological'
                  : 'Neurological convention — click for radiological'
              }
              aria-label="Toggle radiological/neurological convention"
              aria-pressed={isRadiologicalConvention}
            >
              <BoomBox size={16} />
            </button>
            {/* Clip plane on/off toggle — only visible in the 3D render view (see handleClipPlaneToggle). */}
            <button
              type="button"
              className="button size-circle"
              onClick={handleClipPlaneToggle}
              title={isClipPlaneOn ? 'Disable clip plane' : 'Enable clip plane (3D view only)'}
              aria-label="Toggle clip plane"
              aria-pressed={isClipPlaneOn}
            >
              <Slice size={16} />
            </button>
            {/* Performance mode toggle — lower-resolution rendering, auto-on in narrow windows (see usePerformanceMode). */}
            <button
              type="button"
              className="button size-circle"
              onClick={handlePerformanceModeToggle}
              title={
                isPerformanceMode
                  ? 'Performance mode (lower resolution) — click for full resolution'
                  : 'Full resolution — click for performance mode (faster on slow devices)'
              }
              aria-label="Toggle performance mode"
              aria-pressed={isPerformanceMode}
            >
              <Gauge size={16} />
            </button>
          </div>
        </div>
      </div>

      {/* Resize handle — drag down to grow canvas past flex size, drag up to shrink back.
          Once it reaches the row's natural flex size, further upward dragging has no effect,
          since min-height never shrinks a flex item below what it'd render at anyway. See useRowResize*/}
      <div
        data-testid="nii-canvas-resize-handle"
        className={`h-1.5 pointer-coarse:h-3 w-full shrink-0 cursor-row-resize rounded-sm select-none touch-none ${isRowResizing ? 'bg-primary' : 'bg-border hover:bg-secondary'}`}
        title="Drag to resize the canvas, double-click to reset"
        onMouseDown={handleResizeStart}
        onTouchStart={handleResizeStart}
        onClick={handleResetSize}
      />
    </div>
  );
};
