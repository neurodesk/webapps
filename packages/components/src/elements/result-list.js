import { createElement } from '../core/dom.js';
import { fileFormat } from '../core/resultFile.js';
import { canOpenResult } from '../ui/resultDestinations.js';
import { defineElement } from './define.js';

let nextLabel = 0;
let actionsPromise;

async function loadActions() {
  const [{ renderResultHandoff }, { renderResultLocalSave }] = await Promise.all([
    import('../ui/resultHandoff.js'),
    import('../ui/resultLocalSave.js'),
  ]);
  return { renderResultHandoff, renderResultLocalSave };
}

function resultFormat(result, label) {
  const format = fileFormat(result);
  return String(label).toLowerCase().includes(format.toLowerCase()) ? '' : format;
}

export function defineResultList(view = globalThis.window) {
  return defineElement('nd-result-list', (window) => class ResultList extends window.HTMLElement {
    #generation = 0;
    #actions;
    #disconnected = false;
    actionsReady = Promise.resolve();

    constructor() {
      super();
      this.stageLabels ??= {};
      this._rendered = false;
      this._editingEnabled = true;
    }

    canOpen(format) {
      return canOpenResult(this.ownerDocument, format);
    }

    // The owner calls this after a preview commits, including changes from
    // toolbar actions. A failed load must never move the highlight.
    setActive(stage) {
      for (const button of this.querySelectorAll('.nd-view-btn:not([hidden])')) {
        const active = button.closest('[data-stage]').dataset.stage === stage;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      }
    }

    // Off while an edit session is open: one result is edited at a time.
    setEditingEnabled(enabled) {
      this._editingEnabled = enabled;
      for (const button of this.querySelectorAll('.nd-edit-btn')) button.disabled = !enabled;
      this._handoff?.setEnabled(enabled);
      this._localSave?.setEnabled(enabled);
    }

    connectedCallback() {
      if (!this._rendered) this.render();
      else if (this.#disconnected) {
        this.#disconnected = false;
        const rows = [...this.querySelectorAll(':scope > .nd-volume-toggle')];
        if (rows.length) this.#wireActions(rows, ++this.#generation);
      }
    }

    disconnectedCallback() {
      queueMicrotask(() => {
        if (!this.isConnected) {
          this.#disconnected = true;
          this.#generation++;
          this._handoff?.cancel();
          this._localSave?.destroy();
          this._localSave = null;
        }
      });
    }

    // Rows are kept, keyed by stage, when a re-render leaves their structure
    // unchanged: an app that re-renders while the user presses a button (say,
    // on a field's change event, which fires as the pointer goes down) must
    // not replace the button before its click arrives.
    render(results = {}, stageOrder = Object.keys(results)) {
      const generation = ++this.#generation;
      this._rendered = true;
      const doc = this.ownerDocument;
      if (!stageOrder.length) {
        this.actionsReady = Promise.resolve();
        this._handoff?.cancel();
        this._handoff = null;
        this._localSave?.destroy();
        this._localSave = null;
        this.replaceChildren(createElement('p', {
          className: 'nd-empty-state',
          text: 'No results yet',
          ownerDocument: doc,
        }));
        return;
      }
      const existing = new Map();
      for (const row of this.querySelectorAll(':scope > .nd-volume-toggle')) existing.set(row.dataset.stage, row);
      const rows = stageOrder.map((stage) => {
        const result = results[stage];
        const name = this.stageLabels[stage] || result?.description || stage;
        const label = result?.edited === true ? `${name} (edited)` : name;
        const signature = rowSignature(result, label);
        const kept = existing.get(stage);
        if (kept && kept._signature === signature) {
          kept._result = result;
          const checkbox = kept.querySelector('.nd-result-visibility input');
          if (checkbox) checkbox.checked = result.visible;
          return kept;
        }
        return this._createRow(stage, result, label, signature);
      });
      this.querySelector(':scope > .nd-empty-state')?.remove();
      for (const row of existing.values()) {
        if (!rows.includes(row)) row.remove();
      }
      rows.forEach((row, index) => {
        if (this.children[index] !== row) this.insertBefore(row, this.children[index] ?? null);
      });
      this.archive?.(this, rows.map(row => row._result));
      this.#wireActions(rows, generation);
    }

    #wireActions(rows, generation) {
      // Keep row changes and, once loaded, updates to existing controls
      // synchronous. A pending save or handoff must be cancelled immediately.
      if (generation !== this.#generation || this.#disconnected) return;
      if (this.#actions) {
        this.#renderActions(rows);
        return;
      }
      actionsPromise ??= loadActions().catch(error => {
        actionsPromise = undefined;
        throw error;
      });
      this.actionsReady = actionsPromise.then(actions => {
        if (generation !== this.#generation || rows.some(row => row.parentNode !== this)) return;
        this.#actions = actions;
        this.#renderActions(rows);
      });
      this.actionsReady.catch(error => console.error('Could not load result actions', error));
    }

    #renderActions(rows) {
      this._handoff = this.#actions.renderResultHandoff(this, rows, this._handoff);
      this._handoff?.setEnabled(this._editingEnabled);
      this._localSave = this.#actions.renderResultLocalSave(this, rows, this._localSave);
      this._localSave?.setEnabled(this._editingEnabled);
    }

    _createRow(stage, result, label, signature) {
      const doc = this.ownerDocument;
      const window = doc.defaultView;
      const emit = (name, detail) => this.dispatchEvent(new window.CustomEvent(name, {
        detail,
        bubbles: true,
        composed: true,
      }));
      let row;
      const labelId = `nd-result-label-${++nextLabel}`;
      // Preserve stage indexing for apps that address the View buttons by position.
      const viewButton = () => createElement('button', {
        className: 'nd-view-btn',
        type: 'button',
        title: result?.viewable === false ? 'Download to open' : 'View',
        hidden: result?.viewable === false,
        'aria-describedby': labelId,
        text: 'View',
        disabled: result?.viewable === false && typeof result?.visible !== 'boolean',
        ownerDocument: doc,
        onclick: () => emit('nd-view', { stage, result: row._result }),
      });
      const viewControl = typeof result?.visible === 'boolean'
        ? createElement('label', {
          className: 'nd-result-visibility',
          title: `Show or hide ${label}`,
          ownerDocument: doc,
        }, [createElement('input', {
          type: 'checkbox',
          checked: result.visible,
          'aria-label': `Show ${label}`,
          ownerDocument: doc,
          onchange: (event) => emit('nd-visibility-change', {
            stage,
            result: row._result,
            visible: event.currentTarget.checked,
            input: event.currentTarget,
          }),
        })])
        : viewButton();
      row = createElement('div', {
        className: 'nd-volume-toggle',
        'data-stage': stage,
        ownerDocument: doc,
      }, [
        viewControl,
        ...(typeof result?.visible === 'boolean' && result.viewable ? [viewButton()] : []),
        createElement('span', {
          className: 'nd-stage-label',
          id: labelId,
          'data-format': resultFormat(result, label) || null,
          text: label,
          ownerDocument: doc,
        }),
        result?.editable === true ? createElement('button', {
          className: 'nd-edit-btn',
          type: 'button',
          title: 'Edit in the viewer',
          text: 'Edit',
          'aria-describedby': labelId,
          disabled: !this._editingEnabled,
          ownerDocument: doc,
          onclick: () => emit('nd-edit', { stage, result: row._result }),
        }) : null,
        createElement('button', {
          className: 'nd-download-btn',
          type: 'button',
          title: 'Download',
          text: 'Download',
          'aria-describedby': labelId,
          ownerDocument: doc,
          onclick: () => emit('nd-download', { stage, result: row._result }),
        }),
      ]);
      row._result = result;
      row._signature = signature;
      return row;
    }
  }, view);
}

// What a row's markup depends on, besides the result it reports.
function rowSignature(result, label) {
  return JSON.stringify([label, resultFormat(result, label), typeof result?.visible === 'boolean', Boolean(result?.viewable), result?.viewable === false, result?.editable === true, result?.edited === true]);
}

export function createResultList(options = {}, doc = globalThis.document) {
  const target = typeof options.element === 'string'
    ? doc.getElementById(options.element)
    : options.element;
  doc = target?.ownerDocument || doc;
  defineResultList(doc.defaultView);
  const element = target?.localName === 'nd-result-list' ? target : doc.createElement('nd-result-list');
  element.stageLabels = options.stageLabels || element.stageLabels;
  element.archive = options.archive;
  if (options.onView) {
    element.addEventListener('nd-view', ({ detail }) => options.onView(detail.stage, detail.result));
  }
  if (options.onDownload) {
    element.addEventListener('nd-download', ({ detail }) => options.onDownload(detail.stage, detail.result));
  }
  if (options.onEdit) {
    element.addEventListener('nd-edit', ({ detail }) => options.onEdit(detail.stage, detail.result));
  }
  if (options.onVisibilityChange) {
    element.addEventListener('nd-visibility-change', ({ detail }) => {
      options.onVisibilityChange(detail.stage, detail.visible, detail.result, detail.input);
    });
  }
  if (target && target !== element) {
    for (const attribute of target.attributes) element.setAttribute(attribute.name, attribute.value);
    target.replaceWith(element);
  }
  return element;
}
