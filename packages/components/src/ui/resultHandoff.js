import { createElement } from '../core/dom.js';
import { clearFieldError, showFieldError } from '../core/fieldError.js';
import { fileFormat, inputFormat, materializedResultFile } from '../core/resultFile.js';
import { appPath, sendHandoff } from '../handoff/index.js';
import { renderSidebarSection } from './renderSidebarSection.js';

let nextId = 0;

function destinations(doc, shell) {
  if (!shell?.appId || !shell.appTitle) return [];
  try {
    const info = doc.querySelector('script[data-neurodesk-app-information]');
    const targets = JSON.parse(info?.textContent || '{}').resultTargets;
    if (!Array.isArray(targets) || new URL(doc.baseURI).origin !== doc.location.origin) return [];
    const own = appPath(doc.baseURI);
    return targets.filter(app => typeof app?.path === 'string' && app.path !== own
      && /^[a-z][a-z0-9-]*$/.test(app.path) && typeof app.title === 'string' && Array.isArray(app.formats));
  } catch {
    return [];
  }
}

export function canOpenResult(doc, format) {
  const shell = doc.querySelector('script[data-neurodesk-app-shell]')?.dataset;
  return destinations(doc, shell).some(app => inputFormat(format, app.formats));
}

// Catalogue discovery works even for results that are built by the app's
// download handler. It opens a new tab with just a format, never file data.
function showCatalogLink(list, shell, formats) {
  const doc = list.ownerDocument;
  const inputs = shell?.catalogInputs?.split(' ') ?? [];
  const format = formats.find(value => inputFormat(value, inputs));
  const previous = list.querySelector('.nd-next-apps');
  // A single-app bundle has no catalogue. Desktop blocks new windows.
  if (!format || !shell.moreAppsHref) {
    previous?.remove();
    return;
  }
  const link = previous ?? createElement('a', {
    className: 'nd-next-apps', target: '_blank', rel: 'noopener noreferrer', ownerDocument: doc,
  });
  const url = new URL(shell.moreAppsHref, doc.baseURI);
  url.hash = 'input=' + inputFormat(format, inputs);
  link.href = url.href;
  link.textContent = `Find apps that open ${format} files`;
  if (!previous) list.append(link);
}

// Inspect only the descriptor. A getter (e.g. a registered movie) may encode
// a large file, and must run only after the user explicitly chooses Open.
function choicesFor(rows, targets) {
  const choices = [];
  for (const row of rows) {
    const result = row._result;
    if (!result || result.isInput || Object.getOwnPropertyDescriptor(result, 'handoffFile')?.value === null) continue;
    const file = materializedResultFile(result);
    if (!(file?.stream && file.name) && !Object.getOwnPropertyDescriptor(result, 'file')?.get) continue;
    const format = fileFormat(result);
    const apps = targets.filter(app => inputFormat(format, app.formats) && (!result.canOpenIn || result.canOpenIn(app.path)));
    if (!apps.length) continue;
    const label = row.querySelector('.nd-stage-label');
    const text = label.dataset.format ? `${label.textContent} · ${format}` : label.textContent;
    choices.push({ row, text, format, apps });
  }
  return choices;
}

// Temporarily borrow an idle footer. The app owns its normal cancel
// listener and any later run, even if our storage operation is still ending.
async function openResult({ row, format }, target, source, controller) {
  const doc = row.ownerDocument;
  const progress = doc[Symbol.for('neurodesk.progressManager')];
  if (progress?.isRunActive() || doc.querySelector('#cancelButton:not([hidden]):enabled')) {
    throw new Error('Wait for the current task to finish before opening a result.');
  }
  const { signal } = controller;
  const cancel = () => controller.abort();
  const stop = event => {
    event.stopImmediatePropagation();
    cancel();
  };
  // Some legacy owners clear the list with replaceChildren() directly.
  const observer = new doc.defaultView.MutationObserver(() => {
    if (!row.isConnected) cancel();
  });
  observer.observe(row.parentNode, { childList: true });
  const cancelButton = progress?.cancelElement;
  cancelButton?.addEventListener('click', stop, true);
  doc.defaultView.addEventListener('pagehide', cancel);
  doc.addEventListener('change', cancel, true);
  doc.addEventListener('drop', cancel, true);
  doc.addEventListener('nd-example-status', cancel, true);
  progress?.begin(`Opening in ${target.title}…`);
  const timer = progress?.timer;
  let sent = false;
  try {
    const file = row._result.handoffFile ?? row._result.file;
    if (!file?.stream || fileFormat({ file }) !== format) throw new Error('Result unavailable');
    await sendHandoff({ document: doc, target: target.path, source, files: [file], signal });
    sent = true;
  } catch (error) {
    const reason = error?.cause?.name === 'QuotaExceededError'
      ? 'Browser storage is full. Download this file instead.'
      : 'Could not open this file. Try again or download it.';
    throw new Error(reason, { cause: error });
  } finally {
    observer.disconnect();
    cancelButton?.removeEventListener('click', stop, true);
    doc.defaultView.removeEventListener('pagehide', cancel);
    doc.removeEventListener('change', cancel, true);
    doc.removeEventListener('drop', cancel, true);
    doc.removeEventListener('nd-example-status', cancel, true);
    if (progress && progress.timer === timer) {
      if (signal.aborted) progress.reset('Cancelled');
      else progress.end(sent ? `Sent to ${target.title}` : 'Could not open result', { success: sent });
    }
  }
}

export function renderResultHandoff(list, rows, previous) {
  const doc = list.ownerDocument;
  const shell = doc.querySelector('script[data-neurodesk-app-shell]')?.dataset;
  const targets = destinations(doc, shell);
  let choices = targets.length ? choicesFor(rows, targets) : [];
  previous?.cancel();
  if (!choices.length) {
    previous?.root.remove();
    if (shell?.catalogInputs) {
      showCatalogLink(list, shell, rows.filter(row => !row._result?.isInput).map(row => fileFormat(row._result)));
    }
    return null;
  }
  // The list reuses rows during edits. Keep the disclosure, keyboard focus
  // and selections, and resolve the current file from its row at click time.
  if (previous?.root.parentElement === list && previous.update(choices)) return previous;
  const id = `nd-handoff-${++nextId}`;
  const make = (tag, props, children) => createElement(tag, { ...props, ownerDocument: doc }, children);
  const field = (text, select) => make('div', { className: 'nd-field' }, [
    make('label', { text, for: select.id }), select,
  ]);
  const option = (value, text) => make('option', { value, text });
  const result = make('select', { id: id + '-result' }, choices.map(({ row, text }) => option(row.dataset.stage, text)));
  const app = make('select', { id: id + '-app' });
  const hint = make('p', {
    className: 'nd-hint', id: id + '-hint',
    text: 'Only the selected file opens. Download other results you want to keep first.',
  });
  const open = make('button', {
    type: 'button', className: 'nd-btn nd-btn-secondary', 'aria-describedby': hint.id, text: 'Open in this tab',
  });
  const { root } = renderSidebarSection({
    title: 'Open in another webapp',
    collapsed: true,
    content: [
      choices.length > 1 ? field('Result', result) : make('span', { className: 'nd-label', text: choices[0].text }),
      field('App', app), hint, open,
    ],
  }, doc);
  root.classList.add('nd-result-handoff');
  let pending;
  let enabled = true;
  const selected = () => choices[result.selectedIndex];
  const cancel = () => pending?.abort();
  function sync() {
    result.disabled = app.disabled = !enabled || Boolean(pending);
    open.disabled = app.disabled || !app.value;
  }
  function updateApps() {
    clearFieldError(app);
    const { apps, format } = selected();
    showCatalogLink(list, shell, [format]);
    app.replaceChildren(...apps.map(target => option(target.path, target.title)));
    if (apps.length > 1) {
      app.prepend(option('', 'Choose an app…'));
      app.value = '';
    }
    sync();
  }
  result.addEventListener('change', updateApps);
  app.addEventListener('change', sync);

  open.addEventListener('click', async () => {
    const choice = selected();
    const target = choice.apps.find(target => target.path === app.value);
    if (!target || open.disabled || pending || !root.isConnected || !choice.row.isConnected) return;
    clearFieldError(app);
    pending = new AbortController();
    sync();
    let failure;
    try {
      const source = { app: shell.appId, title: shell.appTitle };
      await openResult(choice, target, source, pending);
    } catch (error) {
      if (!pending.signal.aborted) failure = error.message;
    }
    pending = null;
    sync();
    if (failure) showFieldError(app, failure);
  });

  if (previous?.root.parentElement === list) previous.root.replaceWith(root);
  else list.insertBefore(root, list.querySelector('.nd-next-apps'));
  updateApps();
  return {
    root,
    cancel,
    update(next) {
      if (next.length !== choices.length || next.some(({ row, format, text, apps }, i) =>
        row.dataset.stage !== choices[i].row.dataset.stage || format !== choices[i].format || text !== choices[i].text
        || apps.length !== choices[i].apps.length || apps.some((app, j) => app.path !== choices[i].apps[j].path))) return false;
      choices = next;
      return true;
    },
    setEnabled(value) {
      enabled = value;
      if (!value) cancel();
      sync();
    },
  };
}
