// Browser folder picker supporting native File System Access API (`showDirectoryPicker`)
// with a detached `<input type="file" webkitdirectory>` fallback for Firefox/Safari.
//
// The fallback input is intentionally NEVER attached to the live document and carries
// no `data-neurodesk-input` attribute, so unselected snapshot files never enter WebMCP's
// `pageFiles` or page-drop listeners.

export function createBrowserFolderPicker(view = globalThis.window) {
  const getShowPicker = () => view?.showDirectoryPicker;
  const hasDocument = Boolean(view?.document && typeof view.document.createElement === 'function');

  return {
    get capability() {
      if (typeof getShowPicker() === 'function') return 'fsa';
      if (hasDocument) return 'file-list';
      return 'none';
    },

    async pick(mode = 'read') {
      const showPicker = getShowPicker();
      if (typeof showPicker === 'function') {
        try {
          const handle = await showPicker.call(view, { mode });
          return { kind: 'fsa', name: handle.name || 'folder', handle };
        } catch (error) {
          if (error?.name === 'AbortError') return undefined;
          throw error;
        }
      }
      if (!hasDocument) return undefined;
      return await new Promise((resolve) => {
        const input = view.document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.setAttribute('webkitdirectory', '');
        input.setAttribute('directory', '');
        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        input.addEventListener('change', () => {
          const files = input.files ? Array.from(input.files) : [];
          if (!files.length) {
            finish(undefined);
            return;
          }
          const firstRel = String(files[0].webkitRelativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
          const rootName = firstRel.split('/')[0] || 'local_folder';
          finish({ kind: 'file-list', name: rootName, files });
        }, { once: true });
        input.addEventListener('cancel', () => finish(undefined), { once: true });
        input.click();
      });
    },
  };
}
