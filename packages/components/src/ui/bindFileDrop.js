import { filesFromDataTransferItems } from '../file-io/detectFiles.js';
import {
  cancelDropReason,
  deliverFiles,
  disabledDropReason,
  droppedFileNames,
  reportDropError,
  reportIgnoredDrop,
} from './pageDrop.js';

/** Route a field's own drops through its file picker's normal change handler. */
export function bindFileInputDrop(input, onError) {
  const doc = input.ownerDocument;
  const disabled = () => !input.isConnected || input.matches(':disabled') || input.closest('[inert]');
  let revision = 0;
  let pendingDrop = null;
  const invalidate = (cancelReason = null) => {
    revision += 1;
    if (pendingDrop && cancelReason && !pendingDrop.cancelReason) {
      pendingDrop.cancelReason = cancelReason;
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
    const current = ++revision;
    const dropState = { names, cancelReason: null };
    pendingDrop = dropState;
    try {
      const files = await pending;
      if (pendingDrop === dropState) pendingDrop = null;
      const resolvedNames = names.length ? names : files.map(file => file?.name).filter(Boolean);
      if (current !== revision) {
        if (dropState.cancelReason) reportIgnoredDrop(doc, resolvedNames, dropState.cancelReason);
        return;
      }
      if (!files.length) return;
      if (disabled()) {
        reportIgnoredDrop(doc, resolvedNames, disabledDropReason(doc, { field: true }));
        return;
      }
      deliverFiles(input, files);
    } catch (error) {
      if (pendingDrop === dropState) pendingDrop = null;
      if (current !== revision) {
        if (dropState.cancelReason) reportIgnoredDrop(doc, names, dropState.cancelReason);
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
export function bindFileDrop(target, handler, doc = globalThis.document, isDisabled = () => false) {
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
      if (names.length || transfer?.types?.includes('Files') || transfer?.items?.length || transfer?.files?.length) {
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
