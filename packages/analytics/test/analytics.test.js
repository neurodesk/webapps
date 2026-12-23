import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as analytics from '../src/index.js';

function fakeBrowser() {
  const scripts = [];
  const document = {
    createElement: () => ({ dataset: {} }),
    head: { append: (script) => scripts.push(script) },
    querySelector: (selector) => scripts.find((script) => selector.includes(script.dataset.neurodeskGa4)),
  };
  return { document, scripts, window: { location: { href: 'https://webapps.neurodesk.org/zarro/' } } };
}

test('exports page-view initialization without a custom-event API', () => {
  assert.deepEqual(Object.keys(analytics).sort(), ['initAnalytics', 'isTrackingAllowed']);
});

test('does not load Google when Do Not Track or Global Privacy Control is enabled', () => {
  for (const navigator of [{ doNotTrack: '1' }, { doNotTrack: 'yes' }, { globalPrivacyControl: true }]) {
    const browser = fakeBrowser();
    const result = analytics.initAnalytics('G-4Z9774J59Y', { ...browser, navigator });
    assert.deepEqual(result, { enabled: false, reason: 'privacy-signal' });
    assert.equal(browser.scripts.length, 0);
    assert.equal(browser.window.dataLayer, undefined);
  }
});

test('loads GA4 exactly once and configures only an automatic page view', () => {
  const browser = fakeBrowser();
  const environment = { ...browser, navigator: { doNotTrack: '0' } };
  assert.deepEqual(analytics.initAnalytics('G-4Z9774J59Y', environment), { enabled: true, reason: 'loaded' });
  assert.deepEqual(analytics.initAnalytics('G-4Z9774J59Y', environment), { enabled: true, reason: 'already-loaded' });
  assert.equal(browser.scripts.length, 1);
  assert.equal(browser.scripts[0].src, 'https://www.googletagmanager.com/gtag/js?id=G-4Z9774J59Y');
  assert.equal(browser.window.dataLayer.length, 4);
  for (const command of browser.window.dataLayer.slice(0, 3)) {
    assert.equal(Object.prototype.toString.call(command), '[object Arguments]',
      'gtag commands must use arguments objects; Google ignores array commands');
  }
  assert.equal(browser.window.dataLayer[0][0], 'js');
  assert.deepEqual(Array.from(browser.window.dataLayer[2]), ['config', 'G-4Z9774J59Y', {
    send_page_view: true,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
  }]);
});

test('sends the page address and referrer without their query or fragment', () => {
  const cases = [
    ['https://webapps.neurodesk.org/zarro/?layers=DROPPED#DROPPED',
      'https://webapps.neurodesk.org/zarro/?layers=DROPPED', 'https://webapps.neurodesk.org/zarro/', 'https://webapps.neurodesk.org/zarro/'],
    ['https://webapps.neurodesk.org/', '', 'https://webapps.neurodesk.org/', ''],
    ['blob:null/DROPPED', 'not a url DROPPED', '', ''],
  ];
  for (const [href, referrer, pageLocation, pageReferrer] of cases) {
    const browser = fakeBrowser();
    browser.window.location.href = href;
    browser.document.referrer = referrer;
    analytics.initAnalytics('G-4Z9774J59Y', { ...browser, navigator: { doNotTrack: '0' } });
    const commands = browser.window.dataLayer.slice(0, 3).map((command) => Array.from(command));
    assert.deepEqual(commands[1], ['set', { page_location: pageLocation, page_referrer: pageReferrer }]);
    assert.equal(commands.findIndex(([name]) => name === 'config'), 2, 'the address must be set before the first page view');
    assert.doesNotMatch(JSON.stringify(commands), /DROPPED/);
  }
});

test('turns Google Analytics off once the page view is queued', () => {
  const browser = fakeBrowser();
  analytics.initAnalytics('G-4Z9774J59Y', { ...browser, navigator: { doNotTrack: '0' } });
  assert.equal(browser.window['ga-disable-G-4Z9774J59Y'], undefined, 'the page view itself must still be sent');
  const last = browser.window.dataLayer.at(-1);
  assert.equal(typeof last, 'function');
  last();
  assert.equal(browser.window['ga-disable-G-4Z9774J59Y'], true);
});

test('does not load Google in automated browsers', () => {
  const browser = fakeBrowser();
  const result = analytics.initAnalytics('G-4Z9774J59Y', { ...browser, navigator: { webdriver: true } });
  assert.deepEqual(result, { enabled: false, reason: 'automation' });
  assert.equal(browser.scripts.length, 0);
  assert.equal(browser.window.dataLayer, undefined);
});

test('rejects malformed measurement ids', () => {
  assert.throws(() => analytics.initAnalytics('not-an-id'), /Invalid GA4 measurement id/);
});
