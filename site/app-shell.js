import { resolveShellAdapter } from './shell-adapters/index.js';
import { createInfoDialog } from '../packages/components/src/ui/renderInfoDialog.js';

(() => {
  const shellScript = document.querySelector('script[data-neurodesk-app-shell]');
  if (!shellScript) return;

  const metadata = {
    id: shellScript.dataset.appId,
    title: shellScript.dataset.appTitle,
    description: shellScript.dataset.appDescription,
    version: shellScript.dataset.appVersion,
    measurementId: shellScript.dataset.ga4MeasurementId,
    analyticsHref: shellScript.dataset.analyticsHref,
    moreAppsHref: shellScript.dataset.moreAppsHref,
    sourceHref: shellScript.dataset.sourceHref,
    url: shellScript.dataset.appUrl,
    // The catalogue that hosts the app: its name in the privacy text and More Apps link.
    brandName: shellScript.dataset.brandName || 'Neurodesk',
    moreAppsLabel: shellScript.dataset.moreAppsLabel || 'More Neurodesk web apps',
    shell: shellScript.dataset.appShell,
    localMounts: shellScript.dataset.localMounts || document.documentElement.getAttribute('data-neurodesk-local-mounts') || 'enabled',
    standaloneHref: new URL(shellScript.dataset.standaloneHref || 'standalone.json', shellScript.src).href,
    componentsHref: new URL(shellScript.dataset.componentsHref || 'shell-adapters/components/', shellScript.src).href,
  };
  const localMountsDisabled = () => metadata.localMounts === 'disabled'
    || document.documentElement.getAttribute('data-neurodesk-local-mounts') === 'disabled';
  let standaloneStylesReady;

  // Local to this catalogue origin. Never retain a path, query, file or run.
  try {
    const key = 'neurodesk.recentApps';
    const saved = JSON.parse(window.localStorage.getItem(key) || '[]');
    const ids = Array.isArray(saved) ? saved.filter(id => typeof id === 'string' && /^[a-z0-9-]+$/.test(id)) : [];
    if (metadata.id) window.localStorage.setItem(key, JSON.stringify([...new Set([metadata.id, ...ids])].slice(0, 5)));
  } catch {
    // Storage may be denied in an embedded or private session.
  }

  const informationScript = document.querySelector('script[data-neurodesk-app-information]');
  let information = null;
  try { information = informationScript ? JSON.parse(informationScript.textContent) : null; }
  catch (error) { console.warn('Neurodesk app information could not be parsed:', error); }

  const analyticsUrl = new URL(metadata.analyticsHref, document.baseURI);
  import(/* @vite-ignore */ analyticsUrl.href)
    .then(({ initAnalytics }) => initAnalytics(metadata.measurementId))
    .catch((error) => console.warn('Neurodesk page-view analytics could not start:', error));

  import(/* @vite-ignore */ new URL('ui/pageDrop.js', metadata.componentsHref).href)
    .then(({ bindPageDrop }) => bindPageDrop(document))
    .catch((error) => console.warn('Neurodesk page-wide file drop could not start:', error));

  import(/* @vite-ignore */ new URL('ui/memoryCrash.js', metadata.componentsHref).href)
    .then(({ bindMemoryCrashMonitor }) => bindMemoryCrashMonitor(document, { appId: metadata.id }))
    .catch((error) => console.warn('Neurodesk memory crash monitor could not start:', error));

  async function removeStaleWorker() {
    const sw = window.navigator?.serviceWorker;
    if (!sw ||
        document.querySelector('meta[name="neurodesk-runtime-manifest"], script[src*="coi-serviceworker.js"]')) return;
    const scope = new URL('.', window.location.href).href;
    for (const registration of await sw.getRegistrations()) {
      if (registration.scope !== scope) continue;
      const workers = [registration.active, registration.waiting, registration.installing];
      if (workers.some(worker => worker?.scriptURL.endsWith('/coi-serviceworker.js'))) {
        await registration.unregister();
      }
    }
  }

  function cleanup() {
    // Returning visitors may still have this app's old isolation worker.
    removeStaleWorker().catch(error => console.warn('Neurodesk worker cleanup failed:', error));
    // Files passed between apps expire after a few minutes.
    import(/* @vite-ignore */ new URL('handoff/index.js', metadata.componentsHref).href)
      .then(({ sweepHandoffs }) => sweepHandoffs())
      .catch((error) => console.warn('Neurodesk handoff cleanup failed:', error));
  }
  if (window.requestIdleCallback) window.requestIdleCallback(cleanup, { timeout: 3000 });
  else window.setTimeout(cleanup, 1000);

  // Files another app sent here open as a page drop would open them.
  if (/[#&]handoff=/.test(window.location?.hash || '')) {
    import(/* @vite-ignore */ new URL('handoff/receive.js', metadata.componentsHref).href)
      .then(({ receiveHandoff }) => receiveHandoff(document))
      .catch((error) => {
        console.warn('Neurodesk handoff could not be opened:', error);
        const text = document.querySelector('#statusText');
        if (text) text.textContent = 'Could not open the file from the other app. Try sending it again.';
      });
  }

  // A browser's built-in agent reaches the app through WebMCP. Browsers without it load none of that code.
  const modelContext = document.modelContext ?? window.navigator?.modelContext;
  if (modelContext) {
    import(/* @vite-ignore */ new URL('webmcp/page.js', metadata.componentsHref).href)
      .then(({ exposeWebMcp }) => exposeWebMcp(modelContext, document))
      .catch((error) => console.warn('Neurodesk WebMCP tools were not registered:', error));
  }

  const icons = {
    menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
    about: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/></svg>',
    cite: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3.5h12a2 2 0 0 1 2 2V21H7a2 2 0 0 1-2-2V3.5Z"/><path d="M7 17h12M9 7h6"/></svg>',
    privacy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s8-3.8 8-10V5l-8-3-8 3v6c0 6.2 8 10 8 10Z"/></svg>',
    standalone: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>',
    folders: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>',
    support: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.6"/><path d="m5.6 5.6 3.9 3.9M14.5 14.5l3.9 3.9M18.4 5.6l-3.9 3.9M9.5 14.5l-3.9 3.9"/></svg>',
    theme: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    apps: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>',
    ecosystem: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z"/></svg>',
    github: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.86c-2.78.6-3.37-1.18-3.37-1.18-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.53 2.35 1.09 2.92.83.09-.65.35-1.09.64-1.34-2.22-.25-4.56-1.11-4.56-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.64 0 0 .84-.27 2.75 1.02A9.6 9.6 0 0 1 12 6.84a9.6 9.6 0 0 1 2.5.34c1.91-1.29 2.75-1.02 2.75-1.02.55 1.37.2 2.39.1 2.64.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.57 4.93.36.31.68.92.68 1.85V21c0 .27.18.58.69.48A10 10 0 0 0 12 2Z"/></svg>',
  };

  function element(tag, options = {}) {
    const node = document.createElement(tag);
    if (options.className) node.className = options.className;
    if (options.text) node.textContent = options.text;
    if (options.title) node.title = options.title;
    if (options.href) node.href = options.href;
    if (options.html) node.innerHTML = options.html;
    return node;
  }

  function versionLabel(value) {
    const clean = String(value || '').trim();
    return clean.startsWith('v') ? clean : `v${clean}`;
  }

  function createAction(label, icon, onClick) {
    const button = element('button', {
      className: 'nd-app-bar__action',
      title: label,
      html: `${icons[icon]}<span>${label}</span>`,
    });
    button.type = 'button';
    if (onClick) button.addEventListener('click', onClick);
    return button;
  }

  function createControlAction(action, label, icon) {
    const button = createAction(label, icon, () => openAppInformation(action));
    button.dataset.neurodeskShellControl = action;
    return button;
  }

  function createLink(label, icon, href, title) {
    const link = element('a', {
      className: 'nd-app-bar__action',
      title,
      href,
      html: `${icons[icon]}<span>${label}</span>`,
    });
    if (/^https?:/i.test(href)) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    return link;
  }

  // Facts a maintainer needs before they can reproduce a browser-native imaging
  // report: the exact build, the browser, and the two capabilities that decide
  // whether an app runs at all. The page address keeps only origin and path,
  // because app state in a query or fragment can name a user's own files.
  function supportDetails() {
    const { crossOriginIsolated, devicePixelRatio, innerHeight, innerWidth, location, navigator } = window;
    return [
      ['App', `${metadata.title} (${metadata.id})`],
      ['Version', document.querySelector('.nd-app-bar__version')?.textContent || versionLabel(metadata.version)],
      ['Page', `${location.origin}${location.pathname}`],
      ['Browser', navigator.userAgent],
      ['Window', `${innerWidth}x${innerHeight} at ${devicePixelRatio}x`],
      ['Device memory', typeof navigator.deviceMemory === 'number' ? `${navigator.deviceMemory} GB` : 'not reported'],
      ['WebGPU', navigator.gpu ? 'available' : 'unavailable'],
      ['Cross-origin isolated', crossOriginIsolated ? 'yes' : 'no'],
      ['CPU threads', String(navigator.hardwareConcurrency ?? 'unknown')],
    ];
  }

  // One prefilled GitHub issue that serves both a problem report and a feature
  // suggestion. The headings are the questions a maintainer would otherwise
  // have to ask in a follow-up comment.
  function supportIssueHref() {
    const repository = metadata.sourceHref.replace(/\/(?:tree|blob)\/.*$/, '');
    const body = [
      `Thank you for helping improve ${metadata.title}. Fill in the sections that apply and delete the rest.`,
      '',
      '## What happened, or what would you like this app to do?',
      '',
      '',
      '## How can we reproduce the problem?',
      '',
      'Leave this out for a feature suggestion.',
      '',
      '1. ',
      '2. ',
      '3. ',
      '',
      '## What did you expect instead?',
      '',
      '',
      '## Which data were you working with?',
      '',
      'File format, size, and relevant input details (e.g., modality or sequencing platform). Please do not upload identifiable patient data or paste sensitive sample records into issue reports.',
      '',
      '## Browser console output',
      '',
      'Open your browser console, then paste any error messages below.',
      '',
      '```',
      '',
      '```',
      '',
      '## App details',
      '',
      '| Detail | Value |',
      '| --- | --- |',
      ...supportDetails().map(([label, value]) => `| ${label} | ${String(value).replaceAll('|', '\\|')} |`),
      '',
    ].join('\n');
    return `${repository}/issues/new?${new URLSearchParams({ title: `[${metadata.title}] `, body })}`;
  }

  // The href is complete at creation so middle-click and copy-link work. The
  // click rewrite picks up a scientific version the shell synced after the bar.
  function createSupportAction() {
    const link = createLink('Support', 'support', supportIssueHref(), 'Report a problem or suggest a feature on GitHub');
    link.addEventListener('click', () => { link.href = supportIssueHref(); });
    return link;
  }

  function findLegacyControl(action) {
    return document.querySelector(`[data-neurodesk-control="${action}"]`);
  }

  function externalLink(href, label) {
    const link = element('a', { href: String(href ?? ''), text: String(label ?? '') });
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function linkFirstToken(parts, token, href) {
    if (!token) return;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (typeof part !== 'string') continue;
      const index = part.indexOf(token);
      if (index === -1) continue;
      parts.splice(
        i,
        1,
        part.slice(0, index),
        externalLink(href, token),
        part.slice(index + token.length),
      );
      return;
    }
  }

  // The ecosystem sentence with its project name and domain linked. The domain
  // is linked first so the name replacement cannot touch the generated href.
  function ecosystemParagraph() {
    const { ecosystem, ecosystem_name: name, ecosystem_url: url } = information.shared;
    const domain = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
    const parts = [String(ecosystem ?? '')];
    linkFirstToken(parts, domain, url);
    const nameLinked = name && parts.some((part) => typeof part !== 'string' && part.textContent === name);
    if (name && !nameLinked) linkFirstToken(parts, name, url);
    const paragraph = element('p');
    for (const part of parts) {
      if (part) paragraph.append(part);
    }
    return paragraph;
  }

  // Shared About block: what runs under the hood, who builds the web app and
  // the ecosystem the app belongs to. Rendered identically for every app.
  function aboutInformationSection() {
    if (!information) return null;
    const section = element('section', { className: 'nd-app-info' });
    section.dataset.neurodeskAppInfo = 'about';
    const list = element('ul');
    for (const item of information.packages) {
      const li = element('li');
      li.append(externalLink(item.url, item.name), ` · ${item.role}`);
      list.append(li);
    }
    section.append(element('h3', { text: 'Under the hood' }), list, element('h3', { text: 'About this app' }));
    if (information.builders) section.append(element('p', { text: information.builders }));
    section.append(
      element('p', { text: `${information.shared.builder} ${information.execution || information.shared.execution}` }),
      ecosystemParagraph(),
    );
    return section;
  }

  function hasAnalyticsDisclosure(text) {
    const normalized = String(text ?? '').replace(/\s+/g, ' ');
    return /\bgoogle analytics\b/i.test(normalized) && /\bcookies?\b/i.test(normalized);
  }

  // What a browser AI agent can read through the app's WebMCP tools, plus the
  // shared hosting analytics disclosure for apps whose own Privacy dialog omits
  // it: shared, so it closes every Privacy dialog, the app's own included.
  function agentPrivacySection({ includeAnalytics = false } = {}) {
    const showAnalytics = includeAnalytics && !document.documentElement.hasAttribute('data-neurodesk-offline');
    const showLocalMounts = !localMountsDisabled();
    const agents = information?.shared?.agents;
    if (!agents && !showLocalMounts && !showAnalytics) return null;
    const section = element('section', { className: 'nd-app-info' });
    section.dataset.neurodeskAppInfo = 'privacy';
    if (showAnalytics) {
      section.append(
        element('h3', { text: 'Analytics' }),
        element('p', { text: `The ${metadata.brandName} hosting layer records page views only with Google Analytics and sends no custom events. Google Analytics sets cookies to recognise your browser on later visits. It is not loaded when Do Not Track or Global Privacy Control is enabled, and never receives your files or results.` }),
      );
    }
    if (agents) {
      section.append(
        element('h3', { text: 'Recently used apps' }),
        element('p', { text: 'This catalogue stores up to five recent app IDs in this browser. The list contains no file names or data. Use Clear history in the catalogue to remove it.' }),
      );
    }
    if (information?.resultTargets?.length) {
      section.append(
        element('h3', { text: 'Opening a result in another webapp' }),
        element('p', { text: 'Only the file you choose passes to the other app on this site. Your browser stores it locally during the transfer. The receiving app removes the stored copy after reading it. An unclaimed transfer expires after two minutes and is cleared on a later visit.' }),
      );
    }
    if (showLocalMounts) {
      section.append(
        element('h3', { text: 'Local folders' }),
        element('p', { text: 'Mounting a folder keeps files on your device and never uploads them. Folders open read-only unless you explicitly save results to them. Remembering a folder across reloads is opt-in and stores a browser handle on this catalogue origin for its apps; use Forget to remove it. Apps that use a compute server still follow their own execution policy for files you open.' }),
      );
    }
    if (agents) {
      section.append(
        element('h3', { text: 'AI agents in your browser' }),
        element('p', { text: agents }),
      );
    }
    return section;
  }

  function citationNode(item) {
    const card = element('div', { className: 'nd-app-citation' });
    card.append(element('strong', { text: item.title }));
    if (item.code) {
      const code = element('small');
      code.append('Code: ', externalLink(item.code, item.code.replace(/^https?:\/\//, '')));
      card.append(code);
    }
    card.append(element('p', { text: item.reference }));
    if (item.doi) {
      card.append(externalLink(`https://doi.org/${item.doi}`, `DOI: ${item.doi}`));
    } else if (item.url) {
      card.append(externalLink(item.url, item.url.replace(/^https?:\/\//, '')));
    }
    return card;
  }

  // Shared Cite dialog: the web application, every implemented method grouped
  // as in the registry, then the Neurodesk platform paper.
  function citeInformationSection() {
    if (!information) return null;
    const version = document.querySelector('.nd-app-bar__version')?.textContent || versionLabel(metadata.version);
    const self = citationNode({
      title: metadata.title,
      reference: `Neurodesk (${new Date().getFullYear()}). ${metadata.title} (${version}) [Web application]. ${metadata.description}`,
      url: metadata.url || new URL('.', document.baseURI).href,
      code: metadata.sourceHref,
    });
    const groups = new Map();
    for (const item of information.citations) {
      if (!groups.has(item.group)) groups.set(item.group, []);
      groups.get(item.group).push(item);
    }
    const section = element('section', { className: 'nd-app-info' });
    section.dataset.neurodeskAppInfo = 'cite';
    const primary = element('div', { className: 'nd-app-info__primary' });
    primary.append(self);
    section.append(
      primary,
      element('p', { text: `${metadata.title} implements the methods below. Please cite each paper when you use its results.` }),
    );
    for (const [group, items] of groups) {
      section.append(element('h3', { text: group }));
      for (const item of items) section.append(citationNode(item));
    }
    section.append(element('h3', { text: 'Platform' }), citationNode(information.shared.platform_citation));
    return section;
  }

  function fallbackBodyNodes(kind) {
    const displayedVersion = document.querySelector('.nd-app-bar__version')?.textContent || versionLabel(metadata.version);
    if (kind === 'about') {
      const paragraphs = information?.about?.length ? information.about : [metadata.description];
      const nodes = paragraphs.map((text) => element('p', { text }));
      nodes.push(element('p', { text: `This page is running ${displayedVersion}.` }));
      const aboutSection = aboutInformationSection();
      if (aboutSection) nodes.push(aboutSection);
      return nodes;
    }
    if (kind === 'cite') {
      const citeSection = citeInformationSection();
      return [citeSection || element('p', { text: 'Please cite the scientific software, methods, and models used in your analysis. App-specific citation details are available in the documentation and source repository.' })];
    }
    const hostingAnalytics = document.documentElement.hasAttribute('data-neurodesk-offline')
      || hasAnalyticsDisclosure(information?.privacy)
      ? ''
      : ` The ${metadata.brandName} hosting layer records page views only and sends no custom events. It makes no analytics request when Do Not Track or Global Privacy Control is enabled, and never sends your loaded imaging data to Google Analytics. Google Analytics sets cookies to recognise your browser on later visits.`;
    const nodes = [element('p', { text: `Imaging files are processed in your browser unless the app clearly states otherwise.${hostingAnalytics}` })];
    if (information?.privacy) nodes.push(element('p', { text: information.privacy }));
    const privacySection = agentPrivacySection();
    if (privacySection) nodes.push(privacySection);
    return nodes;
  }

  const fallbackDialogs = new Map();

  function openFallbackDialog(kind) {
    const headings = { about: `About ${metadata.title}`, cite: `Cite ${metadata.title}`, privacy: 'Privacy' };
    let info = fallbackDialogs.get(kind);
    if (!info) {
      info = createInfoDialog({
        id: `ndAppDialog-${kind}`,
        className: 'nd-app-dialog',
        panelClass: 'nd-app-dialog__panel',
        headerClass: 'nd-app-dialog__header',
        bodyClass: 'nd-app-dialog__body',
        closeClass: 'nd-app-dialog__close',
        dataset: { dialog: kind },
      });
      fallbackDialogs.set(kind, info);
    }
    const source = createLink('View source on GitHub', 'github', metadata.sourceHref, 'View source on GitHub');
    source.classList.add('nd-app-dialog__source');
    info.open(headings[kind], [...fallbackBodyNodes(kind), source]);
    info.body.scrollTo?.(0, 0);
  }

  const openDialogSelector = 'dialog[open], .modal-overlay.active .modal, .nd-modal-overlay.active .nd-modal, [role="dialog"]:not([hidden])';

  const sharedBlocks = {
    about: aboutInformationSection,
    privacy: (bodyText = '') => agentPrivacySection({
      includeAnalytics: !hasAnalyticsDisclosure(bodyText),
    }),
  };

  // After an app opens its own About or Privacy dialog, append the shared block so the
  // packages, builder, ecosystem and agent statements appear in every app.
  function decorateAppDialog(kind, attempt = 0) {
    if (!sharedBlocks[kind] || !information) return;
    const dialogs = [...document.querySelectorAll(openDialogSelector)]
      .filter((node) => !node.matches('.nd-app-dialog[data-dialog]') && node.checkVisibility?.() !== false);
    const dialog = dialogs.at(-1);
    if (!dialog) { if (attempt < 10) requestAnimationFrame(() => decorateAppDialog(kind, attempt + 1)); return; }
    if (dialog.querySelector(`[data-neurodesk-app-info="${kind}"]`)) return;
    const body = dialog.querySelector('.modal-body, .nd-dialog-body, .nd-modal-body, .dialog-body, [data-dialog-body], .nd-app-dialog__panel') || dialog;
    const section = sharedBlocks[kind](body.textContent || '');
    if (section) body.append(section);
  }

  function ensureWorkspaceStyles() {
    if (!standaloneStylesReady) {
      const existing = document.querySelector('[data-standalone-styles]');
      const styles = existing || element('link');
      standaloneStylesReady = styles.sheet ? Promise.resolve() : new Promise((resolve, reject) => {
        styles.addEventListener('load', resolve, { once: true });
        styles.addEventListener('error', () => {
          styles.remove();
          standaloneStylesReady = null;
          reject(new Error('Workspace stylesheet could not be loaded'));
        }, { once: true });
      });
      if (!existing) {
        styles.rel = 'stylesheet';
        styles.href = new URL('styles/imaging-workspace.css', metadata.componentsHref).href;
        styles.dataset.standaloneStyles = '';
        document.head.append(styles);
      }
    }
    return standaloneStylesReady;
  }

  async function openLocalFolders(options = {}) {
    if (localMountsDisabled()) return;
    try {
      const [{ openShellLocalFolders }] = await Promise.all([
        import(/* @vite-ignore */ new URL('local-mounts/shell.js', metadata.componentsHref).href),
        ensureWorkspaceStyles(),
      ]);
      await openShellLocalFolders({ ...options, document });
    } catch (error) {
      console.error('Local folders dialog could not be loaded', error);
      window.alert('Local folders could not be opened. Please try again.');
    }
  }

  document.addEventListener('nd-open-local-folders', (event) => {
    if (localMountsDisabled()) return;
    void openLocalFolders({
      target: event.detail?.target ?? null,
      trigger: event.detail?.trigger ?? document.activeElement,
      onOpen: event.detail?.onOpen,
      title: event.detail?.title,
    });
  });

  document.addEventListener('nd-open-standalone', (event) => {
    event.preventDefault();
    void openAppInformation('standalone', {
      section: typeof event.detail?.section === 'string' ? event.detail.section : undefined,
      trigger: event.detail?.trigger ?? document.activeElement,
    });
  });

  async function openAppInformation(kind, options = {}) {
    if (kind === 'folders') {
      await openLocalFolders({ trigger: document.activeElement });
      return;
    }
    if (kind === 'standalone') {
      const returnFocus = options.trigger ?? document.activeElement;
      try {
        const response = await fetch(metadata.standaloneHref);
        if (!response.ok) throw new Error(`Standalone catalog: HTTP ${response.status}`);
        const catalog = await response.json();
        const app = catalog.apps[metadata.id];
        const [{ openStandalone }, computeModule] = await Promise.all([
          import(/* @vite-ignore */ new URL('ui/renderStandalone.js', metadata.componentsHref).href),
          (app?.computeServer || app?.pacsGateway)
            ? import(/* @vite-ignore */ new URL('ui/renderComputeServer.js', metadata.componentsHref).href)
            : Promise.resolve(null),
          ensureWorkspaceStyles(),
        ]);
        openStandalone({
          title: metadata.title,
          app,
          scanners: catalog.scanners,
          installed: document.documentElement.hasAttribute('data-neurodesk-offline'),
          renderComputeServer: computeModule?.renderComputeServer,
          section: options.section,
          returnFocus,
        });
      } catch (error) {
        console.error('Standalone information could not be loaded', error);
        window.alert('Standalone downloads could not be loaded. Please try again.');
      }
      return;
    }
    // Cite is always the shared, registry-driven list so every app cites the
    // same way; About keeps app-owned content and gains the shared block.
    if (kind === 'cite' && information) { openFallbackDialog(kind); return; }
    const legacyControl = findLegacyControl(kind);
    if (legacyControl) { legacyControl.click(); decorateAppDialog(kind); }
    else openFallbackDialog(kind);
  }

  function createBar() {
    const bar = element('div', { className: 'nd-app-bar' });
    bar.dataset.neurodeskTopBar = '';
    const identity = element('div', { className: 'nd-app-bar__identity' });
    identity.append(
      element('strong', { className: 'nd-app-bar__title', text: metadata.title }),
      element('span', { className: 'nd-app-bar__description', text: metadata.description }),
      element('span', { className: 'nd-app-bar__version', text: versionLabel(metadata.version) }),
    );
    const navigation = element('nav', { className: 'nd-app-bar__navigation' });
    navigation.setAttribute('aria-label', 'Application navigation');
    const informationActions = [
      createControlAction('about', 'About', 'about'),
      createControlAction('cite', 'Cite', 'cite'),
    ];
    informationActions.push(createControlAction('standalone', 'Standalone', 'standalone'));
    if (!localMountsDisabled()) {
      informationActions.push(createControlAction('folders', 'Folders', 'folders'));
    }
    const privacy = createControlAction('privacy', 'Privacy', 'privacy');
    const execution = information?.execution || information?.shared?.execution;
    if (execution) privacy.setAttribute('aria-description', execution);
    informationActions.push(privacy);
    informationActions.push(createSupportAction());
    navigation.append(
      ...informationActions,
      (() => {
        const toggle = createAction('Light', 'theme');
        toggle.dataset.neurodeskThemeToggle = '';
        toggle.querySelector('span').dataset.neurodeskThemeLabel = '';
        return toggle;
      })(),
      createLink('More Apps', 'apps', metadata.moreAppsHref, metadata.moreAppsLabel),
      createLink('GitHub', 'github', metadata.sourceHref, 'View this app on GitHub'),
    );
    // Move the real actions, keeping their handlers and the shell's control contract.
    // Older browsers keep the full navigation, wrapped onto additional lines.
    const panel = element('div', { className: 'nd-app-bar__menu' });
    if (panel.showPopover && window.matchMedia) {
      const github = navigation.lastElementChild;
      const menu = createAction('Menu', 'menu');
      menu.classList.add('nd-app-bar__disclosure');
      menu.setAttribute('aria-expanded', 'false');
      panel.popover = 'auto';
      menu.popoverTargetElement = panel;
      panel.addEventListener('beforetoggle', event => {
        menu.setAttribute('aria-expanded', String(event.newState === 'open'));
      });
      // Dialog managers remember the focused element when they open. Restore
      // focus to the visible trigger before an action launches its dialog.
      // An app control that opens a dialog through a closed menu keeps its focus.
      panel.addEventListener('click', event => {
        if (!event.target.closest('button, a') || !panel.matches(':popover-open')) return;
        panel.hidePopover();
        menu.focus({ preventScroll: true });
      }, true);
      const narrow = window.matchMedia('(max-width: 1240px)');
      function arrange() {
        if (narrow.matches === navigation.contains(menu)) return;
        if (narrow.matches) {
          panel.replaceChildren(...informationActions, github);
          if (execution) panel.append(element('div', {
            className: 'nd-app-bar__processing',
            text: information.execution ? 'Compute server access. See Privacy for details.' : 'Runs in your browser',
            title: execution,
          }));
          navigation.append(menu, panel);
        } else {
          if (panel.matches(':popover-open')) panel.hidePopover();
          navigation.prepend(...informationActions);
          navigation.append(github);
          menu.remove();
          panel.remove();
        }
      }
      arrange();
      bar.arrangeNavigation = arrange;
    }
    bar.append(identity, navigation);
    return bar;
  }

  function replaceHeader(header) {
    if (!header || header.querySelector(':scope > .nd-app-bar')) return;
    header.dataset.neurodeskTopBarHost = '';
    const bar = createBar();
    const tools = header.querySelector(':scope > .nd-workspace-tools');
    if (tools) bar.prepend(tools);
    header.append(bar);
  }

  function preserveUtilityControls(header, selector) {
    if (!header || header.dataset.neurodeskUtilitiesMoved !== undefined) return;
    const controls = [...header.querySelectorAll(selector)];
    if (controls.length) {
      const utilityBar = element('div', { className: 'nd-app-utility-bar' });
      utilityBar.setAttribute('aria-label', 'Application tools');
      utilityBar.append(...controls);
      header.after(utilityBar);
    }
    header.dataset.neurodeskUtilitiesMoved = '';
    replaceHeader(header);
  }

  function installBars() {
    const shell = resolveShellAdapter(metadata.shell, document);
    shell.managedLinks.forEach((link) => { link.hidden = true; });
    shell.headers.forEach(replaceHeader);
    if (shell.utilities.length && shell.headers[0]) preserveUtilityControls(shell.headers[0], '[data-neurodesk-utility]');
    shell.overlays.forEach((landing) => {
      if (!landing.querySelector(':scope > .nd-app-bar')) { landing.dataset.neurodeskTopBarOverlay = ''; landing.prepend(createBar()); }
    });

    if (document.querySelector('[data-neurodesk-top-bar-host] > .nd-app-bar')) {
      document.querySelectorAll('.nd-app-bar--standalone').forEach((bar) => bar.remove());
    }

    if (!document.querySelector('.nd-app-bar')) {
      const bar = createBar();
      bar.classList.add('nd-app-bar--standalone');
      // A workspace that has not mounted holds the bar's row in the parent of its regions.
      const unmounted = document.querySelector(':not(.nd-imaging-workspace):has(> .nd-imaging-controls):has(> .nd-imaging-viewer)');
      (unmounted ?? document.body).prepend(bar);
    }
  }

  function syncScientificVersion() {
    const candidates = document.querySelectorAll(versionSelector);
    const scientificVersion = [...candidates]
      .filter((candidate) => !candidate.closest('.nd-app-bar'))
      .map((candidate) => candidate.textContent.trim())
      .find((value) => /^v?\d+\.\d+(?:\.\d+)?(?:[-+ (].*)?$/.test(value));
    if (!scientificVersion) return;
    document.querySelectorAll('.nd-app-bar__version').forEach((node) => {
      const next = versionLabel(scientificVersion);
      if (node.textContent !== next) node.textContent = next;
    });
  }

  // Titles differ in length, so no breakpoint fits every app. Action labels outrank the description:
  // a description that would be cut is hidden whole, and labels drop only when the title and version would clip.
  function fitBars() {
    document.querySelectorAll('.nd-app-bar').forEach((bar) => {
      const identity = bar.querySelector('.nd-app-bar__identity');
      if (!identity) return;
      bar.arrangeNavigation?.();
      bar.classList.remove('nd-app-bar--compact', 'nd-app-bar--no-description');
      const clipped = (node) => node && node.scrollWidth > node.clientWidth + 1;
      if (clipped(identity.querySelector('.nd-app-bar__description'))) bar.classList.add('nd-app-bar--no-description');
      if (!bar.querySelector('.nd-app-bar__disclosure') && clipped(identity)) bar.classList.add('nd-app-bar--compact');
    });
  }

  let scheduled = false;
  function refresh() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      installBars();
      syncScientificVersion();
      fitBars();
    });
  }

  const versionSelector = '#appVersion, button[title="View changelog"]';
  // Viewer redraws, progress updates and result lists need no bar measurements.
  // Check both sides of replacements so a framework can remount the whole header.
  const barSelector = [
    '.nd-app-bar', 'header', 'nd-imaging-app-header', '.app-header',
    '[data-neurodesk-top-bar-host]',
    '[data-neurodesk-shell-link]', '[data-neurodesk-control]', versionSelector,
  ].join(', ');
  function affectsBars(record) {
    if (record.type === 'attributes') return true; // Only data-neurodesk-control is observed.
    const target = record.type === 'characterData' ? record.target.parentElement : record.target;
    if (target?.closest(barSelector)) return true;
    for (const nodes of [record.addedNodes, record.removedNodes]) {
      for (const node of nodes) {
        if (node.nodeType === 1 && (node.matches(barSelector) || node.querySelector(barSelector))) return true;
      }
    }
    return false;
  }

  installBars();
  syncScientificVersion();
  fitBars();
  window.addEventListener('resize', refresh);
  // Inter swaps in after the first fit and changes every width the fit measured.
  document.fonts?.addEventListener('loadingdone', refresh);
  new MutationObserver(records => {
    if (!scheduled && records.some(affectsBars)) refresh();
  }).observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-neurodesk-control'],
  });
})();
