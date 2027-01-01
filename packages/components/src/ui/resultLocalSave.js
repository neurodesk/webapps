// Save processed results directly to a mounted or chosen local folder via the
// File System Access API.
//
// Invariants:
// - Saves ONLY the ordinary downloadable `result.file` (never `result.handoffFile`,
//   which may strip CSV spreadsheet formula protection).
// - Inspects property descriptors during render so lazy getters are never invoked
//   until the user explicitly clicks Save, and evaluates each lazy result just
//   before its write when `result.filename` is declared.
// - Performs ONE `readwrite` picker or permission call synchronously as the first
//   await inside the click handler, then acquires the origin-wide export lock.
// - Respects `localMountsPolicy(doc) === 'disabled'` and `list.localSave === false`.

import { createElement } from '../core/dom.js';
import { clearFieldError, showFieldError } from '../core/fieldError.js';
import { fileFormat, materializedResultFile } from '../core/resultFile.js';
import { classifiedInputs } from '../file-io/detectFiles.js';
import { getSharedLocalMounts, saveFilesToDirectory } from '../local-mounts/manager.js';
import { requestHandlePermission } from '../local-mounts/permissions.js';
import { localMountsPolicy } from '../local-mounts/schema.js';
import { renderSidebarSection } from './renderSidebarSection.js';

let nextId = 0;
const PLACEHOLDER_VALUE = '';
const PICKED_VALUE = '__picked__';
const PICK_NEW_VALUE = '__pick_new__';

function isElectronDesktop(view) {
  return /\bElectron\//i.test(String(view?.navigator?.userAgent || ''));
}

function hasDownloadableFile(result) {
  if (!result || result.isInput) return false;
  const desc = Object.getOwnPropertyDescriptor(result, 'file');
  if (!desc) return false;
  if (typeof desc.get === 'function') return true;
  const value = desc.value;
  return Boolean(value && typeof value.name === 'string' && value.name && (typeof value.stream === 'function' || typeof value.arrayBuffer === 'function'));
}

function choicesFor(rows) {
  const choices = [];
  for (const row of rows) {
    const result = row._result;
    if (!hasDownloadableFile(result)) continue;
    const label = row.querySelector('.nd-stage-label');
    const format = fileFormat(result);
    const text = label?.dataset?.format && format ? `${label.textContent} · ${format}` : (label?.textContent || row.dataset.stage || 'Result');
    choices.push({ row, result, stage: row.dataset.stage, text });
  }
  return choices;
}

function activeInputNamesLower(doc) {
  const names = new Set();
  for (const input of classifiedInputs(doc)) {
    for (const file of input.files || []) {
      if (file?.name) names.add(file.name.toLowerCase());
    }
  }
  return names;
}

function formatPartialWriteNote(partialWrite) {
  if (!partialWrite) return '';
  const parts = [];
  if (partialWrite.overwritten?.length) {
    const count = partialWrite.overwritten.length;
    parts.push(`${count} existing ${count === 1 ? 'file was' : 'files were'} already overwritten (${partialWrite.overwritten.join(', ')})`);
  }
  if (partialWrite.cleanupFailed?.length) {
    parts.push(`could not remove partial files (${partialWrite.cleanupFailed.join(', ')})`);
  }
  return parts.join('; ');
}

export function renderResultLocalSave(list, rows, previous) {
  const doc = list.ownerDocument;
  const view = doc.defaultView;
  if (
    list.localSave === false
    || localMountsPolicy(doc) === 'disabled'
    || isElectronDesktop(view)
    || typeof view?.showDirectoryPicker !== 'function'
  ) {
    previous?.destroy();
    return null;
  }

  const choices = choicesFor(rows);
  previous?.cancel();
  if (!choices.length) {
    previous?.destroy();
    return null;
  }

  if (previous?.root.parentElement === list && previous.update(choices)) {
    return previous;
  }
  previous?.destroy();

  const manager = getSharedLocalMounts(view);
  const id = `nd-local-save-${++nextId}`;
  const make = (tag, props, children) => createElement(tag, { ...props, ownerDocument: doc }, children);
  const field = (text, control) => make('div', { className: 'nd-field' }, [
    make('label', { text, for: control.id }),
    control,
  ]);
  const option = (value, text) => make('option', { value, text });

  const resultSelect = make('select', { id: `${id}-result` });
  const folderSelect = make('select', { id: `${id}-folder` });
  const subfolderInput = make('input', {
    id: `${id}-subfolder`,
    type: 'text',
    placeholder: 'Optional subfolder (e.g. derivatives)',
    autocomplete: 'off',
  });
  const overwriteCheckbox = make('input', {
    id: `${id}-overwrite`,
    type: 'checkbox',
  });
  const overwriteLabel = make('label', {
    className: 'nd-checkbox-label',
    for: overwriteCheckbox.id,
  }, [overwriteCheckbox, 'Overwrite existing files']);
  const hint = make('p', {
    className: 'nd-hint',
    id: `${id}-hint`,
    text: 'Writes only when you click Save. Existing files stay safe unless checked.',
  });
  const saveButton = make('button', {
    type: 'button',
    className: 'nd-btn nd-btn-secondary',
    'aria-describedby': hint.id,
    text: 'Save to folder',
  });

  const resultField = field('Result', resultSelect);
  const singleLabel = make('span', { className: 'nd-label' });

  const { root } = renderSidebarSection({
    title: 'Save to local folder',
    collapsed: true,
    content: [
      resultField,
      singleLabel,
      field('Folder', folderSelect),
      field('Subfolder', subfolderInput),
      overwriteLabel,
      hint,
      saveButton,
    ],
  }, doc);
  root.classList.add('nd-result-local-save');

  let currentChoices = choices;
  let pending = null;
  let picking = false;
  let pickedHandle = null;
  let lastSelectedValue = PLACEHOLDER_VALUE;
  let enabled = true;
  let restoredOnce = false;

  function syncResultChoices(nextChoices) {
    currentChoices = nextChoices;
    const prevValue = resultSelect.value;
    resultSelect.replaceChildren();
    if (nextChoices.length > 1) {
      resultSelect.append(option('__all__', `All results (${nextChoices.length})`));
    }
    for (const item of nextChoices) {
      resultSelect.append(option(item.stage, item.text));
    }
    if (prevValue && [...resultSelect.options].some((opt) => opt.value === prevValue)) {
      resultSelect.value = prevValue;
    }
    const multi = nextChoices.length > 1;
    resultField.hidden = !multi;
    singleLabel.hidden = multi;
    singleLabel.textContent = multi ? '' : nextChoices[0].text;
  }

  function syncFolderOptions(preferredValue) {
    const prev = preferredValue ?? (folderSelect.value !== PICK_NEW_VALUE ? folderSelect.value : lastSelectedValue);
    const fsaEntries = manager.entries().filter((entry) => entry.kind === 'fsa');
    folderSelect.replaceChildren();
    if (fsaEntries.length === 0 && !pickedHandle) {
      const placeholder = option(PLACEHOLDER_VALUE, 'Select a folder…');
      placeholder.hidden = true;
      folderSelect.append(placeholder);
    }
    for (const entry of fsaEntries) {
      const key = entry.state === 'mounted' ? `alias:${entry.alias}` : `saved:${entry.savedId}`;
      const suffix = entry.state === 'mounted' ? '' : ' (reconnect on save)';
      folderSelect.append(option(key, `${entry.label}${suffix}`));
    }
    if (pickedHandle) {
      folderSelect.append(option(PICKED_VALUE, pickedHandle.name || 'Selected folder'));
    }
    folderSelect.append(option(PICK_NEW_VALUE, 'Choose folder…'));
    const has = (val) => [...folderSelect.options].some((opt) => opt.value === val);
    if (prev && prev !== PICK_NEW_VALUE && has(prev)) {
      folderSelect.value = prev;
    } else if (pickedHandle) {
      folderSelect.value = PICKED_VALUE;
    } else if (fsaEntries.length > 0) {
      folderSelect.selectedIndex = 0;
    } else {
      folderSelect.value = PLACEHOLDER_VALUE;
    }
    lastSelectedValue = folderSelect.value;
  }

  function syncControls() {
    const disabled = !enabled || Boolean(pending) || picking;
    resultSelect.disabled = disabled;
    folderSelect.disabled = disabled;
    subfolderInput.disabled = disabled;
    overwriteCheckbox.disabled = disabled;
    saveButton.disabled = disabled;
  }

  function cancel() {
    pending?.abort();
  }

  const unsubManager = manager.onChange(() => {
    if (root.isConnected && !picking) syncFolderOptions();
  });

  root.addEventListener('toggle', () => {
    if (root.open && !restoredOnce) {
      restoredOnce = true;
      void manager.restore().then(() => {
        if (root.isConnected && !picking) syncFolderOptions();
      }).catch(() => {});
    }
  });

  folderSelect.addEventListener('change', async () => {
    if (folderSelect.disabled || pending || picking || !root.isConnected) return;
    clearFieldError(folderSelect);
    if (folderSelect.value !== PICK_NEW_VALUE) {
      lastSelectedValue = folderSelect.value;
      return;
    }
    const revertTo = lastSelectedValue;
    picking = true;
    syncControls();
    try {
      // FIRST await inside select change gesture: open directory picker synchronously.
      const chosen = await view.showDirectoryPicker({ mode: 'readwrite' });
      if (!root.isConnected) return;
      pickedHandle = chosen;
      syncFolderOptions(PICKED_VALUE);
    } catch (error) {
      if (root.isConnected) {
        syncFolderOptions(revertTo);
        if (error?.name !== 'AbortError') {
          showFieldError(folderSelect, error?.message || 'Could not access the chosen folder.');
        }
      }
    } finally {
      picking = false;
      if (root.isConnected) syncControls();
    }
  });

  saveButton.addEventListener('click', async () => {
    if (saveButton.disabled || pending || picking || !root.isConnected) return;
    clearFieldError(folderSelect);
    clearFieldError(subfolderInput);

    const progress = doc[Symbol.for('neurodesk.progressManager')];
    if (progress?.isRunActive?.() || doc.querySelector('#cancelButton:not([hidden]):enabled')) {
      showFieldError(folderSelect, 'Wait for the current task to finish before saving.');
      return;
    }

    const selectedTargets = currentChoices.length === 1
      ? [currentChoices[0]]
      : resultSelect.value === '__all__'
        ? [...currentChoices]
        : currentChoices.filter((item) => item.stage === resultSelect.value);

    if (!selectedTargets.length) {
      showFieldError(folderSelect, 'No downloadable result selected.');
      return;
    }

    // Snapshot row + result object identity so superseding renders cannot mix results.
    const snapshot = selectedTargets.map((item) => ({
      row: item.row,
      result: item.result,
      stage: item.stage,
    }));

    const controller = new view.AbortController();
    pending = controller;
    syncControls();

    let dirHandle;
    let alias;
    let expectedMountId;
    let savedId;
    try {
      // FIRST await inside click gesture: acquire readwrite access synchronously.
      const dest = folderSelect.value;
      if (dest === PICKED_VALUE && pickedHandle) {
        await requestHandlePermission(pickedHandle, 'readwrite', pickedHandle.name || 'folder');
        dirHandle = pickedHandle;
      } else if (dest === PLACEHOLDER_VALUE || dest === PICK_NEW_VALUE) {
        dirHandle = await view.showDirectoryPicker({ mode: 'readwrite' });
        if (root.isConnected) {
          pickedHandle = dirHandle;
          syncFolderOptions(PICKED_VALUE);
        }
      } else if (dest.startsWith('alias:')) {
        const requested = await manager.requestWriteHandle(dest.slice('alias:'.length));
        dirHandle = requested.handle;
        alias = requested.alias;
        expectedMountId = requested.mountId;
        savedId = requested.savedId;
      } else if (dest.startsWith('saved:')) {
        const requested = await manager.requestWriteHandle(dest.slice('saved:'.length));
        dirHandle = requested.handle;
        alias = requested.alias;
        expectedMountId = requested.mountId;
        savedId = requested.savedId;
      } else {
        dirHandle = await view.showDirectoryPicker({ mode: 'readwrite' });
        if (root.isConnected) {
          pickedHandle = dirHandle;
          syncFolderOptions(PICKED_VALUE);
        }
      }
    } catch (error) {
      pending = null;
      syncControls();
      if (error?.name !== 'AbortError') {
        showFieldError(folderSelect, error?.message || 'Could not access the chosen folder.');
      }
      return;
    }

    const { signal } = controller;
    const stop = (event) => {
      event.stopImmediatePropagation();
      controller.abort();
    };
    const onDocEvent = (event) => {
      if (root.contains(event.target)) return;
      controller.abort();
    };
    const observer = new view.MutationObserver(() => {
      if (!root.isConnected || snapshot.some((item) => !item.row.isConnected || item.row._result !== item.result)) {
        controller.abort();
      }
    });
    observer.observe(list, { childList: true });
    const cancelButton = progress?.cancelElement;
    cancelButton?.addEventListener('click', stop, true);
    view.addEventListener('pagehide', cancel);
    doc.addEventListener('change', onDocEvent, true);
    doc.addEventListener('drop', onDocEvent, true);
    doc.addEventListener('nd-example-status', onDocEvent, true);

    progress?.begin('Saving to local folder…');
    const timer = progress?.timer;
    let savedOutcome = null;
    let failure = '';
    let saveError = null;
    let lease = null;

    try {
      lease = await manager.acquireExportLease(dirHandle, {
        alias,
        expectedMountId,
        savedId,
        signal,
        onWait: () => {
          progress?.setProgress(0, 'Waiting for another tab to finish writing…');
        },
      });
      signal.throwIfAborted();
      if (snapshot.some((item) => !item.row.isConnected || item.row._result !== item.result)) {
        throw new Error('Results changed before saving completed. Please retry.');
      }

      const entries = [];
      for (const item of snapshot) {
        signal.throwIfAborted();
        const existingFile = materializedResultFile(item.result);
        if (existingFile && typeof existingFile.name === 'string') {
          entries.push({ name: existingFile.name, blob: existingFile });
          continue;
        }
        const declaredName = typeof item.result.filename === 'string' && item.result.filename
          ? item.result.filename
          : '';
        if (declaredName) {
          entries.push({
            name: declaredName,
            resolve: async () => {
              const file = item.result.file;
              if (!file) throw new Error(`Result "${item.stage}" is no longer available.`);
              return file;
            },
          });
        } else {
          const file = item.result.file;
          if (!file || typeof file.name !== 'string') {
            throw new Error(`Result "${item.stage}" is no longer available.`);
          }
          entries.push({ name: file.name, blob: file });
        }
      }

      const subPath = subfolderInput.value.trim();
      const appId = doc.querySelector('script[data-neurodesk-app-shell]')?.dataset?.appId || 'neurodesk';
      const createUniqueSubdir = entries.length > 1 && !subPath && !overwriteCheckbox.checked
        ? `${appId}-results`
        : '';

      savedOutcome = await saveFilesToDirectory(lease.handle, entries, {
        subPath,
        overwrite: Boolean(overwriteCheckbox.checked),
        createUniqueSubdir,
        signal,
        refuseInputNames: activeInputNamesLower(doc),
        onProgress: ({ index, total, name }) => {
          progress?.setProgress((index + 0.5) / total, `Saving ${name}…`);
        },
      });
    } catch (error) {
      saveError = error;
      const partialNote = formatPartialWriteNote(error?.partialWrite);
      if (signal.aborted) {
        if (partialNote) failure = `Cancelled, but ${partialNote}.`;
      } else {
        const base = error?.message || 'Could not save to local folder.';
        failure = partialNote ? `${base} (${partialNote})` : base;
      }
    } finally {
      lease?.release();
      observer.disconnect();
      cancelButton?.removeEventListener('click', stop, true);
      view.removeEventListener('pagehide', cancel);
      doc.removeEventListener('change', onDocEvent, true);
      doc.removeEventListener('drop', onDocEvent, true);
      doc.removeEventListener('nd-example-status', onDocEvent, true);
      pending = null;
      syncControls();
      if (progress && progress.timer === timer) {
        if (signal.aborted) {
          const overwrittenCount = saveError?.partialWrite?.overwritten?.length || 0;
          if (overwrittenCount > 0) {
            progress.end(
              `Cancelled (${overwrittenCount} ${overwrittenCount === 1 ? 'file' : 'files'} already overwritten)`,
              { success: false },
            );
          } else {
            progress.reset('Cancelled');
          }
        } else if (savedOutcome) {
          const count = savedOutcome.saved.length;
          const where = savedOutcome.subdir ? ` in ${savedOutcome.subdir}` : '';
          progress.end(`Saved ${count} ${count === 1 ? 'file' : 'files'}${where}`, { success: true });
        } else {
          progress.end('Could not save to folder', { success: false });
        }
      }
    }

    if (failure) {
      showFieldError(failure.toLowerCase().includes('subfolder') ? subfolderInput : folderSelect, failure);
    }
  });

  syncResultChoices(choices);
  syncFolderOptions();
  syncControls();
  list.append(root);

  return {
    root,
    cancel,
    setEnabled(value) {
      enabled = Boolean(value);
      if (!enabled) cancel();
      syncControls();
    },
    update(nextChoices) {
      if (pending) cancel();
      syncResultChoices(nextChoices);
      syncFolderOptions();
      syncControls();
      return true;
    },
    destroy() {
      cancel();
      pickedHandle = null;
      unsubManager();
      root.remove();
    },
  };
}
