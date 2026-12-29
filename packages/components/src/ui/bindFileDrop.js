import { filesFromDataTransferItems } from '../file-io/detectFiles.js';
import {
  cancelDropReason,
  deliverFiles,
  disabledDropReason,
  droppedFileNames,
  observeInputUnavailable,
  reportDropError,
  reportIgnoredDrop,
} from './pageDrop.js';

function defaultDisabled(target) {
  if (target?.closest?.('[inert], dialog:not([open])')) return true;
  const inputs = target?.matches?.('input[type="file"]')
    ? [target]
    : [...(target?.querySelectorAll?.('input[type="file"]') ?? [])];
  return inputs.length > 0 && inputs.every(input => input.matches(':disabled'));
}

function hasDroppedFiles(transfer, names) {
  if (names.length || transfer?.types?.includes?.('Files') || transfer?.files?.length) return true;
  if (!transfer?.items?.length) return false;
  return Array.from(transfer.items).some(
    item => item?.kind === 'file'
      || (!item?.kind && (typeof item?.webkitGetAsEntry === 'function' || typeof item?.getAsFile === 'function')),
  );
}

/** Route a field's own drops through its file picker's normal change handler. */
export function bindFileInputDrop(input, onError) {
  const doc = input.ownerDocument;
  const disabled = () => !input.isConnected || input.matches(':disabled') || Boolean(input.closest('[inert], dialog:not([open])'));
  let revision = 0;
  let replacementRevision = 0;
  let pendingDrop = null;
  const invalidate = (cancelReason = null) => {
    revision += 1;
    if (!cancelReason) replacementRevision = revision;
    if (pendingDrop) {
      pendingDrop.stopObserving?.();
      if (cancelReason) {
        pendingDrop.cancelReason = cancelReason;
        pendingDrop.cancelAtReplacement = replacementRevision;
      }
      pendingDrop = null;
    }
  };
  const onChange = () => invalidate();
  const sync = event => {
    if (event.detail?.cancelPending === true) invalidate(cancelDropReason(doc));
  };
  const example = event => {
    if (event.detail?.state === 'loading' && (event.target.uploadScope ?? doc).contains(input)) invalidate();
  };
  const binding = bindFileDrop(input.closest('.nd-file'), async (pending, names = []) => {
    invalidate();
    const current = revision;
    const dropState = { names, cancelReason: null, cancelAtReplacement: 0, stopObserving: null };
    pendingDrop = dropState;
    dropState.stopObserving = observeInputUnavailable(
      doc,
      input,
      disabled,
      () => { if (pendingDrop === dropState) invalidate(disabledDropReason(doc, { field: true })); },
    );
    try {
      const files = await pending;
      dropState.stopObserving?.();
      if (pendingDrop === dropState) pendingDrop = null;
      const resolvedNames = names.length ? names : files.map(file => file?.name).filter(Boolean);
      if (current !== revision) {
        if (dropState.cancelReason && dropState.cancelAtReplacement === replacementRevision) {
          reportIgnoredDrop(doc, resolvedNames, dropState.cancelReason);
        }
        return;
      }
      if (!files.length) return;
      if (disabled()) {
        reportIgnoredDrop(doc, resolvedNames, disabledDropReason(doc, { field: true }));
        return;
      }
      deliverFiles(input, files);
    } catch (error) {
      dropState.stopObserving?.();
      if (pendingDrop === dropState) pendingDrop = null;
      if (current !== revision) {
        if (dropState.cancelReason && dropState.cancelAtReplacement === replacementRevision) {
          reportIgnoredDrop(doc, names, dropState.cancelReason);
        }
        return;
      }
      onError(error);
    }
  }, doc, disabled);
  input.addEventListener('change', onChange);
  input.addEventListener('nd-files', sync);
  doc.addEventListener('nd-example-status', example);
  return {
    destroy() {
      invalidate();
      binding.destroy();
      input.removeEventListener('change', onChange);
      input.removeEventListener('nd-files', sync);
      doc.removeEventListener('nd-example-status', example);
    },
  };
}

/**
 * Make any element a drop target. `handler` receives a promise of File[]
 * with dropped folders expanded, so DICOM directories arrive as one series.
 */
export function bindFileDrop(target, handler, doc = globalThis.document, isDisabled = () => defaultDisabled(target)) {
  const state = { handler, destroy };
  function dragover(event) {
    event.preventDefault();
    if (!isDisabled()) target.classList.add('dragover');
  }
  function dragleave() {
    target.classList.remove('dragover');
  }
  function drop(event) {
    event.preventDefault();
    target.classList.remove('dragover');
    const transfer = event.dataTransfer;
    const names = droppedFileNames(transfer);
    if (isDisabled()) {
      if (hasDroppedFiles(transfer, names)) {
        reportIgnoredDrop(doc, names, disabledDropReason(doc, { field: true }));
      }
      return;
    }
    if (!state.handler) return;
    const files = transfer?.items?.length
      ? filesFromDataTransferItems(transfer.items)
      : Promise.resolve(Array.from(transfer?.files || []));
    // A busy app may ignore the promise. A handler that awaits it can either
    // report a read error itself or let it reach the shared status bar.
    files.catch(() => {});
    Promise.resolve(state.handler(files, names)).catch(error => reportDropError(doc, error));
  }
  function destroy() {
    target.removeEventListener('dragover', dragover);
    target.removeEventListener('dragleave', dragleave);
    target.removeEventListener('drop', drop);
    dragleave();
  }
  target.addEventListener('dragover', dragover);
  target.addEventListener('dragleave', dragleave);
  target.addEventListener('drop', drop);
  return state;
}
