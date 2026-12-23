/**
 * Synchronise example-selector lifecycle updates with footer#status (ProgressManager)
 * and the technical console.
 */
export function applyExampleStatus({ progress, log, detail, isInferenceActive = false }) {
  const { state, message, error } = detail || {};
  if (message && typeof log === 'function') log(message);
  if (!progress || isInferenceActive) return;
  if (state === 'loading') {
    const label = message || 'Loading example…';
    if (progress.isRunActive?.()) progress.setText(label);
    else progress.begin(label, { cancellable: true });
  } else if (state === 'ready') {
    progress.end(message || 'Example loaded.', { success: true });
  } else if (state === 'cancelled') {
    progress.reset(message || 'Example loading cancelled.');
  } else if (state === 'error' || error) {
    const label = message || 'Example failed to load.';
    progress.end(label, { success: false });
    progress.setError(label);
  }
}

/**
 * Route footer cancel clicks to the active owner (inference vs example download).
 * When inference is active, always cancel inference (and defensively abort any
 * concurrent example download first so it cannot commit files or clobber progress).
 */
export function cancelActiveOperation({
  isInferenceActive = false,
  isExampleLoading = false,
  cancelInference,
  cancelExample,
}) {
  if (isInferenceActive) {
    if (isExampleLoading && typeof cancelExample === 'function') {
      cancelExample();
    }
    if (typeof cancelInference === 'function') {
      cancelInference();
    }
    return 'inference';
  }
  if (isExampleLoading) {
    if (typeof cancelExample === 'function') {
      cancelExample();
    }
    return 'example';
  }
  if (typeof cancelInference === 'function') {
    cancelInference();
  }
  return 'idle';
}
