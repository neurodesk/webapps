// Let layout settle after the audit resets disclosures, focus and scroll.
// This is a readiness assertion. Only a timeout in screenshot itself can retry.
async function renderState(page, retry = false) {
  const state = await page.waitForFunction(async (retry) => {
    const start = performance.now();
    await document.fonts.ready;
    // A blocked compositor can stall animation frames during a capture.
    // Sample the page again without queueing any further drawing on retry.
    if (!retry) await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return {
      fonts: document.fonts.status, ready: document.readyState,
      width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight,
      canvases: document.querySelectorAll('canvas').length, elapsedMs: Math.round(performance.now() - start),
    };
  }, retry, { polling: 100, timeout: 30_000 });
  try {
    return await state.jsonValue();
  } finally {
    await state.dispose();
  }
}

export async function captureInterface(page, path, result, deadline, { ready = renderState, timeout = 30_000 } = {}) {
  const options = { path, fullPage: true, timeout };
  const diagnostics = { before: await ready(page) };
  result.capture = diagnostics;
  try {
    await page.screenshot(options);
  } catch (error) {
    if (error.name !== 'TimeoutError' || deadline.failure || page.isClosed()) throw error;
    diagnostics.timeout = error.message;
    console.warn(`Retrying capture of ${result.app}/${result.width}. ${JSON.stringify(diagnostics)}`);
    const tracing = page.context().tracing;
    let started = false;
    try {
      await tracing.start({ snapshots: true, screenshots: false });
      started = true;
    } catch (traceError) {
      diagnostics.traceError = traceError.message;
    }
    try {
      diagnostics.retry = await ready(page, true);
      // A software renderer may queue several minutes of drawing while
      // importing an example. Leave time to collect the trace before close.
      diagnostics.retryTimeoutMs = Math.max(1, Math.min(300_000, (deadline.remainingMs ?? Infinity) - 5_000));
      await page.screenshot({ ...options, animations: 'disabled', timeout: diagnostics.retryTimeoutMs });
      diagnostics.recovered = true;
    } finally {
      if (started) {
        await tracing.stop({ path: path.replace(/\.png$/, '-retry.zip') }).catch((traceError) => {
          diagnostics.traceError = traceError.message;
        });
      }
    }
  }
  if (deadline.failure) throw new Error(deadline.failure);
}
