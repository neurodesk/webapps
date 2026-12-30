import { exampleMenuOrder } from './example-order.js';
import { defineElement, upgradeProperties } from './define.js';
import { bindInfoTooltips, renderInfoIcon } from '../ui/bindInfoTooltips.js';
import { fetchExampleFile } from '../worker/publisherExample.js';
import { fetchModel } from '../worker/fetchModel.js';
import { TRANSFER_RETRIES } from '../net/fetchWithRetry.js';
import { deliverFiles, filesFromDirectoryHandle, primaryInput } from '../file-io/detectFiles.js';

let nextId = 0;

export function defineExampleSelector(view = globalThis.window) {
  return defineElement('nd-example-selector', view => class extends view.HTMLElement {
    #examples = [];
    #onLoad;
    #onStatus = () => {};
    #scope;
    #boundScope;
    #select;
    #message;
    #guidance;
    #info;
    #cancelButton;
    #folder;
    #actionsFor = null;
    #active = null;
    #picks = 0;
    #fileActions = true;
    #showLoaded = false;
    #rotationIndex = new Map();
    #loadedLabel = null;

    static get observedAttributes() {
      return ['disabled'];
    }

    connectedCallback() {
      upgradeProperties(this, ['examples', 'onLoad', 'onStatus', 'scope', 'fileActions', 'showLoaded', 'disabled']);
      this.#initialize();
      this.#bindScope();
      // The shell may already have bound this document. Standalone pages
      // install the same controller independently, including its Undo history.
      const doc = this.ownerDocument;
      if (!doc.documentElement.hasAttribute('data-nd-page-drop')) {
        import('../ui/pageDrop.js').then(({ bindPageDrop }) => {
          if (this.isConnected && this.ownerDocument === doc) bindPageDrop(doc);
        }).catch(error => console.error('Could not enable page drop', error));
      }
    }

    disconnectedCallback() {
      this.#unbindScope();
      if (this.#showLoaded) this.#picks += 1;
      queueMicrotask(() => {
        if (!this.isConnected && (!this.#showLoaded || this.#active)) this.cancel();
      });
    }

    attributeChangedCallback() {
      if (this.disabled) this.#picks += 1;
      this.#refresh();
    }

    get examples() { return this.#examples; }
    set examples(value) {
      this.cancel();
      this.#loadedLabel = null;
      this.#examples = exampleMenuOrder(value);
      this.#rotationIndex.clear();
      if (this.#select) {
        this.#renderOptions();
        this.reset();
      }
    }

    get onLoad() { return this.#onLoad; }
    set onLoad(value) { this.#onLoad = value; }
    get onStatus() { return this.#onStatus; }
    set onStatus(value) { this.#onStatus = value; }
    get uploadScope() { return this.#boundScope; }
    get scope() { return this.#scope; }
    set scope(value) {
      this.#scope = value;
      if (this.isConnected) this.#bindScope();
    }

    // False keeps the menu to examples: an owner with its own pickers for every
    // slot (nd-image-pair) needs no merged Load files… action and no hidden field.
    get fileActions() { return this.#fileActions; }
    set fileActions(value) {
      this.#fileActions = value !== false;
      if (!this.#select) return;
      this.#renderOptions();
    }

    // Opt-in: show the loaded example's label in the closed menu until cleared
    // or replaced. Apps that opt in must reset or cancel on every clear/replace.
    get showLoaded() { return this.#showLoaded; }
    set showLoaded(value) {
      const next = Boolean(value);
      if (next === this.#showLoaded) return;
      this.#showLoaded = next;
      if (!this.#showLoaded) this.#loadedLabel = null;
      if (this.#select) this.#syncPrompt();
    }

    get disabled() { return this.hasAttribute('disabled'); }
    set disabled(value) { this.toggleAttribute('disabled', Boolean(value)); }
    get select() {
      this.#initialize();
      return this.#select;
    }

    setDisabled(value) {
      this.disabled = value;
    }

    destroy() {
      this.cancel();
      this.#unbindScope();
      this.remove();
    }

    #initialize() {
      if (this.#select) return;
      const doc = this.ownerDocument;
      this.classList.add('nd-field');
      this.dataset.neurodeskExamples = '';
      this.dataset.exampleState = 'idle';
      const label = doc.createElement('label');
      this.#select = doc.createElement('select');
      this.#select.id = `nd-example-${++nextId}`;
      this.#select.dataset.neurodeskExample = '';
      label.htmlFor = this.#select.id;
      // Name the select from this span alone so the info icon below never
      // becomes part of its accessible name ("Example", not "Example About…").
      const name = doc.createElement('span');
      name.id = `${this.#select.id}-label`;
      name.textContent = 'Input';
      name.className = 'nd-sr-only';
      label.append(name);
      this.#select.setAttribute('aria-labelledby', name.id);
      // The loaded example's description and expected result live in a
      // tooltip beside the label; the visible hint stays one short line.
      this.#info = renderInfoIcon('', { label: 'About this example' }, doc);
      this.#info.hidden = true;
      label.append(' ', this.#info);
      this.#message = doc.createElement('p');
      this.#message.className = 'nd-hint';
      this.#message.id = `${this.#select.id}-status`;
      this.#message.setAttribute('role', 'status');
      this.#message.setAttribute('aria-live', 'polite');
      this.#guidance = doc.createElement('p');
      this.#guidance.className = 'nd-hint nd-input-guidance';
      this.#guidance.id = `${this.#select.id}-guidance`;
      this.#guidance.hidden = true;
      this.#select.setAttribute('aria-describedby', `${this.#guidance.id} ${this.#message.id}`);
      this.#cancelButton = doc.createElement('button');
      this.#cancelButton.type = 'button';
      this.#cancelButton.className = 'nd-btn nd-btn-secondary nd-btn-sm';
      this.#cancelButton.textContent = 'Cancel example download';
      this.append(label, this.#select, this.#guidance, this.#message, this.#cancelButton);
      bindInfoTooltips(this);
      this.#renderOptions();
      this.#folder = doc.createElement('input');
      this.#folder.type = 'file';
      this.#folder.setAttribute('webkitdirectory', '');
      this.#select.addEventListener('change', () => this.#choose());
      this.#select.addEventListener('focus', this.#renderActions);
      this.#select.addEventListener('pointerdown', this.#renderActions);
      this.#cancelButton.addEventListener('click', () => this.cancel());
      this.#refresh();
    }

    #option(text, value = '', action) {
      const node = this.ownerDocument.createElement('option');
      node.value = value;
      node.textContent = text;
      if (action) node.dataset.action = action;
      return node;
    }

    #promptText() {
      if (this.#examples.length === 0) return 'Load data…';
      return this.#fileActions ? 'Load data or example…' : 'Choose an example…';
    }

    #syncPrompt() {
      const first = this.#select?.options[0];
      if (!first) return;
      const label = this.#showLoaded ? this.#loadedLabel : null;
      first.textContent = label ?? this.#promptText();
      // Hide the placeholder row from the open menu while it mirrors the loaded
      // example so the menu does not list that example twice.
      first.hidden = Boolean(label);
    }

    #renderOptions() {
      this.#releaseInput();
      const uploadOnly = this.#examples.length === 0;
      this.toggleAttribute('data-upload-only', uploadOnly);
      this.hidden = uploadOnly && !this.#fileActions;
      const label = this.#showLoaded ? this.#loadedLabel : null;
      this.#select.replaceChildren(this.#option(label ?? this.#promptText()));
      for (const example of this.#examples) this.#select.append(this.#option(example.label, example.id));
      if (this.#showLoaded) this.#syncPrompt();
      this.#renderActions();
    }

    #releaseInput() {
      if (!this.#select) return;
      this.#actionsFor?.closest('.nd-file')?.classList.remove('nd-file-merged');
      this.#actionsFor = null;
      this.#select.querySelectorAll('hr, option[data-action]').forEach(node => node.remove());
      this.#guidance.hidden = true;
      this.#guidance.textContent = '';
    }

    // Actions carry empty values so the options still list exactly the manifest's
    // examples. Apps may add or replace their file field after the selector, so
    // this reruns when the select is focused or pressed.
    #renderActions = () => {
      const input = this.#fileActions ? primaryInput(this.#boundScope ?? this.#scope) : null;
      if (input === this.#actionsFor) return;
      this.#releaseInput();
      if (!input) return;
      this.#actionsFor = input;
      // Keep the app's own format guidance when the picker absorbs the drop box.
      const field = input.closest('.nd-file');
      const hint = field?.querySelector(':scope > span')?.textContent.trim() ?? '';
      this.#guidance.textContent = hint.length <= 90 ? hint : '';
      this.#guidance.hidden = !this.#guidance.textContent;
      if (this.#examples.length) this.#select.append(this.ownerDocument.createElement('hr'));
      this.#select.append(this.#option('Load files…', '', 'files'));
      // Scans offer a folder; another input opts in with data-neurodesk-folder.
      if (input.dataset.neurodeskInput === 'image' || input.hasAttribute('data-neurodesk-folder')) this.#select.append(this.#option('Load folder…', '', 'folder'));
      const localMountsDisabled = this.ownerDocument.documentElement?.getAttribute('data-neurodesk-local-mounts') === 'disabled'
        || this.ownerDocument.querySelector('script[data-neurodesk-app-shell]')?.dataset?.localMounts === 'disabled';
      if (!localMountsDisabled) this.#select.append(this.#option('Local folders…', '', 'local-folders'));
      field?.classList.add('nd-file-merged');
    };

    async #choose() {
      if (this.disabled || !this.isConnected) return;
      const pick = ++this.#picks;
      const action = this.#select.selectedOptions[0]?.dataset.action;
      if (!action) return this.#load();
      this.#select.value = '';
      const target = this.#actionsFor;
      if (!target) return;
      const current = () => pick === this.#picks
        && this.isConnected && !this.disabled
        && this.#actionsFor === target && primaryInput(this.#boundScope) === target;
      if (!current()) return;
      if (action === 'local-folders') {
        this.dispatchEvent(new view.CustomEvent('nd-open-local-folders', {
          bubbles: true,
          composed: true,
          detail: { target, trigger: this.#select },
        }));
        return;
      }
      // Chromium's file input dialogs say "Upload"; its File System Access pickers
      // say "Open" or "Select". Other browsers have only the input's picker.
      if (view.showOpenFilePicker && view.showDirectoryPicker) {
        try {
          const files = action === 'folder'
            ? await filesFromDirectoryHandle(await view.showDirectoryPicker({ mode: 'read' }))
            : await Promise.all((await view.showOpenFilePicker({ multiple: target.multiple })).map(handle => handle.getFile()));
          // A file, folder or example chosen while this folder was read replaces it.
          if (files.length && current()) deliverFiles(target, files);
          return;
        } catch (error) {
          if (error?.name === 'AbortError') return;
        }
      }
      if (!current()) return;
      const input = action === 'folder' ? this.#folder : target;
      if (action === 'folder') {
        input.onchange = () => {
          if (current() && input.files.length) deliverFiles(target, [...input.files]);
          input.value = '';
        };
      }
      try {
        input.showPicker();
      } catch (error) {
        // A browser that withholds activation from a select's change event refuses the
        // picker; show the drop box again so the user can open it directly.
        if (error?.name !== 'NotAllowedError') return input.click();
        this.#actionsFor?.closest('.nd-file')?.classList.remove('nd-file-merged');
        this.#guidance.hidden = true;
        this.#guidance.textContent = '';
        this.#message.hidden = false;
        this.#message.textContent = 'Use the file box below to choose your files.';
      }
    }

    #bindScope() {
      this.#unbindScope();
      this.#boundScope = this.#scope ?? this.closest('nd-imaging-workspace, .nd-imaging-workspace, [data-example-scope], form, #workspace') ?? this.parentElement;
      this.#boundScope?.addEventListener('change', this.#replaced, true);
      this.#boundScope?.addEventListener('drop', this.#replaced, true);
      this.#boundScope?.addEventListener('nd-files', this.#inputReport);
      if (this.#select) this.#renderActions();
    }

    #unbindScope() {
      this.#boundScope?.removeEventListener('change', this.#replaced, true);
      this.#boundScope?.removeEventListener('drop', this.#replaced, true);
      this.#boundScope?.removeEventListener('nd-files', this.#inputReport);
      this.#releaseInput();
      this.#boundScope = undefined;
    }

    #inputReport = event => {
      if (event.target === this.#actionsFor && event.detail?.cancelPending === true) this.#picks += 1;
      if (!this.#showLoaded || this.#active) return;
      const files = event.detail?.files;
      const empty = Array.isArray(files)
        ? files.length === 0
        : typeof files === 'object' && files !== null && typeof files[Symbol.iterator] === 'function' && [...files].length === 0;
      if (empty) this.#forgetLoaded();
    };

    #replaced = event => {
      if (event.type !== 'drop' && !event.target?.matches('input[type="file"]')) return;
      this.reset();
    };

    #describe(example) {
      if (!this.#info) return;
      const text = example ? [example.description, example.expectedResult].filter(Boolean).join(' ') : '';
      this.#info.querySelector('.nd-info-tooltip').textContent = text;
      this.#info.hidden = !text;
    }

    #status(state, text, error = false, extra = {}, inline = true) {
      this.dataset.exampleState = state;
      if (this.hasAttribute('footer-status')) inline = false;
      this.#message.hidden = !inline;
      this.#message.textContent = inline ? text : '';
      this.#onStatus?.(text, error);
      this.dispatchEvent(new view.CustomEvent('nd-example-status', {
        bubbles: true,
        composed: true,
        detail: { state, message: text, error, ...extra },
      }));
    }

    #refresh() {
      if (!this.#select) return;
      this.#select.disabled = this.disabled || this.#active !== null;
      this.#cancelButton.hidden = this.#active === null || this.hasAttribute('footer-status');
      this.setAttribute('aria-busy', String(this.#active !== null));
    }

    #forgetLoaded() {
      if (this.#loadedLabel === null) return;
      this.#loadedLabel = null;
      this.#syncPrompt();
    }

    /** Forget the loaded example because the user replaced its images another way. */
    reset() {
      this.#picks += 1;
      if (this.#active) {
        this.cancel();
        return;
      }
      if (!this.#select) return;
      if (this.#showLoaded) {
        this.#loadedLabel = null;
        this.#select.value = '';
        this.#syncPrompt();
      }
      delete this.dataset.exampleId;
      this.dataset.exampleState = 'idle';
      this.#message.textContent = '';
      this.#describe(null);
    }

    cancel() {
      this.#picks += 1;
      if (!this.#active) {
        if (this.#showLoaded) this.#forgetLoaded();
        return;
      }
      const job = this.#active;
      this.#active = null;
      job.abort();
      if (this.#showLoaded) this.#forgetLoaded();
      this.#select.value = '';
      delete this.dataset.exampleId;
      this.#refresh();
      this.#status('cancelled', 'Example loading cancelled. Load the example again to retry.');
    }

    async #load() {
      const selection = this.#examples.find(item => item.id === this.#select.value);
      if (!selection || this.disabled || !this.isConnected) return;
      const index = this.#rotationIndex.get(selection.id) ?? 0;
      const example = selection.rotation
        ? this.#examples.find(item => item.id === selection.rotation[index % selection.rotation.length])
        : selection;
      if (!example || example.rotation) {
        this.cancel();
        if (this.#showLoaded) this.#forgetLoaded();
        this.#select.value = '';
        delete this.dataset.exampleId;
        this.#describe(null);
        this.#status('error', 'The example rotation refers to an unavailable scan.', true);
        return;
      }
      this.cancel();
      const controller = new AbortController();
      this.#active = controller;
      if (this.#showLoaded) this.#forgetLoaded();
      delete this.dataset.exampleId;
      this.#describe(null);
      const assertCurrent = () => {
        controller.signal.throwIfAborted();
        if (this.#active !== controller || !this.isConnected) {
          throw new view.DOMException('Example loading cancelled', 'AbortError');
        }
      };
      this.#refresh();
      this.#status('loading', `Loading ${example.label}…`);
      const onRetry = ({ status, reason, delay }) => {
        if (this.#active !== controller) return;
        const seconds = Math.ceil(delay / 1000);
        if (reason === 'stalled') {
          this.#status('loading', `The example download stalled; retrying in ${seconds} s…`);
        } else if (reason === 'interrupted') {
          this.#status('loading', `The example download was interrupted; retrying in ${seconds} s…`);
        } else {
          this.#status('loading', `The example host is busy (HTTP ${status}); retrying in ${seconds} s…`);
        }
      };
      let message = `${example.label} loaded.`;
      let inlineMessage = true;
      try {
        await this.#onLoad(example, {
          signal: controller.signal,
          assertCurrent,
          setMessage(text, { inline = true } = {}) {
            message = text;
            inlineMessage = inline;
          },
          async fetchFiles() {
            const files = await Promise.all(example.files.map(async asset => {
              assertCurrent();
              let bytes;
              try {
                bytes = await fetchExampleFile(asset, fetchModel, {
                  signal: controller.signal,
                  retries: 4,
                  transferRetries: TRANSFER_RETRIES,
                  onRetry,
                });
              } catch (error) {
                if (error.message === 'Model SHA-256 mismatch') {
                  throw new Error(`The checksum for ${asset.name} did not match.`, { cause: error });
                }
                const status = /^Model download failed \((\d+)\)/.exec(error.message)?.[1];
                if (status) throw new Error(`Could not download ${asset.name} (HTTP ${status}).`, { cause: error });
                if (error.name === 'TimeoutError') {
                  throw new Error(`The download of ${asset.name} stalled (${error.message}).`, { cause: error });
                }
                throw error;
              }
              assertCurrent();
              return new view.File([bytes], asset.name);
            }));
            assertCurrent();
            return files;
          },
        });
        assertCurrent();
        if (selection.rotation) this.#rotationIndex.set(selection.id, index + 1);
        if (this.#showLoaded) {
          this.#loadedLabel = example.label;
          this.#syncPrompt();
        }
        this.dataset.exampleId = example.id;
        this.#describe(example);
        this.#status('ready', message, false, { exampleId: example.id, description: example.description, expectedResult: example.expectedResult }, inlineMessage);
      } catch (error) {
        if (this.#active === controller && !controller.signal.aborted) {
          controller.abort();
          this.#status('error', `${error.message} Load the example again to retry.`, true);
        }
      } finally {
        if (this.#active === controller) {
          this.#active = null;
          this.#select.value = '';
          this.#refresh();
        }
      }
    }
  }, view);
}

export function createExampleSelector({ examples, onLoad, onStatus = () => {}, scope, fileActions = true, footerStatus = false, showLoaded = false }, doc = globalThis.document) {
  defineExampleSelector(doc.defaultView);
  const element = doc.createElement('nd-example-selector');
  element.toggleAttribute('footer-status', footerStatus);
  element.examples = examples;
  element.onLoad = onLoad;
  element.onStatus = onStatus;
  element.scope = scope;
  element.fileActions = fileActions;
  element.showLoaded = showLoaded;
  return element;
}
