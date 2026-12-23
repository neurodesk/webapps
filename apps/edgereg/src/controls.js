/**
 * Pure UI-state and crosshair-sync helpers for EdgeReg (DOM-independent so
 * unit tests run directly under Node without a browser).
 */

/**
 * Compute disabled states for the registration controls so `#robustFov` matches
 * `#runButton` readiness and cannot be toggled before both images are loaded.
 */
export function registrationControlState({ busy, viewersReady, pairReady }) {
  const unavailable = Boolean(busy) || !viewersReady;
  const cannotRun = unavailable || !pairReady;
  return {
    pairDisabled: unavailable,
    robustFovDisabled: cannotRun,
    runDisabled: cannotRun,
  };
}

/**
 * Handle a `#robustFov` toggle without auto-launching registration.
 * Only clears stale output when a previous registration result exists.
 */
export function handleRobustFovChange({ hasOutput, invalidate }) {
  if (!hasOutput) return false;
  invalidate();
  return true;
}

/**
 * Refresh the fixed/resliced crosshair readout after loading a resliced output.
 * NiiVue's `loadVolumes` does not emit `locationChange`, so aligning the resliced
 * crosshair to the fixed viewer's world position populates both intensities.
 */
export function syncReslicedReadout(viewers) {
  const fixed = viewers?.fixed;
  const resliced = viewers?.resliced;
  if (!resliced) return false;
  if (
    fixed?.volumes?.length
    && typeof fixed.getCrosshairPos === "function"
    && typeof resliced.setCrosshairPos === "function"
  ) {
    const pos = fixed.getCrosshairPos();
    if (Array.isArray(pos) && pos.length === 3 && pos.every(Number.isFinite)) {
      fixed.createOnLocationChange?.();
      resliced.setCrosshairPos(pos);
      return true;
    }
  }
  if (typeof resliced.createOnLocationChange === "function") {
    resliced.createOnLocationChange();
    return true;
  }
  return false;
}
