/** Collect browser transport evidence without treating cleanup aborts as workflow failures. */
export function observePageDiagnostics(page, { label, log = console.log }) {
  const diagnostics = { requestFailures: [], consoleErrors: [] };
  page.on('requestfailed', request => {
    const failure = {
      url: request.url(),
      method: request.method(),
      resourceType: request.resourceType(),
      error: request.failure()?.errorText ?? null,
    };
    diagnostics.requestFailures.push(failure);
    log(`${label} requestfailed: ${JSON.stringify(failure)}`);
  });
  page.on('console', message => {
    const location = message.location();
    const record = { type: message.type(), text: message.text(), location };
    if (record.type === 'error') diagnostics.consoleErrors.push(record);
    const source = location.url ? ` (${location.url}:${location.lineNumber + 1}:${location.columnNumber + 1})` : '';
    log(`${label} ${record.type}: ${record.text}${source}`);
  });
  return diagnostics;
}

/** An error response that fails the check, as `<status> <url>`; null for any other response. */
export function failedResponse(response, page) {
  const url = new URL(response.url());
  if (response.status() < 400 || url.pathname.startsWith('/_local/')) return null;
  // nd-compute-connection probes the page's own origin for a compute server that serves the app; neither the desktop nor a static server is one.
  if (response.status() === 404 && url.origin === new URL(page.url()).origin && url.pathname === '/api/v1/info') return null;
  return `${response.status()} ${response.url()}`;
}
