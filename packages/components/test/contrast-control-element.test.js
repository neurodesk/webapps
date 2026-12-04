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

  // Switch to W/L via single toggle button: exact width = 1851.7; editing Level alone preserves exact width
  wlBtn.click();
  assert.equal(wlBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(window.localStorage.getItem('nd-contrast-mode'), 'wl');
  firstInput.value = '1200';
  firstInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  const last = adapter.writes.at(-1);
  assert.ok(Math.abs((last.max - last.min) - 1851.7) < 1e-9, `width preserved: ${last.max - last.min}`);

  // Clicking W/L again toggles back to Min/Max
  wlBtn.click();
  assert.equal(wlBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(window.localStorage.getItem('nd-contrast-mode'), 'minmax');
  wlBtn.click();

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
  assert.equal(resetBtn.disabled, true, 'Reset must start disabled when window is unmodified');
  autoBtn.click();
  firstInput.value = '220';
  firstInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  resolveSlowAuto({ min: 150, max: 850 });
  await Promise.resolve();
  assert.deepEqual(adapter.writes.at(-1), { id: SAMPLE_MRI.id, min: 220, max: 900 });
  assert.equal(trigger.classList.contains('nd-contrast-modified'), true);
  assert.equal(resetBtn.disabled, false, 'Reset enables once window is modified');

  // Reset invokes adapter.reset, clears modified dot, and disables Reset again
  resetBtn.click();
  assert.deepEqual(adapter.resets, [SAMPLE_MRI.id]);
  assert.equal(trigger.classList.contains('nd-contrast-modified'), false);
  assert.equal(resetBtn.disabled, true, 'Reset disables again once window returns to initial bounds');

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

test('toolbar switches between inline compact contrast and collapsed button/row by width, pointer type, and target count', (t) => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  let coarse = false;
  window.matchMedia = () => ({ matches: coarse, addEventListener() {}, removeEventListener() {} });

  const second = { ...SAMPLE_MRI, id: 'moving:v2', label: 'Moving', min: 0, max: 500, initialMin: 0, initialMax: 500, fullMax: 500 };
  const adapter = createMockAdapter([]);
  const toolbar = createViewerToolbar({ contrast: adapter, overlay: false, colormap: false, download: false, screenshot: false }, window.document);
  window.document.body.append(toolbar);

  // Mock 5 tabs totaling 250px
  for (const tab of toolbar.viewTabs.children) {
    Object.defineProperty(tab, 'offsetWidth', { value: 50, configurable: true });
  }
  let toolbarWidth = 960;
  Object.defineProperty(toolbar, 'clientWidth', { get: () => toolbarWidth, configurable: true });

  const trigger = toolbar.control('contrastToggle');
  const firstLabel = toolbar.contrast.querySelector('.nd-contrast-field-label');
  const wlBtn = toolbar.contrast.querySelector('[data-mode="wl"]');

  // Wide fine-pointer toolbar -> inline mode; hidden while empty, trigger hidden
  toolbar.updateContrastLayout();
  assert.equal(toolbar.dataset.contrast, 'inline');
  assert.equal(trigger.hidden, true);
  assert.equal(toolbar.contrast.hidden, true, 'inline contrast stays hidden until a scalar volume loads');

  // Loading a volume reveals inline contrast immediately without clicking trigger
  adapter.setTargets([SAMPLE_MRI]);
  assert.equal(toolbar.contrast.hidden, false);
  assert.equal(firstLabel.hidden, true, 'Min prefix hidden in compact inline Min/Max mode');
  wlBtn.click();
  assert.equal(firstLabel.hidden, false, 'L prefix shown in compact inline W/L mode');
  assert.equal(firstLabel.textContent, 'L');

  // Escape does NOT hide inline contrast
  toolbar.contrast.querySelector('[data-role="first"]').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(toolbar.contrast.hidden, false);

  // Borderline width (780px) fits 1 target inline, but adding a 2nd target collapses cleanly
  toolbarWidth = 780;
  toolbar.updateContrastLayout();
  assert.equal(toolbar.dataset.contrast, 'inline');
  adapter.setTargets([SAMPLE_MRI, second]);
  assert.equal(toolbar.dataset.contrast, 'collapsed', '2nd target select crosses width budget and collapses');
  assert.equal(trigger.hidden, false);
  assert.equal(toolbar.contrast.hidden, true);

  // Coarse touch pointer always collapses even at 1280px
  toolbarWidth = 1280;
  coarse = true;
  toolbar.updateContrastLayout();
  assert.equal(toolbar.dataset.contrast, 'collapsed');
  assert.equal(trigger.hidden, false);
});

test('inline contrast renders immediately and refines outlier-safe slider domain asynchronously unless user already interacted', async (t) => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  const outlierTarget = {
    ...SAMPLE_MRI,
    min: 0,
    max: 65535,
    initialMin: 0,
    initialMax: 65535,
    robustMin: 0,
    robustMax: 65535,
    fullMin: 0,
    fullMax: 65535,
  };
  let resolveRefine = null;
  let abortedSignals = 0;
  const adapter = createMockAdapter([outlierTarget]);
  adapter.ensureTargetStats = (_id, { signal } = {}) => new Promise((resolve) => {
    signal?.addEventListener('abort', () => { abortedSignals++; resolve(null); }, { once: true });
    resolveRefine = resolve;
  });

  const control = createContrastControl({ layout: 'inline', source: adapter }, window.document);
  window.document.body.append(control);
  const rangeMin = control.querySelector('.nd-contrast-range-min');
  const rangeMax = control.querySelector('.nd-contrast-range-max');
  const firstInput = control.querySelector('[data-role="first"]');

  // Immediately visible from free header bounds (sample: false)
  assert.equal(control.hidden, false);
  assert.equal(adapter.sampleCalls.at(-1), false, 'initial render must not synchronously sample');
  assert.equal(rangeMin.value, '0');
  assert.equal(rangeMax.value, '1000');

  // Background refinement finishes -> updates slider domain silently (check via slider click landing in robust range)
  resolveRefine({ ...outlierTarget, robustMin: 100, robustMax: 200, fullMin: 100, fullMax: 65535 });
  await Promise.resolve();
  const slider = control.querySelector('.nd-contrast-slider');
  slider.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 24, right: 200, bottom: 24 });
  const PointerCtor = window.PointerEvent || window.MouseEvent;
  slider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 120, button: 0, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointerup', { clientX: 120, bubbles: true }));
  assert.ok(adapter.writes.at(-1).max < 300, `refined outlier-safe domain keeps click inside robust range, got ${adapter.writes.at(-1).max}`);

  // Switching target aborts in-flight background refinement of previous target
  const second = { ...outlierTarget, id: 'main:v2', label: 'Second' };
  adapter.setTargets([outlierTarget, second], { activeTargetId: second.id });
  // Start refinement on v2, then switch back to v1 -> v2 signal aborts
  adapter.setTargets([outlierTarget, second], { activeTargetId: outlierTarget.id });
  assert.ok(abortedSignals >= 1, 'target switch must abort previous target refinement');

  // If user edits before refinement resolves, late refinement must NOT overwrite their slider domain
  const third = { ...outlierTarget, id: 'main:v3', label: 'Third' };
  adapter.setTargets([third], { activeTargetId: third.id });
  firstInput.focus();
  firstInput.value = '10000';
  firstInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  firstInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  firstInput.blur();
  resolveRefine({ ...third, robustMin: 100, robustMax: 200, fullMin: 100, fullMax: 65535 });
  await Promise.resolve();
  assert.equal(Number(firstInput.value), 10000);

  // Focusing an untouched numeric input while refinement resolves defers the domain update until blur,
  // then applies the refined slider domain cleanly on blur (without stranding the provisional range).
  const fourth = { ...outlierTarget, id: 'main:v4', label: 'Fourth', min: 100, max: 200, initialMin: 100, initialMax: 200 };
  adapter.setTargets([fourth], { activeTargetId: fourth.id });
  const provisionalTick = Number(rangeMax.value);
  assert.ok(provisionalTick < 20, `provisional outlier domain puts max=200 near left edge, got ${provisionalTick}`);
  firstInput.focus();
  resolveRefine({ ...fourth, robustMin: 100, robustMax: 200, fullMin: 100, fullMax: 65535 });
  await Promise.resolve();
  assert.equal(Number(rangeMax.value), provisionalTick, 'slider domain stays stable while numeric field has focus');
  firstInput.blur();
  assert.ok(Number(rangeMax.value) > 400, `blurring untouched input applies deferred refined domain, got tick ${rangeMax.value}`);

  // Typing and reverting back to the original value before blur still applies the deferred refined domain
  const fifth = { ...outlierTarget, id: 'main:v5', label: 'Fifth', min: 100, max: 200, initialMin: 100, initialMax: 200 };
  adapter.setTargets([fifth], { activeTargetId: fifth.id });
  firstInput.focus();
  firstInput.value = '150';
  firstInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  firstInput.value = '100';
  firstInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  resolveRefine({ ...fifth, robustMin: 100, robustMax: 200, fullMin: 100, fullMax: 65535 });
  await Promise.resolve();
  firstInput.blur();
  assert.ok(Number(rangeMax.value) > 400, `reverted draft applies deferred refined domain on blur, got tick ${rangeMax.value}`);

  // Early numeric edit on a provisional-constant header (all bounds 100) must unlock slider thumbs and Auto
  // once background refinement reports constant: false, while preserving the user's edited range [100, 180].
  const secondInput = control.querySelector('[data-role="second"]');
  const autoBtn = control.querySelector('[data-action="auto"]');
  const provisionalConst = {
    ...outlierTarget,
    id: 'main:v6',
    label: 'ProvisionalConst',
    min: 100,
    max: 100,
    initialMin: 100,
    initialMax: 100,
    robustMin: 100,
    robustMax: 100,
    fullMin: 100,
    fullMax: 100,
    constant: true,
  };
  adapter.setTargets([provisionalConst], { activeTargetId: provisionalConst.id });
  assert.equal(rangeMin.disabled, true);
  assert.equal(rangeMax.disabled, true);
  assert.equal(autoBtn.disabled, true);
  secondInput.value = '180';
  secondInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  secondInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  resolveRefine({ ...provisionalConst, robustMin: 102, robustMax: 198, fullMin: 100, fullMax: 200, constant: false });
  await Promise.resolve();
  assert.equal(rangeMin.disabled, false, 'rangeMin unlocks once refinement reveals varying voxels');
  assert.equal(rangeMax.disabled, false, 'rangeMax unlocks once refinement reveals varying voxels');
  assert.equal(autoBtn.disabled, false, 'Auto unlocks once refinement reveals varying voxels');
  assert.equal(Number(secondInput.value), 180, 'early user edit [100, 180] is preserved');

  // Auto button remains active and invokes custom options.autoRange even after refinement marks voxels constant
  const constVol = {
    name: 'const-override.nii',
    img: new Uint16Array(100_000).fill(42),
    calMin: 0,
    calMax: 100,
    robustMin: 0,
    robustMax: 100,
    globalMin: 0,
    globalMax: 100,
    hdr: { datatypeCode: 512, scl_slope: 1, scl_inter: 0 },
  };
  const customNv = {
    volumes: [constVol],
    createExtensionContext() {
      return { on() {}, dispose() {} };
    },
    async setVolume(_idx, { calMin, calMax }) {
      constVol.calMin = calMin;
      constVol.calMax = calMax;
    },
  };
  const customControl = createContrastControl({
    layout: 'inline',
    source: customNv,
    adapterOptions: { autoRange: () => [11, 19] },
  }, window.document);
  window.document.body.append(customControl);
  const customAutoBtn = customControl.querySelector('[data-action="auto"]');
  // Wait for background refinement to finish and classify voxels as constant
  await customControl.adapter.ensureTargetStats(customControl.adapter.getTargets({ sample: false })[0].id);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(customAutoBtn.disabled, false, 'Auto button stays enabled on constant voxels when custom autoRange is configured');
  customAutoBtn.click();
  await Promise.resolve();
  assert.equal(constVol.calMin, 11);
  assert.equal(constVol.calMax, 19);

  // Slider track pointer drag stays disabled on constant voxels even after custom Auto sets [11, 19]
  const customSlider = customControl.querySelector('.nd-contrast-slider');
  const customTrack = customControl.querySelector('.nd-contrast-track-area');
  customTrack.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 24, right: 200, bottom: 24 });
  customSlider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 180, button: 0, bubbles: true }));
  customSlider.dispatchEvent(new PointerCtor('pointermove', { clientX: 195, bubbles: true }));
  customSlider.dispatchEvent(new PointerCtor('pointerup', { clientX: 195, bubbles: true }));
  assert.equal(constVol.calMin, 11, 'constant-voxel slider track ignores pointer drag');
  assert.equal(constVol.calMax, 19, 'constant-voxel slider track ignores pointer drag');

  // If background refinement marks voxels constant mid-drag, active drag is cancelled immediately
  const midDragTarget = {
    ...outlierTarget,
    id: 'main:v7',
    label: 'MidDragConst',
    min: 0,
    max: 100,
    initialMin: 0,
    initialMax: 100,
    robustMin: 0,
    robustMax: 100,
    fullMin: 0,
    fullMax: 100,
    constant: false,
  };
  adapter.setTargets([midDragTarget], { activeTargetId: midDragTarget.id });
  slider.dispatchEvent(new PointerCtor('pointerdown', { clientX: 180, button: 0, pointerId: 7, bubbles: true }));
  const afterDown = adapter.writes.at(-1);
  assert.ok(afterDown && afterDown.max < 100, 'initial pointerdown moves thumb before refinement arrives');
  resolveRefine({ ...midDragTarget, robustMin: 42, robustMax: 42, fullMin: 42, fullMax: 42, constant: true });
  await Promise.resolve();
  assert.equal(rangeMin.disabled, true);
  assert.equal(rangeMax.disabled, true);
  const writesBeforeMove = adapter.writes.length;
  slider.dispatchEvent(new PointerCtor('pointermove', { clientX: 140, pointerId: 7, bubbles: true }));
  slider.dispatchEvent(new PointerCtor('pointerup', { clientX: 140, pointerId: 7, bubbles: true }));
  assert.equal(adapter.writes.length, writesBeforeMove, 'pointermove after mid-drag constant refinement must not commit');
});

test('integer 1-unit edit enables Reset, Reset preserves keyboard focus, layout collapse moves focus to trigger, and recalculateDomain cancels pending async Auto', async (t) => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' });
  t.after(() => window.close());
  const { document } = window;
  let resolveAuto = null;
  const target = {
    id: 'main:v1',
    panelId: 'main',
    label: 'CT',
    min: 0,
    max: 65535,
    initialMin: 0,
    initialMax: 65535,
    robustMin: 0,
    robustMax: 65535,
    fullMin: 0,
    fullMax: 65535,
    integer: true,
    signed: false,
    constant: false,
  };
  const adapter = createMockAdapter([target]);
  adapter.autoRange = () => new Promise((resolve) => { resolveAuto = resolve; });

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.textContent = 'Contrast';
  document.body.append(trigger);
  const control = createContrastControl({ trigger, layout: 'inline', source: adapter }, document);
  document.body.append(control);

  const firstInput = control.querySelector('[data-role="first"]');
  const secondInput = control.querySelector('[data-role="second"]');
  const autoBtn = control.querySelector('[data-action="auto"]');
  const resetBtn = control.querySelector('[data-action="reset"]');
  assert.equal(resetBtn.disabled, true);

  // 1-unit integer edit (65535 -> 65534) must enable Reset even on a 65535 span
  secondInput.value = '65534';
  secondInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  secondInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(resetBtn.disabled, false, '1-unit integer edit on 0..65535 must enable Reset');

  // Activating Reset while focused must keep keyboard focus inside the control instead of dropping to body
  resetBtn.focus();
  assert.equal(document.activeElement, resetBtn);
  resetBtn.click();
  assert.equal(resetBtn.disabled, true);
  assert.equal(document.activeElement, autoBtn, 'focus must move to Auto button when Reset disables itself');

  // Responsive collapse (inline -> row while closed) while focused inside inline control must move focus to trigger
  firstInput.focus();
  assert.equal(document.activeElement, firstInput);
  control.setLayout('row');
  assert.equal(control.hidden, true);
  assert.equal(trigger.hidden, false);
  assert.equal(document.activeElement, trigger, 'collapsing focused inline control must transfer focus to Contrast trigger');

  // Re-expanding (row -> inline) while focused on trigger transfers focus into the inline control
  control.setLayout('inline');
  assert.equal(trigger.hidden, true);
  assert.equal(document.activeElement, firstInput, 'expanding from focused trigger must transfer focus into inline control');

  // recalculateDomain (e.g. 4D frame switch) must invalidate an in-flight async Auto from the previous frame
  const writesBefore = adapter.writes.length;
  autoBtn.click();
  assert.equal(typeof resolveAuto, 'function');
  control.sync({ recalculateDomain: true });
  resolveAuto({ min: 10, max: 200 });
  await Promise.resolve();
  assert.equal(adapter.writes.length, writesBefore, 'stale async Auto from prior frame must not commit after recalculateDomain');
});
