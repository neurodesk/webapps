import { createElement } from '../core/dom.js';
import { createInfoDialog, renderCommand } from './renderInfoDialog.js';

const platforms = {
  'macos-arm64': 'macOS · Apple silicon',
  'macos-x64': 'macOS · Intel',
  'windows-x64': 'Windows · x64',
  'linux-x64': 'Linux · x64',
};

const SCANNER_ORDER = ['openrecon', 'pride', 'signaworks'];
const SCANNER_TARGETS = {
  pride: 'windows-x64',
  signaworks: 'linux-x64',
};
const SCANNER_CATALOG_URL = 'https://github.com/neurodesk/webapps/releases/tag/scanner-catalog';

const DEFAULT_SCANNERS = {
  openrecon: {
    vendor: 'Siemens Healthineers',
    platform: 'OpenRecon',
    repository: 'neurodesk/openrecon',
    exchangeUrl: 'https://webclient.us.api.teamplay.siemens-healthineers.com/c2p',
    guideUrl: 'https://github.com/neurodesk/openrecon/',
  },
  pride: {
    vendor: 'Philips',
    platform: 'PRIDE',
    repository: 'neurodesk/pride',
    guideUrl: 'https://github.com/neurodesk/pride#readme',
    catalogUrl: SCANNER_CATALOG_URL,
  },
  signaworks: {
    vendor: 'GE HealthCare',
    platform: 'SIGNAWorks',
    repository: 'neurodesk/gedataapps',
    guideUrl: 'https://github.com/neurodesk/gedataapps#readme',
    catalogUrl: SCANNER_CATALOG_URL,
  },
};

function archiveBasename(url) {
  if (typeof url !== 'string') return null;
  const last = url.split('/').at(-1);
  return last && /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:zip|tar\.gz)$/.test(last) ? last : null;
}

function scannerInstallCommand(platformId, archiveName, meta) {
  if (!archiveName) return null;
  if (platformId === 'signaworks') {
    return [
      'sudo /opt/gehc/mr_neurodesk_dataapps/run_ge_dataapp \\',
      `  --install-archive ${archiveName} \\`,
      '  --catalog scanner-catalog.json \\',
      '  --catalog-sig scanner-catalog.json.sig \\',
      '  --register',
    ].join('\n');
  }
  if (platformId === 'pride') {
    const toolsDir = meta?.adapter ? null : meta?.toolsBundle?.toolsDir;
    const prefix = toolsDir ? `.\\${toolsDir}\\` : '.\\';
    return [
      `${prefix}pride-runner.exe install ${archiveName} \``,
      '  --install-root E:\\Research\\PRIDE `',
      '  --xml-dir E:\\Research\\PRIDE\\packageconfiguration `',
      '  --catalog scanner-catalog.json `',
      '  --catalog-sig scanner-catalog.json.sig `',
      `  --dcm2niix ${prefix}dcm2niix.exe \``,
      `  --trampoline ${prefix}pride-launch.pl`,
    ].join('\n');
  }
  return null;
}

function filterUserCommands(text) {
  return text?.split('\n').filter(line => !/sha256|sha-256|shasum|get-filehash/i.test(line)).join('\n');
}

export function openStandalone({
  title,
  app,
  scanners = DEFAULT_SCANNERS,
  installed = false,
  renderComputeServer,
  section: targetSection,
  returnFocus,
}, doc = globalThis.document) {
  const content = doc.createElement('div');
  const element = (tag, text, attributes = {}) => createElement(tag, { text, ...attributes, ownerDocument: doc });
  const section = (id, heading, description) => {
    const root = element('section', undefined, { className: 'nd-dialog-section', 'aria-labelledby': id });
    root.append(element('h3', heading, { id }));
    if (description) root.append(element('p', description));
    content.append(root);
    return root;
  };
  const command = (parent, id, text) => parent.append(renderCommand({ id, command: text }, doc).root);
  const addDownload = (root, download, id) => {
    const row = element('div', undefined, { className: 'nd-download-option' });
    const label = `${title} command line · ${platforms[download.platform] || download.platform}`;
    const size = !download.bytes ? '' : ` · ${(download.bytes / 1e6).toFixed(0)} MB`;
    row.append(element('h4', `${label}${size}`));
    row.append(element('a', 'Download', { href: download.url }));
    // Integrity metadata stays in the release catalog, outside the user flow.
    const instructions = filterUserCommands(download.command);
    if (instructions) {
      const details = element('details');
      details.append(element('summary', download.url.endsWith('.pkg') ? 'Install and run' : 'Extract and run'));
      command(details, `install-${id}`, instructions);
      row.append(details);
    }
    root.append(row);
  };
  if (app.computeServer) {
    if (typeof renderComputeServer !== 'function') {
      throw new Error(`Compute server renderer is required for ${title}`);
    }
    renderComputeServer({ title, app, installed, section, element, command }, doc);
  }
  if (installed) content.append(element('p', 'Installed application. Models download when first used, unless a model pack is installed.'));
  if (app.containers.length) {
    const root = section('standalone-neurodesk', 'Neurodesk containers');
    for (const container of app.containers) {
      root.append(element('h4', container.label));
      if (container.dockerImage) {
        const row = element('p');
        row.append(element('a', container.dockerLabel || 'Docker Hub', { href: container.url }));
        root.append(row);
        command(root, `docker-${container.id}`, `docker pull ${container.dockerImage}`);
      }
      if (container.apptainerUrl) {
        const row = element('p');
        row.append(element('a', 'Download Apptainer image', { href: container.apptainerUrl }));
        root.append(row);
        command(root, `apptainer-${container.id}`, `curl -fLO ${container.apptainerUrl}`);
      }
    }
  }
  const appScanners = app.scanners ?? null;
  const activeScanners = appScanners ? SCANNER_ORDER.filter(id => Boolean(appScanners[id])) : [];
  if (activeScanners.length) {
    const root = section('standalone-scanners', 'MRI scanner console',
      'Run directly on supported MRI scanner consoles.');
    for (const id of activeScanners) {
      const entry = appScanners[id];
      const meta = { ...DEFAULT_SCANNERS[id], ...(scanners?.[id] ?? {}) };
      const row = element('div', undefined, { className: 'nd-download-option' });
      if (id === 'openrecon') {
        row.append(element('h4', `${meta.vendor} · ${meta.platform}`));
        const related = entry.relationship === 'related' ? ' Related scanner implementation.' : '';
        row.append(element('p', `Run the ${entry.label} container on the MRI scanner console with OpenRecon.${related}`));
        const download = element('p');
        download.append(doc.createTextNode('Download the official OpenRecon package from the '),
          element('a', 'Siemens teamplay C2P exchange', { href: meta.exchangeUrl }),
          doc.createTextNode('.'));
        const build = element('p');
        build.append(doc.createTextNode('Or build it using '),
          element('a', meta.repository, { href: meta.guideUrl }),
          doc.createTextNode(' with the '),
          element('a', `${entry.label} recipe`, { href: `https://github.com/${meta.repository}/tree/main/recipes/${entry.recipe}` }),
          doc.createTextNode('.'));
        row.append(download, build);
      } else if (entry.distribution === 'adapter-and-cli') {
        const target = SCANNER_TARGETS[id];
        const cliDownload = (app.downloads ?? []).find((item) => item.kind === 'cli' && item.platform === target);
        const archiveName = archiveBasename(cliDownload?.url);
        const adapter = meta.adapter;
        const toolsBundle = !adapter ? meta.toolsBundle : null;
        const platformText = target ? ` · ${platforms[target] || target}` : '';
        row.append(element('h4', `${meta.vendor} · ${meta.platform}${platformText}`));
        if (id === 'pride') {
          row.append(element('p', 'Requires Philips PRIDE with EFO key (research use). Install the Windows CLI below.'));
        } else {
          row.append(element('p', `Install the ${meta.vendor} ${meta.platform} adapter, then register the Linux CLI below.`));
        }
        const links = element('p');
        const linkParts = [];
        if (adapter?.url) {
          const adapterSize = adapter.bytes ? ` (${Math.max(1, Math.round(adapter.bytes / 1e6))} MB)` : '';
          linkParts.push(element('a', `Download adapter${adapterSize}`, { href: adapter.url }));
        } else if (toolsBundle?.url) {
          const toolsSize = toolsBundle.bytes ? ` (${Math.max(1, Math.round(toolsBundle.bytes / 1e6))} MB)` : '';
          linkParts.push(element('a', `Download PRIDE tools${toolsSize}`, { href: toolsBundle.url }));
        }
        if (meta.releaseUrl) linkParts.push(element('a', `${meta.platform}${meta.tag ? ` ${meta.tag}` : ''} release`, { href: meta.releaseUrl }));
        if (meta.catalogUrl) linkParts.push(element('a', 'Signed scanner catalog', { href: meta.catalogUrl }));
        if (meta.guideUrl) linkParts.push(element('a', 'Installation guide', { href: meta.guideUrl }));
        for (const [index, node] of linkParts.entries()) {
          if (index) links.append(doc.createTextNode(' · '));
          links.append(node);
        }
        row.append(links);
        const setupArchive = adapter ?? toolsBundle;
        const setupInstructions = filterUserCommands(setupArchive?.command);
        const installInstructions = filterUserCommands(scannerInstallCommand(id, archiveName, meta));
        if (setupInstructions || installInstructions) {
          const details = element('details');
          details.append(element('summary', 'Install on scanner'));
          const archiveNote = archiveName
            ? `Download this app’s untouched ${platforms[target] || target} CLI archive (${archiveName}) from Command line below together with scanner-catalog.json and scanner-catalog.json.sig from the signed scanner catalog.`
            : `Download this app’s untouched ${platforms[target] || target} CLI archive from Command line below together with scanner-catalog.json and scanner-catalog.json.sig from the signed scanner catalog.`;
          const modelNote = cliDownload?.modelsIncluded === false
            ? ' Models are not bundled in this archive and download on first use.'
            : '';
          details.append(element('p', `${archiveNote}${modelNote}`));
          if (setupInstructions) {
            const setupHeading = adapter
              ? `1. Install the ${meta.vendor} ${meta.platform} adapter once:`
              : `1. Extract the PRIDE tools archive to obtain ${toolsBundle.toolsDir}\\pride-runner.exe, dcm2niix.exe and pride-launch.pl:`;
            details.append(element('p', setupHeading));
            command(details, `scanner-adapter-${id}`, setupInstructions);
          }
          if (installInstructions) {
            const folderHint = adapter && id === 'pride'
              ? '2. From the extracted adapter folder (see the installation guide if paths differ), install the CLI archive:'
              : `${setupInstructions ? '2. From the folder holding' : 'From the folder holding'} the CLI archive and signed scanner catalog files:`;
            details.append(element('p', folderHint));
            command(details, `scanner-${id}`, installInstructions);
          }
          row.append(details);
        }
      } else {
        const download = entry.download;
        const platformText = download?.platform ? ` · ${platforms[download.platform] || download.platform}` : '';
        const size = download?.bytes ? ` · ${(download.bytes / 1e6).toFixed(0)} MB` : '';
        row.append(element('h4', `${meta.vendor} · ${meta.platform}${platformText}${size}`));
        if (entry.relationship === 'related') {
          row.append(element('p', `Related scanner implementation (${entry.label}) for ${meta.vendor} ${meta.platform}.`));
        }
        const links = element('p');
        const linkParts = [];
        if (download?.url) linkParts.push(element('a', 'Download', { href: download.url }));
        if (meta.releaseUrl) linkParts.push(element('a', `${meta.platform}${meta.tag ? ` ${meta.tag}` : ''} release`, { href: meta.releaseUrl }));
        if (meta.guideUrl) linkParts.push(element('a', 'Installation guide', { href: meta.guideUrl }));
        for (const [index, node] of linkParts.entries()) {
          if (index) links.append(doc.createTextNode(' · '));
          links.append(node);
        }
        row.append(links);
        const instructions = filterUserCommands(download?.command);
        if (instructions) {
          const details = element('details');
          details.append(element('summary', 'Extract and install'));
          command(details, `scanner-${id}`, instructions);
          row.append(details);
        }
      }
      root.append(row);
    }
  }
  // Only this app's own command line: the all-apps desktop suite is linked from the catalog page.
  const downloads = app.downloads;
  if (downloads.length) {
    // External command lines state their own prerequisites, and model-free command lines
    // omit modelsIncluded so no misleading model note is shown.
    const models = app.commandLine || downloads.every(download => download.modelsIncluded === undefined)
      ? ''
      : downloads.every(download => download.modelsIncluded === true)
        ? ' Models are included.'
        : ' Models download when first used.';
    const root = section('standalone-downloads', 'Command line', `Download the archive for your platform.${models}`);
    if (app.commandLine) {
      for (const note of app.commandLine.notes) root.append(element('p', note));
      const links = element('p');
      for (const [index, link] of app.commandLine.links.entries()) {
        if (index) links.append(doc.createTextNode(' · '));
        links.append(element('a', link.label, { href: link.url }));
      }
      root.append(links);
    }
    for (const [index, download] of downloads.entries()) addDownload(root, download, `platform-${index}`);
  }
  if (app.pacsGateway) {
    if (typeof renderComputeServer !== 'function') {
      throw new Error(`Compute server renderer is required for ${title}`);
    }
    renderComputeServer({ title, app, installed, section, element, command }, doc);
  }
  if (!downloads.length && !app.computeServer && !app.pacsGateway && !activeScanners.length && !installed) {
    content.append(element('p', 'Standalone downloads have not been published yet.'));
  }
  doc.getElementById('neurodeskStandaloneDialog')?.remove();
  const dialog = createInfoDialog({ id: 'neurodeskStandaloneDialog' }, doc);
  dialog.open(`${title} · Standalone`, content, { wide: true, section: targetSection, returnFocus });
  return dialog;
}
