import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createResultList, defineResultList } from '../src/elements/result-list.js';
import { ProgressManager } from '../src/ui/ProgressManager.js';

test('result list registers explicitly and upgrades preconfigured declarative markup', () => {
  const { window } = new JSDOM('<nd-result-list></nd-result-list>');
  const element = window.document.querySelector('nd-result-list');
  element.stageLabels = { surface: 'Left pial surface' };
  const constructor = defineResultList(window);
  assert.equal(defineResultList(window), constructor);
  assert.equal(element.textContent, 'No results yet');
  element.render({ surface: { visible: true } });
  assert.equal(element.querySelector('input').getAttribute('aria-label'), 'Show Left pial surface');
  window.close();
});

test('result actions bubble with stage and result from independent instances', () => {
  const { window } = new JSDOM();
  const first = createResultList({}, window.document);
  const second = createResultList({}, window.document);
  window.document.body.append(first, second);
  const result = { description: 'Brain mask' };
  first.render({ mask: result });
  second.render({ image: {} });
  const events = [];
  for (const name of ['nd-view', 'nd-download']) {
    window.document.body.addEventListener(name, (event) => events.push(event));
  }
  first.querySelector('.nd-view-btn').click();
  first.querySelector('.nd-download-btn').click();
  assert.equal(events.length, 2);
  for (const event of events) {
    assert.equal(event.target, first);
    assert.equal(event.composed, true);
    assert.deepEqual(event.detail, { stage: 'mask', result });
  }
  assert.equal(second.querySelector('.nd-stage-label').textContent, 'image');
  window.close();
});

test('checkbox state and listeners survive detach, reconnect and moving the element', () => {
  const { window } = new JSDOM('<main></main><aside></aside>');
  const changes = [];
  const result = { visible: true };
  const element = createResultList({ onVisibilityChange: (...args) => changes.push(args) }, window.document);
  window.document.querySelector('main').append(element);
  element.render({ surface: result });
  const checkbox = element.querySelector('input');
  checkbox.click();
  element.remove();
  window.document.querySelector('aside').append(element);
  assert.equal(element.querySelector('input'), checkbox);
  assert.equal(checkbox.checked, false);
  checkbox.click();
  assert.deepEqual(changes, [
    ['surface', false, result, checkbox],
    ['surface', true, result, checkbox],
  ]);
  window.close();
});

test('toggleable results can also offer an independent View action', () => {
  const { window } = new JSDOM();
  const calls = [];
  const result = { visible: false, viewable: true };
  const element = createResultList({ onView: (...args) => calls.push(args) }, window.document);
  element.render({ surface: result });
  element.querySelector('.nd-view-btn').click();
  assert.deepEqual(calls, [['surface', result]]);
  assert.equal(element.querySelector('input').checked, false);
  window.close();
});

test('factory migrates placeholders in place and preserves callbacks and attributes', () => {
  const { window } = new JSDOM('<main><div id="results" class="custom" aria-label="Outputs"></div><p>After</p></main>');
  const calls = [];
  const result = { description: 'Result' };
  const element = createResultList({
    element: 'results',
    onView: (...args) => calls.push(['view', ...args]),
    onDownload: (...args) => calls.push(['download', ...args]),
  }, window.document);
  assert.equal(element.localName, 'nd-result-list');
  assert.equal(element, window.document.querySelector('main').firstElementChild);
  assert.equal(element.id, 'results');
  assert.equal(element.className, 'custom');
  assert.equal(element.getAttribute('aria-label'), 'Outputs');
  element.render({ output: result });
  element.querySelector('.nd-view-btn').click();
  element.querySelector('.nd-download-btn').click();
  assert.deepEqual(calls, [['view', 'output', result], ['download', 'output', result]]);
  element.render();
  assert.equal(element.textContent, 'No results yet');
  assert.equal(element.querySelector('button'), null);
  window.close();
});

test('render keeps explicit ordering and treats labels as plain text', () => {
  const { window } = new JSDOM();
  const element = createResultList({ stageLabels: { second: '<img src=x>' } }, window.document);
  element.render({ first: {}, second: {} }, ['second', 'first']);
  assert.deepEqual([...element.querySelectorAll('[data-stage]')].map(row => row.dataset.stage), ['second', 'first']);
  window.document.body.append(element);
  assert.deepEqual([...element.querySelectorAll('.nd-stage-label')].map((label) => label.textContent), ['<img src=x>', 'first']);
  assert.equal(element.querySelector('img'), null);
  window.close();
});

test('a result marked not viewable keeps its row but disables View', () => {
  const { window } = new JSDOM();
  const element = createResultList({}, window.document);
  window.document.body.append(element);
  element.render({ mask: { description: 'Lesion mask' }, table: { description: 'Lesion table', viewable: false } });
  const [mask, table] = element.querySelectorAll('.nd-view-btn');
  assert.equal(mask.disabled, false);
  assert.equal(table.disabled, true);
  assert.equal(table.title, 'Download to open');
  assert.equal(element.querySelectorAll('.nd-download-btn').length, 2);
  window.close();
});

test('re-rendering keeps the buttons of unchanged rows, so a click in progress still lands', () => {
  const { window } = new JSDOM();
  const downloads = [];
  const element = createResultList({ onDownload: (stage, result) => downloads.push([stage, result]) }, window.document);
  window.document.body.append(element);
  const first = { description: 'Table', viewable: false };
  element.render({ table: first, report: { description: 'Report' } });
  const button = element.querySelector('[data-stage="table"] .nd-download-btn');
  // An app re-renders on a field's change event, between pointerdown and click.
  const second = { description: 'Table', viewable: false };
  element.render({ table: second, report: { description: 'Report' } });
  assert.equal(element.querySelector('[data-stage="table"] .nd-download-btn'), button);
  button.click();
  assert.deepEqual(downloads, [['table', second]]);
  window.close();
});

test('re-rendering replaces changed rows, drops removed ones and follows the new order', () => {
  const { window } = new JSDOM();
  const element = createResultList({}, window.document);
  element.render({ a: { description: 'A' }, b: { description: 'B' }, c: { description: 'C' } });
  const rowB = element.querySelector('[data-stage="b"]');
  const rowA = element.querySelector('[data-stage="a"]');
  element.render({ c: { description: 'C' }, b: { description: 'B' }, a: { description: 'A, renamed' } });
  assert.deepEqual([...element.children].map((row) => row.dataset.stage), ['c', 'b', 'a']);
  assert.equal(element.querySelector('[data-stage="b"]'), rowB);
  assert.notEqual(element.querySelector('[data-stage="a"]'), rowA);
  assert.equal(element.querySelector('[data-stage="a"] .nd-stage-label').textContent, 'A, renamed');
  element.render({ b: { description: 'B', viewable: false } });
  assert.deepEqual([...element.children].map((row) => row.dataset.stage), ['b']);
  assert.notEqual(element.querySelector('[data-stage="b"]'), rowB);
  assert.equal(element.querySelector('.nd-view-btn').disabled, true);
  element.render({});
  assert.equal(element.textContent, 'No results yet');
  element.render({ b: { description: 'B' } });
  assert.equal(element.children.length, 1);
  window.close();
});

test('a kept checkbox row follows the new visibility', () => {
  const { window } = new JSDOM();
  const element = createResultList({}, window.document);
  element.render({ surface: { visible: true } });
  const checkbox = element.querySelector('input');
  element.render({ surface: { visible: false } });
  assert.equal(element.querySelector('input'), checkbox);
  assert.equal(checkbox.checked, false);
  window.close();
});

test('editable results offer Edit between the label and Download, and edited ones say so', () => {
  const { window } = new JSDOM();
  const edits = [];
  const list = createResultList({ onEdit: (stage, result) => edits.push([stage, result]) }, window.document);
  window.document.body.append(list);
  const mask = { description: 'Brain mask', editable: true };
  list.render({ input: { description: 'T1w' }, mask });
  assert.equal(list.querySelector('[data-stage="input"] .nd-edit-btn'), null);
  const row = list.querySelector('[data-stage="mask"]');
  assert.deepEqual([...row.children].map(child => child.className), ['nd-view-btn', 'nd-stage-label', 'nd-edit-btn', 'nd-download-btn']);
  const edit = row.querySelector('.nd-edit-btn');
  assert.deepEqual([edit.textContent, edit.title], ['Edit', 'Edit in the viewer']);
  edit.click();
  assert.deepEqual(edits, [['mask', mask]]);

  list.setEditingEnabled(false);
  assert.equal(edit.disabled, true);
  list.render({ input: { description: 'T1w' }, mask: { ...mask, edited: true } });
  const replaced = list.querySelector('[data-stage="mask"]');
  assert.notEqual(replaced, row, 'the edited flag changes the row');
  assert.equal(replaced.querySelector('.nd-stage-label').textContent, 'Brain mask (edited)');
  assert.equal(replaced.querySelector('.nd-edit-btn').disabled, true, 'a new row keeps editing disabled');
  list.setEditingEnabled(true);
  assert.equal(replaced.querySelector('.nd-edit-btn').disabled, false);
  window.close();
});

test('formats, stage descriptions and active state follow committed results', async () => {
  const { window } = new JSDOM('<script data-neurodesk-app-shell data-more-apps-href="../" data-catalog-inputs="nifti png"></script>', { url: 'https://apps.test/n4/' });
  const element = createResultList({}, window.document);
  element.render({
    source: { description: 'Input', file: { name: 'patient.png' }, isInput: true },
    mask: { description: 'Mask', file: { name: 'patient.nii.gz' } },
    table: { description: 'Table · CSV', file: { name: 'patient.csv' }, viewable: false },
  });
  const [first, mask, table] = element.querySelectorAll('.nd-volume-toggle');
  const label = mask.querySelector('.nd-stage-label');
  assert.equal(label.dataset.format, 'NIfTI');
  assert.equal(mask.querySelector('.nd-download-btn').getAttribute('aria-describedby'), label.id);
  assert.equal(table.querySelector('.nd-stage-label').hasAttribute('data-format'), false);
  assert.ok(table.querySelector('.nd-view-btn').hidden);
  element.setActive('mask');
  assert.equal(mask.querySelector('.nd-view-btn').getAttribute('aria-pressed'), 'true');
  first.querySelector('.nd-view-btn').click();
  assert.ok(mask.querySelector('.active'), 'clicking does not assume the preview succeeded');
  element.setActive('source');
  assert.ok(!mask.querySelector('.active'));
  await element.actionsReady;
  assert.equal(element.querySelector('.nd-next-apps').href, 'https://apps.test/#input=nifti');
  element.render();
  assert.equal(element.querySelector('.nd-next-apps'), null);
  window.close();
});

test('only the latest render wires actions, respecting edits, clear and removal', async t => {
  const { list, window } = hostedResults(t, [imageTarget]);
  window.showDirectoryPicker = async () => assert.fail('no picker during render');
  const scan = { scan: fileRow('scan.nii') };
  list.render(scan);
  const first = list.actionsReady;
  list.render({ text: fileRow('report.txt') });
  const second = list.actionsReady;
  list.render();
  await Promise.all([first, second]);
  assert.equal(list.querySelector('details, .nd-next-apps'), null);
  assert.ok(list.querySelector('.nd-empty-state'));

  list.render(scan);
  list.setEditingEnabled(false);
  await list.actionsReady;
  assert.ok(list.querySelector('.nd-result-handoff button').disabled);
  assert.ok(list.querySelector('.nd-result-local-save button').disabled);
  list.remove();
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-result-local-save'), null);
  window.document.body.append(list);
  list.setEditingEnabled(true);
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-result-local-save button').disabled, false);
});

test('a result links only to a format this catalogue accepts', async () => {
  const { window } = new JSDOM('<script data-neurodesk-app-shell data-more-apps-href="../" data-catalog-inputs="nifti tiff"></script>', { url: 'https://apps.test/example/' });
  const list = createResultList({}, window.document);
  const plot = { file: { name: 'plot.png' } };
  list.render({ plot, labels: { file: { name: 'labels.tif' } } });
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-next-apps').href, 'https://apps.test/#input=tiff');
  list.render({ plot });
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-next-apps'), null);
  window.close();
});

test('single-app and offline bundles omit links that would require a new catalogue tab', async () => {
  for (const attr of ['', 'data-catalog-inputs=""']) {
    const { window } = new JSDOM(`<script data-neurodesk-app-shell data-more-apps-href="../" ${attr}></script>`);
    const list = createResultList({}, window.document);
    list.render({ image: { file: { name: 'result.nii.gz' } } });
    await list.actionsReady;
    assert.equal(list.querySelector('.nd-next-apps'), null);
    window.close();
  }
});

test('rendering formats, catalogue links and ZIP actions never builds a deferred file', async () => {
  const { createResultArchive } = await import('../src/ui/resultArchive.js');
  const { window } = new JSDOM('<script data-neurodesk-app-shell data-more-apps-href="../" data-catalog-inputs="tiff"></script>', { url: 'https://apps.test/calcium-imaging/' });
  let builds = 0;
  const movie = {
    description: 'Registered movie',
    get file() {
      builds++;
      return new File(['movie'], 'movie.tif');
    },
  };
  const downloads = [];
  const list = createResultList({
    archive: createResultArchive('outputs.zip', assert.fail),
    onDownload: (stage, result) => downloads.push(result.file.name),
  }, window.document);
  const outputs = { movie, table: { file: new File(['table'], 'table.csv') } };
  list.render(outputs);
  await list.actionsReady;
  assert.equal(builds, 0);
  assert.equal(list.querySelector('.nd-next-apps'), null);
  movie.filename = 'movie.tif';
  list.render(outputs);
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-stage-label').dataset.format, 'TIFF');
  assert.equal(list.querySelector('.nd-next-apps').hash, '#input=tiff');
  assert.equal(list.querySelector('.nd-result-archive'), null);
  assert.equal(builds, 0);
  list.querySelector('[data-stage="movie"] .nd-download-btn').click();
  assert.equal(builds, 1);
  assert.deepEqual(downloads, ['movie.tif']);
  window.close();
});

test('ZIP output preserves file names and bytes and refuses duplicate names', async () => {
  const { archiveResults, createResultArchive } = await import('../src/ui/resultArchive.js');
  const { unzipSync } = await import('fflate');
  const data = new Uint8Array(4 * 1024 * 1024 + 17);
  data.set([1, 2, 3], data.length - 3);
  const files = [new File([data], 'brain.nii.gz'), new File(['1,2,3'], 'values.csv')];
  const archive = await archiveResults(files, 'test.zip');
  const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()));
  assert.deepEqual(Object.keys(entries), files.map(file => file.name));
  assert.deepEqual(entries['brain.nii.gz'], data);
  assert.equal(new TextDecoder().decode(entries['values.csv']), '1,2,3');
  await assert.rejects(archiveResults([files[0], files[0]], 'bad.zip'), /distinct/);
  const { window } = new JSDOM();
  const list = createResultList({ archive: createResultArchive('test.zip', assert.fail) }, window.document);
  const input = { isInput: true, file: new File(['input'], 'input.nii.gz') };
  list.render({ input, output: { file: files[0] } });
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-result-archive'), null);
  list.render({ input, output: { file: files[0] }, table: { file: files[1] } });
  await list.actionsReady;
  assert.ok(list.querySelector('.nd-result-archive'));
  window.close();
});

function hostedResults(t, targets) {
  const { window } = new JSDOM(`
    <script data-neurodesk-app-shell data-app-id="origin" data-app-title="Test app"
      data-more-apps-href="../" data-catalog-inputs="nifti tiff table"></script>
    <script type="application/json" data-neurodesk-app-information></script>
    <footer id="status"><span></span><progress></progress><button id="cancelButton" hidden></button></footer>
  `, { url: 'https://apps.test/site/origin/' });
  t.after(() => window.close());
  const doc = window.document;
  doc.querySelector('[data-neurodesk-app-information]').textContent = JSON.stringify({ resultTargets: targets });
  const progress = new ProgressManager({
    textElement: doc.querySelector('span'), barElement: doc.querySelector('progress'),
    cancelElement: doc.querySelector('button'),
  });
  const list = createResultList({}, doc);
  doc.body.append(list);
  return { window, list, progress };
}

const imageTarget = { title: 'Image maths', path: 'maths', formats: ['nifti'] };
const fileRow = name => ({ file: new File(['contents'], name) });

test('the result picker lists only outputs with a single-file destination, and keeps the stage order', async t => {
  const { list, window } = hostedResults(t, [
    imageTarget,
    { title: 'Table analysis', path: 'tables', formats: ['table'] },
    { title: 'Video', path: 'video', formats: ['nifti', 'mgz'] },
    { title: 'Self', path: 'origin', formats: ['nifti'] },
    { title: 'Off site', path: '//other.example', formats: ['nifti'] },
  ]);
  assert.equal(list.canOpen('CSV'), true);
  assert.equal(list.canOpen('JSON'), false);
  const rows = {
    source: { ...fileRow('source.nii.gz'), isInput: true },
    empty: { ...fileRow('no-rows.csv'), handoffFile: null },
    meta: fileRow('scan.json'),
    scan: { ...fileRow('private.NII.GZ'), description: 'Corrected' },
    labels: { ...fileRow('labels.TSV'), viewable: false },
    text: { filename: 'unavailable.nii.gz' },
  };
  list.render(rows);
  await list.actionsReady;
  const panel = list.querySelector('.nd-result-handoff');
  assert.equal(panel.open, false);
  assert.equal(panel.previousElementSibling.dataset.stage, 'text');
  panel.open = true;
  const [result, app] = panel.querySelectorAll('select');
  const open = panel.querySelector('button');
  assert.deepEqual([...result.options].map(item => item.textContent), ['Corrected · NIfTI', 'labels · TSV']);
  assert.deepEqual([...app.options].map(item => item.value), ['', 'maths', 'video']);
  assert.ok(open.disabled);
  assert.equal(result.labels[0].textContent, 'Result');
  assert.equal(app.labels[0].textContent, 'App');
  assert.equal(list.querySelector('.nd-next-apps').href, 'https://apps.test/site/#input=nifti');
  assert.ok(!panel.textContent.includes('private'));
  result.value = 'labels';
  result.dispatchEvent(new window.Event('change'));
  assert.deepEqual([...app.options].map(item => item.value), ['tables']);
  assert.equal(list.querySelector('.nd-next-apps').hash, '#input=table');
  assert.ok(!open.disabled);
  list.setEditingEnabled(false);
  assert.ok(open.disabled);
  list.setEditingEnabled(true);
  app.focus();
  list.render({ ...rows, labels: fileRow('updated.tsv') });
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-result-handoff'), panel);
  assert.equal(window.document.activeElement, app);
  assert.equal(result.value, 'labels');
  list.render({ labels: rows.labels });
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-next-apps').hash, '#input=table');
  assert.equal(list.querySelectorAll('select').length, 1);
  list.render({ source: rows.source, text: rows.text, meta: rows.meta });
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-result-handoff'), null);
  assert.equal(list.querySelector('.nd-next-apps').hash, '#input=nifti', 'a filename alone still supports discovery');
  list.render({ source: rows.source, meta: rows.meta });
  await list.actionsReady;
  assert.equal(list.querySelector('.nd-next-apps'), null);
});

test('a row can narrow compatible destinations as its contents change without preparing the transfer', async t => {
  const { list } = hostedResults(t, [
    { title: 'Profile', path: 'profile', formats: ['csv'] },
    { title: 'Plot', path: 'plot', formats: ['csv'] },
    imageTarget,
  ]);
  async function render(count) {
    list.render({
      summary: {
        ...fileRow('summary.csv'),
        canOpenIn: path => count > 0 && (path !== 'plot' || count > 1),
        get handoffFile() { throw new Error('only prepare the CSV on Open'); },
      },
    });
    await list.actionsReady;
    return [...list.querySelectorAll('.nd-result-handoff option')].map(option => option.value);
  }
  assert.deepEqual(await render(2), ['', 'profile', 'plot']);
  assert.deepEqual(await render(1), ['profile']);
  assert.deepEqual(await render(0), []);
  assert.equal(list.querySelector('.nd-result-handoff'), null);
  assert.ok(list.querySelector('.nd-download-btn'));
});

test('a format link alone or the DICOM list does not authorize a result transfer', async t => {
  const { list, window } = hostedResults(t, []);
  const info = window.document.querySelector('[data-neurodesk-app-information]');
  for (const payload of ['{', '{}', JSON.stringify({ catalog: [imageTarget] })]) {
    info.textContent = payload;
    assert.equal(list.canOpen('NIfTI'), false);
    list.render({ output: fileRow('volume.nii') });
    await list.actionsReady;
    assert.equal(list.querySelector('.nd-result-handoff'), null);
    assert.equal(list.querySelector('.nd-next-apps').hash, '#input=nifti');
  }
});

test('a failed transfer can retry with the latest lazy file and never encodes on render', async t => {
  const { list, window, progress } = hostedResults(t, [{ title: 'Viewer', path: 'viewer', formats: ['tiff'] }]);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url.href, options.method]);
    return { ok: false };
  });
  let builds = 0;
  list.render({ movie: { filename: 'old.tif', get file() { throw new Error('stale file read'); } } });
  await list.actionsReady;
  const panel = list.querySelector('details');
  panel.open = true;
  const open = panel.querySelector('button');
  list.render({ movie: {
    filename: 'private.tiff',
    get file() {
      builds++;
      return new File(['data'], 'private.tiff');
    },
  } });
  await list.actionsReady;
  assert.equal(builds, 0);
  assert.equal(requests.length, 0);
  for (const attempt of [1, 2]) {
    open.click();
    open.click();
    assert.ok(open.disabled);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(builds, attempt);
    assert.deepEqual(requests.at(-1), ['https://apps.test/site/viewer/', 'HEAD']);
    assert.equal(window.document.activeElement, panel.querySelector('select'));
    assert.equal(panel.querySelectorAll('.nd-field-error').length, 1);
    assert.ok(!progress.isRunActive());
    assert.ok(!open.disabled);
    assert.ok(!list.querySelector('.nd-download-btn').disabled);
  }
});

test('cancelling, replacing or removing results aborts the pending navigation and leaves no error', async t => {
  const { list, progress } = hostedResults(t, [imageTarget]);
  let signal;
  t.mock.method(globalThis, 'fetch', (_, options) => new Promise((resolve, reject) => {
    signal = options.signal;
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  let appCancels = 0;
  progress.cancelElement.onclick = () => { appCancels++; };
  for (const stop of [
    () => progress.cancelElement.click(),
    () => list.render({ scan: fileRow('new.nii') }),
    () => list.render(),
    () => list.replaceChildren(),
    () => list.remove(),
  ]) {
    list.render({ scan: fileRow('scan.nii') });
    await list.actionsReady;
    list.querySelector('details button').click();
    assert.ok(progress.isRunActive());
    assert.equal(signal.aborted, false);
    stop();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(signal.aborted);
    assert.ok(!progress.isRunActive());
    assert.equal(list.querySelector('.nd-field-error'), null);
  }
  assert.equal(appCancels, 0);
});
