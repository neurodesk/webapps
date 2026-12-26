import assert from 'node:assert/strict';
import test from 'node:test';
import { createSeriesReview } from '../src/review.js';

function createFakeDom() {
  class FakeNode {
    constructor(tagName) {
      this.tagName = tagName ? tagName.toUpperCase() : '#TEXT';
      this.parentElement = null;
      this.childNodes = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.className = '';
      this.textContent = '';
      this.id = '';
      this.type = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.inert = false;
      this.open = false;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const name of names) set.add(name);
          this.className = [...set].join(' ');
        },
      };
    }

    get children() {
      return this.childNodes.filter((child) => child.tagName !== '#TEXT');
    }

    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') {
          const text = new FakeNode(null);
          text.textContent = node;
          text.parentElement = this;
          this.childNodes.push(text);
        } else {
          node.parentElement = this;
          this.childNodes.push(node);
        }
      }
    }

    prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const node = nodes[i];
        node.parentElement = this;
        this.childNodes.unshift(node);
      }
    }

    replaceChildren(...nodes) {
      for (const child of this.childNodes) child.parentElement = null;
      this.childNodes = [];
      this.append(...nodes);
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }

    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }

    removeAttribute(name) {
      this.attributes.delete(name);
    }

    hasAttribute(name) {
      return this.attributes.has(name);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatch(type, target = this) {
      const event = { type, target };
      for (let cur = this; cur; cur = cur.parentElement) {
        for (const fn of cur.listeners.get(type) ?? []) fn(event);
      }
    }

    matches(selector) {
      return selector.split(',').map((s) => s.trim()).some((part) => {
        const attr = /^\[([^=\]]+)="([^"]*)"\]$/.exec(part);
        if (attr) {
          const [, name, val] = attr;
          if (name.startsWith('data-')) {
            const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            return this.dataset[key] === val || this.attributes.get(name) === val;
          }
          return this.attributes.get(name) === val;
        }
        return this.tagName.toLowerCase() === part.toLowerCase();
      });
    }

    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }

    querySelector(selector) {
      for (const child of this.children) {
        if (child.matches(selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }

    querySelectorAll(selector, out = []) {
      for (const child of this.children) {
        if (child.matches(selector)) out.push(child);
        child.querySelectorAll(selector, out);
      }
      return out;
    }

    setCustomValidity(message) { this.validationMessage = message; }
    reportValidity() { return !this.validationMessage; }
    focus() {}
  }

  return {
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const node = new FakeNode(null);
      node.textContent = text;
      return node;
    },
  };
}

function makeItem(id, description, type = 'T1w') {
  return {
    id,
    description,
    type,
    volumes: 1,
    metadata: {},
    targets: [],
    reviewed: true,
    acquisition: '',
    direction: '',
    bval: '',
    bvec: '',
  };
}

test('locked or inert review table ignores row clicks and keeps editor inputs disabled', (t) => {
  const previous = globalThis.document;
  const doc = createFakeDom();
  globalThis.document = doc;
  t.after(() => { globalThis.document = previous; });

  const report = doc.createElement('section');
  const rows = doc.createElement('tbody');
  const editor = doc.createElement('div');
  report.append(rows, editor);

  const selected = [];
  const review = createSeriesReview({
    rows,
    editor,
    onChange: () => {},
    onSelect: (item) => selected.push(item?.id ?? null),
  });

  const first = makeItem('series1', 'Series 1 · MPRAGE');
  const second = makeItem('series2', 'Series 2 · FLAIR', 'FLAIR');
  review.render([first, second]);
  assert.deepEqual(selected, ['series1']);

  // Simulate export locking (busy(true)): inert section + disabled controls + review.setLocked(true).
  const initialInputs = editor.querySelectorAll('input, select, textarea, button');
  assert.ok(initialInputs.length > 0);
  for (const ctrl of report.querySelectorAll('input, select, textarea, button')) ctrl.disabled = true;
  report.inert = true;
  review.setLocked(true);

  // Clicking the second row's label cell or Edit button must NOT rebuild #seriesEditor or re-enable inputs.
  const secondRow = rows.children[1];
  const labelCell = secondRow.children[0];
  labelCell.dispatch('click');
  secondRow.querySelector('button').dispatch('click');

  assert.deepEqual(selected, ['series1'], 'locked row click must not change selected preview');
  assert.equal(rows.children[0].getAttribute('aria-current'), 'true');
  assert.equal(secondRow.getAttribute('aria-current'), null);
  assert.ok(
    editor.querySelectorAll('input, select, textarea, button').every((ctrl) => ctrl.disabled === true),
    'editor controls must stay disabled while locked',
  );

  // Even if only ancestor `.inert = true` is set without setLocked, row clicks stay blocked.
  review.setLocked(false);
  labelCell.dispatch('click');
  assert.deepEqual(selected, ['series1'], 'inert container must block row clicks even without setLocked');

  // Once unlocked and no longer inert, clicking the second row switches selection and rebuilds enabled controls.
  report.inert = false;
  labelCell.dispatch('click');
  assert.deepEqual(selected, ['series1', 'series2']);
  assert.equal(secondRow.getAttribute('aria-current'), 'true');
  assert.ok(editor.querySelectorAll('input, select, textarea, button').every((ctrl) => ctrl.disabled === false));
});

test('editing scan type on the already-active series does not re-trigger onSelect', (t) => {
  const previous = globalThis.document;
  const doc = createFakeDom();
  globalThis.document = doc;
  t.after(() => { globalThis.document = previous; });

  const rows = doc.createElement('tbody');
  const editor = doc.createElement('div');
  const selected = [];
  const review = createSeriesReview({
    rows,
    editor,
    onChange: () => {},
    onSelect: (item) => selected.push(item?.id ?? null),
  });

  const first = makeItem('series1', 'Series 1 · MPRAGE', 'T1w');
  const second = makeItem('series2', 'Series 2 · T2w', 'T2w');
  review.render([first, second]);
  assert.deepEqual(selected, ['series1']);

  // Change scan type on series1: editor updates for DWI fields, but onSelect is NOT fired again.
  const typeSelect = rows.children[0].querySelector('select');
  typeSelect.value = 'dwi';
  typeSelect.dispatch('change');
  assert.equal(first.type, 'dwi');
  assert.deepEqual(selected, ['series1'], 'changing scan type on active row must not reset preview');

  // Clicking series1 again does not re-fire onSelect; clicking series2 does.
  rows.children[0].children[0].dispatch('click');
  assert.deepEqual(selected, ['series1']);
  rows.children[1].children[0].dispatch('click');
  assert.deepEqual(selected, ['series1', 'series2']);
});

test('series warnings are flagged on the table row and shown in the metadata editor', (t) => {
  const previous = globalThis.document;
  const doc = createFakeDom();
  globalThis.document = doc;
  t.after(() => { globalThis.document = previous; });

  const rows = doc.createElement('tbody');
  const editor = doc.createElement('div');
  const review = createSeriesReview({ rows, editor, onChange: () => {}, onSelect: () => {} });

  const warned = {
    ...makeItem('series1', 'Series 5 · T1 MPRAGE', 'T1w'),
    warnings: ['Missing or unequal slices detected (dcm2niix wrote an _Eq resampled companion).'],
  };
  review.render([warned]);

  assert.equal(rows.children[0].dataset.flag, 'warning');
  const rowMsg = rows.children[0].querySelector('p');
  assert.ok(rowMsg);
  assert.match(rowMsg.textContent, /Warning: Missing or unequal slices/);
  const editorMsg = editor.querySelector('p');
  assert.ok(editorMsg);
  assert.match(editorMsg.textContent, /Missing or unequal slices/);
});
