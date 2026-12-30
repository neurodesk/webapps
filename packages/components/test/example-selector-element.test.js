import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createExampleSelector, defineExampleSelector } from '../src/elements/example-selector.js';

const examples = [{
  id: 'brain', label: 'Brain MRI', description: 'A T1-weighted head scan.',
  expectedResult: 'Run to download a brain mask.',
  files: [{ role: 'image', name: 'brain.nii', url: 'https://example.test/brain.nii' }],
}];
const tick = () => new Promise(resolve => setImmediate(resolve));

test('real cases precede phantoms without changing source order or case identity', async () => {
  const chosen = [];
  const { control, window } = setup(example => chosen.push(example.id));
  const cases = Object.freeze(['synthetic-a', 'first', 'synthetic-b', 'second']
    .map(id => ({ ...examples[0], id, label: id })));
  control.examples = cases;
  assert.deepEqual([...control.select.options].map(o => o.value).filter(Boolean).slice(0, 4),
    ['first', 'second', 'synthetic-a', 'synthetic-b']);
  control.select.value = 'first';
  control.select.dispatchEvent(new window.Event('change'));
  await tick();
  assert.deepEqual(chosen, ['first']);
  assert.equal(cases[0].id, 'synthetic-a');
});

function rotationCatalog() {
  const first = examples[0];
  const second = { ...first, id: 'second', label: 'Second MRI', files: [{ ...first.files[0], name: 'second.nii', url: 'https://example.test/second.nii' }] };
  return [{ ...first, id: 'rotate', rotation: [first.id, second.id] }, first, second];
}

test('rotating examples fetch the actual case and keep fixed cases selectable', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const urls = [];
  globalThis.fetch = async url => { urls.push(url); return new Response('scan'); };
  const loaded = [];
  const { control, window } = setup(async (example, { fetchFiles }) => {
    const files = await fetchFiles();
    loaded.push([example.id, files[0].name]);
  });
  control.examples = rotationCatalog();
  for (const id of ['rotate', 'rotate', 'brain', 'rotate']) {
    control.select.value = id;
    control.select.dispatchEvent(new window.Event('change'));
    await tick();
  }
  assert.deepEqual(loaded, [['brain', 'brain.nii'], ['second', 'second.nii'], ['brain', 'brain.nii'], ['brain', 'brain.nii']]);
  assert.deepEqual(urls.map(url => new URL(url).pathname), ['/brain.nii', '/second.nii', '/brain.nii', '/brain.nii']);
  assert.equal(control.dataset.exampleId, 'brain');
  assert.equal(control.querySelector('[role="status"]').textContent, 'Brain MRI loaded.');
  control.examples = rotationCatalog();
  control.select.value = 'rotate';
  control.select.dispatchEvent(new window.Event('change'));
  await tick();
  assert.equal(loaded.at(-1)[0], 'brain', 'replacing the catalogue resets its rotation');
  control.destroy();
});

test('failed and cancelled rotating imports retry the same case and ignore late completion', async () => {
  let fail = true;
  let release;
  const loaded = [];
  const { control, window } = setup(async (example, { assertCurrent }) => {
    loaded.push(example.id);
    if (fail) { fail = false; throw new Error('Offline'); }
    if (!release) await new Promise(resolve => { release = resolve; });
    assertCurrent();
  });
  control.examples = rotationCatalog();
  const rotate = () => {
    control.select.value = 'rotate';
    control.select.dispatchEvent(new window.Event('change'));
  };
  rotate();
  await tick();
  rotate();
  control.cancel();
  rotate();
  await tick();
  release();
  await tick();
  assert.deepEqual(loaded, ['brain', 'brain', 'brain']);
  rotate();
  await tick();
  assert.equal(loaded.at(-1), 'second');
  assert.equal(control.dataset.exampleId, 'second');
  control.destroy();
});

test('an invalid rotation aborts an earlier import and clears its identity', async () => {
  let signal;
  let release;
  const { control, window } = setup(async (_example, context) => {
    signal = context.signal;
    await new Promise(resolve => { release = resolve; });
    context.assertCurrent();
  });
  control.examples = rotationCatalog();
  control.select.value = 'rotate';
  control.select.dispatchEvent(new window.Event('change'));
  control.examples[0].rotation[0] = 'missing';
  control.select.dispatchEvent(new window.Event('change'));
  assert.equal(signal.aborted, true);
  assert.equal(control.dataset.exampleState, 'error');
  assert.equal(control.dataset.exampleId, undefined);
  assert.equal(control.select.disabled, false);
  release();
  await tick();
  assert.equal(control.dataset.exampleState, 'error');
  control.destroy();
});
test('a footer-managed picker reports state without a second message or cancel button', async () => {
  let release;
  const { control, choose } = setup(() => new Promise(resolve => { release = resolve; }), { footerStatus: true });
  const states = [];
  control.addEventListener('nd-example-status', event => states.push(event.detail.state));
  choose();
  assert.equal(control.querySelector('button').hidden, true);
  assert.equal(control.querySelector('[role="status"]').hidden, true);
  control.cancel();
  release();
  await tick();
  assert.deepEqual(states, ['loading', 'cancelled']);
  assert.equal(control.select.disabled, false);
});

function setup(onLoad, options = {}) {
  const { window } = new JSDOM('<!doctype html><body><input type="file"></body>');
  const control = createExampleSelector({ examples, onLoad, ...options }, window.document);
  window.document.body.append(control);
  const choose = () => {
    control.select.value = 'brain';
    control.select.dispatchEvent(new window.Event('change'));
  };
  return { control, window, choose };
}

test('one labelled selector loads only when chosen and reports successful import', async () => {
  const loaded = [];
  const { control, choose } = setup(async example => { loaded.push(example.id); });
  assert.deepEqual(loaded, []);
  assert.equal(control.querySelector('label').htmlFor, control.select.id);
  assert.equal(control.querySelectorAll('select[data-neurodesk-example]').length, 1);
  choose();
  await tick();
  assert.deepEqual(loaded, ['brain']);
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(control.dataset.exampleId, 'brain');
  assert.match(control.textContent, /Run to download a brain mask/);
  const hint = control.querySelector('[role="status"]');
  assert.equal(hint.textContent, 'Brain MRI loaded.', 'the visible hint stays one short line');
  const labelledBy = control.select.getAttribute('aria-labelledby');
  assert.equal(control.querySelector(`#${labelledBy}`).textContent, 'Input', 'the icon never joins the accessible name');
  const info = control.querySelector('label .nd-info-icon');
  assert.equal(info.hidden, false);
  assert.equal(info.querySelector('.nd-info-tooltip').textContent, 'A T1-weighted head scan. Run to download a brain mask.');
  assert.equal(control.select.disabled, false);
  control.destroy();
});

test('a failed import can retry the same selection', async () => {
  let attempts = 0;
  const { control, choose } = setup(async () => {
    if (++attempts === 1) throw new Error('Unavailable');
  });
  choose();
  await tick();
  assert.equal(control.dataset.exampleState, 'error');
  assert.match(control.textContent, /Unavailable.*retry/);
  assert.equal(control.select.value, '');
  assert.equal(control.select.disabled, false);
  choose();
  await tick();
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(attempts, 2);
  control.destroy();
});

test('a new example cannot show the previous example’s description after a failure or catalogue change', async () => {
  const { control, choose } = setup(async () => {});
  const info = control.querySelector('.nd-info-icon');
  choose();
  await tick();
  assert.equal(info.hidden, false);
  control.onLoad = async () => { throw new Error('Unavailable'); };
  choose();
  await tick();
  assert.equal(control.dataset.exampleState, 'error');
  assert.equal(info.hidden, true);
  assert.equal(info.querySelector('.nd-info-tooltip').textContent, '');
  control.onLoad = async () => {};
  choose();
  await tick();
  control.examples = [];
  assert.equal(info.hidden, true);
});

test('cancel prevents a late import from committing and does not clobber a newer load', async () => {
  let release;
  let calls = 0;
  const commits = [];
  const { control, choose } = setup(async (_example, { assertCurrent }) => {
    const attempt = ++calls;
    if (attempt === 1) await new Promise(resolve => { release = resolve; });
    assertCurrent();
    commits.push(attempt);
  });
  choose();
  control.cancel();
  assert.equal(control.dataset.exampleState, 'cancelled');
  choose();
  await tick();
  release();
  await tick();
  assert.deepEqual(commits, [2]);
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(control.select.disabled, false);
  control.destroy();
});

test('replacement upload aborts example before the app input handler runs', async () => {
  let signal;
  const { control, choose, window } = setup(async contextExample => {
    assert.equal(contextExample.id, 'brain');
  });
  control.destroy();
  const replacement = createExampleSelector({ examples, onLoad: async (_example, context) => {
    signal = context.signal;
    await new Promise(() => {});
  } }, window.document);
  window.document.body.append(replacement);
  replacement.select.value = 'brain';
  replacement.select.dispatchEvent(new window.Event('change'));
  const input = window.document.querySelector('input');
  let abortedBeforeImport = false;
  input.addEventListener('change', () => { abortedBeforeImport = signal.aborted; });
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(abortedBeforeImport, true);
  assert.equal(replacement.dataset.exampleState, 'cancelled');
  replacement.destroy();
});

test('download failure aborts companion fetches, then permits retry', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let signal;
  globalThis.fetch = async (_url, options) => {
    signal = options.signal;
    return new Response('failed', { status: 503 });
  };
  const { control, choose } = setup(async (_example, { fetchFiles }) => { await fetchFiles(); });
  choose();
  await tick();
  assert.equal(signal.aborted, true);
  assert.equal(control.dataset.exampleState, 'error');
  assert.equal(control.select.disabled, false);
  globalThis.fetch = async () => new Response('scan');
  choose();
  await tick();
  assert.equal(control.dataset.exampleState, 'ready');
  control.destroy();
});

test('a rate-limited example download is retried and loads', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1
    ? new Response('', { status: 429, headers: { 'Retry-After': '0' } })
    : new Response('scan'));
  const { control, choose } = setup(async (_example, { fetchFiles }) => { await fetchFiles(); });
  choose();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(calls, 2);
  assert.equal(control.dataset.exampleState, 'ready');
  control.destroy();
});

test('a stalled or mid-body interrupted example download retries automatically with user-facing status', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });

  for (const [label, failOnce, expectedStatus] of [
    ['stalled', async () => { throw new DOMException('no data for 30 s', 'TimeoutError'); }, /stalled; retrying in \d+ s/],
    ['interrupted', async () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('network error')); },
    })), /was interrupted; retrying in \d+ s/],
  ]) {
    let calls = 0;
    globalThis.fetch = async () => (++calls === 1 ? failOnce() : new Response('scan'));
    const messages = [];
    const { control, choose } = setup(async (_example, { fetchFiles }) => { await fetchFiles(); });
    const done = new Promise((resolve, reject) => {
      control.addEventListener('nd-example-status', event => {
        messages.push([event.detail.state, event.detail.message]);
        if (event.detail.state === 'ready') resolve();
        if (event.detail.state === 'error') reject(new Error(event.detail.message));
      });
    });
    choose();
    await done;
    assert.equal(calls, 2, label);
    assert.ok(messages.some(([state, text]) => state === 'loading' && expectedStatus.test(text)), `${label}: ${JSON.stringify(messages)}`);
    assert.ok(!messages.some(([state, text]) => state === 'loading' && /\b(error|failed|unable|HTTP 0)\b/i.test(text)), `${label}: ${JSON.stringify(messages)}`);
    control.destroy();
  }
});

test('cancelling during a stall retry wait sends no second request, and exhausted retries abort companions', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });

  let cancelCalls = 0;
  globalThis.fetch = async () => {
    cancelCalls += 1;
    throw new DOMException('no data for 30 s', 'TimeoutError');
  };
  const { control, choose } = setup(async (_example, { fetchFiles }) => { await fetchFiles(); });
  const retrying = new Promise(resolve => {
    control.addEventListener('nd-example-status', event => {
      if (/stalled; retrying/.test(event.detail.message)) resolve();
    });
  });
  choose();
  await retrying;
  control.cancel();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(cancelCalls, 1);
  assert.equal(control.dataset.exampleState, 'cancelled');
  control.destroy();

  let companionAborted = false;
  let primaryCalls = 0;
  globalThis.fetch = async (url, { signal }) => {
    if (url.endsWith('brain.nii')) {
      primaryCalls += 1;
      throw new DOMException('no data for 30 s', 'TimeoutError');
    }
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        companionAborted = true;
        reject(signal.reason);
      }, { once: true });
    });
  };
  const { window } = new JSDOM('<!doctype html><body></body>');
  const bundle = createExampleSelector({
    examples: [{ ...examples[0], files: [...examples[0].files, { role: 'metadata', name: 'brain.json', url: 'https://example.test/brain.json' }] }],
    onLoad: async (_example, { fetchFiles }) => { await fetchFiles(); },
  }, window.document);
  window.document.body.append(bundle);
  const failed = new Promise(resolve => {
    bundle.addEventListener('nd-example-status', event => {
      if (event.detail.state === 'error') resolve(event.detail.message);
    });
  });
  bundle.select.value = 'brain';
  bundle.select.dispatchEvent(new window.Event('change'));
  const message = await failed;
  assert.equal(primaryCalls, 2);
  assert.equal(companionAborted, true);
  assert.match(message, /stalled \(no data for 30 s\)/);
  bundle.destroy();
  window.close();
});

test('destroy aborts loading and detaches the control', () => {
  let signal;
  const { control, choose } = setup(async (_example, context) => {
    signal = context.signal;
    await new Promise(() => {});
  });
  choose();
  control.destroy();
  assert.equal(signal.aborted, true);
  assert.equal(control.isConnected, false);
});

test('upload after a completed example clears its identity before import', async () => {
  const { control, choose, window } = setup(async () => {});
  choose();
  await tick();
  window.document.querySelector('input').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(control.dataset.exampleState, 'idle');
  assert.equal(control.dataset.exampleId, undefined);
  control.destroy();
});

test('one failed bundle download aborts an unfinished companion without importing', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let companionAborted = false;
  let imported = false;
  globalThis.fetch = async (url, { signal }) => {
    if (url.endsWith('brain.nii')) return new Response('', { status: 503 });
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        companionAborted = true;
        reject(signal.reason);
      });
    });
  };
  const { window } = new JSDOM('<!doctype html><body></body>');
  const control = createExampleSelector({
    examples: [{ ...examples[0], files: [...examples[0].files, { role: 'metadata', name: 'brain.json', url: 'https://example.test/brain.json' }] }],
    onLoad: async (_example, { fetchFiles }) => { await fetchFiles(); imported = true; },
  }, window.document);
  window.document.body.append(control);
  control.select.value = 'brain';
  control.select.dispatchEvent(new window.Event('change'));
  await tick();
  assert.equal(companionAborted, true);
  assert.equal(imported, false);
  assert.equal(control.dataset.exampleState, 'error');
  control.destroy();
});

test('removal aborts loading; synchronous reparenting preserves it without duplicating controls', async () => {
  let signal;
  let release;
  let calls = 0;
  const { control, window, choose } = setup(async (_example, context) => {
    calls++;
    signal = context.signal;
    await new Promise(resolve => { release = resolve; });
    context.assertCurrent();
  });
  choose();
  const select = control.select;
  const other = window.document.createElement('section');
  window.document.body.append(other);
  other.append(control);
  await tick();
  assert.equal(signal.aborted, false);
  assert.equal(control.select, select);
  assert.equal(control.querySelectorAll('select').length, 1);
  release();
  await tick();
  choose();
  assert.equal(calls, 2);
  control.remove();
  await tick();
  assert.equal(signal.aborted, true);
  release();
  window.document.body.append(control);
  assert.equal(control.select.disabled, false);
  control.destroy();
});

test('replacement inputs and drops affect only their workflow', async () => {
  const { window } = new JSDOM('<body><section data-example-scope><input type="file"></section><section data-example-scope><input type="file"></section></body>');
  const signals = [];
  const controls = [...window.document.querySelectorAll('section')].map(scope => {
    const control = createExampleSelector({ examples, onLoad: async (_example, context) => {
      signals.push(context.signal);
      await new Promise(() => {});
    } }, window.document);
    scope.append(control);
    control.select.value = 'brain';
    control.select.dispatchEvent(new window.Event('change'));
    return control;
  });
  assert.notEqual(controls[0].select.id, controls[1].select.id);
  window.document.querySelector('input').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  controls[1].parentElement.dispatchEvent(new window.Event('drop', { bubbles: true }));
  assert.equal(signals[1].aborted, true);
  controls.forEach(control => control.destroy());
});

test('explicit scopes isolate selectors in one workspace', () => {
  const { window } = new JSDOM('<body><main class="nd-imaging-workspace"><section><input type="file"></section><section><input type="file"></section></main></body>');
  const controls = [...window.document.querySelectorAll('section')].map(scope => {
    const control = createExampleSelector({ examples, scope, onLoad: async () => new Promise(() => {}) }, window.document);
    scope.append(control);
    control.select.value = 'brain';
    control.select.dispatchEvent(new window.Event('change'));
    return control;
  });
  controls[0].scope.querySelector('input').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(controls[0].dataset.exampleState, 'cancelled');
  assert.equal(controls[1].dataset.exampleState, 'loading');
  controls.forEach(control => control.destroy());
});

test('registration upgrades properties assigned before definition', async () => {
  const { window } = new JSDOM('<body><nd-example-selector></nd-example-selector></body>');
  const control = window.document.querySelector('nd-example-selector');
  let loads = 0;
  control.examples = examples;
  control.onLoad = async () => { loads++; };
  control.disabled = true;
  const ctor = defineExampleSelector(window);
  assert.equal(defineExampleSelector(window), ctor);
  assert.equal(control.select.options.length, 2);
  assert.equal(control.select.disabled, true);
  control.disabled = false;
  control.select.value = 'brain';
  control.select.dispatchEvent(new window.Event('change'));
  await tick();
  assert.equal(loads, 1);
  assert.equal(control.dataset.exampleState, 'ready');
});

test('checksum failure prevents import and permits a corrected retry', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response('scan');
  let imports = 0;
  const { control, choose } = setup(async (_example, { fetchFiles }) => {
    await fetchFiles();
    imports++;
  });
  control.examples = [{ ...examples[0], files: [{ ...examples[0].files[0], sha256: 'invalid' }] }];
  const failed = new Promise(resolve => {
    const status = event => {
      if (event.detail.state !== 'error') return;
      control.removeEventListener('nd-example-status', status);
      resolve();
    };
    control.addEventListener('nd-example-status', status);
  });
  choose();
  await failed;
  assert.equal(control.dataset.exampleState, 'error');
  assert.match(control.textContent, /checksum/);
  assert.equal(imports, 0);
  control.examples = examples;
  choose();
  await tick();
  assert.equal(imports, 1);
  assert.equal(control.dataset.exampleState, 'ready');
});

test('completed selection survives removal and reconnecting rebinds replacement input once', async () => {
  let loads = 0;
  const { control, window, choose } = setup(async () => { loads++; });
  choose();
  await tick();
  const text = control.textContent;
  const select = control.select;
  control.remove();
  await tick();
  window.document.querySelector('input').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(control.dataset.exampleId, 'brain');
  window.document.body.append(control);
  assert.equal(control.dataset.exampleId, 'brain');
  assert.equal(control.textContent, text);
  assert.equal(control.select, select);
  choose();
  await tick();
  assert.equal(loads, 2);
  window.document.querySelector('input').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(control.dataset.exampleId, undefined);
  control.destroy();
});

test('resolved upload scope exposes misplaced selectors to the interface audit', () => {
  const { window } = new JSDOM('<main><input type="file"><aside></aside></main>');
  const doc = window.document;
  const selector = createExampleSelector({ examples, onLoad: async () => {} }, doc);
  const misplaced = doc.querySelector('aside');
  misplaced.append(selector);
  assert.equal(selector.uploadScope, misplaced);
  assert.equal(selector.uploadScope.querySelector('input[type="file"]'), null);
  selector.scope = doc.querySelector('main');
  assert.equal(selector.uploadScope.querySelector('input[type="file"]'), doc.querySelector('input'));
  selector.remove();
  assert.equal(selector.uploadScope, undefined);
  window.close();
});

test('a non-scan input offers Load folder only when it opts in', () => {
  for (const [attributes, expected] of [['', ['Load files…', 'Local folders…']], [' data-neurodesk-folder', ['Load files…', 'Load folder…', 'Local folders…']]]) {
    const { window } = new JSDOM(`<body><div id="scope"><label class="nd-file"><input type="file" data-neurodesk-input="dataset"${attributes}></label></div></body>`);
    const scope = window.document.getElementById('scope');
    const control = createExampleSelector({ examples, onLoad: async () => {}, scope }, window.document);
    scope.prepend(control);
    const actions = [...control.select.options].filter(option => option.dataset.action);
    assert.deepEqual(actions.map(option => option.textContent), expected);
    window.close();
  }
});

test('the menu ends with file actions that open the scope input and hide its drop box', async () => {
  const { window } = new JSDOM('<body><div id="scope"><label class="nd-file"><input type="file" data-neurodesk-input="image"></label></div></body>');
  const scope = window.document.getElementById('scope');
  const control = createExampleSelector({ examples, onLoad: async () => {}, scope }, window.document);
  scope.prepend(control);
  const input = scope.querySelector('input');
  let opened = 0;
  input.click = () => { opened++; };
  const actions = [...control.select.options].filter(option => option.dataset.action);
  assert.equal(control.select.options[0].textContent, 'Load data or example…');
  assert.deepEqual(actions.map(option => option.textContent), ['Load files…', 'Load folder…', 'Local folders…']);
  assert.deepEqual([...control.select.options].map(option => option.value).filter(Boolean), ['brain'], 'only examples carry values');
  assert.ok(scope.querySelector('.nd-file').classList.contains('nd-file-merged'));
  actions[0].selected = true;
  control.select.dispatchEvent(new window.Event('change'));
  assert.equal(opened, 1);
  assert.equal(control.select.value, '');
  assert.equal(control.dataset.exampleState, 'idle', 'a file action never loads an example');
  let localFoldersEvent = null;
  window.document.addEventListener('nd-open-local-folders', event => { localFoldersEvent = event.detail; });
  actions[2].selected = true;
  control.select.dispatchEvent(new window.Event('change'));
  assert.equal(localFoldersEvent?.target, input);
  assert.equal(localFoldersEvent?.trigger, control.select);
  control.destroy();
});

test('pages with data-neurodesk-local-mounts="disabled" omit the Local folders menu action', () => {
  const { window } = new JSDOM('<html data-neurodesk-local-mounts="disabled"><body><div id="scope"><label class="nd-file"><input type="file" data-neurodesk-input="image"></label></div></body></html>');
  const scope = window.document.getElementById('scope');
  const control = createExampleSelector({ examples, onLoad: async () => {}, scope }, window.document);
  scope.prepend(control);
  const actions = [...control.select.options].filter(option => option.dataset.action).map(option => option.textContent);
  assert.deepEqual(actions, ['Load files…', 'Load folder…']);
  control.destroy();
  window.close();
});

// A browser with File System Access: the pickers and handles are stubs, and
// deliverFiles builds its events from the page's globals.
function accessSession(t, { files = [], folder = null } = {}) {
  const { window } = new JSDOM('<body><div id="scope"><label class="nd-file"><input type="file" multiple data-neurodesk-input="image"></label></div></body>');
  const scope = window.document.getElementById('scope');
  const input = scope.querySelector('input');
  const previous = { Event: globalThis.Event, CustomEvent: globalThis.CustomEvent, DataTransfer: globalThis.DataTransfer };
  t.after(() => Object.assign(globalThis, previous));
  Object.assign(globalThis, {
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    DataTransfer: class {
      items = { list: [], add: file => this.items.list.push(file) };
      get files() { return this.items.list; }
    },
  });
  Object.defineProperty(input, 'files', { get: () => input._files ?? [], set: value => { input._files = value; } });
  const calls = [];
  const pickers = {
    files: async options => { calls.push(['files', options]); return files.map(name => ({ kind: 'file', name, getFile: async () => new window.File([], name) })); },
    folder: async options => { calls.push(['folder', options]); return folder(window); },
  };
  window.showOpenFilePicker = options => pickers.files(options);
  window.showDirectoryPicker = options => pickers.folder(options);
  let inputPicker = 0;
  input.showPicker = () => { inputPicker++; };
  const changes = [];
  input.addEventListener('change', () => changes.push(input.files.map(file => file._webkitRelativePath ?? file.name)));
  const control = createExampleSelector({ examples, onLoad: async () => {}, scope }, window.document);
  scope.prepend(control);
  const choose = async action => {
    [...control.select.options].find(option => option.dataset.action === action).selected = true;
    control.select.dispatchEvent(new window.Event('change'));
    await tick();
  };
  return { window, control, input, calls, changes, pickers, choose, inputPicker: () => inputPicker };
}

const directory = (name, children) => ({ kind: 'directory', name, async *values() { yield* children; } });
const handle = (window, name) => ({ kind: 'file', name, getFile: async () => new window.File([], name) });

test('a standalone selector installs page drop once and Undo restores the picker selection', async t => {
  const { window, input, choose, control } = accessSession(t, { files: ['picked.nii'] });
  t.after(() => window.close());
  const doc = window.document;
  const footer = doc.createElement('footer');
  footer.id = 'status';
  doc.body.append(footer);
  const bound = new Promise(resolve => {
    const observer = new window.MutationObserver(() => {
      if (!doc.documentElement.hasAttribute('data-nd-page-drop')) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(doc.documentElement, { attributes: true });
  });
  await bound;
  control.parentElement.append(control);
  await choose('files');
  const { openFilesInPage } = await import('../src/ui/pageDrop.js');
  assert.equal(doc.querySelectorAll('.nd-drop-overlay').length, 1);
  assert.ok(openFilesInPage(doc, [new window.File([], 'dropped.nii')]));
  assert.equal(input.files[0].name, 'dropped.nii');
  footer.querySelector('.nd-status-undo').click();
  assert.equal(input.files[0].name, 'picked.nii');
});

test('Load folder reads the chosen folder through File System Access with relative paths', async t => {
  const session = accessSession(t, {
    folder: window => directory('session', [
      handle(window, 'notes.txt'),
      directory('series-4', [handle(window, 'a.dcm'), handle(window, 'b.dcm')]),
      directory('series-9', [directory('echo', [handle(window, 'c.dcm')])]),
    ]),
  });
  await session.choose('folder');
  assert.deepEqual(session.calls, [['folder', { mode: 'read' }]]);
  assert.deepEqual(session.changes.map(paths => paths.sort()), [[
    'session/notes.txt', 'session/series-4/a.dcm', 'session/series-4/b.dcm', 'session/series-9/echo/c.dcm',
  ]], 'the primary input gets every file once, with the path a dropped folder carries');
  assert.deepEqual(session.input.files.map(file => file.webkitRelativePath).sort(), session.changes[0],
    'readers of a folder input\'s native path see the same path');
  assert.equal(session.inputPicker(), 0, 'the input picker that says Upload never opens');
  assert.equal(session.control.select.value, '');
  session.control.destroy();
});

test('a folder still being read when other files are chosen never replaces them', async t => {
  let release;
  const session = accessSession(t, { files: ['new.nii'] });
  session.pickers.folder = () => new Promise(resolve => { release = () => resolve(directory('old', [handle(session.window, 'old.nii')])); });
  await session.choose('folder');
  await session.choose('files');
  release();
  await tick();
  await tick();
  assert.deepEqual(session.changes, [['new.nii']]);
  session.control.destroy();
});

for (const operation of ['destroy', 'remove', 'cancel', 'disable', 'disable-enable', 'remove-input', 'disable-input', 'clear-input', 'inert-input']) {
  test(`a pending folder read delivers no files after ${operation}`, async t => {
    const session = accessSession(t);
    let release;
    session.pickers.folder = async () => directory('old', [{
      kind: 'file', name: 'old.nii',
      getFile: () => new Promise(resolve => { release = () => resolve(new session.window.File([], 'old.nii')); }),
    }]);
    await session.choose('folder');
    assert.equal(typeof release, 'function');
    if (operation === 'disable' || operation === 'disable-enable') session.control.disabled = true;
    else if (operation === 'remove-input') session.input.remove();
    else if (operation === 'disable-input') session.input.disabled = true;
    else if (operation === 'inert-input') session.input.parentElement.setAttribute('inert', '');
    else if (operation === 'clear-input') {
      session.input.dispatchEvent(new session.window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
    }
    else session.control[operation]();
    if (operation === 'disable-enable') session.control.disabled = false;
    await tick();
    release();
    await tick();
    await tick();
    assert.deepEqual(session.changes, []);
    session.control.destroy();
  });
}

test('the menu releases its file box and removes stale actions while the input is unavailable', t => {
  const { control, input, window } = accessSession(t);
  const box = input.closest('.nd-file');
  input.disabled = true;
  control.select.dispatchEvent(new window.Event('focus'));
  assert.equal(control.select.querySelector('option[data-action]'), null);
  assert.equal(box.classList.contains('nd-file-merged'), false);
  input.disabled = false;
  control.select.dispatchEvent(new window.Event('focus'));
  assert.equal(control.select.querySelectorAll('option[data-action]').length, 3);
  assert.equal(box.classList.contains('nd-file-merged'), true);
  control.destroy();
  assert.equal(box.classList.contains('nd-file-merged'), false);
});

test('Load files opens the File System Access file picker for the primary input', async t => {
  const session = accessSession(t, { files: ['a.nii', 'b.nii'] });
  await session.choose('files');
  assert.deepEqual(session.calls, [['files', { multiple: true }]]);
  assert.deepEqual(session.changes, [['a.nii', 'b.nii']]);
  assert.equal(session.inputPicker(), 0);
  session.control.destroy();
});

test('dismissing a File System Access picker changes nothing', async t => {
  const session = accessSession(t);
  session.pickers.folder = async () => { throw new session.window.DOMException('The user aborted a request.', 'AbortError'); };
  session.pickers.files = session.pickers.folder;
  await session.choose('folder');
  await session.choose('files');
  assert.deepEqual(session.changes, []);
  assert.equal(session.inputPicker(), 0, 'a cancelled dialog does not open a second one');
  assert.equal(session.control.querySelector('[role="status"]').textContent, '');
  session.control.destroy();
});

test('without File System Access, or when it fails, the menu opens the input picker', async t => {
  const session = accessSession(t);
  session.pickers.files = async () => { throw new session.window.DOMException('Blocked', 'SecurityError'); };
  await session.choose('files');
  assert.equal(session.inputPicker(), 1, 'a failed File System Access picker falls back');
  delete session.window.showOpenFilePicker;
  delete session.window.showDirectoryPicker;
  await session.choose('files');
  assert.equal(session.inputPicker(), 2);
  assert.deepEqual(session.calls, []);
  assert.deepEqual(session.changes, []);
  session.control.destroy();
});

test('a refused picker brings the drop box back instead of failing silently', () => {
  const { window } = new JSDOM('<body><div id="scope"><label class="nd-file"><input type="file" data-neurodesk-input="model"></label><label class="nd-file"><input type="file" data-neurodesk-input="image"><span>Drop an image</span></label></div></body>');
  const scope = window.document.getElementById('scope');
  const control = createExampleSelector({ examples, onLoad: async () => {}, scope }, window.document);
  scope.prepend(control);
  const [model, image] = scope.querySelectorAll('input');
  assert.ok(image.closest('.nd-file').classList.contains('nd-file-merged'), 'the scan input is primary, not the first input');
  assert.ok(!model.closest('.nd-file').classList.contains('nd-file-merged'));
  const guidance = control.querySelector('.nd-input-guidance');
  const message = control.querySelector('[role="status"]');
  assert.equal(guidance.textContent, 'Drop an image');
  message.hidden = true;
  image.showPicker = () => { throw new window.DOMException('No activation', 'NotAllowedError'); };
  [...control.select.options].find(option => option.dataset.action === 'files').selected = true;
  control.select.dispatchEvent(new window.Event('change'));
  assert.ok(!image.closest('.nd-file').classList.contains('nd-file-merged'));
  assert.equal(guidance.hidden, true);
  assert.equal(guidance.textContent, '');
  assert.equal(message.hidden, false);
  assert.match(message.textContent, /file box below/);
  control.destroy();
});

test('a replaced file field takes over the menu and loses its box', () => {
  const { window } = new JSDOM('<body><div id="scope"><label class="nd-file" id="old"><input type="file" data-neurodesk-input="image"></label></div></body>');
  const scope = window.document.getElementById('scope');
  const control = createExampleSelector({ examples, onLoad: async () => {}, scope }, window.document);
  scope.prepend(control);
  scope.querySelector('#old').replaceWith(Object.assign(window.document.createElement('label'), { className: 'nd-file', id: 'new', innerHTML: '<input type="file" data-neurodesk-input="image">' }));
  control.select.dispatchEvent(new window.Event('focus'));
  assert.ok(scope.querySelector('#new').classList.contains('nd-file-merged'));
  assert.equal(control.select.querySelectorAll('option[data-action="files"]').length, 1, 'actions are not duplicated');
  control.destroy();
});

test('pinned examples share verified cached files across controls and keep loading events offline', async t => {
  const previousFetch = globalThis.fetch;
  const previousCaches = globalThis.caches;
  const previousLocation = globalThis.location;
  t.after(() => {
    globalThis.fetch = previousFetch;
    globalThis.caches = previousCaches;
    globalThis.location = previousLocation;
  });
  const cache = new Map();
  globalThis.location = new URL('https://apps.example.org/first-app/');
  globalThis.caches = { async open() { return {
    async match(key) { return cache.has(key) ? new Response(cache.get(key)) : undefined; },
    async put(key, response) { cache.set(key, await response.arrayBuffer()); },
    async delete(key) { cache.delete(key); },
  }; } };
  const scan = new Uint8Array([1, 2, 3]);
  let downloads = 0;
  globalThis.fetch = async () => { downloads++; return new Response(scan); };
  const states = [];
  const imported = [];
  const pinned = [{ ...examples[0], files: [{ ...examples[0].files[0], bytes: 3,
    sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' }] }];
  for (let index = 0; index < 2; index++) {
    const { control, choose } = setup(async (_example, { fetchFiles }) => {
      const files = await fetchFiles();
      imported.push([files[0].name, files[0].size]);
    });
    control.examples = index === 0 ? pinned : [{ ...pinned[0], files: [{ ...pinned[0].files[0], url: 'https://mirror.example.org/brain.nii' }] }];
    const ready = new Promise((resolve, reject) => control.addEventListener('nd-example-status', event => {
      states.push(event.detail.state);
      if (event.detail.state === 'ready') resolve();
      if (event.detail.state === 'error') reject(Error(event.detail.message));
    }));
    choose();
    await ready;
    control.destroy();
    globalThis.fetch = async () => { throw Error('offline'); };
    globalThis.location = new URL('https://apps.example.org/another-app/');
  }
  assert.equal(downloads, 1);
  assert.equal(cache.size, 1);
  assert.deepEqual(imported, [['brain.nii', 3], ['brain.nii', 3]]);
  assert.deepEqual(states, ['loading', 'ready', 'loading', 'ready']);
});

test('turning file actions off restores its picker and can enable file actions again', () => {
  const { window } = new JSDOM('<body><section><label class="nd-file"><input type="file" data-neurodesk-input="image"></label></section></body>');
  const scope = window.document.querySelector('section');
  const control = createExampleSelector({ examples, scope, onLoad: async () => {} }, window.document);
  scope.prepend(control);
  const field = scope.querySelector('.nd-file');
  assert.equal(field.classList.contains('nd-file-merged'), true);
  control.fileActions = false;
  assert.equal(field.classList.contains('nd-file-merged'), false);
  assert.deepEqual([...control.select.options].map(option => option.textContent), ['Choose an example…', 'Brain MRI']);
  control.fileActions = true;
  assert.equal(field.classList.contains('nd-file-merged'), true);
  assert.equal(control.select.querySelectorAll('option[data-action="files"]').length, 1);
  control.destroy();
});

test('an owner can replace the loaded message with its next step', async () => {
  const statuses = [];
  const { control, choose } = setup(async (_example, { setMessage }) => { setMessage('Settings filled in. Connect a server to run it.'); });
  control.onStatus = (message, error) => statuses.push([message, error]);
  choose();
  await tick();
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(control.querySelector('[role="status"]').textContent, 'Settings filled in. Connect a server to run it.');
  assert.deepEqual(statuses.at(-1), ['Settings filled in. Connect a server to run it.', false]);
  control.destroy();
});

test('a footer-only loaded message stays out of the sidebar and resets on retry', async () => {
  const statuses = [];
  let loads = 0;
  const { control, choose } = setup(async (_example, { setMessage }) => {
    if (++loads === 1) setMessage('Settings filled in. Connect a server to run it.', { inline: false });
    else if (loads === 2) throw new Error('Unavailable');
  });
  control.onStatus = (message, error) => statuses.push([message, error]);
  choose();
  await tick();
  const hint = control.querySelector('[role="status"]');
  assert.equal(hint.hidden, true);
  assert.equal(hint.textContent, '', 'hidden help cannot repeat stale guidance through aria-describedby');
  assert.deepEqual(statuses.at(-1), ['Settings filled in. Connect a server to run it.', false]);
  choose();
  assert.equal(hint.hidden, false, 'a subsequent loading status is visible');
  await tick();
  assert.equal(control.dataset.exampleState, 'error');
  assert.equal(hint.hidden, false, 'a subsequent error is visible');
  choose();
  await tick();
  assert.equal(hint.hidden, false, 'the previous inline option does not leak into a retry');
  assert.equal(hint.textContent, 'Brain MRI loaded.');
  control.destroy();
});

test('merged file actions keep their concise drop guidance available to sighted and screen reader users', () => {
  const { window } = new JSDOM('<main><label class="nd-file"><input type="file" data-neurodesk-input="image"><span>Drop TIFF or PNG files</span></label></main>');
  const { document } = window;
  const scope = document.querySelector('main');
  const control = createExampleSelector({ examples, scope }, document);
  scope.prepend(control);
  const hint = control.querySelector('.nd-input-guidance');
  assert.equal(hint.hidden, false);
  assert.equal(hint.textContent, 'Drop TIFF or PNG files');
  assert.ok(control.select.getAttribute('aria-describedby').split(' ').includes(hint.id));
  assert.ok(scope.querySelector('.nd-file-merged'));
  const input = scope.querySelector('input');
  input.disabled = true;
  control.select.dispatchEvent(new window.Event('focus'));
  assert.equal(hint.hidden, true);
  assert.equal(hint.textContent, '');
  input.disabled = false;
  control.select.dispatchEvent(new window.Event('focus'));
  assert.equal(hint.hidden, false);
  assert.equal(hint.textContent, 'Drop TIFF or PNG files');
  control.fileActions = false;
  assert.equal(hint.hidden, true);
  assert.equal(hint.textContent, '');
  assert.equal(scope.querySelector('.nd-file-merged'), null);
  window.close();
});

test('upload-only inputs retain file and folder actions without advertising example data', () => {
  const { window } = new JSDOM('<section><label class="nd-file"><input type="file" data-neurodesk-input="image"></label></section>');
  const scope = window.document.querySelector('section');
  const control = createExampleSelector({ examples: [], scope, onLoad: assert.fail }, window.document);
  scope.prepend(control);
  assert.equal(control.hasAttribute('data-upload-only'), true);
  assert.equal(control.select.disabled, false);
  assert.deepEqual([...control.select.options].map(option => option.textContent), ['Load data…', 'Load files…', 'Load folder…', 'Local folders…']);
  assert.equal(control.querySelector('hr'), null);
  control.fileActions = false;
  assert.equal(control.hidden, true);
  assert.equal(scope.querySelector('.nd-file').classList.contains('nd-file-merged'), false);
  control.examples = examples;
  assert.equal(control.hidden, false);
  assert.equal(control.hasAttribute('data-upload-only'), false);
  assert.equal(control.select.options[1].value, examples[0].id);
  control.destroy();
});

test('by default (showLoaded off) the menu keeps the prompt visible with empty value after a load', async () => {
  let loads = 0;
  const { control, window, choose } = setup(async () => { loads += 1; });
  const selectedText = () => control.select.selectedOptions[0]?.textContent;
  const input = window.document.querySelector('input[type="file"]');

  assert.equal(control.showLoaded, false);
  assert.equal(selectedText(), 'Load data or example…');
  assert.equal(control.select.options[0].hidden, false);

  choose();
  await tick();
  assert.equal(loads, 1);
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(control.dataset.exampleId, 'brain');
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Load data or example…');
  assert.equal(control.select.options[0].hidden, false);

  // Idle cancel() and empty nd-files do not emit status events or alter the prompt.
  const events = [];
  control.addEventListener('nd-example-status', event => events.push(event.detail));
  control.cancel();
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [] } }));
  assert.deepEqual(events, []);
  assert.equal(selectedText(), 'Load data or example…');
  assert.equal(control.select.options[0].hidden, false);
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(control.dataset.exampleId, 'brain');

  // Idle reset() leaves select.value untouched when showLoaded is off, matching the original behaviour.
  control.select.value = 'brain';
  control.reset();
  assert.equal(control.select.value, 'brain');
  assert.equal(control.dataset.exampleState, 'idle');
  assert.equal(control.dataset.exampleId, undefined);
  assert.equal(control.select.options[0].textContent, 'Load data or example…');
  assert.equal(control.select.options[0].hidden, false);
  control.select.value = '';

  // With fileActions: false, the default prompt remains "Choose an example…" after a load.
  control.fileActions = false;
  choose();
  await tick();
  assert.equal(loads, 2);
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Choose an example…');
  assert.equal(control.select.options[0].hidden, false);
  control.destroy();
});

test('with showLoaded enabled, the menu displays the loaded example name while keeping value empty for reload, and restores the prompt on error, cancel, reset or replacement', async () => {
  let loads = 0;
  let shouldFail = false;
  let release = null;
  const { control, window, choose } = setup(async (_example, { assertCurrent }) => {
    loads += 1;
    if (shouldFail) throw new Error('Load failed');
    if (release === 'hold') {
      await new Promise(resolve => { release = resolve; });
      assertCurrent();
    }
  }, { showLoaded: true });
  const selectedText = () => control.select.selectedOptions[0]?.textContent;

  assert.equal(selectedText(), 'Load data or example…');
  assert.equal(control.select.value, '');
  assert.equal(control.select.options[0].hidden, false);

  // Successful load displays the loaded example's label while keeping value empty.
  choose();
  await tick();
  assert.equal(loads, 1);
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Brain MRI');
  assert.equal(control.select.options[0].hidden, true);

  // Selecting the same example again still fires change and reloads it.
  choose();
  await tick();
  assert.equal(loads, 2);
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Brain MRI');

  // An error restores the prompt so the menu never names an example that failed to load.
  shouldFail = true;
  choose();
  await tick();
  assert.equal(control.dataset.exampleState, 'error');
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Load data or example…');
  assert.equal(control.select.options[0].hidden, false);

  // Reloading after error shows the example name again.
  shouldFail = false;
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');

  // Cancelling a load restores the prompt.
  release = 'hold';
  choose();
  assert.equal(control.dataset.exampleState, 'loading');
  control.cancel();
  release();
  release = null;
  await tick();
  assert.equal(control.dataset.exampleState, 'cancelled');
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Load data or example…');

  // Explicit reset() restores the prompt.
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  control.reset();
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Load data or example…');

  // Replacement via file input change restores the prompt.
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  const input = window.document.querySelector('input[type="file"]');
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(selectedText(), 'Load data or example…');

  // Replacement via drop restores the prompt.
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  window.document.body.dispatchEvent(new window.Event('drop', { bubbles: true }));
  assert.equal(selectedText(), 'Load data or example…');

  // Undo of a page drop (nd-replace + change on the input) restores the prompt.
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  input.dispatchEvent(new window.CustomEvent('nd-replace', { bubbles: true, detail: { undo: true } }));
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(selectedText(), 'Load data or example…');

  // Setting examples again restores the prompt.
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  control.examples = examples;
  assert.equal(selectedText(), 'Load data or example…');

  // With fileActions: false, the idle prompt is "Choose an example…".
  control.fileActions = false;
  assert.equal(selectedText(), 'Choose an example…');
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  control.reset();
  assert.equal(selectedText(), 'Choose an example…');
  control.destroy();
});

test('with showLoaded enabled, the menu shows the concrete scan loaded by a rotating example and restores the prompt on failure or cancel', async () => {
  let mode = 'ok';
  let release;
  const loaded = [];
  const { control, window } = setup(async (example, { assertCurrent }) => {
    loaded.push(example.id);
    if (mode === 'fail') throw new Error('Offline');
    if (mode === 'hold') {
      await new Promise(resolve => { release = resolve; });
      assertCurrent();
    }
  }, { showLoaded: true });
  const catalog = rotationCatalog();
  catalog[0] = { ...catalog[0], label: 'Next scan (rotates)' };
  control.examples = catalog;
  const selectedText = () => control.select.selectedOptions[0]?.textContent;
  const pickRotate = () => {
    control.select.value = 'rotate';
    control.select.dispatchEvent(new window.Event('change'));
  };

  pickRotate();
  await tick();
  assert.equal(control.dataset.exampleId, 'brain');
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Brain MRI');

  pickRotate();
  await tick();
  assert.equal(control.dataset.exampleId, 'second');
  assert.equal(control.select.value, '');
  assert.equal(selectedText(), 'Second MRI');

  mode = 'fail';
  pickRotate();
  await tick();
  assert.equal(control.dataset.exampleState, 'error');
  assert.equal(selectedText(), 'Load data or example…');

  mode = 'hold';
  pickRotate();
  control.cancel();
  release();
  await tick();
  assert.equal(control.dataset.exampleState, 'cancelled');
  assert.equal(selectedText(), 'Load data or example…');

  mode = 'ok';
  pickRotate();
  await tick();
  assert.equal(control.dataset.exampleId, 'brain');
  assert.equal(selectedText(), 'Brain MRI');
  assert.deepEqual(loaded, ['brain', 'second', 'brain', 'brain', 'brain']);
  control.destroy();
});

test('with showLoaded enabled, dismissing a file action picker keeps the loaded example name until files are delivered', async t => {
  const session = accessSession(t, { files: ['replacement.nii'] });
  session.control.showLoaded = true;
  session.control.select.value = 'brain';
  session.control.select.dispatchEvent(new session.window.Event('change'));
  await tick();
  assert.equal(session.control.select.selectedOptions[0]?.textContent, 'Brain MRI');

  const originalFiles = session.pickers.files;
  session.pickers.files = async () => { throw new session.window.DOMException('Aborted', 'AbortError'); };
  await session.choose('files');
  assert.equal(session.control.select.selectedOptions[0]?.textContent, 'Brain MRI');

  session.pickers.files = originalFiles;
  await session.choose('files');
  assert.equal(session.control.select.selectedOptions[0]?.textContent, 'Load data or example…');
  session.control.destroy();
});

test('with showLoaded enabled, idle cancel() and empty nd-files forget the loaded name without emitting status events, while in-flight nd-files do not cancel loading', async () => {
  let onLoadHook = null;
  const { control, window, choose } = setup(async (_example, { assertCurrent }) => {
    await onLoadHook?.();
    assertCurrent();
  }, { showLoaded: true });
  const selectedText = () => control.select.selectedOptions[0]?.textContent;
  const input = window.document.querySelector('input[type="file"]');

  // 1. Completed load followed by cancel() forgets the loaded name quietly.
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(control.dataset.exampleId, 'brain');
  const events = [];
  control.addEventListener('nd-example-status', event => events.push(event.detail));
  const statusBefore = control.querySelector('[role="status"]').textContent;
  control.cancel();
  assert.equal(selectedText(), 'Load data or example…');
  assert.equal(control.select.options[0].hidden, false);
  assert.equal(control.select.value, '');
  assert.deepEqual(events, []);
  assert.equal(control.querySelector('[role="status"]').textContent, statusBefore);
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(control.dataset.exampleId, 'brain');

  // Same example can be chosen again after idle cancel().
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');

  // 2. Empty nd-files with cancelPending forgets the loaded name quietly.
  events.length = 0;
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  assert.equal(selectedText(), 'Load data or example…');
  assert.deepEqual(events, []);

  // 3. Empty nd-files without cancelPending also forgets the loaded name, even when fileActions is false.
  control.fileActions = false;
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  events.length = 0;
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [] } }));
  assert.equal(selectedText(), 'Choose an example…');
  assert.deepEqual(events, []);

  // Non-empty nd-files and promise-valued nd-files (from nd-file-field) keep the loaded name.
  choose();
  await tick();
  assert.equal(selectedText(), 'Brain MRI');
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [new window.File([], 'a.nii')] } }));
  assert.equal(selectedText(), 'Brain MRI');
  input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: Promise.resolve([]) } }));
  assert.equal(selectedText(), 'Brain MRI');

  // 4. Empty nd-files emitted by an app while its own example is still loading does not cancel or clear the name.
  onLoadHook = async () => {
    input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [] } }));
    input.dispatchEvent(new window.CustomEvent('nd-files', { bubbles: true, detail: { files: [], cancelPending: true } }));
  };
  choose();
  await tick();
  assert.equal(control.dataset.exampleState, 'ready');
  assert.equal(control.dataset.exampleId, 'brain');
  assert.equal(selectedText(), 'Brain MRI');
  control.destroy();
});
