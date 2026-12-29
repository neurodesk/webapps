// Loads a page in a tab that has shown nothing yet. When the response sets
// Cross-Origin-Opener-Policy, WebKit moves such a tab to another process, and sometimes cancels the
// load on the way. Nothing reports it: the tab stays on about:blank and page.goto waits out its
// timeout (https://bugs.webkit.org/show_bug.cgi?id=325840). No script of the page has run by then, so
// loading it again is still its first visit. Any other failure, and any other engine, fails as usual.
// Remove this once the pinned Playwright ships a WebKit with the fix.
const COMMIT_MS = 10_000;

export async function firstVisit(page, url) {
  const webkit = page.context().browser()?.browserType().name() === 'webkit';
  if (!webkit || page.url() !== 'about:blank') return page.goto(url);
  try {
    await page.goto(url, { waitUntil: 'commit', timeout: COMMIT_MS });
  } catch (error) {
    if (error.name !== 'TimeoutError' || page.url() !== 'about:blank') throw error;
    console.warn(`WebKit left a new tab blank, probably WebKit bug 325840; loading ${url} again.`);
    await page.goto(url, { waitUntil: 'commit' });
  }
  return page.waitForLoadState('load');
}
