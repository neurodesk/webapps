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

function makeAbortError(reason) {
  if (reason && reason.name === "AbortError") return reason;
  return new DOMException(typeof reason === "string" ? reason : "Aborted", "AbortError");
}

function createLinkedAbort(externalSignal) {
  const controller = new AbortController();
  if (!externalSignal) {
    return { controller, cleanup: () => {} };
  }
  const onExternalAbort = () => {
    controller.abort(makeAbortError(externalSignal.reason));
  };
  if (externalSignal.aborted) {
    onExternalAbort();
    return { controller, cleanup: () => {} };
  }
  externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  return {
    controller,
    cleanup: () => externalSignal.removeEventListener("abort", onExternalAbort),
  };
}

function raceWithAbort(promise, signal) {
  const settled = Promise.resolve(promise);
  if (signal.aborted) {
    settled.catch(() => {});
    return Promise.reject(makeAbortError(signal.reason));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(makeAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    settled.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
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
  let activeToken = 0;
  let pending = null;
  let activeAbort = null;

  function dropPending() {
    if (!pending) return;
    const dropped = pending;
    pending = null;
    dropped.resolve({ status: "stale" });
  }

  function abortActive() {
    if (!activeAbort) return;
    const ac = activeAbort;
    activeAbort = null;
    ac.abort(new DOMException("Aborted", "AbortError"));
  }

  /**
   * Drop any pending preview and abort/invalidate in-flight results without clearing
   * the canvas (used when Convert to NIfTI starts on an already-previewed scan).
   */
  function cancelPending() {
    generation += 1;
    dropPending();
    abortActive();
  }

  /**
   * Abort/invalidate any in-flight or pending preview and immediately clear the viewer
   * so no stale scan remains displayed.
   */
  function invalidate(emptyMessage) {
    generation += 1;
    dropPending();
    abortActive();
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
          const { controller: ac, cleanup: cleanupAbort } = createLinkedAbort(params.signal);
          activeToken = token;
          activeAbort = ac;
          try {
            if (ac.signal.aborted) {
              throw makeAbortError(ac.signal.reason);
            }
            const file = await raceWithAbort(
              convertForPreview(params, {
                isStale: () => token !== generation || ac.signal.aborted,
                signal: ac.signal,
              }),
              ac.signal,
            );
            if (token !== generation || ac.signal.aborted || !file) {
              resolve({ status: "stale" });
            } else {
              await raceWithAbort(
                showFile(file, {
                  isStale: () => token !== generation || ac.signal.aborted,
                  signal: ac.signal,
                }),
                ac.signal,
              );
              resolve(
                token === generation && !ac.signal.aborted
                  ? { status: "shown", file }
                  : { status: "stale" },
              );
            }
          } catch (error) {
            if (error?.name === "AbortError") {
              if (params.propagateAbort && token === generation) {
                reject(error);
              } else {
                resolve({ status: "stale" });
              }
            } else if (token !== generation || ac.signal.aborted) {
              resolve({ status: "stale" });
            } else {
              onWarning(error);
              await clearViewer("Preview unavailable. Click Convert to NIfTI.");
              resolve({ status: "error", error });
            }
          } finally {
            cleanupAbort();
            if (activeAbort === ac) activeAbort = null;
            if (activeToken === token) activeToken = 0;
          }
        }
        if (pending) {
          current = pending;
          pending = null;
        }
      }
    } finally {
      activeAbort = null;
      activeToken = 0;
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
    get active() {
      return (
        pending !== null ||
        (inFlight && activeToken === generation && !activeAbort?.signal.aborted)
      );
    },
  };
}
