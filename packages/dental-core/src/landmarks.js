// Shared 2D/3D dental landmark cloning, busy-interaction guarding, select population,
// and structured landmark provenance payload serialization.

import { isAnisotropicCalibration, isCalibrated, pxToMm } from './calibration.js';

/**
 * Shallow-clone finite 2D ({ x, y }) or 3D ([x, y, z]) landmarks into a fresh object.
 * When `ids` is supplied, only those keys are copied in order.
 */
export function cloneLandmarks(map, ids = null) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  const keys = Array.isArray(ids) ? ids : Object.keys(map);
  for (const id of keys) {
    const pt = map[id];
    if (!pt) continue;
    if (Array.isArray(pt) && pt.length >= 3 && pt.slice(0, 3).every((v) => Number.isFinite(Number(v)))) {
      out[id] = [Number(pt[0]), Number(pt[1]), Number(pt[2])];
    } else if (Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y))) {
      out[id] = { x: Number(pt.x), y: Number(pt.y) };
    }
  }
  return out;
}

/**
 * Install a capture-phase pointerdown guard on `canvas` that blocks interactive
 * clicks/drags while an async load or computation is in progress.
 * Returns a cleanup callback to remove the listener.
 */
export function blockCanvasInteractionWhileBusy(canvas, isBusy, {
  preventDefault = false,
  blockKeyboard = false,
  blockPointerMove = false,
} = {}) {
  if (!canvas || typeof canvas.addEventListener !== 'function') {
    return () => {};
  }
  const arrowKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
  const handler = (event) => {
    if (!isBusy()) return;
    if (event.type === 'keydown') {
      if (arrowKeys.has(event.key)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (preventDefault) event.preventDefault();
    event.stopImmediatePropagation();
  };
  canvas.addEventListener('pointerdown', handler, true);
  if (blockPointerMove) canvas.addEventListener('pointermove', handler, true);
  if (blockKeyboard) canvas.addEventListener('keydown', handler, true);
  return () => {
    canvas.removeEventListener('pointerdown', handler, true);
    if (blockPointerMove) canvas.removeEventListener('pointermove', handler, true);
    if (blockKeyboard) canvas.removeEventListener('keydown', handler, true);
  };
}

/**
 * Format a compact coordinate readout for the viewer info bar.
 */
export function formatLandmarkLocation(id, pt, { decimals = 1, unit = 'px' } = {}) {
  if (!pt) return '';
  if (Array.isArray(pt) && pt.length >= 3) {
    return `${id} (${pt[0].toFixed(decimals)}, ${pt[1].toFixed(decimals)}, ${pt[2].toFixed(decimals)} ${unit})`;
  }
  if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
    return `${id} (${pt.x.toFixed(decimals)}, ${pt.y.toFixed(decimals)} ${unit})`;
  }
  return '';
}

/**
 * Populate an HTMLSelectElement from an array of items, optionally preserving selection.
 */
export function populateSelect(selectEl, items, {
  getValue = (item) => (typeof item === 'string' ? item : item.id),
  getLabel = (item) => (typeof item === 'string' ? item : (item.label ?? `${item.id} — ${item.name}`)),
  selectedValue = undefined,
  preserveValue = false,
} = {}) {
  if (!selectEl) return;
  const doc = selectEl.ownerDocument;
  const prev = selectEl.value;
  selectEl.replaceChildren();
  const values = [];
  for (const item of items) {
    const val = String(getValue(item));
    values.push(val);
    const opt = doc.createElement('option');
    opt.value = val;
    opt.textContent = String(getLabel(item));
    selectEl.append(opt);
  }
  if (selectedValue !== undefined && values.includes(String(selectedValue))) {
    selectEl.value = String(selectedValue);
  } else if (preserveValue && prev && values.includes(prev)) {
    selectEl.value = prev;
  } else if (values.length > 0 && !selectEl.value) {
    selectEl.value = values[0];
  }
}

/**
 * Normalize a `summarizeLandmarkReview()` object into a plain JSON-serializable summary.
 */
export function buildLandmarkReviewRecord(landmarkReview) {
  if (!landmarkReview) return null;
  return {
    status: landmarkReview.status,
    placedCount: landmarkReview.placedCount,
    totalCount: landmarkReview.totalCount,
    untouchedLandmarks: [...(landmarkReview.untouchedLandmarks ?? [])],
  };
}

/**
 * Build a standardized structured 2D landmarks JSON payload with optional
 * isotropic/anisotropic millimetre coordinates and review provenance.
 */
export function buildLandmarksPayload({
  schema = 'neurodesk-dental-landmarks-v1',
  app,
  version,
  disclaimer,
  inputName = '',
  width,
  height,
  calibration = null,
  landmarks = {},
  landmarkDefs = [],
  landmarkReview = null,
  extra = null,
} = {}) {
  const calibrated = isCalibrated(calibration);
  const anisotropic = isAnisotropicCalibration(calibration);
  const untouchedSet = new Set(landmarkReview?.untouchedLandmarks ?? []);
  const entries = {};

  for (const def of landmarkDefs) {
    const id = typeof def === 'string' ? def : def.id;
    const pt = landmarks?.[id];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    entries[id] = {
      ...(typeof def === 'object' && def.name ? { name: def.name } : {}),
      ...(typeof def === 'object' && def.group ? { group: def.group } : {}),
      ...(typeof def === 'object' && def.side ? { side: def.side } : {}),
      xPx: Number(pt.x.toFixed(2)),
      yPx: Number(pt.y.toFixed(2)),
      ...(landmarkReview ? { reviewed: !untouchedSet.has(id) } : {}),
      ...(anisotropic
        ? {
            xMm: Number((pt.x * calibration.colMmPerPx).toFixed(3)),
            yMm: Number((pt.y * calibration.rowMmPerPx).toFixed(3)),
          }
        : calibrated
          ? {
              xMm: Number(pxToMm(pt.x, calibration).toFixed(3)),
              yMm: Number(pxToMm(pt.y, calibration).toFixed(3)),
            }
          : {}),
    };
  }

  const reviewRecord = buildLandmarkReviewRecord(landmarkReview);
  return {
    schema,
    app,
    version,
    disclaimer,
    input: {
      name: inputName || '',
      width,
      height,
    },
    calibration,
    ...(reviewRecord ? { landmarkReview: reviewRecord } : {}),
    ...(extra || {}),
    landmarks: entries,
  };
}
