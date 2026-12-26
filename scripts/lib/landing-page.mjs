import { ANATOMY, HARDWARE, INPUT_FORMATS, MODALITIES, appCatalogIds, appUrl, brandAttribute, findCatalog, primaryCatalog } from './apps-registry.mjs';

const escape = (value) => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

// The facts a visitor needs to pick an app: what it reads, what it needs to
// run, and whether it also ships as a command line.
function cardFacts(app, standalone) {
  const subject = [
    ...app.anatomy.filter((id) => id !== 'any').map((id) => ANATOMY.get(id)),
    app.modalities.map((id) => MODALITIES.get(id)).join(', '),
  ].join(' · ');
  const facts = [
    { text: subject },
    { text: app.inputs.map((id) => INPUT_FORMATS.get(id)).join(', ') },
    { text: HARDWARE.get(app.hardware), hardware: app.hardware },
  ];
  if (app.remote_compute) facts.push({ text: 'Compute server option' });
  const downloads = standalone?.apps?.[app.id]?.downloads ?? [];
  if (downloads.some(({ kind }) => kind === 'cli')) facts.push({ text: 'Command line' });
  return facts;
}

// The lower-case text the landing page's search matches against an app.
function searchText(app, categories, standalone) {
  const categoryTitles = categories
    .filter(({ id }) => app.categories.includes(id))
    .map(({ title }) => title);
  const facts = cardFacts(app, standalone).map(({ text }) => text);
  return [app.title, app.description, ...categoryTitles, ...facts, ...app.keywords].join(' ').toLocaleLowerCase();
}

const FACETS = [
  ['inputs', 'Input format', INPUT_FORMATS],
  ['modalities', 'Modality', MODALITIES],
  ['anatomy', 'Anatomy', ANATOMY],
  ['hardware', 'Hardware', HARDWARE],
];

function renderFacets(apps) {
  const selects = FACETS.map(([key, label, labels]) => {
    const present = new Set(apps.flatMap(app => app[key]));
    const options = [...labels].filter(([id]) => present.has(id))
      .map(([id, text]) => `<option value="${escape(id)}">${escape(text)}</option>`).join('');
    return `<select aria-label="${label}" data-facet="${key}"><option value="">${key === 'inputs' ? 'Format' : label}</option>${options}</select>`;
  }).join('');
  return `
      <div class="catalog-facets" role="group" aria-label="Filter by data and hardware">
        ${selects}
        <button type="button" id="clear-facets" hidden>Clear filters</button>
      </div>`;
}

function renderCard(app, category, categories, standalone) {
  const facts = cardFacts(app, standalone);
  const facets = FACETS.map(([key]) => `data-${key}="${escape([app[key]].flat().join(' '))}"`).join(' ');
  const tags = facts
    .map(({ text, hardware }) => (hardware
      ? `<li data-hardware="${escape(hardware)}">${escape(text)}</li>`
      : `<li>${escape(text)}</li>`))
    .join('');

  return `
          <a class="app-card" href="./${escape(app.path)}/" data-app-card data-app-id="${escape(app.id)}" data-category="${escape(category.id)}" ${facets} data-search="${escape(searchText(app, categories, standalone))}">
            <span class="app-card__topline">
              <span class="app-card__category">${escape(category.title)}</span>
            </span>
            <span class="app-card__title-row">
              <h3>${escape(app.title)}</h3>
              <span class="app-card__arrow" aria-hidden="true">↗</span>
            </span>
            <p>${escape(app.description)}</p>
            <ul class="app-card__tags" aria-label="Data, hardware and command line">${tags}</ul>
          </a>`;
}

function renderCategory(category, apps, index, categories, standalone) {
  const cards = apps.map((app) => renderCard(app, category, categories, standalone)).join('');
  return `
      <section class="category-section" id="category-${escape(category.id)}" data-category-section="${escape(category.id)}" aria-labelledby="heading-${escape(category.id)}">
        <header class="category-section__header">
          <div>
            <p class="category-section__index">${String(index + 1).padStart(2, '0')}</p>
            <h2 id="heading-${escape(category.id)}">${escape(category.title)}</h2>
          </div>
          ${category.description ? `<p>${escape(category.description)}</p>` : ''}
        </header>
        <div class="app-grid">${cards}
        </div>
      </section>`;
}

const compareByTitle = (a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' })
  || a.id.localeCompare(b.id, 'en');

function listedCategories(registry, catalog, tasksOnly) {
  const categories = registry.site.categories
    .filter(category => registry.apps.some(app => app.categories.includes(category.id)))
    .sort(compareByTitle);
  if (!tasksOnly) return categories;

  // A category borrowed from another discipline can describe work its shared
  // apps don't do (e.g. sequencing QC), so omit that description here.
  const home = new Set(registry.apps.filter(app => app.catalog === catalog.id).flatMap(app => app.categories));
  return categories.map(category => (home.has(category.id)
    ? category
    : { id: category.id, title: category.title }));
}

/**
 * The apps of `allApps` that `catalog` does not serve, each linking to its home
 * host. The landing page offers them when a search finds nothing here.
 */
function elsewhereApps(registry, allApps, catalog, standalone) {
  return allApps
    .filter((app) => !appCatalogIds(app).includes(catalog.id))
    .map((app) => {
      const home = findCatalog(registry, app.catalog);
      return {
        id: app.id,
        title: app.title,
        description: app.description,
        url: appUrl(registry, app),
        catalogTitle: home.title,
        host: home.host,
        search: searchText(app, registry.site.categories, standalone),
      };
    });
}

const analyticsSection = `
    <section class="analytics-section" id="analytics" aria-labelledby="analytics-title">
      <header class="analytics-section__header">
        <div>
          <p class="eyebrow">Aggregate usage</p>
          <h2 id="analytics-title">Webapp analytics</h2>
        </div>
        <p>See how many people use each webapp and the countries they access it from. These are aggregate page-view statistics only; Do Not Track and Global Privacy Control are respected.</p>
      </header>
      <div class="analytics-summary" data-analytics-summary aria-live="polite">
        <article><strong>—</strong><span>People</span></article>
        <article><strong>—</strong><span>Page views</span></article>
        <article><strong>—</strong><span>Countries</span></article>
      </div>
      <div class="analytics-panel">
        <div class="analytics-panel__heading">
          <div>
            <h3>Usage by app</h3>
            <p data-analytics-period>Loading aggregate statistics…</p>
          </div>
          <p data-analytics-updated></p>
        </div>
        <div class="analytics-table-wrap">
          <table class="analytics-table">
            <thead><tr><th>App</th><th>People</th><th>Page views</th><th>Top countries</th></tr></thead>
            <tbody data-analytics-apps><tr><td colspan="4">Loading analytics…</td></tr></tbody>
          </table>
        </div>
      </div>
      <p class="analytics-privacy">No custom events, filenames, imaging metadata, processing settings, measurements, or results are sent to Google Analytics. On the hosted website, Google Analytics sets cookies to recognise your browser on later visits. Countries with fewer than five visitors are not published.</p>
    </section>`;

/**
 * The catalogue's own desktop suite: its published release, or nothing until
 * the first one is published.
 */
function desktopLink(catalog, standalone) {
  const suite = standalone?.suites?.[catalog.id];
  if (!suite) return '';
  const { product_name: productName, release } = catalog.desktop;
  const href = `https://github.com/${standalone.repository}/releases/tag/${release}-v${suite.version}`;
  return `        <a class="theme-toggle desktop-link" href="${escape(href)}" title="Download ${escape(productName)} for macOS, Windows or Linux">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg>
          <span>Standalone</span>
        </a>`;
}

/**
 * The start page of one catalogue: `registry.apps` are the apps it lists and
 * `catalog` names and brands it (the primary catalogue by default, as the
 * all-app assembly shows; each desktop suite shows its own). Only the primary catalogue
 * carries the Vessel Surfer link, which its host serves.
 * `allApps`, every app of the registry, lets a search that finds nothing here
 * offer the apps other catalogues serve; the offline desktop suite leaves it out.
 */
export function renderLandingPage(registry, standalone, catalog = primaryCatalog(registry), { allApps = [] } = {}) {
  const primary = catalog.host === registry.site.domain;
  const tasksOnly = catalog.id === 'datascience';
  const { brand } = catalog;
  const categories = listedCategories(registry, catalog, tasksOnly);
  const totalApps = registry.apps.length;
  const totalCategories = categories.length;
  const categoryButtons = categories.map((category) => {
    const count = registry.apps.filter((app) => app.categories.includes(category.id)).length;
    return `<button class="filter-chip" type="button" data-category-filter="${escape(category.id)}" aria-pressed="false">${escape(category.title)} <span>${count}</span></button>`;
  }).join('');
  const categorySections = categories.map((category, index) => {
    const apps = registry.apps.filter((app) => app.categories.includes(category.id));
    return renderCategory(category, apps, index, categories, standalone);
  }).join('');
  const elsewhere = elsewhereApps(registry, allApps, catalog, standalone);
  const elsewhereData = elsewhere.length ? `
      <script type="application/json" id="elsewhere-apps">${JSON.stringify(elsewhere).replaceAll('<', '\\u003c')}</script>
      <section id="elsewhere" class="elsewhere" aria-labelledby="elsewhere-title" hidden>
        <h3 id="elsewhere-title">On other catalogues</h3>
        <div id="elsewhere-results" class="app-grid"></div>
      </section>` : '';
  const formatExamples = [...new Set(registry.apps.flatMap((app) => app.inputs))]
    .slice(0, 2)
    .map((id) => INPUT_FORMATS.get(id))
    .filter(Boolean);
  const formatHint = formatExamples.length >= 2
    ? ` such as ${formatExamples[0]} or ${formatExamples[1]}`
    : formatExamples.length === 1
      ? ` such as ${formatExamples[0]}`
      : '';
  const surfLink = primary ? `
        <a href="./surf/">Go surfing</a>` : '';

  return `<!doctype html>
<html lang="en" data-neurodesk-theme="dark"${brandAttribute(brand)}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="${escape(catalog.description)}">
  <meta name="neurodesk-ga4-measurement-id" content="${escape(registry.site.analytics.measurement_id)}">
  <title>${escape(catalog.title)}</title>
  <link rel="icon" type="image/svg+xml" href="./${escape(brand.icon)}">
  <script src="./theme.js" data-neurodesk-theme-controller></script>
  <link rel="stylesheet" href="./landing.css">
  <script type="module" src="./landing.js"></script>
</head>
<body>
  <header class="site-header">
    <div class="site-header__inner">
      <a class="brand" href="${escape(brand.home)}" aria-label="${escape(brand.name)} home"><img src="./${escape(brand.logo)}" alt="${escape(brand.name)}"></a>
      <nav class="site-nav" aria-label="${escape(brand.name)} navigation">
        <a href="https://${escape(registry.site.hub.host)}/" title="Browse every SciGet webapp catalogue">All catalogues</a>
        <a href="https://github.com/neurodesk/webapps">GitHub</a>
${desktopLink(catalog, standalone)}
        <button class="theme-toggle" type="button" data-neurodesk-theme-toggle aria-label="Use light theme" title="Use light theme">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
          <span data-neurodesk-theme-label>Light</span>
        </button>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero" aria-labelledby="page-title">
      <div class="hero__copy">
        <p class="eyebrow">${escape(catalog.title)}</p>
        <h1 id="page-title">${escape(catalog.heading)}</h1>
        <p class="hero__lede">${escape(catalog.description)}</p>
      </div>
      <aside class="privacy-card" aria-label="Privacy information">
        <div class="privacy-card__icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M12 3 5.5 5.8v5.1c0 4.2 2.7 8.1 6.5 9.5 3.8-1.4 6.5-5.3 6.5-9.5V5.8L12 3Z"/><path d="m9 12 2 2 4-4"/></svg>
        </div>
        <div>${registry.apps.some(app => app.remote_compute)
          ? '<strong>Where your data goes</strong><span>Apps that use a compute server explain what is sent in Privacy.</span>'
          : '<strong>Your data stays with you</strong><span>Processing happens locally on your device.</span>'}</div>
      </aside>
    </section>

    <section class="catalog-controls${tasksOnly ? ' catalog-controls--tasks' : ''}" aria-label="Find a webapp">
      <div class="search-box">
        <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>
        <label class="sr-only" for="app-search">Search webapps</label>
        <input id="app-search" type="search" autocomplete="off" placeholder="${tasksOnly ? 'Search apps or methods…' : 'Search apps or tasks…'}">
        <kbd aria-hidden="true">/</kbd>
        <button id="clear-search" class="clear-search" type="button" hidden>Clear</button>
      </div>${tasksOnly ? '' : renderFacets(registry.apps)}
      <div class="catalog-controls__meta">
        <p id="result-summary"${tasksOnly ? ' class="sr-only"' : ''} aria-live="polite">${totalApps} apps across ${totalCategories} categories</p>
        <div class="filter-chips" role="group" aria-label="Filter by category">
          <button class="filter-chip is-active" type="button" data-category-filter="all" aria-pressed="true">All apps <span>${totalApps}</span></button>
          ${categoryButtons}
        </div>
      </div>
    </section>

    <nav id="recent-apps" aria-label="Recently used apps" hidden>
      <strong>Recently used</strong>
      <div id="recent-links"></div>
      <button type="button" id="clear-recent">Clear history</button>
    </nav>

    <div id="app-catalog" class="catalog" aria-label="Available webapps">${categorySections}
    </div>

    <section id="no-results" class="no-results" hidden>
      <div aria-hidden="true">⌕</div>
      <h2>No apps match these filters</h2>
      <p>${tasksOnly ? 'Try a shorter search term or a different method.' : `Try a broader term, another category, or search for a file format${escape(formatHint)}.`}</p>
      <button id="reset-filters" type="button">${tasksOnly ? 'Clear search and show all apps' : 'Show all apps'}</button>${elsewhereData}
    </section>

${analyticsSection}
  </main>

  <footer class="site-footer">
    <div class="site-footer__inner">
      <p><strong>${escape(catalog.title)}</strong><span>Open, local-first scientific tools that run in your browser.</span></p>
      <nav aria-label="Footer navigation">
        <a href="${escape(brand.home)}">About ${escape(brand.name)}</a>${surfLink}
        <a href="https://${escape(registry.site.hub.host)}/">All catalogues</a>
        <a href="https://lightniing.org/">lightNIIng</a>
        <a href="https://github.com/neurodesk/webapps">View source</a>
      </nav>
    </div>
  </footer>
</body>
</html>`;
}
