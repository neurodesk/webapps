// Shared status-bar + console reporter helper to replace per-app `status(message, error)` boilerplate.

export function errorMessage(error, fallback = 'Unknown error') {
  return error instanceof Error && error.message ? error.message : String(error || fallback);
}

/**
 * Returns `status(message, error = false)` that updates `footer#status` (via
 * `ProgressManager` or `#statusText`) and writes the same line to the console log.
 */
export function createStatusReporter({
  progress = null,
  log = null,
  textElement = null,
  statusTextId = 'statusText',
  channel = undefined,
  errorChannel = undefined,
} = {}) {
  function resolveText() {
    if (textElement) return textElement;
    if (progress?.textElement) return progress.textElement;
    return globalThis.document?.getElementById?.(statusTextId) ?? null;
  }

  return function status(message, error = false) {
    const text = String(message ?? '');
    if (progress) {
      if (error) progress.setError(text);
      else progress.setText(text);
    } else {
      const el = resolveText();
      if (el) {
        el.textContent = text;
        el.classList?.toggle('error', Boolean(error));
      }
    }
    if (log && typeof log.log === 'function') {
      const level = error ? 'error' : 'info';
      const targetChannel = error ? (errorChannel ?? channel) : channel;
      if (targetChannel !== undefined) log.log(text, level, targetChannel);
      else log.log(text, level);
    }
  };
}
