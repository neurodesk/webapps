import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { loadAppsRegistry, SUPPORT_STATUSES } from '../scripts/lib/apps-registry.mjs';
import { elsewhereApps, renderLandingPage } from '../scripts/lib/landing-page.mjs';
import { loadStandalone } from '../scripts/lib/standalone.mjs';

const landingScript = (await readFile(new URL('../site/landing.js', import.meta.url), 'utf8'))
  .replace("import { initAnalytics } from './analytics.js';", 'function initAnalytics() {}');

async function searchPage(t) {
  const registry = await loadAppsRegistry();
  const apps = registry.apps.slice(0, 3);
  const html = renderLandingPage({ ...registry, apps }, undefined, undefined, { hasElsewhere: true });
  const { window } = new JSDOM(html, { url: 'https://apps.test/', runScripts: 'outside-only' });
  t.after(() => window.close());
  const { document } = window;
  const input = document.querySelector('#app-search');
  const search = text => {
    input.value = text;
    input.dispatchEvent(new window.Event('input'));
  };
  return { window, document, search };
}

test('only a local miss without facets fetches other catalogues and the latest search wins', async t => {
  const { window, document, search } = await searchPage(t);
  document.querySelector('[data-analytics-apps]').remove();
  const pending = Promise.withResolvers();
  const requests = [];
  window.fetch = url => {
    requests.push(url);
    return pending.promise;
  };
  window.eval(landingScript);
  const facet = document.querySelector('[data-facet="inputs"]');
  facet.selectedIndex = 1;
  search('remote-one');
  assert.deepEqual(requests, []);
  document.querySelector('#reset-filters').click();
  search('remote-one');
  search('remote-two');
  assert.deepEqual(requests, ['./elsewhere.json']);
  const apps = ['remote-one', 'remote-two'].map(id => ({ id, search: id, title: id, url: `https://other.test/${id}/` }));
  pending.resolve({ ok: true, json: async () => apps });
  await new Promise(resolve => setImmediate(resolve));
  const results = () => [...document.querySelectorAll('[data-elsewhere-app-id]')].map(node => node.dataset.elsewhereAppId);
  assert.deepEqual(results(), ['remote-two']);
  search('remote-one');
  assert.deepEqual(results(), ['remote-one']);
  search('');
  assert.equal(document.querySelector('#elsewhere').hidden, true);
  assert.deepEqual(requests, ['./elsewhere.json']);
});

test('offline or failed fallback search leaves local search usable and can retry', async t => {
  const { window, document, search } = await searchPage(t);
  document.querySelector('[data-analytics-apps]').remove();
  Object.defineProperty(window.navigator, 'onLine', { value: false, writable: true });
  const requests = [];
  window.fetch = async url => {
    requests.push(url);
    if (requests.length === 1) throw new Error('disconnected');
    return { ok: true, json: async () => [{ id: 'remote', search: 'remote-app' }] };
  };
  window.eval(landingScript);
  search('remote-app');
  assert.deepEqual(requests, []);
  window.navigator.onLine = true;
  search('remote-app');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.querySelector('#elsewhere').hidden, true);
  search(document.querySelector('[data-app-card] h3').textContent);
  assert.equal(document.querySelector('#no-results').hidden, true);
  search('remote-app');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.querySelector('[data-elsewhere-app-id]').dataset.elsewhereAppId, 'remote');
  assert.deepEqual(requests, ['./elsewhere.json', './elsewhere.json']);
});

test('aggregate usage waits for its section and loads immediately on browsers without observation', async t => {
  for (const supported of [true, false]) {
    const { window, document } = await searchPage(t);
    let onIntersection;
    let observed;
    if (supported) {
      window.IntersectionObserver = class {
        constructor(callback) { onIntersection = callback; }
        observe(section) { observed = section; }
        disconnect() { observed = null; }
      };
    }
    const requests = [];
    window.fetch = async url => {
      requests.push(url);
      return { ok: true, json: async () => ({ unavailable: true }) };
    };
    window.eval(landingScript);
    if (supported) {
      assert.equal(observed, document.querySelector('#analytics'));
      onIntersection([{ isIntersecting: false }]);
      assert.deepEqual(requests, []);
      onIntersection([{ isIntersecting: true }]);
      assert.equal(observed, null);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['./analytics.json']);
    assert.match(document.querySelector('[data-analytics-period]').textContent, /not available/);
  }
});

test('landing page renders categorized, searchable app cards', async () => {
  const registry = await loadAppsRegistry();
  const html = renderLandingPage(registry, await loadStandalone(registry));

  assert.equal((html.match(/data-app-card/g) ?? []).length, registry.apps.reduce((count, app) => count + app.categories.length, 0));
  assert.equal((html.match(/data-category-section=/g) ?? []).length, registry.site.categories.length);
  const { document } = new JSDOM(html).window;
  const chipTitles = [...document.querySelectorAll('[data-category-filter]')].slice(1)
    .map((button) => button.childNodes[0].textContent.trim());
  assert.deepEqual(
    chipTitles,
    [...chipTitles].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })),
    'all-app landing page sorts category filter chips alphabetically',
  );
  assert.match(html, /id="app-search" type="search"/);
  assert.match(html, /data-search="[^"]*dicom[^"]*"/i);
  assert.match(html, /id="no-results"/);
  assert.match(html, /id="analytics"/);
  assert.match(html, /data-analytics-apps/);
  assert.match(html, /page-view statistics only/);
  assert.match(html, /Do Not Track and Global Privacy Control/);
  assert.match(html, /On the hosted website, Google Analytics sets cookies to recognise your browser on later visits\./);
  assert.match(html, /name="neurodesk-ga4-measurement-id" content="G-4Z9774J59Y"/);
  assert.match(html, /src="\.\/neurodesk-logo\.svg" alt="Neurodesk"/);
  assert.match(html, /<html lang="en" data-neurodesk-theme="dark">/);
  assert.match(html, /src="\.\/theme\.js" data-neurodesk-theme-controller/);
  assert.match(html, /data-neurodesk-theme-toggle/);
  assert.match(html, /data-neurodesk-theme-label>Light</);
  const linkHrefs = [...document.querySelectorAll('[href]')].map((link) => link.getAttribute('href'));
  const linkHrefSet = new Set(linkHrefs);
  assert.equal(
    linkHrefs.filter((href) => href === 'https://github.com/neurodesk/webapps').length,
    2,
    'header and footer GitHub links point to the webapps repository',
  );
  assert.equal(linkHrefSet.has('https://github.com/neurodesk'), false);
  assert.equal(linkHrefSet.has('https://neurodesk.org/overview/'), false);
  assert.equal(linkHrefSet.has('https://neurodesk.org/getting-started/'), false);
});

test('app cards omit experimental badges for every support status', async () => {
  const registry = await loadAppsRegistry();
  for (const support_status of SUPPORT_STATUSES) {
    const app = { ...registry.apps[0], support_status };
    const html = renderLandingPage({ ...registry, apps: [app] });
    const { document } = new JSDOM(html).window;
    const cards = [...document.querySelectorAll('[data-app-card]')];

    assert.equal(cards.length, app.categories.length);
    for (const card of cards) {
      assert.equal(card.querySelector('h3').textContent, app.title);
      assert.equal(card.getAttribute('href'), `./${app.path}/`);
      const category = registry.site.categories.find(({ id }) => id === card.dataset.category);
      assert.equal(card.querySelector('.app-card__topline').textContent.trim(), category.title,
        'Catalog cards show the task category; support status is internal metadata.');
      assert.doesNotMatch(card.textContent, /\bexperimental\b/i,
        'Remove the Experimental badge from app cards.');
    }
  }
});

test('app cards show data, hardware and command-line facts', async () => {
  const registry = await loadAppsRegistry();
  const html = renderLandingPage(registry, await loadStandalone(registry));
  const card = (id) => html.match(new RegExp(`<a class="app-card"[^>]*data-app-id="${id}"[\\s\\S]*?</a>`))[0];

  const synthseg = card('synthseg');
  assert.match(synthseg, /<li>Brain · MRI, CT<\/li>/);
  assert.match(synthseg, /<li>DICOM, NIfTI<\/li>/);
  assert.match(synthseg, /<li data-hardware="webgpu-required">Needs WebGPU<\/li>/);
  assert.match(synthseg, /<li>Command line<\/li>/);

  const zarro = card('zarro');
  assert.match(zarro, /<li>Microscopy<\/li>/, 'any anatomy is not shown');
  assert.match(zarro, /<li data-hardware="cpu">No GPU needed<\/li>/);
  assert.doesNotMatch(zarro, /Command line/, 'no CLI download is listed for ZARRo');

  assert.match(card('nesvor'), /<li>Compute server option<\/li>/);
  assert.match(card('pipeline-builder'), /<li>NeuroFlow workflow<\/li>/, 'Pipeline builder reads workflows, not images');
  assert.match(card('lcmodel'), /data-search="[^"]*vendor mrs[^"]*"/, 'facet labels are searchable');
  assert.match(card('brain-extraction'), /data-search="[^"]*skull stripping[^"]*"/, 'keywords stay searchable');
});

test('each catalogue lists only its own apps under its own brand', async () => {
  const { catalogApps, findCatalog } = await import('../scripts/lib/apps-registry.mjs');
  const registry = await loadAppsRegistry();
  const standalone = await loadStandalone(registry);
  for (const catalog of registry.site.catalogs) {
    const { id } = catalog;
    const apps = catalogApps(registry, catalog);
    const html = renderLandingPage({ ...registry, apps }, standalone, catalog);
    const { document } = new JSDOM(html).window;
    const listed = new Set([...document.querySelectorAll('[data-app-card]')].map(card => card.dataset.appId));
    assert.deepEqual([...listed].sort(), apps.map(({ id: appId }) => appId).sort());
    assert.equal(document.title, catalog.title);
    assert.equal(document.querySelector('h1').textContent, catalog.heading);
    assert.equal(document.querySelector('.brand img').getAttribute('src'), `./${catalog.brand.logo}`);
    assert.equal(document.querySelector('link[rel="icon"]').getAttribute('href'), `./${catalog.brand.icon}`);
    assert.equal(document.querySelector('.brand').getAttribute('href'), catalog.brand.home);
    assert.equal(document.documentElement.dataset.neurodeskBrand, catalog.brand.theme === 'neurodesk' ? undefined : catalog.brand.theme, `${id} takes its brand's look`);
    const hub = `a[href="https://${registry.site.hub.host}/"]`;
    assert.ok(document.querySelector(`.site-nav ${hub}`), 'the top bar links to the hub');
    assert.ok(document.querySelector(`.site-footer ${hub}`), 'the footer links to the hub');
    for (const section of document.querySelectorAll('[data-category-section]')) {
      assert.ok(section.querySelector('[data-app-card]'), `${id} shows no empty category`);
    }
    const filterButtons = [...document.querySelectorAll('[data-category-filter]')];
    assert.equal(filterButtons[0].dataset.categoryFilter, 'all', `${id} leads category chips with All apps`);
    const categoryButtons = filterButtons.slice(1);
    const sectionElements = [...document.querySelectorAll('[data-category-section]')];
    const buttonTitles = categoryButtons.map((button) => button.childNodes[0].textContent.trim());
    const sectionTitles = sectionElements.map((section) => section.querySelector('h2').textContent.trim());
    const expectedOrder = [...buttonTitles].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    assert.deepEqual(buttonTitles, expectedOrder, `${id} sorts category filter chips alphabetically`);
    assert.deepEqual(sectionTitles, expectedOrder, `${id} sorts category sections alphabetically`);
    assert.deepEqual(
      categoryButtons.map((button) => button.dataset.categoryFilter),
      sectionElements.map((section) => section.dataset.categorySection),
      `${id} keeps filter chips and category sections in the same order`,
    );
    const primary = catalog.host === registry.site.domain;
    assert.ok(document.querySelector('#analytics'), `${id} reports usage`);
    assert.equal(Boolean(document.querySelector('a[href="./surf/"]')), primary, 'only the primary host serves the game');
  }
  const neuro = renderLandingPage({ ...registry, apps: catalogApps(registry, findCatalog(registry, 'neuro')) }, standalone, findCatalog(registry, 'neuro'));
  for (const moved of ['musclemap', 'seedseg', 'carotid-flow']) assert.doesNotMatch(neuro, new RegExp(`data-app-id="${moved}"`));
});

test('each catalogue links its own desktop suite, and none before its first release', async () => {
  const { catalogApps, findCatalog } = await import('../scripts/lib/apps-registry.mjs');
  const registry = await loadAppsRegistry();
  const standalone = await loadStandalone(registry);
  const msk = findCatalog(registry, 'msk');
  const page = (catalog, suites) => new JSDOM(renderLandingPage({ ...registry, apps: catalogApps(registry, catalog) }, { ...standalone, suites }, catalog)).window.document;
  const suite = { ...standalone.suites.neuro, version: '0.49.20261111' };
  const published = page(msk, { neuro: standalone.suites.neuro, msk: suite }).querySelectorAll('.desktop-link');
  assert.equal(published.length, 1);
  assert.equal(published[0].getAttribute('href'), 'https://github.com/neurodesk/webapps/releases/tag/msk-webapps-v0.49.20261111');
  assert.match(published[0].getAttribute('title'), /Download MSK Webapps for/);
  assert.equal(page(msk, { neuro: standalone.suites.neuro }).querySelector('.desktop-link'), null);
  const neuro = page(findCatalog(registry, 'neuro'), { neuro: suite }).querySelector('.desktop-link');
  assert.equal(neuro.getAttribute('href'), 'https://github.com/neurodesk/webapps/releases/tag/webapps-v0.49.20261111');
  // The link is rendered from the catalogue's own record; nothing rewrites it to another suite's release.
  assert.equal(page(msk, { msk: suite }).querySelector('.standalone-link'), null);
  assert.doesNotMatch(await readFile(new URL('../site/landing.js', import.meta.url), 'utf8'), /api\.github\.com|releases/);
});

test('microscopy catalogue groups apps by task without repeating its domain', async () => {
  const { catalogApps, findCatalog } = await import('../scripts/lib/apps-registry.mjs');
  const registry = await loadAppsRegistry();
  const catalog = findCatalog(registry, 'microscopy');
  const html = renderLandingPage({ ...registry, apps: catalogApps(registry, catalog) }, await loadStandalone(registry), catalog);
  const { document } = new JSDOM(html).window;
  assert.equal(document.querySelector('[data-category-filter="microscopy"]'), null);
  const expected = {
    stardist: 'segmentation',
    cellpose: 'segmentation',
    microsam: 'segmentation',
    instanseg: 'segmentation',
    'spot-detection': 'spot-detection',
    'calcium-imaging': 'calcium-imaging',
    histoqc: 'quality-control',
    zarro: 'visualization',
    elastix: 'registration',
    neuromorph: 'morphometry',
    'cell-tracker': 'morphometry',
    colocalisation: 'morphometry',
    'frap-kinetics': 'morphometry',
    'flim-phasor': 'morphometry',
    'cohort-explorer': 'quality-control',
    'table-profile': 'data-preparation',
    histogram: 'exploratory-analysis',
    stitching: 'registration',
    'cryo-em': 'reconstruction',
    'structure-tensor': 'fibre-orientation',
    'lightsheet-atlas': 'registration',
    'omezarr-convert': 'conversion',
    histo2mri: 'registration',
    'microscope-qc': 'quality-control',
    niimath: 'preprocessing',
    mri2vid: 'visualization',
    deconvolution: 'preprocessing',
    denoise: 'preprocessing',
  };
  const cards = [...document.querySelectorAll('[data-app-card]')];
  assert.deepEqual(cards.map(card => card.dataset.appId).sort(), Object.keys(expected).sort());
  for (const [id, category] of Object.entries(expected)) {
    assert.deepEqual(cards.filter(card => card.dataset.appId === id).map(card => card.dataset.category), [category]);
  }
});

test('a catalogue offers the apps other catalogues serve, linking to their home', async () => {
  const { appCatalogIds, appUrl, catalogApps, findApp, findCatalog } = await import('../scripts/lib/apps-registry.mjs');
  const registry = await loadAppsRegistry();
  const standalone = await loadStandalone(registry);
  for (const catalog of registry.site.catalogs) {
    const apps = catalogApps(registry, catalog);
    const elsewhere = elsewhereApps(registry, catalog, standalone);
    const html = renderLandingPage({ ...registry, apps }, standalone, catalog, { hasElsewhere: elsewhere.length > 0 });
    const { document } = new JSDOM(html).window;
    assert.equal(document.querySelector('#elsewhere-apps'), null);
    const expected = registry.apps.filter((app) => !appCatalogIds(app).includes(catalog.id)).map(({ id }) => id);
    assert.deepEqual(elsewhere.map(({ id }) => id), expected, `${catalog.id} offers every app it does not serve, and no other`);
    for (const entry of elsewhere) {
      const app = findApp(registry, entry.id);
      const home = findCatalog(registry, app.catalog);
      assert.equal(entry.url, appUrl(registry, app));
      assert.match(entry.url, /^https:\/\//);
      assert.equal(entry.host, home.host);
      assert.equal(entry.catalogTitle, home.title);
      assert.equal(entry.title, app.title);
      assert.equal(entry.description, app.description);
    }
    assert.ok(document.querySelector('#no-results #elsewhere[hidden] #elsewhere-results.app-grid'));
    // A category can hide a local match, so the heading claims nothing about the whole site.
    assert.equal(document.querySelector('#no-results h2').textContent, 'No apps match these filters');
  }

  const neuro = findCatalog(registry, 'neuro');
  const elsewhere = elsewhereApps(registry, neuro, standalone);
  const musclemap = elsewhere.find(({ id }) => id === 'musclemap');
  assert.equal(musclemap.url, 'https://mskapps.sciget.org/musclemap/');
  assert.match(musclemap.search, /muscle/);
  assert.equal(elsewhere.find(({ id }) => id === 'stardist').search, elsewhere.find(({ id }) => id === 'stardist').search.toLocaleLowerCase());
  const stardist = renderLandingPage({ ...registry, apps: [findApp(registry, 'stardist')] }, standalone);
  const cardSearch = new JSDOM(stardist).window.document.querySelector('[data-app-card]').dataset.search;
  assert.equal(elsewhere.find(({ id }) => id === 'stardist').search, cardSearch, 'the fallback matches the text a local card would');
});

test('the offline desktop landing page carries no fallback to other hosts', async () => {
  const registry = await loadAppsRegistry();
  const html = renderLandingPage({ ...registry, apps: registry.apps.slice(0, 3) }, await loadStandalone(registry));
  assert.doesNotMatch(html, /elsewhere/);
  assert.doesNotMatch(html, /https:\/\/[a-z]+apps\.sciget\.org\/[a-z0-9-]+\//);
  assert.match(html, /On the hosted website, Google Analytics sets cookies to recognise your browser on later visits\./);
});

test('Data Science uses task buttons and search without imaging or hardware filters', async t => {
  const { catalogApps, findCatalog } = await import('../scripts/lib/apps-registry.mjs');
  const registry = await loadAppsRegistry();
  const catalog = findCatalog(registry, 'datascience');
  const apps = catalogApps(registry, catalog);
  const html = renderLandingPage({ ...registry, apps }, await loadStandalone(registry), catalog, { hasElsewhere: true });
  const { window } = new JSDOM(html, { url: 'https://datascienceapps.sciget.org/#input=csv', runScripts: 'outside-only' });
  t.after(() => window.close());
  const { document } = window;
  assert.equal(document.querySelector('.catalog-facets, [data-facet], #clear-facets'), null);
  const requests = [];
  window.fetch = async url => {
    requests.push(url);
    return { ok: true, json: async () => [] };
  };
  document.querySelector('[data-analytics-apps]')?.remove();
  window.eval(landingScript);
  const visible = () => [...document.querySelectorAll('[data-app-card]:not([hidden])')].map(card => card.dataset.appId);
  const button = id => document.querySelector(`[data-category-filter="${id}"]`);
  const count = id => Number(button(id).querySelector('span').textContent);
  const search = document.querySelector('#app-search');
  const query = value => {
    search.value = value;
    search.dispatchEvent(new window.Event('input'));
  };

  assert.deepEqual(new Set(visible()), new Set(apps.map(app => app.id)));
  assert.equal(document.querySelector('[data-category-section]').dataset.categorySection, 'data-preparation');
  assert.equal(button('all').nextElementSibling, button('data-preparation'));
  assert.doesNotMatch(document.querySelector('#app-catalog').textContent, /sequencing quality/);
  assert.equal(count('all'), apps.length);
  query('parquet');
  assert.deepEqual(visible(), ['format-converter']);
  assert.equal(count('all'), 1);
  assert.equal(count('data-preparation'), 1);
  assert.equal(count('machine-learning'), 0);
  button('machine-learning').click();
  assert.equal(button('machine-learning').getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('#no-results').hidden, false);
  assert.equal(document.querySelector('#reset-filters').textContent, 'Clear search and show all apps');
  assert.equal(count('data-preparation'), 1);
  button('data-preparation').click();
  assert.deepEqual(visible(), ['format-converter']);
  document.querySelector('#clear-search').click();
  assert.equal(visible().length, apps.filter(app => app.categories.includes('data-preparation')).length);
  assert.equal(count('all'), apps.length);
  query('no matching apps here');
  assert.deepEqual(requests, ['./elsewhere.json']);
  document.querySelector('#reset-filters').click();
  assert.equal(button('all').getAttribute('aria-pressed'), 'true');
  assert.equal(visible().length, apps.length);
  assert.equal(window.location.hash, '');
  assert.equal(document.activeElement, search);
});

test('format links, facets, search and recent apps are scoped to the current catalogue', async () => {
  const registry = await loadAppsRegistry();
  const html = renderLandingPage(registry, await loadStandalone(registry));
  const { window } = new JSDOM(html, { url: 'https://apps.test/#input=nifti', runScripts: 'outside-only' });
  const { document } = window;
  document.querySelector('[data-analytics-apps]')?.remove();
  window.localStorage.setItem('neurodesk.recentApps', JSON.stringify(['n4', 'n4', 'unknown-app', 'cellpose']));
  window.eval(landingScript);
  window.dispatchEvent(new window.Event('pageshow'));
  assert.match(document.querySelector('.privacy-card').textContent, /compute server/);
  const facet = key => document.querySelector(`[data-facet="${key}"]`);
  const visible = () => [...document.querySelectorAll('[data-app-card]:not([hidden])')];
  assert.equal(facet('inputs').value, 'nifti');
  assert.ok(visible().some(card => card.dataset.appId === 'n4'));
  assert.ok(visible().every(card => card.dataset.inputs.split(' ').includes('nifti')));
  facet('inputs').value = 'dicom';
  facet('inputs').dispatchEvent(new window.Event('change'));
  assert.equal(window.location.hash, '#input=dicom');
  const oldURL = window.location.href;
  window.history.replaceState(null, '', '/');
  window.dispatchEvent(new window.HashChangeEvent('hashchange', { oldURL }));
  assert.equal(facet('inputs').value, '');
  facet('inputs').value = 'dicom';
  window.dispatchEvent(new window.Event('hashchange'));
  assert.equal(facet('inputs').value, 'dicom');
  window.history.replaceState(null, '', '/#input=nifti');
  window.dispatchEvent(new window.Event('hashchange'));
  assert.equal(facet('inputs').value, 'nifti');
  const n4 = registry.apps.find(app => app.id === 'n4');
  for (const key of ['modalities', 'anatomy', 'hardware']) {
    facet(key).value = [n4[key]].flat()[0];
    facet(key).dispatchEvent(new window.Event('change'));
  }
  const search = document.querySelector('#app-search');
  search.value = 'N4';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(Number(document.querySelector('[data-category-filter="all"] span').textContent), registry.apps.length);
  assert.ok(visible().some(card => card.dataset.appId === 'n4'));
  assert.ok(visible().every(card => card.dataset.hardware === n4.hardware));
  assert.equal(document.querySelector('#recent-apps').hidden, true);
  document.querySelector('#reset-filters').click();
  assert.equal(new Set(visible().map(card => card.dataset.appId)).size, registry.apps.length);
  assert.equal(window.location.hash, '');
  assert.equal(document.querySelector('#recent-apps').hidden, false);
  assert.deepEqual([...document.querySelectorAll('#recent-links a')].map(a => a.pathname), ['/n4/', '/cellpose/']);
  document.querySelector('#clear-recent').click();
  assert.equal(window.localStorage.getItem('neurodesk.recentApps'), null);
  window.close();
});
