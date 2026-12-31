export async function waitForAppIsolation(page, appId, url, { optional = false } = {}) {
  try {
    if (optional) {
      await page.waitForFunction(
        () => window.crossOriginIsolated === true
          || (document.readyState !== 'loading' && !document.querySelector('script[src*="coi-serviceworker.js"]')),
        null,
        { timeout: 30000 },
      );
    } else {
      await page.waitForFunction(() => window.crossOriginIsolated === true, null, { timeout: 30000 });
    }
  } catch (cause) {
    throw new Error(`${appId}: cross-origin isolation check failed at ${url}`, { cause });
  }
}
