import { filesFromDataTransferItems } from '../file-io/detectFiles.js';
import { deliverFiles, reportDropError } from './pageDrop.js';

/** Route a field's own drops through its file picker's normal change handler. */
export function bindFileInputDrop(input, onError) {
  const doc = input.ownerDocument;
  const disabled = () => !input.isConnected || input.matches(':disabled') || input.closest('[inert]');
  let revision = 0;
  const invalidate = () => { revision += 1; };
  const sync = event => {
    if (event.detail?.cancelPending === true) invalidate();
  };
  const example = event => {
    if (event.detail?.state === 'loading' && (event.target.uploadScope ?? doc).contains(input)) invalidate();
  };
  const binding = bindFileDrop(input.closest('.nd-file'), async pending => {
    const current = ++revision;
    try {
      const files = await pending;
      if (current === revision && !disabled() && files.length) deliverFiles(input, files);
    } catch (error) {
      if (current === revision) onError(error);
    }
  }, doc, disabled);
  input.addEventListener('change', invalidate);
  input.addEventListener('nd-files', sync);
  doc.addEventListener('nd-example-status', example);
  return {
    destroy() {
      invalidate();
      binding.destroy();
      input.removeEventListener('change', invalidate);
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
    if (isDisabled() || !state.handler) return;
    const transfer = event.dataTransfer;
    const files = transfer?.items?.length
      ? filesFromDataTransferItems(transfer.items)
      : Promise.resolve(Array.from(transfer?.files || []));
    // A busy app may ignore the promise. A handler that awaits it can either
    // report a read error itself or let it reach the shared status bar.
    files.catch(() => {});
    Promise.resolve(state.handler(files)).catch(error => reportDropError(doc, error));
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
