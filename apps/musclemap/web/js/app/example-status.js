/**
 * Synchronise example-selector lifecycle updates with footer#status (ProgressManager)
 * and the technical console.
 */
export function applyExampleStatus({ progress, log, detail }) {
  const { state, message, error } = detail || {};
  if (message && typeof log === 'function') log(message);
  if (!progress) return;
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
