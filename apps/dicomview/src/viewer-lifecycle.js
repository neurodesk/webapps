// Pure viewer/example job lifecycle helpers shared by main.js and unit tests.

const EXAMPLE_CANCEL_LANES = new Set(['index', 'viewer']);

function untilAborted(signal) {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

// Footer × cancels an active example only when the shown lane belongs to example
// loading (idle download, header indexing, or initial viewer conversion), never
// when cancelling unrelated lanes such as Convert all ('batch') or 'protocol'.
export function shouldCancelExample(shownLane, exampleState = 'loading') {
  if (exampleState !== 'loading') return false;
  return !shownLane || EXAMPLE_CANCEL_LANES.has(shownLane);
}

// A viewer AbortError caused by switching to another series within the same dataset
// generation (while the example itself was not cancelled) is a benign supersession
// rather than an example failure. Real conversion errors, input replacements,
// same-series cancellations and example signal aborts still propagate.
export function shouldRethrowViewerError({
  rethrow = false,
  error = null,
  signalAborted = false,
  sameGeneration = true,
  sameSeries = true,
} = {}) {
  if (!rethrow) return false;
  const supersededBySeriesSwitch = error?.name === 'AbortError'
    && !signalAborted
    && sameGeneration
    && !sameSeries;
  return !supersededBySeriesSwitch;
}

// Follow the active viewer load for the current dataset generation until it settles.
// If the user switches series while the initial example series is converting, wait
// for the newly chosen series instead of failing the example with an AbortError.
export async function waitForActiveViewer({
  initialPromise,
  getActivePromise = () => null,
  isSameGeneration = () => true,
  signal = null,
  assertCurrent = () => {},
  onAbort = () => {},
} = {}) {
  let pending = initialPromise;
  const abort = () => onAbort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (pending) {
      signal?.throwIfAborted();
      const outcome = await Promise.race([pending, untilAborted(signal)]);
      signal?.throwIfAborted();
      assertCurrent();
      if (!isSameGeneration()) return;
      const next = getActivePromise();
      if (next && next !== pending) {
        pending = next;
        continue;
      }
      if (outcome && outcome.ok === false && !outcome.superseded && outcome.error) {
        throw outcome.error;
      }
      return;
    }
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
