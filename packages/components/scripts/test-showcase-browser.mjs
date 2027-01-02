import { fileURLToPath } from 'node:url';
import { isEntrypoint, launchChromium } from '../../../test-utils/browser-launch.mjs';
import { serveSite } from '../../../test-utils/serve-site.mjs';

const REQUIRED_PHRASES = ['FileIOController', 'Pipeline Outputs', 'Worker Toolkit', 'QSM Pipeline', 'Validation Report'];

export async function runShowcaseBrowser({ browser } = {}) {
  const site = await serveSite(fileURLToPath(new URL('..', import.meta.url)));
  let ownedBrowser;
  try {
    ownedBrowser = browser ? null : await launchChromium();
    const activeBrowser = browser ?? ownedBrowser;
    const context = await activeBrowser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const exceptions = [];
    page.on('pageerror', error => exceptions.push(error.message));
    try {
      await page.goto(`${site.origin}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () => Boolean(document.querySelector('.nd-imaging-workspace') && document.querySelector('.showcase-viewer'))
          && document.querySelectorAll('.nd-sidebar-section').length >= 6,
        null,
        { timeout: 30_000 },
      );
      const result = await page.evaluate(() => ({
        text: document.body.innerText || '',
        sections: document.querySelectorAll('.nd-sidebar-section').length,
        visible: Boolean(document.querySelector('.nd-imaging-workspace') && document.querySelector('.showcase-viewer')),
      }));
      if (!result.visible) throw new Error('Showcase app shell or viewer is missing.');
      if (result.sections < 6) throw new Error(`Expected at least 6 showcase sections, found ${result.sections}.`);
      const renderedText = result.text.toLowerCase();
      for (const phrase of REQUIRED_PHRASES) {
        if (!renderedText.includes(phrase.toLowerCase())) throw new Error(`Rendered showcase text is missing "${phrase}".`);
      }
      if (exceptions.length) throw new Error(`Browser exceptions:\n${exceptions.join('\n')}`);
      console.log(`Showcase browser smoke passed at ${site.origin}/`);
    } finally {
      await context.close();
    }
  } finally {
    await ownedBrowser?.close();
    await site.close();
  }
}

if (isEntrypoint(import.meta.url)) {
  await runShowcaseBrowser();
}
