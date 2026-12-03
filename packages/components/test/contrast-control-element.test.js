import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createViewerToolbar } from '../src/elements/viewer-toolbar.js';
import { bindViewerContrast, createContrastControl, defineContrastControl } from '../src/elements/contrast-control.js';

function createMockAdapter(initialTargets = [], { autoRange } = {}) {
  let targets = initialTargets.map((t) => ({ ...t }));
  const listeners = new Set();
  const writes = [];
  const resets = [];
  const sampleCalls = [];
  return {
    writes,
    resets,
    sampleCalls,
    getTargets(opts) {
      sampleCalls.push(opts?.sample);
      return targets.map((t) => ({ ...t }));
    },
    setTargets(next, hint) {
      targets = next.map((t) => ({ ...t }));
      for (const fn of listeners) fn(hint);
    },
    setWindow(id, range) {
      writes.push({ id, ...range });
      const target = targets.find((t) => t.id === id);
      if (target) {
        target.min = range.min;
        target.max = range.max;
      }
      for (const fn of listeners) fn();
    },
    reset(id) {
      resets.push(id);
      const target = targets.find((t) => t.id === id);
      if (target) {
        target.min = target.initialMin;
        target.max = target.initialMax;
      }
      for (const fn of listeners) fn();
      return target ? { min: target.min, max: target.max } : null;
    },
    autoRange(id) {
      if (autoRange) return autoRange(id);
      const target = targets.find((t) => t.id === id);
      return target && !target.constant ? { min: target.robustMin, max: target.robustMax } : null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

const SAMPLE_MRI = {
  id: 'main:v1',
  label: 'T1.nii.gz',
  min: 100,
  max: 900,
  initialMin: 100,
  initialMax: 900,
  robustMin: 150,
  robustMax: 850,
  fullMin: 0,
  fullMax: 1000,
  integer: false,
  signed: false,
  constant: false,
};

test('contrast control imports in Node and registration is explicit and per-window', () => {
  assert.equal(globalThis.window, undefined);
  const first = new JSDOM();
  const second = new JSDOM();
  assert.equal(first.window.customElements.get('nd-contrast-control'), undefined);
  const ctor = defineContrastControl(first.window);
  assert.equal(defineContrastControl(first.window), ctor);
  assert.notEqual(defineContrastControl(second.window), ctor);
  first.window.close();
  second.window.close();
});

test('toolbar contrast trigger starts disabled without targets, opens second row, and Escape restores focus', (t) => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  const adapter = createMockAdapter([]);
  const toolbar = createViewerToolbar({
    contrast: adapter,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
  }, window.document);
  window.document.body.append(toolbar);

  const trigger = toolbar.control('contrastToggle');
  assert.ok(trigger, 'Contrast trigger rendered');
  assert.equal(toolbar.control('windowMin'), null, 'legacy inline window inputs omitted when contrast is enabled');
  assert.equal(trigger.disabled, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(toolbar.contrast.hidden, true);
  assert.equal(toolbar.contrast.getAttribute('role'), 'group');

  adapter.setTargets([SAMPLE_MRI]);
  assert.equal(trigger.disabled, false);
  assert.equal(toolbar.contrast.hidden, true);
  assert.equal(adapter.sampleCalls.at(-1), false, 'closed contrast row must defer voxel sampling');

  trigger.click();
  assert.equal(toolbar.contrast.isOpen, true);
  assert.equal(toolbar.contrast.hidden, false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(adapter.sampleCalls.at(-1), true, 'opening contrast row must request exact voxel sampling');

  const firstInput = toolbar.contrast.querySelector('[data-role="first"]');
  firstInput.focus();
  firstInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(toolbar.contrast.isOpen, false);
  assert.equal(toolbar.contrast.hidden, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(window.document.activeElement, trigger);
});

test('Min/Max and W/L modes synchronize accurately and single-field edits preserve exact companion values', (t) => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  // Min=100.4 and Max=2001.7 on a 4000-span display rounded as "100" and "2002"
  const unrounded = { ...SAMPLE_MRI, min: 100.4, max: 2001.7, initialMin: 100.4, initialMax: 2001.7, fullMax: 4000 };
  const adapter = createMockAdapter([unrounded]);
  const toolbar = createViewerToolbar({ contrast: adapter, overlay: false, colormap: false, download: false, screenshot: false }, window.document);
  window.document.body.append(toolbar);
  toolbar.contrast.open();

  const firstInput = toolbar.contrast.querySelector('[data-role="first"]');
  const secondInput = toolbar.contrast.querySelector('[data-role="second"]');
  const wlBtn = toolbar.contrast.querySelector('[data-mode="wl"]');

  // Pressing Enter without modifying text writes nothing (no silent rounding drift)
  firstInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(adapter.writes.length, 0);

  // Editing Min alone preserves exact unrounded Max (2001.7, NOT rounded 2002)
  firstInput.value = '150';
  firstInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  // Subsequent change/blur with unchanged value must not double-commit
  firstInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(adapter.writes.length, 1);
  assert.deepEqual(adapter.writes[0], { id: SAMPLE_MRI.id, min: 150, max: 2001.7 });

  // Switch to W/L: exact width = 1851.7; editing Level alone preserves exact width
  wlBtn.click();
  assert.equal(wlBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(window.localStorage.getItem('nd-contrast-mode'), 'wl');
  firstInput.value = '1200';
  firstInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  const last = adapter.writes.at(-1);
  assert.ok(Math.abs((last.max - last.min) - 1851.7) < 1e-9, `width preserved: ${last.max - last.min}`);

  // Invalid width <= 0 or empty string reverts without writing
  const prevWrites = adapter.writes.length;
  secondInput.value = '0';
  secondInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  firstInput.value = '';
  firstInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(adapter.writes.length, prevWrites);
});

test('single-thumb drag and overlapping thumbs resolve deterministically on first touch without quantizing the opposite endpoint', (t) => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  const target = { ...SAMPLE_MRI, min: 1000, max: 2000.91, initialMin: 1000, initialMax: 2000.91, fullMin: 0, fullMax: 65535, robustMin: 0, robustMax: 65535 };
  const adapter = createMockAdapter([target]);
  const control = createContrastControl({ source: adapter }, window.document);
  window.document.body.append(control);
  control.open();

  const rangeMin = control.querySelector('.nd-contrast-range-min');
  const rangeMax = control.querySelector('.nd-contrast-range-max');
  const slider = control.querySelector('.nd-contrast-slider');
  const selected = control.querySelector('.nd-contrast-selected');

  // Keyboard/programmatic input on rangeMin preserves exact untouched max (2000.91)
  rangeMin.value = '10';
  rangeMin.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(adapter.writes.at(-1).max, 2000.91, 'untouched max endpoint must not be quantized');

  // Overlapping thumbs on tick 500 ([500, 500.5] on 0..1000)
  const midTarget = { ...SAMPLE_MRI, id: 'main:mid', min: 500, max: 500.5, initialMin: 500, initialMax: 500.5, fullMin: 0, fullMax: 1000, robustMin: 0, robustMax: 1000 };
  adapter.setTargets([midTarget]);
  assert.equal(rangeMin.value, rangeMax.value);
  assert.equal(selected.classList.contains('nd-contrast-selected-narrow'), true);

  slider.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 24, right: 200, bottom: 24 });
  const PointerCtor = window.PointerEvent || window.MouseEvent;

  // 1) First touch left of overlapping thumbs (clientX=90, drag to 50) moves ONLY min, preserving exact max (500.5)
  slider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 90, button: 0, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointermove', { clientX: 50, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointerup', { clientX: 50, bubbles: true }));
  assert.equal(adapter.writes.at(-1).min, 250);
  assert.equal(adapter.writes.at(-1).max, 500.5);

  // 2) First touch dead-center on tick 500 (clientX=100), drag LEFT -> resolves to min
  adapter.setTargets([midTarget]);
  slider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 100, button: 0, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointermove', { clientX: 60, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointerup', { clientX: 60, bubbles: true }));
  assert.equal(adapter.writes.at(-1).min, 300);
  assert.equal(adapter.writes.at(-1).max, 500.5);

  // 3) First touch dead-center on tick 500 (clientX=100), drag RIGHT -> resolves to max
  adapter.setTargets([midTarget]);
  slider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 100, button: 0, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointermove', { clientX: 140, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointerup', { clientX: 140, bubbles: true }));
  assert.equal(adapter.writes.at(-1).min, 500);
  assert.equal(adapter.writes.at(-1).max, 700);

  // 4) Both thumbs pinned near right edge [990, 1000]: touching at 199 and dragging left pulls min left
  adapter.setTargets([{ ...midTarget, min: 990, max: 1000 }]);
  slider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 199, button: 0, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointermove', { clientX: 100, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointerup', { clientX: 100, bubbles: true }));
  assert.equal(adapter.writes.at(-1).min, 500);
  assert.equal(adapter.writes.at(-1).max, 1000);
});

test('Auto, Reset, late async Auto cancellation, focused draft protection, and middle-bar Level pan work end to end', async (t) => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  let resolveSlowAuto = null;
  const adapter = createMockAdapter([SAMPLE_MRI], {
    autoRange: () => new Promise((resolve) => { resolveSlowAuto = resolve; }),
  });
  const toolbar = createViewerToolbar({ contrast: true, overlay: false, colormap: false, download: false, screenshot: false }, window.document);
  window.document.body.append(toolbar);
  bindViewerContrast(toolbar, adapter);
  toolbar.contrast.open();

  const trigger = toolbar.control('contrastToggle');
  const firstInput = toolbar.contrast.querySelector('[data-role="first"]');
  const secondInput = toolbar.contrast.querySelector('[data-role="second"]');
  const autoBtn = toolbar.contrast.querySelector('[data-action="auto"]');
  const resetBtn = toolbar.contrast.querySelector('[data-action="reset"]');
  const slider = toolbar.contrast.querySelector('.nd-contrast-slider');
  const selected = toolbar.contrast.querySelector('.nd-contrast-selected');

  // Start async Auto, then supersede with a manual edit before Auto resolves -> late Auto must be ignored
  autoBtn.click();
  firstInput.value = '220';
  firstInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  resolveSlowAuto({ min: 150, max: 850 });
  await Promise.resolve();
  assert.deepEqual(adapter.writes.at(-1), { id: SAMPLE_MRI.id, min: 220, max: 900 });
  assert.equal(trigger.classList.contains('nd-contrast-modified'), true);

  // Reset invokes adapter.reset and clears modified dot
  resetBtn.click();
  assert.deepEqual(adapter.resets, [SAMPLE_MRI.id]);
  assert.equal(trigger.classList.contains('nd-contrast-modified'), false);

  // Middle-bar pointer drag pans Level while preserving width (800)
  slider.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 24, right: 200, bottom: 24 });
  const PointerCtor = window.PointerEvent || window.MouseEvent;
  slider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 50, button: 0, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointermove', { clientX: 70, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointerup', { clientX: 70, bubbles: true }));
  assert.deepEqual(adapter.writes.at(-1), { id: SAMPLE_MRI.id, min: 200, max: 1000 });

  // External update does not clobber a focused numeric input draft, and editing back to the old rendered string still commits
  firstInput.focus();
  firstInput.value = '333';
  firstInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  adapter.setTargets([{ ...SAMPLE_MRI, min: 250, max: 750 }]);
  assert.equal(firstInput.value, '333', 'focused input preserved');
  assert.equal(Number(secondInput.value), 750, 'unfocused sibling input synced');
  firstInput.value = '200';
  firstInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  firstInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(adapter.writes.at(-1), { id: SAMPLE_MRI.id, min: 200, max: 750 });
});

test('pending async Auto is invalidated across A -> B -> A target switches and DOM disconnect pause', async (t) => {
  const { window } = new JSDOM('<!doctype html><body><div id="host"></div></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  const resolvers = [];
  const second = { ...SAMPLE_MRI, id: 'moving:v2', label: 'Moving', min: 0, max: 500, initialMin: 0, initialMax: 500, fullMax: 500 };
  const adapter = createMockAdapter([SAMPLE_MRI, second], {
    autoRange: () => new Promise((resolve) => resolvers.push(resolve)),
  });
  const control = createContrastControl({ source: adapter }, window.document);
  window.document.getElementById('host').append(control);
  control.open();

  const autoBtn = control.querySelector('[data-action="auto"]');

  // 1) Start async Auto on A, switch A -> B -> A via adapter hint before resolution -> stale Auto must be dropped
  autoBtn.click();
  adapter.setTargets([SAMPLE_MRI, second], { activeTargetId: second.id });
  adapter.setTargets([SAMPLE_MRI, second], { activeTargetId: SAMPLE_MRI.id });
  resolvers.shift()({ min: 150, max: 850 });
  await Promise.resolve();
  assert.equal(adapter.writes.length, 0, 'stale Auto from before A -> B -> A switch must not commit');

  // 2) Start async Auto, disconnect element (pausing subscription), reconnect, then resolve -> stale Auto must be dropped
  autoBtn.click();
  control.remove();
  await Promise.resolve();
  window.document.getElementById('host').append(control);
  resolvers.shift()({ min: 150, max: 850 });
  await Promise.resolve();
  assert.equal(adapter.writes.length, 0, 'stale Auto from before disconnect pause must not commit');
});

test('target switch via adapter hint cancels active slider drags and clears focused numeric drafts', (t) => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  const second = { ...SAMPLE_MRI, id: 'moving:v2', label: 'Moving', min: 10, max: 500, initialMin: 10, initialMax: 500, robustMin: 10, robustMax: 500, fullMin: 0, fullMax: 500 };
  const adapter = createMockAdapter([SAMPLE_MRI, second]);
  const control = createContrastControl({ source: adapter }, window.document);
  window.document.body.append(control);
  control.open();

  const slider = control.querySelector('.nd-contrast-slider');
  const firstInput = control.querySelector('[data-role="first"]');
  slider.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 24, right: 200, bottom: 24 });
  const PointerCtor = window.PointerEvent || window.MouseEvent;

  // 1) Start drag on A, switch to B via adapter hint, then move pointer -> B must NOT receive A's drag
  slider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 20, button: 0, bubbles: true }));
  const writesAfterDown = adapter.writes.length;
  adapter.setTargets([SAMPLE_MRI, second], { activeTargetId: second.id });
  slider.dispatchEvent(new PointerCtor('pointermove', { clientX: 60, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointerup', { clientX: 60, bubbles: true }));
  assert.equal(adapter.writes.length, writesAfterDown, 'active drag on A must be cancelled when switching to B');
  assert.ok(!adapter.writes.some((w) => w.id === second.id), 'target B must not be written by A drag');

  // 2) Focus firstInput on B, type draft '333', switch back to A via adapter hint -> draft refreshed to A's value and Enter writes nothing
  firstInput.focus();
  firstInput.value = '333';
  firstInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  adapter.setTargets([SAMPLE_MRI, second], { activeTargetId: SAMPLE_MRI.id });
  assert.equal(firstInput.value, '100', 'focused numeric draft must refresh when target switches via hint');
  const writesBeforeEnter = adapter.writes.length;
  firstInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(adapter.writes.length, writesBeforeEnter, 'pressing Enter after target switch must not commit stale draft');
});

test('multi-target selector, disconnect pause, and later reconnect resubscription work cleanly', async (t) => {
  const { window } = new JSDOM('<!doctype html><body><div id="a"></div><div id="b"></div></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  const second = { ...SAMPLE_MRI, id: 'moving:v2', label: 'Moving', min: 0, max: 500, initialMin: 0, initialMax: 500, fullMax: 500 };
  const adapter = createMockAdapter([SAMPLE_MRI]);
  const trigger = window.document.createElement('button');
  const control = createContrastControl({ trigger, source: adapter }, window.document);
  window.document.getElementById('a').append(trigger, control);
  control.open();

  const select = control.querySelector('.nd-contrast-target');
  assert.equal(select.hidden, true);

  adapter.setTargets([SAMPLE_MRI, second]);
  assert.equal(select.hidden, false);
  assert.deepEqual([...select.options].map((o) => o.textContent), ['T1.nii.gz', 'Moving']);

  select.value = second.id;
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(Number(control.querySelector('[data-role="second"]').value), 500);

  // Synchronous DOM move keeps subscription alive
  window.document.getElementById('b').append(control);
  await Promise.resolve();
  assert.equal(adapter.listenerCount(), 1);

  // Removal pauses subscription after microtask (no leak)...
  control.remove();
  await Promise.resolve();
  assert.equal(adapter.listenerCount(), 0);

  // ...and reinserting later resubscribes and restores enabled trigger state!
  window.document.getElementById('b').append(control);
  assert.equal(adapter.listenerCount(), 1);
  assert.equal(trigger.disabled, false);

  // Explicit detach permanently unsubscribes
  control.detach();
  assert.equal(adapter.listenerCount(), 0);
  assert.equal(trigger.disabled, true);
});
