import { useCallback, useEffect, useRef } from 'react';
import { SLICE_TYPE } from '@niivue/niivue';

// The scene file's slice type names
const SLICE_TYPES = {
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  '3d': SLICE_TYPE.RENDER,
};

const CLIP_PLANE_OFF = [2, 0, 0]; // depth 2 is NiiVue's "disabled" value
const CLIP_PLANE_MAX_DEPTH = 1.8; // NiiVue doesn't clip from this depth on

// NiiVue's own starting angle for a 3D view
export const DEFAULT_CAMERA_ANGLE = { azimuth: 110, elevation: 10 };

/**
 * Puts the canvas back in NiiVue's default view: 3D camera, slice pan and zoom, crosshair in the
 * middle and no clip plane. The left/right convention stays, as that's the user's preference.
 *
 * @param {Niivue} nv - attached to its canvas.
 */
export function showDefaultView(nv) {
  nv.setRenderAzimuthElevation(DEFAULT_CAMERA_ANGLE.azimuth, DEFAULT_CAMERA_ANGLE.elevation);
  nv.setScale(1);
  nv.setPan2Dxyzmm([0, 0, 0, 1]);
  nv.setClipPlane(CLIP_PLANE_OFF);
  nv.scene.crosshairPos = [0.5, 0.5, 0.5]; // as a fraction of the first volume
}

// To 3 decimals: more isn't visible, and NiiVue's 32-bit numbers would fill the scene with digits
const round = (value) => Math.round(value * 1000) / 1000;

/**
 * The canvas's view as a scene saves it, the opposite of applySceneView below. Read from NiiVue
 * rather than from NiiViewer's buttons, as NiiVue's own hotkeys (V, C and P) change it too.
 *
 * @param {Niivue} nv - with at least one layer loaded.
 * @returns {Object} view.imaging of a scene (see videpeScene.js), without `performanceMode` and
 *   `canvasExpanded`. No `clipPlane` when it's off.
 */
export function getSavedImagingView(nv) {
  const { scene, opts } = nv;
  const [clipPlane] = scene.clipPlaneDepthAziElevs;
  const crosshair = nv.frac2mm(scene.crosshairPos); // x, y, z and a fourth number that's always 1
  return {
    sliceType: Object.keys(SLICE_TYPES).find((name) => SLICE_TYPES[name] === opts.sliceType),
    radiologicalConvention: opts.isRadiologicalConvention,
    camera: {
      azimuth: round(scene.renderAzimuth),
      elevation: round(scene.renderElevation),
      zoom: round(scene.volScaleMultiplier),
    },
    crosshair: [...crosshair].slice(0, 3).map(round),
    slicePanZoom: [...scene.pan2Dxyzmm].map(round),
    // The clip plane is on
    ...(clipPlane[0] < CLIP_PLANE_MAX_DEPTH && { clipPlane: [...clipPlane].map(round) }),
  };
}

/**
 * Shows the Neuroimaging canvas the way a scene has it. The scene's layers appear one after the
 * other (files, electrodes, ESI), and each can move the crosshair or change which views there
 * are, so the view is applied again after each of them until the user changes it.
 *
 * @param {Object} params
 * @param {Object|null} params.imagingView - the scene's view (see getImagingView), or null. What it
 *   leaves out stays as it is, except the clip plane: that's off without one.
 * @param {React.RefObject} params.nvRef - the shared NiiVue instance ref.
 * @param {boolean} params.isLoading - image files are loading; the view waits for them.
 * @param {string} params.layerKey - changes when a layer is added or removed.
 * @param {Function} params.setActiveSliceType - NiiViewer's state setters, so its buttons match.
 * @param {Function} params.setIsRadiologicalConvention
 * @param {Function} params.setIsClipPlaneOn
 * @param {Function} params.setIsCanvasExpanded
 * @param {Function} params.setScenePerformanceMode - from usePerformanceMode.
 * @returns {Object}
 *   - `applySceneView()`: applies the view again, for when a layer is built later than its card.
 *   - `releaseSceneView()`: call when the user changes the view, so it isn't applied any more.
 */
export function useSceneImagingView({
  imagingView,
  nvRef,
  isLoading,
  layerKey,
  setActiveSliceType,
  setIsRadiologicalConvention,
  setIsClipPlaneOn,
  setIsCanvasExpanded,
  setScenePerformanceMode,
}) {
  const heldViewRef = useRef(null); // the scene's view, until the user changes it

  const applySceneView = useCallback(() => {
    const nv = nvRef.current;
    const view = heldViewRef.current;
    // No NiiVue instance yet, no scene, or the user has changed the view since it opened
    if (!nv || !view) return;
    // Each is undefined when the scene leaves it out (or its value isn't usable)
    const { sliceType, radiologicalConvention, camera, crosshair, slicePanZoom, clipPlane } = view;
    // The scene has a slice type, and it can be shown: without an image volume there are no
    // slices, so only 3D is possible (see NiiViewer)
    if (sliceType && (nv.volumes.length > 0 || sliceType === '3d')) {
      setActiveSliceType(SLICE_TYPES[sliceType]);
      nv.setSliceType(SLICE_TYPES[sliceType]);
    }
    // The scene has a convention. Compared with undefined, as false (neurological) is a choice too
    if (radiologicalConvention !== undefined) {
      setIsRadiologicalConvention(radiologicalConvention);
      nv.setRadiologicalConvention(radiologicalConvention);
    }
    // No if: a scene without a clip plane turns it off
    setIsClipPlaneOn(Boolean(clipPlane));
    nv.setClipPlane(clipPlane ?? CLIP_PLANE_OFF);
    // The scene has a 3D camera (always with all three values, see getImagingView)
    if (camera) {
      nv.setRenderAzimuthElevation(camera.azimuth, camera.elevation);
      nv.setScale(camera.zoom);
    }
    // The scene has a shift and zoom for the slices. A copy, as NiiVue changes it
    if (slicePanZoom) nv.setPan2Dxyzmm([...slicePanZoom]);
    // The scene has a crosshair position. In mm, as NiiVue's own is relative to the first layer
    if (crosshair) nv.scene.crosshairPos = nv.mm2frac(crosshair);
    nv.updateGLVolume();
  }, [nvRef, setActiveSliceType, setIsRadiologicalConvention, setIsClipPlaneOn]);

  const releaseSceneView = useCallback(() => {
    heldViewRef.current = null;
  }, []);

  // A scene opens: hold its view. What isn't affected by the layers is set only once
  useEffect(() => {
    heldViewRef.current = imagingView;
    // There is a scene and it sets these. Compared with undefined, as false is a choice too
    if (imagingView?.canvasExpanded !== undefined) setIsCanvasExpanded(imagingView.canvasExpanded);
    if (imagingView?.performanceMode !== undefined) {
      setScenePerformanceMode(imagingView.performanceMode);
    }
  }, [imagingView, setIsCanvasExpanded, setScenePerformanceMode]);

  // After the effect above, so a new scene's view is applied right away too
  useEffect(() => {
    // Not while files load: this runs again once they're all there
    if (!isLoading) applySceneView();
  }, [imagingView, isLoading, layerKey, applySceneView]);

  return { applySceneView, releaseSceneView };
}
