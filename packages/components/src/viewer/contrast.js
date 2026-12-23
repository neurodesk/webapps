// Pure contrast (window/level) math and renderer adapters for NiiVue 1.0, NiiVue 0.x,
// multi-panel viewer grids, and custom scalar renderers. Kept DOM-free so it runs in Node
// and stays clean of ui/, elements/, and webmcp/ boundaries.
import { sampleOrderStats, sampleOrderStatsAsync } from '../volume/autoWindow.js';

const INTEGER_DATATYPES = new Set([2, 4, 8, 256, 512, 768, 1024, 1280]);
const RGB_DATATYPES = new Set([128, 2304]);
const NIFTI_INTENT_LABEL = 1002;
const ASYNC_SAMPLE_THRESHOLD = 65536;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function firstFinite(...values) {
  for (const value of values) {
    if (isFiniteNumber(value)) return value;
  }
  return null;
}

/** Detect NiiVue 1.0 safely. NiiVue 0.x also has setVolume(vol, toIndex) for reordering. */
export function isNiivue1(nv) {
  return Boolean(nv && typeof nv.createExtensionContext === 'function');
}

export function isContrastAdapter(value) {
  return Boolean(
    value
    && typeof value.getTargets === 'function'
    && typeof value.setWindow === 'function'
    && typeof value.subscribe === 'function',
  );
}

/** Exclude discrete label maps, RGB/RGBA volumes, and DEC vector volumes from scalar windowing. */
export function isAdjustableVolume(volume) {
  if (!volume || typeof volume !== 'object') return false;
  if (volume.colormapLabel) return false;
  if (volume.colormap === 'labels') return false;
  const intentCode = volume.hdr?.intent_code ?? volume.intent_code;
  if (intentCode === NIFTI_INTENT_LABEL) return false;
  const datatypeCode = volume.hdr?.datatypeCode ?? volume.datatypeCode;
  if (RGB_DATATYPES.has(datatypeCode)) return false;
  if (volume.v1) return false;
  return true;
}

export function isIntegerVolume(volume) {
  if (!volume || typeof volume !== 'object') return false;
  const datatypeCode = volume.hdr?.datatypeCode ?? volume.datatypeCode;
  if (!INTEGER_DATATYPES.has(datatypeCode)) return false;
  const slope = volume.hdr?.scl_slope;
  const intercept = volume.hdr?.scl_inter;
  const unitSlope = !isFiniteNumber(slope) || slope === 0 || slope === 1;
  const zeroIntercept = !isFiniteNumber(intercept) || intercept === 0;
  return unitSlope && zeroIntercept;
}

export function minMaxToWindowLevel(min, max) {
  const width = max - min;
  const level = (min + max) / 2;
  return { width, level };
}

export function windowLevelToMinMax(width, level) {
  const half = width / 2;
  return { min: level - half, max: level + half };
}

export function clampWindow(min, max, span = 1) {
  if (!isFiniteNumber(min) || !isFiniteNumber(max)) return null;
  const safeSpan = isFiniteNumber(span) && span > 0 ? span : Math.max(Math.abs(max - min), 1);
  const minGap = Math.max(safeSpan * 1e-6, Number.MIN_VALUE);
  if (max < min + minGap) {
    return { min, max: min + minGap };
  }
  return { min, max };
}

/**
 * Compute an outlier-safe slider track domain [low, high].
 * Uses the global range when it is within 4x the robust range; otherwise keeps the
 * interactive slider on the padded robust range so extreme outliers (including an
 * outlier-spanning initial header window) do not flatten the slider. Pass
 * `includeCurrent: true` when expanding for an explicitly typed out-of-domain window.
 */
export function computeSliderDomain({ min, max, robustMin, robustMax, fullMin, fullMax, includeCurrent = false } = {}) {
  const fMin = firstFinite(fullMin, robustMin, min, 0);
  const fMax = firstFinite(fullMax, robustMax, max, fMin + 1);
  const rMin = firstFinite(robustMin, fMin);
  const rMax = firstFinite(robustMax, fMax);
  const cMin = firstFinite(min, rMin, fMin);
  const cMax = firstFinite(max, rMax, fMax);

  const fullSpan = fMax - fMin;
  const robustSpan = rMax - rMin;

  if (fullSpan <= 0 && robustSpan <= 0 && cMax <= cMin) {
    const base = isFiniteNumber(cMin) ? cMin : 0;
    return { low: base, high: base + 1, span: 1, constant: true };
  }

  let low = fMin;
  let high = fMax;
  const outlierDominated = robustSpan > 0 && fullSpan > 4 * robustSpan;
  if (outlierDominated) {
    const pad = robustSpan * 0.5;
    low = Math.max(fMin, rMin - pad);
    high = Math.min(fMax, rMax + pad);
  } else if (fullSpan <= 0 && robustSpan > 0) {
    low = rMin;
    high = rMax;
  }

  // Always include current bounds when non-outlier or when explicitly requested (e.g. typed input).
  if (includeCurrent || !outlierDominated) {
    if (isFiniteNumber(cMin) && cMin < low) low = cMin;
    if (isFiniteNumber(cMax) && cMax > high) high = cMax;
  }

  if (high <= low) {
    const base = isFiniteNumber(low) ? low : 0;
    return { low: base, high: base + 1, span: 1, constant: false };
  }
  return { low, high, span: high - low, constant: false };
}

/** Format an intensity value with scale-adaptive precision across QSM, FA, MRI, CT, and uint16 ranges. */
export function formatIntensity(value, span = 1, { integer = false } = {}) {
  if (!isFiniteNumber(value)) return '';
  const safeSpan = isFiniteNumber(span) && span > 0 ? span : Math.max(Math.abs(value), 1);
  if (Math.abs(value) < safeSpan * 1e-12) return '0';
  if (integer && Math.abs(value - Math.round(value)) < 1e-6) {
    return String(Math.round(value));
  }
  if ((Math.abs(value) >= 1e6 || safeSpan < 1e-4) && value !== 0) {
    return value.toExponential(3).replace(/(\.\d*?[1-9])0+e/, '$1e').replace(/\.0+e/, 'e');
  }
  const decimals = clamp(Math.ceil(-Math.log10(safeSpan)) + 3, 0, 6);
  const fixed = value.toFixed(decimals);
  const formatted = decimals > 0 ? fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '') : fixed;
  return formatted === '-0' ? '0' : formatted;
}

/** Choose a clean 1/2/5 x 10^n step quantum for keyboard nudges inside number inputs. */
export function intensityStep(span = 1, { integer = false } = {}) {
  const safeSpan = isFiniteNumber(span) && span > 0 ? span : 1;
  const raw = safeSpan / 200;
  const power = Math.pow(10, Math.floor(Math.log10(raw)));
  const scaled = raw / power;
  const nice = scaled < 1.5 ? 1 : scaled < 3.5 ? 2 : scaled < 7.5 ? 5 : 10;
  const step = nice * power;
  return integer ? Math.max(1, Math.round(step)) : step;
}

function activeFrameSlice(volume) {
  const img = volume?.img;
  if (!img || typeof img.length !== 'number' || img.length === 0) return { frame: 0, slice: null };
  const dims = volume.dims ?? volume.hdr?.dims;
  const hasDims = Array.isArray(dims) || ArrayBuffer.isView(dims);
  let nVox3D = isFiniteNumber(volume.nVox3D) && volume.nVox3D >= 1 ? Math.trunc(volume.nVox3D) : 0;
  if (!nVox3D && hasDims) {
    const nx = isFiniteNumber(dims[1]) && dims[1] >= 1 ? Math.trunc(dims[1]) : 0;
    const ny = isFiniteNumber(dims[2]) && dims[2] >= 1 ? Math.trunc(dims[2]) : 0;
    const nz = isFiniteNumber(dims[3]) && dims[3] >= 1 ? Math.trunc(dims[3]) : 0;
    if (nx > 0 && ny > 0 && nz > 0) nVox3D = nx * ny * nz;
  }
  const rawFrame = isFiniteNumber(volume.frame4D) ? Math.trunc(volume.frame4D) : 0;
  if (nVox3D > 0 && nVox3D <= img.length) {
    const loadedFrames = Math.max(1, Math.floor(img.length / nVox3D));
    const nFrames = isFiniteNumber(volume.nFrame4D) && volume.nFrame4D >= 1
      ? Math.min(loadedFrames, Math.trunc(volume.nFrame4D))
      : loadedFrames;
    const frame = clamp(rawFrame, 0, nFrames - 1);
    if ((nFrames <= 1 && nVox3D === img.length) || typeof img.subarray !== 'function') {
      return { frame, slice: img };
    }
    const start = frame * nVox3D;
    const end = Math.min(img.length, start + nVox3D);
    return { frame, slice: img.subarray(start, end) };
  }

  const headerFrames = isFiniteNumber(volume.nFrame4D) && volume.nFrame4D >= 1
    ? Math.trunc(volume.nFrame4D)
    : (hasDims ? Math.max(1, Math.trunc(dims[4] || 1)) : 1);
  const frame = clamp(rawFrame, 0, headerFrames - 1);
  if (headerFrames <= 1 || typeof img.subarray !== 'function') {
    return { frame, slice: img };
  }
  const voxelsPerFrame = Math.floor(img.length / headerFrames);
  if (voxelsPerFrame <= 0) return { frame, slice: img };
  const start = frame * voxelsPerFrame;
  const end = Math.min(img.length, start + voxelsPerFrame);
  return { frame, slice: img.subarray(start, end) };
}

function calibrateOrderStats(volume, stats) {
  if (!stats || !stats.finiteCount) return null;
  const slopeRaw = volume.hdr?.scl_slope;
  const slope = isFiniteNumber(slopeRaw) && slopeRaw !== 0 ? slopeRaw : 1;
  const interceptRaw = volume.hdr?.scl_inter;
  const intercept = isFiniteNumber(interceptRaw) ? interceptRaw : 0;

  if (stats.constant) {
    const cal = stats.min * slope + intercept;
    return { robustMin: cal, robustMax: cal, fullMin: cal, fullMax: cal, constant: true };
  }

  const rA = stats.low * slope + intercept;
  const rB = stats.high * slope + intercept;
  const fA = stats.min * slope + intercept;
  const fB = stats.max * slope + intercept;
  return {
    robustMin: Math.min(rA, rB),
    robustMax: Math.max(rA, rB),
    fullMin: Math.min(fA, fB),
    fullMax: Math.max(fA, fB),
    constant: false,
  };
}

/**
 * Compute calibrated 2nd-98th percentile voxel statistics for the active frame in a
 * single pass using deterministic reservoir order statistics.
 */
function sampleVolumeStats(volume, slice) {
  if (!slice || slice.length === 0) return null;
  return calibrateOrderStats(volume, sampleOrderStats(slice, { lowPct: 0.02, highPct: 0.98 }));
}

function normalizePanels(source) {
  if (Array.isArray(source)) {
    return source.map((entry, idx) => ({
      id: entry.id || `panel-${idx}`,
      label: entry.label || entry.id || `Viewer ${idx + 1}`,
      getViewer: typeof entry.nv === 'function' ? entry.nv : () => entry.nv,
    }));
  }
  const getViewer = typeof source === 'function' ? source : () => source;
  return [{ id: 'main', label: '', getViewer }];
}

function defaultVolumeName(volume, index) {
  const name = typeof volume.name === 'string' && volume.name.trim() ? volume.name.trim() : null;
  if (name) return name;
  return index === 0 ? 'Base image' : `Overlay ${index}`;
}

/**
 * Create a unified ContrastAdapter for NiiVue 1.0, NiiVue 0.x, lazy getters,
 * or named multi-panel viewer arrays (`[{ id, label, nv }, ...]`).
 */
export function createNiivueContrastAdapter(source, options = {}) {
  if (isContrastAdapter(source)) return source;

  const panels = normalizePanels(source);
  const filter = options.filter || isAdjustableVolume;
  const initialWindows = new WeakMap();
  const volumeIds = new WeakMap();
  let sampledStatsCache = new WeakMap();
  let inflightStats = new WeakMap();
  const activeSampleControllers = new Set();
  let cacheEpoch = 0;
  const lastFrames = new WeakMap();
  const pendingWrites = new WeakMap();
  let nextVolumeId = 1;
  const listeners = new Set();
  const panelBindings = new Map();
  let scheduled = false;
  let pendingHint;

  function recordVolumeFrames(nv) {
    if (!Array.isArray(nv?.volumes)) return false;
    let changed = false;
    for (const vol of nv.volumes) {
      if (!vol || typeof vol !== 'object') continue;
      const nextFrame = isFiniteNumber(vol.frame4D) ? Math.trunc(vol.frame4D) : 0;
      if (lastFrames.has(vol) && lastFrames.get(vol) !== nextFrame) {
        changed = true;
      }
      lastFrames.set(vol, nextFrame);
    }
    return changed;
  }

  function schedule(hint) {
    if (hint) {
      pendingHint = { ...pendingHint, ...hint };
    }
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const nextHint = pendingHint;
      pendingHint = undefined;
      if (!listeners.size) return;
      emit(nextHint);
    });
  }

  function disposePanelBinding(panel) {
    const binding = panelBindings.get(panel);
    if (!binding) return;
    panelBindings.delete(panel);
    for (const cleanup of binding.cleanups.splice(0)) {
      cleanup();
    }
  }

  function bindCanvasFocus(panel, nv, binding) {
    if (panels.length <= 1) return;
    const canvas = nv?.canvas || nv?.gl?.canvas;
    if (!canvas || binding.canvases.has(canvas) || typeof canvas.addEventListener !== 'function') return;
    binding.canvases.add(canvas);
    const onPointerDown = () => {
      const current = panelEntries().find((entry) => entry.panel.id === panel.id);
      const first = current?.adjustable[0];
      if (!first) return;
      schedule({ activeTargetId: `${panel.id}:${stableVolumeId(first.volume)}` });
    };
    canvas.addEventListener('pointerdown', onPointerDown, { passive: true });
    binding.cleanups.push(() => canvas.removeEventListener('pointerdown', onPointerDown));
  }

  function syncPanelBindings() {
    if (!listeners.size) return;
    for (const panel of panels) {
      const nv = panel.getViewer();
      const existing = panelBindings.get(panel);
      if (existing && existing.nv === nv) {
        if (nv) bindCanvasFocus(panel, nv, existing);
        continue;
      }
      if (existing) {
        disposePanelBinding(panel);
      }
      if (!nv) continue;

      const binding = { nv, cleanups: [], canvases: new WeakSet() };
      panelBindings.set(panel, binding);
      bindCanvasFocus(panel, nv, binding);
      recordVolumeFrames(nv);

      if (isNiivue1(nv)) {
        const ctx = nv.createExtensionContext();
        for (const eventName of ['volumeLoaded', 'volumeRemoved', 'volumeOrderChanged']) {
          ctx.on(eventName, () => {
            recordVolumeFrames(nv);
            schedule();
          });
        }
        ctx.on('volumeUpdated', (event) => {
          const changes = event?.detail?.changes;
          const frameMutated = recordVolumeFrames(nv);
          const frameChanged = Boolean(changes && 'frame4D' in changes) || frameMutated;
          schedule(frameChanged ? { recalculateDomain: true } : undefined);
        });
        ctx.on('frameChange', () => {
          recordVolumeFrames(nv);
          schedule({ recalculateDomain: true });
        });
        ctx.on('viewAttached', () => {
          bindCanvasFocus(panel, nv, binding);
          schedule();
        });
        binding.cleanups.push(() => {
          try {
            ctx.dispose();
          } catch {
            // Best-effort cleanup if viewer is already destroyed.
          }
        });
      } else {
        // NiiVue 0.x: chain callbacks and wrap volume mutations once per adapter, restoring when the last subscriber leaves.
        for (const [hook, hint] of [
          ['onImageLoaded', undefined],
          ['onIntensityChange', undefined],
          ['onFrameChange', { recalculateDomain: true }],
        ]) {
          const prev = nv[hook];
          const wrapped = (...args) => {
            const result = typeof prev === 'function' ? prev.apply(nv, args) : undefined;
            schedule(hint);
            return result;
          };
          nv[hook] = wrapped;
          binding.cleanups.push(() => {
            if (nv[hook] === wrapped) nv[hook] = prev;
          });
        }
        for (const method of ['addVolume', 'addVolumeFromUrl', 'loadVolumes', 'loadFromArrayBuffer', 'loadFromFile', 'removeVolume', 'removeVolumeByIndex', 'removeVolumeByUrl']) {
          if (typeof nv[method] !== 'function') continue;
          const prev = nv[method];
          const wrapped = function wrappedMutation(...args) {
            const result = prev.apply(this, args);
            if (result && typeof result.then === 'function') {
              result.then(() => schedule(), () => schedule());
            } else {
              schedule();
            }
            return result;
          };
          nv[method] = wrapped;
          binding.cleanups.push(() => {
            if (nv[method] === wrapped) nv[method] = prev;
          });
        }
      }
    }
  }

  // Key strictly by object identity so duplicate filenames or reloaded same-name
  // volumes never collide or retain a stale slider domain.
  function stableVolumeId(volume) {
    if (!volumeIds.has(volume)) {
      volumeIds.set(volume, `v${nextVolumeId++}`);
    }
    return volumeIds.get(volume);
  }

  function cachedStats(volume, { compute = true } = {}) {
    const { frame, slice } = activeFrameSlice(volume);
    if (!slice) return null;
    let byFrame = sampledStatsCache.get(volume);
    if (byFrame?.has(frame)) {
      return byFrame.get(frame);
    }
    if (!compute) return null;
    if (!byFrame) {
      byFrame = new Map();
      sampledStatsCache.set(volume, byFrame);
    }
    const stats = sampleVolumeStats(volume, slice);
    byFrame.set(frame, stats);
    return stats;
  }

  function readVolumeMetrics(volume, { sample = true } = {}) {
    const stats = cachedStats(volume, { compute: sample });
    const min = firstFinite(volume.calMin, volume.cal_min, stats?.robustMin, volume.robustMin, volume.robust_min, stats?.fullMin, volume.globalMin, volume.global_min, 0);
    const max = firstFinite(volume.calMax, volume.cal_max, stats?.robustMax, volume.robustMax, volume.robust_max, stats?.fullMax, volume.globalMax, volume.global_max, min + 1);
    const fullMin = firstFinite(stats?.fullMin, volume.globalMin, volume.global_min, min);
    const fullMax = firstFinite(stats?.fullMax, volume.globalMax, volume.global_max, max);
    const robustMin = firstFinite(stats?.robustMin, volume.robustMin, volume.robust_min, fullMin);
    const robustMax = firstFinite(stats?.robustMax, volume.robustMax, volume.robust_max, fullMax);
    const constant = Boolean(stats?.constant) || (fullMax <= fullMin && robustMax <= robustMin && max <= min);
    return {
      min,
      max,
      robustMin,
      robustMax,
      fullMin,
      fullMax,
      integer: isIntegerVolume(volume),
      signed: Boolean(volume.colormapNegative),
      constant,
    };
  }

  function initialWindowFor(volume, min, max) {
    if (!initialWindows.has(volume)) {
      const minNeg = firstFinite(volume.calMinNeg, volume.cal_minNeg);
      const maxNeg = firstFinite(volume.calMaxNeg, volume.cal_maxNeg);
      const hasMinNeg = minNeg !== null;
      const hasMaxNeg = maxNeg !== null;
      const span = Math.max(Math.abs(max - min), 1);
      const tol = span * 1e-4;
      const symmetricInitial = (!hasMinNeg && !hasMaxNeg)
        || (hasMinNeg && hasMaxNeg
          && Math.abs(Math.min(minNeg, maxNeg) + max) <= tol
          && Math.abs(Math.max(minNeg, maxNeg) + min) <= tol);
      initialWindows.set(volume, { min, max, hasMinNeg, hasMaxNeg, minNeg, maxNeg, symmetricInitial });
    }
    return initialWindows.get(volume);
  }

  function panelEntries() {
    const entries = [];
    for (const panel of panels) {
      const nv = panel.getViewer();
      const volumes = Array.isArray(nv?.volumes) ? nv.volumes : [];
      const adjustable = [];
      for (let index = 0; index < volumes.length; index++) {
        const volume = volumes[index];
        if (!filter(volume, index, nv)) continue;
        adjustable.push({ volume, index });
      }
      entries.push({ panel, nv, adjustable });
    }
    return entries;
  }

  function buildLabel(panel, volume, index, adjustableCount) {
    if (typeof options.label === 'function') {
      return options.label(volume, index, panel);
    }
    const volName = defaultVolumeName(volume, index);
    if (!panel.label) return volName;
    return adjustableCount <= 1 ? panel.label : `${panel.label} · ${volName}`;
  }

  function findTarget(targetId) {
    for (const { panel, nv, adjustable } of panelEntries()) {
      for (const { volume, index } of adjustable) {
        const id = `${panel.id}:${stableVolumeId(volume)}`;
        if (id === targetId) {
          return { panel, nv, volume, index, id };
        }
      }
    }
    return null;
  }

  function linkedPanelsFor(panelId) {
    if (!Array.isArray(options.groups)) return [];
    const matched = options.groups.find((group) => Array.isArray(group) && group.includes(panelId));
    return matched ? matched.filter((id) => id !== panelId) : [];
  }

  function applyWindowToVolume(nv, volume, req) {
    if (isNiivue1(nv)) {
      let state = pendingWrites.get(nv);
      if (!state) {
        state = { queued: new Map(), flushing: false };
        pendingWrites.set(nv, state);
      }
      state.queued.set(volume, req);
      if (state.flushing) return state.promise;
      state.flushing = true;
      state.promise = (async () => {
        try {
          while (state.queued.size > 0) {
            const batch = [...state.queued.entries()];
            state.queued.clear();
            for (const [targetVolume, next] of batch) {
              const liveIndex = Array.isArray(nv.volumes) ? nv.volumes.indexOf(targetVolume) : -1;
              if (liveIndex < 0) continue;
              const update = { calMin: next.min, calMax: next.max };
              if (next.writeMinNeg) update.calMinNeg = next.minNeg;
              if (next.writeMaxNeg) update.calMaxNeg = next.maxNeg;
              await nv.setVolume(liveIndex, update);
            }
          }
        } finally {
          state.flushing = false;
        }
      })();
      return state.promise;
    }

    // NiiVue 0.x path
    volume.cal_min = req.min;
    volume.cal_max = req.max;
    if (req.writeMinNeg) volume.cal_minNeg = req.minNeg;
    if (req.writeMaxNeg) volume.cal_maxNeg = req.maxNeg;
    nv.updateGLVolume?.();
    nv.drawScene?.();
    schedule();
    return undefined;
  }

  function buildWriteRequest(volume, min, max, { restoreInitialNeg = false } = {}) {
    const initial = initialWindowFor(volume, min, max);
    if (restoreInitialNeg) {
      if (initial.hasMinNeg || initial.hasMaxNeg || volume.colormapNegative) {
        return {
          min,
          max,
          writeMinNeg: true,
          writeMaxNeg: true,
          minNeg: initial.hasMinNeg ? initial.minNeg : NaN,
          maxNeg: initial.hasMaxNeg ? initial.maxNeg : NaN,
        };
      }
      return { min, max, writeMinNeg: false, writeMaxNeg: false };
    }
    const mirrorNegative = Boolean(volume.colormapNegative) && min >= 0 && max > 0 && initial.symmetricInitial;
    if (mirrorNegative) {
      return { min, max, writeMinNeg: true, writeMaxNeg: true, minNeg: -max, maxNeg: -min };
    }
    return { min, max, writeMinNeg: false, writeMaxNeg: false };
  }

  function emit(hint) {
    for (const listener of [...listeners]) {
      try {
        listener(hint);
      } catch {
        // Keep other listeners running if one throws.
      }
    }
  }

  function buildTargetSnapshot(panel, volume, index, adjustableCount, { sample = true } = {}) {
    const metrics = readVolumeMetrics(volume, { sample });
    const initial = initialWindowFor(volume, metrics.min, metrics.max);
    return {
      id: `${panel.id}:${stableVolumeId(volume)}`,
      panelId: panel.id,
      label: buildLabel(panel, volume, index, adjustableCount),
      min: metrics.min,
      max: metrics.max,
      initialMin: initial.min,
      initialMax: initial.max,
      robustMin: metrics.robustMin,
      robustMax: metrics.robustMax,
      fullMin: metrics.fullMin,
      fullMax: metrics.fullMax,
      integer: metrics.integer,
      signed: metrics.signed,
      constant: metrics.constant,
    };
  }

  function computeAutoFromMetrics(found, metrics) {
    if (metrics.constant) return null;
    const initial = initialWindowFor(found.volume, metrics.min, metrics.max);
    if (metrics.signed && initial.min >= 0) {
      const peak = Math.max(Math.abs(metrics.robustMin), Math.abs(metrics.robustMax));
      if (peak > 0) return { min: peak / 10, max: peak };
    }
    if (metrics.robustMax > metrics.robustMin) {
      return { min: metrics.robustMin, max: metrics.robustMax };
    }
    if (metrics.fullMax > metrics.fullMin) {
      return { min: metrics.fullMin, max: metrics.fullMax };
    }
    return null;
  }

  function clearStatsCache() {
    cacheEpoch++;
    sampledStatsCache = new WeakMap();
    inflightStats = new WeakMap();
    for (const controller of [...activeSampleControllers]) {
      controller.abort();
    }
    activeSampleControllers.clear();
  }

  async function ensureTargetStats(targetId, { signal, budgetMs } = {}) {
    if (signal?.aborted) return null;
    const found = findTarget(targetId);
    if (!found) return null;
    const { volume } = found;
    const { frame, slice } = activeFrameSlice(volume);
    if (!slice) {
      const current = panelEntries().find((entry) => entry.panel.id === found.panel.id);
      return buildTargetSnapshot(found.panel, volume, found.index, current?.adjustable.length ?? 1, { sample: false });
    }
    const cachedByFrame = sampledStatsCache.get(volume);
    if (cachedByFrame?.has(frame)) {
      const current = panelEntries().find((entry) => entry.panel.id === found.panel.id);
      return buildTargetSnapshot(found.panel, volume, found.index, current?.adjustable.length ?? 1, { sample: false });
    }

    let byFrame = inflightStats.get(volume);
    if (!byFrame) {
      byFrame = new Map();
      inflightStats.set(volume, byFrame);
    }
    let entry = byFrame.get(frame);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      activeSampleControllers.add(controller);
      const epoch = cacheEpoch;
      const promise = sampleOrderStatsAsync(slice, {
        lowPct: 0.02,
        highPct: 0.98,
        budgetMs,
        signal: controller.signal,
      }).then((raw) => {
        activeSampleControllers.delete(controller);
        if (byFrame.get(frame) === entry) byFrame.delete(frame);
        if (!raw || epoch !== cacheEpoch || controller.signal.aborted) return false;
        let cacheMap = sampledStatsCache.get(volume);
        if (!cacheMap) {
          cacheMap = new Map();
          sampledStatsCache.set(volume, cacheMap);
        }
        cacheMap.set(frame, calibrateOrderStats(volume, raw));
        return true;
      }, () => {
        activeSampleControllers.delete(controller);
        if (byFrame.get(frame) === entry) byFrame.delete(frame);
        return false;
      });
      entry = { controller, waiters: 0, promise };
      byFrame.set(frame, entry);
    }

    entry.waiters++;
    let decremented = false;
    const releaseWaiter = () => {
      if (decremented) return;
      decremented = true;
      entry.waiters--;
      if (entry.waiters <= 0) {
        if (byFrame.get(frame) === entry) byFrame.delete(frame);
        activeSampleControllers.delete(entry.controller);
        entry.controller.abort();
      }
    };
    const onAbort = () => releaseWaiter();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const ok = await entry.promise;
      if (!ok || signal?.aborted) return null;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (!decremented) {
        decremented = true;
        entry.waiters--;
      }
    }

    const live = findTarget(targetId);
    if (!live || live.volume !== volume) return null;
    if (activeFrameSlice(live.volume).frame !== frame) return null;
    const current = panelEntries().find((item) => item.panel.id === live.panel.id);
    return buildTargetSnapshot(live.panel, live.volume, live.index, current?.adjustable.length ?? 1, { sample: false });
  }

  const adapter = {
    hasCustomAutoRange: typeof options.autoRange === 'function',

    getTargets({ sample = true } = {}) {
      syncPanelBindings();
      const targets = [];
      for (const { panel, adjustable } of panelEntries()) {
        for (const { volume, index } of adjustable) {
          targets.push(buildTargetSnapshot(panel, volume, index, adjustable.length, { sample }));
        }
      }
      return targets;
    },

    ensureTargetStats,

    autoRange(targetId) {
      const found = findTarget(targetId);
      if (!found) return null;
      if (typeof options.autoRange === 'function') {
        const custom = options.autoRange(found.volume, found.index, found.nv);
        if (Array.isArray(custom) && isFiniteNumber(custom[0]) && isFiniteNumber(custom[1]) && custom[1] > custom[0]) {
          return { min: custom[0], max: custom[1] };
        }
      }
      const { frame, slice } = activeFrameSlice(found.volume);
      const cached = sampledStatsCache.get(found.volume)?.has(frame);
      const inflightEntry = inflightStats.get(found.volume)?.get(frame);
      const inflight = Boolean(inflightEntry && !inflightEntry.controller.signal.aborted);
      if (!cached && (inflight || (slice && slice.length > ASYNC_SAMPLE_THRESHOLD))) {
        return ensureTargetStats(targetId).then((refined) => {
          if (!refined) return null;
          const live = findTarget(targetId);
          if (!live || live.volume !== found.volume) return null;
          if (activeFrameSlice(live.volume).frame !== frame) return null;
          return computeAutoFromMetrics(live, readVolumeMetrics(live.volume, { sample: false }));
        });
      }
      const metrics = readVolumeMetrics(found.volume, { sample: true });
      return computeAutoFromMetrics(found, metrics);
    },

    async setWindow(targetId, { min, max }) {
      if (!isFiniteNumber(min) || !isFiniteNumber(max)) return;
      const found = findTarget(targetId);
      if (!found) return;
      // Preserve exact caller bounds whenever max > min so an untouched endpoint
      // is never shifted by a wider outlier span.
      let nextMin = min;
      let nextMax = max;
      if (nextMax <= nextMin) {
        const metrics = readVolumeMetrics(found.volume, { sample: false });
        const robustSpan = metrics.robustMax - metrics.robustMin;
        const clamped = clampWindow(nextMin, nextMax, robustSpan > 0 ? robustSpan : metrics.fullMax - metrics.fullMin);
        if (!clamped) return;
        nextMin = clamped.min;
        nextMax = clamped.max;
      }
      const req = buildWriteRequest(found.volume, nextMin, nextMax);
      const promises = [applyWindowToVolume(found.nv, found.volume, req)];
      for (const linkedPanelId of linkedPanelsFor(found.panel.id)) {
        const peer = panelEntries().find((entry) => entry.panel.id === linkedPanelId);
        const peerVol = peer?.adjustable[0]?.volume;
        if (peer?.nv && peerVol) {
          const peerReq = buildWriteRequest(peerVol, nextMin, nextMax);
          promises.push(applyWindowToVolume(peer.nv, peerVol, peerReq));
        }
      }
      await Promise.all(promises);
    },

    async reset(targetId) {
      const found = findTarget(targetId);
      if (!found) return null;
      const metrics = readVolumeMetrics(found.volume, { sample: false });
      const initial = initialWindowFor(found.volume, metrics.min, metrics.max);
      const req = buildWriteRequest(found.volume, initial.min, initial.max, { restoreInitialNeg: true });
      const promises = [applyWindowToVolume(found.nv, found.volume, req)];
      for (const linkedPanelId of linkedPanelsFor(found.panel.id)) {
        const peer = panelEntries().find((entry) => entry.panel.id === linkedPanelId);
        const peerVol = peer?.adjustable[0]?.volume;
        if (peer?.nv && peerVol) {
          const peerMetrics = readVolumeMetrics(peerVol, { sample: false });
          const peerInitial = initialWindowFor(peerVol, peerMetrics.min, peerMetrics.max);
          const peerReq = buildWriteRequest(peerVol, peerInitial.min, peerInitial.max, { restoreInitialNeg: true });
          promises.push(applyWindowToVolume(peer.nv, peerVol, peerReq));
        }
      }
      await Promise.all(promises);
      return { min: initial.min, max: initial.max };
    },

    notify(hint) {
      if (hint?.recalculateDomain) {
        clearStatsCache();
      }
      syncPanelBindings();
      emit(hint);
    },

    subscribe(listener) {
      listeners.add(listener);
      syncPanelBindings();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          for (const panel of [...panelBindings.keys()]) {
            disposePanelBinding(panel);
          }
          for (const controller of [...activeSampleControllers]) {
            controller.abort();
          }
          activeSampleControllers.clear();
        }
      };
    },
  };

  return adapter;
}
