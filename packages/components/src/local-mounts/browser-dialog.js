// Shared local folder browser & mount manager dialog.
// Rendered as a body-level `dialog.nd-dialog.nd-dialog-wide` via `createInfoDialog`
// (outside `.nd-app-bar` and never `.nd-app-dialog`) so trusted user interactions
// are captured by `site/theme.js` and cleanly touch/end active WebMCP examinations.

import { clearElement, createElement } from '../core/dom.js';
import { createInfoDialog } from '../ui/renderInfoDialog.js';
import { openFilesInPage, primaryInput } from '../ui/pageDrop.js';
import { getSharedLocalMounts } from './manager.js';
import { formatFileSize } from './paths.js';
import { localMountsPolicy } from './schema.js';

const DIALOG_ID = 'ndLocalFoldersDialog';
const DIALOG_CONTROLLER_KEY = Symbol.for('neurodesk.localFoldersDialog');
const FILE_PAGE_SIZE = 200;
const FILTER_DEBOUNCE_MS = 120;

function statusLabel(entry) {
  if (entry.state === 'mounted') {
    return entry.kind === 'file-list' ? 'Snapshot (RO)' : 'Read-Only';
  }
  if (entry.state === 'unmounted') return 'Unmounted';
  if (entry.state === 'needs-permission') return 'Needs permission';
  return 'Unavailable';
}

export function createLocalFoldersDialog(options = {}) {
  const doc = options.document ?? globalThis.document;
  const view = doc.defaultView ?? globalThis.window;
  const manager = options.manager ?? getSharedLocalMounts(view);
  const dialog = createInfoDialog({ id: DIALOG_ID }, doc);
  dialog.root.classList.add('nd-local-mounts-dialog');

  let activeAlias = null;
  let currentPath = '';
  let currentEntries = Object.assign([], { truncated: false });
  let filterText = '';
  let filterTimer = null;
  let visibleLimit = FILE_PAGE_SIZE;
  const selectedPaths = new Set();
  let busyController = null;
  let listEpoch = 0;
  let openOptions = {};
  let returnFocusTo = null;
  let messageText = '';
  let messageTone = 'info';

  const container = createElement('div', { className: 'nd-lm', ownerDocument: doc });
  const toolbar = createElement('div', { className: 'nd-lm-toolbar', ownerDocument: doc });
  const mountButton = createElement('button', {
    type: 'button',
    className: 'nd-btn nd-btn-secondary nd-btn-sm',
    text: 'Mount folder…',
    ownerDocument: doc,
  });
  const rememberId = `${DIALOG_ID}Remember`;
  const rememberInput = createElement('input', {
    type: 'checkbox',
    id: rememberId,
    ownerDocument: doc,
  });
  const rememberLabel = createElement('label', {
    className: 'nd-lm-remember',
    for: rememberId,
    ownerDocument: doc,
  }, [rememberInput, 'Remember on this site']);

  const capabilityHint = createElement('p', {
    className: 'nd-hint nd-lm-hint',
    ownerDocument: doc,
  });

  const statusLine = createElement('p', {
    className: 'nd-lm-status',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
    ownerDocument: doc,
  });

  const mountsList = createElement('div', {
    className: 'nd-lm-mounts',
    'aria-label': 'Mounted and remembered folders',
    ownerDocument: doc,
  });

  const explorer = createElement('div', { className: 'nd-lm-explorer', hidden: true, ownerDocument: doc });
  const explorerHeader = createElement('div', { className: 'nd-lm-explorer-header', ownerDocument: doc });
  const breadcrumbs = createElement('nav', {
    className: 'nd-lm-breadcrumbs',
    'aria-label': 'Folder path',
    ownerDocument: doc,
  });
  const filterInput = createElement('input', {
    type: 'search',
    className: 'nd-lm-filter',
    placeholder: 'Filter files…',
    'aria-label': 'Filter files in current folder',
    autocomplete: 'off',
    ownerDocument: doc,
  });
  explorerHeader.append(breadcrumbs, filterInput);

  const fileList = createElement('div', {
    className: 'nd-lm-files',
    role: 'region',
    'aria-label': 'Folder contents',
    ownerDocument: doc,
  });

  const explorerActions = createElement('div', { className: 'nd-lm-actions', ownerDocument: doc });
  const openSelectedBtn = createElement('button', {
    type: 'button',
    className: 'nd-btn nd-btn-primary nd-btn-sm',
    text: 'Open selected',
    ownerDocument: doc,
  });
  const openFolderBtn = createElement('button', {
    type: 'button',
    className: 'nd-btn nd-btn-secondary nd-btn-sm',
    text: 'Open current folder',
    ownerDocument: doc,
  });
  const cancelBusyBtn = createElement('button', {
    type: 'button',
    className: 'nd-btn nd-btn-secondary nd-btn-sm',
    text: 'Cancel',
    hidden: true,
    ownerDocument: doc,
  });
  explorerActions.append(openSelectedBtn, openFolderBtn, cancelBusyBtn);
  explorer.append(explorerHeader, fileList, explorerActions);

  toolbar.append(mountButton, rememberLabel);
  container.append(toolbar, capabilityHint, statusLine, mountsList, explorer);

  function setStatus(text, tone = 'info') {
    messageText = text || '';
    messageTone = tone;
    statusLine.textContent = messageText;
    statusLine.hidden = !messageText;
    statusLine.dataset.tone = messageTone;
  }

  function hasRecipient() {
    if (typeof openOptions.onOpen === 'function') return true;
    if (openOptions.target) return Boolean(openOptions.target.isConnected && !openOptions.target.disabled);
    return Boolean(primaryInput(doc));
  }

  function clearFilterTimer() {
    if (filterTimer !== null) {
      clearTimeout(filterTimer);
      filterTimer = null;
    }
  }

  function restoreDialogFocus(preferredSelector = '') {
    if (!dialog.root.open) return;
    if (doc.activeElement && dialog.root.contains(doc.activeElement) && doc.activeElement !== dialog.root) {
      return;
    }
    const preferred = preferredSelector ? dialog.root.querySelector(preferredSelector) : null;
    const fallback = preferred && !preferred.disabled
      ? preferred
      : dialog.root.querySelector('button:not(:disabled):not([hidden]), input:not(:disabled):not([hidden])');
    if (fallback && typeof fallback.focus === 'function') {
      fallback.focus({ preventScroll: true });
    }
  }

  function cancelBusy() {
    if (busyController) {
      busyController.abort();
      busyController = null;
    }
    cancelBusyBtn.hidden = true;
    syncActionButtons();
  }

  function syncCapability() {
    const cap = manager.capability;
    rememberLabel.hidden = cap !== 'fsa' || !manager.persistentHandles;
    mountButton.disabled = cap === 'none';
    if (cap === 'fsa') {
      capabilityHint.textContent = 'Folders open read-only without copying files. Opt in to remember across reloads.';
    } else if (cap === 'file-list') {
      capabilityHint.textContent = 'Read-only session snapshot in this browser (files stay local and are not uploaded).';
    } else {
      capabilityHint.textContent = 'Local folder selection is unavailable in this browser.';
    }
  }

  function syncActionButtons() {
    const busy = Boolean(busyController);
    const canOpen = hasRecipient();
    const selectedCount = selectedPaths.size;
    openSelectedBtn.hidden = !canOpen;
    openFolderBtn.hidden = !canOpen;
    openSelectedBtn.textContent = selectedCount > 0 ? `Open selected (${selectedCount})` : 'Open selected';
    openSelectedBtn.disabled = busy || !activeAlias || selectedCount === 0;
    openFolderBtn.disabled = busy || !activeAlias;
    cancelBusyBtn.hidden = !busy;
    mountButton.disabled = busy || manager.capability === 'none';
    for (const btn of mountsList.querySelectorAll('button[data-action="browse"]')) {
      btn.disabled = busy || btn.dataset.isCurrent === 'true';
    }
    for (const btn of fileList.querySelectorAll('button[data-action="open-entry"]')) {
      btn.disabled = busy;
    }
  }

  function isOperationStillValid(controller, targetAlias, targetMountId) {
    if (controller.signal.aborted || !dialog.root.open) return false;
    if (activeAlias !== targetAlias) return false;
    const current = manager.getActive(targetAlias);
    return Boolean(current && current.info.mountId === targetMountId);
  }

  function renderMounts() {
    const entries = manager.entries();
    const hadFocusInMounts = Boolean(doc.activeElement && mountsList.contains(doc.activeElement));
    const focusedCardAlias = hadFocusInMounts
      ? doc.activeElement.closest('.nd-lm-mount-card')?.dataset?.mountAlias || ''
      : '';
    clearElement(mountsList);

    if (activeAlias && !entries.some((entry) => entry.state === 'mounted' && entry.alias === activeAlias)) {
      activeAlias = null;
      currentPath = '';
      currentEntries = Object.assign([], { truncated: false });
      selectedPaths.clear();
    }
    if (!activeAlias) {
      const firstMounted = entries.find((entry) => entry.state === 'mounted');
      if (firstMounted) {
        activeAlias = firstMounted.alias;
        currentPath = '';
        void loadDirectory(activeAlias, '');
      }
    }

    if (!entries.length) {
      mountsList.append(createElement('p', {
        className: 'nd-empty-state',
        text: 'No folders mounted yet.',
        ownerDocument: doc,
      }));
      explorer.hidden = true;
      syncActionButtons();
      if (hadFocusInMounts) restoreDialogFocus();
      return;
    }

    const busy = Boolean(busyController);
    for (const entry of entries) {
      const card = createElement('div', {
        className: 'nd-lm-mount-card',
        dataset: {
          mountAlias: entry.alias,
          mountState: entry.state,
          active: entry.state === 'mounted' && entry.alias === activeAlias ? 'true' : 'false',
        },
        ownerDocument: doc,
      });

      const header = createElement('div', { className: 'nd-lm-mount-head', ownerDocument: doc });
      const title = createElement('strong', { className: 'nd-lm-mount-name', text: entry.label, ownerDocument: doc });
      const badge = createElement('span', { className: 'nd-lm-badge', text: statusLabel(entry), ownerDocument: doc });
      header.append(title, badge);
      card.append(header);

      if (entry.hasGitAnnex) {
        card.append(createElement('p', {
          className: 'nd-lm-warn',
          text: 'git-annex / DataLad detected: symlinked payloads may not be readable by the browser.',
          ownerDocument: doc,
        }));
      }
      if (entry.reason && entry.state !== 'mounted') {
        card.append(createElement('p', { className: 'nd-hint', text: entry.reason, ownerDocument: doc }));
      }

      const buttons = createElement('div', { className: 'nd-lm-mount-actions', ownerDocument: doc });
      if (entry.state === 'mounted') {
        const isCurrent = entry.alias === activeAlias;
        const browseBtn = createElement('button', {
          type: 'button',
          className: 'nd-btn nd-btn-secondary nd-btn-sm',
          text: isCurrent ? 'Browsing' : 'Browse',
          disabled: busy || isCurrent,
          dataset: { action: 'browse', isCurrent: String(isCurrent) },
          ownerDocument: doc,
          onclick: () => {
            if (busyController) return;
            activeAlias = entry.alias;
            currentPath = '';
            selectedPaths.clear();
            clearFilterTimer();
            filterText = '';
            filterInput.value = '';
            visibleLimit = FILE_PAGE_SIZE;
            renderMounts();
            void loadDirectory(entry.alias, '', { restoreFocus: true });
          },
        });
        buttons.append(browseBtn);

        if (entry.kind === 'fsa' && !entry.remembered && manager.persistentHandles) {
          buttons.append(createElement('button', {
            type: 'button',
            className: 'nd-btn nd-btn-secondary nd-btn-sm',
            text: 'Remember',
            'aria-label': `Remember ${entry.label}`,
            ownerDocument: doc,
            onclick: async () => {
              try {
                await manager.rememberActive(entry.alias);
                setStatus(`Remembered "${entry.label}" on this site.`);
                restoreDialogFocus();
              } catch (error) {
                setStatus(error?.message ?? 'Could not remember folder.', 'error');
              }
            },
          }));
        }

        buttons.append(createElement('button', {
          type: 'button',
          className: 'nd-btn nd-btn-secondary nd-btn-sm',
          text: 'Unmount',
          'aria-label': `Unmount ${entry.label}`,
          ownerDocument: doc,
          onclick: async () => {
            cancelBusy();
            try {
              await manager.unmount(entry.alias);
              setStatus(`Unmounted "${entry.label}".`);
            } catch (error) {
              setStatus(error?.message ?? 'Could not unmount folder.', 'error');
            }
            restoreDialogFocus();
          },
        }));
      } else if (entry.savedId) {
        buttons.append(createElement('button', {
          type: 'button',
          className: 'nd-btn nd-btn-secondary nd-btn-sm',
          text: 'Reconnect',
          'aria-label': `Reconnect ${entry.label}`,
          ownerDocument: doc,
          onclick: async () => {
            try {
              const mounted = await manager.reconnect(entry.savedId);
              activeAlias = mounted.alias;
              currentPath = '';
              selectedPaths.clear();
              visibleLimit = FILE_PAGE_SIZE;
              setStatus(`Reconnected "${mounted.label}" (read-only).`);
              void loadDirectory(mounted.alias, '', { restoreFocus: true });
            } catch (error) {
              setStatus(error?.message ?? 'Could not reconnect folder.', 'error');
            }
          },
        }));
      }

      if (entry.savedId) {
        buttons.append(createElement('button', {
          type: 'button',
          className: 'nd-btn nd-btn-secondary nd-btn-sm',
          text: 'Forget',
          'aria-label': `Forget ${entry.label}`,
          ownerDocument: doc,
          onclick: async () => {
            cancelBusy();
            try {
              await manager.forget(entry.savedId);
              setStatus(`Removed "${entry.label}" from remembered folders.`);
            } catch (error) {
              setStatus(error?.message ?? 'Could not forget folder.', 'error');
            }
            restoreDialogFocus();
          },
        }));
      }

      card.append(buttons);
      mountsList.append(card);
    }

    explorer.hidden = !activeAlias;
    syncActionButtons();
    if (hadFocusInMounts) {
      const sameCard = focusedCardAlias
        ? [...mountsList.querySelectorAll('.nd-lm-mount-card')].find((el) => el.dataset.mountAlias === focusedCardAlias)
        : null;
      const target = sameCard?.querySelector('button:not(:disabled)');
      if (target && typeof target.focus === 'function') {
        target.focus({ preventScroll: true });
      } else {
        restoreDialogFocus();
      }
    }
  }

  function renderBreadcrumbs() {
    clearElement(breadcrumbs);
    if (!activeAlias) return;
    const mount = manager.getActive(activeAlias);
    const rootLabel = mount?.info?.label ?? activeAlias;
    const parts = currentPath ? currentPath.split('/') : [];

    const addCrumb = (label, targetPath, isCurrent) => {
      if (isCurrent) {
        breadcrumbs.append(createElement('span', { className: 'nd-lm-crumb-current', text: label, ownerDocument: doc }));
        return;
      }
      breadcrumbs.append(createElement('button', {
        type: 'button',
        className: 'nd-lm-crumb',
        text: label,
        ownerDocument: doc,
        onclick: () => {
          if (busyController) return;
          selectedPaths.clear();
          visibleLimit = FILE_PAGE_SIZE;
          void loadDirectory(activeAlias, targetPath, { restoreFocus: true });
        },
      }));
    };

    addCrumb(rootLabel, '', parts.length === 0);
    for (let i = 0; i < parts.length; i++) {
      breadcrumbs.append(createElement('span', { className: 'nd-lm-crumb-sep', text: '/', 'aria-hidden': 'true', ownerDocument: doc }));
      addCrumb(parts[i], parts.slice(0, i + 1).join('/'), i === parts.length - 1);
    }
  }

  function renderFiles({ restoreFocus = false } = {}) {
    clearElement(fileList);
    renderBreadcrumbs();

    if (currentEntries.truncated) {
      fileList.append(createElement('p', {
        className: 'nd-lm-warn',
        text: `Showing the first ${currentEntries.length.toLocaleString()} entries in this folder. Open a subfolder or filter.`,
        ownerDocument: doc,
      }));
    }

    const query = filterText.trim().toLowerCase();
    const visible = query
      ? currentEntries.filter((entry) => entry.name.toLowerCase().includes(query))
      : currentEntries;

    if (!visible.length) {
      fileList.append(createElement('p', {
        className: 'nd-empty-state',
        text: query ? 'No matching files in this folder.' : 'This folder is empty.',
        ownerDocument: doc,
      }));
      syncActionButtons();
      if (restoreFocus) restoreDialogFocus('.nd-lm-filter');
      return;
    }

    const canOpen = hasRecipient();
    const busy = Boolean(busyController);
    const page = visible.slice(0, visibleLimit);
    const frag = doc.createDocumentFragment();
    for (const entry of page) {
      const row = createElement('div', {
        className: 'nd-lm-row',
        dataset: { entryKind: entry.kind },
        ownerDocument: doc,
      });

      if (entry.kind === 'directory') {
        const dirBtn = createElement('button', {
          type: 'button',
          className: 'nd-lm-entry-btn',
          text: `${entry.name}/`,
          'aria-label': `Browse folder ${entry.name}`,
          ownerDocument: doc,
          onclick: () => {
            if (busyController) return;
            selectedPaths.clear();
            clearFilterTimer();
            filterText = '';
            filterInput.value = '';
            visibleLimit = FILE_PAGE_SIZE;
            void loadDirectory(activeAlias, entry.path, { restoreFocus: true });
          },
        });
        row.append(dirBtn);
        if (canOpen) {
          row.append(createElement('button', {
            type: 'button',
            className: 'nd-btn nd-btn-secondary nd-btn-sm',
            text: 'Open folder',
            'aria-label': `Open folder ${entry.name}`,
            disabled: busy,
            dataset: { action: 'open-entry' },
            ownerDocument: doc,
            onclick: () => void openSubtree(entry.path),
          }));
        }
      } else {
        const label = createElement('label', { className: 'nd-lm-file-label', ownerDocument: doc });
        if (canOpen) {
          const check = createElement('input', {
            type: 'checkbox',
            checked: selectedPaths.has(entry.path),
            ownerDocument: doc,
            onchange: () => {
              if (check.checked) selectedPaths.add(entry.path);
              else selectedPaths.delete(entry.path);
              syncActionButtons();
            },
          });
          label.append(check);
        }
        label.append(createElement('span', { className: 'nd-lm-file-name', text: entry.name, ownerDocument: doc }));
        row.append(label);
        if (typeof entry.size === 'number') {
          row.append(createElement('span', {
            className: 'nd-lm-file-size',
            text: formatFileSize(entry.size),
            ownerDocument: doc,
          }));
        }
        if (canOpen) {
          row.append(createElement('button', {
            type: 'button',
            className: 'nd-btn nd-btn-secondary nd-btn-sm',
            text: 'Open',
            'aria-label': `Open ${entry.name}`,
            disabled: busy,
            dataset: { action: 'open-entry' },
            ownerDocument: doc,
            onclick: () => void openSingleFile(entry.path),
          }));
        }
      }
      frag.append(row);
    }

    if (visible.length > visibleLimit) {
      const remaining = visible.length - visibleLimit;
      const moreRow = createElement('div', { className: 'nd-lm-row', ownerDocument: doc });
      moreRow.append(createElement('button', {
        type: 'button',
        className: 'nd-btn nd-btn-secondary nd-btn-sm',
        text: `Show more (${remaining.toLocaleString()} remaining)`,
        ownerDocument: doc,
        onclick: () => {
          visibleLimit += FILE_PAGE_SIZE;
          renderFiles();
        },
      }));
      frag.append(moreRow);
    }

    if (!canOpen) {
      frag.append(createElement('p', {
        className: 'nd-hint',
        text: 'This app does not take generic file uploads. You can still manage mounted folders here.',
        ownerDocument: doc,
      }));
    }
    fileList.append(frag);
    syncActionButtons();
    if (restoreFocus) {
      restoreDialogFocus('.nd-lm-entry-btn, .nd-lm-files input[type="checkbox"], .nd-lm-filter');
    }
  }

  async function loadDirectory(alias, subPath, { restoreFocus = false } = {}) {
    const epoch = ++listEpoch;
    currentPath = subPath;
    visibleLimit = FILE_PAGE_SIZE;
    renderBreadcrumbs();
    clearElement(fileList);
    fileList.append(createElement('p', { className: 'nd-empty-state', text: 'Reading folder…', ownerDocument: doc }));
    try {
      const entries = await manager.listDirectory(alias, subPath);
      if (epoch !== listEpoch || alias !== activeAlias) return;
      currentEntries = entries;
      renderFiles({ restoreFocus });
    } catch (error) {
      if (epoch !== listEpoch) return;
      currentEntries = Object.assign([], { truncated: false });
      clearElement(fileList);
      setStatus(error?.message ?? 'Could not read folder.', 'error');
      renderMounts();
    }
  }

  async function deliverSelection(files, meta, recipient) {
    if (!files.length) {
      setStatus('No files found in selection.');
      return;
    }
    if (typeof recipient.onOpen === 'function') {
      const outcome = await recipient.onOpen(files, meta);
      if (outcome === false) {
        setStatus('Could not deliver files to this app.', 'error');
        return;
      }
      dialog.close();
      return;
    }
    const opened = openFilesInPage(doc, files, { target: recipient.target ?? null });
    if (!opened) {
      setStatus('Could not deliver files to this app.', 'error');
      return;
    }
    dialog.close();
  }

  async function openSingleFile(relPath) {
    if (!activeAlias || busyController) return;
    const targetAlias = activeAlias;
    const targetMountId = manager.getActive(targetAlias)?.info?.mountId;
    if (targetMountId === undefined) return;
    const recipient = { onOpen: openOptions.onOpen, target: openOptions.target };
    const controller = new view.AbortController();
    busyController = controller;
    syncActionButtons();
    try {
      const file = await manager.readFile(targetAlias, relPath);
      if (!isOperationStillValid(controller, targetAlias, targetMountId)) return;
      await deliverSelection([file], { alias: targetAlias, path: relPath, kind: 'file' }, recipient);
    } catch (error) {
      if (!controller.signal.aborted) setStatus(error?.message ?? 'Could not open file.', 'error');
    } finally {
      if (busyController === controller) busyController = null;
      syncActionButtons();
    }
  }

  async function openSelectedFiles() {
    if (!activeAlias || !selectedPaths.size || busyController) return;
    const targetAlias = activeAlias;
    const targetMountId = manager.getActive(targetAlias)?.info?.mountId;
    if (targetMountId === undefined) return;
    const recipient = { onOpen: openOptions.onOpen, target: openOptions.target };
    const controller = new view.AbortController();
    busyController = controller;
    syncActionButtons();
    try {
      const paths = [...selectedPaths];
      const files = [];
      for (const path of paths) {
        if (!isOperationStillValid(controller, targetAlias, targetMountId)) return;
        const file = await manager.readFile(targetAlias, path);
        if (!isOperationStillValid(controller, targetAlias, targetMountId)) return;
        files.push(file);
      }
      if (!isOperationStillValid(controller, targetAlias, targetMountId)) return;
      await deliverSelection(files, { alias: targetAlias, paths, kind: 'files' }, recipient);
    } catch (error) {
      if (!controller.signal.aborted) setStatus(error?.message ?? 'Could not open selected files.', 'error');
    } finally {
      if (busyController === controller) busyController = null;
      syncActionButtons();
    }
  }

  async function openSubtree(subPath) {
    if (!activeAlias || busyController) return;
    const targetAlias = activeAlias;
    const targetMountId = manager.getActive(targetAlias)?.info?.mountId;
    if (targetMountId === undefined) return;
    const recipient = { onOpen: openOptions.onOpen, target: openOptions.target };
    const allowTruncated = Boolean(openOptions.allowTruncated);
    const controller = new view.AbortController();
    busyController = controller;
    syncActionButtons();
    setStatus('Scanning folder…');
    try {
      const files = await manager.collectSubtreeFiles(targetAlias, subPath, {
        signal: controller.signal,
        onProgress: (count) => {
          if (count % 50 === 0 && !controller.signal.aborted) setStatus(`Scanning folder (${count} files)…`);
        },
      });
      if (!isOperationStillValid(controller, targetAlias, targetMountId)) return;
      if (files.truncated && !allowTruncated) {
        setStatus(
          'This folder exceeds the 20,000-file or depth limit and cannot be opened completely. Open a smaller subfolder instead.',
          'error',
        );
        return;
      }
      setStatus('');
      await deliverSelection(
        files,
        { alias: targetAlias, path: subPath, kind: 'directory', truncated: Boolean(files.truncated) },
        recipient,
      );
    } catch (error) {
      if (controller.signal.aborted) setStatus('Cancelled.');
      else setStatus(error?.message ?? 'Could not read folder.', 'error');
    } finally {
      if (busyController === controller) busyController = null;
      syncActionButtons();
    }
  }

  mountButton.addEventListener('click', async () => {
    setStatus('');
    try {
      // First await inside click gesture: open picker synchronously.
      const mounted = await manager.mount({ remember: Boolean(rememberInput.checked) });
      if (!mounted) return;
      activeAlias = mounted.alias;
      currentPath = '';
      selectedPaths.clear();
      clearFilterTimer();
      filterText = '';
      filterInput.value = '';
      visibleLimit = FILE_PAGE_SIZE;
      setStatus(`Mounted "${mounted.label}" (${mounted.kind === 'file-list' ? 'read-only snapshot' : 'read-only'}).`);
      renderMounts();
      void loadDirectory(mounted.alias, '');
    } catch (error) {
      setStatus(error?.message ?? 'Could not mount folder.', 'error');
    }
  });

  filterInput.addEventListener('input', () => {
    clearFilterTimer();
    const nextValue = filterInput.value;
    if (!nextValue) {
      filterText = '';
      visibleLimit = FILE_PAGE_SIZE;
      renderFiles();
      return;
    }
    filterTimer = setTimeout(() => {
      filterTimer = null;
      filterText = nextValue;
      visibleLimit = FILE_PAGE_SIZE;
      renderFiles();
    }, FILTER_DEBOUNCE_MS);
  });

  openSelectedBtn.addEventListener('click', () => void openSelectedFiles());
  openFolderBtn.addEventListener('click', () => void openSubtree(currentPath));
  cancelBusyBtn.addEventListener('click', () => cancelBusy());

  dialog.root.addEventListener('close', () => {
    cancelBusy();
    clearFilterTimer();
    const target = returnFocusTo;
    returnFocusTo = null;
    if (target && target.isConnected && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  });

  view?.addEventListener?.('pagehide', () => cancelBusy());

  const unsubscribe = manager.onChange(() => {
    if (dialog.root.open) renderMounts();
  });

  return {
    dialog,
    manager,
    async open(opts = {}) {
      if (localMountsPolicy(doc) === 'disabled') return;
      openOptions = opts;
      returnFocusTo = opts.trigger ?? doc.activeElement;
      setStatus('');
      syncCapability();
      dialog.open(opts.title || 'Local folders', container, { wide: true });
      renderMounts();
      await manager.restore().catch(() => {});
      if (dialog.root.open) renderMounts();
    },
    close() {
      dialog.close();
    },
    destroy() {
      cancelBusy();
      clearFilterTimer();
      unsubscribe();
      dialog.root.remove();
    },
  };
}

export function openLocalFoldersDialog(options = {}) {
  const doc = options.document ?? globalThis.document;
  if (localMountsPolicy(doc) === 'disabled') return Promise.resolve();
  if (!doc[DIALOG_CONTROLLER_KEY]) {
    doc[DIALOG_CONTROLLER_KEY] = createLocalFoldersDialog({ document: doc, manager: options.manager });
  }
  return doc[DIALOG_CONTROLLER_KEY].open(options);
}
