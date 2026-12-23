/**
 * Async WebGPU adapter probe and yoked crosshair refresh helpers for FireANTs
 * (DOM-independent so unit tests run directly under Node).
 */

export const WEBGPU_UNAVAILABLE_REASON = "WebGPU unavailable: no compatible GPU adapter found.";

/**
 * Probe for a compatible WebGPU adapter rather than checking only `navigator.gpu`.
 * Browsers such as headless Chromium expose `navigator.gpu` even when
 * `requestAdapter()` resolves to `null` or throws.
 */
export async function detectWebGpuAdapter(gpu = globalThis.navigator?.gpu) {
  if (!gpu || typeof gpu.requestAdapter !== "function") return null;
  try {
    return (await gpu.requestAdapter({ powerPreference: "high-performance" })) ?? null;
  } catch {
    return null;
  }
}

/**
 * Reject explicit WebGPU requests when adapter probing determined WebGPU is
 * unavailable, before mutating UI controls or starting a registration run.
 */
export function assertBackendAvailable(backend, webGpuAvailable) {
  if (backend === "webgpu" && !webGpuAvailable) {
    throw new Error(WEBGPU_UNAVAILABLE_REASON);
  }
  return backend;
}

/**
 * Refresh the yoked fixed/resliced intensity readout after loading a resliced output.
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
