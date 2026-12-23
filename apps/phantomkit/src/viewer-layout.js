import { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';

export const VIEWER_TABS = [
  ['multiplanar', '3-Plane'],
  ['axial', 'Axial'],
  ['coronal', 'Coronal'],
  ['sagittal', 'Sagittal'],
  ['render', '3D'],
  ['report', 'Report'],
];

const SLICE_TYPE_BY_VIEW = {
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};

export function applyViewerLayout(nv, viewId) {
  if (!nv) return;
  if (viewId === 'multiplanar' || !Object.hasOwn(SLICE_TYPE_BY_VIEW, viewId)) {
    nv.sliceType = SLICE_TYPE.MULTIPLANAR;
    nv.multiplanarType = MULTIPLANAR_TYPE.GRID;
    nv.showRender = SHOW_RENDER.ALWAYS;
  } else {
    nv.sliceType = SLICE_TYPE_BY_VIEW[viewId];
  }
  nv.drawScene();
}

export async function setOverlayOpacity(nv, opacity, volumeIndex = 1) {
  if (!nv || !Array.isArray(nv.volumes) || nv.volumes.length <= volumeIndex) {
    return false;
  }
  await nv.setVolume(volumeIndex, { opacity });
  return true;
}

export function resolveResultViewAction(
  stage,
  { currentView, viewerDisplayKind, viewerReady, volumeCount, hasFile, hasOutput },
) {
  if (stage === 'vial_overlay' && hasOutput) {
    const needsReload = viewerDisplayKind !== 'overlay' || !viewerReady || volumeCount < 2;
    return {
      kind: needsReload ? 'reload-vial-overlay' : 'toggle-vial-overlay',
      switchToMultiplanar: currentView === 'report',
    };
  }
  if (stage === 'vial_overlay_dwi' && hasFile && hasOutput) {
    return { kind: 'view-dwi-overlay', switchToMultiplanar: true };
  }
  if ((stage === 'computed_adc' || stage === 'computed_fa' || stage === 't1_in_dwi') && hasFile && hasOutput) {
    return { kind: 'view-with-overlay', switchToMultiplanar: true };
  }
  if (
    (stage === 'warped_reference' ||
      stage === 'template_scanner_space' ||
      stage === 'dwi_preproc' ||
      stage === 'n4_bias_field') &&
    hasFile
  ) {
    return { kind: 'view-volume', switchToMultiplanar: true };
  }
  return { kind: 'view-report', switchToMultiplanar: false };
}

export function createViewerViewController({
  nv,
  isViewerReady,
  hasLoadedSession,
  setReportHidden,
  setCanvasHidden,
  setEmptyStateHidden,
  renderReport,
  setActiveTab,
}) {
  let currentView = 'multiplanar';

  function setView(viewId) {
    currentView = viewId;
    const isReport = viewId === 'report';
    setReportHidden(!isReport);
    setCanvasHidden(isReport);
    if (isReport) {
      setEmptyStateHidden(true);
      renderReport();
    } else {
      setEmptyStateHidden(hasLoadedSession());
      if (isViewerReady()) {
        applyViewerLayout(nv, viewId);
      }
    }
    setActiveTab(viewId);
  }

  function applyCurrentLayout() {
    if (isViewerReady() && currentView !== 'report') {
      applyViewerLayout(nv, currentView);
    }
  }

  return {
    getCurrentView: () => currentView,
    setView,
    applyCurrentLayout,
  };
}
