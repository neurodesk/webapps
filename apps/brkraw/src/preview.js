// Pure preview coordinator for BrkRaw: guards scan size/convertibility, clears stale
// viewer state immediately on scan/orientation changes, coalesces rapid switches, and
// discards out-of-order worker results via a monotonic generation token.

/** Safety cap for automatic preview upload to WebGL (128 MiB decoded volume). */
export const MAX_PREVIEW_BYTES = 128 * 1024 * 1024;

/** Safety voxel cap for automatic preview (50 million voxels). */
export const MAX_PREVIEW_VOXELS = 50_000_000;

export function canPreviewReco(
  reco,
  { maxBytes = MAX_PREVIEW_BYTES, maxVoxels = MAX_PREVIEW_VOXELS } = {},
) {
  if (!reco) {
    return { ok: false, reason: "Select a convertible scan to preview." };
  }
  if (!reco.convertible) {
    return { ok: false, reason: reco.error || "Selected scan cannot be previewed." };
  }
  if (Number.isFinite(reco.estimatedBytes) && reco.estimatedBytes > maxBytes) {
    return {
      ok: false,
      reason: "Scan exceeds automatic preview size; click Convert to NIfTI.",
    };
  }
  if (Number.isFinite(reco.totalVoxels) && reco.totalVoxels > maxVoxels) {
    return {
      ok: false,
      reason: "Scan exceeds automatic preview voxel limit; click Convert to NIfTI.",
    };
  }
  return { ok: true, reason: null };
}

export function createPreviewController({
  convertForPreview,
  showFile,
  clearViewer,
  onWarning = () => {},
  maxBytes = MAX_PREVIEW_BYTES,
  maxVoxels = MAX_PREVIEW_VOXELS,
}) {
  let generation = 0;
  let inFlight = false;
  let pending = null;

  function dropPending() {
    if (!pending) return;
    const dropped = pending;
    pending = null;
    dropped.resolve({ status: "stale" });
  }

  /**
   * Drop any pending preview and invalidate in-flight results without clearing
   * the canvas (used when Convert to NIfTI starts on an already-previewed scan).
   */
  function cancelPending() {
    generation += 1;
    dropPending();
  }

  /**
   * Invalidate any in-flight or pending preview and immediately clear the viewer
   * so no stale scan remains displayed.
   */
  function invalidate(emptyMessage) {
    generation += 1;
    dropPending();
    return Promise.resolve(clearViewer(emptyMessage));
  }

  async function drain(initialReq) {
    inFlight = true;
    let current = initialReq;
    try {
      while (current) {
        const { token, params, resolve, reject } = current;
        current = null;
        if (token !== generation) {
          resolve({ status: "stale" });
        } else {
          try {
            const file = await convertForPreview(params, {
              isStale: () => token !== generation,
            });
            if (token !== generation || !file) {
              resolve({ status: "stale" });
            } else {
              await showFile(file, { isStale: () => token !== generation });
              resolve(token === generation ? { status: "shown", file } : { status: "stale" });
            }
          } catch (error) {
            if (error?.name === "AbortError") {
              if (params.propagateAbort && token === generation) {
                reject(error);
              } else {
                resolve({ status: "stale" });
              }
            } else if (token !== generation) {
              resolve({ status: "stale" });
            } else {
              onWarning(error);
              await clearViewer("Preview unavailable. Click Convert to NIfTI.");
              resolve({ status: "error", error });
            }
          }
        }
        if (pending) {
          current = pending;
          pending = null;
        }
      }
    } finally {
      inFlight = false;
    }
  }

  function request(params) {
    generation += 1;
    const token = generation;
    dropPending();

    const check = canPreviewReco(params?.reco, { maxBytes, maxVoxels });
    if (!check.ok) {
      return Promise.resolve(clearViewer(check.reason)).then(() => ({
        status: "skipped",
        reason: check.reason,
      }));
    }

    const loadingMessage = params.loadingMessage ?? `Previewing scan ${params.reco.scanId}…`;
    void clearViewer(loadingMessage);

    return new Promise((resolve, reject) => {
      const req = { token, params, resolve, reject };
      if (inFlight) {
        pending = req;
      } else {
        void drain(req);
      }
    });
  }

  return {
    request,
    invalidate,
    cancelPending,
    get generation() {
      return generation;
    },
  };
}
